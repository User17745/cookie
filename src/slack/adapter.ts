import { copyFileSync, linkSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { SlackPort } from "../runs/supervisor.ts";
import { BOT_ID, type SlackFileRef } from "../shared/protocol.ts";
import { SIGNATURE_REACTION } from "../copy/lines.ts";
import { slackErrorCode, type SlackTransport } from "./transport.ts";
import { brand } from "../brand.ts";
import { SLACK_FILE_ID, fileInside, logSafe } from "../shared/safe-path.ts";
import type { HomeSpec, Widget } from "./widgets.ts";
import { oneLine, type PromptFile } from "../agent/prompt.ts";
import { slackTime, type FileFrom } from "./forwarded.ts";

/** A message someone linked to, with the replies under it when it starts a thread. */
export interface LinkedMessage {
  who: string;
  text: string;
  files: FileFrom[];
  replies: Array<{ who: string; text: string; files: FileFrom[] }>;
}

/**
 * At most this many files are downloaded per batch. There's no size cap but Slack's own: the relay
 * streams big files (ADR 0006), and refuses only a text file too big to mask ("too_large").
 */
export const MAX_DOWNLOADS = 10;

/** A file that wasn't downloaded: a text file too big to mask, past the count limit, or the download failed. */
export interface MissedFile {
  name: string;
  reason: "too_large" | "limit" | "failed";
  /** Who posted it, for a file from someone else's message (as given to downloadFiles). */
  from?: string;
}

export interface ChatLine {
  who: string;
  text: string;
  ts: string;
  /** Posted by this bot (the relay's Slack app), for any owner's worker. Other apps don't count. */
  ownBot: boolean;
}

/** Who this bot is, for telling its own posts from other apps' and webhooks'. */
export interface BotSelf {
  /** Its name, as transcripts show its posts. */
  botName: string;
  /** Its Slack user ID (from the relay's hello). "" until known, and then nothing counts as its own. */
  botUserId: string;
}

interface RawMessage {
  ts?: string;
  user?: string;
  bot_id?: string;
  /** The app or webhook's own name, as Slack shows it. */
  username?: string;
  bot_profile?: { name?: string };
  subtype?: string;
  text?: string;
  files?: SlackFileRef[];
  reply_count?: number;
  blocks?: Array<{ type?: string; elements?: Array<{ text?: string }> }>;
}

/**
 * Who one of this bot's own posts is from, for transcripts. Every worker's reply comes from the one
 * Slack app, so the relay's "for <name>" footer is what tells two owners' workers apart in a shared
 * thread. Only for posts already known to be this bot's: anyone's webhook can add a footer.
 */
export function botAuthor(m: RawMessage, botName: string): string {
  const footer = m.blocks
    ?.filter((b) => b.type === "context")
    .flatMap((b) => b.elements ?? [])
    .map((e) => e.text ?? "")
    .at(-1);
  const owner = footer?.match(/(?:^|· )for ([^·]+)$/)?.[1]?.trim();
  // Room for the relay's label in full: a real name of up to 80 characters, then the member ID.
  return owner ? `${botName} (for ${oneLine(owner, 120)})` : botName;
}

/**
 * Who another app's or webhook's post is from: its own name, marked as a bot. The "[bot]" prefix
 * keeps a name it chose from passing for a person ("Name (U…)") or for this bot's own replies.
 */
export function otherBotAuthor(m: RawMessage): string {
  return `[bot] ${oneLine(m.bot_profile?.name || m.username || "an app", 60)}`;
}

/** The Slack calls a worker makes, on top of a transport (its own Slack app, or the relay). */
export class SlackAdapter implements SlackPort {
  readonly #t: SlackTransport;
  readonly #names = new Map<string, string>();
  readonly #isBot = new Map<string, boolean>();
  /** Custom emoji used for SIGNATURE_REACTION; dropped if the workspace doesn't have it. */
  #signatureEmoji: string | undefined;
  /** The bot_id Slack gave this bot's own posts (learnt from what post() returns). */
  readonly #ownBotIds = new Set<string>();

  #reactionDelayMs: () => number;
  #onPosted: (channel: string, ts: string) => void;

  /**
   * `reactionDelayMs`: pause before each reaction so it doesn't feel instant (default none).
   * `onPosted`: told the channel and ts of every message this worker posts, so it can later tell its
   * own replies from anyone else's (Store.recordOwnPost).
   */
  constructor(
    transport: SlackTransport,
    opts: { signatureEmoji?: string; reactionDelayMs?: () => number; onPosted?: (channel: string, ts: string) => void } = {},
  ) {
    this.#t = transport;
    this.#signatureEmoji = opts.signatureEmoji;
    this.#reactionDelayMs = opts.reactionDelayMs ?? (() => 0);
    this.#onPosted = opts.onPosted ?? (() => {});
  }

  /**
   * Learns this bot's own bot ID without posting first (from the relay's hello): its posts under a
   * custom name can come back with only a bot_id, and after a
   * restart nothing has been posted yet to learn it from. Anything not shaped like a bot ID is ignored.
   */
  knowOwnBot(botId: string | undefined): void {
    if (botId && BOT_ID.test(botId)) this.#ownBotIds.add(botId);
  }

  /** `widget`: buttons, a menu or links under the message (only when the transport offers widgets). */
  async post(channel: string, threadTs: string | null, text: string, opts: { broadcast?: boolean; footer?: string; widget?: Widget } = {}) {
    const res = await this.#t.call("chat.postMessage", {
      channel,
      text,
      ...(threadTs ? { thread_ts: threadTs, reply_broadcast: opts.broadcast ?? false } : {}),
      ...(opts.footer ? { footer: opts.footer } : {}),
      ...(opts.widget ? { widget: opts.widget } : {}),
    });
    const botId = res?.message?.bot_id;
    if (typeof botId === "string" && botId) this.#ownBotIds.add(botId);
    const ts = res?.ts as string | undefined;
    if (ts) {
      try {
        this.#onPosted(channel, ts);
      } catch (err) {
        console.warn(`${brand.tag} couldn't record a post`, (err as Error).message);
      }
    }
    return ts;
  }

  async askSecret(channel: string, threadTs: string, label: string, requestId: string) {
    await this.#t.call("relay.askSecret", { channel, thread_ts: threadTs, label, requestId });
  }

  /** Edits a message. Without `widget`, any buttons on it are removed; without `footer`, its footer. */
  async update(channel: string, ts: string, text: string, widget?: Widget, footer?: string) {
    await this.#t.call("chat.update", { channel, ts, text, ...(widget ? { widget } : {}), ...(footer ? { footer } : {}) });
  }

  /** The owner's Home tab (published for the owner only). */
  async publishHome(home: HomeSpec) {
    await this.#t.call("relay.publishHome", { home });
  }

  /** Asks for a private prompt when the owner pastes a link to a ticket in these projects. */
  async watchLinks(site: string, projects: string[]) {
    await this.#t.call("relay.watchLinks", { site, projects });
  }

  async remove(channel: string, ts: string) {
    await this.#t.call("chat.delete", { channel, ts });
  }

  async upload(channel: string, threadTs: string, files: Array<{ path: string; title: string }>) {
    await this.#t.upload(channel, threadTs, files);
  }

  async dm(userId: string, text: string) {
    const channel = await this.openDm(userId);
    if (channel) await this.post(channel, null, text);
  }

  /** The DM channel with this person (the relay only allows the owner's own). */
  async openDm(userId: string): Promise<string | undefined> {
    const open = await this.#t.call("conversations.open", { users: userId });
    return open?.channel?.id;
  }

  /** Reacts, after the configured pause (in the background, so callers don't wait). */
  async react(channel: string, ts: string, name: string) {
    const delay = this.#reactionDelayMs();
    if (delay > 0) {
      setTimeout(() => void this.#react(channel, ts, name), delay).unref?.();
      return;
    }
    await this.#react(channel, ts, name);
  }

  async #react(channel: string, ts: string, name: string): Promise<void> {
    const emoji = name === SIGNATURE_REACTION ? (this.#signatureEmoji ?? "+1") : name;
    try {
      await this.#t.call("reactions.add", { channel, timestamp: ts, name: emoji });
    } catch (err) {
      if (slackErrorCode(err) === "invalid_name" && emoji === this.#signatureEmoji) {
        console.warn(`${brand.tag} custom emoji :${emoji}: not found in this workspace; using :+1:`);
        this.#signatureEmoji = undefined;
        await this.#react(channel, ts, SIGNATURE_REACTION);
      }
      // Otherwise (already reacted, etc.): not worth failing a request over.
    }
  }

  /**
   * Downloads files into `destDir` and returns their local paths, each with the `from` (who posted
   * it) it came with, if any. Stops after 10 files. A file already downloaded for an earlier request
   * (same Slack id, name and size, in a sibling batch folder) is linked in, not fetched again. Each file left
   * out is added to `missed`, when given, with the reason (and its `from`), so the person and the agent can be told
   * (see "attachment receipts" in docs/RELAY.md).
   * A file whose id isn't a Slack file id (in relay mode the relay sends them) is refused, logged
   * and counted as failed, never written: the id becomes part of the path, and `../` in it could
   * write anywhere this user can.
   */
  async downloadFiles(files: Array<SlackFileRef & { from?: string }>, destDir: string, missed?: MissedFile[]): Promise<PromptFile[]> {
    if (!files.length) return [];
    mkdirSync(destDir, { recursive: true });
    const saved: PromptFile[] = [];
    for (const [i, f] of files.entries()) {
      const name = String(f.name ?? f.id);
      const skip = (reason: MissedFile["reason"]) => missed?.push(f.from ? { name, reason, from: f.from } : { name, reason });
      if (i >= MAX_DOWNLOADS) {
        skip("limit");
        continue;
      }
      const safe = name.replace(/[^\w.\- ]+/g, "_").slice(0, 120);
      const file = typeof f.id === "string" && SLACK_FILE_ID.test(f.id) ? fileInside(destDir, `${f.id}-${safe}`) : null;
      if (!file) {
        console.warn(`${brand.tag} refused a file with an unexpected id ${logSafe(f.id)}; not saved`);
        skip("failed");
        continue;
      }
      const keep = () => saved.push(f.from ? { path: file, from: f.from } : { path: file });
      if (reuse(file, f.size)) {
        keep();
        continue;
      }
      try {
        const got = await this.#t.download(f, file);
        if (got === "too_large") skip("too_large");
        else if (got) keep();
        else {
          console.warn(`${brand.tag} couldn't download ${name}`);
          skip("failed");
        }
      } catch (err) {
        console.warn(`${brand.tag} download failed for ${name}`, (err as Error).message);
        skip("failed");
      }
    }
    return saved;
  }

  async userName(userId: string): Promise<string> {
    const cached = this.#names.get(userId);
    if (cached) return cached;
    try {
      const res = await this.#t.call("users.info", { user: userId });
      const p = res?.user?.profile;
      const name = p?.display_name || p?.real_name || res?.user?.name || userId;
      this.#names.set(userId, name);
      return name;
    } catch {
      return userId;
    }
  }

  async channelName(channel: string): Promise<string | undefined> {
    try {
      const res = await this.#t.call("conversations.info", { channel });
      return res?.channel?.name ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** How many humans (not bots) are in a channel. Null when it can't be read. */
  async humanMemberCount(channel: string): Promise<number | null> {
    try {
      const members: string[] = [];
      let cursor: string | undefined;
      do {
        const res = await this.#t.call("conversations.members", { channel, limit: 200, cursor });
        members.push(...(res?.members ?? []));
        cursor = res?.response_metadata?.next_cursor || undefined;
      } while (cursor && members.length < 400);
      let humans = 0;
      for (const id of members) {
        let bot = this.#isBot.get(id);
        if (bot === undefined) {
          const u = await this.#t.call("users.info", { user: id });
          bot = !!(u?.user?.is_bot || u?.user?.id === "USLACKBOT");
          this.#isBot.set(id, bot);
        }
        if (!bot) humans++;
      }
      return humans;
    } catch {
      return null;
    }
  }

  /** A thread's messages, up to 1000. `more`: the thread has more than were read. */
  async #allReplies(channel: string, ts: string): Promise<{ messages: RawMessage[]; more: boolean }> {
    const messages: RawMessage[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.#t.call("conversations.replies", { channel, ts, limit: 200, cursor });
      messages.push(...(page?.messages ?? []));
      cursor = page?.response_metadata?.next_cursor || undefined;
    } while (cursor && messages.length < 1000);
    return { messages, more: !!cursor };
  }

  /**
   * The conversation the bot was called into, for the agent to read: the whole thread when called
   * in a thread, otherwise the channel's recent history (last 50 messages within 24 hours). Each
   * line carries the time, the author (name and Slack ID) and file names; files are returned too.
   * Only posts from `me` (this bot) count as `ownBot`; other apps and webhooks are named as bots.
   * `history` says when that isn't everything: "partial" when there were more messages than were
   * read, "unavailable" when Slack couldn't be read at all (so an empty `chat` isn't taken to mean
   * an empty conversation).
   */
  async conversation(
    channel: string,
    beforeTs: string,
    threadTs: string | null,
    me: BotSelf,
  ): Promise<{ chat: ChatLine[]; files: Array<FileFrom & { msgTs: string }>; history?: "partial" | "unavailable" }> {
    try {
      const read: { messages: RawMessage[]; more: boolean } = threadTs
        ? await this.#allReplies(channel, threadTs)
        : await this.#t
            .call("conversations.history", {
              channel,
              latest: beforeTs,
              oldest: String(Number(beforeTs) - 24 * 3600),
              inclusive: false,
              limit: 50,
            })
            .then((page) => ({ messages: page?.messages ?? [], more: !!page?.has_more }));
      const raw = read.messages;
      const messages = raw.filter((m) => m.ts && Number(m.ts) < Number(beforeTs)).sort((x, y) => Number(x.ts) - Number(y.ts));
      const chat: ChatLine[] = [];
      const files: Array<FileFrom & { msgTs: string }> = [];
      for (const m of messages) {
        if (m.subtype && !["bot_message", "thread_broadcast", "file_share", "me_message"].includes(m.subtype)) continue;
        // The Slack ID keeps two people with the same name apart.
        const ownBot = this.#isOwnBot(m, me);
        const who = ownBot ? botAuthor(m, me.botName) : m.bot_id ? otherBotAuthor(m) : m.user ? await this.#person(m.user) : "someone";
        const time = slackTime(m.ts!);
        const mfiles = m.files ?? [];
        const names = mfiles.map((f) => f.name ?? f.id);
        const text = (m.text ?? "").trim();
        if (!text && !names.length) continue;
        // Channel history leaves out thread replies, so a question answered in its thread would look
        // unanswered. Say a thread exists (not shown) so the agent doesn't answer it again.
        const thread = !threadTs && m.reply_count ? ` [${m.reply_count} ${m.reply_count === 1 ? "reply" : "replies"} in its thread, not shown]` : "";
        chat.push({ who, text: `[${time}] ${text}${names.length ? ` [files: ${names.join(", ")}]` : ""}${thread}`, ts: m.ts!, ownBot });
        for (const f of mfiles) files.push({ ...f, from: `${who} at ${time}`, msgTs: m.ts! });
      }
      return { chat, files, ...(read.more ? { history: "partial" as const } : {}) };
    } catch {
      return { chat: [], files: [], history: "unavailable" };
    }
  }

  /**
   * True for a post from this bot: from its Slack user (replies, and files it uploaded), or with the
   * bot_id its own posts came back with. Anything that can't be checked counts as another app's.
   */
  #isOwnBot(m: RawMessage, me: BotSelf): boolean {
    return (!!me.botUserId && m.user === me.botUserId) || (!!m.bot_id && this.#ownBotIds.has(m.bot_id));
  }

  /** A person as transcripts name them: display name on one line, and their Slack ID. */
  async #person(userId: string): Promise<string> {
    return `${oneLine(await this.userName(userId))} (${userId})`;
  }

  /**
   * A message someone linked to (a pasted Slack message link): its author, text and files, plus
   * the replies under it when it starts a thread (up to 50). Null when it can't be read, e.g. in
   * relay mode when the owner isn't a member of that channel.
   */
  async linkedMessage(link: { channel: string; ts: string; threadTs?: string }): Promise<LinkedMessage | null> {
    const toLinked = async (m: RawMessage) => {
      const who = m.bot_id ? otherBotAuthor(m) : m.user ? await this.#person(m.user) : "someone";
      const from = m.ts ? `${who} at ${slackTime(m.ts)}` : who;
      return { who, text: m.text ?? "", files: (m.files ?? []).map((f) => ({ ...f, from })) };
    };
    const find = (res: { messages?: RawMessage[] } | undefined, ts: string) => res?.messages?.find((m) => m.ts === ts);
    try {
      const { channel, ts, threadTs } = link;
      let msg: RawMessage | undefined;
      if (threadTs) {
        msg = find(await this.#t.call("conversations.replies", { channel, ts: threadTs, limit: 200 }), ts);
      } else {
        msg = find(await this.#t.call("conversations.history", { channel, latest: ts, inclusive: true, limit: 1 }), ts);
        // A reply linked without its thread_ts: replies() with the reply's ts returns it.
        msg ??= find(await this.#t.call("conversations.replies", { channel, ts, limit: 1 }), ts);
      }
      if (!msg) return null;
      const linked: LinkedMessage = { ...(await toLinked(msg)), replies: [] };
      // A link to a thread's first message brings the whole thread: follow-ups usually live there.
      if (!threadTs && (msg.reply_count ?? 0) > 0) {
        const res = await this.#t.call("conversations.replies", { channel, ts, limit: 51 });
        for (const r of ((res?.messages ?? []) as RawMessage[]).filter((m) => m.ts !== ts).slice(0, 50)) {
          linked.replies.push(await toLinked(r));
        }
      }
      return linked;
    } catch (err) {
      console.warn(`${brand.tag} couldn't read linked message`, link, (err as Error).message);
      return null;
    }
  }

  async permalink(channel: string, ts: string): Promise<string | undefined> {
    try {
      const res = await this.#t.call("chat.getPermalink", { channel, message_ts: ts });
      return res?.permalink ?? undefined;
    } catch {
      return undefined;
    }
  }
}

/**
 * Links in a copy of `file` downloaded for an earlier request: the same name (Slack id first) in
 * a sibling batch folder, with the size Slack gives. Without a size there's nothing to check it
 * against, so it's fetched again. A hard link costs no disk and survives the old folder's cleanup;
 * where linking fails (another disk), it's copied. Linked copies are one file: an agent that edits
 * an inbox file in place changes it in the earlier batch too (inbox files are inputs, not scratch).
 */
function reuse(file: string, size: number | undefined): boolean {
  if (!size) return false;
  const name = path.basename(file);
  const batch = path.dirname(file);
  const inbox = path.dirname(batch);
  let batches: string[];
  try {
    batches = readdirSync(inbox);
  } catch {
    return false;
  }
  for (const b of batches) {
    const earlier = path.join(inbox, b, name);
    if (earlier === file) continue;
    try {
      if (statSync(earlier).size !== size) continue;
      try {
        linkSync(earlier, file);
      } catch {
        copyFileSync(earlier, file);
      }
      return true;
    } catch {
      // Not there, or it went while we looked: try the next folder.
    }
  }
  return false;
}
