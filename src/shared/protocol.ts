// Messages between the relay and a worker (one person's bot): JSON over one WebSocket.
// See docs/RELAY.md, "Protocol".
import type { Sealed } from "./seal.ts";
import type { WidgetEvent } from "../slack/widgets.ts";

/** Why a batch was sent to the worker. */
export type Trigger = "dm" | "mention" | "solo";

/**
 * How long one Slack file may take end to end (Slack to the relay to the worker). Files have no
 * size cap but Slack's own (about 1 GB), so this is generous; a stalled one still ends.
 */
export const FILE_TRANSFER_MS = 30 * 60_000;
/** A Slack file transfer with no new bytes for this long has stalled, and is given up. */
export const FILE_IDLE_MS = 60_000;

export interface SlackFileRef {
  id: string;
  name?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
}

/** The parts of a Slack message event a worker needs. */
export interface SlackMessage {
  channel: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  files?: SlackFileRef[];
  /** Forwarded messages and unfurled message links arrive here. */
  attachments?: unknown[];
}

/** One closed batch of the owner's messages, sent as one request. */
export interface WorkerRequest {
  id: string;
  trigger: Trigger;
  messages: SlackMessage[];
  /** The sender is the only person in this channel besides bots, so replies follow the DM rules. */
  solo?: boolean;
}

export type RelayToWorker =
  /** botHandle: as in hello, so the pairing line names the bot right before the worker is paired. */
  | { type: "pairCode"; code: string; expiresAt: number; botHandle?: string }
  /** botHandle: the Slack app's bot username (what people type after @), so the worker's messages name it right. */
  /** protocol: the relay's `speaks` revision (absent from relays before revisions). */
  | {
      type: "hello";
      botUserId: string;
      botHandle?: string;
      /** The bot's bot ID (revision 6): its posts under a custom name can come back without `user`. */
      botId?: string;
      owner: { id: string; name: string };
      features?: RelayFeatures;
      protocol?: number;
    }
  /** A private value the owner typed into the bot's Slack form, sealed to this worker's key. */
  | { type: "secret"; id: string; requestId: string; label: string; sealed: Sealed }
  | ({ type: "request" } & WorkerRequest)
  /** The owner used a button, menu or form on one of this worker's messages (see src/slack/widgets.ts). */
  | { type: "action"; id: string; event: WidgetEvent }
  /** The owner opened the bot's Home tab: publish it with "relay.publishHome". */
  | { type: "homeOpened" }
  | { type: "result"; id: string; ok: true; data: unknown }
  | { type: "result"; id: string; ok: false; error: string };

export type WorkerToRelay =
  /** An allow-listed Slack call, checked by the relay against the key's owner. */
  | { type: "call"; id: string; method: string; args: Record<string, unknown> }
  /**
   * The worker got a request; the relay stops holding it for a resend. `runId`: the worker's run it
   * started or joined (see RunReport.id), for the admin page; absent when it made none (a lone
   * `stop`, a command, a filtered message) and from workers before it. Optional, no revision: an
   * older relay ignores it, and its absence says nothing about the worker's version.
   */
  | { type: "ack"; id: string; runId?: string }
  /** This worker's public key for sealed values (new each time it starts). */
  | { type: "publicKey"; key: string }
  /** A sealed value was opened and saved (ok), or couldn't be (the owner is asked to try again). */
  | { type: "secretAck"; id: string; ok: boolean }
  /** Revision 4: the worker's live and recent requests, sent whole whenever they change. */
  | { type: "runs"; runs: RunReport[] };

export const RUN_STATUSES = ["queued", "running", "needs_input", "done", "failed"] as const;

/**
 * One of a worker's requests, as the relay's admin page and its offline check see it: where it is,
 * what state it's in and when, never what was asked or answered.
 */
export interface RunReport {
  id: string;
  status: (typeof RUN_STATUSES)[number];
  /** Where it came from: a Jira ticket, or Slack (GitHub `/cook` requests have a Slack thread too). */
  source: "slack" | "jira";
  /** The Slack conversation its thread is in. */
  channel: string;
  /**
   * That conversation's name (no "#"), when it's a channel and the worker knows it, so the admin
   * page can say #name instead of an ID. Optional, no revision: an older relay drops it.
   */
  channelName?: string;
  /** The live status line (⏳), while there is one. */
  statusTs?: string;
  /** When the current turn started. */
  startedAt?: number;
  updatedAt: number;
  /**
   * When its status last changed: how long it has been waiting, say. updatedAt moves on with any
   * bookkeeping (a PR check every few minutes). Optional, no revision: an older relay drops it.
   */
  statusAt?: number;
  /** Finished turns so far. */
  turns: number;
  /** The Slack thread's permalink. */
  link?: string;
}

/**
 * A Slack permalink: https on slack.com or one of its subdomains (a workspace's own). The admin page
 * labels these "Open in Slack", so a link anywhere else isn't kept. admin.js `slackLink` checks the
 * same (a test keeps the two alike).
 */
export function isSlackLink(link: string): boolean {
  if (link.length > 500 || !/^https:\/\/[^\s"<>]+$/.test(link)) return false;
  try {
    const u = new URL(link);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && (u.hostname === "slack.com" || u.hostname.endsWith(".slack.com"));
  } catch {
    return false;
  }
}

/**
 * A Slack channel's name as Slack allows it: lower-case letters in any script (with their combining
 * marks: Devanagari, Thai, accents), digits, - and _, up to 80.
 */
const CHANNEL_NAME = /^[\p{Ll}\p{Lo}\p{M}\p{N}_-]{1,80}$/u;

/** Most reports kept per worker; a worker sends its live requests and the latest finished ones. */
export const MAX_RUN_REPORTS = 100;

/**
 * A worker's run reports, checked field by field: the relay stores them, shows them on its admin
 * page and may edit a status line they name, so nothing passes unchecked. Bad rows are dropped.
 */
export function cleanRunReports(raw: unknown): RunReport[] {
  if (!Array.isArray(raw)) return [];
  const time = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
  const out: RunReport[] = [];
  for (const r of raw.slice(0, MAX_RUN_REPORTS) as Array<Record<string, unknown>>) {
    if (!r || typeof r !== "object") continue;
    const { id, status, source, channel, channelName, statusTs, link, turns } = r;
    const updatedAt = time(r.updatedAt);
    if (typeof id !== "string" || !/^[\w.:-]{1,100}$/.test(id)) continue;
    if (!RUN_STATUSES.includes(status as RunReport["status"]) || (source !== "slack" && source !== "jira")) continue;
    if (typeof channel !== "string" || !/^[CGD][A-Z0-9]{6,}$/.test(channel) || !updatedAt) continue;
    const startedAt = time(r.startedAt);
    const statusAt = time(r.statusAt);
    out.push({
      id,
      status: status as RunReport["status"],
      source,
      channel,
      updatedAt,
      turns: typeof turns === "number" && Number.isSafeInteger(turns) && turns >= 0 && turns < 100_000 ? turns : 0,
      ...(typeof statusTs === "string" && /^\d{10}\.\d{6}$/.test(statusTs) ? { statusTs } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(statusAt ? { statusAt } : {}),
      ...(typeof link === "string" && isSlackLink(link) ? { link } : {}),
      ...(typeof channelName === "string" && CHANNEL_NAME.test(channelName) ? { channelName } : {}),
    });
  }
  return out;
}

/** What this relay supports, sent in hello so a worker only tells its agent about what works. */
export interface RelayFeatures {
  /** The private-value form in Slack (the "relay.askSecret" call). */
  secretForm?: boolean;
  /** Buttons, menus and forms on messages ("widget" on chat.postMessage / chat.update), the Home tab and link prompts. */
  widgets?: boolean;
}

/**
 * The protocol's revision, separate from the release version (see docs/RELAY.md, "Protocol
 * revisions"). `speaks`: the newest revision this code implements. `accepts`: the oldest revision a
 * peer may speak and still work with this code. Bump `speaks` when a message is added or changed;
 * raise `accepts` only when support for older peers is dropped.
 */
export const PROTOCOL = { speaks: 7, accepts: 1 } as const;

/**
 * What each revision added, for a worker deciding what an older relay can take:
 * 2: the `run_retry` widget action (a relay before it refuses the whole post), `GET /me`, `/ready`.
 * 3: the `gh_answer` widget action, the ✍️ Answer form for a GitHub `/cook` turn's questions.
 * 4: the `runs` message: a worker reports its requests' state (for the admin page, and so the relay
 *    can mark a status line on hold when the worker goes offline). An older relay ignores it.
 * 5: the `skills_install` widget action, the Install update button on a new team skills release.
 *    On an older relay (which would refuse the post) the DM says which command installs it instead.
 * 6: the relay labels posts "for <real name> (<member ID>)" and says its bot ID (`botId`) in hello.
 *    A worker on 5 or older finds its own replies by "for <display name>", so in the conversations
 *    it reads, the relay puts that older label back on its posts. An older relay sends no `botId`.
 * 7: the `run_answer`, `run_done` and `run_followup` widget actions: a request waiting for its
 *    owner gets ✍️ Answer and ✅ Done, and a follow-up the agent names gets File an issue / File a
 *    Jira ticket / Dismiss. An older relay would refuse the post, so a worker shows them only on 7+.
 */
export const REVISION = { retryButton: 2, answerForm: 3, runReports: 4, skillsButton: 5, ownerIdLabel: 6, waitButtons: 7 } as const;

/** A Slack bot ID ("B…"), as hello's `botId` carries it. */
export const BOT_ID = /^B[A-Z0-9]{6,}$/;

/** The header a worker sends its `speaks` revision in when it connects. */
export const PROTOCOL_HEADER = "x-relay-protocol";
/** The header a worker sends its release version in (package.json), for the admin's roster. */
export const VERSION_HEADER = "x-worker-version";
/** An invite token (from the admin's invite DM): pairs the connecting key with no code. Older relays ignore it. */
export const INVITE_HEADER = "x-worker-invite";

/** A peer's revision as sent. Peers from before revisions send none, and count as revision 1. */
export function peerRevision(sent: unknown): number {
  const n = typeof sent === "number" ? sent : typeof sent === "string" && /^\d+$/.test(sent) ? Number(sent) : NaN;
  return Number.isSafeInteger(n) ? n : 1;
}

/** WebSocket close codes the relay uses. */
export const CLOSE = {
  /** Pairing code expired or the key was never paired. */
  unpaired: 4001,
  /** A newer connection with the same key took over. */
  replaced: 4002,
  /** The key was revoked (admin `revoke`, or the person sent `unpair`). */
  revoked: 4003,
  /** The worker speaks an older protocol revision than the relay accepts. */
  outdated: 4004,
} as const;

/** Keeps only the fields a worker needs from a raw Slack event. */
export function pickMessage(e: Record<string, unknown>): SlackMessage {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const files = Array.isArray(e.files)
    ? (e.files as Array<Record<string, unknown>>)
        .filter((f) => f && typeof f.id === "string")
        .map((f) => ({
          id: f.id as string,
          name: str(f.name),
          size: typeof f.size === "number" ? f.size : undefined,
        }))
    : undefined;
  return {
    channel: String(e.channel ?? ""),
    channel_type: str(e.channel_type),
    user: str(e.user),
    bot_id: str(e.bot_id),
    subtype: str(e.subtype),
    text: str(e.text) ?? "",
    ts: String(e.ts ?? ""),
    thread_ts: str(e.thread_ts),
    ...(files?.length ? { files } : {}),
    ...(Array.isArray(e.attachments) ? { attachments: e.attachments } : {}),
  };
}
