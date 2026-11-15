import os from "node:os";
import path from "node:path";
import { DEFAULT_TIER_MODELS, TIERS, parseTierModel, type Tier, type TierModel } from "./agent/tiers.ts";

export interface Config {
  botName: string;
  slackBotToken: string;
  slackAppToken: string;
  /** Slack user ID of the bot owner: gets failure DMs and is the only user allowed production-data tools. */
  adminSlackId: string;
  /** Slack user IDs allowed to use Cookie (always includes the admin), or null when open to everyone. */
  allowedUserIds: Set<string> | null;
  /** Name shown on Cookie's messages (the @-mention handle stays the bot user's name, e.g. @cook). */
  displayName: string;
  /** Optional image URL for Cookie's messages; the app icon is used when unset. */
  iconUrl?: string;
  /** Custom emoji (e.g. an animated cookie) used in place of the standard :cookie: reaction. */
  signatureEmoji?: string;
  /** Folder the agents work from. Must be inside a T3 project (Cookie adds it as one if not). */
  workspace: string;
  t3Bin: string;
  /** T3 provider and model for each tier (see src/agent/tiers.ts). */
  tierModels: Record<Tier, TierModel>;
  maxConcurrentRuns: number;
  burstQuietMs: number;
  pollIntervalMs: number;
  heartbeatMs: number;
  /** Only post a status message if the run is still going after this long. */
  statusDelayMs: number;
  /** After Cookie answers someone in a channel, their next message within this window (if nobody
   * else spoke in between) is treated as addressed to Cookie. */
  conversationWindowMs: number;
  /** Follow up once on a draft change that hasn't been finalized after this long. */
  draftFollowUpMs: number;
  runTimeoutMs: number;
  dbPath: string;
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${key} must be a positive integer, got "${raw}"`);
  return n;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new Error(`Missing required setting ${key} (see .env.example)`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const adminSlackId = required(env, "ADMIN_SLACK_ID");
  // Empty means open to everyone in the workspace; a list restricts Cookie to those users plus the admin.
  const listed = (env.ALLOWED_SLACK_USER_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowed = listed.length ? new Set([...listed, adminSlackId]) : null;

  const workspace = path.resolve(expandHome(env.COOKIE_WORKSPACE?.trim() || "~/.cookie"));

  return {
    botName: env.BOT_NAME?.trim() || "Cookie",
    slackBotToken: required(env, "SLACK_BOT_TOKEN"),
    slackAppToken: required(env, "SLACK_APP_TOKEN"),
    adminSlackId,
    allowedUserIds: allowed,
    displayName: env.BOT_DISPLAY_NAME?.trim() || env.BOT_NAME?.trim() || "Cookie",
    iconUrl: env.BOT_ICON_URL?.trim() || undefined,
    signatureEmoji: env.COOKIE_EMOJI?.trim().replace(/^:|:$/g, "") || undefined,
    workspace,
    t3Bin: expandHome(env.T3_BIN?.trim() || "~/.t3/bin/t3"),
    tierModels: Object.fromEntries(
      TIERS.map((t) => {
        const raw = env[`TIER_${t.toUpperCase()}`]?.trim();
        return [t, raw ? parseTierModel(raw) : DEFAULT_TIER_MODELS[t]];
      }),
    ) as Record<Tier, TierModel>,
    maxConcurrentRuns: intEnv(env, "MAX_CONCURRENT_RUNS", 5),
    burstQuietMs: intEnv(env, "BURST_QUIET_MS", 15_000),
    pollIntervalMs: intEnv(env, "POLL_INTERVAL_MS", 10_000),
    heartbeatMs: intEnv(env, "HEARTBEAT_MS", 180_000),
    statusDelayMs: intEnv(env, "STATUS_DELAY_MS", 20_000),
    conversationWindowMs: intEnv(env, "CONVERSATION_WINDOW_MS", 5 * 60_000),
    draftFollowUpMs: intEnv(env, "DRAFT_FOLLOWUP_MS", 4 * 3600_000),
    runTimeoutMs: intEnv(env, "RUN_TIMEOUT_MS", 45 * 60_000),
    dbPath: path.resolve(expandHome(env.COOKIE_DB?.trim() || path.join(workspace, "cookie.db"))),
  };
}
