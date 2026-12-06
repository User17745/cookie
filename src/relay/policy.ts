// The allow-list: which Slack calls a worker may make, and under what conditions. Workers are
// untrusted (someone's machine running code they can change), so the relay never lets a worker
// do more than its owner could do or see in Slack. See docs/RELAY.md, "Slack calls: the allow-list".
//
// Every call is rebuilt from an explicit list of arguments; nothing the worker sends is passed
// through blindly (so it can't set username, icon_url, blocks, or another channel).

import { cleanWidget } from "../slack/widgets.ts";
import { redactText } from "./redact.ts";
import { maskSecrets } from "../shared/secrets.ts";
import { defuseBroadcasts } from "../slack/blocks.ts";

export class PolicyError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface PolicyContext {
  owner: { id: string; name: string };
  /** True when the owner is a member of the conversation. */
  isMember: (channel: string) => Promise<boolean>;
  /** Which owner's worker posted a message, if the relay recorded it. */
  postOwner: (channel: string, ts: string) => string | undefined;
  /** What the owner's worker may read in this conversation right now (see ReadGrant). */
  reads: (channel: string) => ReadGrant[];
  /** True when the conversation is shared with another organisation and the relay doesn't allow that. */
  isExternal: (channel: string) => Promise<boolean>;
}

/**
 * Something the owner's worker may read, because the relay sent it a request there. A worker reads
 * only the conversation it was called into and the messages its owner linked to, nothing else.
 * See docs/RELAY.md, "Slack calls: the allow-list".
 */
export interface ReadGrant {
  /**
   * - history: the channel's messages up to `ts` (the request's last message), going back 24 hours
   *   from `from` (its first message). For a request at the top level of a channel or DM.
   * - thread: the replies under `ts`. For a request in that thread, or a follow-up to one there.
   * - message: the one message at `ts`, and the replies under it (a pasted message link).
   */
  kind: "history" | "thread" | "message";
  ts: string;
  /** history only: the request's first message. */
  from?: string;
  /** thread only: the replies may be read page by page (the thread the bot was called into). */
  paging?: boolean;
  /** Messages read (or reserved by a read on its way) through this grant so far, and the most it allows. */
  served: number;
  cap: number;
}

/** A vetted call. `footer` (chat.postMessage / chat.update) is turned into blocks by the relay. */
export interface VettedCall {
  method: string;
  args: Record<string, unknown>;
  /** The relay must record the posted message as this owner's. */
  recordPost?: boolean;
  /** A read: `reserved` messages were charged to this grant; the relay corrects it to what Slack returned. */
  grant?: ReadGrant;
  reserved?: number;
}

/** How far back a request's channel history reaches, in seconds (the worker reads the last 24 hours). */
export const HISTORY_WINDOW_S = 24 * 3600;
/** Most messages one history read returns (the worker reads the last 50). */
export const HISTORY_LIMIT = 50;
/** Most replies one page returns (the worker reads threads 200 at a time). */
export const REPLIES_LIMIT = 200;
/** Most replies one read of a linked message returns (the message and the 50 replies under it). */
export const LINKED_LIMIT = 51;

/**
 * True when Slack's conversations.info says a conversation is shared with another organisation
 * (Slack Connect), or is being shared: `is_ext_shared`, `is_pending_ext_shared`, or `is_shared`
 * without `is_org_shared` (shared, but not just across one Enterprise Grid org). Errs toward true.
 */
export function sharedOutside(info: Record<string, unknown> | undefined): boolean {
  if (!info) return false;
  return info.is_ext_shared === true || info.is_pending_ext_shared === true || (info.is_shared === true && info.is_org_shared !== true);
}

// Conversation IDs only: C (channel), G (private channel / group DM), D (DM). A user ID (U…/W…)
// as `channel` would make chat.postMessage open a DM with anyone, bypassing conversations.open.
const CONVERSATION = /^[CGD][A-Z0-9]{6,}$/;
const USER = /^[UW][A-Z0-9]{6,}$/;
const TS = /^\d{10}\.\d{6}$/;
const EMOJI = /^[a-z0-9_+'-]{1,100}$/;
const MAX_TEXT = 39_000;

export async function vetCall(method: string, raw: unknown, ctx: PolicyContext): Promise<VettedCall> {
  const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (k: string, re?: RegExp): string | undefined => {
    const v = a[k];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string" || (re && !re.test(v))) throw new PolicyError(`invalid_arguments: ${k}`);
    return v;
  };
  const need = (k: string, re?: RegExp): string => {
    const v = str(k, re);
    if (v === undefined) throw new PolicyError(`invalid_arguments: ${k}`);
    return v;
  };
  const int = (k: string, max: number): number | undefined => {
    const v = a[k];
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new PolicyError(`invalid_arguments: ${k}`);
    return Math.min(v, max);
  };
  const text = (k: string): string => {
    const v = need(k);
    if (v.length > MAX_TEXT) throw new PolicyError(`invalid_arguments: ${k} too long`);
    return v;
  };
  const member = async (): Promise<string> => {
    const channel = need("channel", CONVERSATION);
    if (!(await ctx.isMember(channel))) throw new PolicyError("not_in_channel");
    return channel;
  };
  /** A Slack timestamp as a number; refused when it isn't one. */
  const time = (k: string): number | undefined => {
    const v = str(k);
    if (v === undefined) return undefined;
    if (!/^\d{1,12}(\.\d{1,10})?$/.test(v)) throw new PolicyError(`invalid_arguments: ${k}`);
    return Number(v);
  };
  /**
   * The conversation, if the owner may read it now: they're a member, it isn't shared with another
   * organisation (unless the relay allows that), and a request sent to their worker opened it.
   */
  const readable = async (): Promise<{ channel: string; grants: ReadGrant[] }> => {
    const channel = await member();
    if (await ctx.isExternal(channel)) throw new PolicyError("external_channel");
    const grants = ctx.reads(channel);
    if (!grants.length) throw new PolicyError("no_open_request");
    return { channel, grants };
  };
  /**
   * A read's page size, at most `most`. 0 counts as not given (Slack may read it as its own default
   * page), so every read reserves the page it can really return.
   */
  const pageSize = (most: number): number => int("limit", most) || most;
  /**
   * Charges a read to its grant: refused once the grant has read its most, else the read's limit is
   * reserved now, in the same step as the check, so reads sent all at once can't overrun the grant.
   * The page is cut to the room left, and Slack is asked for only that, so the last read can't go
   * past the cap either. The relay corrects it to what Slack returned (`reserved`).
   */
  const spend = (grant: ReadGrant, call: { method: string; args: Record<string, unknown> }): VettedCall => {
    const room = grant.cap - grant.served;
    if (room <= 0) throw new PolicyError("read_limit");
    const reserved = Math.min(Number(call.args.limit), room);
    grant.served += reserved;
    return { ...call, args: { ...call.args, limit: reserved }, grant, reserved };
  };
  const ownPost = (channel: string): string => {
    const ts = need("ts", TS);
    if (ctx.postOwner(channel, ts) !== ctx.owner.id) throw new PolicyError("not_your_message");
    return ts;
  };
  // A widget is checked and rebuilt by the relay (cleanWidget), never passed on as blocks.
  const widget = () => {
    if (a.widget === undefined) return undefined;
    try {
      return cleanWidget(a.widget, (s) => defuseBroadcasts(redactText(maskSecrets(s))));
    } catch (err) {
      throw new PolicyError(`invalid_arguments: ${(err as Error).message}`);
    }
  };
  const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

  switch (method) {
    case "chat.postMessage": {
      const channel = await member();
      const thread_ts = str("thread_ts", TS);
      return {
        method,
        recordPost: true,
        args: clean({
          channel,
          text: text("text"),
          thread_ts,
          reply_broadcast: thread_ts && a.reply_broadcast === true ? true : undefined,
          footer: str("footer"),
          widget: widget(),
        }),
      };
    }
    case "chat.update": {
      const channel = await member();
      return { method, args: clean({ channel, ts: ownPost(channel), text: text("text"), footer: str("footer"), widget: widget() }) };
    }
    case "chat.delete": {
      const channel = await member();
      return { method, args: { channel, ts: ownPost(channel) } };
    }
    case "reactions.add": {
      const channel = await member();
      return { method, args: { channel, timestamp: need("timestamp", TS), name: need("name", EMOJI) } };
    }
    case "conversations.open": {
      if (need("users", USER) !== ctx.owner.id) throw new PolicyError("only_your_own_dm");
      return { method, args: { users: ctx.owner.id } };
    }
    case "conversations.history": {
      const { channel, grants } = await readable();
      const latest = time("latest");
      const oldest = time("oldest");
      // A pasted link: just that message.
      const link = latest !== undefined && grants.find((g) => g.kind === "message" && Number(g.ts) === latest);
      if (link) return spend(link, { method, args: { channel, latest: link.ts, oldest: link.ts, inclusive: true, limit: 1 } });
      // The request's own window: up to its last message, back 24 hours from its first. No paging:
      // a cursor is dropped, and `oldest` is moved up to the window's start.
      const start = (g: ReadGrant) => Number(g.from ?? g.ts) - HISTORY_WINDOW_S;
      const window = grants.find((g) => g.kind === "history" && (latest === undefined || (latest <= Number(g.ts) && latest > start(g))));
      if (!window) throw new PolicyError("no_open_request");
      return spend(window, {
        method,
        args: clean({
          channel,
          latest: latest === undefined ? window.ts : str("latest"),
          oldest: oldest !== undefined && oldest >= start(window) ? str("oldest") : start(window).toFixed(6),
          inclusive: a.inclusive === true ? true : undefined,
          limit: pageSize(HISTORY_LIMIT),
        }),
      });
    }
    case "conversations.replies": {
      const { channel, grants } = await readable();
      const ts = need("ts", TS);
      const matches = grants.filter((g) => (g.kind === "thread" || g.kind === "message") && g.ts === ts);
      const grant = matches.find((g) => g.paging) ?? matches[0];
      if (!grant) throw new PolicyError("no_open_request");
      // Only the thread the bot was called into is read page by page; a linked message is read once.
      const cursor = str("cursor");
      if (cursor && !grant.paging) throw new PolicyError("invalid_arguments: cursor");
      const most = grant.kind === "message" ? LINKED_LIMIT : REPLIES_LIMIT;
      return spend(grant, { method, args: clean({ channel, ts, limit: pageSize(most), cursor }) });
    }
    case "conversations.info":
      return { method, args: { channel: await member() } };
    case "conversations.members": {
      const channel = await member();
      return { method, args: clean({ channel, limit: int("limit", 200), cursor: str("cursor") }) };
    }
    case "chat.getPermalink": {
      const channel = await member();
      return { method, args: { channel, message_ts: need("message_ts", TS) } };
    }
    case "users.info":
      return { method, args: { user: need("user", USER) } };
    default:
      throw new PolicyError("method_not_allowed");
  }
}
