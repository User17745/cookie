// The relay's settings parser (src/relay/settings.ts) and the small checks next to it: the values
// the relay runs with match the rows the admin page shows, bad values fall back with a problem,
// the admin host vs public address check, pause lengths, the restart command, and the Slack socket
// events (src/relay/connections.ts socketEvents). Pure functions: no relay, no files.
import path from "node:path";
import { describe, expect, it } from "vitest";
// The installer is plain JavaScript (no type declarations, and tsconfig has no allowJs).
// @ts-expect-error TS7016: implicit any for a .mjs module is fine in this test.
import * as installer from "../scripts/install.mjs";
import { adminHostOverlap, MAX_PAUSE_MS, parseDuration } from "../src/relay/admin.ts";
import { DEFAULT_BACKUP_KEEP } from "../src/relay/backup.ts";
import { socketEvents } from "../src/relay/connections.ts";
import { DEFAULT_QUIET_MS, DEFAULT_RELAY_PORT, RELAY_SERVICES, relaySettings, restartCommand } from "../src/relay/settings.ts";
import { DEFAULT_EMOJI, SCRIPT_BASE, brand } from "../src/brand.ts";

const { RELAY_SERVICE_LABEL, RELAY_TASK_NAME, RELAY_UNIT } = installer as Record<string, string>;

// Native paths, so the same expectations hold on Windows.
const HOME = path.resolve("/home/someone");
const RELAY_HOME = path.join(HOME, ".relay-example");
/** How the page shows a path under the relay folder: `~`, then the native separator. */
const shownRelay = (file: string) => ["~", ".relay-example", file].join(path.sep);
const places = { envFile: path.join(RELAY_HOME, ".env"), home: HOME, relayHome: RELAY_HOME };
const rowsOf = (env: NodeJS.ProcessEnv, extra: Partial<typeof places> & { slackHandle?: string } = {}) => {
  const r = relaySettings(env, { ...places, ...extra });
  return { ...r, row: (key: string) => r.rows.find((x) => x.key === key) };
};

describe("relay settings", () => {
  it("unset: every default, shown as the default, with the settings file and no problems", () => {
    const { values, rows, row, warnings } = rowsOf({});
    expect(values).toMatchObject({
      port: DEFAULT_RELAY_PORT,
      adminPort: 8788,
      quietMs: DEFAULT_QUIET_MS,
      dbPath: path.join(RELAY_HOME, "relay.db"),
      backups: { daily: true, dir: path.join(RELAY_HOME, "backups"), keep: DEFAULT_BACKUP_KEEP },
      allowExternal: false,
      displayName: brand.name,
      signatureEmoji: DEFAULT_EMOJI,
      scriptBase: SCRIPT_BASE,
      skills: undefined,
      adminHosts: [],
    });
    expect(warnings).toEqual([]);
    expect(rows.filter((r) => r.problem)).toEqual([]);
    expect(rows[0]).toEqual({ key: "Settings file", value: shownRelay(".env") });
    expect(row("RELAY_DB")).toEqual({ key: "RELAY_DB", value: shownRelay("relay.db"), source: "default" });
    expect(row("SLACK_BOT_TOKEN")).toEqual({ key: "SLACK_BOT_TOKEN", value: "missing", source: "default" });
    for (const key of ["RELAY_SKILLS", "RELAY_SCRIPT_BASE", "RELAY_BACKUP_DIR", "BURST_QUIET_MS"]) expect(row(key)?.source, key).toBe("default");
    // The old fixed row that wasn't a setting is gone.
    expect(rows.some((r) => /Follow-up ask/.test(r.key))).toBe(false);
  });

  it("shows the value in effect, not the raw text, and secrets only as set", () => {
    const { values, row } = rowsOf({
      SLACK_BOT_TOKEN: "xoxb-not-a-real-token",
      BURST_QUIET_MS: " 5000 ",
      BOT_EMOJI: ":tada:",
      RELAY_BACKUP_DIR: "~/elsewhere",
      RELAY_SKILLS: "team/skills",
      RELAY_SCRIPT_BASE: "https://scripts.example/main",
      RELAY_ALLOW_EXTERNAL: "yes",
    });
    expect(row("SLACK_BOT_TOKEN")).toEqual({ key: "SLACK_BOT_TOKEN", value: "set", source: "env" });
    expect(JSON.stringify(rowsOf({ SLACK_BOT_TOKEN: "xoxb-not-a-real-token" }).rows)).not.toContain("xoxb");
    expect(values.quietMs).toBe(5000);
    expect(row("BURST_QUIET_MS")).toEqual({ key: "BURST_QUIET_MS", value: "5000", source: "env" });
    expect(row("BOT_EMOJI")?.value).toBe("tada");
    expect(values.signatureEmoji).toBe("tada");
    expect(row("RELAY_SKILLS")).toEqual({ key: "RELAY_SKILLS", value: "team/skills", source: "env" });
    expect(row("RELAY_SCRIPT_BASE")?.value).toBe("https://scripts.example/main");
    expect(row("RELAY_ALLOW_EXTERNAL")?.value).toBe("on");
    expect(values.allowExternal).toBe(true);
  });

  it.each([
    ["BURST_QUIET_MS", "abc", DEFAULT_QUIET_MS, `"abc" isn't a positive number of milliseconds; using 15000`],
    ["BURST_QUIET_MS", "0", DEFAULT_QUIET_MS, `"0" isn't a positive number of milliseconds; using 15000`],
    ["RELAY_PORT", "garbage", DEFAULT_RELAY_PORT, `"garbage" isn't a port (1-65535); using 8787`],
    ["RELAY_PORT", "0", DEFAULT_RELAY_PORT, `"0" isn't a port (1-65535); using 8787`],
    ["RELAY_BACKUP_KEEP", "abc", DEFAULT_BACKUP_KEEP, `"abc" isn't a whole number of 1 or more; keeping 14`],
  ])("%s=%j falls back to the default, and the row says so", (key, raw, used, problem) => {
    const { values, row } = rowsOf({ [key]: raw });
    const value = key === "BURST_QUIET_MS" ? values.quietMs : key === "RELAY_PORT" ? values.port : values.backups.keep;
    expect(value).toBe(used);
    expect(row(key)).toEqual({ key, value: String(used), source: "env", problem });
  });

  it("a bad admin port turns the page off, and the row says why", () => {
    const { values, row } = rowsOf({ RELAY_ADMIN_PORT: "80a" });
    expect(values.adminPort).toBeUndefined();
    expect(row("RELAY_ADMIN_PORT")).toMatchObject({ value: "off", problem: "RELAY_ADMIN_PORT=80a isn't a port (0-65535); admin page off" });
    expect(rowsOf({ RELAY_ADMIN_PORT: "0" }).row("RELAY_ADMIN_PORT")?.value).toBe("0 (page off)");
  });

  it("the bot's handle: as set, else what Slack said", () => {
    expect(rowsOf({}, { slackHandle: "examplebot" }).row("BOT_HANDLE")).toEqual({ key: "BOT_HANDLE", value: "examplebot (from Slack)", source: "default" });
    expect(rowsOf({ BOT_HANDLE: "mybot" }, { slackHandle: "examplebot" }).row("BOT_HANDLE")).toEqual({ key: "BOT_HANDLE", value: "mybot", source: "env" });
  });

  it("warns when RELAY_ADMIN_HOSTS names the public address", () => {
    const { warnings, row } = rowsOf({ RELAY_PUBLIC_URL: "https://relay.example.com/", RELAY_ADMIN_HOSTS: "Relay.Example.com:443" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^RELAY_ADMIN_HOSTS lists relay\.example\.com, which is also RELAY_PUBLIC_URL's address/);
    expect(row("RELAY_ADMIN_HOSTS")?.problem).toBe(warnings[0]);
  });
});

describe("admin host vs public address", () => {
  it.each([
    [["relay.example.com"], "https://relay.example.com", ["relay.example.com"]],
    [["relay.example.com"], "https://RELAY.example.com/", ["relay.example.com"]],
    [["relay.example.com"], "wss://relay.example.com:443/worker", ["relay.example.com"]],
    [["relay.example.com:8443"], "https://relay.example.com:8443", ["relay.example.com:8443"]],
    // Same name, another port: a tailnet-only `serve` next to a public `funnel` is fine.
    [["machine.tailnet.ts.net:8446"], "https://machine.tailnet.ts.net", []],
    [["relay.example.com"], "http://relay.example.com", []],
    [["other.example.com"], "https://relay.example.com", []],
    [["relay.example.com"], undefined, []],
    [["relay.example.com"], "not a url", []],
    [[], "https://relay.example.com", []],
  ])("%j with RELAY_PUBLIC_URL=%j overlaps at %j", (hosts, url, overlap) => {
    expect(adminHostOverlap(hosts, url)).toEqual(overlap);
  });
});

describe("pause lengths", () => {
  it.each([
    ["30m", 30 * 60_000],
    ["1h", 3600_000],
    ["2d", 2 * 24 * 3600_000],
    ["90", 90 * 60_000],
    [" 45 min ", 45 * 60_000],
    ["3 hours", 3 * 3600_000],
    ["7d", MAX_PAUSE_MS],
  ])("%j is %d ms", (raw, ms) => {
    expect(parseDuration(raw)).toBe(ms);
  });

  it.each([["0m"], ["8d"], ["1w"], ["-1h"], ["1.5h"], ["soon"], [""], ["1h30m"]])("%j isn't one", (raw) => {
    expect(parseDuration(raw)).toBeUndefined();
  });
});

describe("restart command", () => {
  it("names the installer's service on each platform, and the start command in a checkout", () => {
    expect(restartCommand({ installed: true, platform: "darwin" })).toBe(`launchctl kickstart -k gui/$(id -u)/${RELAY_SERVICE_LABEL}`);
    expect(restartCommand({ installed: true, platform: "linux" })).toBe(`systemctl --user restart ${RELAY_UNIT}`);
    expect(restartCommand({ installed: true, platform: "win32" })).toBe(`schtasks /End /TN ${RELAY_TASK_NAME}; schtasks /Run /TN ${RELAY_TASK_NAME}`);
    expect(restartCommand({ installed: false, platform: "darwin" })).toMatch(/^pnpm relay start/);
  });

  it("uses the installer's own service names", () => {
    expect(RELAY_SERVICES).toEqual({ launchd: RELAY_SERVICE_LABEL, systemd: RELAY_UNIT, task: RELAY_TASK_NAME });
  });
});

describe("Slack socket events", () => {
  const recorder = () => {
    let now = 0;
    const rows: string[] = [];
    const changed = socketEvents({ record: (d) => rows.push(d), now: () => now, gapMs: 60_000 });
    return { rows, changed, tick: (ms: number) => (now += ms) };
  };

  it("records a drop and a return on a real change, never the first connect", () => {
    const { rows, changed, tick } = recorder();
    changed(false); // Before the first connect: nothing to compare with.
    changed(true);
    changed(true);
    expect(rows).toEqual([]);
    tick(1000);
    changed(false);
    changed(false); // disconnected, then reconnecting: one change
    tick(61_000);
    changed(true);
    expect(rows).toEqual(["slack_disconnected", "slack_reconnected"]);
  });

  it("a quick drop and return (Slack's routine refresh) records both, so no drop is left open", () => {
    const { rows, changed, tick } = recorder();
    changed(true);
    tick(1000);
    changed(false);
    tick(2000);
    changed(true);
    expect(rows).toEqual(["slack_disconnected", "slack_reconnected"]);
    // Another quick one inside the minute isn't recorded, drop or return.
    tick(10_000);
    changed(false);
    tick(2000);
    changed(true);
    expect(rows).toEqual(["slack_disconnected", "slack_reconnected"]);
    // A minute after the last recorded drop, the next one is.
    tick(60_000);
    changed(false);
    expect(rows).toEqual(["slack_disconnected", "slack_reconnected", "slack_disconnected"]);
  });

  it("a flapping socket records at most one drop (and its return) a minute", () => {
    const { rows, changed, tick } = recorder();
    changed(true);
    tick(120_000);
    for (let i = 0; i < 20; i++) {
      changed(false);
      tick(1000);
      changed(true);
      tick(1000);
    }
    // 40 seconds of flapping: one drop and its return.
    expect(rows).toEqual(["slack_disconnected", "slack_reconnected"]);
    // A drop that lasts, a minute on, is recorded, and its return.
    tick(60_000);
    changed(false);
    tick(3600_000);
    changed(true);
    expect(rows).toEqual(["slack_disconnected", "slack_reconnected", "slack_disconnected", "slack_reconnected"]);
  });
});
