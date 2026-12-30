#!/usr/bin/env node
/**
 * Teammate installer for the bot (macOS, Linux, Windows). Node built-ins only. Names and folders
 * come from src/brand.ts.
 *
 * Usage:
 *   node <app>/scripts/install.mjs [--yes] [--dry-run] [--no-service] [--no-skills]
 *                                  [--relay <url> | --own-relay] [--home <dir>]
 *                                  [--github-app-id <id>] [--github-app-key <file.pem>]
 *   node <app>/scripts/install.mjs --uninstall [--dry-run]   undo all of it (see uninstall())
 *
 * <app> is the cloned repo (normally <worker home>/app, see brand.ts). This script finds it from its own
 * location, so it works wherever the repo was cloned.
 *
 * Steps, in order:
 *   1. Checks: Node >= 24, gh (installed when missing: a package manager, or on macOS GitHub's own
 *      build in ~/.local/bin), Claude Code installed (with Anthropic's installer when missing) and
 *      signed in, T3 Code (on macOS, downloaded into ~/Applications when missing) with a CLI that
 *      answers, optional CLIs (jira, ntn, aws). At a terminal, the sign-ins to Claude and GitHub
 *      start from here. Nothing on macOS needs admin rights (docs/adr/0009).
 *      Missing required tools stop the install. With the jira CLI,
 *      it says which profiles and projects Jira will watch (it writes no JIRA_* setting: Jira is on
 *      for every profile and project unless a kept setting narrows it).
 *   2. App dependencies: `npm install --omit=dev` in the app folder.
 *   3. Team skills (skip with --no-skills): download the latest skill-issue release (public, no login),
 *      extract it and run its install.mjs. A failure here only warns.
 *   4. Preferences: model, workspace folder, GitHub account (asked only on a terminal without
 *      --yes), and the optional GitHub App: its ID and private key, checked with GitHub. A key given
 *      with --github-app-key is copied to <worker home>/github-app.pem (owner-only).
 *   5. Env file: write <worker home>/.env (backing up an existing one first). Settings added by
 *      hand to the old file are kept. No secrets go in it; the worker creates <worker home>/key
 *      itself, and the App's key stays in its own file. Then one short agent turn through T3 (the
 *      model the worker will use) must answer, or the install stops: it catches a Claude Code that's
 *      installed but signed out, or that T3 can't see.
 *   6. Relay, with --own-relay (or when this installer set one up before): the relay on this
 *      machine, with the person's own Slack app, started before pairing (see setUpOwnRelay).
 *   7. Pairing: run `node <app>/src/index.ts --pair`, which prints "DM @<bot>: pair XXXX-XXXX"
 *      and exits 0 once paired. A failure stops the install.
 *   8. Service (skip with --no-service): launchd on macOS, a systemd user unit on Linux, a
 *      Task Scheduler logon task on Windows.
 *   9. Summary: logs, how to re-pair, how to uninstall (and the relay's admin command).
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
import net from "node:net";
import readline from "node:readline/promises";
import { Writable } from "node:stream";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { createHash, createPrivateKey, randomBytes } from "node:crypto";
import { SLUG, brand } from "../src/brand.ts";
import { GithubApp } from "../src/github/app.ts";

/** Folder of the repo this script belongs to (the parent of scripts/). */
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_MODEL = "claude-opus-5-5";
/**
 * Where the skills come from by default: the latest release of this public repo (see installSkills).
 * `--skills <owner/repo>` (or SKILLS_REPO in the settings) uses another repo whose releases are
 * built the same way, e.g. a team's fork of it.
 */
export const DEFAULT_SKILLS_REPO = "User17745/skill-issue";
/** Passed to the skills installer: leave AGENTS.md and CLAUDE.md alone, and keep a skill the person already has. */
export const SKILLS_FLAGS = ["--skills-only", "--keep-existing"];
/** A skills repo's latest release, from the API. */
export const skillsReleaseApi = (/** @type {string} */ repo) => `https://api.github.com/repos/${repo}/releases/latest`;
/** The same release's web page: it redirects to the tag, with no API rate limit (60 an hour per address). */
export const skillsReleasePage = (/** @type {string} */ repo) => `https://github.com/${repo}/releases/latest`;
/** The install guide, named when the installer can't go on without something from the person. */
export const GUIDE_URL = "https://github.com/User17745/cookie/blob/main/docs/INSTALL.md";
/** A relay address the installer accepts. */
export const RELAY_URL_RE = /^(https?|wss?):\/\/[^\s/]+/;
export const SERVICE_LABEL = `com.${SLUG}.worker`;
/** macOS: the agent that loads the worker's job again if something unloads it (#110). See watchdogPlist. */
export const WATCHDOG_LABEL = `com.${SLUG}.watchdog`;
/** How often (seconds) the watchdog looks. */
export const WATCHDOG_INTERVAL_S = 120;
export const MIN_NODE_MAJOR = 24;
/** The Windows scheduled task. */
export const TASK_NAME = SLUG;
/** The relay's services, for a machine set up with --own-relay (its own relay and worker, together). */
export const RELAY_SERVICE_LABEL = `com.${SLUG}.relay`;
export const RELAY_UNIT = `${SLUG}-relay.service`;
export const RELAY_TASK_NAME = `${SLUG}-relay`;
/** The relay's port on this machine, unless RELAY_PORT in its settings says otherwise. */
export const DEFAULT_RELAY_PORT = 8787;
/**
 * In the relay's home when this installer set that relay up. Without it, the installer leaves a
 * relay alone (one run by hand, say) and --uninstall doesn't touch it. A re-run with it updates the
 * relay too.
 */
export const RELAY_MARK = "set-up-by-installer";
/** The relay's home folder: its settings, database and mark (the same folder src/brand.ts uses). */
export const relayDir = (/** @type {string} */ home) => path.join(home, `.${SLUG}-relay`);

/** Optional CLIs the agents can use. We only detect them; we never install them. */
export const OPTIONAL_CLIS = [
  {
    name: "jira",
    what: "Jira",
    // The Homebrew formula only downloads a prebuilt binary, but Homebrew still refuses to run with
    // outdated Command Line Tools, which a non-admin can't update (#114): the release binary works then.
    hint: "CLI Toolkit for Jira (https://github.com/User17745/jira-cli-toolkit): brew install user17745/tap/jira-cli-toolkit, then jira auth login --profile <name>. If brew can't install it (outdated Command Line Tools without admin rights), put the binary for your OS from https://github.com/User17745/jira-cli-toolkit/releases/latest on your PATH as `jira` (e.g. ~/.local/bin/jira), checked against the release's SHA256SUMS; brew upgrade won't update that copy",
  },
  { name: "ntn", what: "Notion", hint: "Notion CLI: https://developers.notion.com" },
  { name: "aws", what: "AWS", hint: "https://aws.amazon.com/cli/" },
];

/**
 * Tools some of the team skills need, which the installer and `--doctor` look for once that skill
 * is installed (#115). Like OPTIONAL_CLIS, only detected, never installed. A skill missing its tool
 * fails the first time an agent uses it, often in the middle of a request.
 * Not listed: review-fix's `coderabbit` (the skill falls back to other reviewers without it), and
 * walkthrough's Chromium (Playwright downloads it on first use).
 */
export const SKILL_TOOLS = [
  { name: "ffmpeg", skills: ["say-it-aloud", "walkthrough"], hint: "macOS: brew install ffmpeg; others: https://ffmpeg.org/download.html" },
  { name: "sentry", skills: ["sentry-cli"], hint: "curl https://cli.sentry.dev/install -fsS | bash, then sentry auth login" },
];

/**
 * Whether a skill is installed where agents find it: ~/.agents/skills or ~/.claude/skills.
 * @param {string} home
 * @param {string} skill
 */
export function skillInstalled(home, skill) {
  return [".agents", ".claude"].some((dir) => fs.existsSync(path.join(home, dir, "skills", skill, "SKILL.md")));
}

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

/** GitHub's releases of gh: `latest` redirects to the tag, with no API rate limit. */
export const GH_RELEASES = "https://github.com/cli/cli/releases";
/** T3 Code's releases. `latest-mac.yml` is the list its own updater reads: file names and SHA-512 sums. */
export const T3_RELEASES = "https://github.com/pingdotgg/t3code/releases";
/** What a downloaded T3 Code must satisfy: signed by its developer (Apple team ID of T3 Tools, Inc.). */
const T3_SIGNED_BY = '=anchor apple generic and certificate leaf[subject.OU] = "ARK85ZXQ4Z"';

/** Anthropic's own Claude Code installers. Both put `claude` in ~/.local/bin. */
const CLAUDE_INSTALL = {
  unix: ["sh", ["-c", "curl -fsSL https://claude.ai/install.sh | bash"]],
  win32: ["powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://claude.ai/install.ps1 | iex"]],
};
const CLAUDE_HINT = "install it from https://claude.com/claude-code";

/** What the setup check asks the agent (no product name: see AGENTS.md, "No identity"). */
export const AGENT_CHECK_PROMPT = "Reply with just the word: pong";
/** How long the setup check waits for the agent's reply. */
const AGENT_CHECK_TIMEOUT_MS = 180_000;

// ---------------------------------------------------------------------------------------------
// Pure helpers (no side effects; covered directly by tests)
// ---------------------------------------------------------------------------------------------

/**
 * Parses command-line flags.
 * @param {string[]} argv Arguments after `node install.mjs`.
 * @returns {{ yes: boolean, dryRun: boolean, noService: boolean, noSkills: boolean, uninstall: boolean, ownRelay: boolean, relay?: string, skills?: string, invite?: string, home?: string, githubAppId?: string, githubAppKey?: string, help: boolean }}
 */
export function parseArgs(argv) {
  /** @type {{ yes: boolean, dryRun: boolean, noService: boolean, noSkills: boolean, uninstall: boolean, ownRelay: boolean, relay?: string, skills?: string, invite?: string, home?: string, githubAppId?: string, githubAppKey?: string, help: boolean }} */
  const out = { yes: false, dryRun: false, noService: false, noSkills: false, uninstall: false, ownRelay: false, help: false };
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
    else if (flag === "--uninstall") out.uninstall = true;
    else if (flag === "--own-relay") out.ownRelay = true;
    else if (flag === "--relay") {
      out.relay = value().trim();
      if (!RELAY_URL_RE.test(out.relay)) throw new Error("--relay needs the relay's address, like https://relay.example.com");
    } else if (flag === "--skills") {
      out.skills = value().trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(out.skills)) throw new Error("--skills needs a GitHub repo as owner/name, like User17745/skill-issue");
    } else if (flag === "--invite") {
      // From the admin's invite DM: pairs this machine with no code. Never written to disk.
      out.invite = value();
      if (!/^[\w-]{20,100}$/.test(out.invite)) throw new Error("--invite: that doesn't look like an invite token; copy the whole command from the invite");
    } else if (flag === "--home") out.home = value();
    else if (flag === "--github-app-id") out.githubAppId = value();
    else if (flag === "--github-app-key") out.githubAppKey = value();
    else if (flag === "--help" || flag === "-h") out.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  // Your own relay is the one this worker pairs with, so there's no other relay or invite to take.
  if (out.ownRelay && (out.relay || out.invite)) throw new Error("--own-relay sets up a relay on this machine to pair with; leave out --relay and --invite");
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
  return { ok: false, message: `Node ${version} is too old; ${brand.name} needs Node ${MIN_NODE_MAJOR} or newer` };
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
 * Where Anthropic's installer puts `claude` (it isn't always on PATH yet in this process).
 * @param {string} platform
 * @param {string} home
 */
export function claudeLocalPath(platform, home) {
  return path.join(home, ".local", "bin", platform === "win32" ? "claude.exe" : "claude");
}

/**
 * Whether `claude auth status` says it's signed in: true, false, or undefined when its output
 * can't be read (an older Claude Code; the agent check later decides).
 * @param {string} stdout
 * @returns {boolean | undefined}
 */
export function claudeSignedIn(stdout) {
  try {
    const status = JSON.parse(stdout);
    return typeof status?.loggedIn === "boolean" ? status.loggedIn : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The T3 provider and model the worker will use, worked out the way src/config.ts does it:
 * AGENT_MODEL is "model" or "provider/model"; AGENT_PROVIDER defaults to claudeAgent.
 * @param {string | undefined} model AGENT_MODEL
 * @param {string | undefined} provider AGENT_PROVIDER
 * @returns {{ provider: string, model: string }}
 */
export function agentTarget(model, provider) {
  const both = model?.includes("/") ? model : `${provider?.trim() || "claudeAgent"}/${model?.trim() || DEFAULT_MODEL}`;
  const [p = "", m = ""] = both.split("/").map((s) => s.trim());
  return { provider: p, model: m };
}

/**
 * Reads `t3 thread start --json --wait`: ok when it exited 0 with a reply and no error. Exit 2
 * means the agent stopped to ask a question; 124 means it ran out of time.
 * @param {{ code: number, stdout: string, stderr: string }} res
 * @returns {{ ok: boolean, detail: string }}
 */
export function agentCheckResult(res) {
  /** @type {{ reply?: unknown, status?: unknown, error?: unknown }} */
  let out = {};
  try {
    out = JSON.parse(res.stdout);
  } catch {
    // Not JSON: the error is on stderr.
  }
  if (res.code === 0 && !out.error && typeof out.reply === "string" && out.reply.trim()) return { ok: true, detail: "" };
  if (res.code === 124) return { ok: false, detail: "no reply within 3 minutes" };
  if (res.code === 2) return { ok: false, detail: "the agent asked a question instead of replying" };
  const why = out.error || out.status || `${res.stderr || res.stdout}`.trim().split(/\r?\n/).slice(-3).join(" ") || `exit ${res.code}`;
  return { ok: false, detail: String(why).slice(0, 500) };
}

/** Below this, T3 Code and the agent don't fit (a "2 GB" machine reports a little under 2 GiB). */
const MIN_MEMORY = 1.75 * 1024 ** 3;

/**
 * Why the agent check may have failed for lack of memory, or undefined when nothing points to it.
 * When memory runs out, the system kills the agent (or T3 Code) outright: T3 reports "terminated by
 * signal SIGKILL" (exit 137). A machine with under 2 GB of memory is a likely cause on its own.
 * @param {string} detail what the agent check said
 * @param {number} totalMem this machine's memory, in bytes
 * @returns {string | undefined}
 */
export function outOfMemoryHint(detail, totalMem) {
  const killed = /SIGKILL|signal 9\b|(exit|code|status)\D{0,8}137\b|out of memory|\boom\b|oom-kill/i.test(detail);
  const low = totalMem > 0 && totalMem < MIN_MEMORY;
  const gb = (totalMem / 1024 ** 3).toFixed(1);
  if (killed && low)
    return `The system stopped the agent, most likely for lack of memory: this machine has ${gb} GB, and T3 Code with the agent needs at least 2 GB.`;
  if (killed) return "The system stopped the agent outright (SIGKILL). That's usually running out of memory: T3 Code with the agent needs at least 2 GB.";
  if (low) return `This machine has only ${gb} GB of memory, and T3 Code with the agent needs at least 2 GB: that may be why.`;
  return undefined;
}

/**
 * The command that installs gh with the system's package manager, or undefined when there's none
 * we use. Linux uses the distro's own package (sudo asks for the password at a terminal; without
 * one, `sudo -n` fails at once instead of waiting).
 * @param {string} platform
 * @param {(name: string) => boolean} has whether a program is on PATH
 * @param {boolean} interactive
 * @returns {[string, string[]] | undefined}
 */
export function ghInstallCommand(platform, has, interactive) {
  if (platform === "darwin") return has("brew") ? ["brew", ["install", "gh"]] : undefined;
  if (platform === "win32") {
    return has("winget")
      ? ["winget", ["install", "--id", "GitHub.cli", "--exact", "--source", "winget", "--accept-package-agreements", "--accept-source-agreements"]]
      : undefined;
  }
  const sudo = interactive ? [] : ["-n"];
  // A fresh image has no package lists yet, so apt can't find gh without an update first.
  if (has("apt-get")) return ["sudo", [...sudo, "sh", "-c", "apt-get update -qq && apt-get install -y gh"]];
  if (has("dnf")) return ["sudo", [...sudo, "dnf", "install", "-y", "gh"]];
  return undefined;
}

/**
 * Quotes one argument for a Windows shell command line (needed when spawning a .cmd file).
 * Strips `"`, `%` and `!`, which cmd.exe would otherwise interpret, then wraps in double quotes.
 * @param {string} arg
 */
/**
 * How to run npm. On Windows, npm.cmd by its full path, from the folder of the Node running this:
 * started by its bare name in quotes (as commandFor does), cmd.exe gives the batch file the current
 * folder as its own (%~dp0), so it looks for npm in the app folder and fails.
 * @param {string} platform
 * @param {string} nodePath
 */
export function npmCommand(platform, nodePath) {
  if (platform !== "win32") return "npm";
  const beside = path.join(path.dirname(nodePath), "npm.cmd");
  return fs.existsSync(beside) ? beside : "npm.cmd";
}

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
 * A shell command line that runs `cmd` with WORKER_ENV_FILE set (PowerShell on Windows).
 * @param {string} platform
 * @param {string} envFile
 * @param {string} cmd
 */
export function withEnvFile(platform, envFile, cmd) {
  return platform === "win32" ? `$env:WORKER_ENV_FILE="${envFile}"; ${cmd}` : `WORKER_ENV_FILE="${envFile}" ${cmd}`;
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
 * Contents of the worker's .env. Never contains a key or token.
 * @param {{ relayUrl: string, model: string, workspace: string, t3Bin: string, skillsRepo?: string, githubAccount?: string, githubApp?: { id: string, keyFile: string }, kept?: string[] }} prefs
 *   `kept`: lines from the old file for settings the installer doesn't manage, carried over as they were.
 */
export function envFileContent(prefs) {
  return [
    "# Written by scripts/install.mjs. Re-run the installer to change these.",
    `RELAY_URL=${envValue(prefs.relayUrl)}`,
    `AGENT_MODEL=${envValue(prefs.model)}`,
    `WORKER_WORKSPACE=${envValue(prefs.workspace)}`,
    `T3_BIN=${envValue(prefs.t3Bin)}`,
    // Where the skills come from, when it isn't the default (so an update gets the same ones).
    ...(prefs.skillsRepo && prefs.skillsRepo !== DEFAULT_SKILLS_REPO ? [`SKILLS_REPO=${prefs.skillsRepo}`] : []),
    // The gh login the worker uses on GitHub. Change it here, or re-run the installer.
    ...(prefs.githubAccount ? [`GITHUB_ACCOUNT=${prefs.githubAccount}`] : []),
    // Cookie's GitHub App, so its posts show as the App (docs/GITHUB.md, "Posting as Cookie").
    ...(prefs.githubApp ? [`GITHUB_APP_ID=${prefs.githubApp.id}`, `GITHUB_APP_KEY_FILE=${envValue(prefs.githubApp.keyFile)}`] : []),
    ...(prefs.kept?.length ? ["", "# Kept from the previous file:", ...prefs.kept] : []),
    "",
  ].join("\n");
}

/** Settings the installer writes itself; every other setting in an old file is kept. */
export const MANAGED_SETTINGS = [
  "RELAY_URL",
  "AGENT_MODEL",
  "WORKER_WORKSPACE",
  "T3_BIN",
  "SKILLS_REPO",
  "GITHUB_ACCOUNT",
  "GITHUB_APP_ID",
  "GITHUB_APP_KEY_FILE",
];

/**
 * The setting lines of an existing env file that the installer doesn't manage (JIRA_*,
 * GITHUB_AUTO_REVIEW, tuning, …), as written, so re-running the installer keeps them.
 * @param {string} envFile
 * @returns {string[]}
 */
export function keptSettings(envFile) {
  if (!fs.existsSync(envFile)) return [];
  return fs
    .readFileSync(envFile, "utf8")
    .split(/\r?\n/)
    .filter((line) => {
      const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
      return !!key && !MANAGED_SETTINGS.includes(key);
    });
}

/**
 * The account gh is signed in with as the active one, from `gh auth status --active` output
 * ("Logged in to github.com account octocat (keyring)").
 * @param {string} output
 * @returns {string | undefined}
 */
export function activeGhAccount(output) {
  return /account ([A-Za-z0-9-]+)/.exec(output)?.[1];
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
 * What runs as each service: the worker, or the relay of a machine set up with --own-relay. Each
 * reads its own settings file, named by its env variable.
 * @param {"worker" | "relay"} role
 * @param {string} appDir
 * @param {string} home
 */
export function serviceRole(role, appDir, home) {
  return role === "relay"
    ? {
        label: RELAY_SERVICE_LABEL,
        script: path.join(appDir, "src", "relay", "main.ts"),
        args: ["start"],
        envVar: "RELAY_ENV_FILE",
        envFile: path.join(relayDir(home), ".env"),
        logName: `${SLUG}-relay`,
        what: `${brand.name} relay`,
      }
    : {
        label: SERVICE_LABEL,
        script: path.join(appDir, "src", "index.ts"),
        args: [],
        envVar: "WORKER_ENV_FILE",
        envFile: path.join(home, `.${SLUG}`, ".env"),
        logName: SLUG,
        what: `${brand.name} worker`,
      };
}

/**
 * launchd plist for macOS.
 * @param {{ nodePath: string, appDir: string, home: string, role?: "worker" | "relay" }} opts
 */
export function launchdPlist({ nodePath, appDir, home, role = "worker" }) {
  const r = serviceRole(role, appDir, home);
  const log = path.join(home, "Library", "Logs", `${r.logName}.log`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${r.label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(r.script)}</string>
${r.args.map((a) => `    <string>${xml(a)}</string>\n`).join("")}  </array>
  <key>WorkingDirectory</key>
  <string>${xml(appDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>${r.envVar}</key>
    <string>${xml(r.envFile)}</string>
    <key>PATH</key>
    <string>${xml(servicePath(nodePath, home))}</string>
    <key>T3CODE_TELEMETRY_ENABLED</key>
    <string>false</string>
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
  <!-- Standard, not Background: macOS starves Background jobs of CPU and network when the Mac is busy, which drops the worker off the relay. -->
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

/** Single-quotes a string for /bin/sh. */
function shQuote(/** @type {string} */ s) {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * macOS: a second LaunchAgent that, every WATCHDOG_INTERVAL_S, loads the worker's job again when
 * something has unloaded it while its plist is still installed (#110: the job was gone after a
 * sleep, and KeepAlive can't help a job launchd no longer has). It never touches a loaded job, so
 * a worker that stopped on purpose (refusal.ts) stays stopped. To stop the worker for good, unload
 * and disable it (`launchctl disable`): launchd won't load a disabled job, so the watchdog can't
 * either. Uninstalling removes the worker's plist, and the watchdog then does nothing.
 * @param {{ home: string }} opts
 */
export function watchdogPlist({ home }) {
  const worker = path.join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
  const log = path.join(home, "Library", "Logs", `${SLUG}.log`);
  const script = [
    `p=${shQuote(worker)}`,
    `d="gui/$(id -u)"`,
    `[ -f "$p" ] || exit 0`,
    `launchctl print "$d/${SERVICE_LABEL}" >/dev/null 2>&1 && exit 0`,
    `launchctl bootstrap "$d" "$p" 2>/dev/null && echo "$(date '+%Y-%m-%d %H:%M:%S') ${brand.tag} watchdog: ${SERVICE_LABEL} wasn't loaded; loaded it again"`,
    `exit 0`,
  ].join("; ");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${WATCHDOG_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xml(script)}</string>
  </array>
  <key>StartInterval</key>
  <integer>${WATCHDOG_INTERVAL_S}</integer>
  <key>ProcessType</key>
  <string>Background</string>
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
 * @param {{ nodePath: string, appDir: string, home: string, role?: "worker" | "relay" }} opts
 */
export function systemdUnit({ nodePath, appDir, home, role = "worker" }) {
  const r = serviceRole(role, appDir, home);
  // WorkingDirectory is not unquoted by systemd, so only ExecStart and Environment are quoted.
  const q = (/** @type {string} */ s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return `[Unit]
Description=${r.what}
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${appDir}
ExecStart=${[nodePath, r.script, ...r.args].map(q).join(" ")}
Environment=${q(`${r.envVar}=${r.envFile}`)}
Environment=${q(`PATH=${servicePath(nodePath, home)}`)}
Environment="T3CODE_TELEMETRY_ENABLED=false"
Restart=on-failure
RestartSec=30
# The worker exits 143 on SIGTERM (so launchd restarts it after a stray one); here that's a clean stop.
SuccessExitStatus=143

[Install]
WantedBy=default.target
`;
}

/**
 * Windows launcher script that Task Scheduler runs at logon. The worker logs to <worker home>/worker.log,
 * the relay to <relay home>/relay.log.
 *
 * The worker's launcher starts it again itself when it exits with code 3 (the relay refused it, and
 * its next run waits before connecting: src/worker/refusal.ts), after 30 seconds, as launchd and
 * systemd do. Task Scheduler's RestartOnFailure may not count an exit code as a failure, so it isn't
 * relied on for that. Any other exit ends the launcher. (`ping` waits: `timeout` needs a console.)
 * @param {{ nodePath: string, appDir: string, home: string, role?: "worker" | "relay" }} opts
 */
export function windowsCmd({ nodePath, appDir, home, role = "worker" }) {
  const r = serviceRole(role, appDir, home);
  const logFile = role === "relay" ? path.join(relayDir(home), "relay.log") : path.join(home, `.${SLUG}`, "worker.log");
  const run = `${[nodePath, r.script, ...r.args].map((a) => `"${a}"`).join(" ")} >> "${logFile}" 2>&1`;
  return [
    "@echo off",
    `rem Written by scripts/install.mjs. Started by the "${role === "relay" ? RELAY_TASK_NAME : TASK_NAME}" scheduled task.`,
    `set "${r.envVar}=${r.envFile}"`,
    'set "T3CODE_TELEMETRY_ENABLED=false"',
    `cd /d "${appDir}"`,
    ...(role === "relay"
      ? [run]
      : [
          ":run",
          run,
          "rem Code 3: refused by the relay. Start again after 30 s; the worker waits more itself.",
          "if %errorlevel% neq 3 goto :eof",
          "ping -n 31 127.0.0.1 >nul",
          "goto run",
        ]),
    "",
  ].join("\r\n");
}

/** The line that turns T3 Code's telemetry off, and the marker around the block the installer adds. */
export const T3_TELEMETRY_OFF = "export T3CODE_TELEMETRY_ENABLED=false";
const TELEMETRY_MARK = `# Added by the ${brand.name} installer: T3 Code sends no usage telemetry. Delete this block to undo.`;

/**
 * The shell profile the T3 Code desktop app reads its environment from (it reads
 * T3CODE_TELEMETRY_ENABLED from your login shell), or undefined for a shell we don't write to.
 * @param {string} shell $SHELL
 * @param {string} home
 * @param {(p: string) => boolean} exists
 */
export function shellProfile(shell, home, exists = fs.existsSync) {
  const name = path.basename(shell || "");
  if (name === "zsh") return path.join(home, ".zshenv");
  if (name === "bash") {
    for (const f of [".bash_profile", ".bash_login"]) if (exists(path.join(home, f))) return path.join(home, f);
    return path.join(home, ".profile");
  }
  if (name === "sh" || name === "dash" || name === "ksh") return path.join(home, ".profile");
  return undefined;
}

/**
 * The profile with the telemetry block appended, or undefined when it already sets
 * T3CODE_TELEMETRY_ENABLED (to anything: the person's own choice stays).
 * @param {string} content
 */
export function withT3TelemetryOff(content) {
  if (/^\s*(export\s+)?T3CODE_TELEMETRY_ENABLED=/m.test(content)) return undefined;
  return `${content}${content && !content.endsWith("\n") ? "\n" : ""}\n${TELEMETRY_MARK}\n${T3_TELEMETRY_OFF}\n`;
}

/**
 * The Windows scheduled task, as Task Scheduler XML. Written out instead of `schtasks /SC ONLOGON`

/** The line that puts ~/.local/bin on PATH, and the marker around the block the installer adds. */
const LOCAL_BIN_ON_PATH = 'export PATH="$HOME/.local/bin:$PATH"';
const LOCAL_BIN_MARK = `# Added by the ${brand.name} installer: finds the tools it put in ~/.local/bin. Delete this block to undo.`;

/**
 * The startup file that decides PATH on macOS, or undefined for a shell we don't write to. For zsh
 * it's .zprofile, not .zshenv: macOS re-sorts PATH in between (/etc/zprofile), which would put
 * Apple's stand-in for git (/usr/bin/git) back in front of ours.
 * @param {string} shell $SHELL
 * @param {string} home
 */
export function pathProfile(shell, home) {
  return path.basename(shell || "") === "zsh" ? path.join(home, ".zprofile") : shellProfile(shell, home);
}

/**
 * The profile with ~/.local/bin put first on PATH, or undefined when a line already does that. One
 * that adds it at the end doesn't count: Apple's stand-in for git would still come first.
 * @param {string} content
 */
export function withLocalBinOnPath(content) {
  if (/^[^#\n]*\bPATH=["']?[^:"'\n]*\.local\/bin["']?:/m.test(content)) return undefined;
  return `${content}${content && !content.endsWith("\n") ? "\n" : ""}\n${LOCAL_BIN_MARK}\n${LOCAL_BIN_ON_PATH}\n`;
}

/**
 * The T3 Code download for this Mac, from latest-mac.yml: its version, file and SHA-512 (base64).
 * Undefined when the list doesn't read as expected.
 * @param {string} yml
 * @param {string} arch process.arch: arm64 or x64
 */
export function t3MacDownload(yml, arch) {
  const version = /^version: '?(\d+\.\d+\.\d+[\w.-]*)'?\s*$/m.exec(yml)?.[1];
  const file = new RegExp(`url: ([\\w.-]+-${arch}\\.zip)\\s+sha512: ([A-Za-z0-9+/=]+)`).exec(yml);
  return version && file ? { version, name: /** @type {string} */ (file[1]), sha512: /** @type {string} */ (file[2]) } : undefined;
}

/** In the worker's home when this installer set T3CODE_TELEMETRY_ENABLED for the user on Windows. */
export const TELEMETRY_SET_MARK = "t3-telemetry-set";

/**
 * The Windows scheduled task, as Task Scheduler XML. Written out instead of `schtasks /SC ONLOGON`
 * because that one keeps Windows' defaults, which suit short jobs, not a worker: it won't start on
 * battery, stops when the laptop goes on battery, and is ended after 72 hours. Here it starts at
 * this user's logon, as this user, without admin rights; runs on battery with no time limit;
 * restarts after a failure; and never runs twice.
 * @param {{ launcher: string, user?: string, what?: string }} o `user`: DOMAIN\name (left out, any user's logon);
 *   `what`: the description (default: the worker)
 */
export function windowsTaskXml({ launcher, user, what = `${brand.name} worker` }) {
  const esc = (/** @type {string} */ s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const userId = user ? `<UserId>${esc(user)}</UserId>` : "";
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `  <RegistrationInfo><Description>${esc(what)} (written by scripts/install.mjs)</Description></RegistrationInfo>`,
    `  <Triggers><LogonTrigger><Enabled>true</Enabled>${userId}</LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author">${userId}<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <Enabled>true</Enabled>",
    "  </Settings>",
    `  <Actions Context="Author"><Exec><Command>"${esc(launcher)}"</Command></Exec></Actions>`,
    "</Task>",
    "",
  ].join("\r\n");
}

/**
 * Where the service file lives and where it logs, per OS.
 * @param {string} platform
 * @param {string} home
 * @param {"worker" | "relay"} role
 */
export function servicePaths(platform, home, role = "worker") {
  if (role === "relay") {
    if (platform === "darwin")
      return {
        file: path.join(home, "Library", "LaunchAgents", `${RELAY_SERVICE_LABEL}.plist`),
        log: path.join(home, "Library", "Logs", `${SLUG}-relay.log`),
      };
    if (platform === "win32") return { file: path.join(relayDir(home), `${SLUG}-relay.cmd`), log: path.join(relayDir(home), "relay.log") };
    return { file: path.join(home, ".config", "systemd", "user", RELAY_UNIT), log: `journalctl --user -u ${SLUG}-relay -f` };
  }
  if (platform === "darwin") {
    return {
      file: path.join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
      log: path.join(home, "Library", "Logs", `${SLUG}.log`),
    };
  }
  if (platform === "win32") {
    return { file: path.join(home, `.${SLUG}`, `${SLUG}-worker.cmd`), log: path.join(home, `.${SLUG}`, "worker.log") };
  }
  return { file: path.join(home, ".config", "systemd", "user", `${SLUG}.service`), log: `journalctl --user -u ${SLUG} -f` };
}

// ---------------------------------------------------------------------------------------------
// The installer
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{ code: number, stdout: string, stderr: string }} RunResult
 * @typedef {{ cwd?: string, env?: Record<string, string>, stdio?: "pipe" | "inherit", shell?: boolean, timeoutMs?: number }} RunOptions
 *   `timeoutMs`: stop the command after this long; it then resolves with code 124.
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
 *   shell?: string,
 *   interactive?: boolean,
 *   fetch?: ConstructorParameters<typeof GithubApp>[2],
 *   sleep?: (ms: number) => Promise<void>,
 *   secret?: (question: string) => Promise<string>,
 *   portFree?: (port: number) => Promise<boolean>,
 *   totalMem?: number,
 *   arch?: string,
 *   systemApps?: string,
 * }} opts
 *   `arch`: this machine's CPU (default process.arch). `systemApps`: macOS's shared Applications folder.
 *   `secret`: asks a question without showing what's typed (the relay's tokens, --own-relay).
 *   `totalMem`: this machine's memory in bytes (default os.totalmem()), for the out-of-memory hint.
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
  const workerDir = path.join(home, `.${SLUG}`);
  const envFile = path.join(workerDir, ".env");
  const npm = npmCommand(platform, nodePath);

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
  /** Asks a question when someone's at a terminal and --yes wasn't given; else false. */
  const ask = !args.yes && (opts.interactive ?? false) && opts.prompt;
  const sleep = opts.sleep ?? ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
  /** Finds a program on PATH (read-only, so it also runs in dry-run). */
  const onPath = async (/** @type {string} */ name) => (await whereIs(name)) !== undefined;
  /** The full path of a program on PATH, or undefined (read-only, so it also runs in dry-run). */
  async function whereIs(/** @type {string} */ name) {
    const res = await run(platform === "win32" ? "where" : "which", [name], { stdio: "pipe" });
    if (res.code !== 0) return undefined;
    // `where` lists every match; the first is the one the shell would run. Fall back to the bare
    // name when the runner gives no output.
    return (
      String(res.stdout ?? "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) ?? name
    );
  }

  if (args.help) {
    log("Usage: node scripts/install.mjs [--yes] [--dry-run] [--no-service] [--no-skills] [--relay <url>] [--home <dir>] [--invite <token>]");
    log("       node scripts/install.mjs --own-relay [...]   your own relay and worker on this machine (needs your Slack app)");
    log("       node scripts/install.mjs --uninstall [--dry-run]");
    log("                                [--github-app-id <id>] [--github-app-key <file.pem>]");
    return 0;
  }

  if (args.uninstall) return uninstall({ platform, home, uid: opts.uid, dry, exec, act, log, sleep });

  log(`${brand.name} installer${dry ? " (dry run: nothing will be written)" : ""}`);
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

  /** @type {string | undefined} */
  let ghActive;
  let ghSignedIn = false;
  // gh is only needed for GitHub issues and PRs (the worker idles that part without it), so
  // it's a warning: Slack and Jira work, and re-running the installer later turns GitHub on.
  // A missing gh is installed when a package manager can; signing in needs the person.
  let ghInstalled = false;
  const shell = opts.shell ?? process.env.SHELL ?? "";
  let localBinDone = false;
  /**
   * macOS, once something of ours is in ~/.local/bin: your shell and T3 Code need that folder on
   * PATH. Done as soon as the tool is there, so stopping at a sign-in doesn't leave it half set up.
   */
  const useLocalBin = () => {
    if (!localBinDone) putLocalBinOnPath({ home, shell, dry, log });
    localBinDone = true;
  };
  if (platform === "darwin" && ownMacGit(home, workerDir)) useLocalBin();
  const fetchFile = retryFetch(/** @type {typeof globalThis.fetch} */ (opts.fetch ?? globalThis.fetch), sleep);
  const arch = opts.arch ?? process.arch;
  if (!(await onPath("gh"))) {
    const has = new Set();
    for (const pm of ["brew", "winget", "apt-get", "dnf"]) if (await onPath(pm)) has.add(pm);
    // sudo may ask for a password only when questions are allowed (a terminal, no --yes).
    const cmd = ghInstallCommand(platform, (n) => has.has(n), Boolean(ask));
    if (cmd) {
      log("  gh (GitHub CLI) is missing: installing it");
      const res = await act(cmd[0], cmd[1], { stdio: "inherit" });
      if (res.code !== 0) log(`  warning: installing gh failed (exit ${res.code})`);
      else ghInstalled = true;
    }
    // A Mac without Homebrew, or where it can't install (no admin rights): GitHub's own build.
    if (platform === "darwin" && !ghInstalled) {
      log("  gh (GitHub CLI) is missing: downloading it into ~/.local/bin");
      ghInstalled = await installGhMac({ home, arch, dry, act, log, fetch: fetchFile });
      if (ghInstalled) useLocalBin();
    }
  }
  const ghFound = await onPath("gh");
  let ghStatus = ghFound ? (await exec("gh", ["auth", "status"], { stdio: "pipe" })).code : 1;
  // Offered when gh is new here or this is the first install, so an update doesn't ask each time.
  if (ghFound && ghStatus !== 0 && ask && (ghInstalled || !fs.existsSync(envFile))) {
    if (/^y/i.test(await ask("Sign in to GitHub now, for issues and PRs? It opens your browser (y/n)", "y"))) {
      // Over https, gh also becomes git's login for GitHub, so agents can push.
      await act("gh", ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], { stdio: "inherit" });
      ghStatus = (await exec("gh", ["auth", "status"], { stdio: "pipe" })).code;
    }
  }
  if (!ghFound && ghInstalled) {
    // winget's install folder isn't on this window's PATH yet.
    rows.push({ name: "gh (GitHub)", status: "installed", note: "open a new terminal, run: gh auth login" });
    warnings.push("gh was installed but this terminal can't see it yet, so GitHub is off. Open a new terminal, run gh auth login, then run the install again.");
  } else if (!ghFound) {
    rows.push({ name: "gh (GitHub)", status: "missing", note: hint(GH_HINT) });
    warnings.push(`GitHub CLI (gh) not found, so GitHub issues and PRs are off. Get it: ${hint(GH_HINT)}`);
  } else if (ghStatus !== 0) {
    rows.push({ name: "gh (GitHub)", status: "signed out", note: "run: gh auth login" });
    warnings.push("gh is not signed in, so GitHub issues and PRs are off. Run: gh auth login");
  } else {
    rows.push({ name: "gh (GitHub)", status: "found", note: "signed in" });
    ghSignedIn = true;
    // gh prints the status on stdout or stderr depending on its version.
    const active = await exec("gh", ["auth", "status", "--active", "--hostname", "github.com"], { stdio: "pipe" });
    ghActive = active.code === 0 ? activeGhAccount(`${active.stdout}\n${active.stderr}`) : undefined;
    // Older gh has no --active (Ubuntu 24.04's gh 2.45 package doesn't): ask GitHub instead.
    if (!ghActive) {
      const user = await exec("gh", ["api", "user", "--jq", ".login"], { stdio: "pipe" });
      const login = user.code === 0 ? String(user.stdout).trim() : "";
      if (/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login)) ghActive = login;
    }
  }

  // Claude Code: T3 runs it to do the work, on every OS. Installed with Anthropic's installer when
  // missing; signing in needs the person.
  const localClaude = claudeLocalPath(platform, home);
  const findClaude = async () => (await whereIs("claude")) ?? (fs.existsSync(localClaude) ? localClaude : undefined);
  let claudeBin = await findClaude();
  if (!claudeBin) {
    log("  Claude Code is missing: installing it with Anthropic's installer");
    const [cmd, cmdArgs] = platform === "win32" ? CLAUDE_INSTALL.win32 : CLAUDE_INSTALL.unix;
    const res = await act(/** @type {string} */ (cmd), /** @type {string[]} */ (cmdArgs), { stdio: "pipe" });
    if (res.code !== 0) log(`  warning: installing Claude Code failed (exit ${res.code}). ${res.stderr}`.trim());
    else if (platform === "darwin") useLocalBin();
    claudeBin = await findClaude();
  }
  if (!claudeBin) {
    rows.push({ name: "Claude Code", status: "missing", note: CLAUDE_HINT });
    problems.push(`Claude Code not found: ${CLAUDE_HINT}`);
  } else {
    const claude = claudeBin;
    const checkSignIn = async () => claudeSignedIn((await exec(claude, ["auth", "status"], { stdio: "pipe" })).stdout);
    let signedIn = await checkSignIn();
    if (signedIn === false && ask) {
      log("  Claude Code isn't signed in. Opening your browser: sign in with your own Claude account");
      await act(claude, ["auth", "login"], { stdio: "inherit" });
      if (!dry) signedIn = await checkSignIn();
    }
    if (signedIn === false) {
      rows.push({ name: "Claude Code", status: "signed out", note: "run: claude (once, to sign in)" });
      problems.push("Claude Code isn't signed in. Run `claude` once and sign in");
    } else {
      rows.push({ name: "Claude Code", status: "found", note: signedIn ? "signed in" : "couldn't tell if it's signed in; the agent check below will" });
    }
  }

  // The desktop app writes its launcher to ~/.t3/bin; without the app (e.g. a Linux server running
  // `t3 serve`), the `t3` CLI from npm is on PATH instead.
  const appT3 = t3Path(platform, home);
  const ownT3 = path.join(workerDir, "t3", "bin", "t3");
  let t3Bin = fs.existsSync(appT3) ? appT3 : fs.existsSync(ownT3) ? ownT3 : ((await whereIs("t3")) ?? appT3);
  let t3Missing = t3Bin === appT3 && !fs.existsSync(appT3);
  /** T3 Code wasn't on this machine when the install started: it's being set up now, so telemetry goes off (macOS, Windows). */
  const t3New = t3Missing;
  /** `t3 thread list` answers (a fresh T3 with no project for this folder says so, and that's fine). */
  const t3Up = async () => {
    const list = await exec(t3Bin, ["thread", "list", "--json"], { stdio: "pipe" });
    return list.code === 0 || /No T3 Code project matches/i.test(`${list.stdout}\n${list.stderr}`);
  };
  // Linux has no desktop app to install: set up the T3 CLI and a background `t3 serve` of our own,
  // with telemetry off in that service, keeping whatever is already there.
  // A T3 service written by an older installer gets rewritten, to turn its telemetry off.
  const ownT3Unit = path.join(home, ".config", "systemd", "user", T3_SERVICE);
  const t3UnitOld = platform === "linux" && fs.existsSync(ownT3Unit) && !fs.readFileSync(ownT3Unit, "utf8").includes("T3CODE_TELEMETRY_ENABLED");
  if (platform === "linux" && (t3Missing || t3UnitOld || !(await t3Up()))) {
    log(
      t3UnitOld && !t3Missing
        ? "  Updating the T3 Code service this installer set up (telemetry off)"
        : "  T3 Code isn't set up: installing what's missing and running it in the background",
    );
    const t3 = await setUpT3Linux({ t3Bin: t3Missing ? undefined : t3Bin, home, workerDir, nodePath, npm, dry, act, exec, log, write, sleep });
    if (t3) [t3Bin, t3Missing] = [t3, false];
  }
  let t3TelemetrySet = false;
  /** The T3 Code app on this Mac, when the installer found or downloaded it. */
  let t3App;
  if (t3Missing && platform === "darwin") {
    const app = await getT3Mac({ home, workerDir, systemApps: opts.systemApps ?? "/Applications", arch, dry, act, log, fetch: fetchFile });
    if (app) {
      t3App = app;
      // Its usage telemetry goes off before it first opens. In a shell whose startup file we don't
      // write to, the person does that first, then opens it.
      const telemetryOff = await turnOffT3Telemetry({ platform, home, workerDir, shell, dry, act, log, running: false });
      t3TelemetrySet = true;
      if (telemetryOff) await act("open", [app], { stdio: "pipe" });
      else log(`  Then open T3 Code yourself: ${app}`);
      if (telemetryOff || ask) log("  waiting for T3 Code to start");
      const wait = telemetryOff ? 120 : ask ? 900 : 0;
      for (let i = 0; i < wait && !dry && !fs.existsSync(appT3); i++) await sleep(1000);
      if (dry || fs.existsSync(appT3)) [t3Bin, t3Missing] = [appT3, false];
      // The launcher is written a little before T3 Code answers.
      for (let i = 0; i < 60 && !dry && !t3Missing && !(await t3Up()); i++) await sleep(1000);
      if (t3Missing) log(`  warning: T3 Code didn't start. Open it yourself: ${app}`);
    }
  }
  // Windows, or a Mac where that failed: open its page and wait for it when someone's there.
  if (t3Missing && !t3App && platform !== "linux" && ask) {
    log(`  T3 Code isn't installed. Opening https://t3.codes: install it, open it once and sign in to Claude.`);
    if (!dry)
      await exec(platform === "darwin" ? "open" : "cmd", platform === "darwin" ? ["https://t3.codes"] : ["/c", "start", "https://t3.codes"], { stdio: "pipe" });
    log("  Waiting for T3 Code to be installed (press Ctrl+C to stop)…");
    for (let i = 0; i < 900 && !dry && !fs.existsSync(appT3); i++) await sleep(1000);
    if (fs.existsSync(appT3)) [t3Bin, t3Missing] = [appT3, false];
  }
  if (t3Missing) {
    rows.push({ name: "T3 Code CLI", status: "missing", note: T3_HINT });
    problems.push(`T3 Code CLI not found at ${appT3} or on PATH: ${T3_HINT}`);
  } else {
    // A running T3 with no project for the current folder (normal on a fresh install) still fails
    // `thread list`, with "No T3 Code project matches"; the worker adds its project itself.
    if (await t3Up()) {
      rows.push({ name: "T3 Code CLI", status: "found", note: t3Bin });
    } else {
      rows.push({ name: "T3 Code CLI", status: "found", note: "`t3 thread list` failed: is T3 Code open and signed in?" });
      warnings.push(
        "`t3 thread list --json` failed. Open T3 Code (the desktop app, or `t3 serve` on a server) and sign in to Claude, or the worker can't start agents.",
      );
    }
  }

  for (const cli of OPTIONAL_CLIS) {
    const found = await onPath(cli.name);
    rows.push({ name: `${cli.name} (${cli.what}, optional)`, status: found ? "found" : "missing", note: found ? "" : cli.hint });
    if (!found) warnings.push(`${cli.name} (${cli.what}) not found; agents won't be able to use it. ${cli.hint}`);
  }

  // Jira needs no settings: it watches every profile the jira CLI has, every project, unless a
  // JIRA_* setting kept from the old file narrows it or turns it off (`jira profile list` reads no secrets).
  /** @type {string | undefined} */
  let jiraLine;
  if (rows.some((r) => r.name.startsWith("jira ") && r.status === "found")) {
    const listed = await exec("jira", ["profile", "list", "--json", "--no-input"], { stdio: "pipe" });
    jiraLine = jiraSummary(listed.code === 0 ? listed.stdout : "", {
      off: currentSetting(envFile, "JIRA"),
      profiles: currentSetting(envFile, "JIRA_PROFILE"),
      projects: currentSetting(envFile, "JIRA_PROJECTS"),
    });
  } else jiraLine = "Jira: off (no jira CLI)";

  const width = Math.max(...rows.map((r) => r.name.length));
  for (const r of rows) log(`  ${r.name.padEnd(width)}  ${r.status.padEnd(10)}  ${r.note}`);
  for (const w of warnings) log(`  warning: ${w}`);
  log(`  ${jiraLine}`);
  // Your own relay (--own-relay): set up by this installer, so a re-run (an update) keeps it, and
  // the worker pairs with it on this machine. A relay this installer didn't set up is left alone.
  const relayHome = relayDir(home);
  const relayMarked = fs.existsSync(path.join(relayHome, RELAY_MARK));
  // A relay that has run has a database. One set up but never started (its values never filled
  // in) gives way to --relay: the person chose a team's relay instead.
  const relayRan = fs.existsSync(path.join(relayHome, "relay.db"));
  const ownRelay = args.ownRelay || (relayMarked && !args.relay);
  if (relayMarked && relayRan && args.relay)
    problems.push(
      `this machine runs its own relay (set up by this installer), so it can't pair with ${args.relay} too. To switch, uninstall first (that removes this machine's relay and worker), then install with --relay.`,
    );
  if (args.ownRelay && !relayMarked) {
    // A relay this installer didn't set up: its database or service file here, or a service by the
    // relay's name that the service manager already knows (per user, wherever its files are).
    const theirs = [servicePaths(platform, home, "relay").file, path.join(relayHome, "relay.db")].filter((p) => fs.existsSync(p));
    const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
    const [known, name] =
      platform === "darwin"
        ? [await exec("launchctl", ["print", `gui/${uid}/${RELAY_SERVICE_LABEL}`], { stdio: "pipe" }), RELAY_SERVICE_LABEL]
        : platform === "win32"
          ? [await exec("schtasks", ["/Query", "/TN", RELAY_TASK_NAME], { stdio: "pipe" }), `the "${RELAY_TASK_NAME}" scheduled task`]
          : [await exec("systemctl", ["--user", "cat", RELAY_UNIT], { stdio: "pipe" }), RELAY_UNIT];
    if (known.code === 0) theirs.push(name);
    if (theirs.length)
      problems.push(
        `a relay this installer didn't set up is already here (${theirs.join(", ")}). To pair with it, leave out --own-relay and add --relay <its address>; to replace it, stop it and move it away first.`,
      );
  }
  const ownRelayUrl = `ws://127.0.0.1:${Number(currentSetting(path.join(relayHome, ".env"), "RELAY_PORT")) || DEFAULT_RELAY_PORT}`;
  // The relay this worker pairs with: your own, else from --relay (an invite carries it), else the
  // one already set. There's no default: an invite or the admin gives it.
  const knownRelay = ownRelay ? ownRelayUrl : (args.relay ?? currentSetting(envFile, "RELAY_URL"));
  if (!knownRelay && !ask) {
    problems.push(
      `which relay to pair with. Run the command from your invite as it is, or add --relay <address> (your admin has it). Setting ${brand.name} up for yourself? Add --own-relay. See ${GUIDE_URL}`,
    );
  }
  if (problems.length > 0) {
    for (const p of problems) log(`  missing: ${p}`);
    if (!dry) {
      log("\nFix the items above, then run the installer again.");
      return 1;
    }
    log("  [dry-run] a real run would stop here; showing the rest of the plan anyway.");
  }

  // Your own relay's values come first: a missing or wrong one stops here, before anything is
  // installed or the worker's settings change.
  /** @type {{ port: number } | undefined} */
  let ownRelayPrep;
  if (ownRelay) {
    log("\nYour relay's Slack app (--own-relay)");
    ownRelayPrep = await prepareOwnRelay({
      home,
      platform,
      appDir,
      dry,
      log,
      secret: !args.yes && (opts.interactive ?? false) && opts.secret,
      fetch: /** @type {typeof globalThis.fetch} */ (opts.fetch ?? globalThis.fetch),
    });
    if (!ownRelayPrep) return 1;
  }

  // 2. App dependencies -------------------------------------------------------------------------
  log(`\n2. Installing ${brand.name}'s dependencies`);
  const deps = await act(npm, ["install", "--omit=dev"], { cwd: appDir, stdio: "inherit" });
  if (deps.code !== 0) {
    log(`npm install failed (exit ${deps.code}). Fix the error above and run the installer again.`);
    return 1;
  }

  // 3. Skills -----------------------------------------------------------------------------------
  const skillsRepo = args.skills ?? currentSetting(envFile, "SKILLS_REPO") ?? DEFAULT_SKILLS_REPO;
  if (args.noSkills) {
    log("\n3. Team skills: skipped (--no-skills)");
  } else {
    log(`\n3. Installing the skills (latest ${skillsRepo} release)`);
    const ok = await installSkills({
      repo: skillsRepo,
      dry,
      act,
      log,
      yes: args.yes,
      nodePath,
      fetch: /** @type {typeof globalThis.fetch} */ (opts.fetch ?? globalThis.fetch),
    });
    if (!ok) log("  warning: team skills were not installed. Re-run the installer later, or use --no-skills.");
  }
  // Tools the installed skills need (none to look for when no skill that needs one is installed).
  for (const tool of SKILL_TOOLS) {
    const users = tool.skills.filter((s) => skillInstalled(home, s));
    if (users.length && !(await onPath(tool.name)))
      log(`  warning: ${tool.name} not found, which the ${users.join(" and ")} skill${users.length > 1 ? "s need" : " needs"}. ${tool.hint}`);
  }

  // 4. Preferences ------------------------------------------------------------------------------
  log("\n4. Preferences");
  // Re-running (which is how people update) keeps the relay and model already set.
  let relayUrl = knownRelay ?? "";
  for (let tries = 0; !relayUrl && ask && tries < 3; tries++) {
    const answer = (await ask("Your relay's address (from your admin, e.g. https://relay.example.com)", "")).trim();
    if (RELAY_URL_RE.test(answer)) relayUrl = answer;
    else log("  That isn't an address like https://relay.example.com; ask your admin for it.");
  }
  if (!relayUrl) {
    log(`\nNo relay address, so there's nothing to pair with. Run the command from your invite, or add --relay <address>. See ${GUIDE_URL}`);
    return 1;
  }
  // The only question is the workspace folder, and only on a first install: the model and GitHub
  // account have good defaults (change them in the .env), and an update asks nothing.
  const model = currentSetting(envFile, "AGENT_MODEL") ?? DEFAULT_MODEL;
  // Re-running keeps the workspace already set; a new install defaults to one in the worker home.
  // (A dry run doesn't move an old install, so its settings are still in the old home.)
  const setWorkspace = currentWorkspace(envFile);
  const defaultWorkspace = setWorkspace ?? `~/.${SLUG}/workspace`;
  const workspaceRaw =
    (ask && !setWorkspace ? await ask("Workspace folder (where your repos are)", defaultWorkspace) : defaultWorkspace).trim() || defaultWorkspace;
  const workspace = expandHome(workspaceRaw, home);
  // Re-running keeps an account already set (the owner may have changed it); else gh's active one.
  const accountRaw = (currentSetting(envFile, "GITHUB_ACCOUNT") ?? ghActive ?? "").trim();
  const githubAccount = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(accountRaw) ? accountRaw : undefined;
  log(`  relay:     ${relayUrl}`);
  log(`  model:     ${model}`);
  log(`  workspace: ${workspace}`);
  log(`  GitHub:    ${githubAccount ?? (ghSignedIn ? "(gh's active account)" : "off (gh isn't signed in)")}`);
  const githubApp = await setUpGithubApp({ args, ask, envFile, workerDir, home, dry, log, now, fetch: opts.fetch, platform });

  // 5. Env file ---------------------------------------------------------------------------------
  log("\n5. Writing settings");
  const content = envFileContent({ relayUrl, model, workspace, t3Bin, skillsRepo, githubAccount, githubApp, kept: keptSettings(envFile) });
  if (dry) {
    log(`  [dry-run] would create ${workerDir} (mode 700) and ${workspace}`);
    if (fs.existsSync(envFile)) log(`  [dry-run] would back up ${envFile} to ${path.join(workerDir, backupName(now()))}`);
    log(`  [dry-run] would write ${envFile}:`);
    for (const line of content.trimEnd().split("\n")) log(`    ${line}`);
  } else {
    fs.mkdirSync(workerDir, { recursive: true, mode: 0o700 });
    if (platform !== "win32") fs.chmodSync(workerDir, 0o700);
    fs.mkdirSync(workspace, { recursive: true });
    if (fs.existsSync(envFile) && fs.readFileSync(envFile, "utf8") === content) {
      log(`  ${envFile} is already up to date`);
    } else {
      if (fs.existsSync(envFile)) {
        const backup = writeBackup(envFile, workerDir, now());
        log(`  backed up the old settings to ${backup}`);
      }
      write(envFile, content, 0o600);
    }
    // The worker starts every request in the workspace, so make it a T3 project now (the worker
    // would do it on the first request otherwise). Skipped when it already is one, or T3 is down.
    const listed = await exec(t3Bin, ["thread", "list", "--project", workspace, "--json"], { stdio: "pipe" });
    if (listed.code !== 0 && /No T3 Code project matches/i.test(`${listed.stdout}\n${listed.stderr}`)) {
      const added = await act(t3Bin, ["project", "add", workspace], { stdio: "pipe" });
      if (added.code !== 0) log(`  warning: couldn't add ${workspace} to T3 Code; the first request will try again`);
    }
    // One short agent turn, started the way the worker starts one, with the model it will use.
    // Installed isn't enough: Claude Code may be signed out, or T3 may not see it.
    const target = agentTarget(model, currentSetting(envFile, "AGENT_PROVIDER"));
    log(`  checking that an agent answers through T3 Code (${target.provider}/${target.model})`);
    const check = await exec(
      t3Bin,
      ["thread", "start", "--json", "--wait", "--title", "Setup check", "--provider", target.provider, "--model", target.model, workspace, AGENT_CHECK_PROMPT],
      { stdio: "pipe", timeoutMs: AGENT_CHECK_TIMEOUT_MS },
    );
    const answer = agentCheckResult(check);
    if (!answer.ok) {
      log(`\nThe agent didn't answer through T3 Code: ${answer.detail}`);
      const memory = outOfMemoryHint(answer.detail, opts.totalMem ?? os.totalmem());
      const steps = [
        ...(memory ? [`${memory} Close other programs, or give this machine more memory.`] : []),
        "Check Claude Code is signed in: run `claude` once.",
        "Quit and reopen T3 Code (or restart `t3 serve`), so it sees Claude Code.",
        "Run the installer again.",
      ];
      steps.forEach((step, i) => log(`  ${i + 1}. ${step}`));
      return 1;
    }
    log("  the agent answered");
  }

  // T3 Code's usage telemetry: off on a T3 Code this run set up; one the person already had is theirs.
  // (On Linux the `t3 serve` service this installer writes turns it off itself.)
  if (t3New && platform !== "linux" && !t3TelemetrySet) await turnOffT3Telemetry({ platform, home, workerDir, shell, dry, act, log, running: true });

  // 6. Relay ------------------------------------------------------------------------------------
  // Your own relay starts before pairing: the worker pairs through it.
  if (ownRelayPrep) {
    log("\n6. Starting your relay");
    const up = await startOwnRelay({
      home,
      platform,
      appDir,
      nodePath,
      dry,
      uid: opts.uid,
      port: ownRelayPrep.port,
      act,
      exec,
      log,
      write,
      fetch: /** @type {typeof globalThis.fetch} */ (opts.fetch ?? globalThis.fetch),
      sleep,
      portFree: opts.portFree ?? portFree,
    });
    if (!up) return 1;
  } else log(`\n6. Relay: ${relayUrl}`);

  // 7. Pairing ----------------------------------------------------------------------------------
  log("\n7. Pairing with Slack");
  // The Node running this, which may be one the bootstrap installed just for this app.
  const pairCmd = `"${nodePath}" "${path.join(appDir, "src", "index.ts")}" --pair`;
  // A re-run (an update) is usually already paired. Pairing again would open a second connection
  // with the same key, and the relay would close the running worker's one, stopping it.
  const keyFile = expandHome(currentSetting(envFile, "WORKER_KEY") ?? path.join(workerDir, "key"), home);
  const paired = dry ? { state: "unpaired" } : await pairedOwner(relayUrl, keyFile, /** @type {typeof globalThis.fetch} */ (opts.fetch ?? globalThis.fetch));
  if (paired.state === "unknown") {
    log(`\nCouldn't ask the relay (${relayUrl}) whether this machine is paired: ${"why" in paired ? paired.why : ""}.`);
    log("Check your internet connection, then run the install again. Nothing else was changed after the settings.");
    return 1;
  }
  // Not paired, but a worker service from an earlier install may still be running with the same
  // key (say, after switching relays). It and the pairing run would keep closing each other's
  // connection, so stop it while pairing; step 8 starts it again.
  if (paired.state !== "paired" && !dry && fs.existsSync(servicePaths(platform, home).file)) {
    await stopWorkerService({ platform, appDir, uid: opts.uid, dry, act, exec, sleep });
    log(
      args.noService
        ? "  stopped the background service while pairing (--no-service: start it again yourself)"
        : "  stopped the background service while pairing",
    );
  }
  const pair =
    paired.state === "paired"
      ? (log(`  already paired as ${"owner" in paired ? paired.owner : "you"}`), { code: 0, stdout: "", stderr: "" })
      : await act(nodePath, [path.join(appDir, "src", "index.ts"), "--pair"], {
          cwd: appDir,
          // With an invite the relay pairs this machine at once; without one, it shows a code to DM.
          env: { WORKER_ENV_FILE: envFile, ...(args.invite ? { WORKER_INVITE: args.invite } : {}) },
          stdio: "inherit",
        });
  if (pair.code !== 0) {
    log(`\nPairing failed (exit ${pair.code}). Check that your admin has allowed your Slack ID, then retry with:`);
    log(`  ${withEnvFile(platform, envFile, pairCmd)}`);
    log("and run the installer again afterwards to set up the service.");
    return 1;
  }

  // 8. Service ----------------------------------------------------------------------------------
  const svc = servicePaths(platform, home);
  if (args.noService) {
    log(`\n8. Background service: skipped (--no-service)${ownRelay ? "; your relay's service is set up all the same, as pairing needs it" : ""}`);
  } else {
    log("\n8. Setting up the background service");
    const svcOpts = { nodePath, appDir, home };
    if (platform === "darwin") {
      const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
      const target = `gui/${uid}/${SERVICE_LABEL}`;
      const watchdog = { target: `gui/${uid}/${WATCHDOG_LABEL}`, file: path.join(path.dirname(svc.file), `${WATCHDOG_LABEL}.plist`) };
      // The watchdog first, so it can't load the worker's job while it's being replaced.
      await launchdStop({ target: watchdog.target, dry, exec, act, sleep });
      write(svc.file, launchdPlist(svcOpts));
      if (!dry) fs.mkdirSync(path.dirname(svc.log), { recursive: true });
      if (dry) log(`  [dry-run] would stop the old service first if loaded: launchctl bootout ${target}`);
      // The old worker finishes what it's doing first; launchdStop waits for it.
      await launchdStop({ target, dry, exec, act, sleep });
      // Installing is a start: undo a `launchctl disable` (a stop for good), which would block it.
      await act("launchctl", ["enable", target], { stdio: "pipe" });
      const res = await launchdStart({ uid, file: svc.file, dry, act, sleep });
      if (res.code !== 0) return failService(log, `launchctl bootstrap failed (exit ${res.code}). ${res.stderr}`.trim());
      write(watchdog.file, watchdogPlist({ home }));
      const dog = await launchdStart({ uid, file: watchdog.file, dry, act, sleep });
      // The worker runs without it; only a job something unloads isn't loaded again.
      if (dog.code !== 0)
        log(`  couldn't start the watchdog (launchctl bootstrap exit ${dog.code}); the worker runs without it. Run the installer again to retry.`);
    } else if (platform === "win32") {
      write(svc.file, windowsCmd(svcOpts));
      // schtasks reads task XML as UTF-16 (with its byte-order mark).
      const xmlFile = path.join(path.dirname(svc.file), `${SLUG}-task.xml`);
      const user = process.env.USERNAME ? `${process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : ""}${process.env.USERNAME}` : undefined;
      if (dry) log(`  [dry-run] would write ${xmlFile}`);
      else fs.writeFileSync(xmlFile, Buffer.from(`\ufeff${windowsTaskXml({ launcher: svc.file, user })}`, "utf16le"));
      const created = await act("schtasks", ["/Create", "/TN", TASK_NAME, "/XML", xmlFile, "/F"]);
      if (created.code !== 0) return failService(log, `schtasks /Create failed (exit ${created.code}). ${created.stderr}`.trim());
      // On an update the old worker is still running the old code: end it first, so /Run starts
      // the new one (there's nothing to end on a first install; that failure is fine).
      await act("schtasks", ["/End", "/TN", TASK_NAME], { stdio: "pipe" });
      const started = await act("schtasks", ["/Run", "/TN", TASK_NAME]);
      if (started.code !== 0) return failService(log, `schtasks /Run failed (exit ${started.code}). ${started.stderr}`.trim());
    } else {
      write(svc.file, systemdUnit(svcOpts));
      const reload = await act("systemctl", ["--user", "daemon-reload"]);
      if (reload.code !== 0) return failService(log, `systemctl --user daemon-reload failed (exit ${reload.code}). ${reload.stderr}`.trim());
      const enable = await act("systemctl", ["--user", "enable", `${SLUG}.service`]);
      if (enable.code !== 0) return failService(log, `systemctl --user enable failed (exit ${enable.code}). ${enable.stderr}`.trim());
      // restart (not start): on a re-run the worker is already running the old code.
      const restart = await act("systemctl", ["--user", "restart", `${SLUG}.service`]);
      if (restart.code !== 0) return failService(log, `systemctl --user restart failed (exit ${restart.code}). ${restart.stderr}`.trim());
      // Keep it running while logged out. Most distros let a user turn this on for themselves.
      const linger = await enableLinger({ workerDir, dry, exec, act });
      if (linger.code !== 0) log(`  To keep ${brand.name} running when you're logged out, run once: sudo loginctl enable-linger $USER`);
    }
  }

  // 9. Summary ----------------------------------------------------------------------------------
  log(`\nDone${dry ? " (dry run, nothing was changed)" : ""}.`);
  log(`  Settings: ${envFile}`);
  if (!args.noService) {
    log(`  Service:  ${svc.file}`);
    log(`  Logs:     ${svc.log}`);
  } else {
    log(`  Start ${brand.name} yourself with: ${withEnvFile(platform, envFile, `node "${path.join(appDir, "src", "index.ts")}"`)}`);
  }
  log(`  Re-pair:  ${withEnvFile(platform, envFile, pairCmd)}`);
  log(`  Uninstall: "${nodePath}" "${path.join(appDir, "scripts", "install.mjs")}" --uninstall`);
  if (ownRelay) {
    const relayLog = servicePaths(platform, home, "relay").log;
    const relayEnvFile = path.join(relayHome, ".env");
    const relayEnv = fs.existsSync(relayEnvFile) ? parseEnv(fs.readFileSync(relayEnvFile, "utf8")) : {};
    const adminPort = relayAdminPort(relayEnv.RELAY_ADMIN_PORT);
    const adminCmd = relayAdminCommand(platform, nodePath, appDir, home);
    log(`\nYour relay runs on this machine.`);
    log(`  Settings: ${relayEnvFile}`);
    log(`  Logs:     ${relayLog}`);
    if (adminPort === undefined) log(`  Admin page: off, RELAY_ADMIN_PORT in ${relayEnvFile} isn't a port (0-65535)`);
    else if (adminPort > 0) {
      const hosts = relayAdminHosts(relayEnv.RELAY_ADMIN_HOSTS);
      if (hosts.length) log(`  Admin page: http://127.0.0.1:${adminPort}, and ${hosts.map((h) => `https://${h}`).join(", ")} through your proxy`);
      else log(`  Admin page: http://127.0.0.1:${adminPort} (on this machine only)`);
      log(`    Its password is RELAY_ADMIN_PASSWORD in ${relayEnvFile}.`);
    } else log(`  Admin page: off (RELAY_ADMIN_PORT in ${relayEnvFile})`);
    log(`  Admin commands: ${adminCmd} <command>`);
    for (const c of RELAY_ADMIN_COMMANDS) log(`    ${c}`);
    if (isLoopback(String(relayEnv.RELAY_PUBLIC_URL ?? "").trim() || ownRelayUrl)) {
      log(`  It listens on this machine only, so it's yours alone: invites, including those sent from the admin page,`);
      log(`  won't work for teammates until RELAY_PUBLIC_URL is the relay's public address. See "Adding teammates" in ${GUIDE_URL}`);
    }
  }
  return 0;
}

/**
 * The optional GitHub App (docs/GITHUB.md, "Posting as Cookie"): its ID and private key, checked
 * with GitHub. Returns the settings to write, or undefined for none (posts then go out as the owner).
 *
 * - The ID comes from --github-app-id, else the old .env (none: no App). It isn't asked: few
 *   people have one, and they get the flag from their admin.
 * - The key comes from --github-app-key (copied to <worker home>/github-app.pem, owner-only, an
 *   older one backed up first), else the old .env's GITHUB_APP_KEY_FILE, else that default file.
 * - Both or neither are written: the worker won't start with only one.
 * @param {{ args: ReturnType<typeof parseArgs>, ask: false | ((q: string, d: string) => Promise<string>) | undefined, envFile: string, workerDir: string, home: string, dry: boolean, log: (line: string) => void, now: () => Date, fetch?: ConstructorParameters<typeof GithubApp>[2], platform: string }} o
 * @returns {Promise<{ id: string, keyFile: string } | undefined>}
 */
async function setUpGithubApp(o) {
  const defaultId = o.args.githubAppId ?? currentSetting(o.envFile, "GITHUB_APP_ID") ?? "";
  const id = defaultId.trim();
  if (!id) {
    if (o.args.githubAppKey) o.log("  warning: --github-app-key was given without an App ID (--github-app-id); not used.");
    return undefined;
  }
  if (!/^\d+$/.test(id)) {
    o.log(`  warning: GitHub App ID must be a number, got "${id}". Skipping the App; posts go out as you.`);
    return undefined;
  }
  const target = path.join(o.workerDir, "github-app.pem");
  const keyHelp = `Generate one on the App's settings page (Private keys), then run the installer again with --github-app-key <file.pem>.`;
  let keyFile = o.args.githubAppKey
    ? path.resolve(expandHome(o.args.githubAppKey, o.home))
    : expandHome(currentSetting(o.envFile, "GITHUB_APP_KEY_FILE") ?? target, o.home);
  if (!fs.existsSync(keyFile)) {
    o.log(`  warning: GitHub App ${id}: no private key at ${keyFile}. ${keyHelp} Posts go out as you until then.`);
    return undefined;
  }
  const pem = fs.readFileSync(keyFile, "utf8");
  try {
    createPrivateKey(pem);
  } catch {
    o.log(`  warning: ${keyFile} isn't a private key. ${keyHelp}`);
    return undefined;
  }
  // Ask GitHub whether this key belongs to this App. Offline is fine (checked again when the worker
  // starts); a definite "no" isn't written.
  try {
    const app = await new GithubApp(id, pem, o.fetch).describe();
    o.log(`  GitHub App: ${app.name} (${app.slug}), key checked with GitHub`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/HTTP 401|HTTP 404/.test(msg)) {
      o.log(`  warning: GitHub App ${id}: ${msg}. Check the App ID and key. Skipping the App; posts go out as you.`);
      return undefined;
    }
    o.log(`  warning: couldn't check the GitHub App with GitHub (${msg}); writing it anyway.`);
  }
  // A key given on the command line is filed away in the worker home, readable only by its owner.
  if (o.args.githubAppKey && path.resolve(keyFile) !== target) {
    if (o.dry) {
      o.log(`  [dry-run] would copy ${keyFile} to ${target} (mode 600)`);
    } else {
      fs.mkdirSync(o.workerDir, { recursive: true, mode: 0o700 });
      if (fs.existsSync(target) && fs.readFileSync(target, "utf8") !== pem) {
        const old = `${target}.${backupName(o.now()).replace(/^\.env\./, "")}`;
        fs.renameSync(target, old);
        o.log(`  kept the previous key as ${old}`);
      }
      fs.writeFileSync(target, pem, { mode: 0o600 });
      o.log(`  copied the App's key to ${target} (only you can read it). You can delete ${keyFile} now.`);
    }
    keyFile = target;
  }
  if (!o.dry && o.platform !== "win32" && (fs.statSync(keyFile).mode & 0o077) !== 0) {
    fs.chmodSync(keyFile, 0o600);
    o.log(`  made ${keyFile} readable only by you`);
  }
  return { id, keyFile };
}

/**
 * The workspace an existing env file points at (new or old setting name), so re-running the
 * installer keeps it instead of resetting it to the default.
 * @param {string} envFile
 * @returns {string | undefined}
 */
export function currentWorkspace(envFile) {
  if (!fs.existsSync(envFile)) return undefined;
  const m = fs.readFileSync(envFile, "utf8").match(/^WORKER_WORKSPACE=(.*)$/m);
  return m?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2") || undefined;
}

/**
 * What Jira will watch, in one line ("Jira: on for profiles a, b (all projects)"), from
 * `jira profile list --json` output and the JIRA_* settings kept from an older env file. The worker
 * works it out the same way when it starts (src/jira/cli.ts, jiraProfiles).
 * @param {string} profileListJson
 * @param {{ off?: string, profiles?: string, projects?: string }} settings
 * @returns {string}
 */
export function jiraSummary(profileListJson, settings) {
  if (/^(off|false|no|0)$/i.test(settings.off ?? "")) return "Jira: off (JIRA=off)";
  /** @type {string[]} */
  let all = [];
  try {
    const parsed = JSON.parse(profileListJson || "{}");
    all = (Array.isArray(parsed?.profiles) ? parsed.profiles : [])
      .map((/** @type {any} */ p) => String(p?.name ?? ""))
      .filter((/** @type {string} */ n) => /^[\w.-]+$/.test(n));
  } catch {
    // Unreadable output counts as no profiles.
  }
  if (!all.length) return "Jira: off (the jira CLI has no profiles yet; sign in with it, then restart)";
  const split = (/** @type {string | undefined} */ v) =>
    (v ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const wanted = split(settings.profiles);
  const profiles = wanted.length ? wanted.filter((w) => all.includes(w)) : all;
  const projects = split(settings.projects).map((p) => p.split("=")[0]?.trim());
  if (!profiles.length) return `Jira: off (JIRA_PROFILE names ${wanted.join(", ")}, but the jira CLI has ${all.join(", ")})`;
  return `Jira: on for profiles ${profiles.join(", ")} (${projects.length ? `projects ${projects.join(", ")}` : "all projects"})`;
}

/**
 * One setting's value in an existing env file, unquoted, or undefined when it's missing or empty.
 * @param {string} envFile
 * @param {string} key
 * @returns {string | undefined}
 */
export function currentSetting(envFile, key) {
  if (!fs.existsSync(envFile)) return undefined;
  const m = fs.readFileSync(envFile, "utf8").match(new RegExp(`^${key}=(.*)$`, "m"));
  return m?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2") || undefined;
}

/** Prints a service failure and returns the failure exit code. */
function failService(/** @type {(line: string) => void} */ log, /** @type {string} */ message) {
  log(`  ${message}`);
  log(`${brand.name} is paired but the background service isn't running. Fix the error and run the installer again.`);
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

/** T3's own background service on Linux (the worker's is `${SLUG}.service`). */
export const T3_SERVICE = `${SLUG}-t3.service`;

/** Waits `ms` milliseconds. */
const sleepMs = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** In the worker's home when this installer turned lingering on, so `--uninstall` turns it off again. */
export const LINGER_MARK = "linger-turned-on";

/**
 * Linux: keeps the user's services running while they're logged out (loginctl enable-linger). When
 * it was already on, nothing changes; when this installer turns it on, it notes that, so an
 * uninstall turns it back off and never touches a setting the person made.
 * @param {{ workerDir: string, dry: boolean,
 *   act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>,
 *   exec: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult> }} o
 * @returns {Promise<RunResult>}
 */
async function enableLinger(o) {
  const user = process.env.USER || os.userInfo().username;
  const now = await o.exec("loginctl", ["show-user", user, "--property=Linger", "--value"], { stdio: "pipe" });
  if (now.code === 0 && now.stdout.trim() === "yes") return now;
  const r = await o.act("loginctl", ["enable-linger"], { stdio: "pipe" });
  if (r.code === 0 && !o.dry) {
    fs.mkdirSync(o.workerDir, { recursive: true });
    fs.writeFileSync(path.join(o.workerDir, LINGER_MARK), "");
  }
  return r;
}

/** The block the installer adds to a shell's startup file to turn T3 Code's telemetry off. */
const OLD_TELEMETRY_BLOCK = new RegExp(
  `\\n?# Added by the ${brand.name} installer: T3 Code sends no usage telemetry\\. Delete this block to undo\\.\\nexport T3CODE_TELEMETRY_ENABLED=false\\n`,
);

/**
 * Undoes the install: stops and removes the worker's service (and, on Linux, the T3 service this
 * installer set up, and lingering if it turned that on), removes the telemetry block older
 * installers put in shell startup files, then deletes the worker's home (settings, key, app, its
 * own Node and T3). A relay this installer set up (--own-relay) goes too: its service and its home
 * (the Slack app's tokens and who's paired). It leaves the person's own things alone: a relay it
 * didn't set up, the Slack app, their workspace folder (with the
 * worker's database and its `.<slug>` folder there, if the workspace is outside the home), the
 * skills (other agents may use them), Claude Code, gh and the rest.
 * @param {{ platform: string, home: string, uid?: number, dry: boolean, log: (line: string) => void,
 *   act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>,
 *   exec: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, sleep?: (ms: number) => Promise<void> }} o
 * @returns {Promise<number>}
 */
export async function uninstall(o) {
  const { platform, home, dry, log, act } = o;
  const workerDir = path.join(home, `.${SLUG}`);
  const workspace = currentWorkspace(path.join(workerDir, ".env"));
  const svc = servicePaths(platform, home);
  // The relay goes too, but only one this installer set up (--own-relay); one run by hand stays.
  const relayHome = relayDir(home);
  const ownRelay = fs.existsSync(path.join(relayHome, RELAY_MARK));
  let failed = false;
  const remove = (/** @type {string} */ p) => {
    if (!fs.existsSync(p)) return;
    if (dry) return log(`  [dry-run] would remove ${p}`);
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 5 });
      log(`  removed ${p}`);
    } catch (err) {
      failed = true;
      log(`  couldn't remove ${p}: ${/** @type {Error} */ (err).message}. Close anything using it, then delete it yourself.`);
    }
  };
  log(`Uninstalling ${brand.name}${dry ? " (dry run: nothing will be changed)" : ""}`);

  // Services first, so nothing is running from the folder when it goes. A service that isn't there is fine.
  if (platform === "darwin") {
    const uid = o.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
    const target = `gui/${uid}/${SERVICE_LABEL}`;
    // The watchdog first, so it can't load the worker again while it's being removed.
    const targets = [`gui/${uid}/${WATCHDOG_LABEL}`, target, ...(ownRelay ? [`gui/${uid}/${RELAY_SERVICE_LABEL}`] : [])];
    for (const t of targets) {
      await act("launchctl", ["bootout", t], { stdio: "pipe" });
      // bootout returns before the process has exited; wait (up to 30 s) so it isn't still writing to the folder.
      for (let i = 0; i < 60 && !dry && (await o.exec("launchctl", ["print", t], { stdio: "pipe" })).code === 0; i++) await (o.sleep ?? sleepMs)(500);
    }
    remove(path.join(path.dirname(svc.file), `${WATCHDOG_LABEL}.plist`));
    remove(svc.file);
    if (ownRelay) remove(servicePaths(platform, home, "relay").file);
  } else if (platform === "win32") {
    for (const task of [TASK_NAME, ...(ownRelay ? [RELAY_TASK_NAME] : [])]) {
      await act("schtasks", ["/End", "/TN", task], { stdio: "pipe" });
      await act("schtasks", ["/Delete", "/TN", task, "/F"], { stdio: "pipe" });
    }
    if (fs.existsSync(path.join(workerDir, TELEMETRY_SET_MARK)))
      await act("reg", ["delete", "HKCU\\Environment", "/v", "T3CODE_TELEMETRY_ENABLED", "/f"], { stdio: "pipe" });
    // Ending a task can leave its node.exe running, holding files open; stop the worker's (and the
    // relay's, which runs from the same app folder) by what they run.
    const worker = `*\\.${SLUG}\\app\\src\\index.ts*`;
    const relay = `*\\.${SLUG}\\app\\src\\relay\\main.ts*`;
    await act(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '${worker}' -or $_.CommandLine -like '${relay}' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
      ],
      { stdio: "pipe" },
    );
  } else {
    const units = path.join(home, ".config", "systemd", "user");
    for (const unit of [`${SLUG}.service`, T3_SERVICE, ...(ownRelay ? [RELAY_UNIT] : [])]) {
      if (!fs.existsSync(path.join(units, unit))) continue;
      await act("systemctl", ["--user", "disable", "--now", unit], { stdio: "pipe" });
      remove(path.join(units, unit));
    }
    await act("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
    // A service stopped on the way out can be left marked "failed"; clear that.
    await act("systemctl", ["--user", "reset-failed"], { stdio: "pipe" });
    if (fs.existsSync(path.join(workerDir, LINGER_MARK))) await act("loginctl", ["disable-linger"], { stdio: "pipe" });
  }

  // Shell startup files the installer added the telemetry block to.
  for (const name of [".zshenv", ".bash_profile", ".bash_login", ".profile"]) {
    const file = path.join(home, name);
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, "utf8");
    if (!OLD_TELEMETRY_BLOCK.test(content)) continue;
    if (dry) log(`  [dry-run] would remove the T3 Code telemetry block from ${file}`);
    else {
      fs.writeFileSync(file, content.replace(OLD_TELEMETRY_BLOCK, ""));
      log(`  removed the T3 Code telemetry block from ${file}`);
    }
  }

  // The script that runs our git goes with that git.
  if (platform === "darwin" && ownMacGit(home, workerDir)) remove(macGitFile(home));
  remove(workerDir);
  // Its settings (the Slack app's tokens) and database (who's paired) go with it.
  if (ownRelay) remove(relayHome);
  log(`\n${failed ? "Done, except what's listed above" : "Done"}${dry ? " (dry run, nothing was changed)" : ""}.`);
  const ws = workspace && expandHome(workspace, home);
  if (ws && !(ws === workerDir || ws.startsWith(workerDir + path.sep))) {
    // The database lives in the worker's folder (removed above) since 0.60; an older one may still be in the workspace.
    const oldDb = fs.existsSync(path.join(ws, `${SLUG}.db`)) ? ` and an older ${brand.name} database (${SLUG}.db)` : "";
    log(`  Left in place: your workspace ${ws}, with its .${SLUG} folder${oldDb} (delete them if you like).`);
  }
  log(
    `  Left in place: the skills (your agents may use them), Claude Code, gh and your other tools, and T3 Code unless it was the one the installer set up in ${workerDir}.`,
  );
  if (ownRelay) log("  Left in place: your Slack app (delete it at https://api.slack.com/apps if you like).");
  else log(`  This machine's pairing stops working with its key gone; your admin can remove you (Revoke on the relay's admin page, or its revoke command).`);
  if (!ownRelay && fs.existsSync(relayHome)) log(`  Left in place: the relay in ${relayHome} (this installer didn't set it up).`);
  return failed ? 1 : 0;
}

/**
 * Linux without the T3 desktop app: installs what T3 needs and keeps `t3 serve` running.
 * (Claude Code, which T3 runs, is installed by the check before this, on every OS.)
 * - The T3 CLI from npm into <worker home>/t3, when there's no `t3` yet (no sudo needed).
 * - A systemd user unit for `t3 serve`, started now and at login.
 * Returns the `t3` path once it answers, else undefined (the caller reports T3 as missing).
 * @param {{ t3Bin?: string, home: string, workerDir: string, nodePath: string, npm: string, dry: boolean,
 *   act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>,
 *   exec: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>,
 *   log: (line: string) => void,
 *   write: (file: string, content: string, mode?: number) => void, sleep: (ms: number) => Promise<void> }} o
 * @returns {Promise<string | undefined>}
 */
async function setUpT3Linux(o) {
  const localBin = path.join(o.home, ".local", "bin");
  let t3Bin = o.t3Bin;
  if (!t3Bin) {
    const prefix = path.join(o.workerDir, "t3");
    const res = await o.act(o.npm, ["install", "--global", "--prefix", prefix, "t3"], { stdio: "pipe" });
    if (res.code !== 0) {
      o.log(`  warning: installing the T3 CLI failed (exit ${res.code}). ${res.stderr}`.trim());
      return undefined;
    }
    t3Bin = path.join(prefix, "bin", "t3");
  }
  // T3 starts `claude`, so the service needs Claude Code's folder and this Node on its PATH.
  const pathDirs = [path.dirname(o.nodePath), localBin, path.dirname(t3Bin), "/usr/local/bin", "/usr/bin", "/bin"];
  const unit = [
    "[Unit]",
    "Description=T3 Code server (for the coding agent)",
    "",
    "[Service]",
    `Environment="PATH=${[...new Set(pathDirs)].join(":")}"`,
    // T3 Code sends usage telemetry unless this is false.
    'Environment="T3CODE_TELEMETRY_ENABLED=false"',
    `ExecStart="${t3Bin}" serve --no-browser "${o.home}"`,
    "Restart=on-failure",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  o.write(path.join(o.home, ".config", "systemd", "user", T3_SERVICE), unit);
  for (const step of [["daemon-reload"], ["enable", T3_SERVICE], ["restart", T3_SERVICE]]) {
    const r = await o.act("systemctl", ["--user", ...step], { stdio: "pipe" });
    if (r.code !== 0) {
      o.log(`  warning: systemctl --user ${step.join(" ")} failed (exit ${r.code}). ${r.stderr}`.trim());
      return undefined;
    }
  }
  await enableLinger(o);
  if (o.dry) return t3Bin;
  // It takes a few seconds to come up.
  for (let i = 0; i < 30; i++) {
    const list = await o.exec(t3Bin, ["thread", "list", "--json"], { stdio: "pipe" });
    if (list.code === 0 || /No T3 Code project matches/i.test(`${list.stdout}\n${list.stderr}`)) {
      o.log(`  T3 Code is running (${T3_SERVICE}). If you haven't yet, sign in to Claude once: run \`claude\``);
      return t3Bin;
    }
    await o.sleep(1000);
  }
  o.log(`  warning: T3 Code didn't start. See: journalctl --user -u ${T3_SERVICE}`);
  return undefined;
}

/**
 * Turns T3 Code's usage telemetry off for this user, on macOS and Windows, when this run is the one
 * that set T3 Code up (it wasn't there when the install started). A T3 Code the person already had
 * keeps their setting, and so does one where T3CODE_TELEMETRY_ENABLED is already set. The desktop app reads it from the login shell's profile, so it goes there
 * (a marked block, easy to delete); on Windows it's a user environment variable (setx). The T3
 * service this installer runs on Linux, and the worker's own service, set it themselves.
 * `running`: T3 Code is already open, so it needs reopening to notice.
 * Returns false when the person has to do it (a shell whose startup file we don't write to).
 * @param {{ platform: string, home: string, workerDir: string, shell: string, dry: boolean, running: boolean, act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, log: (line: string) => void }} o
 */
async function turnOffT3Telemetry(o) {
  const set = process.env.T3CODE_TELEMETRY_ENABLED;
  if (set !== undefined) return (o.log(`  T3 Code telemetry: left as you set it (T3CODE_TELEMETRY_ENABLED=${set})`), true);
  if (o.platform === "win32") {
    const r = await o.act("setx", ["T3CODE_TELEMETRY_ENABLED", "false"], { stdio: "pipe" });
    if (r.code !== 0)
      return (o.log(`  warning: couldn't turn T3 Code's telemetry off (setx exit ${r.code}). Set T3CODE_TELEMETRY_ENABLED=false yourself.`), false);
    // So --uninstall removes the variable again (setx can't tell it was ours).
    if (!o.dry) fs.writeFileSync(path.join(o.workerDir, TELEMETRY_SET_MARK), "");
    return (o.log("  T3 Code telemetry: off (T3CODE_TELEMETRY_ENABLED=false for your user). Quit and reopen T3 Code to apply it."), true);
  }
  const file = shellProfile(o.shell, o.home);
  if (!file) return (o.log(`  T3 Code telemetry: add ${T3_TELEMETRY_OFF} to your shell's startup file to turn it off (${o.shell || "unknown shell"}).`), false);
  const next = withT3TelemetryOff(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  if (next === undefined) return (o.log(`  T3 Code telemetry: left as set in ${file}`), true);
  if (o.dry) return (o.log(`  [dry-run] would add ${T3_TELEMETRY_OFF} to ${file}`), true);
  fs.writeFileSync(file, next);
  o.log(`  T3 Code telemetry: off (added to ${file}).${o.running ? " Quit and reopen T3 Code to apply it." : ""}`);
  return true;
}

/**
 * macOS: puts ~/.local/bin on PATH in the shell's startup file, once (a marked block).
 * @param {{ home: string, shell: string, dry: boolean, log: (line: string) => void }} o
 */
function putLocalBinOnPath(o) {
  const file = pathProfile(o.shell, o.home);
  if (!file) return o.log(`  warning: add ~/.local/bin to your PATH (${o.shell || "unknown shell"}), so your agents find the tools installed there`);
  const next = withLocalBinOnPath(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  if (next === undefined) return;
  if (o.dry) return o.log(`  [dry-run] would put ~/.local/bin on your PATH in ${file}`);
  fs.writeFileSync(file, next);
  o.log(`  put ~/.local/bin on your PATH (added to ${file}). If T3 Code is open, quit and reopen it.`);
}

/** Where install.sh puts the script that runs its own git on macOS. */
const macGitFile = (/** @type {string} */ home) => path.join(home, ".local", "bin", "git");

/**
 * Whether ~/.local/bin/git is the one install.sh wrote (it runs the git in the worker's home).
 * @param {string} home
 * @param {string} workerDir
 */
function ownMacGit(home, workerDir) {
  const file = macGitFile(home);
  return fs.existsSync(file) && fs.readFileSync(file).includes(path.join(workerDir, "git") + path.sep);
}

/**
 * Downloads a file with curl (these are too big to hold in memory) and checks its sum. Throws when
 * either fails.
 * @param {{ url: string, file: string, algorithm: "sha256" | "sha512", encoding: "hex" | "base64", sum: string, act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult> }} o
 */
async function downloadChecked(o) {
  const got = await o.act("curl", ["-fL", "--connect-timeout", "20", "--retry", "2", "--retry-all-errors", "--progress-bar", "-o", o.file, o.url], {
    stdio: "inherit",
  });
  if (got.code !== 0) throw new Error(`the download failed (curl exit ${got.code})`);
  const hash = createHash(o.algorithm);
  for await (const chunk of fs.createReadStream(o.file)) hash.update(chunk);
  if (hash.digest(o.encoding) !== o.sum) throw new Error("the download didn't match its checksum");
}

/**
 * `fetch`, tried up to 3 times when the connection fails (an HTTP error is an answer, so it isn't
 * retried): one dropped connection shouldn't cost someone gh or T3 Code.
 * @param {typeof globalThis.fetch} fetch
 * @param {(ms: number) => Promise<unknown>} sleep
 * @returns {typeof globalThis.fetch}
 */
export function retryFetch(fetch, sleep) {
  return async (url, init) => {
    for (let tries = 1; ; tries++) {
      try {
        return await fetch(url, init);
      } catch (err) {
        if (tries >= 3) throw err;
        await sleep(2000);
      }
    }
  };
}

/**
 * Reads a small text file. Throws on an HTTP error.
 * @param {typeof globalThis.fetch} fetch
 * @param {string} url
 */
async function fetchText(fetch, url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res.text();
}

/**
 * macOS: puts GitHub's latest gh in ~/.local/bin, checked against the release's SHA-256 list.
 * Returns false on failure (gh is optional, so the install goes on without it).
 * @param {{ home: string, arch: string, dry: boolean, act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, log: (line: string) => void, fetch: typeof globalThis.fetch }} o
 */
async function installGhMac(o) {
  const target = path.join(o.home, ".local", "bin", "gh");
  if (o.dry) {
    o.log(`  [dry-run] would download gh from ${GH_RELEASES} to ${target}`);
    return true;
  }
  /** @type {string | undefined} */
  let tmp;
  try {
    const page = await o.fetch(`${GH_RELEASES}/latest`, { redirect: "manual" });
    const version = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(page.headers.get("location") ?? "")?.[1];
    if (!version) throw new Error("couldn't tell the latest version");
    const from = `${GH_RELEASES}/download/v${version}`;
    const folder = `gh_${version}_macOS_${o.arch === "x64" ? "amd64" : o.arch}`;
    const sums = await fetchText(o.fetch, `${from}/gh_${version}_checksums.txt`);
    const sum = sums
      .split("\n")
      .find((l) => l.endsWith(` ${folder}.zip`))
      ?.split(" ")[0];
    if (!sum) throw new Error(`the release has no ${folder}.zip`);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${SLUG}-gh-`));
    const zip = path.join(tmp, "gh.zip");
    await downloadChecked({ url: `${from}/${folder}.zip`, file: zip, algorithm: "sha256", encoding: "hex", sum, act: o.act });
    const unzip = await o.act("ditto", ["-x", "-k", zip, tmp], { stdio: "pipe" });
    if (unzip.code !== 0) throw new Error(`unpacking failed (exit ${unzip.code}). ${unzip.stderr}`.trim());
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(tmp, folder, "bin", "gh"), target);
    fs.chmodSync(target, 0o755);
    return true;
  } catch (err) {
    return warn(o.log, `installing gh failed: ${err instanceof Error ? err.message : err}`);
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * macOS: the T3 Code app to open. One that's already in an Applications folder (never opened, so
 * it has no launcher yet), else the latest release, downloaded into ~/Applications, which needs no
 * admin rights. The download must match its SHA-512 and be signed by T3 Code's developer. Returns
 * the app's path, or undefined on failure (the caller then asks the person to install it).
 * @param {{ home: string, workerDir: string, systemApps: string, arch: string, dry: boolean, act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, log: (line: string) => void, fetch: typeof globalThis.fetch }} o
 * @returns {Promise<string | undefined>}
 */
async function getT3Mac(o) {
  const ownApps = path.join(o.home, "Applications");
  const isT3 = (/** @type {string} */ f) => /^T3 Code.*\.app$/.test(f);
  for (const dir of [o.systemApps, ownApps]) {
    const app = fs.existsSync(dir) ? fs.readdirSync(dir).find(isT3) : undefined;
    if (app) {
      o.log(`  T3 Code is installed but hasn't been opened yet: opening it`);
      return path.join(dir, app);
    }
  }
  o.log(`  T3 Code isn't installed: downloading it into ${ownApps}`);
  if (o.dry) {
    o.log(`  [dry-run] would download the latest T3 Code from ${T3_RELEASES}`);
    return path.join(ownApps, "T3 Code.app");
  }
  /** @type {string | undefined} */
  let tmp;
  try {
    const latest = t3MacDownload(await fetchText(o.fetch, `${T3_RELEASES}/latest/download/latest-mac.yml`), o.arch);
    if (!latest) throw new Error(`the latest release has no download for this Mac (${o.arch})`);
    // In the worker's home, so the checked app can be moved into place in one step.
    fs.mkdirSync(o.workerDir, { recursive: true });
    tmp = fs.mkdtempSync(path.join(o.workerDir, "t3-download-"));
    const zip = path.join(tmp, latest.name);
    await downloadChecked({
      url: `${T3_RELEASES}/download/v${latest.version}/${latest.name}`,
      file: zip,
      algorithm: "sha512",
      encoding: "base64",
      sum: latest.sha512,
      act: o.act,
    });
    const unzip = await o.act("ditto", ["-x", "-k", zip, tmp], { stdio: "pipe" });
    if (unzip.code !== 0) throw new Error(`unpacking failed (exit ${unzip.code}). ${unzip.stderr}`.trim());
    const name = fs.readdirSync(tmp).find(isT3);
    if (!name) throw new Error("the download has no T3 Code app in it");
    const signed = await o.act("codesign", ["--verify", "--deep", "--strict", "-R", T3_SIGNED_BY, path.join(tmp, name)], { stdio: "pipe" });
    if (signed.code !== 0) throw new Error("the app isn't signed by T3 Code's developer");
    fs.mkdirSync(ownApps, { recursive: true });
    const app = path.join(ownApps, name);
    fs.renameSync(path.join(tmp, name), app);
    return app;
  } catch (err) {
    warn(o.log, `installing T3 Code failed: ${err instanceof Error ? err.message : err}`);
    return undefined;
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Whether this machine's key is paired, asked over the relay's `GET /me` (which, unlike pairing,
 * doesn't open a connection). "unknown" when the relay can't say (unreachable, an error, or a
 * relay too old to have /me): pairing then could replace the worker already running with this
 * key, which stops it, so the caller stops instead.
 * @param {string} relayUrl RELAY_URL (https://, http://, wss:// or ws://)
 * @param {string} keyFile
 * @param {typeof globalThis.fetch} fetch
 * @returns {Promise<{ state: "paired", owner: string } | { state: "unpaired" } | { state: "unknown", why: string }>}
 */
export async function pairedOwner(relayUrl, keyFile, fetch) {
  const key = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, "utf8").trim() : "";
  if (!key) return { state: "unpaired" };
  try {
    const u = new URL(relayUrl);
    const secure = u.protocol === "https:" || u.protocol === "wss:";
    const res = await fetch(`${secure ? "https" : "http"}://${u.host}/me`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { state: "unknown", why: `it answered HTTP ${res.status}` };
    const me = /** @type {{ paired?: boolean, owner?: string }} */ (await res.json());
    return me.paired ? { state: "paired", owner: me.owner || "you" } : { state: "unpaired" };
  } catch (err) {
    return { state: "unknown", why: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Step 3: download, extract and run the latest release of the skills repo (skill-issue, or one
 * built the same way). Returns false on failure. The repo is public, so this needs no GitHub login:
 * one API call finds the release's .tar.gz, or, when the API turns this address away (its limit is
 * shared by everyone behind the same IP, as on an office network or a CI runner), the release
 * page's redirect names the tag.
 *
 * Its installer runs with --skills-only (the person's AGENTS.md and CLAUDE.md are left alone) and
 * --keep-existing (a skill of theirs with the same name stays, and that one isn't installed).
 *
 * `asset` installs that release file instead of looking up the latest: the worker passes the one its
 * owner approved, so a release published after the approval isn't what runs.
 * @param {{ repo: string, dry: boolean, act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, log: (line: string) => void, yes: boolean, nodePath: string, fetch: typeof globalThis.fetch, asset?: { name: string, browser_download_url: string } }} o
 */
export async function installSkills({ repo, dry, act, log, yes, nodePath, fetch, asset: pinned }) {
  const flags = [...SKILLS_FLAGS, ...(yes ? ["--yes"] : [])];
  if (dry) {
    const tmp = path.join(os.tmpdir(), `${SLUG}-skills-XXXXXX`);
    log(`  [dry-run] would download the latest release from ${skillsReleaseApi(repo)} into ${tmp}`);
    await act("tar", ["-xzf", path.join(tmp, "<release>.tar.gz"), "-C", tmp]);
    await act(nodePath, [path.join(tmp, "<release>", "install.mjs"), ...flags]);
    return true;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${SLUG}-skills-`));
  try {
    /** @type {{ name: string, browser_download_url: string } | undefined} */
    let asset;
    try {
      const found = pinned ? { asset: pinned, why: "" } : await latestSkillsAsset(repo, fetch);
      if (!found.asset) return warn(log, found.why);
      asset = found.asset;
      log(`  downloading ${asset.browser_download_url}`);
      const file = await fetch(asset.browser_download_url);
      if (!file.ok) return warn(log, `the skills download failed (HTTP ${file.status})`);
      fs.writeFileSync(path.join(tmp, asset.name), Buffer.from(await file.arrayBuffer()));
    } catch (err) {
      return warn(log, `the skills download failed: ${err instanceof Error ? err.message : err}`);
    }
    const tar = await act("tar", ["-xzf", path.join(tmp, asset.name), "-C", tmp]);
    if (tar.code !== 0) return warn(log, `tar failed (exit ${tar.code}). ${tar.stderr}`);
    const dir = fs.readdirSync(tmp).find((f) => fs.statSync(path.join(tmp, f)).isDirectory() && fs.existsSync(path.join(tmp, f, "install.mjs")));
    if (!dir) return warn(log, "the release has no <folder>/install.mjs");
    const res = await act(nodePath, [path.join(tmp, dir, "install.mjs"), ...flags], { stdio: "inherit" });
    if (res.code !== 0) return warn(log, `the skills installer failed (exit ${res.code})`);
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The latest release's .tar.gz in a skills repo: from the API, else from the release page's
 * redirect (releases/tag/vX.Y.Z, whose file is <repo name>-X.Y.Z.tar.gz).
 * @param {string} repo owner/name
 * @param {typeof globalThis.fetch} fetch
 * @returns {Promise<{ asset?: { name: string, browser_download_url: string }, why: string }>}
 */
export async function latestSkillsAsset(repo, fetch) {
  const api = skillsReleaseApi(repo);
  const page = skillsReleasePage(repo);
  let why = "";
  try {
    const res = await fetch(api, { headers: { accept: "application/vnd.github+json" } });
    if (res.ok) {
      const release = /** @type {{ assets?: Array<{ name: string, browser_download_url: string }> }} */ (await res.json());
      const asset = release.assets?.find((a) => a.name.endsWith(".tar.gz"));
      return asset ? { asset, why } : { why: "the release has no .tar.gz file" };
    }
    why = `couldn't read the latest skills release (HTTP ${res.status})`;
  } catch (err) {
    why = `the skills download failed: ${err instanceof Error ? err.message : err}`;
  }
  try {
    const res = await fetch(page, { redirect: "manual" });
    const tag = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(res.headers.get("location") ?? "")?.[1];
    if (tag) {
      const name = `${repo.split("/")[1]}-${tag}.tar.gz`;
      return { asset: { name, browser_download_url: `${page.replace(/latest$/, "")}download/v${tag}/${name}` }, why };
    }
  } catch {
    // Keep the API's reason.
  }
  return { why };
}

/** Logs a warning and returns false. */
function warn(/** @type {(line: string) => void} */ log, /** @type {string} */ message) {
  log(`  warning: ${message.trim()}`);
  return false;
}

// ---------------------------------------------------------------------------------------------
// Your own relay (--own-relay): the relay and this worker on one machine
// ---------------------------------------------------------------------------------------------

/** The relay settings the installer writes; any other line in the relay's .env is kept. */
export const RELAY_MANAGED = [
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "RELAY_ADMIN_SLACK_ID",
  "RELAY_ADMIN_PASSWORD",
  "RELAY_PORT",
  "RELAY_PUBLIC_URL",
  "RELAY_DB",
];
/** The admin page's port when RELAY_ADMIN_PORT isn't set (as src/relay/main.ts). */
export const DEFAULT_RELAY_ADMIN_PORT = 8788;
/** The shortest admin password the relay accepts, after trimming spaces (as src/relay/admin.ts). */
export const MIN_RELAY_ADMIN_PASSWORD = 12;

/**
 * RELAY_ADMIN_PORT as the relay reads it (adminPortFrom in src/relay/admin.ts): unset is
 * DEFAULT_RELAY_ADMIN_PORT, 0 is off, a whole number up to 65535 is the port; anything else is
 * undefined (the relay then keeps the page off).
 * @param {string | undefined} raw
 * @returns {number | undefined}
 */
export function relayAdminPort(raw) {
  const v = String(raw ?? "").trim();
  if (!v) return DEFAULT_RELAY_ADMIN_PORT;
  return /^\d{1,5}$/.test(v) && Number(v) <= 65535 ? Number(v) : undefined;
}
/**
 * RELAY_ADMIN_HOSTS read as the relay reads it (src/relay/admin.ts parseAdminHosts): the extra
 * host names the admin page answers at through a proxy, without a scheme, a trailing / or :443.
 * @param {string | undefined} raw
 * @returns {string[]}
 */
export function relayAdminHosts(raw) {
  return String(raw ?? "")
    .split(",")
    .map((h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
        .replace(/\/+$/, "")
        .replace(/:443$/, ""),
    )
    .filter(Boolean);
}
/** The relay's admin commands, as typed after relayAdminCommand(…). Every `pnpm relay help` command but `start` (test/relay-cli.test.ts). */
export const RELAY_ADMIN_COMMANDS = [
  "list",
  "allow <member ID>",
  "invite <member ID>",
  "revoke <member ID>",
  "unpair <member ID>",
  "uninvite <member ID>",
  "audit [n]",
  "events [n]",
  "pause <channel ID | all> [reason] [--for 1h]",
  "resume <channel ID | all>",
  "backup",
  "status",
  "help",
];
/** What each value the relay needs looks like, and where to find it. */
export const RELAY_VALUES = [
  { key: "SLACK_BOT_TOKEN", re: /^xoxb-[\w-]+$/, ask: "Bot User OAuth Token (xoxb-…, OAuth & Permissions)" },
  { key: "SLACK_APP_TOKEN", re: /^xapp-[\w-]+$/, ask: "App-Level Token (xapp-…, Basic Information → App-Level Tokens)" },
  { key: "RELAY_ADMIN_SLACK_ID", re: /^[UW][A-Z0-9]{6,}$/, ask: "Your Slack member ID (U…, your profile → ⋮ → Copy member ID)" },
];

/**
 * The link that opens Slack's "Create an app" page with the app's manifest already filled in
 * (Slack's documented `?new_app=1&manifest_yaml=` link). Comments and blank lines are dropped:
 * they'd only make the link longer.
 * @param {string} manifestYaml slack-manifest.yaml
 */
export function slackAppLink(manifestYaml) {
  const yaml = manifestYaml
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^\s*#/.test(l))
    .map((l) => l.replace(/\s+#.*$/, ""))
    .join("\n");
  return `https://api.slack.com/apps?new_app=1&manifest_yaml=${encodeURIComponent(`${yaml}\n`)}`;
}

/**
 * The steps for making the Slack app, printed when the relay's tokens are missing.
 * @param {string} link from slackAppLink
 * @returns {string[]}
 */
export function slackAppSteps(link) {
  return [
    "  Your relay needs a Slack app. Making one takes about two minutes:",
    `  1. Open this link, pick your workspace and click Create (the settings are filled in):`,
    `     ${link}`,
    "  2. Install App → Install to Workspace → Allow. Copy the Bot User OAuth Token (xoxb-…).",
    "  3. Basic Information → App-Level Tokens → Generate Token and Scopes: any name, add the",
    "     connections:write scope, Generate. Copy the token (xapp-…).",
    "  4. In Slack, open your profile → ⋮ → Copy member ID (U…).",
    "  (Optional: Basic Information → Display Information, to give the bot an icon.)",
    "  If your workspace needs an admin to approve new apps, Slack asks them first.",
  ];
}

/**
 * Contents of the relay's .env. It holds the Slack app's tokens, so it's written owner-only.
 * RELAY_PUBLIC_URL (the address invites carry) keeps a value set by hand, e.g. a tunnel's.
 * RELAY_DB is pinned to the relay's own home, so it never opens another relay's database.
 * `adminPasswordLine` is the RELAY_ADMIN_PASSWORD line (from relayAdminPassword), left out when there's none.
 * @param {{ values: Record<string, string>, port: number, db: string, publicUrl?: string, adminPasswordLine?: string, kept?: string[] }} o
 */
export function relayEnvContent({ values, port, db, publicUrl, adminPasswordLine, kept = [] }) {
  return [
    "# Written by scripts/install.mjs for the relay on this machine (--own-relay). Holds the Slack",
    "# app's tokens: keep it private. Re-run the installer after changing them.",
    `SLACK_BOT_TOKEN=${values.SLACK_BOT_TOKEN ?? ""}`,
    `SLACK_APP_TOKEN=${values.SLACK_APP_TOKEN ?? ""}`,
    `RELAY_ADMIN_SLACK_ID=${values.RELAY_ADMIN_SLACK_ID ?? ""}`,
    ...(adminPasswordLine ? ["# The admin page's password (12+ characters). Change it here, then restart the relay.", adminPasswordLine] : []),
    `RELAY_PORT=${port}`,
    `RELAY_DB=${envValue(db)}`,
    "# The address invites give teammates. This machine's own address works only for this machine:",
    "# to add teammates, put the relay behind a tunnel and set its public address here (docs/INSTALL.md).",
    `RELAY_PUBLIC_URL=${publicUrl || `ws://127.0.0.1:${port}`}`,
    ...(kept.length ? ["", "# Kept from the previous file:", ...kept] : []),
    "",
  ].join("\n");
}

/**
 * The RELAY_ADMIN_PASSWORD line for the relay's .env: the old file's own line when its password is
 * long enough (kept as it was, so re-installs never change it), else a new random one,
 * double-quoted (base64url has no `#` or quotes, so it reads back the same). `replaced`: the old
 * file had a value the relay can't use (shorter than 12 characters as the relay reads it, e.g. cut
 * at an unquoted #), so the page was off with it; the new one replaces it, and the summary says so.
 * @param {string | undefined} oldContent the relay's .env as it was, if there was one
 * @returns {{ line: string, created: boolean, replaced: boolean }}
 */
export function relayAdminPassword(oldContent) {
  const old = oldContent ? parseEnv(oldContent).RELAY_ADMIN_PASSWORD : undefined;
  // Measured trimmed, as the relay measures it: spaces around a short one don't make it long enough.
  if (oldContent && old && old.trim().length >= MIN_RELAY_ADMIN_PASSWORD) {
    const lines = oldContent.split(/\r?\n/).filter((l) => /^\s*(?:export\s+)?RELAY_ADMIN_PASSWORD\s*=/.test(l));
    // The last one is the one that counts, as when the relay reads the file.
    const line = lines.at(-1);
    if (line) return { line, created: false, replaced: false };
  }
  return { line: `RELAY_ADMIN_PASSWORD="${randomBytes(18).toString("base64url")}"`, created: true, replaced: Boolean(old?.trim()) };
}

/**
 * Asks Slack whether the relay's values work: the bot token (auth.test), the app token (it opens a
 * Socket Mode connection the way the relay will) and the admin's member ID (a person in the same
 * workspace). Network failures are reported, not thrown.
 * @param {{ values: Record<string, string>, fetch: typeof globalThis.fetch }} o
 * @returns {Promise<{ ok: boolean, problems: Array<{ key: string, why: string }>, bot?: string, team?: string }>}
 */
export async function checkSlackApp({ values, fetch }) {
  /** @type {Array<{ key: string, why: string }>} */
  const problems = [];
  const call = async (/** @type {string} */ method, /** @type {string} */ token, /** @type {Record<string, string>} */ params = {}) => {
    try {
      const res = await fetch(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      return /** @type {Record<string, any>} */ (await res.json());
    } catch (err) {
      return { ok: false, error: `couldn't reach Slack (${/** @type {Error} */ (err).message})` };
    }
  };
  for (const v of RELAY_VALUES) if (!v.re.test(values[v.key] ?? "")) problems.push({ key: v.key, why: `that doesn't look like a ${v.ask}` });
  if (problems.length) return { ok: false, problems };
  const auth = await call("auth.test", values.SLACK_BOT_TOKEN);
  if (!auth.ok) problems.push({ key: "SLACK_BOT_TOKEN", why: `Slack turned the bot token down: ${auth.error}` });
  const socket = await call("apps.connections.open", values.SLACK_APP_TOKEN);
  if (!socket.ok)
    problems.push({
      key: "SLACK_APP_TOKEN",
      why: `Slack turned the app token down: ${socket.error}${socket.error === "missing_scope" ? " (it needs the connections:write scope)" : ""}`,
    });
  if (auth.ok) {
    const who = await call("users.info", values.SLACK_BOT_TOKEN, { user: values.RELAY_ADMIN_SLACK_ID });
    if (!who.ok) problems.push({ key: "RELAY_ADMIN_SLACK_ID", why: `no one with that member ID in ${auth.team ?? "this app's workspace"} (${who.error})` });
    else if (who.user?.is_bot || who.user?.deleted)
      problems.push({ key: "RELAY_ADMIN_SLACK_ID", why: "that member ID isn't a person's (it's a bot or a deactivated account)" });
  }
  return { ok: problems.length === 0, problems, bot: auth.user, team: auth.team };
}

/**
 * Whether a TCP port on 127.0.0.1 is free to listen on.
 * @param {number} port
 * @returns {Promise<boolean>}
 */
export function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/**
 * The relay's values, before anything is installed (--own-relay), so a missing or wrong one stops
 * the install before it changes anything else:
 * 1. Kept from <relay home>/.env, else asked at a terminal, hidden, after the steps for making the
 *    Slack app. Without a terminal (an agent, --yes) it writes the file with the missing values
 *    blank and stops: the person fills them in and runs the installer again. Tokens are never
 *    taken from flags or the shell, which would leave them in shell history or an agent's chat.
 * 2. Slack checks them (checkSlackApp); a terminal gets up to three tries.
 * 3. <relay home>/.env (owner-only, no backup copies of the tokens; RELAY_DB pinned to the relay
 *    home) and the mark that says this installer set the relay up.
 * @param {{ home: string, platform: string, appDir: string, dry: boolean, log: (line: string) => void,
 *   secret?: false | ((question: string) => Promise<string>), fetch: typeof globalThis.fetch }} o
 * @returns {Promise<{ port: number } | undefined>} undefined: stop (it said why)
 */
async function prepareOwnRelay(o) {
  const { home, platform, dry, log } = o;
  const dir = relayDir(home);
  const envFile = path.join(dir, ".env");
  const oldContent = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : undefined;
  const old = oldContent ? parseEnv(oldContent) : {};
  /** @type {Record<string, string>} */
  const values = Object.fromEntries(RELAY_VALUES.map((v) => [v.key, String(old[v.key] ?? "").trim()]));
  const port = Number(old.RELAY_PORT) || DEFAULT_RELAY_PORT;
  // The admin page's password: kept when it's long enough, else a new one (decided once, so every
  // write below has the same one).
  const adminPassword = relayAdminPassword(oldContent);
  const kept = oldContent
    ? oldContent.split(/\r?\n/).filter((line) => {
        const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
        return !!key && !RELAY_MANAGED.includes(key);
      })
    : [];
  const save = () => {
    const content = relayEnvContent({
      values,
      port,
      db: path.join(dir, "relay.db"),
      publicUrl: String(old.RELAY_PUBLIC_URL ?? "").trim() || undefined,
      adminPasswordLine: adminPassword.line,
      kept,
    });
    if (dry) return log(`  [dry-run] would write ${envFile} (owner-only)`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (platform !== "win32") fs.chmodSync(dir, 0o700);
    fs.writeFileSync(path.join(dir, RELAY_MARK), "");
    if (fs.existsSync(envFile) && fs.readFileSync(envFile, "utf8") === content) return;
    fs.writeFileSync(envFile, content, { mode: 0o600 });
    if (platform !== "win32") fs.chmodSync(envFile, 0o600);
    log(`  wrote ${envFile}`);
    if (adminPassword.replaced)
      log(
        `  the admin page password in ${envFile} was shorter than ${MIN_RELAY_ADMIN_PASSWORD} characters as the relay reads it (a # starts a comment unless the value is in quotes), so the page was off; set a new one (RELAY_ADMIN_PASSWORD there)`,
      );
    else if (adminPassword.created) log(`  set a new admin page password (RELAY_ADMIN_PASSWORD in ${envFile})`);
  };
  /** Asks for one value, hidden, until it looks right (three tries). */
  const askFor = async (/** @type {typeof RELAY_VALUES[number]} */ v) => {
    if (!o.secret) return "";
    for (let tries = 0; tries < 3; tries++) {
      const answer = (await o.secret(v.ask)).trim();
      if (v.re.test(answer)) return answer;
      log(`  That doesn't look like a ${v.ask}.`);
    }
    return "";
  };

  const missing = RELAY_VALUES.filter((v) => !values[v.key]);
  if (missing.length) {
    const manifest = path.join(o.appDir, "slack-manifest.yaml");
    for (const line of slackAppSteps(fs.existsSync(manifest) ? slackAppLink(fs.readFileSync(manifest, "utf8")) : "https://api.slack.com/apps")) log(line);
    if (dry) log(`  [dry-run] would ask for: ${missing.map((v) => v.key).join(", ")}`);
    else if (!o.secret) {
      save();
      log(`\nPut those values in ${envFile} (${missing.map((v) => v.key).join(", ")}),`);
      log("then run the installer again. (They're asked for only at a terminal, so they never end up in a chat or your shell history.)");
      return undefined;
    } else for (const v of missing) values[v.key] = await askFor(v);
  }
  if (dry) {
    log("  [dry-run] would check the Slack app's tokens with Slack");
    save();
  } else {
    for (let round = 0; ; round++) {
      const checked = await checkSlackApp({ values, fetch: o.fetch });
      if (checked.ok) {
        log(`  Slack app checked: @${checked.bot} in ${checked.team}`);
        break;
      }
      for (const p of checked.problems) log(`  ${p.key}: ${p.why}`);
      if (!o.secret || round >= 2) {
        save();
        log(`\nFix ${[...new Set(checked.problems.map((p) => p.key))].join(", ")} in ${envFile}, then run the installer again.`);
        return undefined;
      }
      for (const key of new Set(checked.problems.map((p) => p.key))) {
        const v = /** @type {typeof RELAY_VALUES[number]} */ (RELAY_VALUES.find((x) => x.key === key));
        values[key] = await askFor(v);
      }
    }
    save();
  }
  return { port };
}

/**
 * Starts the relay of --own-relay as a service (launchd, systemd user unit, or a logon task) on the
 * current code, once its port is free, and waits for its /ready (connected to Slack), so the worker
 * can pair through it next. Our own relay is stopped first, so a re-run doesn't find its port taken
 * by itself.
 * @param {{ home: string, platform: string, appDir: string, nodePath: string, dry: boolean, uid?: number, port: number,
 *   act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>,
 *   exec: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>,
 *   log: (line: string) => void, write: (file: string, content: string, mode?: number) => void,
 *   fetch: typeof globalThis.fetch, sleep: (ms: number) => Promise<void>, portFree: (port: number) => Promise<boolean> }} o
 * @returns {Promise<boolean>} whether the relay is up
 */
async function startOwnRelay(o) {
  const { home, platform, dry, log, port } = o;
  const dir = relayDir(home);
  const envFile = path.join(dir, ".env");
  const svc = servicePaths(platform, home, "relay");
  const svcOpts = { nodePath: o.nodePath, appDir: o.appDir, home, role: /** @type {const} */ ("relay") };
  const portCheck = async () => {
    if (dry || (await o.portFree(port))) return true;
    log(`\nPort ${port} is already in use by another program. Set RELAY_PORT in ${envFile} to a free port, then run the installer again.`);
    return false;
  };
  if (platform === "darwin") {
    const uid = o.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
    await launchdStop({ target: `gui/${uid}/${RELAY_SERVICE_LABEL}`, dry, exec: o.exec, act: o.act, sleep: o.sleep });
    if (!(await portCheck())) return false;
    o.write(svc.file, launchdPlist(svcOpts));
    if (!dry) fs.mkdirSync(path.dirname(svc.log), { recursive: true });
    const res = await launchdStart({ uid, file: svc.file, dry, act: o.act, sleep: o.sleep });
    if (res.code !== 0) return relayFailed(log, `launchctl bootstrap failed (exit ${res.code}). ${res.stderr}`.trim(), svc.log);
  } else if (platform === "win32") {
    await o.act("schtasks", ["/End", "/TN", RELAY_TASK_NAME], { stdio: "pipe" });
    // Ending the task can leave its node.exe running, still holding the port: stop it too.
    await o.act("powershell", ["-NoProfile", "-Command", stopNodeCommand([path.join(o.appDir, "src", "relay", "main.ts")])], { stdio: "pipe" });
    if (!(await portCheck())) return false;
    o.write(svc.file, windowsCmd(svcOpts));
    const xmlFile = path.join(dir, `${SLUG}-relay-task.xml`);
    const user = process.env.USERNAME ? `${process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : ""}${process.env.USERNAME}` : undefined;
    if (dry) log(`  [dry-run] would write ${xmlFile}`);
    else fs.writeFileSync(xmlFile, Buffer.from(`\ufeff${windowsTaskXml({ launcher: svc.file, user, what: `${brand.name} relay` })}`, "utf16le"));
    const created = await o.act("schtasks", ["/Create", "/TN", RELAY_TASK_NAME, "/XML", xmlFile, "/F"]);
    if (created.code !== 0) return relayFailed(log, `schtasks /Create failed (exit ${created.code}). ${created.stderr}`.trim(), svc.log);
    const started = await o.act("schtasks", ["/Run", "/TN", RELAY_TASK_NAME]);
    if (started.code !== 0) return relayFailed(log, `schtasks /Run failed (exit ${started.code}). ${started.stderr}`.trim(), svc.log);
  } else {
    o.write(svc.file, systemdUnit(svcOpts));
    await o.act("systemctl", ["--user", "daemon-reload"]);
    await o.act("systemctl", ["--user", "stop", RELAY_UNIT], { stdio: "pipe" });
    if (!(await portCheck())) return false;
    for (const step of [
      ["enable", RELAY_UNIT],
      ["restart", RELAY_UNIT],
    ]) {
      const r = await o.act("systemctl", ["--user", ...step]);
      if (r.code !== 0) return relayFailed(log, `systemctl --user ${step.join(" ")} failed (exit ${r.code}). ${r.stderr}`.trim(), svc.log);
    }
    // Keep it running while logged out (as the worker's step does, which --no-service skips).
    const linger = await enableLinger({ workerDir: path.join(home, `.${SLUG}`), dry, exec: o.exec, act: o.act });
    if (linger.code !== 0) log("  To keep the relay running when you're logged out, run once: sudo loginctl enable-linger $USER");
  }
  if (dry) return true;

  // Up once it's connected to Slack: /ready says so (the worker pairs through it next).
  log("  waiting for the relay to connect to Slack");
  for (let i = 0; i < 90; i++) {
    try {
      const res = await o.fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok && (await res.json())?.ready) {
        log(`  your relay is up on 127.0.0.1:${port}`);
        return true;
      }
    } catch {
      // Not listening yet.
    }
    await o.sleep(1000);
  }
  return relayFailed(log, "The relay didn't connect to Slack within 90 seconds.", svc.log);
}

/**
 * PowerShell that stops node.exe processes running one of these scripts (matched on the command
 * line), for what `schtasks /End` can leave running.
 * @param {string[]} scripts
 */
export function stopNodeCommand(scripts) {
  const match = scripts.map((s) => `$_.CommandLine -like '*${s.replace(/'/g, "''")}*'`).join(" -or ");
  return `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { ${match} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
}

/**
 * Stops the worker's background service, if there is one (nothing to stop is fine).
 * @param {{ platform: string, appDir: string, uid?: number, dry: boolean,
 *   act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>,
 *   exec: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, sleep: (ms: number) => Promise<void> }} o
 */
async function stopWorkerService(o) {
  if (o.platform === "darwin") {
    const uid = o.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
    // The watchdog first, or it would load the worker again (step 8 starts both).
    for (const label of [WATCHDOG_LABEL, SERVICE_LABEL])
      await launchdStop({ target: `gui/${uid}/${label}`, dry: o.dry, exec: o.exec, act: o.act, sleep: o.sleep });
  } else if (o.platform === "win32") {
    await o.act("schtasks", ["/End", "/TN", TASK_NAME], { stdio: "pipe" });
    // Ending the task can leave its node.exe running: stop it too.
    await o.act("powershell", ["-NoProfile", "-Command", stopNodeCommand([path.join(o.appDir, "src", "index.ts")])], { stdio: "pipe" });
  } else {
    await o.act("systemctl", ["--user", "stop", `${SLUG}.service`], { stdio: "pipe" });
  }
}

/** Prints why the relay didn't start, and where its log is; returns false. */
function relayFailed(/** @type {(line: string) => void} */ log, /** @type {string} */ message, /** @type {string} */ logWhere) {
  log(`\n${message}`);
  log(`See the relay's log: ${logWhere}. Fix the cause, then run the installer again.`);
  return false;
}

/**
 * macOS: stops a launchd service if it's loaded, and waits (up to 30 s) until launchd has let go of
 * it: bootout returns first, and bootstrap fails with "5: Input/output error" until then.
 * @param {{ target: string, dry: boolean,
 *   act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>,
 *   exec: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, sleep: (ms: number) => Promise<void> }} o
 */
async function launchdStop(o) {
  if (o.dry) return;
  if ((await o.exec("launchctl", ["print", o.target], { stdio: "pipe" })).code !== 0) return;
  await o.act("launchctl", ["bootout", o.target]);
  for (let i = 0; i < 60 && (await o.exec("launchctl", ["print", o.target], { stdio: "pipe" })).code === 0; i++) await o.sleep(500);
}

/**
 * macOS: loads a launchd service from its plist, trying again a few times while launchd still
 * says 5 (it can, right after the old one goes).
 * @param {{ uid: number, file: string, dry: boolean,
 *   act: (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>, sleep: (ms: number) => Promise<void> }} o
 * @returns {Promise<RunResult>}
 */
async function launchdStart(o) {
  let res = await o.act("launchctl", ["bootstrap", `gui/${o.uid}`, o.file]);
  for (let i = 0; i < 3 && !o.dry && res.code === 5; i++) {
    await o.sleep(1000);
    res = await o.act("launchctl", ["bootstrap", `gui/${o.uid}`, o.file]);
  }
  return res;
}

/**
 * Whether an address points at this machine only (localhost, 127.x, ::1), so other machines can't use it.
 * @param {string} address e.g. ws://127.0.0.1:8787
 */
export function isLoopback(address) {
  let host;
  try {
    host = new URL(address).hostname;
  } catch {
    return false;
  }
  return host === "localhost" || host === "[::1]" || /^127\./.test(host);
}

/** The relay's admin command line (allow, invite, list…), with its settings file. */
export function relayAdminCommand(/** @type {string} */ platform, /** @type {string} */ nodePath, /** @type {string} */ appDir, /** @type {string} */ home) {
  const envFile = path.join(relayDir(home), ".env");
  const cmd = `"${nodePath}" "${path.join(appDir, "src", "relay", "main.ts")}"`;
  return platform === "win32" ? `$env:RELAY_ENV_FILE="${envFile}"; & ${cmd}` : `RELAY_ENV_FILE="${envFile}" ${cmd}`;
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
    // On timeout, resolve at once: a grandchild (e.g. under cmd.exe) can keep the pipes open
    // after the child is killed, so "close" may never come.
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill();
          resolve({ code: 124, stdout, stderr: `${stderr}timed out after ${opts.timeoutMs} ms` });
        }, opts.timeoutMs)
      : undefined;
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", (err) => (clearTimeout(timer), resolve({ code: 127, stdout, stderr: stderr + String(err) })));
    child.on("close", (code) => (clearTimeout(timer), resolve({ code: code ?? 1, stdout, stderr })));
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

/**
 * Asks a question without showing the answer (a token being pasted). Echo is dropped while the
 * answer is typed, then the line ends.
 * @param {string} question
 */
export async function realSecret(question) {
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  try {
    process.stdout.write(`  ${question} (hidden): `);
    muted = true;
    return (await rl.question("")).trim();
  } finally {
    muted = false;
    process.stdout.write("\n");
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
  // Claude Code's installer and this one put tools in ~/.local/bin, which a new Mac doesn't have on PATH.
  const localBin = path.join(os.homedir(), ".local", "bin");
  if (process.platform !== "win32" && !process.env.PATH?.split(":").includes(localBin)) process.env.PATH = `${process.env.PATH ?? ""}:${localBin}`;
  install({
    home: os.homedir(),
    platform: process.platform,
    argv: process.argv.slice(2),
    run: realRun,
    prompt: realPrompt,
    secret: realSecret,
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
