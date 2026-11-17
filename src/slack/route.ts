// Decides what an incoming Slack message means for Cookie. Pure, so it is easy to test.
import type { ChannelKind } from "../agent/prompt.ts";
import type { RequestRow } from "../store/db.ts";
import { SIGNATURE_REACTION } from "../copy/lines.ts";

export interface IncomingMessage {
  channel: string;
  channelType?: string;
  user?: string;
  botId?: string;
  subtype?: string;
  text: string;
  ts: string;
  threadTs?: string;
  /** The message has files attached (screenshots, documents…). */
  hasFiles?: boolean;
}

export type Route =
  | { kind: "ignore" }
  | { kind: "not_allowed"; replyTs: string }
  | { kind: "react_only"; reaction: string }
  /** Collect into a burst. `row` is set for a follow-up in an existing Cookie thread. */
  | {
      kind: "collect";
      key: string;
      anchorTs: string;
      text: string;
      row?: RequestRow;
      /** A follow-up in Cookie's thread that tags someone else and doesn't name Cookie: it may be
       * meant for that person, so a fast model checks before Cookie acts on it. */
      toOthers?: boolean;
    }
  | { kind: "retry"; row: RequestRow }
  /** "@cook listen here" / "@cook stop listening" in a channel. */
  | { kind: "listen"; on: boolean };

const NICK_PREFIX = /^\W*(?:(?:hey|hi|ok|okay)\s+)?(?:cookieo|cookio|cookie|cook)\b[\s,:!-]*/i;
const LISTEN_ON =
  /^(?:please\s+)?(?:listen|listen (?:here|in here|in|to (?:this|everything|this channel)|to everything here)|answer everything(?: here)?|always (?:listen|answer)(?: here)?)\W*$/i;
const LISTEN_OFF =
  /^(?:please\s+)?(?:stop listening|unlisten|mute|go quiet|be quiet|only (?:when|if) (?:tagged|mentioned|called)|stop answering everything)(?: here| in here)?\W*$/i;

/** "listen here" → true, "stop listening" → false, anything else → null. */
export function listenCommand(text: string): boolean | null {
  const t = text.replace(NICK_PREFIX, "").trim();
  if (LISTEN_ON.test(t)) return true;
  if (LISTEN_OFF.test(t)) return false;
  return null;
}

export interface RouteContext {
  botUserId: string;
  isAllowed: (userId: string) => boolean;
  findThread: (channel: string, threadTs: string) => RequestRow | undefined;
  hasOpenBurst: (key: string) => boolean;
  /** True when this text needs no run (e.g. "thanks!"). */
  isNoRun: (text: string) => boolean;
  /** True when this person is mid-conversation with Cookie in this channel (Cookie answered them
   * moments ago and nobody else has spoken since), so they needn't tag it again. */
  inConversation?: (channel: string, user: string) => boolean;
  /** True for channels in listen mode: every top-level message is for Cookie. */
  isListening?: (channel: string) => boolean;
}

const IGNORED_SUBTYPES = new Set([
  "message_changed",
  "message_deleted",
  "bot_message",
  "channel_join",
  "channel_leave",
  "thread_broadcast",
]);

export function channelKindOf(channelType: string | undefined): ChannelKind {
  switch (channelType) {
    case "im":
      return "dm";
    case "mpim":
      return "group_dm";
    case "group":
      return "private_channel";
    default:
      return "channel";
  }
}

// Nicknames teammates use for Cookie. A bare word isn't enough ("Cookie banner is broken" is about
// browser cookies), so the name must be used to address the bot: after a greeting, followed by
// punctuation or a request word, or tacked on at the end ("…, cookie?").
const NAME = String.raw`(?:cookieo|cookio|cookie|cook)`;
const ADDRESSED = [
  new RegExp(String.raw`^\W*(?:hey|hi|hello|yo|ok|okay|oi|dear)\s+${NAME}\b`, "i"),
  new RegExp(String.raw`^\W*${NAME}\s*[,:!?]`, "i"),
  new RegExp(
    String.raw`^\W*${NAME}\s+(?:can|could|would|will|please|pls|plz|help|what|why|how|where|when|who|do you|are you)\b`,
    "i",
  ),
  new RegExp(String.raw`,\s*(?:(?:hey|hi|thanks|thx)\s+)?${NAME}\W*$`, "i"),
];

/** True when the message addresses Cookie by one of its nicknames (Cook, Cookie, Cookieo, Cookio). */
export function addressesBotByName(text: string): boolean {
  return ADDRESSED.some((re) => re.test(text.trim()));
}

/** True when the text @-mentions anyone other than Cookie and the sender. */
export function tagsSomeoneElse(text: string, botUserId: string, sender: string): boolean {
  return [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].some((m) => m[1] !== botUserId && m[1] !== sender);
}

export function stripMention(text: string, botUserId: string): string {
  return text.replaceAll(`<@${botUserId}>`, "").replace(/\s+/g, " ").trim();
}

export function burstKey(channel: string, anchor: string, user: string): string {
  return `${channel}:${anchor}:${user}`;
}

export function route(msg: IncomingMessage, ctx: RouteContext): Route {
  if (!msg.user || msg.botId || msg.user === ctx.botUserId) return { kind: "ignore" };
  if (msg.subtype && IGNORED_SUBTYPES.has(msg.subtype)) return { kind: "ignore" };

  const mentioned = msg.text.includes(`<@${ctx.botUserId}>`) || addressesBotByName(msg.text);
  const text = stripMention(msg.text, ctx.botUserId);
  const inThread = !!msg.threadTs && msg.threadTs !== msg.ts;
  const isDm = msg.channelType === "im";

  if (inThread) {
    const row = ctx.findThread(msg.channel, msg.threadTs!);
    if (!row && !mentioned) return { kind: "ignore" };
    if (!ctx.isAllowed(msg.user)) return { kind: "not_allowed", replyTs: msg.threadTs! };
    if (!text && !msg.hasFiles) return { kind: "ignore" };
    if (row && /^(retry|try again|again|please retry)\W*$/i.test(text)) return { kind: "retry", row };
    if (!msg.hasFiles && ctx.isNoRun(text)) return { kind: "react_only", reaction: SIGNATURE_REACTION };
    const toOthers = !!row && !mentioned && tagsSomeoneElse(msg.text, ctx.botUserId, msg.user);
    return { kind: "collect", key: burstKey(msg.channel, msg.threadTs!, msg.user), anchorTs: msg.threadTs!, text, row, ...(toOthers ? { toOthers } : {}) };
  }

  // Top-level message. Continuation of an open burst needs no mention.
  const topKey = burstKey(msg.channel, "top", msg.user);
  const continuing = ctx.hasOpenBurst(topKey);
  const listening = !isDm && !!ctx.isListening?.(msg.channel);
  const conversing = !mentioned && !continuing && !listening && !!ctx.inConversation?.(msg.channel, msg.user);
  if (!isDm && !mentioned && !continuing && !conversing && !listening) return { kind: "ignore" };
  if (!ctx.isAllowed(msg.user)) return { kind: "not_allowed", replyTs: msg.ts };
  if (!text && !msg.hasFiles) return { kind: "ignore" };
  if (!isDm && (mentioned || listening)) {
    const on = listenCommand(text);
    if (on !== null) return { kind: "listen", on };
  }
  if (!continuing && !msg.hasFiles && ctx.isNoRun(text)) return { kind: "react_only", reaction: SIGNATURE_REACTION };
  return { kind: "collect", key: topKey, anchorTs: msg.ts, text };
}
