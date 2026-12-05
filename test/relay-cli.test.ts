// `pnpm relay <command>` (src/relay/main.ts) run as a real process against a throwaway relay.db,
// and the small setting and argument checks it shares with the admin page (src/relay/admin.ts).
// Every run gets its own temp RELAY_DB and an empty RELAY_ENV_FILE, and none of the shell's
// RELAY_/SLACK_/BOT_ settings, so it can never touch a real relay or its database.
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminPasswordProblem, adminPortFrom, isLoopbackUrl, normalizeSlackId, parseAdminHosts, relayCli } from "../src/relay/admin.ts";
import { RelayDb, hashKey } from "../src/relay/db.ts";
import { PING_MS } from "../src/relay/relay.ts";
// The installer is plain JavaScript (no type declarations, and tsconfig has no allowJs).
// @ts-expect-error TS7016: implicit any for a .mjs module is fine in this test.
import * as installer from "../scripts/install.mjs";

const MAIN = path.join(import.meta.dirname, "..", "src", "relay", "main.ts");
const PERSON = "U0123ABCD";
const OTHER = "U0456EFGH";
const CHANNEL = "C0123ABCD";

describe("admin settings and argument checks", () => {
  it.each([
    ["", []],
    ["machine.tailnet.ts.net:8446", ["machine.tailnet.ts.net:8446"]],
    [" Machine.Tailnet.ts.net:443 , other.example:8443 ", ["machine.tailnet.ts.net", "other.example:8443"]],
    ["https://machine.tailnet.ts.net/", ["machine.tailnet.ts.net"]],
    ["https://machine.tailnet.ts.net:443,,", ["machine.tailnet.ts.net"]],
  ])("RELAY_ADMIN_HOSTS=%j is %j", (raw, hosts) => {
    expect(parseAdminHosts(raw)).toEqual(hosts);
  });

  it.each([
    [undefined, { port: 8788 }],
    ["  ", { port: 8788 }],
    ["0", { port: 0 }],
    ["9000", { port: 9000 }],
    ["65535", { port: 65535 }],
    ["65536", { problem: "RELAY_ADMIN_PORT=65536 isn't a port (0-65535); admin page off" }],
    ["-1", { problem: "RELAY_ADMIN_PORT=-1 isn't a port (0-65535); admin page off" }],
    ["80a", { problem: "RELAY_ADMIN_PORT=80a isn't a port (0-65535); admin page off" }],
    ["1.5", { problem: "RELAY_ADMIN_PORT=1.5 isn't a port (0-65535); admin page off" }],
  ])("RELAY_ADMIN_PORT=%j is %j", (raw, result) => {
    expect(adminPortFrom(raw)).toEqual(result);
  });

  it("tells a missing admin password from a short one, and names the settings file", () => {
    expect(adminPasswordProblem(undefined, "/srv/relay/.env")).toBe(
      "admin page is off: set RELAY_ADMIN_PASSWORD (12+ characters) in /srv/relay/.env and restart",
    );
    expect(adminPasswordProblem("   ", "/srv/relay/.env")).toMatch(/^admin page is off: set RELAY_ADMIN_PASSWORD/);
    // Spaces don't count toward the length; a # cut the value short is the usual reason.
    expect(adminPasswordProblem("  short pass  ", "/srv/relay/.env")).toBe(
      'admin page is off: RELAY_ADMIN_PASSWORD in /srv/relay/.env is shorter than 12 characters (if it contains #, put it in quotes: single quotes if it also has " or \\); set a longer one and restart',
    );
    expect(adminPasswordProblem("correct horse battery", "/srv/relay/.env")).toBeUndefined();
  });

  it.each([
    ["ws://127.0.0.1:8787", true],
    ["wss://localhost:8787", true],
    ["http://[::1]:8787", true],
    ["https://127.0.0.2", true],
    ["https://relay.example", false],
    ["wss://machine.tailnet.ts.net", false],
    ["https://127.0.0.1.example", false],
    [undefined, false],
  ])("RELAY_PUBLIC_URL=%j only reaches this machine: %j", (url, local) => {
    expect(isLoopbackUrl(url)).toBe(local);
  });

  it.each([
    ["U0123ABCD", PERSON],
    ["  u0123abcd ", PERSON],
    ["<@U0123ABCD>", PERSON],
    ["<@U0123ABCD|someone>", PERSON],
    ["https://example.slack.com/team/U0123ABCD", PERSON],
    ["<#C0123ABCD|general>", CHANNEL],
    ["https://example.slack.com/archives/C0123ABCD/", CHANNEL],
    ["https://example.slack.com/archives/C0123ABCD?x=1", CHANNEL],
    // A message link: its channel, not the message's p… part.
    ["https://example.slack.com/archives/C0123ABCD/p1712345678901234", CHANNEL],
    ["https://example.slack.com/archives/C0123ABCD/p1712345678901234?thread_ts=1712345678.901234&cid=C0123ABCD", CHANNEL],
    ["ALL", "all"],
    ["not an id", "NOT AN ID"],
    // Names stay as typed, so the ID check refuses them instead of reading GENERAL as an ID.
    ["general", "general"],
    ["General", "General"],
    ["#GENERAL", "#GENERAL"],
    ["Walters", "Walters"],
  ])("%j is read as %j", (raw, id) => {
    expect(normalizeSlackId(raw)).toBe(id);
  });

  it("names the relay's commands as they're typed: pnpm relay in a checkout, the full command for an installed relay", () => {
    const o = { mainPath: "/app/src/relay/main.ts", node: "/usr/bin/node" };
    expect(relayCli({ ...o, platform: "darwin" })).toBe("pnpm relay");
    expect(relayCli({ ...o, envFile: "/home/me/.relay/.env", platform: "linux" })).toBe(
      'RELAY_ENV_FILE="/home/me/.relay/.env" "/usr/bin/node" "/app/src/relay/main.ts"',
    );
    expect(relayCli({ mainPath: "C:\\app\\main.ts", node: "C:\\node.exe", envFile: "C:\\relay\\.env", platform: "win32" })).toBe(
      '$env:RELAY_ENV_FILE="C:\\relay\\.env"; & "C:\\node.exe" "C:\\app\\main.ts"',
    );
  });
});

describe("relay.db", () => {
  it("waits for another connection's write instead of failing with 'database is locked'", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "relay-busy-")), "relay.db");
    new RelayDb(file).close();
    // Another connection (another thread, as `pnpm relay` is another process) holds the write lock a while.
    const holder = new Worker(
      `const { DatabaseSync } = require("node:sqlite");
       const { parentPort, workerData } = require("node:worker_threads");
       const db = new DatabaseSync(workerData);
       db.exec("BEGIN IMMEDIATE");
       db.prepare("INSERT INTO allowed (user, addedAt) VALUES (?, ?)").run("${OTHER}", 1);
       parentPort.postMessage("locked");
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
       db.exec("COMMIT");
       db.close();`,
      { eval: true, workerData: file },
    );
    await new Promise((resolve) => holder.once("message", resolve));
    const db = new RelayDb(file);
    try {
      expect(db.allow(PERSON)).toBe(true);
      expect(db.isAllowed(OTHER)).toBe(true);
    } finally {
      db.close();
      await holder.terminate();
    }
  });

  it("revoke, allow and pause say what they changed", () => {
    const db = new RelayDb(":memory:");
    expect(db.allow(PERSON, "admin")).toBe(true);
    expect(db.allow(PERSON, "admin")).toBe(false);
    expect(db.revoke(PERSON, "admin")).toBe(true);
    expect(db.revoke(PERSON, "admin")).toBe(false);
    expect(db.pause(CHANNEL, undefined, "admin")).toBe(false);
    expect(db.pause(CHANNEL, "again", "admin")).toBe(true);
    // Only real changes are audited.
    expect(db.auditLog().map((a) => a.action)).toEqual(["pause", "pause", "revoke", "allow"]);
    db.close();
  });

  it("revoke of someone with a key or an invite but not on the list still removes them, says so and audits it", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "relay-revoke-")), "relay.db");
    const db = new RelayDb(file);
    // Paired, then taken off the list behind the db's back (as an older relay's revoke could leave it).
    db.allow(PERSON);
    expect(db.redeemInvite(db.createInvite(PERSON, "admin").token, hashKey("worker key")).ok).toBe(true);
    // An open invite for someone not on the list.
    db.allow(OTHER);
    db.createInvite(OTHER, "admin");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(file);
    raw.prepare("DELETE FROM allowed").run();
    raw.close();
    try {
      expect(db.isAllowed(PERSON)).toBe(false);
      expect(db.revoke(PERSON, "admin")).toBe(true);
      expect(db.hasKey(PERSON)).toBe(false);
      expect(db.revoke(OTHER, "admin")).toBe(true);
      expect(db.pendingInvites()).toEqual([]);
      expect(db.auditLog().map((a) => `${a.action} ${a.target}`)).toEqual([`revoke ${OTHER}`, `revoke ${PERSON}`]);
      // Nothing left of them: nothing to do, nothing audited.
      expect(db.revoke(PERSON, "admin")).toBe(false);
      expect(db.auditLog()).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("a transaction that throws writes nothing", () => {
    const db = new RelayDb(":memory:");
    expect(() =>
      db.transaction(() => {
        db.allow(PERSON, "admin");
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect(db.isAllowed(PERSON)).toBe(false);
    expect(db.auditLog()).toEqual([]);
    db.close();
  });
});

/** A port nothing listens on (taken, then let go). */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

describe("pnpm relay", { timeout: 20_000 }, () => {
  let dir: string;
  let dbFile: string;
  let envFile: string;
  let port: number;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "relay-cli-"));
    dbFile = path.join(dir, "relay.db");
    envFile = path.join(dir, ".env");
    writeFileSync(envFile, "");
    port = await closedPort();
  });

  /** Runs `pnpm relay …` with only this test's settings. Never the shell's relay settings. */
  function relay(args: string[], settings: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(RELAY_|SLACK_|BOT_|BURST_)/.test(k)) env[k] = v;
    Object.assign(env, { HOME: dir, USERPROFILE: dir, RELAY_DB: dbFile, RELAY_ENV_FILE: envFile, RELAY_PORT: String(port), ...settings });
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MAIN, ...args], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    });
  }

  /** How the commands print themselves for this run (RELAY_ENV_FILE is set, as for an installed relay). */
  const cli = () => relayCli({ envFile, mainPath: MAIN, node: process.execPath, platform: process.platform });

  /** A relay.db for the commands to use, opened here to set it up or check it. */
  const openDb = (now = Date.now) => new RelayDb(dbFile, now);
  const makeDb = () => openDb().close();

  it.each([[[]], [["help"]], [["-h"]], [["--help"]]])("%j prints one line per command and the database, and exits 0", async (args) => {
    const r = await relay(args);
    expect(r.code).toBe(0);
    for (const cmd of ["start", "status", "allow", "invite", "revoke", "unpair", "uninvite", "list", "audit", "events", "pause", "resume", "backup"])
      expect(r.stdout).toMatch(new RegExp(`^  ${cmd}\\b`, "m"));
    expect(r.stdout).toContain(`Database: ${dbFile}`);
    // The same words as the RELAY.md table: Slack requests only, and what unpair also takes.
    expect(r.stdout).toMatch(/^ {2}pause .*refuse new Slack requests/m);
    expect(r.stdout).toMatch(/^ {2}unpair .*cancel their open invites/m);
  });

  it("the installer's summary lists every command help lists, but start", async () => {
    const r = await relay(["help"]);
    const fromHelp = [...r.stdout.matchAll(/^ {2}([a-z]+)\b/gm)].map((m) => m[1]).filter((c) => c !== "start");
    expect(fromHelp.length).toBeGreaterThan(5);
    const fromInstaller = installer.RELAY_ADMIN_COMMANDS.map((c: string) => c.split(" ")[0]);
    expect([...fromInstaller].sort()).toEqual([...fromHelp].sort());
  });

  it("an unknown command says so on stderr, with a guess, and exits 1", async () => {
    const r = await relay(["lsit"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("unknown command 'lsit'. Did you mean 'list'?");
    expect((await relay(["frobnicate"])).stderr).not.toContain("Did you mean");
  });

  it.each([
    ["stat", "status"],
    ["sta", "status"],
    ["STAT", "status"],
    ["stauts", "status"],
    ["rev", "revoke"],
    ["strat", "start"],
  ])("guesses '%s' is '%s', and never 'start' for the start of another command", async (typed, meant) => {
    const r = await relay([typed]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Did you mean '${meant}'?`);
  });

  it.each([["list"], ["audit"], ["allow", PERSON], ["revoke", PERSON], ["pause", "all"]])(
    "%s refuses a missing database instead of making one",
    async (...args) => {
      const r = await relay(args);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`No relay database at ${dbFile}. Start the relay once, or set RELAY_DB.`);
      expect(existsSync(dbFile)).toBe(false);
    },
  );

  it.each([["0"], ["1001"], ["abc"], ["1.5"], ["-3"], ["5", "6"]])("audit %s is refused with the usage", async (...args) => {
    makeDb();
    const r = await relay(["audit", ...args]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Usage: ${cli()} audit [n] [--json]`);
  });

  it("checks arguments before anything else, and rejects extra ones", async () => {
    // No database: a bad argument is still the first thing said.
    expect((await relay(["allow", "nobody"])).stderr).toContain(`"nobody" isn't a Slack member ID`);
    makeDb();
    const two = await relay(["allow", PERSON, OTHER]);
    expect(two.code).toBe(1);
    expect(two.stderr).toContain("One member ID at a time.");
    expect((await relay(["list", "extra"])).code).toBe(1);
    expect((await relay(["resume", CHANNEL, "extra"])).code).toBe(1);
    expect((await relay(["allow", PERSON, "--yes"])).stderr).toContain("doesn't take --yes");
    const db = openDb();
    expect(db.isAllowed(PERSON)).toBe(false);
    db.close();
  });

  it("takes IDs as pasted: mentions, links, any case", async () => {
    makeDb();
    expect((await relay(["allow", "<@u0123abcd>"])).code).toBe(0);
    expect((await relay(["pause", "https://example.slack.com/archives/C0123ABCD", "release", "freeze"])).code).toBe(0);
    expect((await relay(["pause", "ALL"])).code).toBe(0);
    const db = openDb();
    expect(db.isAllowed(PERSON)).toBe(true);
    expect(db.pauses().map((p) => [p.scope, p.reason])).toEqual([
      [CHANNEL, "release freeze"],
      ["*", null],
    ]);
    db.close();
  });

  it("says which database it changes, and keeps security lines off stdout", async () => {
    makeDb();
    const r = await relay(["allow", PERSON]);
    expect(r.stderr).toContain(`Using ${dbFile}`);
    expect(r.stderr).toContain(`security allow target=${PERSON} actor=admin`);
    expect(r.stdout).not.toContain("security");
    expect(r.stdout).toContain(`${PERSON} can now pair a worker.`);
  });

  it("revoke of someone not allowed fails with no audit row; the relay's admin can't be revoked", async () => {
    makeDb();
    const missing = await relay(["revoke", PERSON]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(`${PERSON} wasn't allowed, paired or invited.`);
    writeFileSync(envFile, `RELAY_ADMIN_SLACK_ID=${OTHER}\n`);
    let db = openDb();
    db.allow(OTHER, "admin");
    db.close();
    const self = await relay(["revoke", `<@${OTHER}>`]);
    expect(self.code).toBe(1);
    expect(self.stderr).toContain(`${OTHER} is the relay's admin (RELAY_ADMIN_SLACK_ID); change that setting instead.`);
    db = openDb();
    expect(db.isAllowed(OTHER)).toBe(true);
    expect(db.auditLog().map((a) => a.action)).toEqual(["allow"]);
    db.close();
    // Without a terminal (a script), revoke goes ahead without asking.
    db = openDb();
    db.allow(PERSON, "admin");
    db.close();
    const ok = await relay(["revoke", PERSON]);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain(`${PERSON} removed. A running relay disconnects their worker within 30 seconds.`);
  });

  it("revoke of someone with only an invite left (not on the list) removes it and audits it", async () => {
    const db = openDb();
    db.allow(PERSON);
    db.createInvite(PERSON, "admin");
    db.close();
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(dbFile);
    raw.prepare("DELETE FROM allowed").run();
    raw.close();
    const r = await relay(["revoke", PERSON]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${PERSON} removed.`);
    const after = openDb();
    expect(after.pendingInvites()).toEqual([]);
    expect(after.auditLog().map((a) => a.action)).toEqual(["revoke"]);
    after.close();
  });

  it("invite checks its settings before writing anything, then writes allow, invite and audit together", async () => {
    makeDb();
    const bad = await relay(["invite", PERSON]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("RELAY_PUBLIC_URL");
    let db = openDb();
    expect(db.isAllowed(PERSON)).toBe(false);
    expect(db.auditLog()).toEqual([]);
    expect(db.pendingInvites()).toEqual([]);
    db.close();
    writeFileSync(envFile, "RELAY_PUBLIC_URL=wss://relay.example\n");
    const good = await relay(["invite", PERSON]);
    expect(good.code).toBe(0);
    const token = /--invite ([\w-]+)/.exec(good.stdout)![1]!;
    expect(good.stdout).toContain("--relay wss://relay.example");
    // The token is printed for the admin to send; it isn't in the security lines.
    expect(good.stderr).not.toContain(token);
    db = openDb();
    expect(db.auditLog().map((a) => a.action)).toEqual(["invite", "allow"]);
    expect(db.redeemInvite(token, hashKey("k"))).toMatchObject({ ok: true, user: PERSON });
    db.close();
  });

  it("list and audit --json print absolute ISO times; audit's text says UTC and lines up its columns", async () => {
    const at = Date.UTC(2026, 0, 2, 3, 4);
    const db = openDb(() => at);
    db.allow(PERSON, "admin");
    db.audit("unpaired", PERSON, "admin");
    db.pause(CHANNEL, "freeze", "admin");
    db.close();
    const list = JSON.parse((await relay(["list", "--json"])).stdout);
    expect(list.people).toEqual([expect.objectContaining({ user: PERSON, paired: false, since: null, lastSeen: null })]);
    expect(list.people[0]).toMatchObject({ addedAt: "2026-01-02T03:04:00.000Z", pairedAt: null });
    expect(list.pauses).toEqual([{ scope: CHANNEL, reason: "freeze", at: "2026-01-02T03:04:00.000Z", until: null }]);
    const audit = JSON.parse((await relay(["audit", "2", "--json"])).stdout);
    expect(audit).toEqual([
      { at: "2026-01-02T03:04:00.000Z", action: "pause", target: CHANNEL, actor: "admin", detail: "freeze" },
      { at: "2026-01-02T03:04:00.000Z", action: "unpaired", target: PERSON, actor: "admin", detail: null },
    ]);
    const text = (await relay(["audit"])).stdout.trim().split("\n");
    expect(text).toEqual([
      `2026-01-02 03:04 UTC  pause     ${CHANNEL}  by admin  (freeze)`,
      `2026-01-02 03:04 UTC  unpaired  ${PERSON}  by admin`,
      `2026-01-02 03:04 UTC  allow     ${PERSON}  by admin`,
    ]);
  });

  it("list flags a worker shown online that the relay hasn't heard from lately", async () => {
    let now = Date.now() - 10 * PING_MS;
    const db = openDb(() => now);
    db.allow(PERSON);
    db.allow(OTHER);
    const { token } = db.createInvite(PERSON, "admin");
    db.redeemInvite(token, hashKey("k1"));
    db.workerConnected(PERSON, { version: "1.2.3" });
    const second = db.createInvite(OTHER, "admin");
    db.redeemInvite(second.token, hashKey("k2"));
    now = Date.now();
    db.workerConnected(OTHER, { version: "1.2.3" });
    db.close();
    const out = (await relay(["list"])).stdout;
    expect(out).toMatch(new RegExp(`${PERSON}  online\\? relay hasn't heard from it since \\d+ min ago \\(is the relay running\\?\\)`));
    expect(out).toContain(`${OTHER}  online since just now`);
    expect(JSON.parse((await relay(["list", "--json"])).stdout).people.map((p: { stale: boolean }) => p.stale)).toEqual([true, false]);
  });

  it("events prints the latest events in UTC, filtered by kind and request before the limit", async () => {
    const at = Date.UTC(2026, 0, 2, 3, 4);
    const db = openDb(() => at);
    db.recordEvent({ kind: "request", user: PERSON, channel: CHANNEL, requestId: "req-1", detail: "delivered" });
    db.recordEvent({ kind: "request", user: PERSON, channel: CHANNEL, requestId: "req-1", detail: "accepted run=run-1" });
    for (let i = 0; i < 5; i++) db.recordEvent({ kind: "rate_limit", detail: `client=posts method=chat.postMessage retry_sec=${i}` });
    db.recordEvent({ kind: "relay", detail: "started version=1.2.3" });
    db.close();
    const text = (await relay(["events", "2"])).stdout.trim().split("\n");
    expect(text).toEqual([
      "2026-01-02 03:04 UTC  relay       started version=1.2.3",
      "2026-01-02 03:04 UTC  rate_limit  client=posts method=chat.postMessage retry_sec=4",
    ]);
    // Filtered before the limit: the request's rows, though five newer rows came after them.
    const trail = JSON.parse((await relay(["events", "2", "--request", "req-1", "--json"])).stdout);
    expect(trail).toEqual([
      { at: "2026-01-02T03:04:00.000Z", kind: "request", user: PERSON, channel: CHANNEL, requestId: "req-1", detail: "accepted run=run-1" },
      { at: "2026-01-02T03:04:00.000Z", kind: "request", user: PERSON, channel: CHANNEL, requestId: "req-1", detail: "delivered" },
    ]);
    expect((await relay(["events", "--kind=relay"])).stdout.trim().split("\n")).toHaveLength(1);
    expect((await relay(["events", "--kind", "security"])).stdout.trim()).toBe("No events match.");
  });

  it.each([
    [["events", "--kind", "nope"], "--kind is one of request, security, rate_limit, relay."],
    [["events", "--kind"], "--kind needs a value."],
    [["events", "--request", "a b"], `"a b" isn't a request ID.`],
    [["events", "0"], "n is a whole number from 1 to 1000."],
    [["pause", "all", "--for", "forever"], `--for takes a length like 30m, 1h or 2d (1 minute to 7 days); "forever" isn't one.`],
    [["pause", "all", "--for", "8d"], "--for takes a length like 30m, 1h or 2d"],
    [["pause", "all", "--for"], "--for needs a value."],
    [["unpair", "nobody"], `"nobody" isn't a Slack member ID`],
    [["uninvite", PERSON, "--for", "1h"], "doesn't take --for"],
  ])("%j is refused with what's wrong, and changes nothing", async (args, message) => {
    makeDb();
    const r = await relay(args);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(message);
    const db = openDb();
    expect(db.pauses()).toEqual([]);
    expect(db.auditLog()).toEqual([]);
    db.close();
  });

  it("pause --for ends by itself; its value never becomes part of the reason", async () => {
    makeDb();
    const before = Date.now();
    const r = await relay(["pause", CHANNEL, "release", "freeze", "--for", "1h"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(
      /New Slack requests in C0123ABCD are refused now, until \d{4}-\d\d-\d\d \d\d:\d\d UTC; the sender is told to try again later\. Work already running, stop, buttons and Jira\/GitHub jobs carry on\./,
    );
    const db = openDb();
    const [p] = db.pauses();
    expect(p).toMatchObject({ scope: CHANNEL, reason: "release freeze" });
    expect(p!.until).toBeGreaterThanOrEqual(before + 3600_000);
    expect(p!.until).toBeLessThan(Date.now() + 3600_000 + 1000);
    expect(db.auditLog(1)[0]!.detail).toMatch(/^release freeze; until \d{4}-.* UTC$/);
    db.close();
    expect((await relay(["list"])).stdout).toMatch(/paused: C0123ABCD \(release freeze\) since just now, until .* UTC/);
    // Paused again without --for: until resumed (the old end doesn't stick).
    expect((await relay(["pause", `--for=30m`, CHANNEL])).code).toBe(0);
    expect((await relay(["pause", CHANNEL])).code).toBe(0);
    const again = openDb();
    expect(again.pauses()[0]!.until).toBeNull();
    again.close();
  });

  it("unpair drops the machine but keeps the person on the list; uninvite cancels open invites only", async () => {
    const db = openDb();
    db.allow(PERSON, "admin");
    db.redeemInvite(db.createInvite(PERSON, "admin").token, hashKey("k1"));
    db.allow(OTHER, "admin");
    db.createInvite(OTHER, "admin");
    db.createInvite(OTHER, "admin");
    db.close();
    const unpaired = await relay(["unpair", PERSON, "--yes"]);
    expect(unpaired.code).toBe(0);
    expect(unpaired.stdout).toContain(`${PERSON}'s machine is unpaired; they're still on the list.`);
    expect(unpaired.stdout).toContain(`${cli()} invite ${PERSON}`);
    // Unlike the page's Unpair, the command can't DM someone whose worker is offline: it says so.
    expect(unpaired.stdout).toContain("If their worker is offline, they aren't told (Unpair on the admin page DMs them).");
    const again = await relay(["unpair", PERSON]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain(`${PERSON} has no machine paired.`);
    const uninvited = await relay(["uninvite", OTHER]);
    expect(uninvited.stdout).toContain(`Cancelled 2 open invites for ${OTHER}; they're still on the list.`);
    expect((await relay(["uninvite", OTHER])).stderr).toContain(`${OTHER} has no open invite.`);
    const after = openDb();
    expect(after.isAllowed(PERSON)).toBe(true);
    expect(after.hasKey(PERSON)).toBe(false);
    expect(after.isAllowed(OTHER)).toBe(true);
    expect(after.pendingInvites()).toEqual([]);
    expect(after.auditLog(2).map((a) => [a.action, a.target, a.actor, a.detail])).toEqual([
      ["invite_cancelled", OTHER, "admin", "2 open"],
      ["unpair", PERSON, "admin", null],
    ]);
    after.close();
  });

  it("unpair on someone invited but not paired changes nothing: their invite still works and nothing is audited", async () => {
    const db = openDb();
    db.allow(PERSON, "admin");
    const { token } = db.createInvite(PERSON, "admin");
    const audited = db.auditLog().length;
    db.close();
    const r = await relay(["unpair", PERSON, "--yes"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${PERSON} has no machine paired.`);
    const after = openDb();
    expect(after.pendingInvites().map((i) => i.user)).toEqual([PERSON]);
    expect(after.auditLog()).toHaveLength(audited);
    expect(after.redeemInvite(token, hashKey("k2"))).toMatchObject({ ok: true, user: PERSON });
    after.close();
  });

  it("resume says when a pause on everything (or on channels) still holds requests back", async () => {
    const db = openDb();
    db.pause("*", undefined, "admin");
    db.pause(CHANNEL, "freeze", "admin");
    db.close();
    expect((await relay(["resume", CHANNEL])).stdout).toContain(
      `New requests in ${CHANNEL} aren't paused any more, but everything is still paused (${cli()} resume all).`,
    );
    const again = openDb();
    again.pause(CHANNEL, "freeze", "admin");
    again.close();
    const all = await relay(["resume", "all"]);
    expect(all.stdout).toContain("New requests everywhere go through again.");
    expect(all.stdout).toContain(`Still paused: ${CHANNEL} (freeze).`);
  });

  describe("status", () => {
    let server: Server | undefined;
    afterEach(async () => {
      if (server) await new Promise((r) => server!.close(r));
      server = undefined;
    });

    /** A stand-in relay answering /ready with `body`. */
    async function fakeRelay(status: number, body: unknown): Promise<number> {
      server = createServer((req, res) => {
        if (req.url === "/ready") res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
        else res.writeHead(404).end();
      });
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      return (server.address() as AddressInfo).port;
    }

    it("down when nothing answers: exit 1", async () => {
      const r = await relay(["status"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`down: nothing answered on 127.0.0.1:${port}`);
    });

    it("up and ready, with the version", async () => {
      const p = await fakeRelay(200, { ready: true, version: "9.9.9", commit: "abc1234", checks: { slack: true, db: true } });
      const r = await relay(["status"], { RELAY_PORT: String(p) });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`up on 127.0.0.1:${p} · v9.9.9 (abc1234) · ready`);
    });

    it("up but not ready says what isn't working (still exit 0: it's running)", async () => {
      const p = await fakeRelay(503, { ready: false, version: "9.9.9", checks: { slack: false, db: true } });
      const r = await relay(["status"], { RELAY_PORT: String(p) });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("not ready (slack not working)");
    });

    it("--json prints what /ready said, as JSON on stdout, with the same exit codes", async () => {
      const downJson = await relay(["status", "--json"]);
      expect(downJson.code).toBe(1);
      expect(downJson.stderr).toBe("");
      expect(JSON.parse(downJson.stdout)).toMatchObject({ up: false, ready: false, version: null, error: expect.stringContaining("nothing answered") });
      const p = await fakeRelay(503, { ready: false, version: "9.9.9", commit: "abc1234", checks: { slack: false, db: true }, workersConnected: 2 });
      const up = await relay(["status", "--json"], { RELAY_PORT: String(p) });
      expect(up.code).toBe(0);
      expect(JSON.parse(up.stdout)).toEqual({ up: true, ready: false, version: "9.9.9", commit: "abc1234", checks: { slack: false, db: true } });
      expect((await relay(["status", "--yes"], { RELAY_PORT: String(p) })).code).toBe(1);
    });

    it("--json: something that isn't a relay is down, with why", async () => {
      const p = await fakeRelay(200, { hello: "world" });
      const r = await relay(["status", "--json"], { RELAY_PORT: String(p) });
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toMatchObject({ up: false, error: expect.stringContaining("not a relay") });
    });

    it("something that isn't a relay on the port: exit 1", async () => {
      const p = await fakeRelay(200, { hello: "world" });
      const r = await relay(["status"], { RELAY_PORT: String(p) });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("not a relay");
    });
  });
});
