// Messages between the relay and a worker (one person's bot): JSON over one WebSocket.
// See docs/RELAY.md, "Protocol".
import type { Sealed } from "./seal.ts";
import type { WidgetEvent } from "../slack/widgets.ts";

/** Why a batch was sent to the worker. */
export type Trigger = "dm" | "mention" | "solo";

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
  | { type: "pairCode"; code: string; expiresAt: number }
  /** botHandle: the Slack app's bot username (what people type after @), so the worker's messages name it right. */
  /** protocol: the relay's `speaks` revision (absent from relays before revisions). */
  | { type: "hello"; botUserId: string; botHandle?: string; owner: { id: string; name: string }; features?: RelayFeatures; protocol?: number }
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
  /** The worker got a request; the relay stops holding it for a resend. */
  | { type: "ack"; id: string }
  /** This worker's public key for sealed values (new each time it starts). */
  | { type: "publicKey"; key: string }
  /** A sealed value was opened and saved (ok), or couldn't be (the owner is asked to try again). */
  | { type: "secretAck"; id: string; ok: boolean };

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
export const PROTOCOL = { speaks: 3, accepts: 1 } as const;

/**
 * What each revision added, for a worker deciding what an older relay can take:
 * 2: the `run_retry` widget action (a relay before it refuses the whole post), `GET /me`, `/ready`.
 * 3: the `gh_answer` widget action, the ✍️ Answer form for a GitHub `/cook` turn's questions.
 */
export const REVISION = { retryButton: 2, answerForm: 3 } as const;

/** The header a worker sends its `speaks` revision in when it connects. */
export const PROTOCOL_HEADER = "x-relay-protocol";
/** The header a worker sends its release version in (package.json), for the admin's roster. */
export const VERSION_HEADER = "x-worker-version";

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
