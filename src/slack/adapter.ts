import { createReadStream } from "node:fs";
import path from "node:path";
import type { App } from "@slack/bolt";
import type { SlackPort } from "../runs/supervisor.ts";
import { SIGNATURE_REACTION } from "../copy/lines.ts";

type WebClient = App["client"];
type PostArgs = Parameters<WebClient["chat"]["postMessage"]>[0];

/** Slack Web API calls Cookie makes, behind the small SlackPort interface the supervisor uses. */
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

  /** The channel's messages just before `beforeTs` (top level), oldest first, for context. */
  async recentMessages(
    channel: string,
    beforeTs: string,
    botName: string,
    limit = 8,
  ): Promise<Array<{ who: string; text: string }>> {
    try {
      const res = await this.#client.conversations.history({ channel, latest: beforeTs, inclusive: false, limit });
      const out: Array<{ who: string; text: string }> = [];
      for (const m of [...(res.messages ?? [])].reverse()) {
        if (m.subtype && m.subtype !== "bot_message" && m.subtype !== "thread_broadcast") continue;
        const text = (m.text ?? "").trim();
        if (!text) continue;
        const who = m.bot_id ? botName : m.user ? await this.userName(m.user) : "someone";
        out.push({ who, text });
      }
      return out;
    } catch {
      return [];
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
