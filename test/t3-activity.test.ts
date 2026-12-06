import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { T3Activity } from "../src/agent/t3-activity.ts";
import type { RunOptions } from "../src/agent/t3.ts";

/** A fake local T3: its runtime file, `t3 auth session` commands, and the /mcp endpoint. */
function fakeT3(activity: Array<{ type: string; status?: string }>) {
  const home = mkdtempSync(path.join(os.tmpdir(), "slacko-t3-"));
  mkdirSync(path.join(home, "userdata"));
  writeFileSync(path.join(home, "userdata", "server-runtime.json"), JSON.stringify({ origin: "http://127.0.0.1:3773" }));
  const commands: string[][] = [];
  const runOptions: Array<RunOptions | undefined> = [];
  let issued = 0;
  const run = async (_bin: string, args: string[], _stdin?: string, _env?: NodeJS.ProcessEnv, opts?: RunOptions) => {
    commands.push(args);
    runOptions.push(opts);
    if (args[2] === "issue") {
      issued++;
      return {
        stdout: JSON.stringify({ token: `tok${issued}`, sessionId: `s${issued}`, expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() }),
        stderr: "",
        code: 0,
      };
    }
    return { stdout: "", stderr: "", code: 0 };
  };
  const seen: Array<{ auth: string; method: string; session: string | null }> = [];
  const state = { activity, rejectToken: null as string | null };
  const fetchFn = (async (_url: URL, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const body = JSON.parse(String(init.body));
    seen.push({ auth: headers.Authorization!, method: body.method, session: headers["mcp-session-id"] ?? null });
    if (headers.Authorization === `Bearer ${state.rejectToken}`) return new Response("unauthorized", { status: 401 });
    if (body.method === "initialize")
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
        headers: { "mcp-session-id": "m1", "content-type": "application/json" },
      });
    if (!body.id) return new Response("", { status: 202 });
    const text = JSON.stringify({ items: state.activity });
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
  const tokenFile = path.join(home, "slacko", "t3-read.json");
  const activityReader = new T3Activity({ t3Bin: "t3", t3Home: home, tokenFile, run, fetch: fetchFn, log: () => {} });
  return { activityReader, commands, runOptions, seen, state, tokenFile };
}

describe("T3Activity", () => {
  it("reports the label of a private-detail card only while it waits", async () => {
    const t = fakeT3([{ type: "secret_request", status: "waiting", title: "Customer email" } as { type: string; status?: string }]);
    expect(await t.activityReader.waitingSecret("th1")).toBe("Customer email");
    t.state.activity = [{ type: "secret_request", status: "completed" }];
    expect(await t.activityReader.waitingSecret("th1")).toBeNull();
    t.state.activity = [{ type: "reasoning" }];
    expect(await t.activityReader.waitingSecret("th1")).toBeNull();
  });

  it("reports compacting only while the newest compaction hasn't finished", async () => {
    const t = fakeT3([{ type: "compaction", status: "running" }, { type: "assistant_message" }]);
    expect(await t.activityReader.compacting("th1")).toBe(true);
    t.state.activity = [{ type: "assistant_message" }, { type: "compaction", status: "completed" }, { type: "compaction", status: "running" }];
    expect(await t.activityReader.compacting("th1")).toBe(false);
    t.state.activity = [{ type: "reasoning" }];
    expect(await t.activityReader.compacting("th1")).toBe(false);
  });

  it("issues one read-only token, keeps it private, and reuses it", async () => {
    const t = fakeT3([]);
    await t.activityReader.compacting("th1");
    await t.activityReader.compacting("th1");
    const issues = t.commands.filter((c) => c[2] === "issue");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toEqual(expect.arrayContaining(["--scope", "orchestration:read", "--subject", "mcp-client"]));
    expect(issues[0]).not.toContain("orchestration:operate");
    expect(JSON.parse(readFileSync(t.tokenFile, "utf8")).token).toBe("tok1");
    if (process.platform !== "win32") expect(statSync(t.tokenFile).mode & 0o777).toBe(0o600);
    expect(t.seen.every((s) => s.auth === "Bearer tok1")).toBe(true);
    expect(t.seen.filter((s) => s.method === "initialize")).toHaveLength(1); // MCP session reused
  });

  it("gets a new token when the old one is revoked, and revokes the old session", async () => {
    const t = fakeT3([{ type: "compaction", status: "running" }]);
    await t.activityReader.compacting("th1");
    t.state.rejectToken = "tok1";
    expect(await t.activityReader.compacting("th1")).toBe(true);
    expect(t.commands.filter((c) => c[2] === "issue")).toHaveLength(2);
    expect(t.commands).toContainEqual(["auth", "session", "revoke", "s1"]);
  });

  it("gives every t3 auth command a time limit, so a hung one can't stop polling", async () => {
    // The supervisor's poll awaits waitingSecret, which can issue (and revoke) a token on the way.
    const t = fakeT3([]);
    await t.activityReader.waitingSecret("th1");
    t.state.rejectToken = "tok1";
    await t.activityReader.waitingSecret("th1");
    expect(t.commands.map((c) => c[2])).toEqual(expect.arrayContaining(["issue", "revoke"]));
    for (const opts of t.runOptions) expect(opts?.timeoutMs).toBeGreaterThan(0);
  });

  it("never throws: without T3 it just says no", async () => {
    const reader = new T3Activity({ t3Bin: "t3", t3Home: "/nonexistent", tokenFile: path.join(os.tmpdir(), "nope", "t.json"), log: () => {} });
    expect(await reader.compacting("th1")).toBe(false);
  });
});
