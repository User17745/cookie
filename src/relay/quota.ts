// Keeping the relay inside Slack's rate limits, and showing how close it is. Every worker shares one
// bot token, so one person's burst used to pause Slack for everyone. Three parts:
// - two Slack clients, one for reads and one for posts (`clientFor`): Bolt's client pauses its whole
//   queue on a 429, so a read limit (someone's agent paging a long channel) no longer stops replies;
// - StatusEdits: merges a run's status-line edits (chat.update) so each message is edited at most
//   once every 30 s, inside an overall chat.update budget;
// - SlackQuota: counts calls per method, per owner, and the 429s, for the admin page's "Slack quota".
// See docs/RELAY.md, "Rate limits".
import type { CallFamily } from "./budget.ts";

/** Which of the relay's two Slack clients a call goes through. */
export type SlackClientName = "reads" | "posts";

/**
 * Methods that only read. They go through their own client, so a 429 on one of them pauses reads
 * only. Everything else (posts, edits, deletes, reactions, uploads, views) goes through "posts".
 */
export const READ_METHODS: ReadonlySet<string> = new Set([
  "auth.test",
  "conversations.history",
  "conversations.replies",
  "conversations.members",
  "conversations.info",
  "users.info",
  "files.info",
  "chat.getPermalink",
]);

/** The client a Slack method goes through. Chosen by method, since Slack limits each method on its own. */
export function clientFor(method: string): SlackClientName {
  return READ_METHODS.has(method) ? "reads" : "posts";
}

/** A Slack Web API client, as far as the relay uses it (Bolt's WebClient in production). */
export interface ApiCaller {
  apiCall(method: string, args: Record<string, unknown>): Promise<any>;
}

/** One `call` over the two clients: each method goes through the client `clientFor` picks. */
export function splitCalls(clients: Record<SlackClientName, ApiCaller>): (method: string, args: Record<string, unknown>) => Promise<any> {
  return (method, args) => clients[clientFor(method)].apiCall(method, args);
}

/**
 * Slack's rate-limit tiers, as calls a minute per method for one app in one workspace. From Slack's
 * documentation ("Rate limits"), not measured here, so the page calls them approximate. Slack lets
 * short bursts above them through.
 */
export const TIER_PER_MINUTE: Readonly<Record<1 | 2 | 3 | 4, number>> = { 1: 1, 2: 20, 3: 50, 4: 100 };

/**
 * The tier of each method the relay calls, as Slack's method pages gave them when this was written;
 * Slack can change them, so check there before relying on one. A method not listed (such as
 * chat.postMessage, which Slack limits to about one message a second per channel instead) is shown
 * without a bar rather than against a guessed limit.
 */
export const METHOD_TIER: Readonly<Record<string, 1 | 2 | 3 | 4>> = {
  "conversations.history": 3,
  "conversations.replies": 3,
  "conversations.info": 3,
  "conversations.open": 3,
  "chat.update": 3,
  "chat.delete": 3,
  "reactions.add": 3,
  "conversations.members": 4,
  "users.info": 4,
  "files.info": 4,
  "chat.postEphemeral": 4,
  "views.open": 4,
  "views.publish": 4,
};

/** How far back "top callers" looks. */
export const OWNER_WINDOW_MS = 10 * 60_000;
/** How many 429s the page lists (newest first). */
const RECENT_LIMITS = 20;
/** How many owners "top callers" lists. */
const TOP_OWNERS = 10;

/** A 429 from Slack: which call, on which client, how long Slack asked to wait, and when. */
export interface RateLimitHit {
  at: number;
  client: SlackClientName;
  method: string;
  retrySec: number;
}

/** One method's calls in the last minute, against its tier's limit when it has one. */
export interface MethodUse {
  method: string;
  client: SlackClientName;
  lastMinute: number;
  tier?: 1 | 2 | 3 | 4;
  /** Slack's documented limit for the tier, a minute. Approximate. */
  limit?: number;
}

/**
 * One owner's worker calls in the last 10 minutes (refused ones not counted), and how many of their
 * calls the relay refused in the last hour for going over their budget (src/relay/budget.ts): in
 * all, and by kind of call.
 */
export interface OwnerUse {
  owner: string;
  calls: number;
  refused: number;
  /** Refusals in the last hour by kind of call (only kinds with some), e.g. { read: 3, lookup: 1 }. */
  refusedBy: Partial<Record<CallFamily, number>>;
  /** Their emptiest budget now (tokens left of its capacity); absent when every one is full. Filled in by Relay.quotaView. */
  lowest?: { family: CallFamily; tokens: number; capacity: number };
}

/** What the admin page's "Slack quota" section shows. No message text, IDs only for owners. */
export interface QuotaView {
  methods: MethodUse[];
  recentLimits: RateLimitHit[];
  /** Clients Slack has paused, with when the wait ends. Empty when nothing is paused. */
  paused: Array<{ client: SlackClientName; until: number }>;
  topOwners: OwnerUse[];
  edits: EditStats;
}

/** Drops timestamps at or before `since` from the front of a sorted list. */
function prune(times: number[], since: number): void {
  let i = 0;
  while (i < times.length && times[i]! <= since) i++;
  if (i) times.splice(0, i);
}

/**
 * Counts the relay's Slack calls and Slack's 429s, in memory (a restart starts it again). The relay
 * counts every call it makes; main.ts reports the 429s from both clients.
 */
export class SlackQuota {
  readonly #now: () => number;
  /** Call times in the last minute, by method. */
  readonly #calls = new Map<string, number[]>();
  /** Worker call times in the last 10 minutes, by owner. */
  readonly #owners = new Map<string, number[]>();
  readonly #limits: RateLimitHit[] = [];
  /** When each client's current wait ends (0: not paused). */
  readonly #pausedUntil: Record<SlackClientName, number> = { reads: 0, posts: 0 };

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** One Slack call made by the relay (for a worker or itself). */
  called(method: string): void {
    const now = this.#now();
    const times = this.#calls.get(method) ?? [];
    prune(times, now - 60_000);
    times.push(now);
    this.#calls.set(method, times);
  }

  /** One call a worker asked the relay to make for its owner, counted once its budget allowed it. */
  calledFor(owner: string): void {
    const now = this.#now();
    const times = this.#owners.get(owner) ?? [];
    prune(times, now - OWNER_WINDOW_MS);
    times.push(now);
    this.#owners.set(owner, times);
  }

  /** Slack answered 429: the client waits `retrySec` (a 429 during a wait can only extend it). */
  rateLimited(client: SlackClientName, method: string, retrySec: number): void {
    const now = this.#now();
    this.#limits.unshift({ at: now, client, method, retrySec });
    if (this.#limits.length > RECENT_LIMITS) this.#limits.length = RECENT_LIMITS;
    this.#pausedUntil[client] = Math.max(this.#pausedUntil[client], now + retrySec * 1000);
  }

  /** True while Slack has asked this client to wait. */
  paused(client: SlackClientName): boolean {
    return this.#pausedUntil[client] > this.#now();
  }

  /** chat.update calls made in the last minute (the budget StatusEdits keeps to). */
  lastMinute(method: string): number {
    const times = this.#calls.get(method);
    if (!times) return 0;
    prune(times, this.#now() - 60_000);
    return times.length;
  }

  /**
   * What the admin page shows. `edits` comes from the relay's StatusEdits, `refused` from its
   * per-owner budget: calls refused in the last hour, by owner and kind of call. Anyone with
   * refusals is listed under top callers even when they aren't among the busiest, since that's who
   * the admin wants to see.
   */
  view(edits: EditStats, refused: ReadonlyMap<string, Partial<Record<CallFamily, number>>> = new Map()): QuotaView {
    const now = this.#now();
    const methods: MethodUse[] = [];
    for (const [method, times] of this.#calls) {
      prune(times, now - 60_000);
      if (!times.length) {
        this.#calls.delete(method);
        continue;
      }
      const tier = METHOD_TIER[method];
      methods.push({ method, client: clientFor(method), lastMinute: times.length, ...(tier ? { tier, limit: TIER_PER_MINUTE[tier] } : {}) });
    }
    methods.sort((a, b) => b.lastMinute - a.lastMinute || a.method.localeCompare(b.method));
    const owners: OwnerUse[] = [];
    /** An owner's refusals: in all, and by kind (kinds with none left out). */
    const refusals = (owner: string) => {
      const refusedBy: Partial<Record<CallFamily, number>> = {};
      for (const [family, n] of Object.entries(refused.get(owner) ?? {})) if (n) refusedBy[family as CallFamily] = n;
      return { refused: Object.values(refusedBy).reduce((a, b) => a + b, 0), refusedBy };
    };
    for (const [owner, times] of this.#owners) {
      prune(times, now - OWNER_WINDOW_MS);
      if (times.length) owners.push({ owner, calls: times.length, ...refusals(owner) });
      else this.#owners.delete(owner);
    }
    for (const owner of refused.keys()) {
      const r = refusals(owner);
      if (r.refused > 0 && !this.#owners.has(owner)) owners.push({ owner, calls: 0, ...r });
    }
    owners.sort((a, b) => b.calls - a.calls || a.owner.localeCompare(b.owner));
    const topOwners = owners.filter((o, i) => i < TOP_OWNERS || o.refused > 0);
    const paused = (["reads", "posts"] as const).filter((c) => this.#pausedUntil[c] > now).map((client) => ({ client, until: this.#pausedUntil[client] }));
    return { methods, recentLimits: [...this.#limits], paused, topOwners, edits };
  }
}

/** A run's status line is edited at most this often; edits in between are merged into the latest. */
export const STATUS_EDIT_GAP_MS = 30_000;
/**
 * chat.update calls a minute across the relay, below Slack's Tier 3 (about 50), leaving room for
 * edits that go at once. Past it, status-line edits wait even when their 30 s are up.
 */
export const UPDATE_BUDGET_PER_MINUTE = 40;
/** A message not edited for this long is forgotten; its next edit counts as a first edit. */
export const FORGET_EDITS_MS = 15 * 60_000;

/** How status-line merging has gone since the relay started. */
export interface EditStats {
  /** Edits waiting now. */
  waiting: number;
  /** Edits replaced by a newer one before they were sent: Slack calls saved. */
  saved: number;
  /** Edits sent after waiting. */
  delayed: number;
}

interface WaitingEdit {
  owner: string;
  send: () => Promise<unknown>;
}

/**
 * Merges status-line edits. An edit is a status-line edit when it carries the same buttons as the
 * last edit sent to that message: only its text changes (a run's ⏳ timeline). The relay passes the
 * buttons only for a run's status line (it has Stop), so other edits, such as cards, go at once.
 * Such an edit waits until 30 s after the last one, and a newer one replaces it, so only the latest
 * text is sent. Anything else goes at once: an edit with no buttons (a finished run's line), one
 * that adds, removes or changes buttons, and the first edit the relay sees for a message. A waiting
 * edit is never dropped, only replaced; `flush` sends it when it's due, and `flush(true)` on
 * shutdown. Sends to one message go one at a time, in order, so an older text can't land last.
 */
export class StatusEdits {
  readonly #now: () => number;
  /** chat.update calls in the last minute (from SlackQuota). */
  readonly #updatesLastMinute: () => number;
  readonly #onError: (key: string, err: unknown) => void;
  /** The last edit sent to each message (`${channel}:${ts}`): when, and its buttons. */
  readonly #last = new Map<string, { at: number; widget: string }>();
  readonly #waiting = new Map<string, WaitingEdit>();
  /** The send in progress for each message, so the next one starts after it. */
  readonly #sending = new Map<string, Promise<unknown>>();
  #saved = 0;
  #delayed = 0;

  constructor(o: { now: () => number; updatesLastMinute: () => number; onError: (key: string, err: unknown) => void }) {
    this.#now = o.now;
    this.#updatesLastMinute = o.updatesLastMinute;
    this.#onError = o.onError;
  }

  /**
   * Sends an edit now, or keeps it to send later. `widget` is the edit's buttons as the worker sent
   * them (JSON), or null for none. Resolves to Slack's answer, or to `undefined` when it was kept.
   */
  async submit(key: string, owner: string, widget: string | null, send: () => Promise<unknown>): Promise<unknown> {
    const last = this.#last.get(key);
    const statusLine = widget !== null && last?.widget === widget;
    if (statusLine && (this.#waiting.has(key) || this.#now() - last.at < STATUS_EDIT_GAP_MS || this.#overBudget())) {
      if (this.#waiting.has(key)) this.#saved++;
      this.#waiting.set(key, { owner, send });
      return undefined;
    }
    // This edit is newer than any waiting one, which would only overwrite it.
    if (this.#waiting.delete(key)) this.#saved++;
    return this.#send(key, widget, send);
  }

  /**
   * Sends waiting edits whose 30 s are up, oldest first, while the budget allows. `all` sends every
   * one regardless (on shutdown). Also forgets messages not edited for a while.
   */
  async flush(all = false): Promise<void> {
    const now = this.#now();
    const sends: Array<Promise<unknown>> = [];
    // Counted here as they're started: the calls themselves are only counted once Slack is called.
    let room = UPDATE_BUDGET_PER_MINUTE - this.#updatesLastMinute();
    for (const [key, edit] of this.#waiting) {
      const last = this.#last.get(key);
      if (!all && ((last && now - last.at < STATUS_EDIT_GAP_MS) || room <= 0)) continue;
      room--;
      this.#waiting.delete(key);
      this.#delayed++;
      sends.push(
        this.#send(key, last?.widget ?? null, edit.send).catch((err) => {
          // Its worker was told ok long ago: forget the message, so its next edit goes at once and
          // that answer, ok or not, reaches the worker.
          this.#last.delete(key);
          this.#onError(key, err);
        }),
      );
    }
    // Kept well past the 30 s gap: a run editing every 30 s or more must still count as a status
    // line (and so keep to the budget), not as a message's first edit.
    for (const [key, last] of this.#last) if (now - last.at >= FORGET_EDITS_MS && !this.#waiting.has(key)) this.#last.delete(key);
    await Promise.all(sends);
  }

  /** Forgets a message (it was deleted, or the relay edited it itself). */
  drop(key: string): void {
    this.#waiting.delete(key);
    this.#last.delete(key);
  }

  /** Forgets an owner's waiting edits (they were revoked or unpaired). */
  dropOwner(owner: string): void {
    for (const [key, edit] of this.#waiting) if (edit.owner === owner) this.#waiting.delete(key);
  }

  stats(): EditStats {
    return { waiting: this.#waiting.size, saved: this.#saved, delayed: this.#delayed };
  }

  #overBudget(): boolean {
    return this.#updatesLastMinute() >= UPDATE_BUDGET_PER_MINUTE;
  }

  /** Sends after any send already going to the same message. */
  #send(key: string, widget: string | null, send: () => Promise<unknown>): Promise<unknown> {
    this.#last.set(key, { at: this.#now(), widget: widget ?? "" });
    const before = this.#sending.get(key) ?? Promise.resolve();
    const p = before.catch(() => {}).then(send);
    this.#sending.set(key, p);
    const done = () => {
      if (this.#sending.get(key) === p) this.#sending.delete(key);
    };
    p.then(done, done);
    return p;
  }
}
