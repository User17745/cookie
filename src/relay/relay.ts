// The relay: a plain message router with no AI in it. It holds the only Slack connection, decides
// which worker (if any) a message is for, and makes Slack calls for workers after checking them.
// See docs/RELAY.md. The Slack connection is passed in (src/relay/index.ts), so tests can use a fake.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { RelayDb, hashKey } from "./db.ts";
import { PolicyError, vetCall } from "./policy.ts";
import { Batcher, decide, isFromPerson, mentionAddedByEdit, stripMention } from "../shared/router.ts";
import { CLOSE, pickMessage, type RelayToWorker, type SlackMessage, type Trigger, type WorkerRequest, type WorkerToRelay } from "../shared/protocol.ts";
import { footerOf, withFooter } from "../slack/blocks.ts";
import { slackErrorCode } from "../slack/transport.ts";
import { SIGNATURE_REACTION, pickOpening, reactionDelayMs, relayLines } from "../copy/lines.ts";

/** The relay's Slack connection (Bolt's client in production, a fake in tests). */
export interface RelaySlack {
  call(method: string, args: Record<string, unknown>): Promise<any>;
  upload(args: { channel_id: string; thread_ts?: string; file: Buffer; filename: string; title: string; initial_comment?: string }): Promise<void>;
  /** GET a Slack-hosted file with the bot token. */
  fetchFile(url: string): Promise<Response>;
}

export interface RelayOptions {
  db: RelayDb;
  slack: RelaySlack;
  botUserId: string;
  /** Always allowed; named in "ask … to add you". */
  adminId: string;
  /** Base wait for a person's next message (adapted per message; see quietWindowFor). */
  quietMs: number;
  /** Linked from "Slacko isn't set up for you yet". */
  guideUrl: string;
  displayName?: string;
  iconUrl?: string;
  signatureEmoji?: string;
  /** Pause before each reaction (default 1 to 2 s, so it doesn't feel instant). 0 reacts at once. */
  reactionDelayMs?: () => number;
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}

/** A queued request waits this long for its worker to (re)connect. */
export const QUEUE_TTL_MS = 2 * 60_000;
const MEMBERS_TTL_MS = 2 * 60_000;
const SOLO_TTL_MS = 10 * 60_000;
const PING_MS = 30_000;
const MAX_FILE = 50 * 1024 * 1024;
/** A file posted this soon after its owner's labelled message in the same thread needs no label of its own. */
const LABEL_COVERS_MS = 10 * 60_000;
const MAX_PENDING_CODES = 50;
const PAIR_PER_IP = 5;
const PAIR_WINDOW_MS = 10 * 60_000;
const CONVERSATION = /^[CGD][A-Z0-9]{6,}$/;
const TS = /^\d{10}\.\d{6}$/;
/** A 1:1 DM with Slacko. Membership is checked first, so it's the owner's own DM. */
const ownDm = (channel: string) => channel.startsWith("D");
const PAIR = /^\s*pair\s+(\d{4}-\d{4})\s*$/i;
const UNPAIR = /^\s*unpair\s*$/i;

interface Conn {
  ws: WebSocket;
  keyHash: string;
  owner: string;
  alive: boolean;
  /** Requests sent on this connection but not yet acknowledged, by request id. */
  unacked: Map<string, Held>;
}

interface Held {
  req: WorkerRequest;
  at: number;
}

export class Relay {
  readonly #o: Required<Omit<RelayOptions, "iconUrl" | "signatureEmoji" | "displayName" | "reactionDelayMs">> & Pick<RelayOptions, "iconUrl" | "signatureEmoji" | "displayName" | "reactionDelayMs">;
  readonly #wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  /** Live worker connections, by owner's Slack ID. */
  readonly #conns = new Map<string, Conn>();
  /** Connections waiting for their owner to DM the pairing code, by key hash. */
  readonly #pairing = new Map<string, WebSocket>();
  /** Requests waiting for a worker to connect, by owner. */
  readonly #queue = new Map<string, Held[]>();
  readonly #members = new Map<string, { ids: Set<string>; at: number }>();
  readonly #solo = new Map<string, { value: boolean; at: number }>();
  readonly #isBot = new Map<string, boolean>();
  readonly #names = new Map<string, string>();
  /** The last labelled message per thread (`${channel}:${thread_ts}`): whose it was, and when. */
  readonly #lastLabel = new Map<string, { owner: string; at: number }>();
  /** "Not set up" / "offline" notices already sent today: `${user}:${kind}:${day}`. */
  readonly #noticed = new Set<string>();
  readonly #pairAttempts = new Map<string, number[]>();
  readonly #batcher: Batcher;
  #timers: NodeJS.Timeout[] = [];
  #persona: { username?: string; icon_url?: string } | null;
  /** Slacko's own emoji; dropped (falls back to :+1:) once Slack says the workspace doesn't have it. */
  #signatureEmoji: string | undefined;

  constructor(opts: RelayOptions) {
    this.#o = { now: Date.now, log: (m, e) => console.log(`[relay] ${m}`, e ?? ""), ...opts };
    this.#persona = opts.displayName || opts.iconUrl ? { username: opts.displayName, icon_url: opts.iconUrl } : null;
    this.#signatureEmoji = opts.signatureEmoji;
    this.#o.db.allow(opts.adminId);
    this.#batcher = new Batcher(opts.quietMs, (owner, trigger, messages) => void this.#deliver(owner, trigger, messages));
  }

  // ---- HTTP and WebSocket plumbing -------------------------------------------------------------

  /** Serves /worker (WebSocket), /files/:id, /upload and /health on an http server. */
  attach(server: Server): void {
    server.on("upgrade", (req, socket, head) => this.#onUpgrade(req, socket, head));
    server.on("request", (req, res) => void this.#onHttp(req, res));
    this.#timers.push(setInterval(() => this.#ping(), PING_MS));
    this.#timers.push(setInterval(() => void this.sweep(), 10_000));
  }

  stop(): void {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    this.#batcher.flushAll();
    for (const c of this.#conns.values()) c.ws.close(1001);
    for (const ws of this.#pairing.values()) ws.close(1001);
    this.#wss.close();
  }

  /** The bearer key from a request, or null. */
  #keyOf(req: IncomingMessage): string | null {
    const m = /^Bearer\s+(\S{32,200})$/.exec(req.headers.authorization ?? "");
    return m ? m[1]! : null;
  }

  #onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (new URL(req.url ?? "/", "http://relay").pathname !== "/worker") return void socket.destroy();
    const key = this.#keyOf(req);
    if (!key) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return void socket.destroy();
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#onWorker(ws, hashKey(key), this.#clientIp(req)));
  }

  #clientIp(req: IncomingMessage): string {
    // Behind the Cloudflare tunnel every connection comes from localhost; Cloudflare passes the real one.
    const cf = req.headers["cf-connecting-ip"];
    return (Array.isArray(cf) ? cf[0] : cf) || req.socket.remoteAddress || "unknown";
  }

  #onWorker(ws: WebSocket, keyHash: string, ip: string): void {
    const owner = this.#o.db.ownerOf(keyHash);
    if (owner) return void this.#connectOwner(ws, keyHash, owner);

    // Not paired yet: hand out a code, within limits (this socket needs no prior secret).
    const now = this.#o.now();
    // A key reconnecting while its code is still live (e.g. after a network blip) gets the same
    // code back, so the one on screen keeps working and it doesn't count as a new attempt.
    const live = this.#o.db.liveCode(keyHash);
    if (live) return void this.#awaitPairing(ws, keyHash, live);
    const recent = (this.#pairAttempts.get(ip) ?? []).filter((t) => now - t < PAIR_WINDOW_MS);
    if (recent.length >= PAIR_PER_IP || this.#o.db.pendingCodes() >= MAX_PENDING_CODES) {
      ws.close(1008, "too many pairing attempts; try again later");
      return;
    }
    this.#pairAttempts.set(ip, [...recent, now]);
    this.#awaitPairing(ws, keyHash, this.#o.db.createCode(keyHash));
  }

  /** Shows the code and keeps the socket until its owner DMs it, or it expires. */
  #awaitPairing(ws: WebSocket, keyHash: string, { code, expiresAt }: { code: string; expiresAt: number }): void {
    const now = this.#o.now();
    const old = this.#pairing.get(keyHash);
    this.#pairing.set(keyHash, ws);
    if (old && old !== ws) old.close(CLOSE.replaced, "a newer pairing attempt took over");
    this.#send(ws, { type: "pairCode", code, expiresAt });
    const expiry = setTimeout(() => {
      if (this.#pairing.get(keyHash) === ws) {
        this.#pairing.delete(keyHash);
        ws.close(CLOSE.unpaired, "pairing code expired");
      }
    }, expiresAt - now);
    ws.on("close", () => {
      clearTimeout(expiry);
      if (this.#pairing.get(keyHash) === ws) this.#pairing.delete(keyHash);
    });
  }

  async #connectOwner(ws: WebSocket, keyHash: string, owner: string): Promise<void> {
    // Look the name up first: once the connection is registered, requests may be sent on it, and
    // the worker must have its hello before any of them.
    const name = await this.#name(owner);
    if (ws.readyState !== WebSocket.OPEN) return;
    // One live connection per key: a second one replaces the first.
    const old = this.#conns.get(owner);
    const conn: Conn = { ws, keyHash, owner, alive: true, unacked: new Map() };
    this.#send(ws, { type: "hello", botUserId: this.#o.botUserId, owner: { id: owner, name } });
    this.#conns.set(owner, conn);
    if (old) old.ws.close(CLOSE.replaced, "replaced by a newer connection");
    ws.on("pong", () => (conn.alive = true));
    ws.on("message", (data) => void this.#onWorkerMessage(conn, String(data)));
    ws.on("close", () => this.#onWorkerClose(conn));
    this.#o.log(`worker connected for ${owner}`);
    this.#flushQueue(owner);
  }

  #onWorkerClose(conn: Conn): void {
    if (this.#conns.get(conn.owner) === conn) this.#conns.delete(conn.owner);
    // Anything sent on this connection but not acknowledged goes back in the queue, to be
    // resent on reconnect (or to the connection that replaced it).
    if (conn.unacked.size) {
      this.#queue.set(conn.owner, [...conn.unacked.values(), ...(this.#queue.get(conn.owner) ?? [])]);
      conn.unacked.clear();
      this.#flushQueue(conn.owner);
    }
    this.#o.log(`worker disconnected for ${conn.owner}`);
  }

  #ping(): void {
    // Pairing sockets carry no traffic for up to 10 minutes; pings keep proxies (Cloudflare closes
    // idle WebSockets after ~100 s) from dropping them.
    for (const ws of this.#pairing.values()) ws.ping();
    for (const c of this.#conns.values()) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }

  #send(ws: WebSocket, msg: RelayToWorker): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  /** Re-checks a connection's key on every use, so `revoke` and `unpair` take effect at once. */
  #stillValid(conn: Conn): boolean {
    if (this.#o.db.ownerOf(conn.keyHash) === conn.owner) return true;
    conn.ws.close(CLOSE.revoked, "key revoked");
    return false;
  }

  async #onWorkerMessage(conn: Conn, raw: string): Promise<void> {
    let msg: WorkerToRelay;
    try {
      msg = JSON.parse(raw) as WorkerToRelay;
    } catch {
      return;
    }
    if (!this.#stillValid(conn)) return;
    if (msg.type === "ack") {
      conn.unacked.delete(msg.id);
      return;
    }
    if (msg.type !== "call" || typeof msg.id !== "string" || typeof msg.method !== "string") return;
    try {
      const data = await this.callFor(conn.owner, msg.method, msg.args);
      this.#send(conn.ws, { type: "result", id: msg.id, ok: true, data });
    } catch (err) {
      const error = err instanceof PolicyError ? err.code : (slackErrorCode(err) ?? (err as Error).message ?? "error");
      this.#send(conn.ws, { type: "result", id: msg.id, ok: false, error });
    }
  }

  // ---- Slack calls for workers ----------------------------------------------------------------

  /** Checks a worker's call against its owner, then makes it. Public for tests. */
  async callFor(owner: string, method: string, args: unknown): Promise<unknown> {
    const name = await this.#name(owner);
    const vetted = await vetCall(method, args, {
      owner: { id: owner, name },
      isMember: (channel) => this.isMember(owner, channel),
      postOwner: (channel, ts) => this.#o.db.postOwner(channel, ts),
    });
    if (vetted.method === "chat.postMessage" || vetted.method === "chat.update") {
      const { footer, ...rest } = vetted.args;
      // The relay adds whose Slacko this is; the worker can't remove or change it. Not needed in the
      // owner's own DM with Slacko (vetCall checked it's theirs): only they can see it.
      const label = ownDm(String(rest.channel)) ? undefined : `for ${name}`;
      const foot = footerOf(typeof footer === "string" ? footer : undefined, label);
      let res;
      try {
        res = await this.#post(vetted.method, { ...rest, blocks: withFooter(String(rest.text), foot) });
      } catch (err) {
        // If Slack ever rejects a table block, send the reply as plain text rather than lose it.
        if (!/invalid_blocks/.test(slackErrorCode(err) ?? "")) throw err;
        this.#o.log(`Slack rejected the message blocks (${slackErrorCode(err)}); sending without tables`);
        res = await this.#post(vetted.method, { ...rest, blocks: withFooter(String(rest.text), foot, { tables: false }) });
      }
      if (vetted.recordPost && res?.ts) this.#o.db.recordPost(String(rest.channel), res.ts, owner);
      if (label && vetted.method === "chat.postMessage") this.#lastLabel.set(`${rest.channel}:${rest.thread_ts ?? ""}`, { owner, at: this.#o.now() });
      return res;
    }
    const res = await this.#o.slack.call(vetted.method, vetted.args);
    if (vetted.method === "conversations.open" && res?.channel?.id) this.#o.db.recordDm(res.channel.id, owner);
    return res;
  }

  async #post(method: string, args: Record<string, unknown>) {
    const base = method === "chat.postMessage" ? { ...args, unfurl_links: false } : args;
    if (this.#persona && method === "chat.postMessage") {
      try {
        return await this.#o.slack.call(method, { ...base, ...this.#persona });
      } catch (err) {
        const code = slackErrorCode(err);
        if (code !== "missing_scope" && code !== "not_allowed_token_type") throw err;
        this.#persona = null;
      }
    }
    return this.#o.slack.call(method, base);
  }

  /** True when `user` is a member of the conversation. */
  async isMember(user: string, channel: string): Promise<boolean> {
    if (!CONVERSATION.test(channel)) return false;
    if (channel.startsWith("D")) {
      const known = this.#o.db.dmUser(channel);
      if (known) return known === user;
      try {
        const info = await this.#o.slack.call("conversations.info", { channel });
        const other = info?.channel?.user as string | undefined;
        if (other) this.#o.db.recordDm(channel, other);
        return other === user;
      } catch {
        return false;
      }
    }
    return (await this.#memberIds(channel)).has(user);
  }

  async #memberIds(channel: string): Promise<Set<string>> {
    const hit = this.#members.get(channel);
    if (hit && this.#o.now() - hit.at < MEMBERS_TTL_MS) return hit.ids;
    const ids = new Set<string>();
    try {
      let cursor: string | undefined;
      do {
        const res = await this.#o.slack.call("conversations.members", { channel, limit: 200, cursor });
        for (const id of res?.members ?? []) ids.add(id);
        cursor = res?.response_metadata?.next_cursor || undefined;
      } while (cursor && ids.size < 5000);
    } catch {
      return ids; // Can't read it: nobody counts as a member (fail closed). Not cached.
    }
    this.#members.set(channel, { ids, at: this.#o.now() });
    return ids;
  }

  async #isSolo(channel: string): Promise<boolean> {
    const hit = this.#solo.get(channel);
    if (hit && this.#o.now() - hit.at < SOLO_TTL_MS) return hit.value;
    let humans = 0;
    for (const id of await this.#memberIds(channel)) {
      let bot = this.#isBot.get(id);
      if (bot === undefined) {
        const u = await this.#o.slack.call("users.info", { user: id }).catch(() => null);
        bot = !!(u?.user?.is_bot || id === "USLACKBOT");
        this.#isBot.set(id, bot);
      }
      if (!bot && ++humans > 1) break;
    }
    const value = humans === 1;
    this.#solo.set(channel, { value, at: this.#o.now() });
    return value;
  }

  async #name(user: string): Promise<string> {
    const hit = this.#names.get(user);
    if (hit) return hit;
    try {
      const res = await this.#o.slack.call("users.info", { user });
      const p = res?.user?.profile;
      const name = p?.display_name || p?.real_name || res?.user?.name || user;
      this.#names.set(user, name);
      return name;
    } catch {
      return user;
    }
  }

  // ---- Slack events -----------------------------------------------------------------------------

  /** Every message event from Slack comes through here. */
  async onSlackMessage(event: Record<string, unknown>): Promise<void> {
    // A tag added by editing counts as sent now, except where every message already reached
    // Slacko when first sent (DMs and channels where the sender is the only human).
    const edited = mentionAddedByEdit(event, this.#o.botUserId);
    const m = edited ?? pickMessage(event);
    if (!isFromPerson(m, this.#o.botUserId)) return;
    if (edited && (m.channel_type === "im" || (await this.#isSolo(m.channel)))) return;
    if (m.channel_type === "im") {
      this.#o.db.recordDm(m.channel, m.user!);
      const text = (m.text ?? "").trim();
      const pair = PAIR.exec(text);
      if (pair) return this.#pair(m, pair[1]!);
      if (UNPAIR.test(text)) return this.#unpair(m);
    }
    const d = await decide(m, { botUserId: this.#o.botUserId, hasOpenBatch: (k) => this.#batcher.has(k), isSolo: (c) => this.#isSolo(c) });
    if (d.kind === "ignore") return;
    const setUp = this.#o.db.hasKey(m.user!) && this.#o.db.isAllowed(m.user!);
    if (d.kind === "thanks") {
      if (setUp) await this.#react(m, SIGNATURE_REACTION);
      return;
    }
    const count = this.#batcher.add(d.key, d.trigger, m);
    if (setUp) await this.#react(m, count === 1 ? pickOpening(stripMention(m.text ?? "", this.#o.botUserId)).reaction : "eyes");
  }

  /** Reacts after a short, human-feeling pause. Never blocks or fails the message's handling. */
  async #react(m: SlackMessage, name: string): Promise<void> {
    const delay = (this.#o.reactionDelayMs ?? (() => reactionDelayMs()))();
    const add = async () => {
      const signature = name === SIGNATURE_REACTION;
      const emoji = signature ? (this.#signatureEmoji ?? "+1") : name;
      try {
        await this.#o.slack.call("reactions.add", { channel: m.channel, timestamp: m.ts, name: emoji });
      } catch (err) {
        // The custom emoji isn't in the workspace (yet): say so once and use :+1: until restart.
        if (signature && emoji !== "+1" && slackErrorCode(err) === "invalid_name") {
          this.#o.log(`custom emoji :${emoji}: isn't in this workspace; reacting with :+1: instead. Upload it as :${emoji}:.`);
          this.#signatureEmoji = undefined;
          await this.#o.slack.call("reactions.add", { channel: m.channel, timestamp: m.ts, name: "+1" }).catch(() => {});
        }
      }
    };
    if (delay <= 0) return add();
    setTimeout(() => void add(), delay).unref?.();
  }

  /** A closed batch: to the owner's worker, its queue, or a notice. Only ever the sender's own worker. */
  async #deliver(owner: string, trigger: Trigger, messages: SlackMessage[]): Promise<void> {
    const last = messages.at(-1)!;
    if (!this.#o.db.isAllowed(owner) || !this.#o.db.hasKey(owner)) {
      await this.#noticeOnce(owner, "setup", last, relayLines.notSetUp(this.#o.guideUrl));
      return;
    }
    const held: Held = { req: { id: randomUUID(), trigger, messages }, at: this.#o.now() };
    const conn = this.#conns.get(owner);
    if (conn && this.#stillValid(conn) && this.#sendRequest(conn, held)) return;
    this.#queue.set(owner, [...(this.#queue.get(owner) ?? []), held]);
    await this.#noticeOnce(owner, "offline", last, relayLines.offline);
  }

  #sendRequest(conn: Conn, held: Held): boolean {
    if (!this.#send(conn.ws, { type: "request", ...held.req })) return false;
    conn.unacked.set(held.req.id, held);
    return true;
  }

  #flushQueue(owner: string): void {
    const conn = this.#conns.get(owner);
    const items = this.#queue.get(owner) ?? [];
    if (!conn || !items.length) return;
    this.#queue.delete(owner);
    const now = this.#o.now();
    for (const held of items) {
      if (now - held.at > QUEUE_TTL_MS) void this.#notice(owner, held.req.messages.at(-1)!, relayLines.dropped);
      else if (!this.#sendRequest(conn, held)) this.#queue.set(owner, [...(this.#queue.get(owner) ?? []), held]);
    }
  }

  /** Drops queued requests whose worker didn't come back in time, telling the person. */
  async sweep(): Promise<void> {
    const now = this.#o.now();
    for (const [owner, items] of this.#queue) {
      const keep = items.filter((h) => now - h.at <= QUEUE_TTL_MS);
      for (const h of items.filter((x) => !keep.includes(x))) await this.#notice(owner, h.req.messages.at(-1)!, relayLines.dropped);
      if (keep.length) this.#queue.set(owner, keep);
      else this.#queue.delete(owner);
    }
  }

  async #noticeOnce(user: string, kind: string, where: SlackMessage, text: string): Promise<void> {
    const key = `${user}:${kind}:${new Date(this.#o.now()).toISOString().slice(0, 10)}`;
    if (this.#noticed.has(key)) return;
    this.#noticed.add(key);
    await this.#notice(user, where, text);
  }

  /** A message only the person sees, next to the message it's about. */
  async #notice(user: string, where: SlackMessage, text: string): Promise<void> {
    const inThread = !!where.thread_ts && where.thread_ts !== where.ts;
    await this.#o.slack
      .call("chat.postEphemeral", { channel: where.channel, user, text, ...(inThread ? { thread_ts: where.thread_ts } : {}) })
      .catch((err) => this.#o.log("notice failed", slackErrorCode(err) ?? err));
  }

  // ---- Pairing ----------------------------------------------------------------------------------

  async #reply(m: SlackMessage, text: string): Promise<void> {
    await this.#o.slack.call("chat.postMessage", { channel: m.channel, text }).catch((err) => this.#o.log("reply failed", slackErrorCode(err) ?? err));
  }

  async #pair(m: SlackMessage, code: string): Promise<void> {
    const user = m.user!;
    if (!this.#o.db.isAllowed(user)) return this.#reply(m, relayLines.notAllowed(this.#o.adminId));
    const r = this.#o.db.redeem(code, user);
    if (!r.ok) return this.#reply(m, relayLines.badCode);
    // Pairing again replaces the old key: close the old machine's connection.
    const old = this.#conns.get(user);
    if (old && old.keyHash !== r.keyHash) old.ws.close(CLOSE.revoked, "paired a different machine");
    const ws = this.#pairing.get(r.keyHash);
    this.#pairing.delete(r.keyHash);
    this.#o.log(`paired ${user}`);
    await this.#reply(m, relayLines.paired);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.removeAllListeners("close");
      await this.#connectOwner(ws, r.keyHash, user);
    }
  }

  async #unpair(m: SlackMessage): Promise<void> {
    const user = m.user!;
    const had = this.#o.db.unpair(user);
    this.#conns.get(user)?.ws.close(CLOSE.revoked, "unpaired");
    await this.#reply(m, had ? relayLines.unpaired : relayLines.nothingToUnpair);
  }

  // ---- File proxy -------------------------------------------------------------------------------

  async #onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://relay");
    try {
      if (req.method === "GET" && url.pathname === "/health") return void res.writeHead(200).end("ok");
      if (url.pathname === "/worker") return void res.writeHead(426).end("WebSocket only");
      const key = this.#keyOf(req);
      const owner = key ? this.#o.db.ownerOf(hashKey(key)) : undefined;
      if (url.pathname.startsWith("/files/") || url.pathname === "/upload") {
        if (!owner) return void res.writeHead(401).end("unauthorized");
        if (req.method === "GET" && url.pathname.startsWith("/files/")) return await this.#download(owner, decodeURIComponent(url.pathname.slice(7)), res);
        if (req.method === "POST" && url.pathname === "/upload") return await this.#upload(owner, url, req, res);
      }
      res.writeHead(404).end("not found");
    } catch (err) {
      this.#o.log("http error", err);
      if (!res.headersSent) res.writeHead(500).end("error");
      else res.destroy();
    }
  }

  /** GET /files/:id — a file shared in a conversation the owner is a member of. */
  async #download(owner: string, id: string, res: ServerResponse): Promise<void> {
    if (!/^F[A-Z0-9]{6,}$/.test(id)) return void res.writeHead(400).end("bad file id");
    const info = await this.#o.slack.call("files.info", { file: id }).catch(() => null);
    const f = info?.file as Record<string, any> | undefined;
    if (!f) return void res.writeHead(404).end("not found");
    const shares = f.shares ?? {};
    const where = new Set<string>([...(f.channels ?? []), ...(f.groups ?? []), ...(f.ims ?? []), ...Object.keys(shares.public ?? {}), ...Object.keys(shares.private ?? {})]);
    let allowed = false;
    for (const c of where) if ((allowed = await this.isMember(owner, c))) break;
    if (!allowed) return void res.writeHead(403).end("not shared with you");
    if ((f.size ?? 0) > MAX_FILE) return void res.writeHead(413).end("too large");
    const src = String(f.url_private_download ?? f.url_private ?? "");
    // Only ever fetch from Slack's own file host with the bot token.
    let host = "";
    try {
      host = new URL(src).hostname;
    } catch {
      // fall through
    }
    if (host !== "files.slack.com") return void res.writeHead(502).end("unexpected file host");
    const up = await this.#o.slack.fetchFile(src);
    const type = up.headers.get("content-type") ?? "application/octet-stream";
    if (!up.ok || type.startsWith("text/html")) return void res.writeHead(502).end("couldn't fetch the file");
    const body = Buffer.from(await up.arrayBuffer());
    if (body.length > MAX_FILE) return void res.writeHead(413).end("too large");
    res.writeHead(200, { "Content-Type": type, "Content-Length": body.length }).end(body);
  }

  /** POST /upload?channel=&thread_ts=&filename=&title= — raw bytes, into a conversation the owner is in. */
  async #upload(owner: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const channel = url.searchParams.get("channel") ?? "";
    const threadTs = url.searchParams.get("thread_ts") || undefined;
    if (!CONVERSATION.test(channel) || (threadTs && !TS.test(threadTs))) return void res.writeHead(400).end("bad channel or thread");
    if (!(await this.isMember(owner, channel))) return void res.writeHead(403).end("not_in_channel");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_FILE) return void res.writeHead(413).end("too large");
      chunks.push(chunk as Buffer);
    }
    const filename = (url.searchParams.get("filename") ?? "file").replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file";
    const title = (url.searchParams.get("title") ?? filename).slice(0, 200);
    // Files carry the owner's name too, unless the message right above them already does: the
    // owner's own labelled reply, posted moments ago in this thread with nobody else's in between.
    const last = this.#lastLabel.get(`${channel}:${threadTs ?? ""}`);
    const covered = ownDm(channel) || (last?.owner === owner && this.#o.now() - last.at < LABEL_COVERS_MS);
    await this.#o.slack.upload({ channel_id: channel, thread_ts: threadTs, file: Buffer.concat(chunks), filename, title, ...(covered ? {} : { initial_comment: `_for ${await this.#name(owner)}_` }) });
    res.writeHead(200).end("ok");
  }
}
