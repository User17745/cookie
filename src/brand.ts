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
 * The emoji the bot signs its replies with when BOT_EMOJI isn't set: a custom emoji named after the
 * product (`:cookie:`). Not derived from the handle, which is the Slack bot's username and could
 * name an emoji that doesn't exist.
 */
export const DEFAULT_EMOJI = "cookie";

/**
 * The default word that hands a Jira ticket or a GitHub thread over (the name in lower case, as in
 * `/cookie`), and its short form, which works too while the trigger is this default (`/cook`).
 */
export const DEFAULT_TRIGGER = NAME.toLowerCase();
export const SHORT_TRIGGER = "cook";

/** The project's GitHub repo (owner/name): where its guides and install scripts are served from by default. */
export const REPO = "User17745/cookie";
/** A file in the project's repo on GitHub, e.g. docUrl("docs/INSTALL.md"), optionally with an #anchor. */
export const docUrl = (file: string): string => `https://github.com/${REPO}/blob/main/${file}`;
/** Where install.sh and install.ps1 are served from unless RELAY_SCRIPT_BASE says otherwise. */
export const SCRIPT_BASE = `https://raw.githubusercontent.com/${REPO}/main`;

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
  /**
   * The folder new branches go under in relayed runs (`<prefix>/<type>/<ticket>-<slug>`), so a branch
   * shows it came through the bot. BRANCH_PREFIX overrides it, made safe for a git branch the same
   * way (inner slashes kept, so "team/bot" works); without it, the bot's name. Either way: lower
   * case, spaces as dashes, only [a-z0-9-] in each part, no empty parts.
   */
  get branchPrefix(): string {
    const slug = (s: string) =>
      s
        .toLowerCase()
        .replace(/\s+/g, "-")
        .replace(/[^a-z0-9-]/g, "")
        .replace(/^-+|-+$/g, "");
    const own = (process.env.BRANCH_PREFIX ?? "").split("/").map(slug).filter(Boolean).join("/");
    return own || slug(brand.name) || DEFAULT_TRIGGER;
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
