import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
// The installer is plain JavaScript (no type declarations, and tsconfig has no allowJs).
// @ts-expect-error TS7016: implicit any for a .mjs module is fine in this test.
import * as installer from "../scripts/install.mjs";
import { parseAdminHosts } from "../src/relay/admin.ts";

const {
  parseArgs,
  LINGER_MARK,
  T3_TELEMETRY_OFF,
  shellProfile,
  withT3TelemetryOff,
  uninstall,
  npmCommand,
  windowsTaskXml,
  checkNode,
  t3Path,
  winQuote,
  commandFor,
  envFileContent,
  keptSettings,
  activeGhAccount,
  backupName,
  launchdPlist,
  systemdUnit,
  windowsCmd,
  install,
  DEFAULT_SKILLS_REPO,
  skillsReleaseApi,
  skillsReleasePage,
  slackAppLink,
  relayEnvContent,
  checkSlackApp,
  relayAdminCommand,
  relayAdminPassword,
  relayAdminPort,
  DEFAULT_RELAY_ADMIN_PORT,
  isLoopback,
  RELAY_MARK,
  GH_RELEASES,
  T3_RELEASES,
  pathProfile,
  withLocalBinOnPath,
  t3MacDownload,
} = installer;

interface Call {
  cmd: string;
  args: string[];
  opts: { cwd?: string; env?: Record<string, string>; stdio?: string; shell?: boolean };
}

interface FakeOptions {
  /** The folder in the skills release (default skill-issue-1.0.0). */
  skillsDir?: string;
  /** Programs `which`/`where` reports as installed. */
  onPath?: string[];
  /** What `which`/`where` prints for a program on PATH (default: nothing). */
  paths?: Record<string, string>;
  ghAuthCode?: number;
  t3Code?: number;
  pairCode?: number;
  skillsCode?: number;
  /** launchctl print exit code (0 = already loaded). */
  loadedCode?: number;
  /** After bootout, how many more `launchctl print` calls still find the old service (default 0). */
  unloadAfter?: number;
  /** Exit codes for successive `launchctl bootstrap` calls (default: all 0). */
  bootstrapCodes?: number[];
  /** The login `gh auth status --active` reports. */
  ghActive?: string;
  /** What `jira profile list --json` prints (default: two generic profiles). */
  jiraProfiles?: string;
  /** `claude auth status` says it's signed in (default true). */
  claudeSignedIn?: boolean;
  /** What the setup check's `t3 thread start --wait` returns (default: a "pong" reply). */
  agentCheck?: { code: number; stdout: string; stderr?: string };
  /** The service manager already knows a relay service by the installer's name (default: no). */
  relayKnown?: boolean;
  /** The macOS watchdog agent is loaded (default: no). */
  watchdogLoaded?: boolean;
}

const JIRA_PROFILES = JSON.stringify({
  active_profile: "site-b",
  profiles: [
    { name: "site-a", site: "https://a.example.atlassian.net" },
    { name: "site-b", site: "https://b.example.atlassian.net" },
  ],
});

/** A runner that records every command and never executes anything. */
function fakeRunner(o: FakeOptions = {}) {
  const onPath = new Set(o.onPath ?? ["gh", "claude", "jira", "ntn", "aws"]);
  const calls: Call[] = [];
  let bootedOut = false;
  let lingering = o.unloadAfter ?? 0;
  const run = async (cmd: string, args: string[], opts: Call["opts"] = {}) => {
    calls.push({ cmd, args, opts });
    const ok = { code: 0, stdout: "", stderr: "" };
    const fail = (code: number) => ({ code, stdout: "", stderr: "boom" });
    if (cmd === "which" || cmd === "where") return onPath.has(args[0]!) ? { ...ok, stdout: o.paths?.[args[0]!] ? `${o.paths[args[0]!]}\n` : "" } : fail(1);
    if (cmd === "gh" && args[0] === "auth") {
      if (o.ghAuthCode) return fail(o.ghAuthCode);
      // Recent gh versions print the status on stderr.
      if (args.includes("--active") && o.ghActive)
        return { ...ok, stderr: `github.com\n  ✓ Logged in to github.com account ${o.ghActive} (keyring)\n  - Active account: true\n` };
      return ok;
    }
    if (cmd === "tar") {
      const dir = args[args.indexOf("-C") + 1]!;
      const top = o.skillsDir ?? "skill-issue-1.0.0";
      fs.mkdirSync(path.join(dir, top));
      fs.writeFileSync(path.join(dir, top, "install.mjs"), "");
      return ok;
    }
    // Anthropic's installer puts claude on PATH; package managers do the same for gh.
    if (cmd === "sh" && args[1]?.includes("claude.ai/install.sh")) return (onPath.add("claude"), ok);
    if (cmd === "powershell" && args.at(-1)?.includes("claude.ai/install.ps1")) return (onPath.add("claude"), ok);
    if ((["brew", "winget", "sudo"].includes(cmd) && args.includes("gh")) || (cmd === "winget" && args.includes("GitHub.cli"))) return (onPath.add("gh"), ok);
    if (path.basename(cmd) === "claude" && args[0] === "auth") {
      const signedIn = o.claudeSignedIn ?? true;
      return { code: signedIn ? 0 : 1, stdout: JSON.stringify({ loggedIn: signedIn, authMethod: signedIn ? "claude.ai" : "none" }), stderr: "" };
    }
    if (args.some((a) => a.replace(/"/g, "") === "start") && args.some((a) => a.replace(/"/g, "") === "thread")) {
      if (o.t3Code) return fail(o.t3Code);
      return o.agentCheck ? { stderr: "", ...o.agentCheck } : { ...ok, stdout: JSON.stringify({ status: "completed", reply: "pong", error: null }) };
    }
    if (args.some((a) => a.replace(/"/g, "") === "thread")) return o.t3Code ? fail(o.t3Code) : ok;
    if (args.includes("--pair")) return o.pairCode ? fail(o.pairCode) : ok;
    if (args.some((a) => a.endsWith(path.join(o.skillsDir ?? "skill-issue-1.0.0", "install.mjs")))) return o.skillsCode ? fail(o.skillsCode) : ok;
    // Whether the service manager knows a relay by the installer's name (--own-relay's check).
    if (
      (cmd === "launchctl" && args[0] === "print" && args[1]?.endsWith(".relay")) ||
      (cmd === "systemctl" && args[1] === "cat") ||
      (cmd === "schtasks" && args[0] === "/Query")
    )
      return o.relayKnown ? ok : fail(1);
    // The watchdog is its own job: loaded or not, it doesn't change what `print` says about the worker.
    if (cmd === "launchctl" && args[1]?.endsWith(".watchdog")) {
      if (args[0] === "print") return o.watchdogLoaded ? ok : fail(113);
      if (args[0] === "bootout") return ok;
    }
    if (cmd === "launchctl" && args[0] === "bootout") bootedOut = true;
    if (cmd === "launchctl" && args[0] === "print") {
      const still = o.loadedCode === 0 && (!bootedOut || lingering-- > 0);
      return still ? ok : fail(113);
    }
    if (cmd === "launchctl" && args[0] === "bootstrap") {
      const c = o.bootstrapCodes?.shift() ?? 0;
      return c ? { code: c, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" } : ok;
    }
    if (cmd === "jira" && args[0] === "profile") return { ...ok, stdout: o.jiraProfiles ?? JIRA_PROFILES };
    return ok;
  };
  return { run, calls };
}

const homes: string[] = [];
function tempHome(withT3: string | null = "darwin"): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cookiebot-install-test-"));
  homes.push(home);
  if (withT3) {
    const t3 = t3Path(withT3, home);
    fs.mkdirSync(path.dirname(t3), { recursive: true });
    fs.writeFileSync(t3, "");
  }
  return home;
}
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

/** Every file and folder under dir, relative, sorted. */
function listTree(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map(String).sort();
}

const APP = "/opt/cookiebot-app";
const NODE = "/usr/local/bin/node";

/** URLs the fake fetch was asked for, in order (reset per runInstall). */
let fetched: string[] = [];
const SKILLS_RELEASE_API = skillsReleaseApi(DEFAULT_SKILLS_REPO);
const SKILLS_RELEASE_PAGE = skillsReleasePage(DEFAULT_SKILLS_REPO);
/** A file's text, or "" when it isn't there. */
const readIf = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
/** The relay test installs pair with, unless a test gives its own (there's no default relay). */
const RELAY = "https://relay.test";
const SKILLS_ASSET = "https://github.com/User17745/skill-issue/releases/download/v1.0.0/skill-issue-1.0.0.tar.gz";

/**
 * A fetch that answers the skills release API and its download, and hands anything else to
 * `rest` (the GitHub App tests' fake). `release` overrides the API answer.
 */
function fakeFetch(rest?: Parameters<typeof install>[0]["fetch"], release?: () => Response, page?: () => Response): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    if (url === SKILLS_RELEASE_API) return release?.() ?? Response.json({ assets: [{ name: "skill-issue-1.0.0.tar.gz", browser_download_url: SKILLS_ASSET }] });
    if (url === SKILLS_RELEASE_PAGE)
      return page?.() ?? new Response(null, { status: 302, headers: { location: "https://github.com/User17745/skill-issue/releases/tag/v1.0.0" } });
    if (url === SKILLS_ASSET) return new Response("fake");
    if (rest) return (rest as typeof globalThis.fetch)(input, init);
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof globalThis.fetch;
}

async function runInstall(
  platform: string,
  home: string,
  argv: string[],
  fake = fakeRunner(),
  fetchFn?: Parameters<typeof install>[0]["fetch"],
  release?: () => Response,
  page?: () => Response,
  extra: Partial<Parameters<typeof install>[0]> = {},
  noRelay = false,
) {
  const lines: string[] = [];
  fetched = [];
  const code: number = await install({
    fetch: fakeFetch(fetchFn, release, page) as Parameters<typeof install>[0]["fetch"],
    home,
    platform,
    // Every install names its relay, as an invite does, unless the test gives one or the settings
    // already have one (an update), or it's about the relay being missing.
    argv:
      noRelay ||
      argv.some((a) => a.startsWith("--relay") || a === "--own-relay") ||
      argv.includes("--uninstall") ||
      fs.existsSync(path.join(home, ".cookiebot-relay", "set-up-by-installer")) ||
      /^RELAY_URL=/m.test(readIf(path.join(home, ".cookiebot", ".env")))
        ? argv
        : [...argv, "--relay", RELAY],
    run: fake.run,
    log: (l: string) => lines.push(l),
    nodePath: NODE,
    nodeVersion: "24.1.0",
    appDir: APP,
    now: () => new Date(2026, 10, 21, 1, 49, 5),
    uid: 501,
    // Never this machine's own Applications folder or CPU.
    systemApps: path.join(home, "system-applications"),
    arch: "arm64",
    ...extra,
  });
  return { code, output: lines.join("\n"), calls: fake.calls };
}

/** Commands that change something (everything except detection). */
function mutating(calls: Call[]) {
  return calls.filter(
    (c) =>
      !(c.cmd === "which" || c.cmd === "where") &&
      !(c.cmd === "gh" && (c.args[0] === "auth" || (c.args[0] === "api" && c.args[1] === "user"))) &&
      !(path.basename(c.cmd) === "claude" && c.args[0] === "auth") &&
      !(c.cmd === "jira" && c.args[0] === "profile" && c.args[1] === "list") &&
      !c.args.some((a) => a.replace(/"/g, "") === "thread") &&
      !(c.cmd === "launchctl" && c.args[0] === "print") &&
      !(c.cmd === "systemctl" && c.args[1] === "cat") &&
      !(c.cmd === "schtasks" && c.args[0] === "/Query") &&
      !(c.cmd === "loginctl" && c.args[0] === "show-user"),
  );
}
const short = (calls: Call[]) => calls.map((c) => [path.basename(c.cmd.replace(/"/g, "")), ...c.args.slice(0, 2)].join(" "));

describe("parseArgs", () => {
  it("defaults everything off", () => {
    expect(parseArgs([])).toEqual({ yes: false, dryRun: false, noService: false, noSkills: false, uninstall: false, ownRelay: false, help: false });
  });
  it("reads every flag, both value forms", () => {
    const a = parseArgs(["--yes", "--dry-run", "--no-service", "--no-skills", "--relay", "https://r", "--home=/h"]);
    expect(a).toMatchObject({ yes: true, dryRun: true, noService: true, noSkills: true, relay: "https://r", home: "/h" });
  });
  it("takes a skills repo, and checks it and the relay look right", () => {
    expect(parseArgs(["--skills", "acme/team-skills", "--relay", "https://relay.acme.dev"])).toMatchObject({
      skills: "acme/team-skills",
      relay: "https://relay.acme.dev",
    });
    expect(() => parseArgs(["--skills", "not a repo"])).toThrow(/owner\/name/);
    expect(() => parseArgs(["--relay", "relay.acme.dev"])).toThrow(/relay's address/);
  });
  it("rejects unknown flags and missing values", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/Unknown option/);
    expect(() => parseArgs(["--relay"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--home", "--yes"])).toThrow(/needs a value/);
  });
  it("takes an invite token, and refuses something that isn't one (a half-copied command)", () => {
    expect(parseArgs(["--invite", "AbC_d-".repeat(6)]).invite).toBe("AbC_d-".repeat(6));
    expect(() => parseArgs(["--invite", "short"])).toThrow(/invite token/);
    expect(() => parseArgs(["--invite", "x".repeat(30) + ";rm"])).toThrow(/invite token/);
  });
});

describe("T3 Code telemetry", () => {
  it("picks the profile the desktop app reads for each shell, and adds a marked block once", () => {
    expect(shellProfile("/bin/zsh", "/h")).toBe(path.join("/h", ".zshenv"));
    expect(shellProfile("/bin/bash", "/h", (p: string) => p.endsWith(".bash_profile"))).toBe(path.join("/h", ".bash_profile"));
    expect(shellProfile("/usr/bin/fish", "/h")).toBeUndefined();
    const added = withT3TelemetryOff("export PATH=/x:$PATH");
    expect(added).toContain(`\n# Added by the Cookie installer: T3 Code sends no usage telemetry. Delete this block to undo.\n${T3_TELEMETRY_OFF}\n`);
    expect(withT3TelemetryOff(added!)).toBeUndefined();
    expect(withT3TelemetryOff("T3CODE_TELEMETRY_ENABLED=true\n")).toBeUndefined();
  });

  it("a T3 Code the person already has keeps their setting: no shell file, no setx", async () => {
    const home = tempHome("darwin");
    const zshenv = path.join(home, ".zshenv");
    fs.writeFileSync(zshenv, "export EDITOR=vim\n");
    const saved = process.env.T3CODE_TELEMETRY_ENABLED;
    delete process.env.T3CODE_TELEMETRY_ENABLED;
    try {
      expect((await runInstall("darwin", home, ["--yes", "--no-skills"], fakeRunner(), undefined, undefined, undefined, { shell: "/bin/zsh" })).code).toBe(0);
      expect(fs.readFileSync(zshenv, "utf8")).toBe("export EDITOR=vim\n");
      const win = await runInstall("win32", tempHome("win32"), ["--yes", "--no-skills"]);
      expect(win.calls.some((c) => c.cmd === "setx")).toBe(false);
    } finally {
      if (saved !== undefined) process.env.T3CODE_TELEMETRY_ENABLED = saved;
    }
  });

  it("a T3 Code this run set up gets telemetry off, once; the services always set it", async () => {
    const saved = process.env.T3CODE_TELEMETRY_ENABLED;
    delete process.env.T3CODE_TELEMETRY_ENABLED;
    try {
      // macOS without T3: the installer opens t3.codes and waits; the app appears while it waits.
      const home = tempHome(null);
      const zshenv = path.join(home, ".zshenv");
      const appears = async () => {
        fs.mkdirSync(path.dirname(t3Path("darwin", home)), { recursive: true });
        fs.writeFileSync(t3Path("darwin", home), "");
      };
      const extra = { shell: "/bin/zsh", interactive: true, prompt: async (_q: string, fallback: string) => fallback, sleep: appears };
      expect((await runInstall("darwin", home, ["--no-skills"], fakeRunner(), undefined, undefined, undefined, extra)).code).toBe(0);
      expect(fs.readFileSync(zshenv, "utf8").split(T3_TELEMETRY_OFF)).toHaveLength(2);
      // Run again: T3 is there now, so nothing more is added.
      expect((await runInstall("darwin", home, ["--yes", "--no-skills"], fakeRunner(), undefined, undefined, undefined, { shell: "/bin/zsh" })).code).toBe(0);
      expect(fs.readFileSync(zshenv, "utf8").split(T3_TELEMETRY_OFF)).toHaveLength(2);
    } finally {
      if (saved !== undefined) process.env.T3CODE_TELEMETRY_ENABLED = saved;
    }
    expect(systemdUnit({ nodePath: "/n/bin/node", appDir: "/app", home: "/h" })).toContain('Environment="T3CODE_TELEMETRY_ENABLED=false"');
    expect(launchdPlist({ nodePath: "/n/bin/node", appDir: "/app", home: "/h" })).toContain("<key>T3CODE_TELEMETRY_ENABLED</key>\n    <string>false</string>");
    expect(windowsCmd({ nodePath: "C:\\n\\node.exe", appDir: "C:\\app", home: "C:\\h" })).toContain('set "T3CODE_TELEMETRY_ENABLED=false"');
  });
});

describe("uninstall", () => {
  const BLOCK = "\n# Added by the Cookie installer: T3 Code sends no usage telemetry. Delete this block to undo.\nexport T3CODE_TELEMETRY_ENABLED=false\n";
  const go = async (platform: string, home: string, dry = false, lingerOnBefore = false) => {
    const fake = fakeRunner();
    const lines: string[] = [];
    const exec = (cmd: string, args: string[], opts = {}) => fake.run(cmd, args, opts);
    const act = async (cmd: string, args: string[], opts = {}) => (dry ? { code: 0, stdout: "", stderr: "" } : exec(cmd, args, opts));
    const code = await uninstall({ platform, home, uid: 501, dry, exec, act, sleep: async () => {}, log: (l: string) => void lines.push(l) });
    return { code, output: lines.join("\n"), calls: short(fake.calls), lingerOnBefore };
  };

  it("Linux: stops both services, turns off the lingering it turned on, removes the old telemetry block and the home", async () => {
    const home = tempHome(null);
    const work = path.join(home, "code");
    const units = path.join(home, ".config", "systemd", "user");
    fs.mkdirSync(units, { recursive: true });
    for (const u of ["cookiebot.service", "cookiebot-t3.service"]) fs.writeFileSync(path.join(units, u), "[Unit]\n");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", ".env"), `WORKER_WORKSPACE=${work}\n`);
    fs.writeFileSync(path.join(home, ".cookiebot", LINGER_MARK), "");
    fs.writeFileSync(path.join(home, ".profile"), `export EDITOR=vim\n${BLOCK}`);
    const { code, output, calls } = await go("linux", home);
    expect(code).toBe(0);
    expect(calls).toEqual([
      "systemctl --user disable",
      "systemctl --user disable",
      "systemctl --user daemon-reload",
      "systemctl --user reset-failed",
      "loginctl disable-linger",
    ]);
    expect(fs.readdirSync(units)).toEqual([]);
    expect(fs.existsSync(path.join(home, ".cookiebot"))).toBe(false);
    expect(fs.readFileSync(path.join(home, ".profile"), "utf8")).toBe("export EDITOR=vim\n");
    expect(output).toContain(`your workspace ${work}`);
  });

  it("leaves lingering alone when the person turned it on, and changes nothing on a dry run", async () => {
    const home = tempHome(null);
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".zshenv"), BLOCK);
    const dry = await go("linux", home, true);
    expect(dry.output).toContain("[dry-run] would remove");
    expect(fs.existsSync(path.join(home, ".cookiebot"))).toBe(true);
    expect(fs.readFileSync(path.join(home, ".zshenv"), "utf8")).toBe(BLOCK);
    const real = await go("linux", home);
    expect(real.calls).not.toContain("loginctl disable-linger");
    expect(fs.readFileSync(path.join(home, ".zshenv"), "utf8")).toBe("");
  });

  it("macOS and Windows: stops and removes the worker's service", async () => {
    const mac = tempHome("darwin");
    const plist = path.join(mac, "Library", "LaunchAgents", "com.cookiebot.worker.plist");
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, "<plist/>");
    const watchdog = path.join(path.dirname(plist), "com.cookiebot.watchdog.plist");
    fs.writeFileSync(watchdog, "<plist/>");
    // The watchdog goes first, so it can't load the worker again while it's being removed.
    expect((await go("darwin", mac)).calls).toEqual([
      "launchctl bootout gui/501/com.cookiebot.watchdog",
      "launchctl print gui/501/com.cookiebot.watchdog",
      "launchctl bootout gui/501/com.cookiebot.worker",
      "launchctl print gui/501/com.cookiebot.worker",
    ]);
    expect(fs.existsSync(plist)).toBe(false);
    expect(fs.existsSync(watchdog)).toBe(false);
    expect((await go("win32", tempHome("win32"))).calls).toEqual(["schtasks /End /TN", "schtasks /Delete /TN", "powershell -NoProfile -Command"]);
  });

  it("is what the install's summary says to run", async () => {
    const { output } = await runInstall("linux", tempHome("linux"), ["--yes", "--no-skills"]);
    expect(output).toContain(`Uninstall: "${NODE}" "${path.join(APP, "scripts", "install.mjs")}" --uninstall`);
  });
});

describe("windowsTaskXml", () => {
  it("keeps the worker running: on battery, with no time limit, restarted after a failure, one at a time", () => {
    const xml = windowsTaskXml({ launcher: "C:\\Users\\A & B\\.cookiebot\\cookiebot-worker.cmd", user: "CORP\\ana" });
    expect(xml).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");
    expect(xml).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain("<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    // This user's logon, as this user, without admin rights.
    expect(xml).toContain("<LogonTrigger><Enabled>true</Enabled><UserId>CORP\\ana</UserId></LogonTrigger>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>");
    // A path with & stays valid XML.
    expect(xml).toContain('<Command>"C:\\Users\\A &amp; B\\.cookiebot\\cookiebot-worker.cmd"</Command>');
    expect(windowsTaskXml({ launcher: "C:\\x.cmd" })).not.toContain("<UserId>");
  });
});

describe("npmCommand", () => {
  it("on Windows, runs the npm.cmd beside this Node by its full path, else by name", () => {
    expect(npmCommand("darwin", "/n/bin/node")).toBe("npm");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "npm-cmd-"));
    const node = path.join(dir, "node.exe");
    expect(npmCommand("win32", node)).toBe("npm.cmd");
    fs.writeFileSync(path.join(dir, "npm.cmd"), "");
    expect(npmCommand("win32", node)).toBe(path.join(dir, "npm.cmd"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("checkNode", () => {
  it("fails on 23 and passes on 24+", () => {
    expect(checkNode("23.11.0").ok).toBe(false);
    expect(checkNode("v23.0.0").message).toMatch(/Node 24 or newer/);
    expect(checkNode("24.0.0").ok).toBe(true);
    expect(checkNode("v26.9.0").ok).toBe(true);
    expect(checkNode("garbage").ok).toBe(false);
  });
});

describe("t3Path", () => {
  it("uses t3.cmd on Windows and t3 elsewhere", () => {
    expect(t3Path("darwin", "/h")).toBe(path.join("/h", ".t3", "bin", "t3"));
    expect(t3Path("linux", "/h")).toBe(path.join("/h", ".t3", "bin", "t3"));
    expect(t3Path("win32", "/h")).toBe(path.join("/h", ".t3", "bin", "t3.cmd"));
  });
});

describe("winQuote / commandFor", () => {
  it("wraps in double quotes and strips characters cmd.exe interprets", () => {
    expect(winQuote("C:\\Program Files\\x")).toBe('"C:\\Program Files\\x"');
    expect(winQuote('a"b%PATH%c!d!')).toBe('"abPATHcd"');
    expect(winQuote('" & del /q *')).toBe('" & del /q *"');
  });
  it("only uses the shell for .cmd files on Windows", () => {
    expect(commandFor("win32", "C:\\t3.cmd", ["thread", "list"])).toEqual({ cmd: '"C:\\t3.cmd"', args: ['"thread"', '"list"'], shell: true });
    expect(commandFor("win32", "gh", ["auth"])).toEqual({ cmd: "gh", args: ["auth"], shell: false });
    expect(commandFor("darwin", "/x/t3.cmd", ["a"])).toEqual({ cmd: "/x/t3.cmd", args: ["a"], shell: false });
  });
});

describe("env file", () => {
  it("has the four settings and no secrets", () => {
    const c = envFileContent({ relayUrl: "https://r", model: "m", workspace: "/w s", t3Bin: "/t3" });
    expect(c).toContain("RELAY_URL=https://r\n");
    expect(c).toContain("AGENT_MODEL=m\n");
    expect(c).toContain("WORKER_WORKSPACE='/w s'\n");
    expect(c).toContain("T3_BIN=/t3\n");
    expect(c).not.toMatch(/KEY|TOKEN|SECRET/i);
  });
  it("quotes values so Node's own .env parser reads them back unchanged", async () => {
    const { parseEnv } = await import("node:util");
    const workspace = "C:\\Users\\John Smith\\notes";
    const parsed = parseEnv(envFileContent({ relayUrl: "https://r", model: "m", workspace, t3Bin: "/a b/t3" }));
    expect(parsed.WORKER_WORKSPACE).toBe(workspace);
    expect(parsed.T3_BIN).toBe("/a b/t3");
  });
  it("names backups by local timestamp", () => {
    expect(backupName(new Date(2026, 0, 2, 3, 4, 5))).toBe(".env.20260102-030405");
  });
  it("backs up an existing .env before overwriting, and doesn't re-back-up when unchanged", async () => {
    const home = tempHome();
    const envFile = path.join(home, ".cookiebot", ".env");
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, "RELAY_URL=old\n");

    const first = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"]);
    expect(first.code).toBe(0);
    const backup = path.join(home, ".cookiebot", ".env.20261121-014905");
    expect(fs.readFileSync(backup, "utf8")).toBe("RELAY_URL=old\n");
    expect(fs.readFileSync(envFile, "utf8")).toContain("RELAY_URL=old\n");
    expect(fs.readFileSync(envFile, "utf8")).toContain("# Written by scripts/install.mjs");
    if (process.platform !== "win32") expect(fs.statSync(path.join(home, ".cookiebot")).mode & 0o777).toBe(0o700);

    // Second run: same content, so no new backup and nothing lost.
    const second = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"]);
    expect(second.code).toBe(0);
    expect(fs.readdirSync(path.join(home, ".cookiebot")).filter((f) => f.startsWith(".env."))).toEqual([".env.20261121-014905"]);
  });
  it("never overwrites an older backup from the same second", async () => {
    const home = tempHome();
    const dir = path.join(home, ".cookiebot");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ".env"), "A=1\n");
    fs.writeFileSync(path.join(dir, ".env.20261121-014905"), "older\n");
    await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"]);
    expect(fs.readFileSync(path.join(dir, ".env.20261121-014905"), "utf8")).toBe("older\n");
    expect(fs.readFileSync(path.join(dir, ".env.20261121-014905-2"), "utf8")).toBe("A=1\n");
  });
});

describe("service files", () => {
  const opts = { nodePath: "/n/bin/node", appDir: "/app", home: "/h" };
  it("launchd plist", () => {
    const p = launchdPlist(opts);
    expect(p).toContain("<string>com.cookiebot.worker</string>");
    expect(p).toContain("<string>/n/bin/node</string>");
    expect(p).toContain(`<string>${path.join("/app", "src", "index.ts")}</string>`);
    expect(p).toContain("<key>WorkingDirectory</key>\n  <string>/app</string>");
    expect(p).toContain(`<string>${path.join("/h", ".cookiebot", ".env")}</string>`);
    expect(p).toContain(`/n/bin:${path.join("/h", ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`);
    expect(p).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(p).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/);
    expect(p).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>90<\/integer>/);
    expect(p).toMatch(/<key>ProcessType<\/key>\s*<string>Standard<\/string>/);
    expect(p).toContain(path.join("/h", "Library", "Logs", "cookiebot.log"));
  });
  // The unit is only ever written on Linux, where paths use "/".
  it.skipIf(process.platform === "win32")("systemd unit", () => {
    const u = systemdUnit(opts);
    expect(u).toContain(`ExecStart="/n/bin/node" "${path.join("/app", "src", "index.ts")}"`);
    expect(u).toContain("WorkingDirectory=/app\n");
    expect(u).toContain(`Environment="WORKER_ENV_FILE=${path.join("/h", ".cookiebot", ".env")}"`);
    expect(u).toContain('Environment="PATH=/n/bin:');
    expect(u).toContain("Restart=on-failure");
    expect(u).toContain("RestartSec=30");
    // The worker exits 143 on SIGTERM (so launchd restarts it after a stray one, #110): a clean stop here.
    expect(u).toContain("SuccessExitStatus=143");
    expect(u).toContain("WantedBy=default.target");
  });
  it("windows launcher", () => {
    const w = windowsCmd(opts);
    expect(w).toContain(`set "WORKER_ENV_FILE=${path.join("/h", ".cookiebot", ".env")}"`);
    expect(w).toContain('cd /d "/app"');
    expect(w).toContain(`"/n/bin/node" "${path.join("/app", "src", "index.ts")}" >> "${path.join("/h", ".cookiebot", "worker.log")}" 2>&1`);
    expect(w).toContain("\r\n");
  });
  it("windows launcher starts a refused worker (exit 3) again itself, after 30 s, and stops on any other exit", () => {
    const lines: string[] = windowsCmd(opts).split("\r\n");
    const run = lines.findIndex((l) => l.startsWith('"/n/bin/node"'));
    // Before: node ran once, so a refused worker stayed stopped until the next logon, while its
    // log said the service would start it again.
    expect(lines[run - 1]).toBe(":run");
    expect(lines.slice(run + 1).filter((l) => !l.startsWith("rem"))).toEqual(["if %errorlevel% neq 3 goto :eof", "ping -n 31 127.0.0.1 >nul", "goto run", ""]);
    // The relay's launcher has no loop: it never exits with 3 for a refusal.
    const relay = windowsCmd({ ...opts, role: "relay" });
    expect(relay).not.toContain("goto run");
    expect(relay).not.toContain("errorlevel");
  });
});

describe("install() dry run", () => {
  const cases: Array<[string, string[]]> = [
    ["darwin", ["npm install", "tar -xzf", "node", "node", "launchctl enable", "launchctl bootstrap", "launchctl bootstrap"]],
    ["linux", ["npm install", "tar -xzf", "node", "node", "systemctl --user", "systemctl --user", "systemctl --user", "loginctl enable-linger"]],
    ["win32", ["npm.cmd install", "tar -xzf", "node", "node", "schtasks /Create", "schtasks /End", "schtasks /Run"]],
  ];
  for (const [platform, expected] of cases) {
    it(`prints the plan and writes nothing on ${platform}`, async () => {
      const home = tempHome(platform);
      const before = listTree(home);
      const { code, output, calls } = await runInstall(platform, home, ["--dry-run", "--yes"]);
      expect(code).toBe(0);
      expect(listTree(home)).toEqual(before);
      // Only read-only detection commands reached the runner.
      expect(mutating(calls)).toEqual([]);
      // First word (basename) plus the second word unless it's a path, e.g. "tar -xzf", "node".
      const planned = [...output.matchAll(/would run: (\S+) ?(\S*)/g)].map((m) =>
        [path.basename(m[1]!), /^(\/|\\|[A-Za-z]:\\).*[\\/]/.test(m[2]!) ? "" : m[2]].filter(Boolean).join(" "),
      );
      expect(planned).toEqual(expected);
      expect(output).toContain("would write");
      expect(output).toContain("Uninstall:");
    });
  }

  it("macOS without T3: shows it would be downloaded and opened, and changes nothing", async () => {
    const home = tempHome(null);
    const { code, output } = await runInstall("darwin", home, ["--dry-run"], fakeRunner(), undefined, undefined, undefined, { shell: "/bin/zsh" });
    expect(code).toBe(0);
    expect(output).toContain(`[dry-run] would download the latest T3 Code from ${T3_RELEASES}`);
    expect(output).toContain(`[dry-run] would run: open ${path.join(home, "Applications", "T3 Code.app")}`);
    expect(listTree(home)).toEqual([]);
  });
});

describe("install() real run with a fake runner", () => {
  it("Linux without the desktop app: uses the t3 CLI found on PATH", async () => {
    const home = tempHome(null);
    const { code, output, calls } = await runInstall(
      "linux",
      home,
      ["--yes", "--no-service"],
      fakeRunner({ onPath: ["gh", "t3"], paths: { t3: "/usr/bin/t3" } }),
    );
    expect(code).toBe(0);
    expect(output).toMatch(/T3 Code CLI\s+found\s+\/usr\/bin\/t3/);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain("T3_BIN=/usr/bin/t3");
    expect(calls.some((c) => c.cmd === "/usr/bin/t3" && c.args.includes("thread"))).toBe(true);
  });

  it("counts a running T3 with no project yet as found, but warns when the server isn't running", async () => {
    const noProject = fakeRunner();
    const run = noProject.run;
    noProject.run = async (cmd, args, opts) =>
      args.includes("thread")
        ? { code: 1, stdout: "", stderr: "No T3 Code project matches '.'. Pass a project id or a path inside a project." }
        : run(cmd, args, opts);
    const fresh = await runInstall("darwin", tempHome("darwin"), ["--yes", "--no-service"], noProject);
    expect(fresh.output).not.toContain("`t3 thread list` failed");

    const down = await runInstall("darwin", tempHome("darwin"), ["--yes", "--no-service"], fakeRunner({ t3Code: 1 }));
    expect(down.output).toContain("`t3 thread list` failed");
  });

  it("finds the GitHub login through the API when gh is too old for `auth status --active`", async () => {
    const oldGh = fakeRunner();
    const run = oldGh.run;
    oldGh.run = async (cmd, args, opts) => {
      if (cmd === "gh" && args.includes("--active")) return { code: 1, stdout: "", stderr: "unknown flag: --active" };
      if (cmd === "gh" && args[0] === "api" && args[1] === "user") return { code: 0, stdout: "octo-cat\n", stderr: "" };
      return run(cmd, args, opts);
    };
    const home = tempHome("darwin");
    const { code } = await runInstall("darwin", home, ["--yes", "--no-service"], oldGh);
    expect(code).toBe(0);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain("GITHUB_ACCOUNT=octo-cat");
  });

  it("Linux without T3: installs Claude Code and the T3 CLI, runs `t3 serve` as a user service, and uses it", async () => {
    const home = tempHome(null);
    const { code, output, calls } = await runInstall("linux", home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ onPath: ["gh"] }));
    expect(code).toBe(0);
    const own = path.join(home, ".cookiebot", "t3", "bin", "t3");
    expect(short(mutating(calls)).slice(0, 6)).toEqual([
      "sh -c curl -fsSL https://claude.ai/install.sh | bash",
      "npm install --global",
      "systemctl --user daemon-reload",
      "systemctl --user enable",
      "systemctl --user restart",
      "loginctl enable-linger",
    ]);
    const unit = fs.readFileSync(path.join(home, ".config", "systemd", "user", "cookiebot-t3.service"), "utf8");
    expect(calls.find((c) => c.args.includes("--global"))!.args).toEqual(["install", "--global", "--prefix", path.join(home, ".cookiebot", "t3"), "t3"]);
    expect(calls.filter((c) => c.cmd === "systemctl").map((c) => c.args.at(-1))).toContain("cookiebot-t3.service");
    expect(unit).toContain(`ExecStart="${own}" serve --no-browser "${home}"`);
    expect(unit).toContain(path.join(home, ".local", "bin"));
    // It turned lingering on, so an uninstall turns it off again.
    expect(fs.existsSync(path.join(home, ".cookiebot", LINGER_MARK))).toBe(true);
    expect(output).toContain("sign in to Claude once");
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain(`T3_BIN=${own}`);
  });

  it("Linux: a T3 already on PATH but not running gets only the service, not a second install", async () => {
    const home = tempHome(null);
    const fake = fakeRunner({ onPath: ["gh", "t3", "claude"], paths: { t3: "/usr/bin/t3" } });
    const run = fake.run;
    let listed = 0;
    fake.run = async (cmd, args, opts) =>
      cmd === "/usr/bin/t3" && args.includes("thread") && listed++ === 0
        ? { code: 1, stdout: "", stderr: "No running T3 Code server uses ~/.t3." }
        : run(cmd, args, opts);
    const { code, calls } = await runInstall("linux", home, ["--yes", "--no-skills", "--no-service"], fake);
    expect(code).toBe(0);
    expect(calls.some((c) => c.args.includes("--global") || c.cmd === "sh")).toBe(false);
    expect(fs.readFileSync(path.join(home, ".config", "systemd", "user", "cookiebot-t3.service"), "utf8")).toContain('ExecStart="/usr/bin/t3" serve');
  });

  it("macOS without T3, unattended, when it can't be downloaded: stops with the link", async () => {
    const { code, output } = await runInstall("darwin", tempHome(null), ["--yes"], fakeRunner({ onPath: ["gh"] }));
    expect(code).toBe(1);
    expect(output).toContain("install T3 Code from https://t3.codes");
  });

  it("macOS without T3, at a terminal, when it can't be downloaded: opens the download page and carries on once T3 appears", async () => {
    const home = tempHome(null);
    const fake = fakeRunner({ onPath: ["gh"] });
    const appT3 = t3Path("darwin", home);
    let waits = 0;
    const code = await install({
      home,
      platform: "darwin",
      argv: ["--no-skills", "--no-service", "--relay", RELAY],
      run: fake.run,
      fetch: fakeFetch() as Parameters<typeof install>[0]["fetch"],
      systemApps: path.join(home, "system-applications"),
      log: () => {},
      prompt: async (_q: string, d: string) => d,
      interactive: true,
      // The person installs T3 while the installer waits.
      sleep: async () => {
        if (++waits === 3) fs.mkdirSync(path.dirname(appT3), { recursive: true }), fs.writeFileSync(appT3, "");
      },
      nodePath: NODE,
      nodeVersion: "24.1.0",
      appDir: APP,
    });
    expect(code).toBe(0);
    expect(fake.calls.some((c) => c.cmd === "open" && c.args[0] === "https://t3.codes")).toBe(true);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain(`T3_BIN=${appT3}`);
  });

  it("macOS: writes the env file and plist under the temp home and records launchctl calls", async () => {
    const home = tempHome("darwin");
    const fake = fakeRunner({ loadedCode: 0 });
    const { code, calls } = await runInstall("darwin", home, ["--yes"], fake);
    expect(code).toBe(0);

    const env = fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8");
    expect(env).toContain(`WORKER_WORKSPACE=${path.join(home, ".cookiebot", "workspace")}`);
    expect(env).toContain(`T3_BIN=${t3Path("darwin", home)}`);
    expect(fs.existsSync(path.join(home, ".cookiebot", "workspace"))).toBe(true);
    // The desktop app's launcher wins over a `t3` on PATH.
    expect(calls.some((c) => c.cmd === "which" && c.args[0] === "t3")).toBe(false);
    expect(fs.existsSync(path.join(home, ".cookiebot", "key"))).toBe(false);
    const plist = path.join(home, "Library", "LaunchAgents", "com.cookiebot.worker.plist");
    expect(fs.readFileSync(plist, "utf8")).toContain(APP);

    expect(short(mutating(calls))).toEqual([
      "npm install --omit=dev",
      "tar -xzf " + calls.find((c) => c.cmd === "tar")!.args[1],
      "node " + calls.find((c) => c.args.some((a) => a.endsWith("install.mjs")))!.args[0] + " --skills-only",
      `node ${path.join(APP, "src", "index.ts")} --pair`,
      "launchctl bootout gui/501/com.cookiebot.worker",
      "launchctl enable gui/501/com.cookiebot.worker",
      `launchctl bootstrap gui/501`,
      // The watchdog, after the worker.
      `launchctl bootstrap gui/501`,
    ]);
    const watchdog = path.join(home, "Library", "LaunchAgents", "com.cookiebot.watchdog.plist");
    expect(calls.filter((c) => c.args[0] === "bootstrap").map((c) => c.args[2])).toEqual([plist, watchdog]);
    expect(fs.readFileSync(watchdog, "utf8")).toContain(`'${plist}'`);
    const pair = calls.find((c) => c.args.includes("--pair"))!;
    expect(pair.cmd).toBe(NODE);
    expect(pair.opts.env).toEqual({ WORKER_ENV_FILE: path.join(home, ".cookiebot", ".env") });
    expect(pair.opts.stdio).toBe("inherit");
  });

  it("pairs with an invite: the token goes to the pairing step only, never into the .env or the log", async () => {
    const home = tempHome("darwin");
    const token = "T0ken_".repeat(6);
    const { code, calls, output } = await runInstall("darwin", home, ["--yes", "--invite", token], fakeRunner({ loadedCode: 0 }));
    expect(code).toBe(0);
    expect(calls.find((c) => c.args.includes("--pair"))!.opts.env).toEqual({ WORKER_ENV_FILE: path.join(home, ".cookiebot", ".env"), WORKER_INVITE: token });
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).not.toContain(token);
    expect(output).not.toContain(token);
  });

  it("macOS: waits for the old service to unload before starting the new one", async () => {
    const home = tempHome("darwin");
    const waits: number[] = [];
    const fake = fakeRunner({ loadedCode: 0, unloadAfter: 3 });
    const { code, calls } = await runInstall("darwin", home, ["--yes", "--no-skills"], fake, undefined, undefined, undefined, {
      sleep: async (ms: number) => void waits.push(ms),
    });
    expect(code).toBe(0);
    const launchctl = calls.filter((c) => c.cmd === "launchctl").map((c) => c.args[0]);
    // print (watchdog, not loaded) · print (loaded) · bootout · print ×3 still there · print gone · enable · bootstrap · bootstrap (watchdog)
    expect(launchctl).toEqual(["print", "print", "bootout", "print", "print", "print", "print", "enable", "bootstrap", "bootstrap"]);
    expect(waits).toEqual([500, 500, 500]);
  });

  it("macOS: tries bootstrap again when launchd still says 5 (Input/output error)", async () => {
    const home = tempHome("darwin");
    const fake = fakeRunner({ loadedCode: 0, bootstrapCodes: [5, 5] });
    const { code, calls } = await runInstall("darwin", home, ["--yes", "--no-skills"], fake, undefined, undefined, undefined, { sleep: async () => {} });
    expect(code).toBe(0);
    // Three for the worker, then one for the watchdog.
    expect(calls.filter((c) => c.args[0] === "bootstrap")).toHaveLength(4);
  });

  it("macOS: stops a loaded watchdog before replacing the worker, and runs on without one that won't start", async () => {
    const home = tempHome("darwin");
    const { code, calls, output } = await runInstall(
      "darwin",
      home,
      ["--yes", "--no-skills"],
      fakeRunner({ loadedCode: 0, watchdogLoaded: true, bootstrapCodes: [0, 37] }),
      undefined,
      undefined,
      undefined,
      { sleep: async () => {} },
    );
    expect(code).toBe(0);
    const order = calls.filter((c) => c.cmd === "launchctl" && c.args[0] !== "print").map((c) => `${c.args[0]} ${c.args.at(-1)}`);
    expect(order[0]).toBe("bootout gui/501/com.cookiebot.watchdog");
    expect(order[1]).toBe("bootout gui/501/com.cookiebot.worker");
    expect(output).toContain("couldn't start the watchdog");
  });

  it("macOS: gives up with the error when bootstrap keeps failing, and on any other error at once", async () => {
    const keepsFailing = await runInstall(
      "darwin",
      tempHome("darwin"),
      ["--yes", "--no-skills"],
      fakeRunner({ bootstrapCodes: [5, 5, 5, 5, 5] }),
      undefined,
      undefined,
      undefined,
      {
        sleep: async () => {},
      },
    );
    expect(keepsFailing.code).not.toBe(0);
    expect(keepsFailing.calls.filter((c) => c.args[0] === "bootstrap")).toHaveLength(4);
    expect(keepsFailing.output).toContain("launchctl bootstrap failed (exit 5)");
    const other = await runInstall(
      "darwin",
      tempHome("darwin"),
      ["--yes", "--no-skills"],
      fakeRunner({ bootstrapCodes: [37] }),
      undefined,
      undefined,
      undefined,
      {
        sleep: async () => {},
      },
    );
    expect(other.code).not.toBe(0);
    expect(other.calls.filter((c) => c.args[0] === "bootstrap")).toHaveLength(1);
  });

  it("macOS: skips bootout when the service isn't loaded", async () => {
    const home = tempHome("darwin");
    const { calls } = await runInstall("darwin", home, ["--yes", "--no-skills"]);
    expect(calls.some((c) => c.args[0] === "bootout")).toBe(false);
    expect(calls.some((c) => c.args[0] === "bootstrap")).toBe(true);
  });

  it("linux: writes the user unit and enables it", async () => {
    const home = tempHome("linux");
    const { code, calls, output } = await runInstall("linux", home, ["--yes", "--no-skills"]);
    expect(code).toBe(0);
    expect(fs.readFileSync(path.join(home, ".config", "systemd", "user", "cookiebot.service"), "utf8")).toContain("Restart=on-failure");
    // restart, not start: a re-run (an update) has the old code running.
    expect(short(mutating(calls)).slice(-4)).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable",
      "systemctl --user restart",
      "loginctl enable-linger",
    ]);
    expect(output).not.toContain("sudo loginctl");
  });

  it("linux: says how to keep it running after logout when it can't turn linger on itself", async () => {
    const fake = fakeRunner();
    const run = fake.run;
    fake.run = async (cmd, args, opts) => (cmd === "loginctl" ? { code: 1, stdout: "", stderr: "Access denied" } : run(cmd, args, opts));
    const { code, output } = await runInstall("linux", tempHome("linux"), ["--yes", "--no-skills"], fake);
    expect(code).toBe(0);
    expect(output).toContain("sudo loginctl enable-linger $USER");
  });

  it("skips pairing when the relay says this key is already paired (a re-run mustn't knock the worker off)", async () => {
    const home = tempHome("linux");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", "key"), "k-123\n");
    const auth: string[] = [];
    const me = (async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://relay.example/me");
      auth.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ paired: true, online: true, owner: "U0OWNER" });
    }) as Parameters<typeof install>[0]["fetch"];
    const { code, output, calls } = await runInstall("linux", home, ["--yes", "--no-skills", "--relay", "wss://relay.example"], fakeRunner(), me);
    expect(code).toBe(0);
    expect(auth).toEqual(["Bearer k-123"]);
    expect(output).toContain("already paired as U0OWNER");
    expect(calls.some((c) => c.args.includes("--pair"))).toBe(false);
  });

  it("adds the workspace as a T3 project when it isn't one yet, and leaves it when it is", async () => {
    const fresh = fakeRunner();
    const run = fresh.run;
    fresh.run = async (cmd, args, opts) =>
      args.includes("thread") && args.includes("--project") ? { code: 1, stdout: "", stderr: "No T3 Code project matches '/w'." } : run(cmd, args, opts);
    const home = tempHome("linux");
    const a = await runInstall("linux", home, ["--yes", "--no-skills", "--no-service"], fresh);
    expect(a.code).toBe(0);
    const add = a.calls.find((c) => c.args[0] === "project");
    expect(add?.args).toEqual(["project", "add", path.join(home, ".cookiebot", "workspace")]);

    const b = await runInstall("linux", tempHome("linux"), ["--yes", "--no-skills", "--no-service"]);
    expect(b.calls.some((c) => c.args[0] === "project")).toBe(false);
  });

  it("pairs when the key isn't paired, or there's no key yet", async () => {
    const home = tempHome("linux");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", "key"), "k-123\n");
    const f = (async () => Response.json({ paired: false })) as Parameters<typeof install>[0]["fetch"];
    const a = await runInstall("linux", home, ["--yes", "--no-skills", "--relay", "https://relay.example"], fakeRunner(), f);
    expect(a.calls.some((c) => c.args.includes("--pair"))).toBe(true);
    const b = await runInstall("linux", tempHome("linux"), ["--yes", "--no-skills", "--relay", "https://relay.example"], fakeRunner(), f);
    expect(b.calls.some((c) => c.args.includes("--pair"))).toBe(true);
  });

  it("stops a worker service left from an earlier install before pairing, so the two don't keep closing each other's connection", async () => {
    const f = (async () => Response.json({ paired: false })) as Parameters<typeof install>[0]["fetch"];
    const cases: Array<[string, string, (c: Call) => boolean]> = [
      ["linux", ".config/systemd/user/cookiebot.service", (c) => c.cmd === "systemctl" && c.args.join(" ") === "--user stop cookiebot.service"],
      [
        "darwin",
        "Library/LaunchAgents/com.cookiebot.worker.plist",
        (c) => c.cmd === "launchctl" && c.args.join(" ") === "bootout gui/501/com.cookiebot.worker",
      ],
      ["win32", ".cookiebot/cookiebot-worker.cmd", (c) => c.cmd === "schtasks" && c.args.join(" ") === "/End /TN cookiebot"],
    ];
    for (const [platform, file, isStop] of cases) {
      const home = tempHome(platform);
      fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
      fs.writeFileSync(path.join(home, file), "old service\n");
      fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
      fs.writeFileSync(path.join(home, ".cookiebot", "key"), "k-123\n");
      const { code, output, calls } = await runInstall(platform, home, ["--yes", "--no-skills"], fakeRunner({ loadedCode: 0 }), f);
      expect(code, platform).toBe(0);
      expect(output, platform).toContain("stopped the background service while pairing");
      const stop = calls.findIndex(isStop);
      const pair = calls.findIndex((c) => c.args.includes("--pair"));
      expect(stop, platform).toBeGreaterThan(-1);
      expect(stop, platform).toBeLessThan(pair);
    }
    // A fresh install has no service to stop.
    const fresh = await runInstall("linux", tempHome("linux"), ["--yes", "--no-skills"], fakeRunner(), f);
    expect(fresh.output).not.toContain("stopped the background service");
  });

  it("stops instead of pairing when the relay can't say whether the key is paired (pairing could knock the running worker off)", async () => {
    for (const [answer, says] of [
      [() => new Response("bad gateway", { status: 502 }), "HTTP 502"],
      [
        () => {
          throw new TypeError("fetch failed");
        },
        "fetch failed",
      ],
    ] as Array<[() => Response, string]>) {
      const home = tempHome("linux");
      fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
      fs.writeFileSync(path.join(home, ".cookiebot", "key"), "k-123\n");
      const f = (async () => answer()) as Parameters<typeof install>[0]["fetch"];
      const { code, calls, output } = await runInstall("linux", home, ["--yes", "--no-skills", "--relay", "https://relay.example"], fakeRunner(), f);
      expect(code).toBe(1);
      expect(output).toContain(says);
      expect(output).toContain("run the install again");
      expect(calls.some((c) => c.args.includes("--pair"))).toBe(false);
      expect(calls.some((c) => c.cmd === "systemctl" && c.args.includes("restart"))).toBe(false);
    }
  });

  it("windows: writes the launcher, registers and starts the task, spawns .cmd via the shell", async () => {
    const home = tempHome("win32");
    const { code, calls } = await runInstall("win32", home, ["--yes", "--no-skills"]);
    expect(code).toBe(0);
    const launcher = path.join(home, ".cookiebot", "cookiebot-worker.cmd");
    expect(fs.readFileSync(launcher, "utf8")).toContain("worker.log");
    const create = calls.find((c) => c.args[0] === "/Create")!;
    const xmlFile = path.join(home, ".cookiebot", "cookiebot-task.xml");
    expect(create.args).toEqual(["/Create", "/TN", "cookiebot", "/XML", xmlFile, "/F"]);
    // UTF-16 with its byte-order mark, as schtasks reads it.
    const raw = fs.readFileSync(xmlFile);
    expect([raw[0], raw[1]]).toEqual([0xff, 0xfe]);
    expect(raw.toString("utf16le")).toContain(`<Command>"${launcher}"</Command>`);
    expect(calls.at(-2)!.args).toEqual(["/End", "/TN", "cookiebot"]);
    expect(calls.at(-1)!.args).toEqual(["/Run", "/TN", "cookiebot"]);
    const npm = calls.find((c) => c.args.includes('"--omit=dev"'))!;
    expect(npm).toMatchObject({ cmd: '"npm.cmd"', opts: { shell: true } });
    const t3 = calls.find((c) => c.args.includes('"thread"'))!;
    expect(t3.opts.shell).toBe(true);
  });

  it("--no-service skips the service step", async () => {
    const home = tempHome("darwin");
    const { code, calls } = await runInstall("darwin", home, ["--yes", "--no-service"]);
    expect(code).toBe(0);
    expect(calls.some((c) => c.cmd === "launchctl")).toBe(false);
    expect(fs.existsSync(path.join(home, "Library", "LaunchAgents"))).toBe(false);
  });

  it("--no-skills skips the skills download", async () => {
    const home = tempHome("darwin");
    const { calls } = await runInstall("darwin", home, ["--yes", "--no-skills"]);
    expect(fetched).toEqual([]);
    expect(calls.some((c) => c.cmd === "tar")).toBe(false);
  });

  it("runs the skills installer with --skills-only and --keep-existing, so it never touches AGENTS.md or a skill of theirs", async () => {
    const { calls } = await runInstall("darwin", tempHome("darwin"), ["--yes", "--no-service"]);
    expect(calls.find((c) => c.args.some((a) => a.endsWith("install.mjs")))!.args.slice(1)).toEqual(["--skills-only", "--keep-existing", "--yes"]);
  });

  it("--skills installs another repo's release, and an update keeps it", async () => {
    const home = tempHome("darwin");
    const api = skillsReleaseApi("acme/team-skills");
    const asset = "https://github.com/acme/team-skills/releases/download/v3.0.0/team-skills-3.0.0.tar.gz";
    const other = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === api) return Response.json({ assets: [{ name: "team-skills-3.0.0.tar.gz", browser_download_url: asset }] });
      if (url === asset) return new Response("fake");
      throw new Error(`unexpected fetch ${url}`);
    }) as Parameters<typeof install>[0]["fetch"];
    const fake = () => fakeRunner({ skillsDir: "team-skills-3.0.0" });
    const first = await runInstall("darwin", home, ["--yes", "--no-service", "--skills", "acme/team-skills"], fake(), other);
    expect(first.code).toBe(0);
    expect(fetched).toEqual([api, asset]);
    expect(first.calls.some((c) => c.args.some((a) => a.endsWith(path.join("team-skills-3.0.0", "install.mjs"))))).toBe(true);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain("SKILLS_REPO=acme/team-skills\n");
    expect((await runInstall("darwin", home, ["--yes", "--no-service"], fake(), other)).code).toBe(0);
    expect(fetched).toEqual([api, asset]);
    // The default repo isn't written down.
    const plain = tempHome("darwin");
    await runInstall("darwin", plain, ["--yes", "--no-service"]);
    expect(fs.readFileSync(path.join(plain, ".cookiebot", ".env"), "utf8")).not.toContain("SKILLS_REPO");
  });

  it("downloads the skills from the public release with no gh command", async () => {
    const home = tempHome("darwin");
    const { code, calls } = await runInstall("darwin", home, ["--yes", "--no-service"]);
    expect(code).toBe(0);
    expect(fetched).toEqual([SKILLS_RELEASE_API, SKILLS_ASSET]);
    expect(calls.some((c) => c.cmd === "gh" && c.args[0] === "release")).toBe(false);
    expect(calls.find((c) => c.cmd === "tar")!.args[1]).toMatch(/skill-issue-1\.0\.0\.tar\.gz$/);
  });

  it.each([
    ["the API errors", () => new Response("rate limited", { status: 403 }), "HTTP 403"],
    ["the release has no tarball", () => Response.json({ assets: [] }), "no .tar.gz"],
    [
      "the network is down",
      () => {
        throw new TypeError("fetch failed");
      },
      "fetch failed",
    ],
  ])("only warns when %s and the release page can't say either", async (_why, release, says) => {
    const home = tempHome("darwin");
    const noRedirect = () => new Response("nope", { status: 500 });
    const { code, output, calls } = await runInstall("darwin", home, ["--yes", "--no-service"], fakeRunner(), undefined, release, noRedirect);
    expect(code).toBe(0);
    expect(output).toContain(says);
    expect(output).toContain("team skills were not installed");
    expect(calls.some((c) => c.cmd === "tar")).toBe(false);
  });

  it("finds the release from the release page when the API turns this address away (rate limit)", async () => {
    const home = tempHome("darwin");
    const limited = () => new Response("rate limited", { status: 403 });
    const { code, output, calls } = await runInstall("darwin", home, ["--yes", "--no-service"], fakeRunner(), undefined, limited);
    expect(code).toBe(0);
    expect(fetched).toEqual([SKILLS_RELEASE_API, SKILLS_RELEASE_PAGE, SKILLS_ASSET]);
    expect(output).not.toContain("team skills were not installed");
    expect(calls.find((c) => c.cmd === "tar")!.args[1]).toMatch(/skill-issue-1\.0\.0\.tar\.gz$/);
  });

  it("a failing skills installer only warns", async () => {
    const home = tempHome("darwin");
    const { code, output } = await runInstall("darwin", home, ["--yes"], fakeRunner({ skillsCode: 2 }));
    expect(code).toBe(0);
    expect(output).toContain("team skills were not installed");
  });

  it("--relay overrides the relay URL", async () => {
    const home = tempHome("darwin");
    await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service", "--relay", "https://relay.example"]);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain("RELAY_URL=https://relay.example\n");
  });

  it("asks only for the workspace, only on a first install, and only when interactive", async () => {
    const home = tempHome("darwin");
    const asked: string[] = [];
    const fake = fakeRunner({ ghActive: "work-login" });
    const run = (argv: string[]) =>
      install({
        home,
        platform: "darwin",
        argv,
        run: fake.run,
        log: () => {},
        prompt: async (q: string) => (asked.push(q), "~/ws"),
        interactive: true,
        nodePath: NODE,
        nodeVersion: "24.0.0",
        appDir: APP,
      });
    expect(await run(["--no-skills", "--no-service", "--relay", RELAY])).toBe(0);
    expect(asked).toEqual(["Workspace folder (where your repos are)"]);
    const env = fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8");
    expect(env).toContain("AGENT_MODEL=claude-opus-5-5");
    expect(env).toContain("GITHUB_ACCOUNT=work-login\n");
    expect(env).toContain(`WORKER_WORKSPACE=${path.join(home, "ws")}`);

    // An update asks nothing and keeps the folder.
    expect(await run(["--no-skills", "--no-service"])).toBe(0);
    expect(asked).toHaveLength(1);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain(`WORKER_WORKSPACE=${path.join(home, "ws")}`);
  });

  it("running twice is safe", async () => {
    const home = tempHome("darwin");
    expect((await runInstall("darwin", home, ["--yes"])).code).toBe(0);
    expect((await runInstall("darwin", home, ["--yes"], fakeRunner({ loadedCode: 0 }))).code).toBe(0);
    expect(fs.readdirSync(path.join(home, ".cookiebot")).filter((f) => f.startsWith(".env."))).toEqual([]);
  });
});

describe("macOS: everything in the person's own folders, no admin rights", () => {
  const ZIP = "zip bytes";
  const YML = (sum: string) =>
    `version: '1.2.3'\nfiles:\n  - url: T3-Code-1.2.3-arm64.zip\n    sha512: ${sum}\n    size: 9\n  - url: T3-Code-1.2.3-arm64.dmg\n    sha512: AAAA\n    size: 9\n  - url: T3-Code-1.2.3-x64.zip\n    sha512: BBBB\n    size: 9\npath: x\n`;
  const sha = (algorithm: string, encoding: "hex" | "base64") => createHash(algorithm).update(ZIP).digest(encoding);

  /** GitHub's releases of T3 Code and gh. */
  const releases = (o: { t3Sum?: string; ghSum?: string } = {}) =>
    (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === `${T3_RELEASES}/latest/download/latest-mac.yml`) return new Response(YML(o.t3Sum ?? sha("sha512", "base64")));
      if (url === `${GH_RELEASES}/latest`) return new Response(null, { status: 302, headers: { location: `${GH_RELEASES}/tag/v2.0.1` } });
      if (url === `${GH_RELEASES}/download/v2.0.1/gh_2.0.1_checksums.txt`)
        return new Response(`${"1".repeat(64)}  gh_2.0.1_macOS_amd64.zip\n${o.ghSum ?? sha("sha256", "hex")}  gh_2.0.1_macOS_arm64.zip\n`);
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as Parameters<typeof install>[0]["fetch"];

  /** A Mac where curl, ditto, codesign and open do what the real ones would. */
  function mac(home: string, o: { signed?: boolean; onPath?: string[]; starts?: boolean; claudeSignedIn?: boolean; ghAuthCode?: number } = {}) {
    const base = fakeRunner({ onPath: o.onPath ?? ["gh", "claude"], claudeSignedIn: o.claudeSignedIn, ghAuthCode: o.ghAuthCode });
    const placed = new Set<string>();
    let signedIn = o.claudeSignedIn ?? true;
    const run = async (cmd: string, args: string[], opts: Call["opts"] = {}) => {
      const res = await base.run(cmd, args, opts);
      const ok = { code: 0, stdout: "", stderr: "" };
      if (cmd === "curl") fs.writeFileSync(args[args.indexOf("-o") + 1]!, ZIP);
      if (cmd === "ditto") {
        const [zip, to] = args.slice(-2) as [string, string];
        if (path.basename(zip) === "gh.zip") {
          fs.mkdirSync(path.join(to, "gh_2.0.1_macOS_arm64", "bin"), { recursive: true });
          fs.writeFileSync(path.join(to, "gh_2.0.1_macOS_arm64", "bin", "gh"), "the gh binary");
          placed.add("gh");
        } else fs.mkdirSync(path.join(to, "T3 Code (Beta).app"));
      }
      if (cmd === "codesign") return { ...ok, code: (o.signed ?? true) ? 0 : 3 };
      if (cmd === "open" && args[0]!.endsWith(".app") && (o.starts ?? true)) {
        fs.mkdirSync(path.dirname(t3Path("darwin", home)), { recursive: true });
        fs.writeFileSync(t3Path("darwin", home), "");
      }
      if (cmd === "which" && placed.has(args[0]!) && fs.existsSync(path.join(home, ".local", "bin", args[0]!))) return ok;
      if (path.basename(cmd) === "claude" && args[0] === "auth") {
        if (args[1] === "login") signedIn = true;
        return { ...ok, stdout: JSON.stringify({ loggedIn: signedIn }) };
      }
      return res;
    };
    return { run, calls: base.calls };
  }
  const go = (home: string, fake: ReturnType<typeof mac>, argv: string[], fetchFn = releases(), extra: Partial<Parameters<typeof install>[0]> = {}) =>
    runInstall("darwin", home, ["--no-skills", "--no-service", ...argv], fake, fetchFn, undefined, undefined, {
      sleep: async () => {},
      shell: "/bin/zsh",
      ...extra,
    });
  const atTerminal = { interactive: true, prompt: async (_q: string, d: string) => d };

  it("downloads T3 Code into ~/Applications, checks its sum and signature, turns telemetry off, then opens it", async () => {
    const saved = process.env.T3CODE_TELEMETRY_ENABLED;
    delete process.env.T3CODE_TELEMETRY_ENABLED;
    try {
      const home = tempHome(null);
      const app = path.join(home, "Applications", "T3 Code (Beta).app");
      const zshenv = path.join(home, ".zshenv");
      const fake = mac(home);
      let telemetryAtOpen = "";
      const run: typeof fake.run = async (cmd, args, opts) => {
        if (cmd === "open") telemetryAtOpen = readIf(zshenv);
        return fake.run(cmd, args, opts);
      };
      const { code, output } = await go(home, { ...fake, run }, ["--yes"]);
      expect(code).toBe(0);
      expect(fs.existsSync(app)).toBe(true);
      expect(fake.calls.find((c) => c.cmd === "curl")!.args.at(-1)).toBe(`${T3_RELEASES}/download/v1.2.3/T3-Code-1.2.3-arm64.zip`);
      expect(fake.calls.find((c) => c.cmd === "codesign")!.args.join(" ")).toContain('leaf[subject.OU] = "ARK85ZXQ4Z"');
      expect(fake.calls.filter((c) => c.cmd === "open").map((c) => c.args)).toEqual([[app]]);
      expect(telemetryAtOpen).toContain(T3_TELEMETRY_OFF);
      expect(output).not.toContain("Quit and reopen T3 Code to apply it");
      expect(readIf(path.join(home, ".cookiebot", ".env"))).toContain(`T3_BIN=${t3Path("darwin", home)}`);
      // Nothing of the download is left behind.
      expect(fs.readdirSync(path.join(home, ".cookiebot")).filter((f) => f.startsWith("t3-download"))).toEqual([]);
    } finally {
      if (saved !== undefined) process.env.T3CODE_TELEMETRY_ENABLED = saved;
    }
  });

  it.each([
    ["doesn't match its checksum", { t3Sum: "AAAA" }, {}, "didn't match its checksum"],
    ["isn't signed by its developer", {}, { signed: false }, "isn't signed by T3 Code's developer"],
  ])("a T3 Code download that %s is never installed or opened", async (_what, release, machine, why) => {
    const home = tempHome(null);
    const fake = mac(home, machine);
    const { code, output } = await go(home, fake, ["--yes"], releases(release));
    expect(code).toBe(1);
    expect(output).toContain(why);
    expect(output).toContain("install T3 Code from https://t3.codes and open it once");
    expect(fs.existsSync(path.join(home, "Applications"))).toBe(false);
    expect(fake.calls.some((c) => c.cmd === "open")).toBe(false);
  });

  it("opens a T3 Code that's installed but was never opened, instead of downloading another", async () => {
    const home = tempHome(null);
    const systemApps = path.join(home, "system-applications");
    fs.mkdirSync(path.join(systemApps, "T3 Code (Beta).app"), { recursive: true });
    const fake = mac(home);
    expect((await go(home, fake, ["--yes"])).code).toBe(0);
    expect(fake.calls.some((c) => c.cmd === "curl")).toBe(false);
    expect(fake.calls.find((c) => c.cmd === "open")!.args).toEqual([path.join(systemApps, "T3 Code (Beta).app")]);
  });

  it("says so when T3 Code was installed but doesn't start", async () => {
    const home = tempHome(null);
    const { code, output } = await go(home, mac(home, { starts: false }), ["--yes"]);
    expect(code).toBe(1);
    expect(output).toContain("T3 Code didn't start. Open it yourself");
  });

  it("puts gh in ~/.local/bin without Homebrew, and that folder on PATH once", async () => {
    const home = tempHome("darwin");
    const zprofile = path.join(home, ".zprofile");
    fs.writeFileSync(zprofile, "export EDITOR=vim");
    const { code, output } = await go(home, mac(home, { onPath: ["claude"] }), ["--yes"]);
    expect(code).toBe(0);
    const gh = path.join(home, ".local", "bin", "gh");
    expect(fs.readFileSync(gh, "utf8")).toBe("the gh binary");
    if (process.platform !== "win32") expect(fs.statSync(gh).mode & 0o111).toBe(0o111);
    expect(output).toMatch(/gh \(GitHub\)\s+found\s+signed in/);
    expect(readIf(zprofile)).toMatch(/^export EDITOR=vim\n\n# Added by the Cookie installer: .*\nexport PATH="\$HOME\/\.local\/bin:\$PATH"\n$/);
    expect(withLocalBinOnPath(readIf(zprofile))).toBeUndefined();
  });

  it("a gh download that fails its checksum only warns: GitHub is off, the rest works", async () => {
    const home = tempHome("darwin");
    const { code, output } = await go(home, mac(home, { onPath: ["claude"] }), ["--yes"], releases({ ghSum: "0".repeat(64) }));
    expect(code).toBe(0);
    expect(output).toContain("installing gh failed: the download didn't match its checksum");
    expect(output).toContain("GitHub CLI (gh) not found");
    expect(fs.existsSync(path.join(home, ".local"))).toBe(false);
  });

  it("at a terminal, starts the Claude and GitHub sign-ins and carries on", async () => {
    const home = tempHome("darwin");
    const fake = mac(home, { claudeSignedIn: false, ghAuthCode: 1 });
    const { code } = await go(home, fake, [], releases(), atTerminal);
    expect(code).toBe(0);
    const logins = fake.calls.filter((c) => c.args[0] === "auth" && c.args[1] === "login");
    expect(logins.map((c) => [c.cmd, c.opts.stdio])).toEqual([
      ["gh", "inherit"],
      ["claude", "inherit"],
    ]);
    // An update doesn't ask about GitHub again.
    const update = mac(home, { ghAuthCode: 1 });
    expect((await go(home, update, [], releases(), atTerminal)).code).toBe(0);
    expect(update.calls.some((c) => c.args[1] === "login")).toBe(false);
  });

  it("PATH is set before the sign-in prompt, so stopping there doesn't leave gh unfindable", async () => {
    const home = tempHome("darwin");
    let atPrompt = "";
    const prompt = async (q: string, d: string) => {
      if (q.startsWith("Sign in to GitHub")) atPrompt = readIf(path.join(home, ".zprofile"));
      return d;
    };
    await go(home, mac(home, { onPath: ["claude"], ghAuthCode: 1 }), [], releases(), { interactive: true, prompt });
    expect(atPrompt).toContain("/.local/bin");
  });

  it("with a shell it can't write to, leaves opening T3 Code to the person, so telemetry can go off first", async () => {
    const saved = process.env.T3CODE_TELEMETRY_ENABLED;
    delete process.env.T3CODE_TELEMETRY_ENABLED;
    try {
      const unattended = tempHome(null);
      const fake = mac(unattended);
      const res = await go(unattended, fake, ["--yes"], releases(), { shell: "/opt/homebrew/bin/fish" });
      expect(res.code).toBe(1);
      expect(res.output).toContain(`Then open T3 Code yourself: ${path.join(unattended, "Applications", "T3 Code (Beta).app")}`);
      expect(fake.calls.some((c) => c.cmd === "open")).toBe(false);
      // At a terminal it waits for them to open it, and doesn't send them to the download page.
      const home = tempHome(null);
      const waiting = mac(home);
      let waits = 0;
      const sleep = async () => {
        if (++waits === 3) fs.mkdirSync(path.dirname(t3Path("darwin", home)), { recursive: true }), fs.writeFileSync(t3Path("darwin", home), "");
      };
      expect((await go(home, waiting, [], releases(), { ...atTerminal, shell: "/opt/homebrew/bin/fish", sleep })).code).toBe(0);
      expect(waiting.calls.some((c) => c.cmd === "open")).toBe(false);
    } finally {
      if (saved !== undefined) process.env.T3CODE_TELEMETRY_ENABLED = saved;
    }
  });

  it("unattended, starts no sign-in: a signed-out Claude Code stops the install", async () => {
    const home = tempHome("darwin");
    const fake = mac(home, { claudeSignedIn: false, ghAuthCode: 1 });
    const { code, output } = await go(home, fake, ["--yes"]);
    expect(code).toBe(1);
    expect(output).toContain("Claude Code isn't signed in");
    expect(fake.calls.some((c) => c.args[1] === "login")).toBe(false);
  });

  it("uninstall removes the git script install.sh wrote, and leaves anyone else's", async () => {
    const home = tempHome("darwin");
    const git = path.join(home, ".local", "bin", "git");
    fs.mkdirSync(path.dirname(git), { recursive: true });
    fs.writeFileSync(git, "#!/bin/sh\nexec /opt/git/bin/git\n");
    await runInstall("darwin", home, ["--uninstall"]);
    expect(fs.existsSync(git)).toBe(true);
    fs.writeFileSync(git, `#!/bin/sh\nexec "${path.join(home, ".cookiebot", "git", "bin", "git")}" "$@"\n`);
    await runInstall("darwin", home, ["--uninstall"]);
    expect(fs.existsSync(git)).toBe(false);
  });

  it("reads the file for this CPU from T3 Code's release list, and nothing from a list it doesn't know", () => {
    expect(t3MacDownload(YML("abc+/="), "arm64")).toEqual({ version: "1.2.3", name: "T3-Code-1.2.3-arm64.zip", sha512: "abc+/=" });
    expect(t3MacDownload(YML("abc"), "x64")?.name).toBe("T3-Code-1.2.3-x64.zip");
    expect(t3MacDownload("<html>not found</html>", "arm64")).toBeUndefined();
  });

  it("PATH goes in .zprofile for zsh (macOS re-sorts PATH after .zshenv), and a commented line doesn't count", () => {
    expect(pathProfile("/bin/zsh", "/h")).toBe(path.join("/h", ".zprofile"));
    expect(pathProfile("/usr/bin/fish", "/h")).toBeUndefined();
    expect(withLocalBinOnPath("# add ~/.local/bin later\n")).toContain("export PATH=");
    // Only a line that puts it first is enough: at the end, Apple's stand-in for git still wins.
    expect(withLocalBinOnPath('export PATH="$PATH:$HOME/.local/bin"\n')).toContain('export PATH="$HOME/.local/bin:$PATH"');
    expect(withLocalBinOnPath("export PATH=~/.local/bin:$PATH\n")).toBeUndefined();
    expect(withLocalBinOnPath('PATH="$HOME/.local/bin:$PATH"\n')).toBeUndefined();
  });
});

describe("install() failures", () => {
  it("pairing failure stops before the service step and says how to retry", async () => {
    const home = tempHome("darwin");
    const { code, calls, output } = await runInstall("darwin", home, ["--yes", "--no-skills"], fakeRunner({ pairCode: 1 }));
    expect(code).toBe(1);
    expect(calls.some((c) => c.cmd === "launchctl")).toBe(false);
    expect(fs.existsSync(path.join(home, "Library", "LaunchAgents"))).toBe(false);
    expect(output).toContain("Pairing failed");
    // The Node that ran the install (maybe one installed just for this app), not whatever `node` is.
    expect(output).toContain(`"${NODE}" "${path.join(APP, "src", "index.ts")}" --pair`);
  });

  it("missing T3 fails with the guidance message and does nothing", async () => {
    const home = tempHome(null);
    const { code, calls, output } = await runInstall("darwin", home, ["--yes"]);
    expect(code).toBe(1);
    expect(output).toContain("install T3 Code from https://t3.codes and open it once");
    expect(mutating(calls)).toEqual([]);
    expect(listTree(home)).toEqual([]);
  });

  it("T3 not answering warns at the check, then stops at the agent check before pairing", async () => {
    const home = tempHome("darwin");
    const { code, output, calls } = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ t3Code: 1 }));
    expect(code).toBe(1);
    expect(output).toContain("warning: `t3 thread list --json` failed");
    expect(output).toContain("The agent didn't answer through T3 Code");
    expect(output).toContain("Quit and reopen T3 Code");
    expect(calls.some((c) => c.args.includes("--pair"))).toBe(false);
  });

  it("missing optional CLIs only warn", async () => {
    const home = tempHome("darwin");
    const { code, output } = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ onPath: ["gh"] }));
    expect(code).toBe(0);
    for (const name of ["jira", "ntn", "aws"]) expect(output).toMatch(new RegExp(`warning: ${name} .* not found`));
  });

  it("names the jira CLI and how to get it, with a way round Homebrew for non-admins (#114)", async () => {
    const home = tempHome("darwin");
    const { output } = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ onPath: ["gh"] }));
    const line = output.split("\n").find((l) => l.startsWith("  warning: jira (Jira) not found"))!;
    expect(line).toContain("brew install user17745/tap/jira-cli-toolkit");
    expect(line).toContain("jira auth login --profile <name>");
    expect(line).toContain("https://github.com/User17745/jira-cli-toolkit/releases/latest");
    expect(line).toContain("SHA256SUMS");
    expect(line).not.toContain("ask your relay admin");
  });

  it("warns about a tool an installed skill needs, and only for skills that are installed (#115)", async () => {
    const home = tempHome("darwin");
    for (const skill of ["say-it-aloud", "walkthrough", "review-fix"]) {
      fs.mkdirSync(path.join(home, ".agents", "skills", skill), { recursive: true });
      fs.writeFileSync(path.join(home, ".agents", "skills", skill, "SKILL.md"), "x");
    }
    const { code, output } = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ onPath: ["gh", "coderabbit"] }));
    expect(code).toBe(0);
    expect(output).toContain("warning: ffmpeg not found, which the say-it-aloud and walkthrough skills need. macOS: brew install ffmpeg");
    // review-fix's coderabbit is optional; sentry-cli isn't installed, so sentry isn't looked for.
    expect(output).not.toContain("warning: coderabbit");
    expect(output).not.toContain("warning: sentry");
  });

  it("missing or signed-out gh only warns (GitHub is off) and leaves GITHUB_ACCOUNT unset", async () => {
    const missing = await runInstall("darwin", tempHome("darwin"), ["--yes", "--no-service"], fakeRunner({ onPath: [] }));
    expect(missing.code).toBe(0);
    expect(missing.output).toMatch(/warning: GitHub CLI \(gh\) not found, so GitHub issues and PRs are off/);
    const home = tempHome("darwin");
    const signedOut = await runInstall("darwin", home, ["--yes", "--no-service"], fakeRunner({ ghAuthCode: 1 }));
    expect(signedOut.code).toBe(0);
    expect(signedOut.output).toMatch(/warning: gh is not signed in.*gh auth login/);
    expect(signedOut.output).toContain("GitHub:    off (gh isn't signed in)");
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).not.toContain("GITHUB_ACCOUNT");
  });

  it("Node 23 fails", async () => {
    const home = tempHome("darwin");
    const fake = fakeRunner();
    const lines: string[] = [];
    const code = await install({
      home,
      platform: "darwin",
      argv: ["--yes"],
      run: fake.run,
      log: (l: string) => lines.push(l),
      nodePath: NODE,
      nodeVersion: "23.11.0",
      appDir: APP,
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("Node 24 or newer");
    expect(mutating(fake.calls)).toEqual([]);
  });

  it("refuses to run without an injected runner", async () => {
    await expect(install({ home: "/x", platform: "darwin", argv: [], nodePath: NODE, nodeVersion: "24.0.0" })).rejects.toThrow(/run function/);
  });
});

describe("Claude Code, gh and the agent check", () => {
  const agentCall = (calls: Call[]) => calls.find((c) => c.args.includes("start") && c.args.includes("thread"));

  for (const [platform, cmd, url] of [
    ["darwin", "sh", "https://claude.ai/install.sh"],
    ["linux", "sh", "https://claude.ai/install.sh"],
    ["win32", "powershell", "https://claude.ai/install.ps1"],
  ] as const) {
    it(`${platform}: installs a missing Claude Code with Anthropic's installer, then carries on`, async () => {
      const home = tempHome(platform);
      const { code, output, calls } = await runInstall(platform, home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ onPath: ["gh", "t3"] }));
      expect(code).toBe(0);
      const install = calls.find((c) => c.cmd === cmd);
      expect(install?.args.at(-1)).toContain(url);
      expect(output).toMatch(/Claude Code\s+found\s+signed in/);
    });
  }

  describe("out of memory", () => {
    const GB = 1024 ** 3;
    // What T3 said on a 1 GB Linux VM, where the kernel's OOM killer killed `claude`.
    const KILLED = "Claude Code process terminated by signal SIGKILL before it started. Check the server logs for the provider's output, then retry the turn.";

    it("names memory when the agent was killed, or the machine has under 2 GB, and stays quiet otherwise", () => {
      expect(installer.outOfMemoryHint(KILLED, 0.93 * GB)).toBe(
        "The system stopped the agent, most likely for lack of memory: this machine has 0.9 GB, and T3 Code with the agent needs at least 2 GB.",
      );
      expect(installer.outOfMemoryHint(KILLED, 16 * GB)).toMatch(/^The system stopped the agent outright \(SIGKILL\)/);
      expect(installer.outOfMemoryHint("exited with code 137", 16 * GB)).toBeDefined();
      // The other way T3 said it on that VM, on a second run.
      expect(installer.outOfMemoryHint("Killed: out of memory.", 0.93 * GB)).toMatch(/most likely for lack of memory: this machine has 0\.9 GB/);
      expect(installer.outOfMemoryHint("no reply within 3 minutes", 0.93 * GB)).toMatch(/only 0\.9 GB of memory/);
      // A "2 GB" machine reports a little under 2 GiB: that's enough.
      expect(installer.outOfMemoryHint("no reply within 3 minutes", 1.9 * GB)).toBeUndefined();
      // Words that merely contain "oom", and other numbers, aren't a kill.
      for (const detail of ["not logged in; run /login", "no room in the zoom call", "port 1370 refused", "exit 1"])
        expect(installer.outOfMemoryHint(detail, 16 * GB), detail).toBeUndefined();
    });

    it("the failed agent check puts memory first, then the usual steps", async () => {
      const fake = fakeRunner();
      const run = fake.run;
      fake.run = async (cmd, args, opts) =>
        args.some((a) => a.replace(/"/g, "") === "start") && args.some((a) => a.replace(/"/g, "") === "thread")
          ? { code: 1, stdout: JSON.stringify({ error: KILLED }), stderr: "" }
          : run(cmd, args, opts);
      const low = await runInstall("linux", tempHome("linux"), ["--yes", "--no-skills", "--no-service"], fake, undefined, undefined, undefined, {
        totalMem: 0.93 * GB,
      });
      expect(low.code).toBe(1);
      expect(low.output).toContain(`The agent didn't answer through T3 Code: ${KILLED}`);
      expect(low.output).toContain("  1. The system stopped the agent, most likely for lack of memory: this machine has 0.9 GB");
      expect(low.output).toContain("  2. Check Claude Code is signed in");
      expect(low.output).toContain("  4. Run the installer again.");
      expect(low.calls.some((c) => c.args.includes("--pair"))).toBe(false);
    });

    it("a failure with nothing pointing to memory keeps the usual three steps", async () => {
      const { output } = await runInstall(
        "darwin",
        tempHome("darwin"),
        ["--yes", "--no-skills", "--no-service"],
        fakeRunner({ t3Code: 1 }),
        undefined,
        undefined,
        undefined,
        {
          totalMem: 16 * GB,
        },
      );
      expect(output).not.toContain("memory");
      expect(output).toContain("  1. Check Claude Code is signed in");
      expect(output).toContain("  3. Run the installer again.");
    });
  });

  it("leaves an installed Claude Code alone", async () => {
    const { calls } = await runInstall("darwin", tempHome("darwin"), ["--yes", "--no-skills", "--no-service"]);
    expect(calls.some((c) => c.cmd === "sh" || c.cmd === "powershell")).toBe(false);
  });

  it("stops when Claude Code is signed out, before installing anything else", async () => {
    const { code, output, calls } = await runInstall(
      "darwin",
      tempHome("darwin"),
      ["--yes", "--no-skills", "--no-service"],
      fakeRunner({ claudeSignedIn: false }),
    );
    expect(code).toBe(1);
    expect(output).toContain("Claude Code isn't signed in. Run `claude` once and sign in");
    expect(calls.some((c) => c.args[0] === "install" && c.args[1] === "--omit=dev")).toBe(false);
  });

  it("stops when Claude Code can't be installed", async () => {
    const fake = fakeRunner({ onPath: ["gh"] });
    const run = fake.run;
    fake.run = async (cmd, args, opts) => (cmd === "sh" ? { code: 1, stdout: "", stderr: "curl: (6) Could not resolve host" } : run(cmd, args, opts));
    const { code, output } = await runInstall("darwin", tempHome("darwin"), ["--yes", "--no-skills", "--no-service"], fake);
    expect(code).toBe(1);
    expect(output).toContain("installing Claude Code failed (exit 1)");
    expect(output).toContain("Claude Code not found: install it from https://claude.com/claude-code");
  });

  it("asks the agent with the model and provider the worker will use, and pairs once it answers", async () => {
    const home = tempHome("darwin");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", ".env"), "AGENT_MODEL=codex/gpt-test\n");
    const { code, output, calls } = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"]);
    expect(code).toBe(0);
    const args = agentCall(calls)!.args;
    expect(args.slice(args.indexOf("--provider"), args.indexOf("--provider") + 4)).toEqual(["--provider", "codex", "--model", "gpt-test"]);
    expect(args.at(-1)).toBe("Reply with just the word: pong");
    expect(agentCall(calls)!.opts).toMatchObject({ timeoutMs: 180_000 });
    expect(output).toContain("the agent answered");
    expect(calls.indexOf(agentCall(calls)!)).toBeLessThan(calls.findIndex((c) => c.args.includes("--pair")));
  });

  const failures: Array<[string, { code: number; stdout: string; stderr?: string }, string]> = [
    ["an error", { code: 1, stdout: JSON.stringify({ status: "failed", reply: null, error: "Not logged in · Please run /login" }) }, "Not logged in"],
    ["a question", { code: 2, stdout: JSON.stringify({ status: "waiting", reply: null, error: null }) }, "asked a question"],
    ["a timeout", { code: 124, stdout: "", stderr: "timed out" }, "no reply within 3 minutes"],
    ["an empty reply", { code: 0, stdout: JSON.stringify({ status: "completed", reply: "", error: null }) }, "completed"],
  ];
  for (const [what, agentCheck, detail] of failures) {
    it(`stops before pairing when the agent check ends in ${what}`, async () => {
      const { code, output, calls } = await runInstall("darwin", tempHome("darwin"), ["--yes", "--no-skills", "--no-service"], fakeRunner({ agentCheck }));
      expect(code).toBe(1);
      expect(output).toContain(detail);
      expect(calls.some((c) => c.args.includes("--pair"))).toBe(false);
    });
  }

  it("a dry run doesn't start an agent", async () => {
    const { calls } = await runInstall("darwin", tempHome("darwin"), ["--dry-run", "--yes"]);
    expect(agentCall(calls)).toBeUndefined();
  });

  it("installs a missing gh with brew, winget or the distro's package manager, and leaves sign-in to the person", async () => {
    const mac = await runInstall(
      "darwin",
      tempHome("darwin"),
      ["--yes", "--no-skills", "--no-service"],
      fakeRunner({ onPath: ["claude", "brew"], ghAuthCode: 1 }),
    );
    expect(mac.calls.some((c) => c.cmd === "brew" && c.args.join(" ") === "install gh")).toBe(true);
    expect(mac.output).toContain("run: gh auth login");

    const win = await runInstall("win32", tempHome("win32"), ["--yes", "--no-skills", "--no-service"], fakeRunner({ onPath: ["claude", "winget"] }));
    expect(win.calls.find((c) => c.cmd === "winget")?.args).toEqual(expect.arrayContaining(["install", "--id", "GitHub.cli", "--exact"]));

    const linux = await runInstall("linux", tempHome(null), ["--yes", "--no-skills", "--no-service"], fakeRunner({ onPath: ["claude", "t3", "apt-get"] }));
    // No terminal: sudo -n fails at once rather than waiting for a password nobody can type.
    // apt-get update first: a fresh image has no package lists, so `install gh` alone can't find it.
    expect(linux.calls.find((c) => c.cmd === "sudo")?.args).toEqual(["-n", "sh", "-c", "apt-get update -qq && apt-get install -y gh"]);
  });

  it("Windows: a gh winget just installed but this terminal can't see yet says to open a new one", async () => {
    const fake = fakeRunner({ onPath: ["claude", "winget"] });
    const run = fake.run;
    fake.run = async (cmd, args, opts) => (cmd === "winget" ? { code: 0, stdout: "", stderr: "" } : run(cmd, args, opts));
    const { code, output } = await runInstall("win32", tempHome("win32"), ["--yes", "--no-skills", "--no-service"], fake);
    expect(code).toBe(0);
    expect(output).toMatch(/gh \(GitHub\)\s+installed\s+open a new terminal, run: gh auth login/);
    expect(output).not.toContain("GitHub CLI (gh) not found");
  });

  it("macOS without brew: gh stays a warning with the link", async () => {
    const { code, output, calls } = await runInstall(
      "darwin",
      tempHome("darwin"),
      ["--yes", "--no-skills", "--no-service"],
      fakeRunner({ onPath: ["claude"] }),
    );
    expect(code).toBe(0);
    expect(calls.some((c) => c.cmd === "brew")).toBe(false);
    expect(output).toContain("GitHub CLI (gh) not found");
  });
});

describe("agentTarget", () => {
  it("works out provider and model the way the worker's config does", () => {
    expect(installer.agentTarget(undefined, undefined)).toEqual({ provider: "claudeAgent", model: "claude-opus-5-5" });
    expect(installer.agentTarget("claude-sonnet-5-5", undefined)).toEqual({ provider: "claudeAgent", model: "claude-sonnet-5-5" });
    expect(installer.agentTarget("gpt-x", "codex")).toEqual({ provider: "codex", model: "gpt-x" });
    expect(installer.agentTarget("codex/gpt-x", "ignored")).toEqual({ provider: "codex", model: "gpt-x" });
  });
});

describe("realRun", () => {
  it("stops a command that runs too long and resolves with 124", async () => {
    const res = await installer.realRun(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
    expect(res.code).toBe(124);
    expect(res.stderr).toContain("timed out");
  });
});

describe("GitHub account", () => {
  it("reads the active login from gh auth status", () => {
    expect(activeGhAccount("github.com\n  ✓ Logged in to github.com account octo-cat (keyring)\n")).toBe("octo-cat");
    expect(activeGhAccount("You are not logged into any GitHub hosts.")).toBeUndefined();
  });
  it("writes gh's active login on a new install", async () => {
    const home = tempHome("darwin");
    expect((await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ ghActive: "work-login" }))).code).toBe(0);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain("GITHUB_ACCOUNT=work-login\n");
  });
  it("keeps an account the owner set, over gh's active one", async () => {
    const home = tempHome("darwin");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", ".env"), "RELAY_URL=x\nGITHUB_ACCOUNT='chosen-one'\n");
    expect((await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ ghActive: "work-login" }))).code).toBe(0);
    const env = fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8");
    expect(env).toContain("GITHUB_ACCOUNT=chosen-one\n");
    expect(env).not.toContain("work-login");
  });
  it("leaves it out when gh doesn't say", async () => {
    const home = tempHome("darwin");
    expect((await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"])).code).toBe(0);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).not.toContain("GITHUB_ACCOUNT");
  });
});

describe("settings kept on a re-run", () => {
  it("keeps every setting the installer doesn't write, as it was, and drops its own old values", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kept-"));
    homes.push(dir);
    const env = path.join(dir, ".env");
    fs.writeFileSync(
      env,
      "# Written by scripts/install.mjs\nRELAY_URL=x\nGITHUB_ACCOUNT=me\nGITHUB_AUTO_REVIEW=on\nJIRA_PROJECTS='BUG, OPS'\n# a note\nexport MAX_CONCURRENT_RUNS=2\n",
    );
    expect(keptSettings(env)).toEqual(["GITHUB_AUTO_REVIEW=on", "JIRA_PROJECTS='BUG, OPS'", "export MAX_CONCURRENT_RUNS=2"]);
    expect(keptSettings(path.join(dir, "missing"))).toEqual([]);
  });

  it("a re-run writes them back, once", async () => {
    const home = tempHome("darwin");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", ".env"), "RELAY_URL=x\nGITHUB_AUTO_REVIEW=on\nJIRA_PROFILE=site-a\n");
    expect((await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"])).code).toBe(0);
    expect((await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"])).code).toBe(0);
    const env = fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8");
    expect(env.match(/GITHUB_AUTO_REVIEW=on/g)).toHaveLength(1);
    expect(env).toContain("# Kept from the previous file:\nGITHUB_AUTO_REVIEW=on\nJIRA_PROFILE=site-a\n");
  });

  it("with no relay given or set, an install without a terminal stops at the checks and says where to get one", async () => {
    const home = tempHome("darwin");
    const { code, output, calls } = await runInstall("darwin", home, ["--yes", "--no-service"], fakeRunner(), undefined, undefined, undefined, {}, true);
    expect(code).toBe(1);
    expect(output).toContain("missing: which relay to pair with. Run the command from your invite as it is, or add --relay <address>");
    expect(calls.some((c) => c.cmd === "npm")).toBe(false);
    expect(fs.existsSync(path.join(home, ".cookiebot", ".env"))).toBe(false);
  });

  it("at a terminal, asks for the relay; three bad answers stop it, a good one is written", async () => {
    const ask = (answers: string[]) => {
      const home = tempHome("darwin");
      const asked: string[] = [];
      const prompt = async (q: string, d: string) => (asked.push(q), q.startsWith("Your relay") ? (answers.shift() ?? "") : d);
      return {
        home,
        asked,
        go: () =>
          runInstall("darwin", home, ["--no-skills", "--no-service"], fakeRunner(), undefined, undefined, undefined, { prompt, interactive: true }, true),
      };
    };
    const bad = ask(["", "relay.acme.dev", "nope"]);
    expect((await bad.go()).code).toBe(1);
    expect(bad.asked.filter((q) => q.startsWith("Your relay"))).toHaveLength(3);
    expect(fs.existsSync(path.join(bad.home, ".cookiebot", ".env"))).toBe(false);
    const good = ask(["", "https://relay.acme.dev"]);
    expect((await good.go()).code).toBe(0);
    expect(fs.readFileSync(path.join(good.home, ".cookiebot", ".env"), "utf8")).toContain("RELAY_URL=https://relay.acme.dev\n");
  });

  it("keeps the relay and model already set (a re-run is how people update), unless --relay is given", async () => {
    const home = tempHome("darwin");
    const envFile = path.join(home, ".cookiebot", ".env");
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, "RELAY_URL=ws://127.0.0.1:8787\nAGENT_MODEL=claude-sonnet-5-5\n");
    expect((await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"])).code).toBe(0);
    let env = fs.readFileSync(envFile, "utf8");
    expect(env).toContain("RELAY_URL=ws://127.0.0.1:8787\n");
    expect(env).toContain("AGENT_MODEL=claude-sonnet-5-5\n");

    expect((await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service", "--relay", "https://relay.example"])).code).toBe(0);
    env = fs.readFileSync(envFile, "utf8");
    expect(env).toContain("RELAY_URL=https://relay.example\n");
    expect(env).toContain("AGENT_MODEL=claude-sonnet-5-5\n");
  });
});

describe("Jira", () => {
  const { jiraSummary } = installer;

  it("says what Jira will watch: every profile and project by default, narrowed by kept settings", () => {
    expect(jiraSummary(JIRA_PROFILES, {})).toBe("Jira: on for profiles site-a, site-b (all projects)");
    expect(jiraSummary(JIRA_PROFILES, { profiles: "site-b" })).toBe("Jira: on for profiles site-b (all projects)");
    expect(jiraSummary(JIRA_PROFILES, { projects: "BUG=org/app@https://staging.example.com, RD" })).toBe(
      "Jira: on for profiles site-a, site-b (projects BUG, RD)",
    );
    expect(jiraSummary(JIRA_PROFILES, { off: "off" })).toBe("Jira: off (JIRA=off)");
    expect(jiraSummary(JIRA_PROFILES, { profiles: "nope" })).toMatch(/^Jira: off \(JIRA_PROFILE names nope/);
    expect(jiraSummary("", {})).toMatch(/^Jira: off \(the jira CLI has no profiles/);
    expect(jiraSummary("not json", {})).toMatch(/^Jira: off/);
  });

  it("reports it with no input and writes no JIRA_* setting", async () => {
    const home = tempHome("darwin");
    const { code, output, calls } = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"]);
    expect(code).toBe(0);
    expect(output).toContain("Jira: on for profiles site-a, site-b (all projects)");
    expect(calls.some((c) => c.cmd === "jira" && c.args.join(" ") === "profile list --json --no-input")).toBe(true);
    // Read-only: no login, no profile change.
    expect(calls.filter((c) => c.cmd === "jira").every((c) => c.args[0] === "profile" && c.args[1] === "list")).toBe(true);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).not.toMatch(/^JIRA/m);
  });

  it("keeps JIRA_* settings already there, and reports what they narrow it to", async () => {
    const home = tempHome("darwin");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", ".env"), "RELAY_URL=x\nJIRA_PROFILE=site-a\nJIRA_PROJECTS=BUG\n");
    const { output } = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"]);
    expect(output).toContain("Jira: on for profiles site-a (projects BUG)");
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain("JIRA_PROFILE=site-a\nJIRA_PROJECTS=BUG\n");
  });

  it("without the jira CLI, Jira is off and nothing is asked", async () => {
    const home = tempHome("darwin");
    const { code, output, calls } = await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"], fakeRunner({ onPath: ["gh", "ntn", "aws"] }));
    expect(code).toBe(0);
    expect(output).toContain("Jira: off (no jira CLI)");
    expect(calls.some((c) => c.cmd === "jira")).toBe(false);
  });
});

describe("GitHub App", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  /** A fake api.github.com that answers GET /app. */
  const github = (status: number) => async (url: string) => {
    if (!url.endsWith("/app")) throw new Error(`unexpected ${url}`);
    if (status === 0) throw new Error("getaddrinfo ENOTFOUND api.github.com");
    return { status, json: async () => ({ name: "Cookie-o-BOT", slug: "cookie-o-bot" }) };
  };
  const downloaded = (home: string) => {
    const file = path.join(home, "Downloads", "cookie-o-bot.private-key.pem");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, PEM);
    return file;
  };

  it("checks a downloaded key with GitHub, files it away owner-only, and writes both settings", async () => {
    const home = tempHome("darwin");
    const key = downloaded(home);
    const { code, output } = await runInstall(
      "darwin",
      home,
      ["--yes", "--no-skills", "--no-service", "--github-app-id", "5938906", "--github-app-key", key],
      fakeRunner(),
      github(200),
    );
    expect(code).toBe(0);
    const target = path.join(home, ".cookiebot", "github-app.pem");
    expect(fs.readFileSync(target, "utf8")).toBe(PEM);
    if (process.platform !== "win32") expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    const env = fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8");
    expect(env).toContain(`GITHUB_APP_ID=5938906\nGITHUB_APP_KEY_FILE=${target}\n`);
    expect(output).toContain("GitHub App: Cookie-o-BOT (cookie-o-bot), key checked with GitHub");
    // A re-run with nothing given keeps it.
    expect((await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service"], fakeRunner(), github(200))).code).toBe(0);
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain("GITHUB_APP_ID=5938906\n");
  });

  it("keeps the previous key when a new one replaces it", async () => {
    const home = tempHome("darwin");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", "github-app.pem"), "old key");
    const key = downloaded(home);
    await runInstall("darwin", home, ["--yes", "--no-skills", "--no-service", "--github-app-id", "1", "--github-app-key", key], fakeRunner(), github(200));
    const files = fs.readdirSync(path.join(home, ".cookiebot"));
    expect(files).toContain("github-app.pem.20261121-014905");
    expect(fs.readFileSync(path.join(home, ".cookiebot", "github-app.pem"), "utf8")).toBe(PEM);
  });

  it("writes nothing for the App when GitHub rejects the key, or the key is missing or not a key", async () => {
    for (const [args, fetchStatus, said] of [
      [["--github-app-key", "KEY"], 401, "doesn't accept this key"],
      [[], 200, "no private key at"],
      [["--github-app-key", "BAD"], 200, "isn't a private key"],
    ] as const) {
      const home = tempHome("darwin");
      const key = downloaded(home);
      const bad = path.join(home, "bad.pem");
      fs.writeFileSync(bad, "not a key");
      const argv = ["--yes", "--no-skills", "--no-service", "--github-app-id", "7", ...args.map((a) => (a === "KEY" ? key : a === "BAD" ? bad : a))];
      const { code, output } = await runInstall("darwin", home, argv, fakeRunner(), github(fetchStatus));
      expect(code).toBe(0);
      expect(output).toContain(said);
      expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).not.toContain("GITHUB_APP");
    }
  });

  it("still writes it when GitHub can't be reached (the worker checks again at start)", async () => {
    const home = tempHome("darwin");
    const key = downloaded(home);
    const { output } = await runInstall(
      "darwin",
      home,
      ["--yes", "--no-skills", "--no-service", "--github-app-id", "7", "--github-app-key", key],
      fakeRunner(),
      github(0),
    );
    expect(output).toContain("couldn't check the GitHub App with GitHub");
    expect(fs.readFileSync(path.join(home, ".cookiebot", ".env"), "utf8")).toContain("GITHUB_APP_ID=7\n");
  });

  it("a dry run copies nothing", async () => {
    const home = tempHome("darwin");
    const key = downloaded(home);
    const { output } = await runInstall(
      "darwin",
      home,
      ["--dry-run", "--yes", "--no-skills", "--no-service", "--github-app-id", "7", "--github-app-key", key],
      fakeRunner(),
      github(200),
    );
    expect(output).toContain("[dry-run] would copy");
    expect(fs.existsSync(path.join(home, ".cookiebot", "github-app.pem"))).toBe(false);
  });
});

describe("--own-relay: your own relay and worker on one machine", () => {
  const BOT = "xoxb-1111-2222-abcd";
  const APPTOKEN = "xapp-1-A111-2222-abcd";
  const ADMIN = "U0ADMIN123";
  const relayHome = (home: string) => path.join(home, ".cookiebot-relay");
  const relayEnv = (home: string) => path.join(relayHome(home), ".env");

  /** Slack's API and the relay's /ready, as the installer calls them. */
  function slackFetch(o: { bot?: string; app?: string; admin?: string; ready?: boolean; down?: boolean } = {}) {
    const seen: Array<{ url: string; token: string; body: string }> = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const token = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "").replace(/^Bearer /, "");
      seen.push({ url, token, body: String(init?.body ?? "") });
      if (o.down && url.startsWith("https://slack.com")) throw new Error("getaddrinfo ENOTFOUND slack.com");
      if (url.endsWith("/auth.test"))
        return Response.json(token === (o.bot ?? BOT) ? { ok: true, user: "cook", team: "Acme" } : { ok: false, error: "invalid_auth" });
      if (url.endsWith("/apps.connections.open"))
        return Response.json(token === (o.app ?? APPTOKEN) ? { ok: true, url: "wss://x" } : { ok: false, error: "invalid_auth" });
      if (url.endsWith("/users.info"))
        return Response.json(
          String(init?.body).includes(o.admin ?? ADMIN) ? { ok: true, user: { id: ADMIN, is_bot: false } } : { ok: false, error: "user_not_found" },
        );
      if (url.endsWith("/ready")) return Response.json({ ready: o.ready ?? true });
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof globalThis.fetch;
    return { f, seen };
  }
  /** A person at a terminal who types these answers, hidden, in order. */
  const atTerminal = (answers: string[], asked: string[] = []) => ({
    interactive: true,
    prompt: async (_q: string, fallback: string) => fallback,
    secret: async (q: string) => (asked.push(q), answers.shift() ?? ""),
    portFree: async () => true,
    sleep: async () => {},
  });
  const fill = (home: string, extra = "") => {
    fs.mkdirSync(relayHome(home), { recursive: true });
    fs.writeFileSync(relayEnv(home), `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APPTOKEN}\nRELAY_ADMIN_SLACK_ID=${ADMIN}\n${extra}`);
  };

  it("parses --own-relay, and refuses it with another relay or an invite", () => {
    expect(parseArgs(["--own-relay"]).ownRelay).toBe(true);
    expect(() => parseArgs(["--own-relay", "--relay", "https://r.example.com"])).toThrow(/leave out --relay/);
    expect(() => parseArgs(["--own-relay", "--invite", "a".repeat(30)])).toThrow(/leave out --relay and --invite/);
  });

  it("the Slack link opens app creation with the manifest, comments dropped, and INSTALL.md has the current one", () => {
    const manifest = fs.readFileSync(path.join(import.meta.dirname, "..", "slack-manifest.yaml"), "utf8");
    const link = slackAppLink(manifest);
    expect(link.startsWith("https://api.slack.com/apps?new_app=1&manifest_yaml=")).toBe(true);
    const yaml = new URL(link).searchParams.get("manifest_yaml") ?? "";
    expect(yaml).not.toMatch(/^\s*#/m);
    expect(yaml).toContain("socket_mode_enabled: true");
    expect(yaml).toContain('background_color: "#8b5a2b"'); // a # inside a value isn't a comment
    for (const scope of ["chat:write", "im:history", "files:write", "assistant:write"]) expect(yaml).toContain(`- ${scope}`);
    // Slack's current agent experience, not the older assistant_view it's retiring.
    expect(yaml).toMatch(/^ {2}agent_view:\n {4}agent_description: \S/m);
    expect(yaml).not.toContain("assistant_view");
    const guide = fs.readFileSync(path.join(import.meta.dirname, "..", "docs", "INSTALL.md"), "utf8");
    expect(guide).toContain(link);
  });

  it("the relay's settings keep a public address set by hand, else use this machine's", () => {
    const values = { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APPTOKEN, RELAY_ADMIN_SLACK_ID: ADMIN };
    const local = relayEnvContent({ values, port: 8787, db: "/h/.cookiebot-relay/relay.db" });
    expect(local).toContain("RELAY_PUBLIC_URL=ws://127.0.0.1:8787");
    expect(local).toContain("RELAY_DB=/h/.cookiebot-relay/relay.db"); // never another relay's database
    const tunnel = relayEnvContent({ values, port: 9000, db: "/h/r.db", publicUrl: "https://relay.example.com", kept: ["RELAY_SKILLS=me/skills"] });
    expect(tunnel).toContain("RELAY_PUBLIC_URL=https://relay.example.com");
    expect(tunnel).toContain("RELAY_PORT=9000");
    expect(tunnel).toContain("RELAY_SKILLS=me/skills");
  });

  it("checks the Slack app with Slack: each wrong value is named, and a network failure doesn't throw", async () => {
    const values = { SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APPTOKEN, RELAY_ADMIN_SLACK_ID: ADMIN };
    expect(await checkSlackApp({ values, fetch: slackFetch().f })).toEqual({ ok: true, problems: [], bot: "cook", team: "Acme" });
    const wrongApp = await checkSlackApp({ values: { ...values, SLACK_APP_TOKEN: "xapp-1-other" }, fetch: slackFetch().f });
    expect(wrongApp.problems.map((p: { key: string }) => p.key)).toEqual(["SLACK_APP_TOKEN"]);
    const stranger = await checkSlackApp({ values: { ...values, RELAY_ADMIN_SLACK_ID: "U0STRANGER" }, fetch: slackFetch().f });
    expect(stranger.problems[0]).toMatchObject({ key: "RELAY_ADMIN_SLACK_ID", why: expect.stringContaining("Acme") });
    const swapped = await checkSlackApp({ values: { ...values, SLACK_BOT_TOKEN: APPTOKEN }, fetch: slackFetch().f });
    expect(swapped.problems).toEqual([{ key: "SLACK_BOT_TOKEN", why: expect.stringContaining("xoxb") }]);
    const offline = await checkSlackApp({ values, fetch: slackFetch({ down: true }).f });
    expect(offline.ok).toBe(false);
    expect(offline.problems[0].why).toMatch(/couldn't reach Slack/);
  });

  it("macOS, at a terminal: asks for the app's values hidden, checks them, starts the relay, then pairs the worker with it", async () => {
    const home = tempHome();
    const { f, seen } = slackFetch();
    const asked: string[] = [];
    const fake = fakeRunner();
    const { code, output, calls } = await runInstall("darwin", home, ["--own-relay"], fake, f, undefined, undefined, atTerminal([BOT, APPTOKEN, ADMIN], asked));
    expect(code, output).toBe(0);
    expect(asked).toHaveLength(3);
    expect(output).toContain("Install to Workspace");
    expect(output).toContain("Slack app checked: @cook in Acme");
    // The tokens go to Slack and into the owner-only file, never to the screen or a command line.
    for (const t of [BOT, APPTOKEN]) {
      expect(output).not.toContain(t);
      expect(JSON.stringify(calls)).not.toContain(t);
    }
    const env = fs.readFileSync(relayEnv(home), "utf8");
    expect(env).toContain(`SLACK_BOT_TOKEN=${BOT}`);
    expect(env).toContain(`RELAY_ADMIN_SLACK_ID=${ADMIN}`);
    expect(env).toContain("RELAY_PUBLIC_URL=ws://127.0.0.1:8787");
    expect(env).toContain(`RELAY_DB=${path.join(relayHome(home), "relay.db")}`);
    // Windows has no Unix file modes.
    if (process.platform !== "win32") expect(fs.statSync(relayEnv(home)).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(relayHome(home), RELAY_MARK))).toBe(true);
    // The worker pairs with the relay on this machine.
    expect(readIf(path.join(home, ".cookiebot", ".env"))).toContain("RELAY_URL=ws://127.0.0.1:8787");
    const plist = fs.readFileSync(path.join(home, "Library", "LaunchAgents", "com.cookiebot.relay.plist"), "utf8");
    expect(plist).toContain(path.join(APP, "src", "relay", "main.ts"));
    expect(plist).toContain("<string>start</string>");
    expect(plist).toContain("<key>RELAY_ENV_FILE</key>");
    // Relay first (and up, per /ready), then pairing, then the worker's service.
    const order = short(mutating(calls));
    const relayUp = order.findIndex((c) => c.startsWith("launchctl bootstrap") && calls.some((x) => x.args.at(-1)?.endsWith("com.cookiebot.relay.plist")));
    expect(relayUp).toBeGreaterThan(-1);
    expect(order.findIndex((c) => c.includes("--pair"))).toBeGreaterThan(relayUp);
    expect(seen.some((s) => s.url === "http://127.0.0.1:8787/ready")).toBe(true);
    expect(output).toContain(relayAdminCommand("darwin", NODE, APP, home));
  });

  it("without a terminal (an agent, --yes): writes the file with the values left blank, says what to fill in, and stops before installing anything", async () => {
    const home = tempHome();
    // Already paired with a team's relay: that stays until the own relay is ready.
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cookiebot", ".env"), "RELAY_URL=https://team.example.com\n");
    // The real app folder, so the link is made from the real manifest.
    const repo = path.join(import.meta.dirname, "..");
    const { code, output, calls } = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, {
      portFree: async () => true,
      sleep: async () => {},
      appDir: repo,
    });
    expect(code).toBe(1);
    expect(output).toContain(slackAppLink(fs.readFileSync(path.join(repo, "slack-manifest.yaml"), "utf8")));
    expect(output).toContain(`Put those values in ${relayEnv(home)}`);
    expect(fs.readFileSync(relayEnv(home), "utf8")).toMatch(/^SLACK_BOT_TOKEN=$/m);
    // Windows has no Unix file modes.
    if (process.platform !== "win32") expect(fs.statSync(relayEnv(home)).mode & 0o777).toBe(0o600);
    expect(mutating(calls)).toEqual([]); // no npm install, skills, pairing or services
    expect(readIf(path.join(home, ".cookiebot", ".env"))).toBe("RELAY_URL=https://team.example.com\n");

    // Filled in by hand, a plain re-run (no --own-relay) remembers the relay and finishes.
    fill(home);
    const again = await runInstall("darwin", home, ["--yes"], fakeRunner(), slackFetch().f, undefined, undefined, {
      portFree: async () => true,
      sleep: async () => {},
    });
    expect(again.code, again.output).toBe(0);
    expect(again.output).toContain("6. Starting your relay");
    expect(again.output).not.toContain(BOT);
  });

  it("wrong values without a terminal: names them and where to fix them; at a terminal, asks again", async () => {
    const home = tempHome();
    fill(home);
    const wrong = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch({ app: "xapp-1-real" }).f, undefined, undefined, {
      portFree: async () => true,
      sleep: async () => {},
    });
    expect(wrong.code).toBe(1);
    expect(wrong.output).toContain(`Fix SLACK_APP_TOKEN in ${relayEnv(home)}`);

    const asked: string[] = [];
    const fixed = await runInstall(
      "darwin",
      home,
      [],
      fakeRunner(),
      slackFetch({ app: "xapp-1-real" }).f,
      undefined,
      undefined,
      atTerminal(["xapp-1-real"], asked),
    );
    expect(fixed.code, fixed.output).toBe(0);
    expect(asked).toEqual([expect.stringContaining("App-Level Token")]);
    expect(fs.readFileSync(relayEnv(home), "utf8")).toContain("SLACK_APP_TOKEN=xapp-1-real");
  });

  it("leaves a relay it didn't set up alone (one run by hand), and stops before installing anything", async () => {
    const home = tempHome();
    fs.mkdirSync(relayHome(home), { recursive: true });
    fs.writeFileSync(path.join(relayHome(home), "relay.db"), "pairings");
    const { code, output, calls } = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f);
    expect(code).toBe(1);
    expect(output).toMatch(/a relay this installer didn't set up is already here/);
    expect(mutating(calls)).toEqual([]);
    expect(fs.readdirSync(relayHome(home))).toEqual(["relay.db"]);
  });

  it("a port another program holds: says which setting to change, and doesn't start the relay", async () => {
    const home = tempHome();
    fill(home, "RELAY_PORT=9100\n");
    const { code, output, calls } = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, {
      portFree: async () => false,
      sleep: async () => {},
    });
    expect(code).toBe(1);
    expect(output).toContain(`Port 9100 is already in use by another program. Set RELAY_PORT in ${relayEnv(home)}`);
    expect(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "bootstrap")).toBe(false);
  });

  it("a relay that never connects to Slack: stops before pairing and points at its log", async () => {
    const home = tempHome();
    fill(home);
    const { code, output, calls } = await runInstall(
      "darwin",
      home,
      ["--own-relay", "--yes"],
      fakeRunner(),
      slackFetch({ ready: false }).f,
      undefined,
      undefined,
      {
        portFree: async () => true,
        sleep: async () => {},
      },
    );
    expect(code).toBe(1);
    expect(output).toContain("didn't connect to Slack");
    expect(output).toContain(path.join(home, "Library", "Logs", "cookiebot-relay.log"));
    expect(calls.some((c) => c.args.includes("--pair"))).toBe(false);
  });

  it("a machine whose own relay has run can't also pair with another one", async () => {
    const home = tempHome();
    fill(home);
    fs.writeFileSync(path.join(relayHome(home), RELAY_MARK), "");
    fs.writeFileSync(path.join(relayHome(home), "relay.db"), "");
    const { code, output } = await runInstall("darwin", home, ["--yes", "--relay", "https://team.example.com"], fakeRunner(), slackFetch().f);
    expect(code).toBe(1);
    expect(output).toContain("this machine runs its own relay");
  });

  // systemd escapes the backslashes of Windows paths, so the unit is checked off Windows only (as "systemd unit" is).
  it.skipIf(process.platform === "win32")("Linux: the relay's user unit, enabled and restarted before pairing", async () => {
    const home = tempHome(null);
    fill(home);
    const fake = fakeRunner({ onPath: ["gh", "claude", "t3", "loginctl"], paths: { t3: "/usr/bin/t3" } });
    const { code, output, calls } = await runInstall("linux", home, ["--own-relay", "--yes"], fake, slackFetch().f, undefined, undefined, {
      portFree: async () => true,
      sleep: async () => {},
    });
    expect(code, output).toBe(0);
    const unit = fs.readFileSync(path.join(home, ".config", "systemd", "user", "cookiebot-relay.service"), "utf8");
    expect(unit).toContain(`ExecStart="${NODE}" "${APP}/src/relay/main.ts" "start"`);
    expect(unit).toContain(`RELAY_ENV_FILE=${relayEnv(home)}`);
    const order = short(mutating(calls));
    expect(order.indexOf("systemctl --user restart")).toBeLessThan(order.findIndex((c) => c.includes("--pair")));
    expect(calls.some((c) => c.cmd === "systemctl" && c.args.includes("cookiebot-relay.service") && c.args.includes("restart"))).toBe(true);
  });

  it("Windows: a logon task of its own for the relay", async () => {
    const home = tempHome("win32");
    fill(home);
    const { code, output, calls } = await runInstall("win32", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, {
      portFree: async () => true,
      sleep: async () => {},
    });
    expect(code, output).toBe(0);
    expect(calls.some((c) => c.cmd === "schtasks" && c.args.includes("cookiebot-relay") && c.args[0] === "/Run")).toBe(true);
    expect(fs.readFileSync(path.join(relayHome(home), "cookiebot-relay.cmd"), "utf8")).toContain('set "RELAY_ENV_FILE=');
  });

  it("uninstall removes the relay it set up (service, tokens, pairings), and leaves one it didn't", async () => {
    const home = tempHome();
    fill(home);
    fs.writeFileSync(path.join(relayHome(home), RELAY_MARK), "");
    const plist = path.join(home, "Library", "LaunchAgents", "com.cookiebot.relay.plist");
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, "");
    const ours = await runInstall("darwin", home, ["--uninstall"]);
    expect(ours.code).toBe(0);
    expect(fs.existsSync(relayHome(home))).toBe(false);
    expect(fs.existsSync(plist)).toBe(false);
    expect(ours.calls.some((c) => c.cmd === "launchctl" && c.args.at(-1) === "gui/501/com.cookiebot.relay")).toBe(true);

    const handRun = tempHome();
    fill(handRun);
    const theirs = await runInstall("linux", handRun, ["--uninstall"]);
    expect(theirs.code).toBe(0);
    expect(fs.existsSync(relayEnv(handRun))).toBe(true);
    expect(theirs.output).toContain("Left in place: the relay in");
    expect(theirs.calls.some((c) => c.args.includes("cookiebot-relay.service"))).toBe(false);
  });

  describe("the admin page's password", () => {
    const quiet = { portFree: async () => true, sleep: async () => {} };
    const passwordOf = (home: string) => parseEnv(fs.readFileSync(relayEnv(home), "utf8")).RELAY_ADMIN_PASSWORD ?? "";

    it("is made when missing: random, 24+ characters, double-quoted, and never shown or passed on a command line", async () => {
      const home = tempHome();
      fill(home);
      const { code, output, calls } = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(code, output).toBe(0);
      expect(fs.readFileSync(relayEnv(home), "utf8")).toMatch(/^RELAY_ADMIN_PASSWORD="[A-Za-z0-9_-]{24,}"$/m);
      const password = passwordOf(home);
      expect(password.length).toBeGreaterThanOrEqual(24);
      expect(output).not.toContain(password);
      expect(JSON.stringify(calls)).not.toContain(password);
      // The summary says where it is, and the page's address.
      expect(output).toContain(`RELAY_ADMIN_PASSWORD in ${relayEnv(home)}`);
      expect(output).toContain("http://127.0.0.1:8788");
      expect(output).toContain("set a new admin page password");
      // Another machine's install gets another one.
      const other = tempHome();
      fill(other);
      await runInstall("darwin", other, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(passwordOf(other)).not.toBe(password);
    });

    it("is kept when present, as written, and re-installs leave the file as it was", async () => {
      const home = tempHome();
      fill(home, "RELAY_ADMIN_PASSWORD='correct horse # battery'\n");
      const first = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(first.code, first.output).toBe(0);
      expect(passwordOf(home)).toBe("correct horse # battery");
      expect(first.output).not.toContain("correct horse");
      expect(first.output).not.toContain("set a new admin page password");
      // Only one line for it (it isn't also carried over as a kept line).
      expect(fs.readFileSync(relayEnv(home), "utf8").match(/RELAY_ADMIN_PASSWORD=/g)).toHaveLength(1);
      const after = fs.readFileSync(relayEnv(home), "utf8");
      await runInstall("darwin", home, ["--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(fs.readFileSync(relayEnv(home), "utf8")).toBe(after);
    });

    it("a generated one is kept by the next install too", async () => {
      const home = tempHome();
      fill(home);
      await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      const made = fs.readFileSync(relayEnv(home), "utf8");
      const again = await runInstall("darwin", home, ["--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(again.code, again.output).toBe(0);
      expect(fs.readFileSync(relayEnv(home), "utf8")).toBe(made);
      expect(again.output).not.toContain("set a new admin page password");
    });

    it("is replaced when shorter than the relay accepts (12 characters)", async () => {
      const home = tempHome();
      fill(home, "RELAY_ADMIN_PASSWORD=short1234\n");
      const { code, output } = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(code, output).toBe(0);
      const content = fs.readFileSync(relayEnv(home), "utf8");
      expect(content).not.toContain("short1234");
      expect(content.match(/RELAY_ADMIN_PASSWORD=/g)).toHaveLength(1);
      expect(passwordOf(home)).toMatch(/^[A-Za-z0-9_-]{24,}$/);
      expect(output).toContain("was shorter than 12 characters as the relay reads it");
    });

    it("is written even when the install stops for the Slack app's values, and kept once they're filled in", async () => {
      const home = tempHome();
      const stopped = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(stopped.code).toBe(1);
      const password = passwordOf(home);
      expect(password).toMatch(/^[A-Za-z0-9_-]{24,}$/);
      expect(stopped.output).not.toContain(password);
      // Filled in by hand, as the person would: the tokens change, the password stays.
      const filled = fs
        .readFileSync(relayEnv(home), "utf8")
        .replace(/^SLACK_BOT_TOKEN=$/m, `SLACK_BOT_TOKEN=${BOT}`)
        .replace(/^SLACK_APP_TOKEN=$/m, `SLACK_APP_TOKEN=${APPTOKEN}`)
        .replace(/^RELAY_ADMIN_SLACK_ID=$/m, `RELAY_ADMIN_SLACK_ID=${ADMIN}`);
      fs.writeFileSync(relayEnv(home), filled);
      const again = await runInstall("darwin", home, ["--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(again.code, again.output).toBe(0);
      expect(passwordOf(home)).toBe(password);
      expect(again.output).not.toContain(password);
    });

    it("a dry run writes no password", async () => {
      const home = tempHome();
      fill(home);
      const before = fs.readFileSync(relayEnv(home), "utf8");
      const { output } = await runInstall("darwin", home, ["--own-relay", "--yes", "--dry-run"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
      expect(fs.readFileSync(relayEnv(home), "utf8")).toBe(before);
      expect(output).not.toContain("set a new admin page password");
    });

    it("relayAdminPassword keeps the last of several lines, and makes one for an empty value", () => {
      expect(relayAdminPassword('RELAY_ADMIN_PASSWORD=aaaaaaaaaaaa1\nRELAY_ADMIN_PASSWORD="bbbbbbbbbbbb2"\n')).toEqual({
        line: 'RELAY_ADMIN_PASSWORD="bbbbbbbbbbbb2"',
        created: false,
        replaced: false,
      });
      expect(relayAdminPassword('RELAY_ADMIN_PASSWORD=""\n')).toMatchObject({ created: true, replaced: false });
      // The relay's own limit: 12 characters is enough, 11 isn't; an unquoted # starts a comment.
      expect(relayAdminPassword("RELAY_ADMIN_PASSWORD=abcdefghijkl\n")).toEqual({ line: "RELAY_ADMIN_PASSWORD=abcdefghijkl", created: false, replaced: false });
      expect(relayAdminPassword("RELAY_ADMIN_PASSWORD=abcdefghijk\n").created).toBe(true);
      // The relay reads the same "abc" (the same parser), so the page was off with it: replaced, and said so.
      expect(relayAdminPassword("RELAY_ADMIN_PASSWORD=abc#defghijklmnop\n")).toMatchObject({ created: true, replaced: true });
      // Measured trimmed, as the relay does: spaces don't make a short one long enough.
      expect(relayAdminPassword('RELAY_ADMIN_PASSWORD="   short     "\n')).toMatchObject({ created: true, replaced: true });
      expect(relayAdminPassword('RELAY_ADMIN_PASSWORD=" abcdefghijkl "\n')).toMatchObject({ created: false });
      expect(relayAdminPassword(undefined).line).toMatch(/^RELAY_ADMIN_PASSWORD="[A-Za-z0-9_-]{24}"$/);
    });
  });

  it("the summary: admin commands in the form that works here, the page off with port 0, and the loopback warning only for a local address", async () => {
    const quiet = { portFree: async () => true, sleep: async () => {} };
    const home = tempHome();
    fill(home, "RELAY_ADMIN_PORT=0\n");
    const local = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
    expect(local.code, local.output).toBe(0);
    expect(local.output).toContain(`${relayAdminCommand("darwin", NODE, APP, home)} <command>`);
    for (const c of [
      "list",
      "allow <member ID>",
      "invite <member ID>",
      "revoke <member ID>",
      "unpair <member ID>",
      "uninvite <member ID>",
      "audit [n]",
      "events [n]",
      "pause <channel ID",
      "resume <channel ID",
      "backup",
      "status",
      "help",
    ])
      expect(local.output).toContain(`    ${c}`);
    expect(local.output).not.toContain("pnpm relay");
    expect(local.output).toContain(`Admin page: off (RELAY_ADMIN_PORT in ${relayEnv(home)})`);
    expect(local.output).not.toContain("http://127.0.0.1:");
    expect(local.output).toContain("won't work for teammates until RELAY_PUBLIC_URL");

    const tunnelled = tempHome();
    fill(tunnelled, "RELAY_PUBLIC_URL=https://relay.example.com\nRELAY_ADMIN_PORT=9099\n");
    const pub = await runInstall("darwin", tunnelled, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
    expect(pub.code, pub.output).toBe(0);
    expect(pub.output).toContain("Admin page: http://127.0.0.1:9099 (on this machine only)");
    expect(pub.output).not.toContain("won't work for teammates");

    // With RELAY_ADMIN_HOSTS, the summary names those addresses too and doesn't say "this machine only".
    const proxied = tempHome();
    fill(proxied, "RELAY_ADMIN_HOSTS=https://Machine.tailnet.ts.net:8446/, relay-admin.example.com:443\n");
    const viaProxy = await runInstall("darwin", proxied, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
    expect(viaProxy.code, viaProxy.output).toBe(0);
    expect(viaProxy.output).toContain(
      "Admin page: http://127.0.0.1:8788, and https://machine.tailnet.ts.net:8446, https://relay-admin.example.com through your proxy",
    );
    expect(viaProxy.output).not.toContain("(on this machine only)");
  });

  it("relayAdminHosts reads RELAY_ADMIN_HOSTS as the relay does", () => {
    for (const raw of [undefined, "", " , ", "a.example", "HTTPS://Machine.tailnet.ts.net:8446/", "x.example:443, y.example:8443"])
      expect(installer.relayAdminHosts(raw), String(raw)).toEqual(parseAdminHosts(raw));
  });

  it("relayAdminPort reads RELAY_ADMIN_PORT as the relay does", () => {
    expect(relayAdminPort(undefined)).toBe(DEFAULT_RELAY_ADMIN_PORT);
    expect(relayAdminPort("  ")).toBe(DEFAULT_RELAY_ADMIN_PORT);
    expect(relayAdminPort("0")).toBe(0);
    expect(relayAdminPort(" 9099 ")).toBe(9099);
    expect(relayAdminPort("65535")).toBe(65535);
    for (const bad of ["65536", "-1", "80.5", "1e3", "abc", "123456"]) expect(relayAdminPort(bad), bad).toBeUndefined();
  });

  it("the summary says the admin page is off when RELAY_ADMIN_PORT isn't a port", async () => {
    const quiet = { portFree: async () => true, sleep: async () => {} };
    const home = tempHome();
    fill(home, "RELAY_ADMIN_PORT=70000\n");
    const r = await runInstall("darwin", home, ["--own-relay", "--yes"], fakeRunner(), slackFetch().f, undefined, undefined, quiet);
    expect(r.code, r.output).toBe(0);
    expect(r.output).toContain(`Admin page: off, RELAY_ADMIN_PORT in ${relayEnv(home)} isn't a port (0-65535)`);
    expect(r.output).not.toContain("http://127.0.0.1:70000");
  });

  it("isLoopback: this machine's addresses only", () => {
    for (const a of ["ws://127.0.0.1:8787", "http://localhost:8787", "ws://[::1]:8787", "ws://127.1.2.3"]) expect(isLoopback(a)).toBe(true);
    for (const a of ["https://relay.example.com", "wss://machine.tailnet.ts.net", "not a url"]) expect(isLoopback(a)).toBe(false);
  });

  it("a teammate's uninstall says how the admin removes them, without a command only the admin's checkout has", async () => {
    const home = tempHome();
    const { output } = await runInstall("linux", home, ["--uninstall"]);
    expect(output).toContain("Revoke on the relay's admin page");
    expect(output).not.toContain("pnpm relay");
  });

  it.skipIf(process.platform === "win32")("uninstall names a database an older worker left in the workspace, and not one that's gone (#111)", async () => {
    const home = tempHome();
    const ws = path.join(home, "code");
    fs.mkdirSync(path.join(home, ".cookiebot"), { recursive: true });
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(home, ".cookiebot", ".env"), `WORKER_WORKSPACE=${ws}\n`);
    fs.writeFileSync(path.join(ws, "cookiebot.db"), "");
    const left = await runInstall("linux", home, ["--uninstall"]);
    expect(left.output).toContain(`Left in place: your workspace ${ws}, with its .cookiebot folder and an older`);

    const home2 = tempHome();
    const ws2 = path.join(home2, "code");
    fs.mkdirSync(path.join(home2, ".cookiebot"), { recursive: true });
    fs.mkdirSync(ws2);
    fs.writeFileSync(path.join(home2, ".cookiebot", ".env"), `WORKER_WORKSPACE=${ws2}\n`);
    const moved = await runInstall("linux", home2, ["--uninstall"]);
    expect(moved.output).toContain(`Left in place: your workspace ${ws2}, with its .cookiebot folder (delete them if you like).`);
  });

  it("Windows uninstall also stops the relay's node, which runs from the same app folder", async () => {
    const home = tempHome("win32");
    fill(home);
    fs.writeFileSync(path.join(relayHome(home), RELAY_MARK), "");
    const { calls } = await runInstall("win32", home, ["--uninstall"]);
    expect(calls.some((c) => c.cmd === "schtasks" && c.args[0] === "/Delete" && c.args.includes("cookiebot-relay"))).toBe(true);
    const kill = calls.find((c) => c.cmd === "powershell")!;
    expect(kill.args.at(-1)).toContain("relay\\main.ts");
  });
});

describe("--own-relay: guards", () => {
  const relayHome = (home: string) => path.join(home, ".cookiebot-relay");
  it("a relay by the installer's name that the service manager knows (files elsewhere, e.g. --home) is left alone", async () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      const home = tempHome(platform === "linux" ? null : platform);
      const fake = fakeRunner({ relayKnown: true, onPath: ["gh", "claude", "t3"], paths: { t3: "/usr/bin/t3" } });
      const { code, output, calls } = await runInstall(platform, home, ["--own-relay", "--yes"], fake);
      expect(code).toBe(1);
      expect(output).toMatch(
        /a relay this installer didn't set up is already here \((com\.cookiebot\.relay|cookiebot-relay\.service|the "cookiebot-relay" scheduled task)\)/,
      );
      expect(mutating(calls)).toEqual([]);
      expect(fs.existsSync(relayHome(home))).toBe(false);
    }
  });

  it("an own relay that never started gives way to --relay (the person chose a team's relay)", async () => {
    const home = tempHome();
    fs.mkdirSync(relayHome(home), { recursive: true });
    fs.writeFileSync(path.join(relayHome(home), RELAY_MARK), "");
    fs.writeFileSync(path.join(relayHome(home), ".env"), "SLACK_BOT_TOKEN=\n");
    const { code, output } = await runInstall("darwin", home, ["--yes", "--relay", "https://team.example.com"]);
    expect(code, output).toBe(0);
    expect(readIf(path.join(home, ".cookiebot", ".env"))).toContain("RELAY_URL=https://team.example.com");
    expect(output).not.toContain("Starting your relay");
  });

  it("Windows: stops the old relay's node (which /End can leave holding the port) before checking the port", async () => {
    const home = tempHome("win32");
    fs.mkdirSync(relayHome(home), { recursive: true });
    fs.writeFileSync(
      path.join(relayHome(home), ".env"),
      "SLACK_BOT_TOKEN=xoxb-1111-2222-abcd\nSLACK_APP_TOKEN=xapp-1-A111-2222-abcd\nRELAY_ADMIN_SLACK_ID=U0ADMIN123\n",
    );
    const order: string[] = [];
    const fake = fakeRunner();
    const run = fake.run;
    fake.run = async (cmd: string, args: string[], o?: Call["opts"]) => (
      order.push(cmd === "powershell" ? `powershell ${args.at(-1)}` : cmd), run(cmd, args, o)
    );
    const slack = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/users.info")) return Response.json({ ok: true, user: { is_bot: false } });
      if (url.startsWith("https://slack.com")) return Response.json({ ok: true, user: "cook", team: "Acme" });
      if (url.endsWith("/ready")) return Response.json({ ready: true });
      throw new Error(`unexpected ${url} ${init}`);
    }) as typeof globalThis.fetch;
    const { code, output } = await runInstall("win32", home, ["--own-relay", "--yes"], fake, slack, undefined, undefined, {
      portFree: async () => (order.push("portFree"), true),
      sleep: async () => {},
    });
    expect(code, output).toBe(0);
    const stop = order.findIndex((c) => c.startsWith("powershell") && c.includes(path.join(APP, "src", "relay", "main.ts")));
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(order.indexOf("portFree"));
  });
});

describe("retryFetch", () => {
  it("tries a dropped connection again, up to three times, and passes HTTP errors straight on", async () => {
    let calls = 0;
    const failing = (drops: number, status = 200) =>
      installer.retryFetch(
        async () => {
          if (++calls <= drops) throw new TypeError("fetch failed");
          return new Response("ok", { status });
        },
        async () => {},
      );
    expect((await failing(2)("https://example.com")).status).toBe(200);
    expect(calls).toBe(3);
    calls = 0;
    await expect(failing(99)("https://example.com")).rejects.toThrow("fetch failed");
    expect(calls).toBe(3);
    calls = 0;
    expect((await failing(0, 404)("https://example.com")).status).toBe(404);
    expect(calls).toBe(1);
  });
});
