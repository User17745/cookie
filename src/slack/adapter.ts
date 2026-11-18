import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { App } from "@slack/bolt";
import type { SlackPort } from "../runs/supervisor.ts";
import { SIGNATURE_REACTION } from "../copy/lines.ts";

type WebClient = App["client"];
type SlackFile = { id: string; name?: string; url_private_download?: string; url_private?: string; size?: number };
type PostArgs = Parameters<WebClient["chat"]["postMessage"]>[0];

/** Slack Web API calls Cookie makes, behind the small SlackPort interface the supervisor uses. */
export interface LinkedMessage {
  who: string;
  text: string;
  files: SlackFile[];
  replies: Array<{ who: string; text: string; files: SlackFile[] }>;
}

export class SlackAdapter implements SlackPort {
  readonly #client: WebClient;
  readonly #names = new Map<string, string>();
  /** Name/icon shown on messages. Needs the chat:write.customize scope; dropped if Slack refuses it. */
  #persona: { username?: string; icon_url?: string } | null;

  /** Custom emoji used instead of :cookie: in reactions; dropped if the workspace doesn't have it. */
  #signatureEmoji: string | undefined;

  constructor(
    client: WebClient,
    persona: { username?: string; iconUrl?: string; signatureEmoji?: string } = {},
  ) {
    this.#client = client;
    this.#signatureEmoji = persona.signatureEmoji;
    this.#persona =
      persona.username || persona.iconUrl ? { username: persona.username, icon_url: persona.iconUrl } : null;
  }

  async #postMessage(args: {
    channel: string;
    text: string;
    thread_ts?: string;
    reply_broadcast?: boolean;
    blocks?: unknown[];
  }) {
    // Slack's types only allow reply_broadcast together with thread_ts; callers guarantee that.
    const base = { ...args, unfurl_links: false } as PostArgs;
    if (this.#persona) {
      try {
        return await this.#client.chat.postMessage({ ...base, ...this.#persona } as PostArgs);
      } catch (err) {
        const code = (err as { data?: { error?: string } }).data?.error;
        if (code !== "missing_scope" && code !== "not_allowed_token_type") throw err;
        console.warn("[cookie] custom name/icon needs the chat:write.customize scope; posting as the bot user");
        this.#persona = null;
      }
    }
    return this.#client.chat.postMessage(base);
  }

  async post(
    channel: string,
    threadTs: string | null,
    text: string,
    opts: { broadcast?: boolean; footer?: string } = {},
  ) {
    const res = await this.#postMessage({
      channel,
      text,
      ...(threadTs ? { thread_ts: threadTs, reply_broadcast: opts.broadcast ?? false } : {}),
      blocks: opts.footer ? withFooter(text, opts.footer) : undefined,
    });
    return res.ts;
  }

  async remove(channel: string, ts: string) {
    await this.#client.chat.delete({ channel, ts });
  }

  /**
   * Downloads files attached to a Slack message into `destDir` and returns their local paths.
   * Needs the files:read scope. Skips anything over `maxBytes`.
   */
  async downloadFiles(
    files: Array<{ id: string; name?: string; url_private_download?: string; url_private?: string; size?: number }>,
    destDir: string,
    maxBytes = 50 * 1024 * 1024,
  ): Promise<string[]> {
    const token = this.#client.token;
    if (!token || !files.length) return [];
    mkdirSync(destDir, { recursive: true });
    const saved: string[] = [];
    for (const f of files.slice(0, 10)) {
      const url = f.url_private_download ?? f.url_private;
      if (!url || (f.size ?? 0) > maxBytes) continue;
      try {
        // A stalled connection would otherwise hang the whole request silently.
        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
        const type = res.headers.get("content-type") ?? "";
        // Without files:read, Slack answers with its HTML login page instead of the file.
        if (!res.ok || type.startsWith("text/html")) {
          console.warn(`[cookie] couldn't download ${f.name ?? f.id} (needs the files:read scope?)`);
          continue;
        }
        const safe = (f.name ?? f.id).replace(/[^\w.\- ]+/g, "_").slice(0, 120);
        const file = path.join(destDir, `${f.id}-${safe}`);
        writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        saved.push(file);
      } catch (err) {
        console.warn(`[cookie] download failed for ${f.name ?? f.id}`, err);
      }
    }
    return saved;
  }

  async update(channel: string, ts: string, text: string) {
    await this.#client.chat.update({ channel, ts, text });
  }

  async upload(channel: string, threadTs: string, files: Array<{ path: string; title: string }>) {
    await this.#client.files.uploadV2({
      channel_id: channel,
      thread_ts: threadTs,
      file_uploads: files.map((f) => ({ file: createReadStream(f.path), filename: path.basename(f.path), title: f.title })),
    });
  }

  async dm(userId: string, text: string) {
    const open = await this.#client.conversations.open({ users: userId });
    const channel = open.channel?.id;
    if (channel) await this.#postMessage({ channel, text });
  }

  /** The emoji actually used for a reaction name: SIGNATURE_REACTION always gets the custom
   * emoji, "cookie" gets it half the time, and everything else is used as is. */
  #resolveEmoji(name: string, rand: () => number = Math.random): string {
    const custom = this.#signatureEmoji;
    if (name === SIGNATURE_REACTION) return custom ?? "cookie";
    if (name === "cookie" && custom && rand() < 0.5) return custom;
    return name;
  }

  async react(channel: string, ts: string, name: string) {
    const emoji = this.#resolveEmoji(name);
    try {
      await this.#client.reactions.add({ channel, timestamp: ts, name: emoji });
    } catch (err) {
      const code = (err as { data?: { error?: string } }).data?.error;
      if (code === "invalid_name" && emoji === this.#signatureEmoji) {
        console.warn(`[cookie] custom emoji :${emoji}: not found in this workspace; using :cookie:`);
        this.#signatureEmoji = undefined;
        await this.react(channel, ts, "cookie");
      }
      // Otherwise (already reacted, etc.): not worth failing a request over.
    }
  }

  async userName(userId: string): Promise<string> {
    const cached = this.#names.get(userId);
    if (cached) return cached;
    try {
      const res = await this.#client.users.info({ user: userId });
      const p = res.user?.profile;
      const name = p?.display_name || p?.real_name || res.user?.name || userId;
      this.#names.set(userId, name);
      return name;
    } catch {
      return userId;
    }
  }

  async channelName(channel: string): Promise<string | undefined> {
    try {
      const res = await this.#client.conversations.info({ channel });
      return res.channel?.name ?? undefined;
    } catch {
      return undefined;
    }
  }

  readonly #isBot = new Map<string, boolean>();

  /** How many humans (not bots) are in a channel. Null when it can't be read. */
  async humanMemberCount(channel: string): Promise<number | null> {
    try {
      const members: string[] = [];
      let cursor: string | undefined;
      do {
        const res = await this.#client.conversations.members({ channel, limit: 200, cursor });
        members.push(...(res.members ?? []));
        cursor = res.response_metadata?.next_cursor || undefined;
      } while (cursor && members.length < 400);
      let humans = 0;
      for (const id of members) {
        let bot = this.#isBot.get(id);
        if (bot === undefined) {
          const u = await this.#client.users.info({ user: id });
          bot = !!(u.user?.is_bot || u.user?.id === "USLACKBOT");
          this.#isBot.set(id, bot);
        }
        if (!bot) humans++;
      }
      return humans;
    } catch {
      return null;
    }
  }

  async #allReplies(channel: string, ts: string) {
    const messages: NonNullable<Awaited<ReturnType<WebClient["conversations"]["replies"]>>["messages"]> = [];
    let cursor: string | undefined;
    do {
      const page = await this.#client.conversations.replies({ channel, ts, limit: 200, cursor });
      messages.push(...(page.messages ?? []));
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor && messages.length < 1000);
    return { messages };
  }

  /**
   * The conversation Cookie was called into, for the agent to read: the whole thread when called
   * in a thread, otherwise the channel's recent history (last 50 messages within 24 hours). Each
   * message carries its time, author (name and Slack ID) and file names; files are returned too.
   */
  async conversation(
    channel: string,
    beforeTs: string,
    threadTs: string | null,
    botName: string,
  ): Promise<{ chat: Array<{ who: string; text: string; ts: string; isBot: boolean }>; files: Array<SlackFile & { from: string; msgTs: string }> }> {
    try {
      // Slack returns a thread oldest first, a page at a time: read every page (up to 1000
      // messages) so the newest replies aren't cut off in long threads.
      const res = threadTs
        ? await this.#allReplies(channel, threadTs)
        : await this.#client.conversations.history({
            channel,
            latest: beforeTs,
            oldest: String(Number(beforeTs) - 24 * 3600),
            inclusive: false,
            limit: 50,
          });
      const messages = (res.messages ?? [])
        .filter((m) => m.ts && Number(m.ts) < Number(beforeTs))
        .sort((x, y) => Number(x.ts) - Number(y.ts));
      const chat: Array<{ who: string; text: string; ts: string; isBot: boolean }> = [];
      const files: Array<SlackFile & { from: string; msgTs: string }> = [];
      for (const m of messages) {
        const subtype = (m as { subtype?: string }).subtype;
        if (subtype && !["bot_message", "thread_broadcast", "file_share", "me_message"].includes(subtype)) continue;
        // The Slack ID keeps two people with the same name apart.
        const who = m.bot_id ? botName : m.user ? `${await this.userName(m.user)} (${m.user})` : "someone";
        const time = new Date(Number(m.ts) * 1000).toTimeString().slice(0, 5);
        const mfiles = (m.files ?? []) as SlackFile[];
        const names = mfiles.map((f) => f.name ?? f.id);
        const text = (m.text ?? "").trim();
        if (!text && !names.length) continue;
        chat.push({ who, text: `[${time}] ${text}${names.length ? ` [files: ${names.join(", ")}]` : ""}`, ts: m.ts!, isBot: !!m.bot_id });
        for (const f of mfiles) files.push({ ...f, from: `${who} at ${time}`, msgTs: m.ts! });
      }
      return { chat, files };
    } catch {
      return { chat: [], files: [] };
    }
  }

  /**
   * A message someone linked to (a pasted Slack message link): its author, text and files, plus
   * the replies under it when it starts a thread (up to 50). Null when Cookie can't see it
   * (e.g. it isn't a member of that channel).
   */
  async linkedMessage(link: { channel: string; ts: string; threadTs?: string }): Promise<LinkedMessage | null> {
    type Msg = { ts?: string; user?: string; bot_id?: string; text?: string; files?: unknown[]; reply_count?: number };
    const toLinked = async (m: Msg) => ({
      who: m.user ? `${await this.userName(m.user)} (${m.user})` : m.bot_id ? "a bot" : "someone",
      text: m.text ?? "",
      files: (m.files ?? []) as SlackFile[],
    });
    try {
      const { channel, ts, threadTs } = link;
      let msg: Msg | undefined;
      if (threadTs) {
        const res = await this.#client.conversations.replies({ channel, ts: threadTs, limit: 200 });
        msg = res.messages?.find((m) => m.ts === ts);
      } else {
        const res = await this.#client.conversations.history({ channel, latest: ts, inclusive: true, limit: 1 });
        msg = res.messages?.find((m) => m.ts === ts);
        if (!msg) {
          // A reply linked without its thread_ts: replies() with the reply's ts returns it.
          const r = await this.#client.conversations.replies({ channel, ts, limit: 1 });
          msg = r.messages?.find((m) => m.ts === ts);
        }
      }
      if (!msg) return null;
      const linked: LinkedMessage = { ...(await toLinked(msg)), replies: [] };
      // A link to a thread's first message brings the whole thread: follow-ups usually live there.
      if (!threadTs && (msg.reply_count ?? 0) > 0) {
        const res = await this.#client.conversations.replies({ channel, ts, limit: 51 });
        for (const r of (res.messages ?? []).filter((m) => m.ts !== ts).slice(0, 50)) {
          linked.replies.push(await toLinked(r));
        }
      }
      return linked;
    } catch (err) {
      console.warn("[cookie] couldn't read linked message", link, (err as Error).message);
      return null;
    }
  }

  async permalink(channel: string, ts: string): Promise<string | undefined> {
    try {
      const res = await this.#client.chat.getPermalink({ channel, message_ts: ts });
      return res.permalink ?? undefined;
    } catch {
      return undefined;
    }
  }
}

const SECTION_LIMIT = 2900; // Slack allows 3000 characters per section block.

/** Splits text into chunks under the section limit, preferring paragraph, then line, breaks. */
export function chunkText(text: string, limit = SECTION_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit / 2) cut = window.lastIndexOf("\n");
    if (cut < limit / 2) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Message blocks: the text as section(s), then the footer as small grey context text. */
export function withFooter(text: string, footer: string): unknown[] {
  return [
    ...chunkText(text).slice(0, 49).map((t) => ({ type: "section", text: { type: "mrkdwn", text: t } })),
    { type: "context", elements: [{ type: "mrkdwn", text: footer }] },
  ];
}
