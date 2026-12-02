// The product's name, in one place. Everything people see (Slack messages, T3 thread titles, log
// lines) and every name on disk (folders, service labels, log files) comes from here, so a rename
// is a change to this file.
//
// BOT_NAME and BOT_HANDLE override the name and the @-handle without a code change. They're read
// when used, not at import: the worker loads its env files after its imports have run.
import os from "node:os";
import path from "node:path";

/** The default name. */
const NAME = "Cookie";

/**
 * Names on disk and for services. Kept apart from the older `cookie-slack` bot, which uses
 * `.cookie`, `cookie.log` and `com.user17745.cookie` on the same machines.
 */
export const SLUG = "cookiebot";

export const brand = {
  /** Shown in Slack messages, T3 thread titles and transcripts. */
  get name(): string {
    return process.env.BOT_NAME?.trim() || NAME;
  },
  /** What people type to tag the bot in Slack, without the @. The Slack app's bot user sets it. */
  get handle(): string {
    return process.env.BOT_HANDLE?.trim().replace(/^@/, "") || brand.name.toLowerCase();
  },
  /** Log line prefix. */
  get tag(): string {
    return `[${SLUG}]`;
  },
};

/** The worker's home: its env file, key, installed app and default workspace. */
export const workerHome = (): string => path.join(os.homedir(), `.${SLUG}`);
/** The relay's own state (relay.db). */
export const relayHome = (): string => path.join(os.homedir(), `.${SLUG}-relay`);
/**
 * The worker's own folder inside the workspace: `inbox/`, `runs/` and `secrets/` live here, so
 * what the worker clears out is only ever its own, even when the workspace is a folder of repos.
 */
export const workspaceData = (workspace: string): string => path.join(workspace, `.${SLUG}`);
