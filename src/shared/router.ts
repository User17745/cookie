// When the bot acts, and how a person's messages are batched into one request. Used by the relay
// (for everyone) and by a standalone worker (for its one owner), so both behave the same.
// The rules are in docs/RELAY.md, "When the bot acts".
import { BurstCollector, quietWindowFor } from "../slack/burst.ts";
import { pickOpening } from "../copy/lines.ts";
import { pickMessage, type SlackMessage, type Trigger } from "./protocol.ts";

// Edits, deletions, joins and bot posts never trigger anything. Plain messages, file shares, /me
// messages and thread replies sent with "Also send to channel" (thread_broadcast) do.
const ACTED_ON_SUBTYPES = new Set([undefined, "file_share", "me_message", "thread_broadcast"]);

export type Decision =
  | { kind: "ignore" }
  /** A short "thanks!" or "great": react, don't start a request. */
  | { kind: "thanks" }
  /** Add to the sender's batch here. `first` is true when this message opened the batch. */
  | { kind: "collect"; key: string; trigger: Trigger; first: boolean };

export interface DecideContext {
  botUserId: string;
  hasOpenBatch: (key: string) => boolean;
  /** True when the sender is the only human in the channel (cached by the caller). */
  isSolo: (channel: string) => Promise<boolean>;
}

/** The batch a message belongs to: one per sender per place (a thread, or a channel's top level). */
export function batchKey(m: SlackMessage): string {
  const inThread = !!m.thread_ts && m.thread_ts !== m.ts;
  return `${m.channel}:${inThread ? m.thread_ts : "top"}:${m.user}`;
}

export function mentions(m: SlackMessage, botUserId: string): boolean {
  return !!botUserId && (m.text ?? "").includes(`<@${botUserId}>`);
}

/**
 * An edit that newly @mentions the bot (a wrong tag corrected, or a forgotten one added) counts as
 * the message being sent now. Returns the edited message, or null for any other event, including
 * edits to a message that already mentioned the bot (it was handled when first sent).
 */
export function mentionAddedByEdit(event: Record<string, unknown>, botUserId: string): SlackMessage | null {
  if (event.subtype !== "message_changed") return null;
  const after = event.message as Record<string, unknown> | undefined;
  const before = event.previous_message as Record<string, unknown> | undefined;
  if (!after || typeof after !== "object") return null;
  const m = pickMessage({ ...after, channel: event.channel, channel_type: event.channel_type });
  if (!mentions(m, botUserId)) return null;
  if (before && typeof before === "object" && mentions(pickMessage(before), botUserId)) return null;
  return m;
}

export function stripMention(text: string, botUserId: string): string {
  return text.replaceAll(`<@${botUserId}>`, "").replace(/\s+/g, " ").trim();
}

/** True for a person's own message, not a bot's or the bot's, and not an edit or a join. */
export function isFromPerson(m: SlackMessage, botUserId: string): boolean {
  return !!m.user && !m.bot_id && m.user !== botUserId && ACTED_ON_SUBTYPES.has(m.subtype);
}

/**
 * Decides what a message means for its sender's worker:
 * - DMs with the bot: every message.
 * - Channels, private channels, group DMs and threads: only messages that @mention the bot.
 * - Channels where the sender is the only human: every message, like a DM.
 * - Once a batch is open, the sender's next messages in the same place join it, tagged or not.
 * - A bare @mention counts too: it points at the message the sender posted just before it.
 */
export async function decide(m: SlackMessage, ctx: DecideContext): Promise<Decision> {
  if (!isFromPerson(m, ctx.botUserId)) return { kind: "ignore" };
  const text = stripMention(m.text ?? "", ctx.botUserId);
  const hasFiles = !!m.files?.length || !!m.attachments?.length;
  // A bare @mention ("@bot" sent right after their message) is still a request: the worker
  // treats the sender's message just before it as what they're asking.
  if (!text && !hasFiles && !mentions(m, ctx.botUserId)) return { kind: "ignore" };

  const key = batchKey(m);
  const continuing = ctx.hasOpenBatch(key);
  let trigger: Trigger | null = null;
  if (m.channel_type === "im") trigger = "dm";
  else if (mentions(m, ctx.botUserId)) trigger = "mention";
  else if (!continuing && (await ctx.isSolo(m.channel))) trigger = "solo";
  if (!trigger && !continuing) return { kind: "ignore" };

  if (!continuing && !hasFiles && !pickOpening(text).run) return { kind: "thanks" };
  // A continuing message keeps the batch's own trigger; this one is only used for a new batch.
  return { kind: "collect", key, trigger: trigger ?? "mention", first: !continuing };
}

interface Item {
  owner: string;
  trigger: Trigger;
  message: SlackMessage;
}

/**
 * Collects each sender's messages and hands over the batch once they pause. The wait adapts to
 * how the latest message ends (see quietWindowFor): "go" sends now, "…" or "and" waits longer.
 */
export class Batcher {
  readonly #bursts: BurstCollector<Item>;

  constructor(quietMs: number, onBatch: (owner: string, trigger: Trigger, messages: SlackMessage[]) => void) {
    this.#bursts = new BurstCollector<Item>(
      // "fix this @bot" should be judged by "fix this", not by the mention at the end.
      (item) => quietWindowFor((item.message.text ?? "").replace(/<@[A-Z0-9]+>/g, " ").trim(), quietMs),
      (_key, items) =>
        onBatch(
          items[0]!.owner,
          items[0]!.trigger,
          items.map((i) => i.message),
        ),
    );
  }

  has(key: string): boolean {
    return this.#bursts.has(key);
  }

  /** Adds a message; returns how many messages the batch now holds. */
  add(key: string, trigger: Trigger, message: SlackMessage): number {
    return this.#bursts.add(key, { owner: message.user!, trigger, message });
  }

  flushAll(): void {
    this.#bursts.flushAll();
  }
}

/** How long a Slack event ID is remembered. Slack's retries of an unanswered event come within minutes. */
const EVENT_MEMORY_MS = 60 * 60_000;

/**
 * Slack event IDs already handled, so an event Slack delivers twice (a retry, a Socket Mode
 * reconnect) doesn't become a second request. Keyed by `event_id`, not by message timestamp: an
 * edit that adds the tag is a new event about the same message, and must still count.
 */
export class SeenEvents {
  /** Event ID → when it arrived. A Map keeps arrival order, so the oldest are at the front. */
  readonly #seen = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** True the first time an event ID arrives; false for a repeat. An event without an ID always counts. */
  first(eventId: string | undefined): boolean {
    const now = this.#now();
    for (const [id, at] of this.#seen) {
      if (now - at < EVENT_MEMORY_MS) break;
      this.#seen.delete(id);
    }
    if (!eventId) return true;
    if (this.#seen.has(eventId)) return false;
    this.#seen.set(eventId, now);
    return true;
  }
}
