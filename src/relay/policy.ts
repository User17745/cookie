// The allow-list: which Slack calls a worker may make, and under what conditions. Workers are
// untrusted (someone's machine running code they can change), so the relay never lets a worker
// do more than its owner could do or see in Slack. See docs/RELAY.md, "Slack calls: the allow-list".
//
// Every call is rebuilt from an explicit list of arguments; nothing the worker sends is passed
// through blindly (so it can't set username, icon_url, blocks, or another channel).

import { cleanWidget } from "../slack/widgets.ts";
import { redactText } from "./redact.ts";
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
}

/** A vetted call. `footer` (chat.postMessage / chat.update) is turned into blocks by the relay. */
export interface VettedCall {
  method: string;
  args: Record<string, unknown>;
  /** The relay must record the posted message as this owner's. */
  recordPost?: boolean;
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
  const ownPost = (channel: string): string => {
    const ts = need("ts", TS);
    if (ctx.postOwner(channel, ts) !== ctx.owner.id) throw new PolicyError("not_your_message");
    return ts;
  };
  // A widget is checked and rebuilt by the relay (cleanWidget), never passed on as blocks.
  const widget = () => {
    if (a.widget === undefined) return undefined;
    try {
      return cleanWidget(a.widget, (s) => defuseBroadcasts(redactText(s)));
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
      const channel = await member();
      return {
        method,
        args: clean({
          channel,
          latest: str("latest"),
          oldest: str("oldest"),
          inclusive: a.inclusive === true ? true : undefined,
          limit: int("limit", 200),
          cursor: str("cursor"),
        }),
      };
    }
    case "conversations.replies": {
      const channel = await member();
      return { method, args: clean({ channel, ts: need("ts", TS), limit: int("limit", 200), cursor: str("cursor") }) };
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
