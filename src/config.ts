// Worker settings, from ~/.slacko/.env (written by the installer) and/or the repo's .env.
// Two modes:
// - relay mode (RELAY_URL set): the shared @slacko app; no Slack tokens here, the relay holds them.
// - standalone (no RELAY_URL): the worker runs its own Slack app, for its owner only.
import os from "node:os";
import path from "node:path";

export interface AgentModel {
  /** T3 provider instance, e.g. "claudeAgent". */
  provider: string;
  model: string;
}

export interface Config {
  /** Shown in T3 thread titles and as the author name in transcripts. */
  botName: string;
  /** Set in relay mode: the relay's address (https://… or wss://…). */
  relayUrl?: string;
  /** Where this machine's personal relay key lives (relay mode). */
  keyFile: string;
  /** Standalone only. */
  slackBotToken?: string;
  slackAppToken?: string;
  /** Standalone only: the owner's Slack member ID. In relay mode the relay says who the owner is. */
  ownerSlackId?: string;
  /** Standalone only: name and icon on messages (needs chat:write.customize). */
  displayName: string;
  iconUrl?: string;
  /** Custom emoji (the animated :slacko:) used for Slacko's own reaction. */
  signatureEmoji?: string;
  /** Folder the agents work from. Must be inside a T3 project (Slacko adds it as one if not). */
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
   * After a turn has run this long, Slacko says once that it's still going and how to stop it.
   * Runs are never stopped automatically.
   */
  longRunNoticeMs: number;
  dbPath: string;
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

function required(env: NodeJS.ProcessEnv, key: string, why: string): string {
  const v = env[key]?.trim();
  if (!v) throw new Error(`Missing required setting ${key} (${why}; see .env.example)`);
  return v;
}

/** Where the T3 Code desktop app puts its CLI: t3.cmd on Windows, t3 elsewhere. */
export function defaultT3Bin(platform: NodeJS.Platform = process.platform): string {
  return path.join(os.homedir(), ".t3", "bin", platform === "win32" ? "t3.cmd" : "t3");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const relayUrl = env.RELAY_URL?.trim() || undefined;
  const standalone = !relayUrl;
  const workspace = path.resolve(expandHome(env.SLACKO_WORKSPACE?.trim() || "~/.slacko/workspace"));
  const [provider, model] = (env.AGENT_MODEL?.includes("/") ? env.AGENT_MODEL : `${env.AGENT_PROVIDER?.trim() || "claudeAgent"}/${env.AGENT_MODEL?.trim() || "claude-opus-5-5"}`)
    .split("/")
    .map((s) => s.trim());
  if (!provider || !model) throw new Error(`AGENT_MODEL must be a model name or "provider/model", got "${env.AGENT_MODEL}"`);

  return {
    botName: "Slacko",
    relayUrl,
    keyFile: path.resolve(expandHome(env.SLACKO_KEY?.trim() || "~/.slacko/key")),
    slackBotToken: standalone ? required(env, "SLACK_BOT_TOKEN", "standalone mode needs its own Slack app") : undefined,
    slackAppToken: standalone ? required(env, "SLACK_APP_TOKEN", "standalone mode needs its own Slack app") : undefined,
    ownerSlackId: standalone ? required(env, "OWNER_SLACK_ID", "standalone mode serves one owner") : undefined,
    displayName: env.BOT_DISPLAY_NAME?.trim() || "Slacko",
    iconUrl: env.BOT_ICON_URL?.trim() || undefined,
    signatureEmoji: env.SLACKO_EMOJI?.trim().replace(/^:|:$/g, "") || "slacko",
    workspace,
    t3Bin: expandHome(env.T3_BIN?.trim() || defaultT3Bin()),
    agent: { provider, model },
    maxConcurrentRuns: intEnv(env, "MAX_CONCURRENT_RUNS", 3),
    dmSessionMs: intEnv(env, "SLACKO_DM_SESSION_MIN", 30, { allowZero: true }) * 60_000,
    burstQuietMs: intEnv(env, "BURST_QUIET_MS", 15_000),
    pollIntervalMs: intEnv(env, "POLL_INTERVAL_MS", 10_000),
    heartbeatMs: intEnv(env, "HEARTBEAT_MS", 180_000),
    statusDelayMs: intEnv(env, "STATUS_DELAY_MS", 20_000),
    draftFollowUpMs: intEnv(env, "DRAFT_FOLLOWUP_MS", 4 * 3600_000),
    longRunNoticeMs: intEnv(env, "LONG_RUN_NOTICE_MS", 45 * 60_000),
    dbPath: path.resolve(expandHome(env.SLACKO_DB?.trim() || path.join(workspace, "slacko.db"))),
  };
}
