// The admin page's HTTP server (src/relay/admin.ts) on its own: request checks, security headers
// and cookies, the error path, and the sign-in locks. It runs against a real RelayDb(":memory:")
// and the shared fake relay (test/fixtures/admin-state.ts), so nothing here connects to Slack. The end-to-end admin page tests, with
// a real relay and workers, are in relay.test.ts ("admin page").
import { Agent, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ACTION_NAMES,
  ADMIN_ACTOR,
  ADMIN_HEADER,
  type AdminAnswers,
  type AdminOptions,
  adminServer,
  BACKUP_GAP_MS,
  GLOBAL_MAX_TRIES,
  LOCK_MS,
  MAX_LOCK_MS,
  MAX_SOURCES,
  MAX_TRIES,
  SESSION_MS,
} from "../src/relay/admin.ts";
import { RelayDb } from "../src/relay/db.ts";
import { ADMIN, CHANNEL, type FakeRelay, fakeRelay, PERSON } from "./fixtures/admin-state.ts";

const PASSWORD = "correct horse battery";
const PROXY = "machine.tailnet.ts.net:8446";

/** One HTTP answer: status, headers and body text. */
interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

describe("admin server", () => {
  let now: number;
  let db: RelayDb;
  let server: Server;
  let port: number;
  let cookie: string;
  let log: string[];
  let fake: FakeRelay;
  /** Keeps connections open between requests, so the long loops below stay quick. */
  let agent: Agent;
  /** The server's options (a test can take runBackup away), and the backups "Back up now" made. */
  let opts: AdminOptions;
  let backupsMade: number;
  /** What a backup does: by default it works, in a folder under a made-up home. */
  let backupRun: () => { file: string; kept: number };

  /**
   * A request with any method, path, headers and body (fetch can't set Host). The Host header is
   * 127.0.0.1:<port> unless one is given.
   */
  const send = (method: string, p: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<Answer>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: p, method, headers, agent }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
      });
      req.on("error", reject);
      req.end(body);
    });

  /** A change as the page sends it: JSON, the x-relay-admin header and the session cookie. */
  const change = (action: string, body: string, extra: Record<string, string> = {}) =>
    send("POST", `/api/${action}`, { "content-type": "application/json", [ADMIN_HEADER]: "1", cookie, ...extra }, body);

  /** A sign-in as the page sends it; `headers` can add a proxy's Host and X-Forwarded-For. */
  const signIn = async (password: string, headers: Record<string, string> = {}) => {
    const r = await send("POST", "/login", { "content-type": "application/json", [ADMIN_HEADER]: "1", ...headers }, JSON.stringify({ password }));
    return { ...r, body: JSON.parse(r.text || "{}") as Record<string, unknown> };
  };
  const viaProxy = (from: string) => ({ host: PROXY, "x-forwarded-for": from });

  beforeEach(async () => {
    now = Date.UTC(2026, 11, 1, 10);
    db = new RelayDb(":memory:", () => now);
    log = [];
    fake = fakeRelay(db, ADMIN);
    agent = new Agent({ keepAlive: true });
    backupsMade = 0;
    backupRun = () => ({ file: `/home/someone/backups/relay-${backupsMade}.db`, kept: 3 });
    opts = {
      relay: fake.relay,
      db,
      password: PASSWORD,
      hosts: [PROXY],
      log: (l) => log.push(l),
      startedAt: now,
      recentLog: () => [],
      settings: [],
      now: () => now,
      runBackup: () => {
        const made = backupRun();
        backupsMade++;
        return made;
      },
    };
    server = adminServer(opts);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
    const set = String((await signIn(PASSWORD)).headers["set-cookie"] ?? "");
    cookie = set.split(";")[0]!;
    log.length = 0;
  });
  afterEach(async () => {
    agent.destroy();
    await new Promise((r) => server.close(r));
  });

  describe("request checks", () => {
    /** What a refused request must leave alone. */
    const snapshot = () => ({ roster: db.roster(), pauses: db.pauses(), audit: db.auditLog(1000).length, invites: db.pendingInvites() });

    const json = { "content-type": "application/json", [ADMIN_HEADER]: "1" };
    const cases: Array<{ name: string; req: () => Promise<Answer>; status: number; error?: string }> = [
      {
        name: "a body over the limit",
        req: () => change("allow", JSON.stringify({ user: PERSON, pad: "x".repeat(20_000) })),
        status: 413,
        error: "request too big",
      },
      { name: "a body that isn't JSON", req: () => change("pause", "{nope"), status: 400, error: "bad request body" },
      { name: "a JSON array", req: () => change("pause", JSON.stringify([CHANNEL])), status: 400, error: "bad request body" },
      { name: "JSON null", req: () => change("pause", "null"), status: 400, error: "bad request body" },
      {
        name: "text/plain with the header",
        req: () => send("POST", "/api/pause", { "content-type": "text/plain", [ADMIN_HEADER]: "1", cookie }, JSON.stringify({ scope: "all" })),
        status: 403,
      },
      {
        name: "no Content-Type",
        req: () => send("POST", "/api/pause", { [ADMIN_HEADER]: "1", cookie }, JSON.stringify({ scope: "all" })),
        status: 403,
      },
      {
        name: "no x-relay-admin header",
        req: () => send("POST", "/api/pause", { "content-type": "application/json", cookie }, JSON.stringify({ scope: "all" })),
        status: 403,
      },
      { name: "the header with another value", req: () => change("pause", JSON.stringify({ scope: "all" }), { [ADMIN_HEADER]: "true" }), status: 403 },
      { name: "another site's origin", req: () => change("pause", JSON.stringify({ scope: "all" }), { origin: "http://evil.example" }), status: 403 },
      { name: "an unknown action", req: () => change("foo", "{}"), status: 404, error: "unknown action" },
      { name: "an inherited property name", req: () => change("constructor", "{}"), status: 404, error: "unknown action" },
      { name: "GET on an action", req: () => send("GET", "/api/revoke", { cookie }), status: 405 },
      { name: "PUT on an action", req: () => send("PUT", "/api/pause", { ...json, cookie }, JSON.stringify({ scope: "all" })), status: 405 },
      { name: "POST to /api/state", req: () => change("state", "{}"), status: 405 },
      { name: "signed out", req: () => change("pause", JSON.stringify({ scope: "all" }), { cookie: "" }), status: 401, error: "signed out" },
      { name: "revoke: not a member ID", req: () => change("revoke", JSON.stringify({ user: "bob" })), status: 400, error: "bad member ID" },
      { name: "revoke: lower case", req: () => change("revoke", JSON.stringify({ user: PERSON.toLowerCase() })), status: 400, error: "bad member ID" },
      { name: "revoke: a number", req: () => change("revoke", JSON.stringify({ user: 123 })), status: 400, error: "bad member ID" },
      { name: "revoke: a channel ID", req: () => change("revoke", JSON.stringify({ user: CHANNEL })), status: 400, error: "bad member ID" },
      { name: "drop: bad owner", req: () => change("drop", JSON.stringify({ owner: "x", id: "r1" })), status: 400, error: "bad request" },
      { name: "drop: no id", req: () => change("drop", JSON.stringify({ owner: PERSON, id: "  " })), status: 400, error: "bad request" },
      { name: "drop: id not a string", req: () => change("drop", JSON.stringify({ owner: PERSON, id: 7 })), status: 400, error: "bad request" },
      { name: "pause: a channel name", req: () => change("pause", JSON.stringify({ scope: "general" })), status: 400 },
      { name: "pause: ALL in capitals", req: () => change("pause", JSON.stringify({ scope: "ALL" })), status: 400 },
      { name: "pause: no scope", req: () => change("pause", "{}"), status: 400 },
      { name: "resume: a member ID", req: () => change("resume", JSON.stringify({ scope: PERSON })), status: 400 },
      { name: "allow: not a member ID", req: () => change("allow", JSON.stringify({ user: "<@U0123ABCD>" })), status: 400 },
    ];

    it.each(cases)("$name: $status with a JSON error, and nothing changes", async ({ req, status, error }) => {
      db.allow(PERSON, "admin");
      db.pause(CHANNEL, "release freeze", "admin");
      const before = snapshot();
      const r = await req();
      expect(r.status).toBe(status);
      expect(r.headers["content-type"]).toBe("application/json");
      const body = JSON.parse(r.text) as { error?: unknown };
      expect(typeof body.error).toBe("string");
      if (error) expect(body.error).toBe(error);
      expect(snapshot()).toEqual(before);
      expect(fake.calls).toEqual([]);
    });

    it("serves the tab's icon to anyone, as the sign-in page needs it too", async () => {
      const r = await send("GET", "/favicon.png");
      expect(r.status).toBe(200);
      expect(r.headers["content-type"]).toBe("image/png");
      expect(r.text.length).toBeGreaterThan(1000);
    });

    it("serves the sign-in page's big avatar to anyone", async () => {
      const r = await send("GET", "/avatar.png");
      expect(r.status).toBe(200);
      expect(r.headers["content-type"]).toBe("image/png");
      expect(r.text.length).toBeGreaterThan(10_000);
    });

    it("serves the theme script to anyone, as the sign-in page applies the theme too", async () => {
      const r = await send("GET", "/theme.js");
      expect(r.status).toBe(200);
      expect(r.headers["content-type"]).toBe("text/javascript; charset=utf-8");
      expect(r.text).toContain("relay-admin-theme");
    });

    it("signed in, a page path that doesn't exist is a plain 404, and a POST to a page is a 405", async () => {
      const missing = await send("GET", "/nope", { cookie });
      expect(missing.status).toBe(404);
      expect(missing.text).toBe("not found");
      const post = await send("POST", "/", { ...json, cookie }, "{}");
      expect(post.status).toBe(405);
    });

    it("sign-out without the header is refused, and the session still works", async () => {
      const r = await send("POST", "/logout", { "content-type": "application/json", cookie }, "{}");
      expect(r.status).toBe(403);
      expect(JSON.parse(r.text)).toEqual({ error: "sign out from the admin page" });
      expect(r.headers["set-cookie"]).toBeUndefined();
      expect((await send("GET", "/api/state", { cookie })).status).toBe(200);
    });

    it("a sign-in without the header is refused and isn't counted as a try", async () => {
      for (let i = 0; i < MAX_TRIES + 1; i++)
        expect((await send("POST", "/login", { "content-type": "application/json" }, JSON.stringify({ password: "guess" }))).status).toBe(403);
      expect((await signIn("guess")).body).toEqual({ error: "wrong password", triesLeft: MAX_TRIES - 1, nextLockMs: LOCK_MS });
    });

    it("a sign-in body over the limit is a 413 that still counts as a wrong try", async () => {
      const r = await send("POST", "/login", { "content-type": "application/json", [ADMIN_HEADER]: "1" }, JSON.stringify({ password: "x".repeat(20_000) }));
      expect(r.status).toBe(413);
      expect(r.headers.connection).toBe("close");
      expect((await signIn("guess")).body).toMatchObject({ triesLeft: MAX_TRIES - 2 });
    });

    it("answers sent before the body is read close the connection, and the server keeps answering", async () => {
      for (let i = 0; i < MAX_TRIES; i++) await signIn(`guess${i}`);
      const locked = await signIn(PASSWORD);
      expect(locked.status).toBe(429);
      expect(locked.headers.connection).toBe("close");
      const refused = await send("POST", "/login", { "content-type": "application/json" }, JSON.stringify({ password: "guess" }));
      expect(refused.status).toBe(403);
      expect(refused.headers.connection).toBe("close");
      const signedOut = await send("POST", "/api/pause", { "content-type": "application/json", [ADMIN_HEADER]: "1" }, JSON.stringify({ scope: "all" }));
      expect(signedOut.status).toBe(401);
      expect(signedOut.headers.connection).toBe("close");
      // A GET has no body to wait for: its connection stays open.
      expect((await send("GET", "/api/state")).headers.connection).not.toBe("close");
      expect((await send("GET", "/api/state", { cookie })).status).toBe(200);
    });

    it("stops reading an endless sign-in body instead of draining it all", async () => {
      // 2 MB, past what's drained for a 413: the server answers and closes, or the socket is cut.
      const outcome = await new Promise<string>((resolve) => {
        const req = httpRequest(
          { host: "127.0.0.1", port, path: "/login", method: "POST", headers: { "content-type": "application/json", [ADMIN_HEADER]: "1" } },
          (res) => {
            res.resume();
            resolve(String(res.statusCode));
          },
        );
        req.on("error", () => resolve("closed"));
        req.end(`{"password":"${"x".repeat(2_000_000)}"}`);
      });
      expect(["413", "closed"]).toContain(outcome);
    });
  });

  describe("every action", () => {
    /**
     * A request each action accepts, what it needs first, and the audit row it leaves. Every action
     * needs a row (the first test, and the type, check it): a new action fails here until it's added.
     */
    const valid: Record<keyof AdminAnswers, { setup?: () => void; body: Record<string, unknown>; audit: string }> = {
      allow: { body: { user: PERSON }, audit: "invite" },
      revoke: { setup: () => db.allow(PERSON, "admin"), body: { user: PERSON }, audit: "revoke" },
      pause: { body: { scope: CHANNEL, reason: "release freeze" }, audit: "pause" },
      resume: { setup: () => db.pause(CHANNEL, undefined, "admin"), body: { scope: CHANNEL }, audit: "resume" },
      drop: {
        setup: () => fake.view.held.push({ owner: PERSON, id: "q-1", at: now, channel: CHANNEL, trigger: "dm", messages: 1 }),
        body: { owner: PERSON, id: "q-1" },
        audit: "drop",
      },
      backup: { body: {}, audit: "backup" },
      unpair: {
        setup: () => {
          db.allow(PERSON, "admin");
          db.redeemInvite(db.createInvite(PERSON, "admin").token, "key-person");
        },
        body: { user: PERSON },
        audit: "unpair",
      },
      cancel_invites: {
        setup: () => {
          db.allow(PERSON, "admin");
          db.createInvite(PERSON, "admin");
        },
        body: { user: PERSON },
        audit: "invite_cancelled",
      },
      logout_others: { body: {}, audit: "logout_others" },
    };
    const snapshot = () => ({
      roster: db.roster(),
      pauses: db.pauses(),
      audit: db.auditLog(1000),
      invites: db.pendingInvites(),
      held: [...fake.view.held],
      backups: backupsMade,
    });

    it("has a valid request for every action", () => {
      expect(Object.keys(valid).sort()).toEqual([...ACTION_NAMES].sort());
    });

    it.each(ACTION_NAMES)("%s: refused, and nothing changes, when signed out, without the header, from another origin, as a GET or too big", async (name) => {
      const { setup, body } = valid[name];
      setup?.();
      const before = snapshot();
      const refusals: Array<[string, () => Promise<Answer>, number]> = [
        ["signed out", () => change(name, JSON.stringify(body), { cookie: "" }), 401],
        ["no header", () => send("POST", `/api/${name}`, { "content-type": "application/json", cookie }, JSON.stringify(body)), 403],
        ["another origin", () => change(name, JSON.stringify(body), { origin: "http://evil.example" }), 403],
        ["GET", () => send("GET", `/api/${name}`, { cookie }), 405],
        ["too big", () => change(name, JSON.stringify({ ...body, pad: "x".repeat(20_000) })), 413],
      ];
      for (const [why, req, status] of refusals) {
        const r = await req();
        expect(r.status, why).toBe(status);
        expect(typeof (JSON.parse(r.text) as { error?: unknown }).error, why).toBe("string");
      }
      expect(snapshot()).toEqual(before);
      expect(fake.calls).toEqual([]);
    });

    it.each(ACTION_NAMES)("%s: a valid request works, and the audit log says the admin page made it", async (name) => {
      const { setup, body, audit } = valid[name];
      setup?.();
      const r = await change(name, JSON.stringify(body));
      expect(r.status, r.text).toBe(200);
      expect(JSON.parse(r.text)).toMatchObject({ ok: true });
      expect(db.auditLog(1)[0]).toMatchObject({ action: audit, actor: ADMIN_ACTOR });
      // Changes made through the relay are made as the admin page too.
      for (const call of fake.calls) expect(call.actor).toBe(ADMIN_ACTOR);
    });
  });

  describe("security headers and the cookie", () => {
    const HEADERS = {
      "content-security-policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    };

    it.each([
      ["the page", "GET", "/", true],
      ["the page's script", "GET", "/admin.js", true],
      ["the sign-in page", "GET", "/", false],
      ["the state", "GET", "/api/state", true],
      ["signed out of the API", "GET", "/api/state", false],
      ["an unknown action", "POST", "/api/foo", true],
      ["a missing page", "GET", "/nope", true],
    ] as const)("%s carries every security header", async (_name, method, p, signedIn) => {
      const r = await send(
        method,
        p,
        { "content-type": "application/json", [ADMIN_HEADER]: "1", ...(signedIn ? { cookie } : {}) },
        method === "POST" ? "{}" : undefined,
      );
      for (const [k, v] of Object.entries(HEADERS)) expect(r.headers[k], k).toBe(v);
    });

    it("the session cookie is HttpOnly, SameSite=Strict, for the whole site, for 12 hours; Secure only through a listed proxy", async () => {
      const local = String((await signIn(PASSWORD)).headers["set-cookie"]);
      expect(local).toMatch(new RegExp(`^relay_admin_${port}=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}$`));
      // Through the proxy: the __Host- prefix (Secure, Path=/, no Domain), still the page's own port.
      const proxied = String((await signIn(PASSWORD, viaProxy("100.64.0.1"))).headers["set-cookie"]);
      expect(proxied).toMatch(
        new RegExp(`^__Host-relay_admin_${port}=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}; Secure$`),
      );
      expect(proxied).not.toContain("Domain");
      // Two sign-ins, two different sessions.
      expect(proxied.split(";")[0]).not.toBe(local.split(";")[0]);
    });

    it("sign-out clears the cookie with the same attributes, and ends the session", async () => {
      const out = await send("POST", "/logout", { "content-type": "application/json", [ADMIN_HEADER]: "1", cookie }, "{}");
      expect(out.status).toBe(200);
      expect(out.headers["set-cookie"]).toEqual([`relay_admin_${port}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`]);
      expect((await send("GET", "/api/state", { cookie })).status).toBe(401);
      const proxied = await send("POST", "/logout", { "content-type": "application/json", [ADMIN_HEADER]: "1", host: PROXY }, "{}");
      expect(proxied.headers["set-cookie"]).toEqual([`__Host-relay_admin_${port}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure`]);
    });

    it("the proxy's cookie name and the local one aren't interchangeable", async () => {
      const token = cookie.slice(cookie.indexOf("=") + 1);
      expect((await send("GET", "/api/state", { cookie: `__Host-relay_admin_${port}=${token}`, host: PROXY })).status).toBe(200);
      expect((await send("GET", "/api/state", { cookie: `relay_admin_${port}=${token}`, host: PROXY })).status).toBe(401);
      expect((await send("GET", "/api/state", { cookie: `__Host-relay_admin_${port}=${token}` })).status).toBe(401);
    });

    it("two pages on one machine keep their own sessions in one browser (one cookie jar)", async () => {
      const second = adminServer({ ...opts });
      await new Promise<void>((r) => second.listen(0, "127.0.0.1", r));
      const port2 = (second.address() as AddressInfo).port;
      try {
        /** A browser's cookie jar for 127.0.0.1: cookies by name, whatever the port (as browsers keep them). */
        const jar = new Map<string, string>();
        const keep = (set: string | string[] | undefined) => {
          for (const c of [set ?? []].flat()) {
            const [pair] = c.split(";");
            const i = pair!.indexOf("=");
            jar.set(pair!.slice(0, i), pair!.slice(i + 1));
          }
        };
        const header = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
        const on = (p: number, method: string, path: string, body?: string) =>
          new Promise<Answer>((resolve, reject) => {
            const req = httpRequest(
              { host: "127.0.0.1", port: p, path, method, agent, headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", cookie: header() } },
              (res) => {
                let text = "";
                res.on("data", (c) => (text += c));
                res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
              },
            );
            req.on("error", reject);
            req.end(body);
          });
        keep((await on(port, "POST", "/login", JSON.stringify({ password: PASSWORD }))).headers["set-cookie"]);
        keep((await on(port2, "POST", "/login", JSON.stringify({ password: PASSWORD }))).headers["set-cookie"]);
        expect([...jar.keys()].sort()).toEqual([`relay_admin_${port}`, `relay_admin_${port2}`].sort());
        expect((await on(port, "GET", "/api/state")).status).toBe(200);
        expect((await on(port2, "GET", "/api/state")).status).toBe(200);
        // Signing out of one leaves the other signed in.
        keep((await on(port2, "POST", "/logout", "{}")).headers["set-cookie"]);
        expect((await on(port2, "GET", "/api/state")).status).toBe(401);
        expect((await on(port, "GET", "/api/state")).status).toBe(200);
      } finally {
        await new Promise((r) => second.close(r));
      }
    });

    it("finds the session cookie among other cookies, and only under its own name", async () => {
      const name = `relay_admin_${port}`;
      const token = cookie.slice(`${name}=`.length);
      expect((await send("GET", "/api/state", { cookie: `theme=dark; other=1; ${name}=${token}` })).status).toBe(200);
      expect((await send("GET", "/api/state", { cookie: `theme=dark;${name}=${token}; last=x` })).status).toBe(200);
      expect((await send("GET", "/api/state", { cookie: `x${name}=${token}` })).status).toBe(401);
      expect((await send("GET", "/api/state", { cookie: `theme=${name}=${token}` })).status).toBe(401);
      expect((await send("GET", "/api/state", { cookie: `${name}=${"a".repeat(43)}` })).status).toBe(401);
      // Another port's cookie (another relay's page) isn't this page's session.
      expect((await send("GET", "/api/state", { cookie: `relay_admin_${port + 1}=${token}` })).status).toBe(401);
      expect((await send("GET", "/api/state", { cookie: `relay_admin=${token}` })).status).toBe(401);
    });
  });

  describe("revoke", () => {
    it("refuses the relay's admin however RELAY_ADMIN_SLACK_ID is written (a mention, lower case)", async () => {
      db.allow(ADMIN);
      for (const written of [`<@${ADMIN}>`, ` ${ADMIN.toLowerCase()} `]) {
        fake.view.adminId = written;
        const r = await change("revoke", JSON.stringify({ user: ADMIN }));
        expect(r.status, written).toBe(400);
      }
      expect(fake.calls).toEqual([]);
      expect(db.isAllowed(ADMIN)).toBe(true);
    });

    it("revokes someone with an open invite, and 404s once nothing of theirs is left", async () => {
      db.allow(PERSON);
      db.createInvite(PERSON, "admin");
      const r = await change("revoke", JSON.stringify({ user: PERSON }));
      expect(r.status).toBe(200);
      // Never paired: no DM, so the page can say there was nobody's machine to tell.
      expect(JSON.parse(r.text)).toEqual({ ok: true, told: null });
      expect(db.pendingInvites()).toEqual([]);
      const again = await change("revoke", JSON.stringify({ user: PERSON }));
      expect(again.status).toBe(404);
      expect(JSON.parse(again.text)).toEqual({ error: "they aren't on the list, paired or invited" });
    });

    it("says whether someone with a machine was told: their DM went, or it didn't", async () => {
      db.allow(PERSON);
      db.redeemInvite(db.createInvite(PERSON, "admin").token, "key-person");
      expect(JSON.parse((await change("revoke", JSON.stringify({ user: PERSON }))).text)).toEqual({ ok: true, told: true });
      db.allow(PERSON);
      db.redeemInvite(db.createInvite(PERSON, "admin").token, "key-person");
      fake.dmWorks = false;
      expect(JSON.parse((await change("revoke", JSON.stringify({ user: PERSON }))).text)).toEqual({ ok: true, told: false });
    });
  });

  describe("unpair and cancel invites", () => {
    it("unpair keeps the person on the list, says whether they were told, and 404s with nothing paired", async () => {
      db.allow(PERSON);
      db.redeemInvite(db.createInvite(PERSON, "admin").token, "key-person");
      const r = await change("unpair", JSON.stringify({ user: PERSON }));
      expect(r.status).toBe(200);
      expect(JSON.parse(r.text)).toEqual({ ok: true, told: true });
      expect(db.isAllowed(PERSON)).toBe(true);
      expect(db.hasKey(PERSON)).toBe(false);
      const again = await change("unpair", JSON.stringify({ user: PERSON }));
      expect(again.status).toBe(404);
      expect(JSON.parse(again.text)).toEqual({ error: "they have no machine paired" });
      expect((await change("unpair", JSON.stringify({ user: "nobody" }))).status).toBe(400);
    });

    it("cancel_invites cancels open invites only, and 404s with none open", async () => {
      db.allow(PERSON);
      db.createInvite(PERSON, "admin");
      db.createInvite(PERSON, "admin");
      const r = await change("cancel_invites", JSON.stringify({ user: PERSON }));
      expect(JSON.parse(r.text)).toEqual({ ok: true, cancelled: 2 });
      expect(db.isAllowed(PERSON)).toBe(true);
      expect(db.pendingInvites()).toEqual([]);
      expect(db.auditLog(1)[0]).toMatchObject({ action: "invite_cancelled", target: PERSON, actor: ADMIN_ACTOR, detail: "2 open" });
      const again = await change("cancel_invites", JSON.stringify({ user: PERSON }));
      expect(again.status).toBe(404);
      expect(JSON.parse(again.text)).toEqual({ error: "they have no open invite" });
    });
  });

  describe("timed pauses", () => {
    it("minutes sets when it ends; left out, it holds until resumed", async () => {
      const r = await change("pause", JSON.stringify({ scope: CHANNEL, minutes: 60 }));
      expect(JSON.parse(r.text)).toEqual({ ok: true, replaced: false, until: now + 3600_000 });
      expect(db.pauses()[0]).toMatchObject({ scope: CHANNEL, until: now + 3600_000 });
      const s = JSON.parse((await send("GET", "/api/state", { cookie })).text);
      expect(s.pauses[0].until).toBe(now + 3600_000);
      expect(JSON.parse((await change("pause", JSON.stringify({ scope: CHANNEL, minutes: null }))).text)).toEqual({ ok: true, replaced: true, until: null });
      expect(db.pauses()[0]!.until).toBeNull();
    });

    it.each([[0], [-5], [1.5], ["60"], [7 * 24 * 60 + 1], [true]])("minutes=%j is refused, and nothing is paused", async (minutes) => {
      const r = await change("pause", JSON.stringify({ scope: "all", minutes }));
      expect(r.status).toBe(400);
      expect(JSON.parse(r.text).error).toMatch(/^a pause lasts 1 to 10080 minutes/);
      expect(db.pauses()).toEqual([]);
    });
  });

  describe("sessions", () => {
    it("counts the sessions signed in, and signs out every other one, keeping this one", async () => {
      const other = String((await signIn(PASSWORD)).headers["set-cookie"]).split(";")[0]!;
      const third = String((await signIn(PASSWORD, viaProxy("100.64.0.1"))).headers["set-cookie"]).split(";")[0]!;
      const state = async () => JSON.parse((await send("GET", "/api/state", { cookie })).text);
      expect((await state()).sessions).toBe(3);
      const r = await change("logout_others", "{}");
      expect(JSON.parse(r.text)).toEqual({ ok: true, signedOut: 2 });
      expect((await send("GET", "/api/state", { cookie: other })).status).toBe(401);
      expect((await send("GET", "/api/state", { cookie: third, host: PROXY })).status).toBe(401);
      expect((await state()).sessions).toBe(1);
      // Audited with the count only: no hosts, no addresses.
      expect(db.auditLog(1)[0]).toEqual({ at: now, action: "logout_others", target: "admin page", actor: ADMIN_ACTOR, detail: "2 signed out" });
    });

    it("an expired session isn't counted", async () => {
      now += SESSION_MS / 2;
      const later = String((await signIn(PASSWORD)).headers["set-cookie"]).split(";")[0]!;
      now += SESSION_MS / 2 + 1;
      // The first one (from beforeEach) has expired; the later one is all that's left.
      expect(JSON.parse((await send("GET", "/api/state", { cookie: later })).text).sessions).toBe(1);
    });

    it("signing out other sessions counts (and audits) only live ones, though expired ones go too", async () => {
      // The beforeEach session and this one expire; `mine` and `phone` are live.
      await signIn(PASSWORD);
      now += SESSION_MS / 2;
      const mine = String((await signIn(PASSWORD)).headers["set-cookie"]).split(";")[0]!;
      await signIn(PASSWORD);
      now += SESSION_MS / 2 + 1;
      expect(JSON.parse((await send("GET", "/api/state", { cookie: mine })).text).sessions).toBe(2);
      const r = await change("logout_others", "{}", { cookie: mine });
      expect(JSON.parse(r.text)).toEqual({ ok: true, signedOut: 1 });
      expect(db.auditLog(1)[0]!.detail).toBe("1 signed out");
      expect(JSON.parse((await send("GET", "/api/state", { cookie: mine })).text).sessions).toBe(1);
    });
  });

  describe("state for the page", () => {
    const read = async () => JSON.parse((await send("GET", "/api/state", { cookie })).text);

    it("names DM channels by whose DM it is, and event users from names already known, without asking Slack", async () => {
      db.recordEvent({ kind: "request", user: PERSON, channel: "D0PERSON1", requestId: "q-1", detail: "delivered" });
      // Someone off the roster asking in their DM: only an event names them.
      db.recordEvent({ kind: "request", channel: "D0STRANGE", detail: "not_set_up" });
      db.recordSecurityLine("security refused_sender user=U0STRANGE1");
      db.recordSecurityLine("security refused_sender user=U0UNKNOWN1");
      fake.dms = { D0PERSON1: PERSON, D0STRANGE: "U0DMONLY1" };
      fake.cached = { U0STRANGE1: "Stranger", U0DMONLY1: "Dee" };
      const looked: string[] = [];
      const nameOf = fake.relay.nameOf.bind(fake.relay);
      fake.relay.nameOf = async (u: string) => (looked.push(u), nameOf(u));
      const s = await read();
      expect(s.dmUsers).toEqual({ D0PERSON1: PERSON, D0STRANGE: "U0DMONLY1" });
      expect(s.names.U0STRANGE1).toBe("Stranger");
      expect(s.names.U0DMONLY1).toBe("Dee");
      expect(s.names.U0UNKNOWN1).toBe("U0UNKNOWN1");
      // Nobody named only in events (or by an events-only DM) is looked up in Slack.
      expect(looked).not.toContain("U0STRANGE1");
      expect(looked).not.toContain("U0UNKNOWN1");
      expect(looked).not.toContain("U0DMONLY1");
    });

    it("passes on the oldest unacknowledged request, the setting warnings and the restart command", async () => {
      db.allow(PERSON);
      const unackedRequests = [
        { id: "s-1", sentAt: now - 7 * 60_000 },
        { id: "s-2", sentAt: now - 60_000 },
      ];
      fake.view.connected = [{ owner: PERSON, unacked: 2, oldestUnackedAt: now - 7 * 60_000, unackedRequests }];
      let s = await read();
      expect(s.people.find((p: { user: string }) => p.user === PERSON)).toMatchObject({
        unacked: 2,
        oldestUnackedAt: now - 7 * 60_000,
        unackedRequests,
        addedAt: now,
      });
      expect(s.settingsWarnings).toEqual([]);
      expect(s.restartCommand).toBeNull();
      await new Promise((r) => server.close(r));
      server = adminServer({
        ...opts,
        settingsWarnings: ["RELAY_ADMIN_HOSTS lists relay.example"],
        restartCommand: "systemctl --user restart example-relay.service",
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      port = (server.address() as AddressInfo).port;
      cookie = String((await signIn(PASSWORD)).headers["set-cookie"]).split(";")[0]!;
      s = await read();
      expect(s.settingsWarnings).toEqual(["RELAY_ADMIN_HOSTS lists relay.example"]);
      expect(s.restartCommand).toBe("systemctl --user restart example-relay.service");
    });

    it("drops an unacknowledged request by its ID; once it's gone (dropped, or acknowledged meanwhile) a drop is a 404", async () => {
      db.allow(PERSON);
      fake.view.connected = [{ owner: PERSON, unacked: 1, oldestUnackedAt: now - 7 * 60_000, unackedRequests: [{ id: "s-1", sentAt: now - 7 * 60_000 }] }];
      const r = await change("drop", JSON.stringify({ owner: PERSON, id: "s-1" }));
      expect(r.status, r.text).toBe(200);
      expect(JSON.parse(r.text)).toEqual({ ok: true, told: true });
      expect(fake.calls).toEqual([{ method: "dropHeld", user: PERSON, actor: ADMIN_ACTOR }]);
      expect((await read()).people.find((p: { user: string }) => p.user === PERSON)).toMatchObject({ unacked: 0, oldestUnackedAt: null, unackedRequests: [] });
      const again = await change("drop", JSON.stringify({ owner: PERSON, id: "s-1" }));
      expect(again.status).toBe(404);
      expect(JSON.parse(again.text)).toEqual({ error: "it isn't waiting any more" });
    });

    it("an accepted event keeps its run ID through the masking", async () => {
      db.recordEvent({ kind: "request", user: PERSON, channel: CHANNEL, requestId: "q-1", detail: "accepted run=mabc123-1f2e3d" });
      expect((await read()).events[0]).toMatchObject({ requestId: "q-1", detail: "accepted run=mabc123-1f2e3d" });
    });
  });

  describe("back up now", () => {
    it("makes one backup, audits its file name (never the folder), and answers how many are kept", async () => {
      const r = await change("backup", "{}");
      expect(r.status).toBe(200);
      expect(JSON.parse(r.text)).toEqual({ ok: true, file: "relay-0.db", kept: 3 });
      expect(db.auditLog(1)[0]).toMatchObject({ action: "backup", target: "relay-0.db", actor: ADMIN_ACTOR });
      expect(JSON.stringify(db.auditLog(10))).not.toContain("/home/");
      expect(log.some((l) => l.includes("/home/"))).toBe(false);
    });

    it("makes at most one a minute: each one prunes the oldest, so repeated presses would push out the daily copies", async () => {
      expect((await change("backup", "{}")).status).toBe(200);
      now += BACKUP_GAP_MS - 1000;
      const again = await change("backup", "{}");
      expect(again.status).toBe(429);
      expect(JSON.parse(again.text).error).toBe("Back up now was used less than a minute ago; try again in 1 s");
      expect(backupsMade).toBe(1);
      now += 1000;
      expect((await change("backup", "{}")).status).toBe(200);
      expect(backupsMade).toBe(2);
    });

    it("a failed backup says so without the folder or the error, which go to the relay's log; a retry can go at once", async () => {
      const works = backupRun;
      backupRun = () => {
        throw new Error("EACCES: permission denied, mkdir '/home/someone/backups'");
      };
      const r = await change("backup", "{}");
      expect(r.status).toBe(500);
      expect(JSON.parse(r.text)).toEqual({ error: "the backup failed; the Backups line and the relay log say why" });
      expect(log).toContain("admin page: the backup failed: EACCES: permission denied, mkdir '/home/someone/backups'");
      expect(db.auditLog(10).some((a) => a.action === "backup")).toBe(false);
      // The failure didn't start the minute: fixed, the retry right after it backs up.
      backupRun = works;
      expect((await change("backup", "{}")).status).toBe(200);
      expect(backupsMade).toBe(1);
      expect((await change("backup", "{}")).status).toBe(429);
    });

    it("a relay that doesn't make backups for the page answers 404, and the state says the button isn't there", async () => {
      delete opts.runBackup;
      const r = await change("backup", "{}");
      expect(r.status).toBe(404);
      expect(JSON.parse(r.text).error).toBe("this relay doesn't make backups from the page");
      expect(JSON.parse((await send("GET", "/api/state", { cookie })).text).canBackUp).toBe(false);
    });
  });

  describe("errors", () => {
    it("an action that throws gets a plain JSON 500, and the details go to the relay's log", async () => {
      fake.invite = () => Promise.reject(new Error("socket hang up"));
      const r = await change("allow", JSON.stringify({ user: PERSON }));
      expect(r.status).toBe(500);
      expect(r.headers["content-type"]).toBe("application/json");
      expect(JSON.parse(r.text)).toEqual({ error: "something went wrong; see the relay log" });
      expect(log).toContain("admin page: a request failed: socket hang up");
      expect(fake.calls).toEqual([{ method: "invite", user: PERSON, actor: ADMIN_ACTOR }]);
      // The server still answers afterwards.
      expect((await send("GET", "/api/state", { cookie })).status).toBe(200);
    });
  });

  describe("sign-in locks", () => {
    it("one address's locks last exactly 1, 2, 4 and 8 minutes, then the ceiling every time", async () => {
      const lengths: number[] = [];
      for (let lock = 1; lock <= 7; lock++) {
        const expected = Math.min(LOCK_MS * 2 ** (lock - 1), MAX_LOCK_MS);
        for (let i = 1; i < MAX_TRIES; i++) {
          const wrong = await signIn(`guess${i}`);
          expect(wrong.status).toBe(401);
          expect(wrong.body).toEqual({ error: "wrong password", triesLeft: MAX_TRIES - i, nextLockMs: expected });
        }
        const locked = await signIn("last guess");
        expect(locked.status).toBe(429);
        expect(locked.body).toEqual({ error: "locked", retryInMs: expected, scope: "you" });
        lengths.push(locked.body.retryInMs as number);
        // Halfway through, it says how long is left, even for the right password.
        now += expected / 2;
        expect((await signIn(PASSWORD)).body).toEqual({ error: "locked", retryInMs: expected / 2, scope: "you" });
        // A millisecond before the end it's still locked; at the end it isn't (checked by the next round's tries).
        now += expected / 2 - 1;
        expect((await signIn(PASSWORD)).body).toEqual({ error: "locked", retryInMs: 1, scope: "you" });
        now += 1;
      }
      expect(lengths).toEqual([1, 2, 4, 8, 15, 15, 15].map((m) => m * 60_000));
      expect(MAX_LOCK_MS).toBe(15 * 60_000);
      expect(log.filter((l) => l.includes("admin_login_locked")).map((l) => /forSeconds=(\d+)/.exec(l)![1])).toEqual([
        "60",
        "120",
        "240",
        "480",
        "900",
        "900",
        "900",
      ]);
    });

    it("after the right password reaches the limit for everyone, that count starts again from nothing", async () => {
      const per = MAX_TRIES - 1;
      for (let n = 0; n < GLOBAL_MAX_TRIES - 1; n++) await signIn(`guess${n}`, viaProxy(`100.64.10.${Math.floor(n / per)}`));
      const right = await signIn(PASSWORD, viaProxy("100.64.11.1"));
      expect(right.status).toBe(200);
      expect(log.some((l) => l.includes("scope=everyone"))).toBe(false);
      expect(log.at(-1)).toBe(`security admin_login from=100.64.11.1 host=${PROXY}`);
      // A whole new round of tries is needed to lock everyone: the last of them does it.
      for (let n = 0; n < GLOBAL_MAX_TRIES - 1; n++) expect((await signIn(`again${n}`, viaProxy(`100.64.12.${Math.floor(n / per)}`))).status).toBe(401);
      const last = await signIn("again last", viaProxy("100.64.13.1"));
      expect(last.body).toEqual({ error: "locked", retryInMs: LOCK_MS, scope: "everyone" });
    });

    it("wrong tries straight from this machine don't use up everyone's count", async () => {
      const per = MAX_TRIES - 1;
      const proxied = GLOBAL_MAX_TRIES - 3;
      for (let n = 0; n < proxied; n++) await signIn(`guess${n}`, viaProxy(`100.64.20.${Math.floor(n / per)}`));
      // Three from this machine: they count down only this machine's tries.
      for (let i = 1; i <= 3; i++) expect((await signIn(`local${i}`)).body).toMatchObject({ triesLeft: MAX_TRIES - i });
      // Only the proxied tries were counted: two more through the proxy still leave one…
      for (let n = 0; n < 2; n++) expect((await signIn(`more${n}`, viaProxy(`100.64.21.${n}`))).status).toBe(401);
      expect(log.some((l) => l.includes("scope=everyone"))).toBe(false);
      // …and the third locks everyone.
      expect((await signIn("last", viaProxy("100.64.22.1"))).body).toEqual({ error: "locked", retryInMs: LOCK_MS, scope: "everyone" });
    });

    it("a request to a local Host that came through a proxy counts toward the lock for everyone", async () => {
      const local = `127.0.0.1:${port}`;
      const per = MAX_TRIES - 1;
      // A proxy on this machine passing the browser's Host on: connects from loopback, adds X-Forwarded-For.
      for (let n = 0; n < GLOBAL_MAX_TRIES - 1; n++)
        expect((await signIn(`guess${n}`, { host: local, "x-forwarded-for": `100.64.70.${Math.floor(n / per)}` })).status).toBe(401);
      const last = await signIn("last", { host: local, "x-forwarded-for": "100.64.71.1" });
      expect(last.body).toEqual({ error: "locked", retryInMs: LOCK_MS, scope: "everyone" });
      // Any header a proxy adds makes it a proxied request, which waits for that lock too.
      const proxyHeaders: Array<Record<string, string>> = [
        { "x-forwarded-for": "100.64.72.1" },
        { "X-Forwarded-Host": "example.test" },
        { Forwarded: "for=100.64.72.2" },
        { "Tailscale-User-Login": "someone" },
      ];
      for (const extra of proxyHeaders)
        expect((await signIn(PASSWORD, { host: local, ...extra })).body, JSON.stringify(extra)).toMatchObject({ error: "locked", scope: "everyone" });
      // Straight from this machine, with none of those headers, it neither counted nor waits.
      const plain = await signIn(PASSWORD);
      expect(plain.status).toBe(200);
      // The cookie is still the local one (no Secure): only a host in RELAY_ADMIN_HOSTS is HTTPS.
      expect(String(plain.headers["set-cookie"])).not.toContain("Secure");
    });

    it("plain sign-ins straight from this machine never count toward the lock for everyone", async () => {
      for (let round = 0; round < GLOBAL_MAX_TRIES / MAX_TRIES + 1; round++) {
        for (let i = 0; i < MAX_TRIES; i++) await signIn(`local${i}`);
        now += MAX_LOCK_MS + 1;
      }
      expect(log.some((l) => l.includes("scope=everyone"))).toBe(false);
      expect((await signIn(PASSWORD, viaProxy("100.64.73.1"))).status).toBe(200);
    });

    it("each lock for everyone in a row lasts twice as long as the one before", async () => {
      const per = MAX_TRIES - 1;
      for (const [round, expected] of [LOCK_MS, 2 * LOCK_MS, 4 * LOCK_MS].entries()) {
        for (let n = 0; n < GLOBAL_MAX_TRIES - 1; n++) await signIn(`guess${n}`, viaProxy(`100.${80 + round}.0.${Math.floor(n / per)}`));
        expect((await signIn("last", viaProxy(`100.${80 + round}.1.1`))).body).toEqual({ error: "locked", retryInMs: expected, scope: "everyone" });
        now += expected;
      }
      expect(log.filter((l) => l.includes("scope=everyone")).map((l) => /forSeconds=(\d+)/.exec(l)![1])).toEqual(["60", "120", "240"]);
    });

    it("the lock for everyone doesn't stop a sign-in straight from this machine", async () => {
      const per = MAX_TRIES - 1;
      for (let n = 0; n < GLOBAL_MAX_TRIES; n++) await signIn(`guess${n}`, viaProxy(`100.64.40.${Math.floor(n / per)}`));
      expect((await signIn(PASSWORD, viaProxy("100.64.41.1"))).body).toMatchObject({ error: "locked", scope: "everyone" });
      // Straight to 127.0.0.1, the right password still works: guesses from elsewhere can't lock the admin out here.
      expect((await signIn(PASSWORD)).status).toBe(200);
      // A wrong one from here says the next lock is this machine's own.
      expect((await signIn("typo")).body).toEqual({ error: "wrong password", triesLeft: MAX_TRIES - 1, nextLockMs: LOCK_MS });
    });

    it("a wrong password says only this address's tries and next lock, never how close the lock for everyone is", async () => {
      const a = viaProxy("100.64.50.1");
      // This address is locked twice (its next lock would be 4 minutes)…
      for (let lock = 0; lock < 2; lock++) {
        for (let i = 0; i < MAX_TRIES; i++) await signIn(`guess${i}`, a);
        now += MAX_LOCK_MS + 1;
      }
      // …and only 2 tries are left for everyone, which isn't said.
      const per = MAX_TRIES - 1;
      for (let n = 0; n < GLOBAL_MAX_TRIES - 2; n++) await signIn(`spread${n}`, viaProxy(`100.64.51.${Math.floor(n / per)}`));
      expect((await signIn("one", a)).body).toEqual({ error: "wrong password", triesLeft: MAX_TRIES - 1, nextLockMs: 4 * LOCK_MS });
    });

    it("keeps sign-ins and locks for everyone in relay.db's events, not wrong tries anyone can send", async () => {
      for (let i = 0; i < MAX_TRIES; i++) await signIn(`guess${i}`);
      const per = MAX_TRIES - 1;
      for (let n = 0; n < GLOBAL_MAX_TRIES; n++) await signIn(`guess${n}`, viaProxy(`100.64.60.${Math.floor(n / per)}`));
      now += MAX_LOCK_MS + 1;
      await signIn(PASSWORD);
      const kept = db.events(1000).map((e) => e.detail!.split(" ")[0]);
      // beforeEach's sign-in, the lock for everyone, and this sign-in: no refused tries, no per-address locks.
      expect(kept).toEqual(["admin_login", "admin_login_locked", "admin_login"]);
      expect(db.events(1)[0]!.detail).toBe("admin_login host=127.0.0.1:" + port);
      expect(log.filter((l) => l.startsWith("security admin_login_refused")).length).toBe(MAX_TRIES + GLOBAL_MAX_TRIES);
    });

    it("tracks at most MAX_SOURCES addresses: the oldest one's lock is forgotten beyond that", async () => {
      const a = viaProxy("100.64.30.1");
      // Locked twice, so its lock (2 minutes) outlasts the lock for everyone (1 minute) below.
      for (let i = 0; i < MAX_TRIES; i++) await signIn(`guess${i}`, a);
      now += LOCK_MS + 1;
      for (let i = 0; i < MAX_TRIES; i++) await signIn(`guess${i}`, a);
      expect((await signIn(PASSWORD, a)).body).toMatchObject({ error: "locked", scope: "you" });
      // MAX_SOURCES other addresses: the first few lock everyone, and every one is still tracked.
      for (let n = 0; n < MAX_SOURCES; n++) await signIn("flood", viaProxy(`10.0.${n >> 8}.${n & 255}`));
      now += LOCK_MS + 1;
      // Everyone's lock is over, and the first address's tries were dropped to make room.
      expect((await signIn(PASSWORD, a)).status).toBe(200);
    });
  });
});
