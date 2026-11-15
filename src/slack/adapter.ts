import { createReadStream } from "node:fs";
import path from "node:path";
import type { App } from "@slack/bolt";
import type { SlackPort } from "../runs/supervisor.ts";

type WebClient = App["client"];

/** Slack Web API calls Cookie makes, behind the small SlackPort interface the supervisor uses. */
export class SlackAdapter implements SlackPort {
  readonly #client: WebClient;
  readonly #names = new Map<string, string>();

  constructor(client: WebClient) {
    this.#client = client;
  }

  async post(channel: string, threadTs: string, text: string, opts: { broadcast?: boolean } = {}) {
    const res = await this.#client.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text,
      reply_broadcast: opts.broadcast ?? false,
      unfurl_links: false,
    });
    return res.ts;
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
    if (channel) await this.#client.chat.postMessage({ channel, text, unfurl_links: false });
  }

  async react(channel: string, ts: string, name: string) {
    try {
      await this.#client.reactions.add({ channel, timestamp: ts, name });
    } catch {
      // Already reacted or emoji missing: not worth failing a request over.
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

  async permalink(channel: string, ts: string): Promise<string | undefined> {
    try {
      const res = await this.#client.chat.getPermalink({ channel, message_ts: ts });
      return res.permalink ?? undefined;
    } catch {
      return undefined;
    }
  }
}
