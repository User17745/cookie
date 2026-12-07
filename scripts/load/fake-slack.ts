// A stand-in for Slack's Web API, for the load test (scripts/load/run.ts). The relay's real Slack
// clients (Bolt's WebClient) talk to it over HTTP, so their 429 handling, retries and queue pauses
// run exactly as in production. It pushes back the way Slack does: each method has a per-minute
// limit for the whole app (Slack's documented tiers), chat.postMessage is held to about one a second
// per channel, and anything over gets a 429 with Retry-After. Nothing here is real Slack: the
// limits come from Slack's docs (see METHOD_TIER in src/relay/quota.ts), so a run proves the relay
// stays inside those numbers, not that Slack will agree with them.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { METHOD_TIER, TIER_PER_MINUTE } from "../../src/relay/quota.ts";

/** One message the fake Slack keeps, as conversations.history and conversations.replies return it. */
interface FakeMessage {
  ts: string;
  user?: string;
  bot_id?: string;
  text: string;
  thread_ts?: string;
}

/** A chat.postMessage the relay made, for the load test's accounting. */
export interface Posted {
  at: number;
  channel: string;
  threadTs?: string;
  text: string;
  ts: string;
}

export interface FakeSlackOptions {
  botUserId: string;
  botId: string;
  teamId: string;
  /** Who is in each channel (bot included). DMs are worked out from `dmOf`. */
  members: Record<string, string[]>;
  /** The DM channel for each person. */
  dmOf: Record<string, string>;
  /** Real names by user ID. */
  names: Record<string, string>;
  /** How many replies each long thread has (conversations.replies pages through them). */
  threadLength: number;
  /** Multiplies every limit: 0.5 halves them, to see how much headroom there is. */
  limitScale: number;
  /** Methods with no limit at all, to measure demand past a known bottleneck. */
  lifted?: string[];
  /** chat.postMessage's per-channel burst (Slack says only "short bursts are OK"; 5 is a guess). */
  postBurst?: number;
  /** Added to every call, in ms (Slack's own latency is about 50 to 300 ms). */
  latencyMs: () => number;
  onPost?: (p: Posted) => void;
}

/** What a run counted at the fake Slack. */
export interface SlackCounts {
  /** Calls answered, by method. */
  calls: Record<string, number>;
  /** 429s sent for being over a limit, by method. */
  limited: Record<string, number>;
  /** chat.postMessage 429s by channel, to tell whose posts tripped Slack's per-channel limit. */
  limitedPostsByChannel: Record<string, number>;
  /** chat.postMessage calls let through, by channel. */
  postsByChannel: Record<string, number>;
  /** 429s a scenario asked for on purpose (pause), by method: not the relay's doing, kept apart. */
  paused: Record<string, number>;
  /** Bytes of files uploaded, and how many. */
  uploads: { count: number; bytes: number };
  /** Files served to the relay, and their bytes. */
  downloads: { count: number; bytes: number };
  /** The most calls of one method in any one minute (rolling, sampled each second). */
  peakPerMinute: Record<string, number>;
}

const PAGE_LIMIT_DEFAULT = 100;

export class FakeSlack {
  readonly #o: FakeSlackOptions;
  #server: Server | null = null;
  #n = 0;
  /** Recent call times per method, for the per-minute limits (and the peak count). */
  readonly #recent = new Map<string, number[]>();
  /** Per-channel token buckets for chat.postMessage. */
  readonly #postBuckets = new Map<string, { tokens: number; at: number }>();
  /** Methods forced to answer 429 until a time (a scenario pausing Slack's reads). */
  readonly #pausedUntil = new Map<string, number>();
  readonly counts: SlackCounts = {
    calls: {},
    limited: {},
    limitedPostsByChannel: {},
    postsByChannel: {},
    paused: {},
    peakPerMinute: {},
    uploads: { count: 0, bytes: 0 },
    downloads: { count: 0, bytes: 0 },
  };
  /** Files people shared, by ID: where, how big, and whether text (masked by the relay) or binary. */
  readonly #files = new Map<string, { channel: string; size: number; text: boolean }>();
  #base = "";
  #peakTimer: NodeJS.Timeout | null = null;
  /** Long threads by their parent ts, generated on first read. */
  readonly #threads = new Map<string, FakeMessage[]>();

  constructor(o: FakeSlackOptions) {
    this.#o = o;
  }

  /** Starts listening on a free localhost port; returns the base URL WebClient wants (ends in /api/). */
  async start(): Promise<string> {
    this.#server = createServer((req, res) => {
      // Slack's file host: a shared file's bytes (the relay fetches these with the bot token).
      if (req.method === "GET" && req.url?.startsWith("/files-pri/")) return void this.#serveFile(req.url.split("/")[2] ?? "", res);
      // An upload's bytes (files.uploadV2 sends them to an upload URL, then completes the upload).
      // A transfer cut off half way fails only that transfer (no answer if the connection is gone).
      if (req.method === "POST" && req.url === "/upload")
        return void this.#receiveUpload(req, res).catch(() => {
          if (!res.headersSent && !res.destroyed) res.writeHead(400).end();
        });
      this.#handle(req)
        .then(({ status, body, retryAfter }) => {
          res.writeHead(status, { "content-type": "application/json", ...(retryAfter ? { "retry-after": String(retryAfter) } : {}) });
          res.end(JSON.stringify(body));
        })
        .catch((err) => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: `fake_slack_bug: ${(err as Error).message}` }));
        });
    });
    await new Promise<void>((r) => this.#server!.listen(0, "127.0.0.1", r));
    // The peak per-minute count of each method, sampled once a second.
    this.#peakTimer = setInterval(() => {
      const now = Date.now();
      for (const [method, times] of this.#recent) {
        const n = times.filter((t) => now - t < 60_000).length;
        if (n > (this.counts.peakPerMinute[method] ?? 0)) this.counts.peakPerMinute[method] = n;
      }
    }, 1000);
    this.#base = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/`;
    return `${this.#base}api/`;
  }

  async stop(): Promise<void> {
    if (this.#peakTimer) clearInterval(this.#peakTimer);
    this.#server?.closeAllConnections();
    await new Promise((r) => this.#server?.close(r));
  }

  /** A file someone shared in `channel`: files.info describes it and the file host serves `size` bytes. */
  addFile(id: string, channel: string, size: number, text: boolean): void {
    this.#files.set(id, { channel, size, text });
  }

  #serveFile(id: string, res: import("node:http").ServerResponse): void {
    const f = this.#files.get(id);
    if (!f) return void res.writeHead(404).end();
    const body = f.text ? textBody(f.size) : binaryBody(f.size);
    this.counts.downloads.count++;
    this.counts.downloads.bytes += body.length;
    setTimeout(() => res.writeHead(200, { "content-type": f.text ? "text/plain" : "image/png" }).end(body), this.#o.latencyMs() + body.length / 50_000);
  }

  async #receiveUpload(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    let bytes = 0;
    for await (const c of req) bytes += (c as Buffer).length;
    this.counts.uploads.count++;
    this.counts.uploads.bytes += bytes;
    // An upload takes three Slack calls and the transfer; about 20 MB/s plus each call's latency.
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'), 3 * this.#o.latencyMs() + bytes / 20_000);
  }

  /** Makes these methods answer 429 (with the remaining wait as Retry-After) until `ms` from now. */
  pause(methods: string[], ms: number): void {
    for (const m of methods) this.#pausedUntil.set(m, Date.now() + ms);
  }

  /** The documented per-minute limit for a method, scaled, or undefined when Slack sets none we model. */
  limitFor(method: string): number | undefined {
    const tier = METHOD_TIER[method];
    if (this.#o.lifted?.includes(method)) return undefined;
    return tier ? Math.max(1, Math.floor(TIER_PER_MINUTE[tier] * this.#o.limitScale)) : undefined;
  }

  async #handle(req: IncomingMessage): Promise<{ status: number; body: Record<string, unknown>; retryAfter?: number }> {
    const method = (req.url ?? "").replace(/^\/api\//, "").split("?")[0] ?? "";
    const args = await readArgs(req);
    await new Promise((r) => setTimeout(r, this.#o.latencyMs()));
    const now = Date.now();
    const paused = this.#pausedUntil.get(method) ?? 0;
    if (paused > now) {
      this.counts.paused[method] = (this.counts.paused[method] ?? 0) + 1;
      return { status: 429, body: { ok: false, error: "ratelimited" }, retryAfter: Math.ceil((paused - now) / 1000) };
    }
    const wait = this.#overLimit(method, args, now);
    if (wait) {
      this.counts.limited[method] = (this.counts.limited[method] ?? 0) + 1;
      if (method === "chat.postMessage") this.counts.limitedPostsByChannel[args.channel] = (this.counts.limitedPostsByChannel[args.channel] ?? 0) + 1;
      return { status: 429, body: { ok: false, error: "ratelimited" }, retryAfter: wait };
    }
    this.counts.calls[method] = (this.counts.calls[method] ?? 0) + 1;
    if (method === "chat.postMessage") this.counts.postsByChannel[args.channel] = (this.counts.postsByChannel[args.channel] ?? 0) + 1;
    return { status: 200, body: this.#answer(method, args, now) };
  }

  /** Seconds to wait when this call is over a limit, else 0. Counts the call against the limit when it's let through. */
  #overLimit(method: string, args: Record<string, any>, now: number): number {
    const times = (this.#recent.get(method) ?? []).filter((t) => now - t < 60_000);
    this.#recent.set(method, times);
    const limit = this.limitFor(method);
    if (limit !== undefined && times.length >= limit) return Math.max(1, Math.ceil((60_000 - (now - times[0]!)) / 1000));
    if (method === "chat.postMessage") {
      // About one message a second per channel, with a short burst allowed (Slack: "short bursts are OK").
      const perSecond = this.#o.limitScale;
      const capacity = Math.max(1, Math.round((this.#o.postBurst ?? 5) * this.#o.limitScale));
      const key = String(args.channel);
      const b = this.#postBuckets.get(key) ?? { tokens: capacity, at: now };
      b.tokens = Math.min(capacity, b.tokens + ((now - b.at) / 1000) * perSecond);
      b.at = now;
      this.#postBuckets.set(key, b);
      if (b.tokens < 1) return 1;
      b.tokens -= 1;
    }
    times.push(now);
    return 0;
  }

  #ts(): string {
    return `${1_800_000_000 + ++this.#n}.000100`;
  }

  #answer(method: string, args: Record<string, any>, now: number): Record<string, unknown> {
    const o = this.#o;
    switch (method) {
      case "auth.test":
        return { ok: true, user_id: o.botUserId, bot_id: o.botId, team_id: o.teamId, user: "loadbot" };
      case "users.info": {
        const real = o.names[args.user] ?? "";
        return { ok: true, user: { id: args.user, team_id: o.teamId, is_bot: args.user === o.botUserId, profile: { display_name: real, real_name: real } } };
      }
      case "conversations.members":
        if (!o.members[args.channel]) return { ok: false, error: "channel_not_found" };
        return { ok: true, members: o.members[args.channel], response_metadata: { next_cursor: "" } };
      case "conversations.info": {
        const owner = Object.entries(o.dmOf).find(([, dm]) => dm === args.channel)?.[0];
        return owner
          ? { ok: true, channel: { id: args.channel, is_im: true, user: owner } }
          : { ok: true, channel: { id: args.channel, name: `team-${args.channel}`, is_channel: true, is_member: true } };
      }
      case "conversations.open":
        return { ok: true, channel: { id: o.dmOf[String(args.users).split(",")[0]!] ?? "D_UNKNOWN" } };
      case "chat.postMessage": {
        const ts = this.#ts();
        o.onPost?.({ at: now, channel: args.channel, threadTs: args.thread_ts, text: String(args.text ?? ""), ts });
        return { ok: true, ts, channel: args.channel };
      }
      case "conversations.replies":
        return this.#page(this.#thread(String(args.channel), String(args.ts)), args);
      case "conversations.history":
        return this.#page(this.#history(String(args.channel), args, now), args);
      case "files.info": {
        const f = this.#files.get(String(args.file));
        if (!f) return { ok: false, error: "file_not_found" };
        const id = String(args.file);
        return {
          ok: true,
          file: {
            id,
            name: f.text ? `${id}.log` : `${id}.png`,
            mimetype: f.text ? "text/plain" : "image/png",
            size: f.size,
            channels: f.channel.startsWith("C") ? [f.channel] : [],
            ims: f.channel.startsWith("D") ? [f.channel] : [],
            url_private_download: `https://files.slack.com/files-pri/${id}/download`,
          },
        };
      }
      case "chat.getPermalink":
        return { ok: true, permalink: `https://loadtest.slack.com/archives/${args.channel}/p${String(args.message_ts).replace(".", "")}` };
      default:
        return { ok: true, ts: args.ts ?? this.#ts() };
    }
  }

  /** Who talks in a conversation: in a DM its owner and the bot; in a channel, six of its members. */
  #talkers(channel: string, seed: string): Array<{ user: string; bot?: boolean }> {
    const owner = Object.entries(this.#o.dmOf).find(([, dm]) => dm === channel)?.[0];
    if (owner) return [{ user: owner }, { user: this.#o.botUserId, bot: true }];
    const members = (this.#o.members[channel] ?? []).filter((m) => m !== this.#o.botUserId);
    const first = [...seed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % Math.max(1, members.length);
    return Array.from({ length: Math.min(6, members.length) }, (_, i) => ({ user: members[(first + i) % members.length]! }));
  }

  /** A long thread under `parent` in `channel`, made up once: its talkers taking turns, a few lines each. */
  #thread(channel: string, parent: string): FakeMessage[] {
    const key = `${channel}:${parent}`;
    let t = this.#threads.get(key);
    if (!t) {
      const people = this.#talkers(channel, parent);
      t = Array.from({ length: this.#o.threadLength }, (_, i) => {
        const who = people[i % people.length]!;
        return {
          ts: `${Number(parent.split(".")[0]) + i}.000100`,
          ...(who.bot ? { bot_id: this.#o.botId } : { user: who.user }),
          text: `earlier message ${i} in this thread: some context someone typed, a link or two, and a question about the release`,
          thread_ts: parent,
        };
      });
      this.#threads.set(key, t);
    }
    return t;
  }

  /**
   * A conversation's recent top-level messages, as conversations.history returns them: one every
   * 10 minutes going back a day before now, newest first, inside `oldest`/`latest` as Slack applies them.
   */
  #history(channel: string, args: Record<string, any>, now: number): FakeMessage[] {
    const people = this.#talkers(channel, channel);
    const newest = Math.floor(now / 1000);
    const all: FakeMessage[] = Array.from({ length: 144 }, (_, i) => {
      const who = people[i % people.length]!;
      return {
        ts: `${newest - 60 - i * 600}.000100`,
        ...(who.bot ? { bot_id: this.#o.botId } : { user: who.user }),
        text: `an earlier message from today (${i}): a question, an answer, a link`,
      };
    });
    const oldest = args.oldest !== undefined ? Number(args.oldest) : -Infinity;
    const latest = args.latest !== undefined ? Number(args.latest) : Infinity;
    const inclusive = args.inclusive === true || args.inclusive === "true" || args.inclusive === "1";
    return all.filter((m) => {
      const ts = Number(m.ts);
      return inclusive ? ts >= oldest && ts <= latest : ts > oldest && ts < latest;
    });
  }

  /** One page of messages, as Slack pages them: `limit` at a time, with a cursor while there are more. */
  #page(all: FakeMessage[], args: Record<string, any>): Record<string, unknown> {
    const start = Number(args.cursor ?? 0) || 0;
    const limit = Math.min(Number(args.limit) || PAGE_LIMIT_DEFAULT, 1000);
    const messages = all.slice(start, start + limit);
    const more = start + limit < all.length;
    return { ok: true, messages, has_more: more, response_metadata: { next_cursor: more ? String(start + limit) : "" } };
  }
}

/** The call's arguments: WebClient sends a form (most methods) or JSON. */
async function readArgs(req: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  if ((req.headers["content-type"] ?? "").includes("json")) return JSON.parse(raw);
  const out: Record<string, any> = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    // WebClient sends nested values (blocks, attachments) as JSON strings in the form.
    out[k] = /^[[{]/.test(v) ? safeJson(v) : v;
  }
  return out;
}

function safeJson(v: string): unknown {
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** A log-like text file of about `size` bytes, with an email address and a token now and then for the relay to mask. */
export function textBody(size: number): Buffer {
  const line = `2026-12-07T10:00:00Z INFO build step finished for someone@example.com in 1234 ms (token ${"xox"}b-1234567890-abcdef)\n`;
  return Buffer.from(line.repeat(Math.max(1, Math.ceil(size / line.length)))).subarray(0, size);
}

/** A binary file of `size` bytes (a screenshot, say): it has NUL bytes, so the relay doesn't mask it. */
export function binaryBody(size: number): Buffer {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i += 97) b[i] = i & 0xff;
  return b;
}
