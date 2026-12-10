// The worker's side of the relay connection. It keeps a personal key on this machine, connects
// to the relay with it, pairs on first start, receives the owner's requests, and makes every
// Slack call through the relay (which checks it). Implements SlackTransport, so the rest of the
// worker only sees the SlackTransport interface.
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { SlackTransport } from "../slack/transport.ts";
import { VERSION } from "../version.ts";
import {
  BOT_ID,
  CLOSE,
  FILE_IDLE_MS,
  FILE_TRANSFER_MS,
  peerRevision,
  PROTOCOL,
  PROTOCOL_HEADER,
  VERSION_HEADER,
  INVITE_HEADER,
  type RelayFeatures,
  type RelayToWorker,
  type RunReport,
  type SlackFileRef,
  type WorkerRequest,
} from "../shared/protocol.ts";
import { generateSealKeys, type Sealed, type SealKeys } from "../shared/seal.ts";
import type { WidgetEvent } from "../slack/widgets.ts";
import { brand } from "../brand.ts";
import { logSafe } from "../shared/safe-path.ts";
import { holdsOwnSecret, maskSecrets } from "../shared/secrets.ts";

const CALL_TIMEOUT_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;
/** The relay pings every 30 s. After a laptop sleeps or changes network the socket can die
 * without a close event, so silence for this long means the connection is gone. */
const DEAD_AFTER_MS = 75_000;
/** A connect that hasn't completed by then (e.g. a proxy that accepts and never answers) is
 * given up: the socket errors and closes, and the usual backoff retries it. */
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** How many times an upload refused for the owner's call budget (429) is tried in all. */
const UPLOAD_TRIES = 3;
/** The longest wait between those tries, whatever the relay asks for. */
const MAX_UPLOAD_WAIT_MS = 30_000;
/** Request ids remembered, so one resent after a reconnect isn't handled twice. */
const SEEN_IDS = 500;

/** Reads this machine's relay key, creating it (readable only by this user) on first start. */
export function loadOrCreateKey(file: string): string {
  if (existsSync(file)) {
    const key = readFileSync(file, "utf8").trim();
    if (key.length >= 32) return key;
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const key = randomBytes(32).toString("base64url");
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows has no Unix modes; the file sits in the user's own profile folder.
  }
  return key;
}

/** A Slack user id (U… or, on Enterprise Grid, W…), as the relay's hello names the owner. Takes every id the relay's allow-list takes. */
const SLACK_USER_ID = /^[UW][A-Z0-9]+$/;

/** The owner's Slack id this machine was paired to, or null when none is saved yet (or it's unreadable). */
export function readOwnerPin(file: string): string | null {
  try {
    const id = readFileSync(file, "utf8").trim();
    return SLACK_USER_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Saves the owner's Slack id next to the key, readable only by this user. */
export function writeOwnerPin(file: string, ownerId: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${ownerId}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows has no Unix modes; the file sits in the user's own profile folder.
  }
}

/** The relay's WebSocket and HTTP addresses from RELAY_URL (https://…, http://…, wss://… or ws://…). */
export function relayAddresses(url: string): { ws: string; http: string } {
  const u = new URL(url);
  const secure = u.protocol === "https:" || u.protocol === "wss:";
  const host = u.host;
  return { ws: `${secure ? "wss" : "ws"}://${host}/worker`, http: `${secure ? "https" : "http"}://${host}` };
}

/**
 * How long to wait before trying an upload again after a 429, from its Retry-After header (seconds):
 * what it asks for, at most MAX_UPLOAD_WAIT_MS, and 1 s when it's missing or not a number.
 */
export function uploadWaitMs(retryAfter: string | null): number {
  const asked = Number(retryAfter ?? Number.NaN);
  return Math.min(MAX_UPLOAD_WAIT_MS, (Number.isFinite(asked) && asked >= 0 ? asked : 1) * 1000);
}

/** Wait before the nth reconnect: 1 s doubling to 30 s, with up to 30% jitter. */
export function backoffMs(attempt: number, rand: () => number = Math.random): number {
  const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.7 + 0.3 * rand()));
}

export interface RelayClientOptions {
  url: string;
  key: string;
  /** An invite token from the admin's invite DM: an unpaired key pairs with it, with no code. */
  invite?: string;
  /**
   * Where this machine keeps its owner's Slack id (next to the key). The first hello saves it; a
   * later hello naming someone else is refused, so a relay can't hand this machine to another
   * person. Left out: no pin (tests).
   */
  ownerFile?: string;
  /** Pairing on purpose (`--pair`): the hello's owner replaces the saved one instead of being refused. */
  repinOwner?: boolean;
  /**
   * `protocol`: the relay's revision (1 for relays from before revisions). `botId`: the bot's own
   * bot ID, from a relay on revision 6 or newer.
   */
  onHello: (hello: {
    botUserId: string;
    botHandle?: string;
    botId?: string;
    owner: { id: string; name: string };
    features: RelayFeatures;
    protocol: number;
  }) => void;
  /** A private value from the owner, sealed to this machine. Resolve true once it's saved. */
  onSecret?: (secret: { id: string; requestId: string; label: string; sealed: Sealed }, keys: SealKeys) => Promise<boolean>;
  /** botHandle: the Slack app's bot username, from relays that send it. */
  onPairCode: (code: string, expiresAt: number, botHandle?: string) => void;
  /**
   * The relay ended the pairing code it showed (it expired, or the person pressed Cancel: 4001).
   * Given, the client stops there; left out, it reconnects and the relay offers a new code, as a
   * service run wants. `--pair` gives it, so it fails instead of showing code after code.
   */
  onCodeEnded?: (reason: string) => void;
  /**
   * A request from the owner. It's acknowledged (the relay stops holding it) when the returned
   * promise settles, or earlier when `saved` is called; if nothing is returned, at once.
   */
  onRequest: (req: WorkerRequest, saved: (runId?: string) => void) => unknown;
  /** The owner used a widget on one of this worker's messages. */
  onAction?: (event: WidgetEvent) => void;
  /** The owner opened the bot's Home tab. */
  onHomeOpened?: () => void;
  /** The relay closed for good (key revoked or unpaired); the worker should stop. */
  /**
   * The relay won't take this worker. `pairAgain`: pairing again would fix it (false for a version
   * mismatch). `replaced`: another connection with the same key took over (4002).
   */
  onFatal?: (reason: string, pairAgain: boolean, replaced?: boolean) => void;
  log?: (msg: string) => void;
  /** For tests: how long without any traffic from the relay before reconnecting. */
  deadAfterMs?: number;
  /** For tests: how long a connect may take before it's given up and retried. */
  handshakeTimeoutMs?: number;
  /** For tests: how long a file download may go without new bytes before it's given up. */
  fileIdleMs?: number;
}

export class RelayClient implements SlackTransport {
  /** The options with their defaults; `onCodeEnded` stays optional (whether it's given matters). */
  readonly #o: Required<Omit<RelayClientOptions, "onCodeEnded">> & Pick<RelayClientOptions, "onCodeEnded">;
  readonly #addr: { ws: string; http: string };
  readonly #pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  #ws: WebSocket | null = null;
  #lastHeard = 0;
  #watchdog: NodeJS.Timeout | null = null;
  readonly #seen: string[] = [];
  /** Requests being picked up and not acknowledged yet. */
  readonly #handling = new Set<string>();
  #attempt = 0;
  /** This run's key pair for private values; the private half never leaves this process. */
  readonly #keys: SealKeys = generateSealKeys();
  #stopped = false;
  #ready = false;
  /** Shutting down: new requests are left unacknowledged, so the relay resends them after we go. */
  #draining = false;

  constructor(opts: RelayClientOptions) {
    this.#o = {
      log: (m) => console.log(`${brand.tag} ${m}`),
      onFatal: () => {},
      onSecret: async () => false,
      onAction: () => {},
      onHomeOpened: () => {},
      invite: "",
      ownerFile: "",
      repinOwner: false,
      deadAfterMs: DEAD_AFTER_MS,
      handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      fileIdleMs: FILE_IDLE_MS,
      ...opts,
    };
    this.#addr = relayAddresses(opts.url);
  }

  get connected(): boolean {
    return this.#ready;
  }

  start(): void {
    this.#stopped = false;
    this.#connect();
    this.#watchdog = setInterval(
      () => {
        const ws = this.#ws;
        if (ws?.readyState === WebSocket.OPEN && Date.now() - this.#lastHeard > this.#o.deadAfterMs) {
          this.#o.log("no word from the relay for a while; reconnecting");
          ws.terminate();
        }
      },
      Math.max(50, Math.round(this.#o.deadAfterMs / 5)),
    );
  }

  /**
   * Stops taking requests but stays connected, so work already being picked up can finish its
   * Slack calls. A request that arrives now isn't acknowledged or handled: when the connection
   * closes, the relay queues it again for the next worker run.
   */
  drain(): void {
    this.#draining = true;
  }

  stop(): void {
    this.#stopped = true;
    if (this.#watchdog) clearInterval(this.#watchdog);
    this.#watchdog = null;
    this.#ws?.close(1000);
  }

  #connect(): void {
    const ws = new WebSocket(this.#addr.ws, {
      headers: {
        Authorization: `Bearer ${this.#o.key}`,
        [PROTOCOL_HEADER]: String(PROTOCOL.speaks),
        [VERSION_HEADER]: VERSION,
        ...(this.#o.invite ? { [INVITE_HEADER]: this.#o.invite } : {}),
      },
      handshakeTimeout: this.#o.handshakeTimeoutMs,
    });
    this.#ws = ws;
    const heard = () => (this.#lastHeard = Date.now());
    ws.on("open", () => {
      // The wait resets on a hello or a pairing code, not here: a relay that accepts and then closes
      // at once (pairing rate-limited, crash-looping) would otherwise be retried about once a second.
      heard();
      this.#o.log(`connected to the relay`);
    });
    ws.on("ping", heard);
    ws.on("message", (data) => {
      heard();
      this.#onMessage(String(data));
    });
    ws.on("error", (err) => this.#o.log(`relay connection error: ${err.message}`));
    ws.on("close", (code, reason) => {
      this.#ready = false;
      for (const [id, p] of this.#pending) {
        clearTimeout(p.timer);
        // Same shape as Slack's errors, so callers see it as "try again later" (see retryable()).
        p.reject(Object.assign(new Error("relay_disconnected"), { data: { error: "relay_disconnected" } }));
        this.#pending.delete(id);
      }
      if (this.#ws === ws) this.#ws = null;
      if (this.#stopped) return;
      if (code === CLOSE.revoked || code === CLOSE.replaced || code === CLOSE.outdated) {
        const why =
          code === CLOSE.revoked
            ? "this worker was unpaired or revoked"
            : code === CLOSE.outdated
              ? `this worker is too old for the relay (${reason.toString() || "protocol too old"}); run the install command again to update it`
              : "another worker connected with the same key";
        this.#o.log(`relay closed the connection: ${why}`);
        this.#o.onFatal(why, code !== CLOSE.outdated, code === CLOSE.replaced);
        return;
      }
      if (code === CLOSE.unpaired && this.#o.onCodeEnded) {
        const why = reason.toString() || "pairing code expired or cancelled";
        this.#o.log(`relay closed the connection: ${why}`);
        this.#o.onCodeEnded(why);
        return;
      }
      const wait = backoffMs(this.#attempt++);
      this.#o.log(`relay connection closed (${code}${reason.length ? ` ${reason}` : ""}); retrying in ${Math.round(wait / 1000)} s`);
      setTimeout(() => !this.#stopped && this.#connect(), wait);
    });
  }

  #onMessage(raw: string): void {
    let msg: RelayToWorker;
    try {
      msg = JSON.parse(raw) as RelayToWorker;
    } catch {
      return;
    }
    switch (msg.type) {
      case "pairCode":
        this.#attempt = 0;
        this.#o.onPairCode(msg.code, msg.expiresAt, msg.botHandle);
        return;
      case "hello": {
        // A relay too old for this worker: stop rather than half-work against messages it doesn't know.
        const relaySpeaks = peerRevision(msg.protocol);
        if (relaySpeaks < PROTOCOL.accepts) {
          this.#refuse(
            `the relay speaks protocol ${relaySpeaks}, and this worker needs ${PROTOCOL.accepts} or newer; ask whoever runs the relay to update it`,
            false,
          );
          return;
        }
        if (!this.#ownerAllowed(msg.owner)) return;
        this.#ready = true;
        this.#attempt = 0;
        this.#send({ type: "publicKey", key: this.#keys.publicKey });
        const botId = typeof msg.botId === "string" && BOT_ID.test(msg.botId) ? msg.botId : undefined;
        this.#o.onHello({
          botUserId: msg.botUserId,
          botHandle: msg.botHandle,
          ...(botId ? { botId } : {}),
          owner: msg.owner,
          features: msg.features ?? {},
          protocol: relaySpeaks,
        });
        return;
      }
      case "secret":
        void this.#o
          .onSecret({ id: msg.id, requestId: msg.requestId, label: msg.label, sealed: msg.sealed }, this.#keys)
          .catch(() => false)
          .then((ok) => this.#send({ type: "secretAck", id: msg.id, ok }));
        return;
      case "request": {
        const id = msg.id;
        // Resent after a reconnect: still being picked up (acknowledged when that's done), or done.
        // A done one is acknowledged even while shutting down, or the next run would handle it again.
        if (this.#handling.has(id)) return;
        if (this.#seen.includes(id)) return void this.#send({ type: "ack", id });
        if (this.#draining) return;
        this.#seen.push(id);
        if (this.#seen.length > SEEN_IDS) this.#seen.shift();
        // Acknowledged once it's saved, not when it arrives: if this process dies while picking it
        // up, the relay still holds it and resends it to the next run. An ack sent while the
        // connection is down is lost; the relay then resends, and the `#seen` check acks it.
        this.#handling.add(id);
        let acked = false;
        // `runId`: the run it started or joined, for the relay's admin page (see the ack message).
        const ack = (runId?: string) => {
          if (acked) return;
          acked = true;
          this.#handling.delete(id);
          this.#send({ type: "ack", id, ...(typeof runId === "string" && runId ? { runId } : {}) });
        };
        let out: unknown;
        try {
          out = this.#o.onRequest({ id, trigger: msg.trigger, messages: msg.messages, ...(msg.solo ? { solo: true } : {}) }, ack);
        } finally {
          if (out instanceof Promise)
            out.then(
              () => ack(),
              () => ack(),
            );
          else ack();
        }
        return;
      }
      case "action":
        if (msg.event && typeof msg.event === "object") this.#o.onAction(msg.event);
        return;
      case "homeOpened":
        this.#o.onHomeOpened();
        return;
      case "result": {
        const p = this.#pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        this.#pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(Object.assign(new Error(msg.error), { data: { error: msg.error } }));
        return;
      }
    }
  }

  /**
   * Checks the owner a hello names against the one saved at pairing, and saves it when there's none
   * yet (the first hello after pairing, or an install from before the pin). A hello naming someone
   * else, or no valid Slack id, stops the worker: it would otherwise act for that person.
   */
  #ownerAllowed(owner: unknown): boolean {
    const id = owner && typeof owner === "object" ? (owner as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || !SLACK_USER_ID.test(id)) {
      return this.#refuse(`the relay's hello named no valid owner (${logSafe(id)}); ask whoever runs the relay to check it`, false);
    }
    const file = this.#o.ownerFile;
    if (!file) return true;
    const pinned = readOwnerPin(file);
    if (pinned === id) return true;
    if (pinned && !this.#o.repinOwner) {
      return this.#refuse(
        `the relay says this machine belongs to ${id}, but it was paired to ${pinned} (saved in ${file}); refusing to work for someone else`,
        true,
      );
    }
    try {
      writeOwnerPin(file, id);
      this.#o.log(pinned ? `paired to a new owner: ${id} (was ${pinned})` : `saved this machine's owner (${id}) in ${file}`);
    } catch (err) {
      // Not saved: this run still works, and the next hello tries again.
      this.#o.log(`couldn't save this machine's owner in ${file}: ${(err as Error).message}`);
    }
    return true;
  }

  /** Stops for good and tells the worker why. Returns false, for `return this.#refuse(…)`. */
  #refuse(why: string, pairAgain: boolean): false {
    this.#o.log(why);
    this.stop();
    this.#o.onFatal(why, pairAgain);
    return false;
  }

  #send(msg: unknown): boolean {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(JSON.stringify(msg));
    return true;
  }

  /** Sends the worker's run reports (protocol revision 4). False when not connected. */
  report(runs: RunReport[]): boolean {
    return this.#send({ type: "runs", runs });
  }

  /**
   * A Slack call made by the relay on the owner's behalf. Rejects like Slack's client does. No text
   * in it (a post's text and footer, a widget's labels, a private-value ask's label) ever carries
   * this machine's relay key: the relay can't know it, so it's masked here.
   */
  call(method: string, args: Record<string, unknown>): Promise<any> {
    args = this.#withoutKey(args) as Record<string, unknown>;
    return new Promise((resolve, reject) => {
      if (!this.#ready) return reject(Object.assign(new Error("relay_disconnected"), { data: { error: "relay_disconnected" } }));
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(Object.assign(new Error("relay_timeout"), { data: { error: "relay_timeout" } }));
      }, CALL_TIMEOUT_MS);
      this.#pending.set(id, { resolve, reject, timer });
      if (!this.#send({ type: "call", id, method, args })) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(Object.assign(new Error("relay_disconnected"), { data: { error: "relay_disconnected" } }));
      }
    });
  }

  /** `value` with this machine's relay key masked in every string, however deep. */
  #withoutKey(value: unknown): unknown {
    if (typeof value === "string") return maskSecrets(value, [this.#o.key]);
    if (Array.isArray(value)) return value.map((v) => this.#withoutKey(v));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.#withoutKey(v)]));
    return value;
  }

  /**
   * Streams the file to disk as it arrives (a video can be hundreds of MB), through a `.part` file
   * so a broken download never leaves a short file under the real name. "too_large": the relay
   * refused it (a text file over its cap). False: anything else that went wrong, including a
   * transfer with no new bytes for FILE_IDLE_MS (a stalled one isn't left to run the full 30 minutes).
   */
  async download(file: SlackFileRef, dest: string): Promise<boolean | "too_large"> {
    const part = `${dest}.part`;
    const idle = new AbortController();
    const idleMs = this.#o.fileIdleMs;
    let timer = setTimeout(() => idle.abort(new Error("stalled")), idleMs);
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new Error("stalled")), idleMs);
    };
    try {
      const res = await fetch(`${this.#addr.http}/files/${encodeURIComponent(file.id)}`, {
        headers: { Authorization: `Bearer ${this.#o.key}` },
        signal: AbortSignal.any([AbortSignal.timeout(FILE_TRANSFER_MS), idle.signal]),
      });
      if (res.status === 413) return "too_large";
      if (!res.ok || !res.body) return false;
      // Each chunk that arrives restarts the idle clock.
      const tick = new Transform({
        transform(chunk, _enc, done) {
          alive();
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as ReadableStream), tick, createWriteStream(part), { signal: idle.signal });
      // A body cut short (the relay or Slack dropped partway) isn't the file.
      const length = Number(res.headers.get("content-length") ?? NaN);
      if (Number.isFinite(length) && statSync(part).size !== length) throw new Error("short download");
      renameSync(part, dest);
      return true;
    } catch (err) {
      console.warn(`${brand.tag} downloading ${logSafe(file.id)} failed`, err instanceof Error ? err.message : err);
      rmSync(part, { force: true });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Uploads files one by one. One the relay refuses for this owner's call budget (429) is tried
   * again after the wait it asks for, a few times; then it fails as Slack's rate limit does.
   */
  async upload(channel: string, threadTs: string, files: Array<{ path: string; title: string }>): Promise<void> {
    for (const f of files) {
      // The file's name and title are shown in Slack: never this machine's relay key either.
      const mask = (t: string) => maskSecrets(t, [this.#o.key]);
      const q = new URLSearchParams({ channel, thread_ts: threadTs, filename: mask(path.basename(f.path)), title: mask(f.title) });
      const body = await readFile(f.path);
      // Never this machine's relay key: whoever has it can connect as the owner.
      if (holdsOwnSecret(body, [this.#o.key])) throw new Error(`upload refused: ${path.basename(f.path)} holds this machine's relay key`);
      for (let attempt = 1; ; attempt++) {
        const res = await fetch(`${this.#addr.http}/upload?${q}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.#o.key}`, "Content-Type": "application/octet-stream" },
          body,
          signal: AbortSignal.timeout(120_000),
        });
        if (res.ok) break;
        const text = await res.text().catch(() => "");
        if (res.status !== 429) throw new Error(`upload refused: ${res.status} ${text}`.trim());
        if (attempt >= UPLOAD_TRIES) throw Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } });
        await new Promise((r) => setTimeout(r, uploadWaitMs(res.headers.get("retry-after"))));
      }
    }
  }
}
