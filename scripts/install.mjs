#!/usr/bin/env node
/**
 * Slacko teammate installer (macOS, Linux, Windows). Node built-ins only.
 *
 * Usage:
 *   node <app>/scripts/install.mjs [--yes] [--dry-run] [--no-service] [--no-skills]
 *                                  [--relay <url>] [--home <dir>]
 *
 * <app> is the cloned Slacko repo (normally ~/.slacko/app). This script finds it from its own
 * location, so it works wherever the repo was cloned.
 *
 * Steps, in order:
 *   1. Checks: Node >= 24, gh signed in, T3 Code CLI present (and `t3 thread list` works),
 *      optional CLIs (jira, ntn, aws). Missing required tools stop the install.
 *   2. App dependencies: `npm install --omit=dev` in the app folder.
 *   3. Team skills (skip with --no-skills): download the latest skill-issue release with gh,
 *      extract it and run its install.mjs. A failure here only warns.
 *   4. Preferences: model and workspace folder (asked only on a terminal without --yes).
 *   5. Env file: write ~/.slacko/.env (backing up an existing one first). No secrets go in it;
 *      the worker creates ~/.slacko/key itself.
 *   6. Pairing: run `node <app>/src/index.ts --pair`, which prints "DM @slacko: pair XXXX-XXXX"
 *      and exits 0 once paired. A failure stops the install.
 *   7. Service (skip with --no-service): launchd on macOS, a systemd user unit on Linux, a
 *      Task Scheduler logon task on Windows.
 *   8. Summary: logs, how to re-pair, how to uninstall.
 *
 * --dry-run prints every action and command and writes nothing. Running twice is safe.
 *
 * Every command goes through an injectable `run` function and every path is built from `home`,
 * so tests can drive `install()` with a fake runner and a temporary home folder.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

/** Folder of the Slacko repo this script belongs to (the parent of scripts/). */
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_RELAY_URL = "https://slacko.abhishekaggarwal.com";
export const DEFAULT_MODEL = "claude-opus-5-5";
export const SERVICE_LABEL = "com.slacko.worker";
export const MIN_NODE_MAJOR = 24;

/** Optional CLIs the agents can use. We only detect them; we never install them. */
export const OPTIONAL_CLIS = [
  { name: "jira", what: "Jira", hint: "ask your Slacko admin for the team's jira CLI setup" },
  { name: "ntn", what: "Notion", hint: "Notion CLI: https://developers.notion.com" },
  { name: "aws", what: "AWS", hint: "https://aws.amazon.com/cli/" },
];

/** How to get gh, per OS. */
const GH_HINT = {
  darwin: "brew install gh, then gh auth login (https://cli.github.com)",
  linux: "see https://github.com/cli/cli/blob/trunk/docs/install_linux.md, then gh auth login",
  win32: "winget install --id GitHub.cli, then gh auth login (https://cli.github.com)",
};

/** How to get Node 24+, per OS. */
const NODE_HINT = {
  darwin: "brew install node@24, or https://nodejs.org",
  linux: "https://nodejs.org (or your distro's NodeSource package)",
  win32: "winget install OpenJS.NodeJS, or https://nodejs.org",
};

const T3_HINT = "install T3 Code from https://t3.codes and open it once";

// ---------------------------------------------------------------------------------------------
// Pure helpers (no side effects; covered directly by tests)
// ---------------------------------------------------------------------------------------------

/**
 * Parses command-line flags.
 * @param {string[]} argv Arguments after `node install.mjs`.
 * @returns {{ yes: boolean, dryRun: boolean, noService: boolean, noSkills: boolean, relay?: string, home?: string, help: boolean }}
 */
export function parseArgs(argv) {
  /** @type {{ yes: boolean, dryRun: boolean, noService: boolean, noSkills: boolean, relay?: string, home?: string, help: boolean }} */
  const out = { yes: false, dryRun: false, noService: false, noSkills: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    /** Reads the value of a flag that takes one (`--relay x` or `--relay=x`). */
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || v === "" || (inline === undefined && v.startsWith("--"))) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--yes" || flag === "-y") out.yes = true;
    else if (flag === "--dry-run") out.dryRun = true;
    else if (flag === "--no-service") out.noService = true;
    else if (flag === "--no-skills") out.noSkills = true;
    else if (flag === "--relay") out.relay = value();
    else if (flag === "--home") out.home = value();
    else if (flag === "--help" || flag === "-h") out.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return out;
}

/**
 * Checks the Node version is new enough (the worker runs .ts files natively).
 * @param {string} version e.g. "24.1.0" or "v24.1.0"
 * @returns {{ ok: boolean, message: string }}
 */
export function checkNode(version) {
  const major = Number(String(version).replace(/^v/, "").split(".")[0]);
  if (Number.isInteger(major) && major >= MIN_NODE_MAJOR) return { ok: true, message: `Node ${version}` };
  return { ok: false, message: `Node ${version} is too old; Slacko needs Node ${MIN_NODE_MAJOR} or newer` };
}

/**
 * Where the T3 Code desktop app writes its CLI launcher.
 * @param {string} platform process.platform value
 * @param {string} home Home folder
 */
export function t3Path(platform, home) {
  return path.join(home, ".t3", "bin", platform === "win32" ? "t3.cmd" : "t3");
}

/**
 * Quotes one argument for a Windows shell command line (needed when spawning a .cmd file).
 * Strips `"`, `%` and `!`, which cmd.exe would otherwise interpret, then wraps in double quotes.
 * @param {string} arg
 */
export function winQuote(arg) {
  return `"${String(arg).replace(/["%!]/g, "")}"`;
}

/**
 * Builds the spawn command for a program. On Windows a `.cmd` file can only be started through
 * the shell, so it gets `shell: true` and every part is quoted with winQuote.
 * @param {string} platform
 * @param {string} cmd
 * @param {string[]} args
 * @returns {{ cmd: string, args: string[], shell: boolean }}
 */
export function commandFor(platform, cmd, args) {
  if (platform === "win32" && /\.cmd$/i.test(cmd)) return { cmd: winQuote(cmd), args: args.map(winQuote), shell: true };
  return { cmd, args, shell: false };
}

/**
 * Expands a leading `~` to the home folder and makes the path absolute.
 * @param {string} p
 * @param {string} home
 */
export function expandHome(p, home) {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return path.resolve(p);
}

/**
 * A shell command line that runs `cmd` with SLACKO_ENV_FILE set (PowerShell on Windows).
 * @param {string} platform
 * @param {string} envFile
 * @param {string} cmd
 */
export function withEnvFile(platform, envFile, cmd) {
  return platform === "win32" ? `$env:SLACKO_ENV_FILE="${envFile}"; ${cmd}` : `SLACKO_ENV_FILE="${envFile}" ${cmd}`;
}

/**
 * Quotes a .env value when it contains spaces, `#` or quotes. Single quotes, because Node's .env
 * parser expands `\n` inside double quotes (which would break Windows paths like C:\notes).
 */
function envValue(v) {
  if (!/[\s#"']/.test(v)) return v;
  return v.includes("'") ? `"${v}"` : `'${v}'`;
}

/**
 * Contents of ~/.slacko/.env. Never contains a key or token.
 * @param {{ relayUrl: string, model: string, workspace: string, t3Bin: string }} prefs
 */
export function envFileContent(prefs) {
  return [
    "# Written by scripts/install.mjs. Re-run the installer to change these.",
    `RELAY_URL=${envValue(prefs.relayUrl)}`,
    `AGENT_MODEL=${envValue(prefs.model)}`,
    `SLACKO_WORKSPACE=${envValue(prefs.workspace)}`,
    `T3_BIN=${envValue(prefs.t3Bin)}`,
    "",
  ].join("\n");
}

/**
 * Backup file name for an existing .env, e.g. ".env.20261121-014905" (local time).
 * @param {Date} date
 */
export function backupName(date) {
  const p = (/** @type {number} */ n) => String(n).padStart(2, "0");
  const day = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`;
  const time = `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
  return `.env.${day}-${time}`;
}

/** Escapes text for an XML plist. */
function xml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * PATH for the service: the node binary's folder first, then the usual tool folders.
 * @param {string} nodePath
 * @param {string} home
 */
export function servicePath(nodePath, home) {
  const dirs = [path.dirname(nodePath), path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return [...new Set(dirs)].join(":");
}

/**
 * launchd plist for macOS.
 * @param {{ nodePath: string, appDir: string, home: string }} opts
 */
export function launchdPlist({ nodePath, appDir, home }) {
  const log = path.join(home, "Library", "Logs", "slacko.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(path.join(appDir, "src", "index.ts"))}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(appDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SLACKO_ENV_FILE</key>
    <string>${xml(path.join(home, ".slacko", ".env"))}</string>
    <key>PATH</key>
    <string>${xml(servicePath(nodePath, home))}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ExitTimeOut</key>
  <integer>90</integer>
  <!-- Standard, not Background: macOS starves Background jobs of CPU and network when the Mac is busy, which drops Slacko off the relay. -->
  <key>ProcessType</key>
  <string>Standard</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

/**
 * systemd user unit for Linux.
 * @param {{ nodePath: string, appDir: string, home: string }} opts
 */
export function systemdUnit({ nodePath, appDir, home }) {
  // WorkingDirectory is not unquoted by systemd, so only ExecStart and Environment are quoted.
  const q = (/** @type {string} */ s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return `[Unit]
Description=Slacko worker
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${appDir}
ExecStart=${q(nodePath)} ${q(path.join(appDir, "src", "index.ts"))}
Environment=${q(`SLACKO_ENV_FILE=${path.join(home, ".slacko", ".env")}`)}
Environment=${q(`PATH=${servicePath(nodePath, home)}`)}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`;
}

/**
 * Windows launcher script that Task Scheduler runs at logon. Logs go to ~/.slacko/worker.log.
 * @param {{ nodePath: string, appDir: string, home: string }} opts
 */
export function windowsCmd({ nodePath, appDir, home }) {
  const slacko = path.join(home, ".slacko");
  return [
    "@echo off",
    "rem Written by scripts/install.mjs. Started by the \"Slacko\" scheduled task.",
    `set "SLACKO_ENV_FILE=${path.join(slacko, ".env")}"`,
    `cd /d "${appDir}"`,
    `"${nodePath}" "${path.join(appDir, "src", "index.ts")}" >> "${path.join(slacko, "worker.log")}" 2>&1`,
    "",
  ].join("\r\n");
}

/**
 * Where the service file lives and where the worker logs, per OS.
 * @param {string} platform
 * @param {string} home
 */
export function servicePaths(platform, home) {
  if (platform === "darwin") {
    return {
      file: path.join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
      log: path.join(home, "Library", "Logs", "slacko.log"),
    };
  }
  if (platform === "win32") {
    return { file: path.join(home, ".slacko", "slacko-worker.cmd"), log: path.join(home, ".slacko", "worker.log") };
  }
  return { file: path.join(home, ".config", "systemd", "user", "slacko.service"), log: "journalctl --user -u slacko -f" };
}

/**
 * Uninstall commands to print, per OS.
 * @param {string} platform
 * @param {string} home
 */
export function uninstallCommands(platform, home) {
  const { file } = servicePaths(platform, home);
  const slacko = path.join(home, ".slacko");
  if (platform === "darwin") {
    return [`launchctl bootout gui/$(id -u)/${SERVICE_LABEL}`, `rm "${file}"`, `rm -rf "${slacko}"`];
  }
  if (platform === "win32") {
    return ["schtasks /End /TN Slacko", "schtasks /Delete /TN Slacko /F", `Remove-Item -Recurse -Force "${slacko}"`];
  }
  return ["systemctl --user disable --now slacko.service", `rm "${file}"`, "systemctl --user daemon-reload", `rm -rf "${slacko}"`];
}

// ---------------------------------------------------------------------------------------------
// The installer
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{ code: number, stdout: string, stderr: string }} RunResult
 * @typedef {{ cwd?: string, env?: Record<string, string>, stdio?: "pipe" | "inherit", shell?: boolean }} RunOptions
 * @typedef {(cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>} Runner
 *   Runs a command. Must always resolve (a missing program resolves with a non-zero code).
 *   `env` holds only extra variables; the runner adds them to the current environment.
 * @typedef {(question: string, fallback: string) => Promise<string>} Prompt
 */

/**
 * Runs the whole install. Returns 0 on success, 1 on failure (it prints why).
 * @param {{
 *   home: string,
 *   platform: string,
 *   argv: string[],
 *   run: Runner,
 *   prompt?: Prompt,
 *   log?: (line: string) => void,
 *   nodePath: string,
 *   nodeVersion: string,
 *   appDir?: string,
 *   now?: () => Date,
 *   uid?: number,
 *   interactive?: boolean,
 * }} opts
 * @returns {Promise<number>}
 */
export async function install(opts) {
  if (typeof opts.run !== "function") throw new Error("install() needs a run function");
  const { platform, run, nodePath, nodeVersion } = opts;
  const log = opts.log ?? ((line) => console.log(line));
  const appDir = opts.appDir ?? APP_DIR;
  const now = opts.now ?? (() => new Date());
  const args = parseArgs(opts.argv);
  const home = args.home ? path.resolve(args.home) : opts.home;
  const dry = args.dryRun;
  const slackoDir = path.join(home, ".slacko");
  const envFile = path.join(slackoDir, ".env");
  const npm = platform === "win32" ? "npm.cmd" : "npm";

  /** Runs a command through the runner (with .cmd handling on Windows). */
  const exec = (/** @type {string} */ cmd, /** @type {string[]} */ cmdArgs, /** @type {RunOptions} */ runOpts = {}) => {
    const spec = commandFor(platform, cmd, cmdArgs);
    return run(spec.cmd, spec.args, { ...runOpts, shell: spec.shell || runOpts.shell });
  };
  /** Runs a command that changes something; in dry-run it is only printed. */
  const act = async (/** @type {string} */ cmd, /** @type {string[]} */ cmdArgs, /** @type {RunOptions} */ runOpts = {}) => {
    if (dry) {
      log(`  [dry-run] would run: ${[cmd, ...cmdArgs].join(" ")}${runOpts.cwd ? `  (in ${runOpts.cwd})` : ""}`);
      return { code: 0, stdout: "", stderr: "" };
    }
    log(`  $ ${[cmd, ...cmdArgs].join(" ")}`);
    return exec(cmd, cmdArgs, runOpts);
  };
  /** Writes a file; in dry-run it is only printed. */
  const write = (/** @type {string} */ file, /** @type {string} */ content, /** @type {number=} */ mode) => {
    if (dry) return log(`  [dry-run] would write ${file}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, mode === undefined ? undefined : { mode });
    log(`  wrote ${file}`);
  };
  /** Finds a program on PATH (read-only, so it also runs in dry-run). */
  const onPath = async (/** @type {string} */ name) => (await run(platform === "win32" ? "where" : "which", [name], { stdio: "pipe" })).code === 0;

  if (args.help) {
    log("Usage: node scripts/install.mjs [--yes] [--dry-run] [--no-service] [--no-skills] [--relay <url>] [--home <dir>]");
    return 0;
  }

  log(`Slacko installer${dry ? " (dry run: nothing will be written)" : ""}`);
  log(`  app:  ${appDir}`);
  log(`  home: ${home}`);

  // 1. Checks -----------------------------------------------------------------------------------
  log("\n1. Checking what's installed");
  /** @type {Array<{ name: string, status: string, note: string }>} */
  const rows = [];
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const warnings = [];
  const hint = (/** @type {Record<string, string>} */ byOs) => byOs[platform] ?? byOs.linux;

  const node = checkNode(nodeVersion);
  rows.push({ name: "Node 24+", status: node.ok ? "found" : "too old", note: node.ok ? nodeVersion : hint(NODE_HINT) });
  if (!node.ok) problems.push(`${node.message}. Get it: ${hint(NODE_HINT)}`);

  if (!(await onPath("gh"))) {
    rows.push({ name: "gh", status: "missing", note: hint(GH_HINT) });
    problems.push(`GitHub CLI (gh) is missing. Get it: ${hint(GH_HINT)}`);
  } else if ((await exec("gh", ["auth", "status"], { stdio: "pipe" })).code !== 0) {
    rows.push({ name: "gh", status: "signed out", note: "run: gh auth login" });
    problems.push("gh is not signed in. Run: gh auth login");
  } else {
    rows.push({ name: "gh", status: "found", note: "signed in" });
  }

  const t3Bin = t3Path(platform, home);
  if (!fs.existsSync(t3Bin)) {
    rows.push({ name: "T3 Code CLI", status: "missing", note: T3_HINT });
    problems.push(`T3 Code CLI not found at ${t3Bin}: ${T3_HINT}`);
  } else if ((await exec(t3Bin, ["thread", "list", "--json"], { stdio: "pipe" })).code !== 0) {
    rows.push({ name: "T3 Code CLI", status: "found", note: "`t3 thread list` failed: is T3 Code open and signed in?" });
    warnings.push("`t3 thread list --json` failed. Open T3 Code and sign in to Claude, or Slacko can't start agents.");
  } else {
    rows.push({ name: "T3 Code CLI", status: "found", note: t3Bin });
  }

  for (const cli of OPTIONAL_CLIS) {
    const found = await onPath(cli.name);
    rows.push({ name: `${cli.name} (${cli.what}, optional)`, status: found ? "found" : "missing", note: found ? "" : cli.hint });
    if (!found) warnings.push(`${cli.name} (${cli.what}) not found; agents won't be able to use it. ${cli.hint}`);
  }

  const width = Math.max(...rows.map((r) => r.name.length));
  for (const r of rows) log(`  ${r.name.padEnd(width)}  ${r.status.padEnd(10)}  ${r.note}`);
  for (const w of warnings) log(`  warning: ${w}`);
  if (problems.length > 0) {
    for (const p of problems) log(`  missing: ${p}`);
    if (!dry) {
      log("\nFix the items above, then run the installer again.");
      return 1;
    }
    log("  [dry-run] a real run would stop here; showing the rest of the plan anyway.");
  }

  // 2. App dependencies -------------------------------------------------------------------------
  log("\n2. Installing Slacko's dependencies");
  const deps = await act(npm, ["install", "--omit=dev"], { cwd: appDir, stdio: "inherit" });
  if (deps.code !== 0) {
    log(`npm install failed (exit ${deps.code}). Fix the error above and run the installer again.`);
    return 1;
  }

  // 3. Team skills ------------------------------------------------------------------------------
  if (args.noSkills) {
    log("\n3. Team skills: skipped (--no-skills)");
  } else {
    log("\n3. Installing the team skills (latest skill-issue release)");
    const ok = await installSkills({ dry, act, log, yes: args.yes, nodePath });
    if (!ok) log("  warning: team skills were not installed. Re-run the installer later, or use --no-skills.");
  }

  // 4. Preferences ------------------------------------------------------------------------------
  log("\n4. Preferences");
  const ask = !args.yes && (opts.interactive ?? false) && opts.prompt;
  const relayUrl = args.relay ?? DEFAULT_RELAY_URL;
  const model = (ask ? await ask("Model", DEFAULT_MODEL) : DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const workspaceRaw = (ask ? await ask("Workspace folder", "~/.slacko/workspace") : "~/.slacko/workspace").trim() || "~/.slacko/workspace";
  const workspace = expandHome(workspaceRaw, home);
  log(`  relay:     ${relayUrl}`);
  log(`  model:     ${model}`);
  log(`  workspace: ${workspace}`);

  // 5. Env file ---------------------------------------------------------------------------------
  log("\n5. Writing settings");
  const content = envFileContent({ relayUrl, model, workspace, t3Bin });
  if (dry) {
    log(`  [dry-run] would create ${slackoDir} (mode 700) and ${workspace}`);
    if (fs.existsSync(envFile)) log(`  [dry-run] would back up ${envFile} to ${path.join(slackoDir, backupName(now()))}`);
    log(`  [dry-run] would write ${envFile}:`);
    for (const line of content.trimEnd().split("\n")) log(`    ${line}`);
  } else {
    fs.mkdirSync(slackoDir, { recursive: true, mode: 0o700 });
    if (platform !== "win32") fs.chmodSync(slackoDir, 0o700);
    fs.mkdirSync(workspace, { recursive: true });
    if (fs.existsSync(envFile) && fs.readFileSync(envFile, "utf8") === content) {
      log(`  ${envFile} is already up to date`);
    } else {
      if (fs.existsSync(envFile)) {
        const backup = writeBackup(envFile, slackoDir, now());
        log(`  backed up the old settings to ${backup}`);
      }
      write(envFile, content, 0o600);
    }
  }

  // 6. Pairing ----------------------------------------------------------------------------------
  log("\n6. Pairing with Slack");
  const pairCmd = `node "${path.join(appDir, "src", "index.ts")}" --pair`;
  const pair = await act(nodePath, [path.join(appDir, "src", "index.ts"), "--pair"], {
    cwd: appDir,
    env: { SLACKO_ENV_FILE: envFile },
    stdio: "inherit",
  });
  if (pair.code !== 0) {
    log(`\nPairing failed (exit ${pair.code}). Check that your admin has allowed your Slack ID, then retry with:`);
    log(`  ${withEnvFile(platform, envFile, pairCmd)}`);
    log("and run the installer again afterwards to set up the service.");
    return 1;
  }

  // 7. Service ----------------------------------------------------------------------------------
  const svc = servicePaths(platform, home);
  if (args.noService) {
    log("\n7. Background service: skipped (--no-service)");
  } else {
    log("\n7. Setting up the background service");
    const svcOpts = { nodePath, appDir, home };
    if (platform === "darwin") {
      const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
      const target = `gui/${uid}/${SERVICE_LABEL}`;
      write(svc.file, launchdPlist(svcOpts));
      if (!dry) fs.mkdirSync(path.dirname(svc.log), { recursive: true });
      const loaded = dry ? { code: 1 } : await exec("launchctl", ["print", target], { stdio: "pipe" });
      if (dry) log(`  [dry-run] would stop the old service first if loaded: launchctl bootout ${target}`);
      else if (loaded.code === 0) await act("launchctl", ["bootout", target]);
      const res = await act("launchctl", ["bootstrap", `gui/${uid}`, svc.file]);
      if (res.code !== 0) return failService(log, `launchctl bootstrap failed (exit ${res.code}). ${res.stderr}`.trim());
    } else if (platform === "win32") {
      write(svc.file, windowsCmd(svcOpts));
      const created = await act("schtasks", ["/Create", "/SC", "ONLOGON", "/TN", "Slacko", "/TR", `"${svc.file}"`, "/F"]);
      if (created.code !== 0) return failService(log, `schtasks /Create failed (exit ${created.code}). ${created.stderr}`.trim());
      const started = await act("schtasks", ["/Run", "/TN", "Slacko"]);
      if (started.code !== 0) return failService(log, `schtasks /Run failed (exit ${started.code}). ${started.stderr}`.trim());
    } else {
      write(svc.file, systemdUnit(svcOpts));
      const reload = await act("systemctl", ["--user", "daemon-reload"]);
      if (reload.code !== 0) return failService(log, `systemctl --user daemon-reload failed (exit ${reload.code}). ${reload.stderr}`.trim());
      const enable = await act("systemctl", ["--user", "enable", "--now", "slacko.service"]);
      if (enable.code !== 0) return failService(log, `systemctl --user enable failed (exit ${enable.code}). ${enable.stderr}`.trim());
      log("  To keep Slacko running when you're logged out, run once: loginctl enable-linger $USER");
    }
  }

  // 8. Summary ----------------------------------------------------------------------------------
  log(`\nDone${dry ? " (dry run, nothing was changed)" : ""}.`);
  log(`  Settings: ${envFile}`);
  if (!args.noService) {
    log(`  Service:  ${svc.file}`);
    log(`  Logs:     ${svc.log}`);
  } else {
    log(`  Start Slacko yourself with: ${withEnvFile(platform, envFile, `node "${path.join(appDir, "src", "index.ts")}"`)}`);
  }
  log(`  Re-pair:  ${withEnvFile(platform, envFile, pairCmd)}`);
  log("  Uninstall:");
  for (const c of uninstallCommands(platform, home)) log(`    ${c}`);
  return 0;
}

/** Prints a service failure and returns the failure exit code. */
function failService(/** @type {(line: string) => void} */ log, /** @type {string} */ message) {
  log(`  ${message}`);
  log("Slacko is paired but the background service isn't running. Fix the error and run the installer again.");
  return 1;
}

/**
 * Copies the current .env to a timestamped backup next to it, never overwriting an older backup.
 * @param {string} envFile
 * @param {string} dir
 * @param {Date} date
 * @returns {string} the backup path
 */
function writeBackup(envFile, dir, date) {
  const base = path.join(dir, backupName(date));
  let backup = base;
  for (let n = 2; fs.existsSync(backup); n++) backup = `${base}-${n}`;
  fs.copyFileSync(envFile, backup);
  return backup;
}

/**
 * Step 3: download, extract and run the latest skill-issue release. Returns false on failure.
 * @param {{ dry: boolean, act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, log: (line: string) => void, yes: boolean, nodePath: string }} o
 */
async function installSkills({ dry, act, log, yes, nodePath }) {
  if (dry) {
    const tmp = path.join(os.tmpdir(), "slacko-skills-XXXXXX");
    await act("gh", ["release", "download", "-R", "User17745/skill-issue", "--pattern", "*.tar.gz", "--clobber", "-D", tmp]);
    await act("tar", ["-xzf", path.join(tmp, "<release>.tar.gz"), "-C", tmp]);
    await act(nodePath, [path.join(tmp, "skill-issue-*", "install.mjs"), ...(yes ? ["--yes"] : [])]);
    return true;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slacko-skills-"));
  try {
    const dl = await act("gh", ["release", "download", "-R", "User17745/skill-issue", "--pattern", "*.tar.gz", "--clobber", "-D", tmp]);
    if (dl.code !== 0) return warn(log, `gh release download failed (exit ${dl.code}). ${dl.stderr}`);
    const tarball = fs.readdirSync(tmp).find((f) => f.endsWith(".tar.gz"));
    if (!tarball) return warn(log, "the release has no .tar.gz file");
    const tar = await act("tar", ["-xzf", path.join(tmp, tarball), "-C", tmp]);
    if (tar.code !== 0) return warn(log, `tar failed (exit ${tar.code}). ${tar.stderr}`);
    const dir = fs.readdirSync(tmp).find((f) => f.startsWith("skill-issue-") && fs.statSync(path.join(tmp, f)).isDirectory());
    if (!dir || !fs.existsSync(path.join(tmp, dir, "install.mjs"))) return warn(log, "the release has no skill-issue-*/install.mjs");
    const res = await act(nodePath, [path.join(tmp, dir, "install.mjs"), ...(yes ? ["--yes"] : [])], { stdio: "inherit" });
    if (res.code !== 0) return warn(log, `the skills installer failed (exit ${res.code})`);
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Logs a warning and returns false. */
function warn(/** @type {(line: string) => void} */ log, /** @type {string} */ message) {
  log(`  warning: ${message.trim()}`);
  return false;
}

// ---------------------------------------------------------------------------------------------
// Real side effects (used only when the script is run directly)
// ---------------------------------------------------------------------------------------------

/**
 * The real runner: spawns the command. Never throws; a missing program resolves with code 127.
 * @type {Runner}
 */
export function realRun(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const stdio = opts.stdio ?? "pipe";
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        stdio: stdio === "inherit" ? "inherit" : ["ignore", "pipe", "pipe"],
        shell: opts.shell ?? false,
      });
    } catch (err) {
      resolve({ code: 127, stdout: "", stderr: String(err) });
      return;
    }
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", (err) => resolve({ code: 127, stdout, stderr: stderr + String(err) }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** @type {Prompt} */
async function realPrompt(question, fallback) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`  ${question} [${fallback}]: `);
    return answer.trim() || fallback;
  } finally {
    rl.close();
  }
}

/** True when this file is the script node was asked to run (symlinks resolved, e.g. macOS /tmp). */
function isMain() {
  try {
    return process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  install({
    home: os.homedir(),
    platform: process.platform,
    argv: process.argv.slice(2),
    run: realRun,
    prompt: realPrompt,
    interactive: Boolean(process.stdin.isTTY),
    nodePath: process.execPath,
    nodeVersion: process.versions.node,
  }).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`Install failed: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    },
  );
}
