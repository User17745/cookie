// Worker settings, from the worker's .env (written by the installer, see brand.ts) and/or the repo's
// .env. The worker talks to Slack only through a relay (RELAY_URL), which holds the Slack tokens.
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { DEFAULT_EMOJI, SLUG, brand, docUrl, workerHome } from "./brand.ts";

/**
 * Loads settings into `env` (the worker's, or the relay's). Its own file wins over what's already set for
 * every key it holds: a RELAY_URL or SLACK_BOT_TOKEN some other tool left in the shell must not
 * change where this worker connects or who it posts as. `fallback` (a developer checkout's .env)
 * only fills in what's still unset.
 */
export function loadSettings(envFile: string, fallback: string, env: NodeJS.ProcessEnv = process.env): void {
  if (existsSync(envFile)) Object.assign(env, parseEnv(readFileSync(envFile, "utf8")));
  if (existsSync(fallback)) for (const [k, v] of Object.entries(parseEnv(readFileSync(fallback, "utf8")))) env[k] ??= v;
}

export interface AgentModel {
  /** T3 provider instance, e.g. "claudeAgent". */
  provider: string;
  model: string;
}

/**
 * Jira (docs/JIRA.md). On by default: present unless JIRA=off. Which `jira` CLI profiles it watches
 * is worked out when the worker starts (see `jiraProfiles` in src/jira/cli.ts), since that needs the CLI.
 */
export interface JiraConfig {
  /** The `jira` CLI profiles named in JIRA_PROFILE; empty means every profile the CLI has. */
  profiles: string[];
  bin: string;
  /** Projects named in JIRA_PROJECTS, each with an optional repository and QA URL; empty means every project. */
  projects: Map<string, { repo?: string; qaUrl?: string }>;
  /** Label and comment prefix that hand a ticket over (`@cookie`, `/cookie`, `cookie:`). */
  trigger: string;
  /** Statuses that make a job a test job (on every profile). */
  qaStatuses: string[];
  /** Moves made by the worker (a transition or status name each), when set and available, on every profile. */
  moves: { start?: string; pr?: string; merge?: string; pass?: string; fail?: string };
  pollMs: number;
}

/** "BUG=org/app@https://staging.example.com, RD" → BUG (repo, QA URL) and RD. */
export function parseJiraProjects(raw: string): Map<string, { repo?: string; qaUrl?: string }> {
  const out = new Map<string, { repo?: string; qaUrl?: string }>();
  for (const part of raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const [key, rest = ""] = part.split(/=(.*)/s);
    if (!/^[A-Z][A-Z0-9_]+$/.test(key!.trim())) throw new Error(`JIRA_PROJECTS: "${key}" isn't a project key (e.g. BUG)`);
    const at = rest.search(/@https?:\/\//);
    const repo = (at >= 0 ? rest.slice(0, at) : rest).trim() || undefined;
    const qaUrl = at >= 0 ? rest.slice(at + 1).trim() : undefined;
    out.set(key!.trim(), { ...(repo ? { repo } : {}), ...(qaUrl ? { qaUrl } : {}) });
  }
  return out;
}

/** True for the off switch: `JIRA=off` (or `false`, `no`, `0`). */
export function jiraOff(env: NodeJS.ProcessEnv): boolean {
  return /^(off|false|no|0)$/i.test(env.JIRA?.trim() ?? "");
}

function loadJira(env: NodeJS.ProcessEnv): JiraConfig | undefined {
  if (jiraOff(env)) return undefined;
  const opt = (k: string) => env[k]?.trim() || undefined;
  const profiles = (env.JIRA_PROFILE ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    profiles: profiles.filter((p, i) => profiles.indexOf(p) === i),
    bin: expandHome(env.JIRA_BIN?.trim() || "jira"),
    projects: parseJiraProjects(env.JIRA_PROJECTS ?? ""),
    trigger: (env.JIRA_TRIGGER?.trim() || brand.name.toLowerCase()).replace(/^[@/]/, ""),
    qaStatuses: (env.JIRA_QA_STATUSES ?? "Ready for QA")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    moves: { start: opt("JIRA_ON_START"), pr: opt("JIRA_ON_PR"), merge: opt("JIRA_ON_MERGE"), pass: opt("JIRA_QA_PASS"), fail: opt("JIRA_QA_FAIL") },
    pollMs: intEnv(env, "JIRA_POLL_MS", 60_000),
  };
}

export interface Config {
  /** Shown in T3 thread titles and as the author name in transcripts (brand.name). */
  botName: string;
  /** The relay's address (https://… or wss://…). A worker can't run without one; `--doctor` and
   * `--cleanup` can. */
  relayUrl?: string;
  /** Where this machine's personal relay key lives. */
  keyFile: string;
  /** Emoji used for the bot's own reaction (BOT_EMOJI). */
  signatureEmoji?: string;
  /** Folder the agents work from. Must be inside a T3 project (it's added as one if not). */
  workspace: string;
  t3Bin: string;
  agent: AgentModel;
  maxConcurrentRuns: number;
  /** A new top-level DM within this long of the last activity continues the same agent thread. 0 turns it off. */
  dmSessionMs: number;
  burstQuietMs: number;
  pollIntervalMs: number;
  heartbeatMs: number;
  /** Only post a status message if the run is still going after this long. */
  statusDelayMs: number;
  /** Follow up once on a draft change that hasn't been finalized after this long. */
  draftFollowUpMs: number;
  /**
   * After a turn has run this long, the bot says once that it's still going and how to stop it.
   * Runs are never stopped automatically.
   */
  longRunNoticeMs: number;
  dbPath: string;
  jira?: JiraConfig;
  /** GitHub support (docs/GITHUB.md). */
  github: GithubConfig;
}

export interface GithubConfig {
  enabled: boolean;
  /** The gh login the worker uses on GitHub (GITHUB_ACCOUNT). Unset: whichever account gh picks. */
  account?: string;
  /** Review PRs where the owner's review is requested, and post the review on them (off by default). */
  autoReview: boolean;
  /** Public repos (owner/repo, lower case) where automatic reviews may still start (GITHUB_AUTO_REVIEW_PUBLIC). */
  autoReviewPublic: Set<string>;
  /** Cookie's GitHub App, to post as "Cookie [bot]" (GITHUB_APP_ID + GITHUB_APP_KEY_FILE). */
  app?: { id: string; keyFile: string };
  /** AI reviewers whose findings are handled automatically (logins without "[bot]"). */
  bots: Set<string>;
  pollMs: number;
  maxRounds: number;
  maxCiFixes: number;
}

export const DEFAULT_REVIEW_BOTS = ["coderabbitai", "greptile-apps", "macroscopeapp"];

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p;
}

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, { allowZero = false } = {}): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || (n === 0 && !allowZero)) {
    throw new Error(`${key} must be a ${allowZero ? "whole number (0 or more)" : "positive integer"}, got "${raw}"`);
  }
  return n;
}

/** A setting, trimmed, or undefined when it's unset or blank. */
function setting(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return env[key]?.trim() || undefined;
}

/** Where the T3 Code desktop app puts its CLI: t3.cmd on Windows, t3 elsewhere. */
export function defaultT3Bin(platform: NodeJS.Platform = process.platform): string {
  return path.join(os.homedir(), ".t3", "bin", platform === "win32" ? "t3.cmd" : "t3");
}

/** What to say when there's no RELAY_URL: a worker reaches Slack only through a relay. */
export function noRelayMessage(envFile: string): string {
  return `No relay set (RELAY_URL in ${envFile}). Run the installer with the command from your invite, with --relay <address>, or with --own-relay to run a relay of your own: see ${docUrl("docs/INSTALL.md")}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const relayUrl = env.RELAY_URL?.trim() || undefined;
  const workspace = path.resolve(expandHome(setting(env, "WORKER_WORKSPACE") || path.join(workerHome(), "workspace")));
  const [provider, model] = (
    env.AGENT_MODEL?.includes("/") ? env.AGENT_MODEL : `${env.AGENT_PROVIDER?.trim() || "claudeAgent"}/${env.AGENT_MODEL?.trim() || "claude-opus-5-5"}`
  )
    .split("/")
    .map((s) => s.trim());
  if (!provider || !model) throw new Error(`AGENT_MODEL must be a model name or "provider/model", got "${env.AGENT_MODEL}"`);

  return {
    botName: env.BOT_NAME?.trim() || brand.name,
    relayUrl,
    keyFile: path.resolve(expandHome(setting(env, "WORKER_KEY") || path.join(workerHome(), "key"))),
    signatureEmoji: setting(env, "BOT_EMOJI")?.replace(/^:|:$/g, "") || DEFAULT_EMOJI,
    workspace,
    t3Bin: expandHome(env.T3_BIN?.trim() || defaultT3Bin()),
    agent: { provider, model },
    maxConcurrentRuns: intEnv(env, "MAX_CONCURRENT_RUNS", 3),
    dmSessionMs: intEnv(env, "DM_SESSION_MIN", 30, { allowZero: true }) * 60_000,
    burstQuietMs: intEnv(env, "BURST_QUIET_MS", 15_000),
    pollIntervalMs: intEnv(env, "POLL_INTERVAL_MS", 10_000),
    heartbeatMs: intEnv(env, "HEARTBEAT_MS", 180_000),
    statusDelayMs: intEnv(env, "STATUS_DELAY_MS", 20_000),
    draftFollowUpMs: intEnv(env, "DRAFT_FOLLOWUP_MS", 4 * 3600_000),
    longRunNoticeMs: intEnv(env, "LONG_RUN_NOTICE_MS", 45 * 60_000),
    github: {
      enabled: !/^(off|false|0|no)$/i.test(env.GITHUB?.trim() ?? ""),
      account: githubAccount(env.GITHUB_ACCOUNT),
      autoReview: /^(on|true|1|yes)$/i.test(env.GITHUB_AUTO_REVIEW?.trim() ?? ""),
      autoReviewPublic: autoReviewPublic(env.GITHUB_AUTO_REVIEW_PUBLIC),
      app: githubApp(env),
      bots: new Set((env.GITHUB_REVIEW_BOTS?.trim() ? list(env.GITHUB_REVIEW_BOTS) : DEFAULT_REVIEW_BOTS).map((b) => b.replace(/\[bot\]$/i, "").toLowerCase())),
      pollMs: intEnv(env, "GITHUB_POLL_MS", 60_000),
      maxRounds: intEnv(env, "GITHUB_MAX_ROUNDS", 3),
      maxCiFixes: intEnv(env, "GITHUB_MAX_CI_FIXES", 3),
    },
    dbPath: workerDbPath(env, workspace),
    jira: loadJira(env),
  };
}

/** Where the worker's database was before it moved to the worker's home: `<workspace>/cookiebot.db`. */
export const oldDbPath = (workspace: string): string => path.join(workspace, `${SLUG}.db`);

/**
 * WORKER_DB, else `~/.cookiebot/cookiebot.db`, so changing the workspace doesn't start an empty one.
 * A database still in the workspace from before (and none in the home yet) is used where it is
 * until a service start moves it (src/store/db-move.ts). So `--doctor` and `--cleanup` never make
 * an empty one in the home first, which the move would then take for the real one.
 */
/**
 * Whether there's a database at `file` with anything in it: a 0-byte file with no -wal (left by
 * something that opened the path and wrote nothing) counts as none, so it can't stand in for the
 * real one. In WAL mode a new database's own file can stay 0 bytes while its data is in the -wal.
 */
export function hasDb(file: string): boolean {
  const size = (p: string) => {
    try {
      return statSync(p).size;
    } catch {
      return -1;
    }
  };
  return size(file) > 0 || (size(file) === 0 && size(`${file}-wal`) > 0);
}

export function workerDbPath(env: NodeJS.ProcessEnv, workspace: string, exists: (p: string) => boolean = hasDb): string {
  const set = setting(env, "WORKER_DB");
  if (set) return path.resolve(expandHome(set));
  const home = path.join(workerHome(), `${SLUG}.db`);
  const old = oldDbPath(workspace);
  return !exists(home) && exists(old) ? old : home;
}

/** GITHUB_AUTO_REVIEW_PUBLIC: owner/repo names, separated by commas or spaces. Empty: no public repo. */
function autoReviewPublic(raw: string | undefined): Set<string> {
  const repos = list(raw);
  const bad = repos.find((r) => !/^[\w.-]+\/[\w.-]+$/.test(r));
  if (bad) throw new Error(`GITHUB_AUTO_REVIEW_PUBLIC must list owner/repo names, got "${bad}"`);
  return new Set(repos.map((r) => r.toLowerCase()));
}

/** GITHUB_ACCOUNT: a GitHub login, or unset. */
function githubAccount(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(v)) throw new Error(`GITHUB_ACCOUNT must be a GitHub login, got "${v}"`);
  return v;
}

/** GITHUB_APP_ID and GITHUB_APP_KEY_FILE: both, or neither. */
function githubApp(env: NodeJS.ProcessEnv): { id: string; keyFile: string } | undefined {
  const id = env.GITHUB_APP_ID?.trim();
  const keyFile = env.GITHUB_APP_KEY_FILE?.trim();
  if (!id && !keyFile) return undefined;
  if (!id || !/^\d+$/.test(id)) throw new Error(`GITHUB_APP_ID must be the App's number, got "${id ?? ""}"`);
  if (!keyFile) throw new Error("GITHUB_APP_KEY_FILE must point at the App's private key (.pem)");
  return { id, keyFile: path.resolve(expandHome(keyFile)) };
}
