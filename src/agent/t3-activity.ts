// Reads a T3 thread's activity log, to tell when the agent is compacting its context (which can
// take a minute or two). The `t3` CLI only shows messages, so this talks to the local T3 server's
// MCP endpoint directly with a read-only token (scope orchestration:read). Read-only tokens can
// read any thread; they can't send to or change one. Everything here is best effort: if T3 isn't
// reachable or changes shape, `compacting()` just returns false.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { READ_TIMEOUT_MS, spawnRunner, type Runner } from "./t3.ts";
import { SLUG, brand } from "../brand.ts";

const TOKEN_TTL = "30d";
/** Get a new token when the current one has less than this left. */
const RENEW_BEFORE_MS = 2 * 24 * 3600_000;
const REQUEST_TIMEOUT_MS = 5_000;
/** Item statuses that mean a compaction has ended. Anything else means it's still going. */
const ENDED = new Set(["completed", "failed", "error", "cancelled", "interrupted"]);

interface StoredToken {
  token: string;
  sessionId: string;
  expiresAt: string;
}

export interface T3ActivityOptions {
  t3Bin: string;
  /** T3's data folder (T3CODE_HOME, default ~/.t3); its userdata/server-runtime.json says where the server listens. */
  t3Home?: string;
  /** Where to keep the read-only token (mode 600). */
  tokenFile: string;
  run?: Runner;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
}

export class T3Activity {
  readonly #o: Required<T3ActivityOptions>;
  #mcpSession: string | null = null;
  #rpcId = 0;
  #warned = false;

  constructor(opts: T3ActivityOptions) {
    this.#o = {
      t3Home: process.env.T3CODE_HOME?.trim() || path.join(os.homedir(), ".t3"),
      run: spawnRunner,
      fetch: globalThis.fetch,
      now: Date.now,
      log: (m) => console.log(`${brand.tag} ${m}`),
      ...opts,
    };
  }

  /** True when the thread's latest activity shows a compaction that hasn't finished. */
  async compacting(threadId: string): Promise<boolean> {
    try {
      const items = await this.#latestActivity(threadId);
      // Newest first: only the most recent compaction matters.
      const latest = items.find((i) => i.type === "compaction");
      return !!latest && !ENDED.has(String(latest.status ?? ""));
    } catch (err) {
      if (!this.#warned) {
        this.#warned = true;
        this.#o.log(`can't read T3 activity, so no "compacting" status lines: ${(err as Error).message}`);
      }
      return false;
    }
  }

  /**
   * The label of a request_secret card the agent is waiting on, or null. T3 counts these as
   * neither pending requests nor approvals; they only show in the activity log.
   */
  async waitingSecret(threadId: string): Promise<string | null> {
    try {
      const items = await this.#latestActivity(threadId);
      const card = items.find((i) => i.type === "secret_request");
      return card && card.status === "waiting" ? String((card as { title?: string }).title ?? "") || "a private detail" : null;
    } catch {
      return null;
    }
  }

  async #latestActivity(threadId: string): Promise<Array<{ type?: string; status?: string; title?: string }>> {
    const args = { threadId, view: "activity", limit: 15, maxCharsPerItem: 120 };
    const result = await this.#callTool("t3_thread_read", args);
    const text = result?.content?.[0]?.text;
    const parsed = typeof text === "string" ? JSON.parse(text) : result?.structuredContent;
    if (result?.isError) throw new Error(String(parsed?.code ?? parsed?.message ?? "tool error"));
    return Array.isArray(parsed?.items) ? parsed.items : [];
  }

  /** One MCP tool call, opening a session (and renewing the token) when needed. */
  async #callTool(name: string, args: unknown, retried = false): Promise<any> {
    try {
      if (!this.#mcpSession) await this.#initialize();
      return (await this.#rpc("tools/call", { name, arguments: args })).result;
    } catch (err) {
      if (retried) throw err;
      // The server restarted (new port, sessions gone) or the token was revoked: start over once.
      this.#mcpSession = null;
      if ((err as { status?: number }).status === 401) this.#storeToken(null);
      return this.#callTool(name, args, true);
    }
  }

  async #initialize(): Promise<void> {
    await this.#rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: SLUG, version: "1" } });
    await this.#rpc("notifications/initialized", {}, true);
  }

  async #rpc(method: string, params: unknown, notification = false): Promise<any> {
    const res = await this.#o.fetch(new URL("/mcp", this.#origin()), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await this.#token()}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(this.#mcpSession ? { "mcp-session-id": this.#mcpSession } : {}),
      },
      body: JSON.stringify(notification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: ++this.#rpcId, method, params }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (method === "initialize") this.#mcpSession = res.headers.get("mcp-session-id");
    const body = await res.text();
    if (!res.ok) throw Object.assign(new Error(`${method}: HTTP ${res.status}`), { status: res.status });
    if (notification) return null;
    // Streamable HTTP answers with plain JSON or a short event stream; take the last data line.
    const isStream = (res.headers.get("content-type") ?? "").includes("text/event-stream");
    const json = isStream
      ? body
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5))
          .at(-1)
      : body;
    const msg = JSON.parse(json ?? "null");
    if (msg?.error) throw new Error(`${method}: ${msg.error.message ?? "error"}`);
    return msg;
  }

  /** Where the local T3 server listens (it can change when T3 restarts). */
  #origin(): string {
    const file = path.join(this.#o.t3Home, "userdata", "server-runtime.json");
    const origin = (JSON.parse(readFileSync(file, "utf8")) as { origin?: string }).origin;
    if (!origin) throw new Error(`no server origin in ${file}`);
    return origin;
  }

  /**
   * The stored read-only token, issued (and the old one revoked) when missing or about to expire.
   * Both commands get a time limit: the supervisor's poll waits on this, so a hung one would stop
   * all polling.
   */
  async #token(): Promise<string> {
    const stored = this.#readToken();
    if (stored?.token && Date.parse(stored.expiresAt) - this.#o.now() > RENEW_BEFORE_MS) return stored.token;
    const limit = { timeoutMs: READ_TIMEOUT_MS };
    const { stdout, code, stderr } = await this.#o.run(
      this.#o.t3Bin,
      [
        "auth",
        "session",
        "issue",
        "--subject",
        "mcp-client",
        "--scope",
        "orchestration:read",
        "--ttl",
        TOKEN_TTL,
        "--label",
        `${brand.name} (read-only)`,
        "--json",
      ],
      undefined,
      undefined,
      limit,
    );
    if (code !== 0) throw new Error(`t3 auth session issue exited with ${code}: ${(stderr || stdout).trim().slice(0, 300)}`);
    const issued = JSON.parse(stdout) as StoredToken;
    if (!issued.token || !issued.sessionId) throw new Error("t3 auth session issue returned no token");
    this.#storeToken({ token: issued.token, sessionId: issued.sessionId, expiresAt: issued.expiresAt });
    this.#mcpSession = null;
    if (stored?.sessionId) await this.#o.run(this.#o.t3Bin, ["auth", "session", "revoke", stored.sessionId], undefined, undefined, limit).catch(() => {});
    return issued.token;
  }

  #readToken(): StoredToken | null {
    try {
      if (!existsSync(this.#o.tokenFile)) return null;
      const t = JSON.parse(readFileSync(this.#o.tokenFile, "utf8")) as StoredToken;
      return t.expiresAt ? t : null;
    } catch {
      return null;
    }
  }

  #storeToken(t: StoredToken | null): void {
    mkdirSync(path.dirname(this.#o.tokenFile), { recursive: true, mode: 0o700 });
    // An expired placeholder makes the next call issue a fresh token (and revoke this one).
    const value = t ?? { ...(this.#readToken() ?? { token: "", sessionId: "" }), expiresAt: new Date(0).toISOString() };
    writeFileSync(this.#o.tokenFile, JSON.stringify(value), { mode: 0o600 });
    try {
      chmodSync(this.#o.tokenFile, 0o600);
    } catch {
      // Windows has no Unix modes; the file sits in the user's own profile folder.
    }
  }
}
