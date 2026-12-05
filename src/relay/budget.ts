// A per-owner budget for the Slack calls workers ask the relay to make. Every worker shares the one
// Slack app's quota, so one machine stuck in a loop (or an agent told to spam) would otherwise use
// it up for the whole team. Each owner gets a token bucket per kind of call: a call takes a token,
// tokens come back at a steady rate, and a call with none left is refused as `ratelimited`, which
// workers already treat as "try again later" (src/slack/transport.ts, retryable).
// See docs/RELAY.md, "Rate limits".

/** The kinds of worker call with a budget of their own. */
export type CallFamily = "post" | "edit" | "read" | "other" | "lookup";

/** A bucket's size (the burst allowed at once) and how many tokens come back each second. */
export interface BucketSpec {
  capacity: number;
  perSecond: number;
}

/**
 * The default budgets, sized from what a worker really does:
 * - post: messages, private-value asks, the Home tab and file uploads. About one a second, with
 *   room for a reply split into several parts and its files.
 * - edit: edits, deletes, reactions and opening or looking up a conversation: the methods Slack
 *   puts in Tier 3 (about 50 a minute for the whole app; see METHOD_TIER in quota.ts), so one
 *   person's refill stays under it. A run's status line is edited at most once a poll (10 s).
 *   Deletes count here, but the relay doesn't charge them: each removes a post that was already
 *   charged, and only once (Relay.callFor).
 * - read: channel history and thread replies. A pickup reads one conversation (a thread is up to
 *   five pages) and up to three calls per pasted message link, so the burst covers a busy pickup;
 *   refilled at 12 a minute, well under Slack's own limit for the whole app.
 * - other: names, channel info, membership, permalinks and the rest. A transcript looks up each
 *   author's name once, so this one allows the largest burst.
 * - lookup: not a call a worker makes, but one the relay makes for it: checking who's in a
 *   conversation it hasn't seen lately (conversations.members, one token a page, or
 *   conversations.info for a DM). Each worker call to a new conversation would otherwise cost Slack
 *   calls of its own, uncharged. Sized so one person's lookups, whatever they call, stay under
 *   Slack's Tier 3 (about 50 a minute): a burst of 20, then 15 a minute. A worker only touches the
 *   few conversations its requests came from, and their member lists are kept for 2 minutes.
 */
export const DEFAULT_BUDGETS: Record<CallFamily, BucketSpec> = {
  post: { capacity: 30, perSecond: 1 },
  edit: { capacity: 30, perSecond: 0.7 },
  read: { capacity: 40, perSecond: 0.2 },
  other: { capacity: 120, perSecond: 2 },
  lookup: { capacity: 20, perSecond: 0.25 },
};

/** Refusals are counted over this window for `stats`. */
export const REFUSAL_WINDOW_MS = 60 * 60_000;
/** At most this many refusal times are kept per bucket (enough to count an hour of them). */
const MAX_REFUSALS_KEPT = 10_000;

/** Which family a worker call belongs to. */
export function familyOf(method: string): CallFamily {
  if (method === "conversations.history" || method === "conversations.replies") return "read";
  if (["chat.postMessage", "relay.askSecret", "relay.publishHome", "files.uploadV2"].includes(method)) return "post";
  if (["chat.update", "chat.delete", "reactions.add", "conversations.open", "conversations.info"].includes(method)) return "edit";
  return "other";
}

interface Bucket {
  tokens: number;
  /** When `tokens` was last brought up to date. */
  at: number;
  /** Times of recent refusals, oldest first. */
  refused: number[];
}

/** One owner's bucket for one family, as `stats` reports it. */
export interface BucketStats {
  owner: string;
  family: CallFamily;
  /** Whole tokens left right now (refills included). */
  tokens: number;
  capacity: number;
  /** Calls refused in the last hour. */
  refusedLastHour: number;
}

export class CallBudget {
  readonly #specs: Record<CallFamily, BucketSpec>;
  readonly #now: () => number;
  /** Buckets by `${owner}:${family}`. */
  readonly #buckets = new Map<string, Bucket>();

  constructor(now: () => number, specs: Record<CallFamily, BucketSpec> = DEFAULT_BUDGETS) {
    this.#now = now;
    this.#specs = specs;
  }

  /** Takes a token for this call. False when the owner has none left for this kind of call. */
  take(owner: string, method: string): boolean {
    return this.takeFrom(owner, familyOf(method));
  }

  /**
   * Takes a token from one kind of call's bucket. False when the owner has none left. `owe`: take
   * it even then, so the bucket goes below zero and refills from there. For the later pages of a
   * member lookup the first token already allowed: it must finish, and the owner pays for it after.
   */
  takeFrom(owner: string, family: CallFamily, owe = false): boolean {
    const now = this.#now();
    const key = `${owner}:${family}`;
    const b = this.#buckets.get(key) ?? { tokens: this.#specs[family].capacity, at: now, refused: [] };
    b.tokens = this.#refilled(b, family, now);
    b.at = now;
    this.#buckets.set(key, b);
    if (b.tokens >= 1 || owe) {
      b.tokens -= 1;
      return true;
    }
    b.refused = b.refused.filter((t) => now - t < REFUSAL_WINDOW_MS);
    if (b.refused.length < MAX_REFUSALS_KEPT) b.refused.push(now);
    return false;
  }

  /**
   * Every bucket in use: tokens left and refusals in the last hour, per owner and family. Read-only:
   * looking doesn't change any bucket. For the admin page.
   */
  stats(): BucketStats[] {
    const now = this.#now();
    return [...this.#buckets].map(([key, b]) => {
      const i = key.lastIndexOf(":");
      const family = key.slice(i + 1) as CallFamily;
      return {
        owner: key.slice(0, i),
        family,
        tokens: Math.floor(this.#refilled(b, family, now)),
        capacity: this.#specs[family].capacity,
        refusedLastHour: b.refused.filter((t) => now - t < REFUSAL_WINDOW_MS).length,
      };
    });
  }

  /** Forgets buckets that are full again and have no recent refusals (they'd start full anyway). */
  sweep(): void {
    const now = this.#now();
    for (const [key, b] of this.#buckets) {
      const family = key.slice(key.lastIndexOf(":") + 1) as CallFamily;
      const full = this.#refilled(b, family, now) >= this.#specs[family].capacity;
      if (full && !b.refused.some((t) => now - t < REFUSAL_WINDOW_MS)) this.#buckets.delete(key);
    }
  }

  #refilled(b: Bucket, family: CallFamily, now: number): number {
    const spec = this.#specs[family];
    return Math.min(spec.capacity, b.tokens + (Math.max(0, now - b.at) / 1000) * spec.perSecond);
  }
}
