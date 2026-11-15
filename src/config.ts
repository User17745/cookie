import os from "node:os";
import path from "node:path";

export interface Config {
  botName: string;
  slackBotToken: string;
  slackAppToken: string;
  /** Slack user ID of the bot owner: gets failure DMs and is the only user allowed production-data tools. */
  adminSlackId: string;
  /** Slack user IDs allowed to use Cookie. Always includes the admin. */
  allowedUserIds: Set<string>;
  /** Folder the agents work from. Must be inside a T3 project (Cookie adds it as one if not). */
  workspace: string;
  t3Bin: string;
  /** Optional T3 provider instance id and model; when unset, T3's project defaults apply. */
  provider?: string;
  model?: string;
  maxConcurrentRuns: number;
  burstQuietMs: number;
  pollIntervalMs: number;
  heartbeatMs: number;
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
  const allowed = new Set(
    (env.ALLOWED_SLACK_USER_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  allowed.add(adminSlackId);

  const workspace = path.resolve(expandHome(env.COOKIE_WORKSPACE?.trim() || "~/.cookie"));

  return {
    botName: env.BOT_NAME?.trim() || "Cookie",
    slackBotToken: required(env, "SLACK_BOT_TOKEN"),
    slackAppToken: required(env, "SLACK_APP_TOKEN"),
    adminSlackId,
    allowedUserIds: allowed,
    workspace,
    t3Bin: expandHome(env.T3_BIN?.trim() || "~/.t3/bin/t3"),
    provider: env.T3_PROVIDER?.trim() || undefined,
    model: env.T3_MODEL?.trim() || undefined,
    maxConcurrentRuns: intEnv(env, "MAX_CONCURRENT_RUNS", 5),
    burstQuietMs: intEnv(env, "BURST_QUIET_MS", 15_000),
    pollIntervalMs: intEnv(env, "POLL_INTERVAL_MS", 10_000),
    heartbeatMs: intEnv(env, "HEARTBEAT_MS", 180_000),
    runTimeoutMs: intEnv(env, "RUN_TIMEOUT_MS", 45 * 60_000),
    dbPath: path.resolve(expandHome(env.COOKIE_DB?.trim() || path.join(workspace, "cookie.db"))),
  };
}
