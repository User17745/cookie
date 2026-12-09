// What an operator needs to see from a running relay: a second relay on the same Slack app
// (src/relay/connections.ts) and which code is live (gitCommit in src/version.ts).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEAD_SOCKET_GRACE_MS, LET_GO_MS, REFRESH_GRACE_MS, SlackConnections } from "../src/relay/connections.ts";
import { DatabaseSync } from "node:sqlite";
import { RelayDb } from "../src/relay/db.ts";
import { relayLines } from "../src/copy/lines.ts";
import { gitCommit } from "../src/version.ts";

const hello = (n?: number) => JSON.stringify({ type: "hello", ...(n === undefined ? {} : { num_connections: n }), debug_info: { host: "applink-1" } });
const disconnect = (reason: string) => JSON.stringify({ type: "disconnect", reason });

function watcher() {
  let now = 1_000_000;
  const logs: string[] = [];
  const dms: number[] = [];
  const c = new SlackConnections({
    log: (l) => logs.push(l),
    warningText: relayLines.extraConnections,
    tellAdmin: async (n) => void dms.push(n),
    now: () => now,
  });
  return { c, logs, dms, tick: (ms: number) => (now += ms) };
}

describe("a second relay on the same Slack app", () => {
  it("knows nothing until Slack's hello, and one connection is no warning", () => {
    const { c, logs, dms } = watcher();
    expect(c.status()).toEqual({});
    c.onFrame(hello(1));
    expect(c.status()).toEqual({ count: 1 });
    expect(logs).toEqual([]);
    expect(dms).toEqual([]);
  });

  it("warns, logs a security line and DMs the admin once when Slack reports more", () => {
    const { c, logs, dms } = watcher();
    c.onFrame(hello(2));
    expect(c.status()).toEqual({ count: 2, warning: relayLines.extraConnections(2) });
    expect(logs).toEqual(["security slack_connections count=2"]);
    expect(dms).toEqual([2]);
    // Every later hello that's still too many is logged, but the admin is told only once per run.
    c.onFrame(hello(3));
    expect(logs).toEqual(["security slack_connections count=2", "security slack_connections count=3"]);
    expect(dms).toEqual([2]);
  });

  it("clears the warning when a later hello shows this relay alone again", () => {
    const { c, logs } = watcher();
    c.onFrame(hello(2));
    c.onFrame(hello(1));
    expect(c.status()).toEqual({ count: 1 });
    expect(logs.at(-1)).toBe("Slack reports 1 connection for this app again");
  });

  it("expects two for a moment while Slack refreshes the connection, and only then", () => {
    const { c, dms, tick } = watcher();
    // Slack asks for a refresh: the client opens the new connection before the old one closes.
    c.onFrame(disconnect("refresh_requested"));
    c.onFrame(hello(2));
    expect(c.status()).toEqual({ count: 2 });
    c.onFrame(disconnect("warning"));
    tick(REFRESH_GRACE_MS + 1);
    c.onFrame(hello(2));
    expect(c.status().warning).toBeDefined();
    expect(dms).toEqual([2]);
    // Any other disconnect closes the old connection first: no grace.
    const other = watcher();
    other.c.onFrame(disconnect("link_disabled"));
    other.c.onFrame(hello(2));
    expect(other.c.status().warning).toBeDefined();
  });

  it("after a network drop, expects Slack to count each socket closed in the last minute", () => {
    const { c, dms, tick } = watcher();
    c.onFrame(hello(1));
    // No pong for 5 s: the client closes its socket and reconnects; Slack still counts the dead one.
    c.onSocketClosed();
    tick(6_000);
    c.onFrame(hello(2));
    expect(c.status()).toEqual({ count: 2 });
    // Two drops close together: both dead sockets may still be counted.
    c.onSocketClosed();
    tick(6_000);
    c.onFrame(hello(3));
    expect(c.status()).toEqual({ count: 3 });
    // One more than that is a second relay.
    c.onFrame(hello(4));
    expect(c.status().warning).toBeDefined();
    expect(dms).toEqual([4]);
  });

  it("reads 1 again once Slack has let this relay's own old sockets go, not before", () => {
    const { c, tick } = watcher();
    c.onFrame(hello(1));
    // A sleep or network drop: Slack's hello on reconnect counts the dead socket too.
    c.onSocketClosed();
    tick(6_000);
    c.onFrame(hello(2));
    tick(LET_GO_MS - 1);
    expect(c.status()).toEqual({ count: 2 });
    tick(1);
    expect(c.status()).toEqual({ count: 1 });
    // Hours later, still 1, though Slack sends no new count until the next reconnect.
    tick(14 * 3_600_000);
    expect(c.status()).toEqual({ count: 1 });
    // The same after a refresh, where the old socket closes just after the new one opens.
    const r = watcher();
    r.c.onFrame(disconnect("refresh_requested"));
    r.c.onFrame(hello(2));
    r.tick(LET_GO_MS);
    expect(r.c.status()).toEqual({ count: 1 });
  });

  it("a count that raised the warning stays as Slack gave it", () => {
    const { c, tick } = watcher();
    c.onSocketClosed();
    tick(6_000);
    // One dead socket explains 2, not 3: the third is another relay.
    c.onFrame(hello(3));
    tick(LET_GO_MS * 10);
    expect(c.status()).toMatchObject({ count: 3, warning: expect.any(String) });
  });

  it("stops expecting a dropped socket once Slack would have let it go", () => {
    const { c, tick } = watcher();
    c.onSocketClosed();
    tick(DEAD_SOCKET_GRACE_MS + 1);
    c.onFrame(hello(2));
    expect(c.status().warning).toBeDefined();
  });

  it("a second relay found at start-up still warns: a clean start has no dropped socket", () => {
    const { c, dms } = watcher();
    c.onFrame(hello(2));
    expect(c.status().warning).toBeDefined();
    expect(dms).toEqual([2]);
  });

  it("ignores events, junk and a hello with no usable count, and never logs a frame", () => {
    const { c, logs, dms } = watcher();
    const secret = "my password is hunter2";
    // A message event whose text mentions a hello frame: it's an event, not a hello.
    c.onFrame(JSON.stringify({ type: "events_api", payload: { event: { type: "message", text: `${secret} {"type":"hello","num_connections":5}` } } }));
    c.onFrame(`{"type":"hello", ${secret}`);
    c.onFrame(Buffer.from(hello(5)));
    c.onFrame(undefined);
    expect(logs).toEqual([]);
    for (const bad of [hello(), JSON.stringify({ type: "hello", num_connections: "2" }), hello(0), JSON.stringify({ type: "hello", num_connections: 1.5 })])
      c.onFrame(bad);
    // Unknown, not "one": no count on /ready, and one line (not one per hello) saying it can't tell.
    expect(c.status()).toEqual({});
    expect(logs).toEqual(["Slack's hello gave no connection count: a second relay on this app can't be spotted"]);
    expect(logs.join("\n")).not.toContain(secret);
    expect(dms).toEqual([]);
  });

  it("a hello with no count keeps the count it last knew", () => {
    const { c } = watcher();
    c.onFrame(hello(2));
    c.onFrame(hello());
    expect(c.status()).toMatchObject({ count: 2, warning: expect.any(String) });
  });

  it("a failed DM is logged, not thrown into the Slack client", async () => {
    const logs: string[] = [];
    const c = new SlackConnections({ log: (l) => logs.push(l), warningText: relayLines.extraConnections, tellAdmin: () => Promise.reject(new Error("no")) });
    expect(() => c.onFrame(hello(2))).not.toThrow();
    await new Promise((r) => setImmediate(r));
    expect(logs).toContain("couldn't DM the admin about the extra Slack connection");
  });
});

describe("gitCommit", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const repo = (files: Record<string, string>) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "relay-git-"));
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, ".git", name)), { recursive: true });
      writeFileSync(path.join(root, ".git", name), body);
    }
    return root;
  };

  it("reads a branch's commit, loose or packed, and a detached HEAD", () => {
    expect(gitCommit(repo({ HEAD: "ref: refs/heads/main\n", "refs/heads/main": `${SHA}\n` }))).toBe("0123456789ab");
    expect(gitCommit(repo({ HEAD: "ref: refs/heads/main\n", "packed-refs": `# pack-refs\n${SHA} refs/heads/main\n` }))).toBe("0123456789ab");
    expect(gitCommit(repo({ HEAD: `${SHA}\n` }))).toBe("0123456789ab");
  });

  it("is unknown for a release folder, a worktree, or a HEAD that doesn't resolve", () => {
    expect(gitCommit(mkdtempSync(path.join(os.tmpdir(), "relay-release-")))).toBeUndefined();
    const worktree = mkdtempSync(path.join(os.tmpdir(), "relay-wt-"));
    writeFileSync(path.join(worktree, ".git"), "gitdir: /elsewhere\n");
    expect(gitCommit(worktree)).toBeUndefined();
    expect(gitCommit(repo({ HEAD: "ref: refs/heads/gone\n" }))).toBeUndefined();
    expect(gitCommit(repo({ HEAD: "ref: refs/heads/../../../etc/passwd\n" }))).toBeUndefined();
    expect(gitCommit(repo({ HEAD: "ref: refs/heads/main\n", "refs/heads/main": "not a sha\n" }))).toBeUndefined();
  });
});

describe("pnpm relay allow", () => {
  it("tells the admin the whole way to pair by code, Confirm included", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "relay-allow-"));
    const dbFile = path.join(dir, "relay.db");
    writeFileSync(path.join(dir, ".env"), `RELAY_DB=${dbFile}\n`);
    // Admin commands refuse a missing database rather than create one.
    new RelayDb(dbFile).close();
    // Only this test's relay settings reach the command, never the shell's (a real relay's).
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RELAY_|SLACK_)/.test(k)));
    const out = execFileSync(process.execPath, [path.join(import.meta.dirname, "..", "src", "relay", "main.ts"), "allow", "U0123ABCD"], {
      cwd: dir,
      env: { ...env, RELAY_DB: dbFile, RELAY_ENV_FILE: path.join(dir, ".env"), BOT_HANDLE: "cook" },
      encoding: "utf8",
    });
    // Before: it stopped at "DM the code", and nothing is paired until Confirm.
    expect(out).toContain("They run the installer, DM @cook the code it shows, then press Confirm on the bot's reply.");
  });
});

describe("relay.db: timed pauses, cancelled invites, roster times, filtered events", () => {
  const HOUR = 3600_000;
  const C1 = "C0123ABCD";
  const P = "U0123ABCD";
  const open = () => {
    let now = Date.UTC(2026, 11, 1, 10);
    const db = new RelayDb(":memory:", () => now);
    return { db, tick: (ms: number) => (now += ms), at: () => now };
  };

  it("a timed pause holds until its end, then stops counting before the sweep removes it", () => {
    const { db, tick, at } = open();
    db.pause(C1, "freeze", "admin", at() + HOUR);
    expect(db.pausedFor(C1)).toEqual({ scope: C1, reason: "freeze", until: at() + HOUR });
    expect(db.auditLog(1)[0]!.detail).toBe("freeze; until 2026-12-01 11:00 UTC");
    tick(HOUR);
    expect(db.pausedFor(C1)).toBeUndefined();
    expect(db.pauses()).toEqual([]);
    // Resuming one that's over is "wasn't paused"; the sweep ends it and audits that.
    expect(db.resume(C1, "admin")).toBe(false);
    expect(db.expirePauses()).toEqual([C1]);
    expect(db.auditLog(1)[0]).toMatchObject({ action: "resume", target: C1, actor: "expired" });
    expect(db.expirePauses()).toEqual([]);
  });

  it("an expired channel pause doesn't hide a pause on everything", () => {
    const { db, tick, at } = open();
    db.pause("*", "incident", "admin");
    db.pause(C1, "freeze", "admin", at() + 60_000);
    expect(db.pausedFor(C1)?.scope).toBe(C1);
    tick(60_000);
    expect(db.pausedFor(C1)).toEqual({ scope: "*", reason: "incident", until: null });
  });

  it("pausing again replaces the end too: no end means until resumed", () => {
    const { db, tick, at } = open();
    db.pause(C1, undefined, "admin", at() + 60_000);
    expect(db.pause(C1, undefined, "admin")).toBe(true);
    tick(2 * 60_000);
    expect(db.pausedFor(C1)).toEqual({ scope: C1, reason: null, until: null });
    // Pausing over an expired one isn't "replaced".
    db.pause(C1, undefined, "admin", at() + 60_000);
    tick(60_000);
    expect(db.pause(C1, undefined, "admin")).toBe(false);
  });

  it("an older relay.db gets the pauses end column, keeping its pauses", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "relay-db-"));
    const file = path.join(dir, "relay.db");
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE pauses (scope TEXT PRIMARY KEY, reason TEXT, at INTEGER NOT NULL)");
    old.exec("INSERT INTO pauses VALUES ('*', 'old', 1)");
    old.close();
    const db = new RelayDb(file);
    expect(db.pauses()).toEqual([{ scope: "*", reason: "old", at: 1, until: null }]);
    db.close();
  });

  it("cancelInvites cancels open invites only, keeping the person listed and paired", () => {
    const { db, tick } = open();
    db.allow(P, "admin");
    db.redeemInvite(db.createInvite(P, "admin").token, "key-1");
    expect(db.cancelInvites(P, "admin")).toBe(0);
    db.createInvite(P, "admin");
    db.createInvite(P, "admin");
    tick(1000);
    expect(db.cancelInvites(P, "admin page")).toBe(2);
    expect(db.pendingInvites()).toEqual([]);
    expect(db.isAllowed(P)).toBe(true);
    expect(db.hasKey(P)).toBe(true);
    expect(db.auditLog(1)[0]).toMatchObject({ action: "invite_cancelled", target: P, actor: "admin page", detail: "2 open" });
  });

  it("the roster says when someone was added and when their machine was paired", () => {
    const { db, tick, at } = open();
    db.allow(P, "admin");
    const added = at();
    expect(db.roster()[0]).toMatchObject({ addedAt: added, pairedAt: null });
    tick(HOUR);
    db.redeemInvite(db.createInvite(P, "admin").token, "key-1");
    expect(db.roster()[0]).toMatchObject({ addedAt: added, pairedAt: added + HOUR });
  });

  it("eventsWhere filters by kind and request before the limit", () => {
    const { db } = open();
    db.recordEvent({ kind: "request", requestId: "a", detail: "delivered" });
    for (let i = 0; i < 5; i++) db.recordEvent({ kind: "rate_limit", detail: `n=${i}` });
    db.recordEvent({ kind: "relay", detail: "started version=1" });
    expect(db.eventsWhere({ requestId: "a" }, 1).map((e) => e.detail)).toEqual(["delivered"]);
    expect(db.eventsWhere({ kind: "rate_limit" }, 2).map((e) => e.detail)).toEqual(["n=4", "n=3"]);
    expect(db.eventsWhere({}, 1).map((e) => e.kind)).toEqual(["relay"]);
    expect(db.eventsWhere({ kind: "security" })).toEqual([]);
  });
});
