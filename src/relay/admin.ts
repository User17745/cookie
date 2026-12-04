// The relay's admin page: who's set up, what each worker is doing, what's waiting for a worker, the
// settings and recent activity, with allow, revoke, pause, resume and drop. It has its own port on
// 127.0.0.1 (RELAY_ADMIN_PORT, default 8788; 0 turns it off), so the tunnel never reaches it. To
// open it from elsewhere, put an HTTPS proxy in front (`tailscale serve`, an SSH tunnel) and list
// its host name in RELAY_ADMIN_HOSTS. See docs/RELAY.md, "Admin page".
//
// Guards, since anything on this machine and any web page in the admin's browser can reach it:
// - a password (RELAY_ADMIN_PASSWORD in the relay's .env; without one the page stays off). Signing
//   in gives a random session cookie (HttpOnly, SameSite=Strict) kept in memory for 12 hours; a
//   restart signs everyone out. After 5 wrong tries from one address, sign-in from there is locked
//   for a minute, doubling with each lock after that (up to 15 minutes); after 20 from everywhere
//   together, it's locked for everyone. Each try is counted before anything is awaited, so tries
//   sent all at once can't slip past the count. Shell access on this machine is admin access
//   anyway: the `pnpm relay` commands need no password;
// - the Host header must be this port on 127.0.0.1 or localhost, or a host listed in
//   RELAY_ADMIN_HOSTS (so DNS rebinding can't reach it);
// - a change must be a JSON POST with the x-relay-admin header (a web page can't send that to another
//   origin without a CORS preflight, which this server never allows), from this page's own origin;
// - the page only ever puts text in with textContent, and its CSP allows only its own script.
import { readFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Relay } from "./relay.ts";
import { securityLine, type RelayDb } from "./db.ts";
import { PROTOCOL } from "../shared/protocol.ts";

export const ADMIN_HEADER = "x-relay-admin";
/** Who the audit log says made a change from the page. */
export const ADMIN_ACTOR = "admin page";

const USER = /^[UW][A-Z0-9]{6,}$/;
const SCOPE = /^(?:[CGD][A-Z0-9]{6,}|all)$/;
const MAX_BODY = 10_000;
const ACTIVE = new Set(["queued", "running", "needs_input"]);
const COOKIE = "relay_admin";
export const SESSION_MS = 12 * 3600_000;
/** Wrong passwords from one address before sign-in is locked there, and how long the first lock lasts. */
export const MAX_TRIES = 5;
export const LOCK_MS = 60_000;
/** Each further lock on the same address lasts twice as long as the one before, up to this. */
export const MAX_LOCK_MS = 15 * 60_000;
/** Wrong passwords from every address together before sign-in is locked for everyone. */
export const GLOBAL_MAX_TRIES = 20;
/** Wrong tries are forgotten after this long with none; locks (for the doubling) after a quiet day. */
export const TRIES_FORGET_MS = 15 * 60_000;
export const LOCKS_FORGET_MS = 24 * 3600_000;
/** Addresses tracked at once; the oldest is dropped beyond this (the global count still holds). */
const MAX_SOURCES = 1000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const here = path.dirname(fileURLToPath(import.meta.url));
const ASSETS: Record<string, { file: string; type: string }> = {
  "/": { file: "admin.html", type: "text/html; charset=utf-8" },
  "/admin.js": { file: "admin.js", type: "text/javascript; charset=utf-8" },
  "/admin.css": { file: "admin.css", type: "text/css; charset=utf-8" },
  "/login.js": { file: "login.js", type: "text/javascript; charset=utf-8" },
};
/** What a visitor without a session may load: the sign-in page and what it needs. */
const PUBLIC = new Set(["/admin.css", "/login.js"]);

export interface AdminOptions {
  relay: Relay;
  db: RelayDb;
  /** The relay's settings as shown on the page. Secrets are shown only as "set" or "missing". */
  settings: Array<{ key: string; value: string }>;
  startedAt: number;
  /** The relay's latest log lines, oldest first. */
  recentLog: () => string[];
  /** The admin password (RELAY_ADMIN_PASSWORD). */
  password: string;
  /**
   * Extra host names (with port, as the browser sends them) the page answers to over HTTPS, from a
   * proxy in front of it, e.g. `office-mac.tail1234.ts.net:8446` for `tailscale serve`.
   */
  hosts?: string[];
  /** Where sign-ins and refused ones are logged as security lines. */
  log?: (line: string) => void;
  now?: () => number;
}

/** Wrong-password tries from one address, or from all of them together. */
interface Tries {
  /** Wrong tries since the last lock (or since they were forgotten). */
  wrong: number;
  /** Locks so far, for the doubling. */
  locks: number;
  lockedUntil: number;
  /** When the last try was counted. */
  lastAt: number;
}

/** Sessions and the wrong-password counts: per server, in memory. */
interface Gate {
  sessions: Map<string, number>;
  /** By the address a sign-in comes from (see sourceOf). */
  sources: Map<string, Tries>;
  /** Every address together: the ceiling when guesses come from many places. */
  all: Tries;
}

const noTries = (): Tries => ({ wrong: 0, locks: 0, lockedUntil: 0, lastAt: 0 });

/**
 * Counts one try against `t`, before its password is checked. Returns how long a lock it started
 * (0 for none): reaching `limit` locks for LOCK_MS, doubled for each earlier lock, up to MAX_LOCK_MS.
 */
function countTry(t: Tries, limit: number, now: number): number {
  if (now - t.lastAt > TRIES_FORGET_MS) t.wrong = 0;
  if (now - t.lastAt > LOCKS_FORGET_MS) t.locks = 0;
  t.lastAt = now;
  if (++t.wrong < limit) return 0;
  t.wrong = 0;
  t.locks++;
  const ms = Math.min(LOCK_MS * 2 ** (t.locks - 1), MAX_LOCK_MS);
  t.lockedUntil = now + ms;
  return ms;
}

/** One address's tries, made on first use. Keeps at most MAX_SOURCES, dropping the oldest. */
function triesFor(gate: Gate, from: string): Tries {
  let t = gate.sources.get(from);
  if (t) return t;
  if (gate.sources.size >= MAX_SOURCES) gate.sources.delete(gate.sources.keys().next().value!);
  t = noTries();
  gate.sources.set(from, t);
  return t;
}

/**
 * Where a sign-in comes from: the connecting address. Through a proxy listed in RELAY_ADMIN_HOSTS
 * (which connects from this machine), the address the proxy appended last to X-Forwarded-For, when
 * it sets one. Anyone can send that header, so it's believed only from a listed proxy's host on
 * this machine; a forged one there is still one of the proxy's clients, and the global count holds.
 */
function sourceOf(req: IncomingMessage, viaProxy: boolean): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!viaProxy || !LOOPBACK.has(peer)) return peer;
  const last = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .at(-1);
  return last && /^[0-9A-Fa-f:.]{2,45}$/.test(last) ? last : peer;
}

/** The admin page's http server (not listening yet). */
export function adminServer(o: AdminOptions): Server {
  if (!o.password) throw new Error("the admin page needs a password (RELAY_ADMIN_PASSWORD)");
  const gate: Gate = { sessions: new Map(), sources: new Map(), all: noTries() };
  const server: Server = createServer((req, res) => {
    handle(o, gate, server, req, res).catch((err) => {
      if (!res.headersSent) json(res, 500, { error: (err as Error).message ?? "error" });
      else res.destroy();
    });
  });
  return server;
}

/** Same length, compared in constant time, so the answer's timing gives nothing away. */
function samePassword(given: string, real: string): boolean {
  const h = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(h(given), h(real));
}

function sessionOf(req: IncomingMessage, gate: Gate, now: number): string | null {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,100})`).exec(req.headers.cookie ?? "");
  if (!m) return null;
  const until = gate.sessions.get(m[1]!);
  if (!until || until < now) {
    gate.sessions.delete(m[1]!);
    return null;
  }
  return m[1]!;
}

async function handle(o: AdminOptions, gate: Gate, server: Server, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const port = (server.address() as AddressInfo | null)?.port;
  const local = [`127.0.0.1:${port}`, `localhost:${port}`];
  const proxied = o.hosts ?? [];
  const host = req.headers.host ?? "";
  if (!port || (!local.includes(host) && !proxied.includes(host))) return void res.writeHead(421).end("wrong host");
  // Through an HTTPS proxy the cookie is marked Secure, so it's never sent over plain http.
  const secure = proxied.includes(host) ? "; Secure" : "";
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  const url = new URL(req.url ?? "/", "http://admin");
  const now = (o.now ?? Date.now)();
  const log = o.log ?? (() => {});
  const session = sessionOf(req, gate, now);
  const origin = req.headers.origin;
  const origins = [...local.map((h) => `http://${h}`), ...proxied.map((h) => `https://${h}`)];
  const fromPage =
    req.headers[ADMIN_HEADER] === "1" && String(req.headers["content-type"]).startsWith("application/json") && (!origin || origins.includes(origin));

  if (req.method === "POST" && url.pathname === "/login") {
    if (!fromPage) return json(res, 403, { error: "sign in from the admin page" });
    const from = sourceOf(req, proxied.includes(host));
    const where = { from, host };
    const mine = triesFor(gate, from);
    const lockedUntil = Math.max(mine.lockedUntil, gate.all.lockedUntil);
    if (lockedUntil > now) return json(res, 429, { error: "locked", retryInMs: lockedUntil - now });
    // Counted as wrong now, before the body is awaited, so tries sent all at once can't all get
    // past the limit; taken back below if the password is right.
    const myLock = countTry(mine, MAX_TRIES, now);
    const allLock = countTry(gate.all, GLOBAL_MAX_TRIES, now);
    const body = await readJson(req);
    const given = typeof body?.password === "string" ? body.password : "";
    if (!given || !samePassword(given, o.password)) {
      log(securityLine("admin_login_refused", { ...where, tries: String(mine.wrong || MAX_TRIES) }));
      if (myLock) log(securityLine("admin_login_locked", { ...where, forSeconds: String(myLock / 1000) }));
      if (allLock) log(securityLine("admin_login_locked", { scope: "everyone", forSeconds: String(allLock / 1000) }));
      if (myLock || allLock) return json(res, 429, { error: "locked", retryInMs: Math.max(myLock, allLock) });
      return json(res, 401, { error: "wrong password", triesLeft: MAX_TRIES - mine.wrong });
    }
    // The right password: this try wasn't a wrong one after all.
    gate.sources.delete(from);
    if (allLock) {
      gate.all.lockedUntil = 0;
      gate.all.locks--;
    } else gate.all.wrong = Math.max(0, gate.all.wrong - 1);
    for (const [t, until] of gate.sessions) if (until < now) gate.sessions.delete(t);
    const token = randomBytes(32).toString("base64url");
    gate.sessions.set(token, now + SESSION_MS);
    log(securityLine("admin_login", where));
    res.setHeader("Set-Cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/logout") {
    if (!fromPage) return json(res, 403, { error: "sign out from the admin page" });
    if (session) gate.sessions.delete(session);
    res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
    return json(res, 200, { ok: true });
  }

  // Not signed in: the sign-in page (any page path), its files, and nothing else.
  if (!session) {
    if (req.method === "GET" && PUBLIC.has(url.pathname)) return asset(res, url.pathname);
    if (req.method === "GET" && !url.pathname.startsWith("/api/"))
      return void res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(readFileSync(path.join(here, "admin", "login.html")));
    return json(res, 401, { error: "signed out" });
  }

  if (req.method === "GET") {
    const asset = ASSETS[url.pathname];
    if (asset) return void res.writeHead(200, { "Content-Type": asset.type }).end(readFileSync(path.join(here, "admin", asset.file)));
    if (url.pathname === "/api/state") return json(res, 200, await state(o));
    return void res.writeHead(404).end("not found");
  }
  if (req.method !== "POST" || !url.pathname.startsWith("/api/")) return void res.writeHead(405).end("not allowed");

  if (!fromPage) {
    return json(res, 403, { error: "changes come from the admin page only" });
  }
  const body = await readJson(req);
  if (!body) return json(res, 400, { error: "bad request body" });
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");

  switch (url.pathname) {
    case "/api/allow": {
      const user = str("user");
      if (!USER.test(user)) return json(res, 400, { error: "a Slack member ID looks like U0123ABCD" });
      // Allowing someone also DMs them an invite (the one-line install that pairs them, no code).
      const invited = await o.relay.invite(user, ADMIN_ACTOR);
      return json(res, 200, { ok: true, invited });
    }
    case "/api/revoke": {
      const user = str("user");
      if (!USER.test(user)) return json(res, 400, { error: "bad member ID" });
      o.relay.revoke(user, ADMIN_ACTOR);
      return json(res, 200, { ok: true });
    }
    case "/api/pause":
    case "/api/resume": {
      const scope = str("scope");
      if (!SCOPE.test(scope)) return json(res, 400, { error: `a channel ID looks like C0123ABCD, or use "all"` });
      const key = scope === "all" ? "*" : scope;
      if (url.pathname === "/api/pause") o.db.pause(key, str("reason").slice(0, 200) || undefined, ADMIN_ACTOR);
      else o.db.resume(key, ADMIN_ACTOR);
      return json(res, 200, { ok: true });
    }
    case "/api/drop": {
      const owner = str("owner");
      const id = str("id");
      if (!USER.test(owner) || !id) return json(res, 400, { error: "bad request" });
      const dropped = await o.relay.dropHeld(owner, id, ADMIN_ACTOR);
      return json(res, dropped ? 200 : 404, dropped ? { ok: true } : { error: "it isn't waiting any more" });
    }
    default:
      return json(res, 404, { error: "unknown action" });
  }
}

/** Everything the page shows, in one read. Message text is never part of it: the relay doesn't keep any. */
export async function state(o: AdminOptions) {
  const now = (o.now ?? Date.now)();
  const view = o.relay.adminView();
  const roster = o.db.roster();
  const runs = o.db.runs();
  const quota = o.relay.quotaView();
  const users = new Set([...roster.map((r) => r.user), ...runs.map((r) => r.owner), ...view.held.map((h) => h.owner), ...quota.topOwners.map((t) => t.owner)]);
  const names: Record<string, string> = {};
  await Promise.all([...users].map(async (u) => (names[u] = await o.relay.nameOf(u).catch(() => u))));
  const conns = new Map(view.connected.map((c) => [c.owner, c]));
  return {
    now,
    // Readiness carries the version, the git commit, and any warning (a second relay on the app).
    relay: {
      protocol: PROTOCOL,
      startedAt: o.startedAt,
      ...view.readiness,
      delivering: view.delivering,
      pairingWaiting: view.pairingWaiting,
    },
    names,
    people: roster.map((r) => ({
      ...r,
      connected: conns.has(r.user),
      unacked: conns.get(r.user)?.unacked ?? 0,
      live: runs.filter((x) => x.owner === r.user && ACTIVE.has(x.status)).length,
      held: view.held.filter((h) => h.owner === r.user).length,
    })),
    runs,
    held: view.held,
    pauses: o.db.pauses(),
    /** Slack calls a minute by method, recent 429s, paused clients, top callers, merged status edits. */
    quota,
    audit: o.db.auditLog(100),
    settings: o.settings,
    log: o.recentLog().slice(-200),
  };
}

function asset(res: ServerResponse, pathname: string): void {
  const a = ASSETS[pathname]!;
  res.writeHead(200, { "Content-Type": a.type }).end(readFileSync(path.join(here, "admin", a.file)));
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
