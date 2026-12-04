// What an operator needs to see from a running relay: a second relay on the same Slack app
// (src/relay/connections.ts) and which code is live (gitCommit in src/version.ts).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REFRESH_GRACE_MS, SlackConnections } from "../src/relay/connections.ts";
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
