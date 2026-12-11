// The relay end to end over a real localhost WebSocket: pairing, routing, the allow-list's
// refusals, the reconnect queue and notices, the file proxy, and one full request through a real
// worker (RelayClient + Worker + Supervisor) with a stubbed T3. Slack itself is a fake.
import { createServer, type Server } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request as httpRequest } from "node:http";
import { adminServer, ADMIN_HEADER, GLOBAL_MAX_TRIES, LOCK_MS, LOCKS_FORGET_MS, MAX_LOCK_MS, MAX_TRIES, TRIES_FORGET_MS } from "../src/relay/admin.ts";
import { relayLines } from "../src/copy/lines.ts";
import {
  Relay,
  OFFLINE_HOLD_MS,
  STOPPED_ALERT_MS,
  WORKER_STOPPED,
  QUEUE_TTL_MS,
  SECRET_ACK_MS,
  SECRET_ACTION,
  SECRET_TTL_MS,
  FOLLOW_UP_ACTIONS,
  FOLLOW_UP_TTL_MS,
  FOLLOW_UP_WINDOW_MS,
  READ_GRANT_MAX_MS,
  READ_GRANT_MS,
  MAX_SENDS,
  PING_MS,
  STALE_RUN_MS,
  type RelaySlack,
} from "../src/relay/relay.ts";
import { sharedOutside } from "../src/relay/policy.ts";
import { DEFAULT_BUDGETS } from "../src/relay/budget.ts";
import { STATUS_EDIT_GAP_MS, UPDATE_BUDGET_PER_MINUTE } from "../src/relay/quota.ts";
import { DatabaseSync } from "node:sqlite";
import { RelayDb, CODE_TTL_MS, EVENTS_KEPT, INVITE_TTL_MS, RUNS_PER_OWNER, hashKey as hashKeyOf, rosterLine } from "../src/relay/db.ts";
import { RelayClient } from "../src/worker/relay-client.ts";
import { Worker } from "../src/worker/worker.ts";
import { Supervisor } from "../src/runs/supervisor.ts";
import { SlackAdapter } from "../src/slack/adapter.ts";
import { Store } from "../src/store/db.ts";
import type { T3Port, ThreadView } from "../src/agent/t3.ts";
import { CLOSE, INVITE_HEADER, PROTOCOL, PROTOCOL_HEADER, VERSION_HEADER, type WorkerRequest } from "../src/shared/protocol.ts";
import { VERSION } from "../src/version.ts";
import { WebSocket } from "ws";
import { retryable, slackErrorCode } from "../src/slack/transport.ts";
import { blockProblems, WIDGET_EXPIRED, WIDGET_NOT_YOURS, WIDGET_OFFLINE, type WidgetEvent } from "../src/slack/widgets.ts";

const BOT = "U0BOT001";
const ADMIN = "U0ADMIN1";
const PRIYA = "U0000001";
const BHANU = "U0000002";
const DM_PRIYA = "D0000001";
const DM_BHANU = "D0000002";
const CHAN = "C0000001"; // Priya and Bhanu
const SOLO = "C0SOLO01"; // Priya only (and the bot)
const SECRET = "C0SECRET"; // Bhanu only
const KEY_A = "a".repeat(43);
const KEY_B = "b".repeat(43);

let tsN = 0;
const ts = () => `${1700000000 + ++tsN}.000100`;

class FakeSlack implements RelaySlack {
  calls: Array<{ method: string; args: Record<string, any> }> = [];
  uploads: Array<Record<string, any>> = [];
  members: Record<string, string[]> = { [CHAN]: [PRIYA, BHANU, BOT], [SOLO]: [PRIYA, BOT], [SECRET]: [BHANU, BOT] };
  files: Record<string, Record<string, any>> = {};
  /** Messages conversations.history and conversations.replies return. */
  history: Array<Record<string, any>> = [];
  /** conversations.info flags per channel, e.g. { is_ext_shared: true } for a Slack Connect channel. */
  shared: Record<string, Record<string, boolean>> = {};
  /** Real names (full names) by member ID. */
  realNames: Record<string, string> = { [PRIYA]: "Priya", [BHANU]: "Bhanu", [ADMIN]: "Asha" };
  /** Display names, which people set themselves; the same as the real name unless a test changes one. */
  displayNames: Record<string, string> = {};
  #n = 0;
  async call(method: string, args: Record<string, any>): Promise<any> {
    this.calls.push({ method, args });
    switch (method) {
      case "users.info": {
        const real = this.realNames[args.user] ?? "";
        const profile = { display_name: this.displayNames[args.user] ?? real, real_name: real };
        return { ok: true, user: { id: args.user, is_bot: args.user === BOT, profile } };
      }
      case "conversations.members":
        if (!this.members[args.channel]) throw Object.assign(new Error("channel_not_found"), { data: { error: "channel_not_found" } });
        return { ok: true, members: this.members[args.channel] };
      case "conversations.info":
        return {
          ok: true,
          channel: {
            id: args.channel,
            name: "general",
            ...(args.channel.startsWith("D") ? { user: args.channel === DM_PRIYA ? PRIYA : BHANU } : {}),
            ...this.shared[args.channel],
          },
        };
      case "conversations.open":
        return { ok: true, channel: { id: args.users === PRIYA ? DM_PRIYA : DM_BHANU } };
      case "chat.postMessage":
        return { ok: true, ts: `${1800000000 + ++this.#n}.000100`, channel: args.channel };
      case "conversations.history":
      case "conversations.replies":
        return { ok: true, messages: this.history };
      case "chat.getPermalink":
        return { ok: true, permalink: `https://x.slack.com/archives/${args.channel}/p1` };
      case "reactions.add":
        if (args.name === "cookie") throw Object.assign(new Error("invalid_name"), { data: { error: "invalid_name" } });
        return { ok: true };
      case "files.info":
        return this.files[args.file]
          ? { ok: true, file: this.files[args.file] }
          : Promise.reject(Object.assign(new Error("file_not_found"), { data: { error: "file_not_found" } }));
      default:
        return { ok: true };
    }
  }
  async upload(args: Record<string, any>) {
    this.uploads.push(args);
  }
  /** What Slack's file host returns for a URL; anything not listed is a small PNG. */
  fileBodies: Record<string, { body: Buffer<ArrayBuffer>; type: string }> = {};
  async fetchFile(url: string) {
    const set = this.fileBodies[url];
    if (set) return new Response(set.body, { headers: { "content-type": set.type } });
    return new Response(Buffer.from(`bytes of ${url}`), { headers: { "content-type": "image/png" } });
  }
  of(method: string) {
    return this.calls.filter((c) => c.method === method);
  }
  texts(method = "chat.postMessage") {
    return this.of(method).map((c) => String(c.args.text));
  }
}

/** Polls until `check` passes (real timers drive batching and sockets). */
async function waitFor(check: () => unknown, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      if (check()) return;
    } catch {
      // keep waiting
    }
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("relay", () => {
  let now: number;
  let slack: FakeSlack;
  let db: RelayDb;
  let relay: Relay;
  let server: Server;
  let url: string;
  const clients: RelayClient[] = [];
  /** The relay's `security …` log lines in this test. */
  let securityLog: string[] = [];
  /** Every relay log line in this test. */
  let relayLog: string[] = [];

  beforeEach(async () => {
    now = 1_000_000_000_000;
    securityLog = [];
    relayLog = [];
    slack = new FakeSlack();
    db = new RelayDb(":memory:", () => now);
    relay = new Relay({
      db,
      slack,
      botUserId: BOT,
      botId: "B0BOT01",
      adminId: ADMIN,
      quietMs: 20,
      guideUrl: "https://guide",
      now: () => now,
      log: (m) => {
        relayLog.push(m);
        if (m.startsWith("security")) securityLog.push(m);
      },
      reactionDelayMs: () => 0,
    });
    server = createServer();
    relay.attach(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.stop();
    await relay.stop();
    await new Promise((r) => server.close(r));
  });

  /** A worker connection, recording what it receives. */
  function connect(key: string, onSecret?: ConstructorParameters<typeof RelayClient>[0]["onSecret"], invite?: string) {
    const got = {
      codes: [] as string[],
      pairHandles: [] as Array<string | undefined>,
      hello: null as null | { owner: { id: string; name: string }; features?: { secretForm?: boolean; widgets?: boolean } },
      requests: [] as WorkerRequest[],
      fatal: null as string | null,
      actions: [] as WidgetEvent[],
      homeOpened: 0,
    };
    const client = new RelayClient({
      url,
      key,
      onPairCode: (code, _expires, handle) => (got.codes.push(code), got.pairHandles.push(handle)),
      onHello: (h) => (got.hello = h),
      onRequest: (r) => got.requests.push(r),
      onFatal: (why) => (got.fatal = why),
      onAction: (e) => got.actions.push(e),
      onHomeOpened: () => got.homeOpened++,
      ...(onSecret ? { onSecret } : {}),
      ...(invite ? { invite } : {}),
      log: () => {},
    });
    clients.push(client);
    client.start();
    return { client, got };
  }

  /** A raw worker socket, so the address and version headers can be anything. */
  function rawWorker(key: string, headers: Record<string, string> = {}) {
    const got = { messages: [] as Array<{ type: string; code?: string }>, closed: null as null | { code: number; reason: string } };
    const ws = new WebSocket(`${url.replace("http", "ws")}/worker`, {
      headers: { Authorization: `Bearer ${key}`, [PROTOCOL_HEADER]: String(PROTOCOL.speaks), ...headers },
    });
    ws.on("message", (d) => got.messages.push(JSON.parse(String(d))));
    ws.on("close", (code, reason) => (got.closed = { code, reason: String(reason) }));
    ws.on("error", () => {});
    return { ws, got };
  }

  const dm = (user: string, channel: string, text: string) => relay.onSlackMessage({ channel, channel_type: "im", user, text, ts: ts() });

  /** The latest pairing confirmation posted in a DM: the post, and its Confirm and Cancel buttons. */
  const pairAsk = (channel: string) => {
    const post = slack
      .of("chat.postMessage")
      .filter((c) => c.args.channel === channel && String(c.args.text).startsWith("A machine asked to pair"))
      .at(-1)!;
    const [confirm, cancel] = post.args.blocks[1].elements as Array<{ action_id: string; value: string }>;
    return { post, confirm: confirm!, cancel: cancel! };
  };

  /** Presses a button on the latest pairing confirmation in `channel`, as `clicker`. */
  const answerPair = (channel: string, clicker: string, which: "confirm" | "cancel" = "confirm") => {
    const button = pairAsk(channel)[which];
    return relay.onWidgetClick({ actionId: button.action_id, value: button.value, userId: clicker, channel });
  };

  /** How a person pairs by code: DM `pair <code>`, then press Confirm. */
  async function pairWith(user: string, channel: string, code: string) {
    await dm(user, channel, `pair ${code}`);
    await answerPair(channel, user);
  }

  async function pairPriya(key = KEY_A) {
    db.allow(PRIYA);
    const w = connect(key);
    await waitFor(() => w.got.codes.length);
    await pairWith(PRIYA, DM_PRIYA, w.got.codes[0]!);
    await waitFor(() => w.got.hello);
    return w;
  }

  it("the pairing code names the bot by the app's handle, so the worker's line says who to DM", async () => {
    const saved = process.env.BOT_HANDLE;
    process.env.BOT_HANDLE = "cook";
    try {
      db.allow(PRIYA);
      const w = connect(KEY_A);
      await waitFor(() => w.got.codes.length);
      expect(w.got.pairHandles[0]).toBe("cook");
    } finally {
      saved === undefined ? delete process.env.BOT_HANDLE : (process.env.BOT_HANDLE = saved);
    }
  });

  describe("one bad socket can't stop the relay for everyone", () => {
    /** A raw TCP upgrade to /worker, then one WebSocket frame written as-is (not masked). */
    async function unmaskedFrame(key: string) {
      const { port } = new URL(url);
      const sock = netConnect(Number(port), "127.0.0.1");
      const upgraded = new Promise<void>((resolve) => sock.once("data", () => resolve()));
      sock.write(
        `GET /worker HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n` +
          `Authorization: Bearer ${key}\r\n${PROTOCOL_HEADER}: ${PROTOCOL.speaks}\r\n\r\n`,
      );
      await upgraded;
      sock.write(Buffer.from([0x81, 0x01, 0x41])); // a one-byte text frame without a mask
      await new Promise((r) => sock.once("close", r));
    }

    it("survives frames that are unmasked, too big or not UTF-8, from unpaired and paired keys", async () => {
      // Unpaired key: the pairing socket gets the bad frames.
      await unmaskedFrame(KEY_B);
      const big = rawWorker(KEY_B);
      await waitFor(() => big.got.messages.length);
      big.ws.send("x".repeat(1024 * 1024 + 10));
      await waitFor(() => big.got.closed);
      expect(big.got.closed?.code).toBe(1009);
      // Paired key: the live connection gets them too.
      const w = await pairPriya();
      w.client.stop();
      const bad = rawWorker(KEY_A);
      await waitFor(() => bad.got.messages.some((m) => m.type === "hello"));
      bad.ws.send(Buffer.from([0xff, 0xfe, 0xfd]), { binary: false });
      await waitFor(() => bad.got.closed);
      expect(bad.got.closed?.code).toBe(1007);
      expect(relayLog.some((l) => l.startsWith("worker socket error"))).toBe(true);
      // Still serving: health answers and the same person connects again.
      expect(await (await fetch(`${url}/health`)).text()).toBe("ok");
      const again = rawWorker(KEY_A);
      await waitFor(() => again.got.messages.some((m) => m.type === "hello"));
      again.ws.close();
    });

    it("a worker on an older protocol is told to update once per protocol revision, across restarts", async () => {
      const w = await pairPriya();
      w.client.stop();
      const told = () => slack.of("chat.postMessage").filter((c) => c.args.channel === PRIYA && String(c.args.text).includes("older than its relay"));
      expect(told()).toHaveLength(0);
      for (let i = 0; i < 2; i++) {
        const old = rawWorker(KEY_A, { [PROTOCOL_HEADER]: String(PROTOCOL.speaks - 1) });
        await waitFor(() => old.got.messages.some((m) => m.type === "hello"));
        old.ws.close();
        await waitFor(() => old.got.closed);
      }
      expect(told()).toHaveLength(1);
      expect(told()[0]!.args.text).toContain("https://guide");
      // A DM that didn't go is tried again on the next connect.
      db.forgetUpdateNudge(PRIYA);
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method === "chat.postMessage" && String(args.text).includes("older than its relay"))
          throw Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } });
        return realCall(method, args);
      };
      const throttled = rawWorker(KEY_A, { [PROTOCOL_HEADER]: String(PROTOCOL.speaks - 1) });
      await waitFor(() => throttled.got.messages.some((m) => m.type === "hello"));
      await waitFor(() => relayLog.some((l) => l.startsWith("DM failed")));
      throttled.ws.close();
      await waitFor(() => throttled.got.closed);
      slack.call = realCall;
      const retry = rawWorker(KEY_A, { [PROTOCOL_HEADER]: String(PROTOCOL.speaks - 1) });
      await waitFor(() => told().length === 2);
      retry.ws.close();
      // Recorded in relay.db, so a restarted relay doesn't tell them again.
      expect(db.firstUpdateNudge(PRIYA, PROTOCOL.speaks)).toBe(false);
      expect(db.firstUpdateNudge(PRIYA, PROTOCOL.speaks + 1)).toBe(true);
    });

    describe("a worker on an older release", () => {
      const nudges = () => slack.of("chat.postMessage").filter((c) => c.args.channel === PRIYA && String(c.args.text).includes("A newer"));
      const connectAs = async (headers: Record<string, string>) => {
        const w = rawWorker(KEY_A, headers);
        await waitFor(() => w.got.messages.some((m) => m.type === "hello"));
        w.ws.close();
        await waitFor(() => w.got.closed);
        // The DM goes after the hello; give it a moment.
        await new Promise((r) => setTimeout(r, 20));
      };
      const pair = async () => {
        const w = await pairPriya();
        w.client.stop();
      };

      it("is told what's newer and how to update, at most once a week, across restarts", async () => {
        await pair();
        await connectAs({ [VERSION_HEADER]: "0.1.0" });
        expect(nudges()).toHaveLength(1);
        const text = String(nudges()[0]!.args.text);
        expect(text).toContain("you're on v0.1.0");
        expect(text).toContain(`v${VERSION} is available`);
        expect(text).toContain("install.sh | sh -s -- --yes");
        expect(text).toContain(`$env:INSTALL_ARGS="--yes"`);
        expect(text).toContain("https://guide");
        // Reconnects within the week: nothing more.
        now += 6 * 24 * 60 * 60 * 1000;
        await connectAs({ [VERSION_HEADER]: "0.1.0" });
        expect(nudges()).toHaveLength(1);
        // A week after the last DM: told again.
        now += 24 * 60 * 60 * 1000;
        await connectAs({ [VERSION_HEADER]: "0.1.0" });
        expect(nudges()).toHaveLength(2);
        // Recorded in relay.db, so a restarted relay doesn't tell them sooner.
        expect(db.claimVersionNudge(PRIYA, 7 * 24 * 60 * 60 * 1000)).toEqual({ claimed: false });
      });

      it("isn't told when on the relay's release or newer, or when the version is missing or unreadable", async () => {
        await pair();
        await connectAs({ [VERSION_HEADER]: VERSION });
        await connectAs({ [VERSION_HEADER]: "999.0.0" });
        await connectAs({});
        await connectAs({ [VERSION_HEADER]: "dev-build" });
        await connectAs({ [VERSION_HEADER]: "0.1.0garbage" });
        expect(nudges()).toHaveLength(0);
      });

      it("keeps when it last told someone in relay.db, so reopening it doesn't tell them sooner", () => {
        const file = path.join(mkdtempSync(path.join(os.tmpdir(), "relay-db-")), "relay.db");
        let t = 1_000_000;
        const first = new RelayDb(file, () => t);
        first.workerConnected(PRIYA, { version: "0.1.0" });
        expect(first.claimVersionNudge(PRIYA, 1000)).toEqual({ claimed: true, before: null });
        first.close();
        const reopened = new RelayDb(file, () => t);
        t += 999;
        expect(reopened.claimVersionNudge(PRIYA, 1000)).toEqual({ claimed: false });
        t += 1;
        expect(reopened.claimVersionNudge(PRIYA, 1000)).toEqual({ claimed: true, before: 1_000_000 });
        reopened.close();
      });

      it("gets only the protocol DM when its protocol is old too", async () => {
        await pair();
        await connectAs({ [VERSION_HEADER]: "0.1.0", [PROTOCOL_HEADER]: String(PROTOCOL.speaks - 1) });
        expect(slack.of("chat.postMessage").filter((c) => String(c.args.text).includes("older than its relay"))).toHaveLength(1);
        expect(nudges()).toHaveLength(0);
      });

      it("is told on the next connect when the DM didn't go", async () => {
        await pair();
        const realCall = slack.call.bind(slack);
        slack.call = async (method, args) => {
          if (method === "chat.postMessage" && String(args.text).includes("A newer"))
            throw Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } });
          return realCall(method, args);
        };
        await connectAs({ [VERSION_HEADER]: "0.1.0" });
        await waitFor(() => relayLog.some((l) => l.startsWith("DM failed")));
        slack.call = realCall;
        await connectAs({ [VERSION_HEADER]: "0.1.0" });
        await waitFor(() => nudges().length === 1);
      });
    });

    it("ignores valid JSON that isn't a message, and keeps that worker connected", async () => {
      const w = await pairPriya();
      w.client.stop();
      const raw = rawWorker(KEY_A);
      await waitFor(() => raw.got.messages.some((m) => m.type === "hello"));
      for (const junk of ["null", "[]", '"x"', "42", '{"type":"runs","runs":null}']) raw.ws.send(junk);
      // A real call after the junk still gets its answer.
      raw.ws.send(JSON.stringify({ type: "call", id: "c1", method: "auth.test", args: {} }));
      await waitFor(() => raw.got.messages.some((m) => m.type === "result"));
      expect(raw.got.closed).toBeNull();
      raw.ws.close();
    });
  });

  describe("health and readiness", () => {
    it("is live and ready with no workers connected; a sleeping laptop doesn't make it unready", async () => {
      expect(await (await fetch(`${url}/health`)).text()).toBe("ok");
      const res = await fetch(`${url}/ready`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ready: true, checks: { slack: true, db: true }, workersConnected: 0, version: VERSION });
      await pairPriya();
      expect(((await (await fetch(`${url}/ready`)).json()) as { workersConnected: number }).workersConnected).toBe(1);
    });

    it("/me tells a worker about its own key only: paired, and connected now", async () => {
      expect((await fetch(`${url}/me`)).status).toBe(401);
      const me = async (key: string) => (await fetch(`${url}/me`, { headers: { Authorization: `Bearer ${key}` } })).json();
      expect(await me(KEY_A)).toEqual({ paired: false, online: false });
      const w = await pairPriya();
      expect(await me(KEY_A)).toEqual({ paired: true, online: true, owner: PRIYA });
      w.client.stop();
      for (let i = 0; i < 100 && ((await me(KEY_A)) as { online: boolean }).online; i++) await new Promise((r) => setTimeout(r, 10));
      expect(await me(KEY_A)).toEqual({ paired: true, online: false, owner: PRIYA });
      expect(await me(KEY_B)).toEqual({ paired: false, online: false });
    });

    it("isn't ready while Slack is disconnected or the database is gone, and names no one", async () => {
      let up = false;
      const r2 = new Relay({ db, slack, botUserId: BOT, adminId: ADMIN, quietMs: 20, guideUrl: "https://guide", log: () => {}, slackConnected: () => up });
      expect(r2.readiness()).toEqual({ ready: false, checks: { slack: false, db: true }, workersConnected: 0, version: VERSION });
      up = true;
      expect(r2.readiness().ready).toBe(true);
      const gone = new RelayDb(":memory:");
      const r3 = new Relay({ db: gone, slack, botUserId: BOT, adminId: ADMIN, quietMs: 20, guideUrl: "https://guide", log: () => {} });
      gone.close();
      expect(r3.readiness()).toMatchObject({ ready: false, checks: { db: false } });
      await r2.stop();
      await r3.stop();
    });

    it("says which version and commit are live, and warns (still ready) about a second relay on the app", async () => {
      let status: { count?: number; warning?: string } = { count: 1 };
      const r2 = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "https://guide",
        log: () => {},
        build: { version: "9.9.9", commit: "0123456789ab" },
        slackConnections: () => status,
      });
      expect(r2.readiness()).toEqual({
        ready: true,
        checks: { slack: true, db: true },
        workersConnected: 0,
        version: "9.9.9",
        commit: "0123456789ab",
        slackConnections: 1,
      });
      expect(r2.adminView().slackConnections).toBe("ok");
      status = { count: 2, warning: relayLines.extraConnections(2) };
      expect(r2.readiness()).toMatchObject({ ready: true, slackConnections: 2, warning: expect.stringContaining("another relay") });
      expect(r2.adminView().slackConnections).toBe("extra");
      // Slack's hello gave no count: not "one", but unknown.
      status = {};
      expect(r2.adminView().slackConnections).toBe("unknown");
      await r2.stop();
    });
  });

  /** One run report as a worker sends it. */
  const run = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    status: "running",
    source: "slack",
    channel: CHAN,
    updatedAt: now,
    turns: 0,
    ...extra,
  });

  describe("broadcast mentions", () => {
    it("a worker's post, buttons or private-value ask can't ping a whole channel or group", async () => {
      await pairPriya();
      await relay.callFor(PRIYA, "chat.postMessage", {
        channel: CHAN,
        text: "From the thread: <!channel> freeze, then @here and <!subteam^S0123|@devs>. Mail me@here.com",
        widget: { buttons: [], links: [{ label: "@everyone docs", url: "https://x.dev" }] },
      });
      const post = slack.of("chat.postMessage").at(-1)!.args;
      const shown = JSON.stringify(post.blocks);
      expect(post.text).toBe("From the thread: @\u2060channel freeze, then @\u2060here and @\u2060devs. Mail [email]");
      expect(shown).not.toMatch(/<!|"@here|@everyone/);
      await relay.callFor(PRIYA, "relay.askSecret", { channel: CHAN, requestId: "r1", label: "the key @channel uses" });
      expect(slack.of("chat.postMessage").at(-1)!.args.text).toContain("*the key @\u2060channel uses*");
    });
  });

  describe("security log lines", () => {
    it("writes each admin change and each refused pairing as one line", async () => {
      const lines: string[] = [];
      const logged = new RelayDb(
        ":memory:",
        () => now,
        (l) => lines.push(l),
      );
      const r2 = new Relay({ db: logged, slack, botUserId: BOT, adminId: ADMIN, quietMs: 20, guideUrl: "https://guide", log: (m) => lines.push(m) });
      await r2.onSlackMessage({ channel: DM_BHANU, channel_type: "im", user: BHANU, text: "pair 1234-5678", ts: ts() });
      logged.allow(BHANU, "admin");
      await r2.onSlackMessage({ channel: DM_BHANU, channel_type: "im", user: BHANU, text: "pair 1234-5678", ts: ts() });
      logged.pause(CHAN, "release freeze", "admin");
      expect(lines.filter((l) => l.startsWith("security"))).toEqual([
        `security pair_refused user=${BHANU} reason="not allowed"`,
        `security allow target=${BHANU} actor=admin`,
        `security pair_refused user=${BHANU} reason="unknown code"`,
        `security pause target=${CHAN} actor=admin detail="release freeze"`,
      ]);
      await r2.stop();
    });
  });

  describe("run reports (protocol 4)", () => {
    it("keeps a worker's reports, checked, and drops them when its owner unpairs", async () => {
      const w = await pairPriya();
      w.client.report([
        run("r1", { startedAt: now - 60_000, link: "https://x.slack.com/archives/C0000001/p1", statusTs: "1700000000.000100" }),
        run("r2", { link: "javascript:alert(1)", statusTs: "<img>" }),
        run("bad id with spaces"),
        run("r3", { status: "hacked" }),
        run("r4", { channel: "#general" }),
      ] as never);
      await waitFor(() => db.runs().length === 2);
      const [a, b] = db.runs().sort((x, y) => x.id.localeCompare(y.id));
      expect(a).toMatchObject({
        owner: PRIYA,
        id: "r1",
        status: "running",
        link: "https://x.slack.com/archives/C0000001/p1",
        statusTs: "1700000000.000100",
        heldAt: null,
      });
      expect(b).toEqual({ owner: PRIYA, id: "r2", status: "running", source: "slack", channel: CHAN, updatedAt: now, turns: 0, reportedAt: now, heldAt: null });
      // A later report replaces the earlier one whole.
      w.client.report([run("r1", { status: "done" })] as never);
      await waitFor(() => db.runs().length === 1 && db.runs()[0]!.status === "done");
      await dm(PRIYA, DM_PRIYA, "unpair");
      await waitFor(() => db.runs().length === 0);
    });

    it("puts a run's status line on hold once its worker has been offline a while, and only a line that worker posted", async () => {
      const w = await pairPriya();
      const line = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "⏳ running the tests", thread_ts: "1700000000.000001" })) as {
        ts: string;
      };
      w.client.report([
        run("mine", { statusTs: line.ts }),
        run("notmine", { statusTs: "1700000000.000999" }),
        run("waiting", { status: "needs_input", statusTs: line.ts }),
      ] as never);
      await waitFor(() => db.runs().length === 3);
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      const edits = () => slack.of("chat.update").filter((c) => c.args.text === relayLines.onHold);
      now += OFFLINE_HOLD_MS - 1000;
      await relay.sweep();
      expect(edits()).toEqual([]);
      now += 2000;
      await relay.sweep();
      expect(edits().map((c) => c.args.ts)).toEqual([line.ts]);
      expect(JSON.stringify(edits()[0]!.args.blocks)).toContain("for Priya");
      // Marked, so it isn't edited again (nor is the line another worker posted ever tried).
      await relay.sweep();
      expect(edits()).toHaveLength(1);
      expect(
        db
          .runs()
          .filter((r) => r.heldAt)
          .map((r) => r.id)
          .sort(),
      ).toEqual(["mine", "notmine"]);
      // Back online: its next report clears the mark.
      const again = connect(KEY_A);
      await waitFor(() => again.got.hello);
      again.client.report([run("mine", { statusTs: line.ts })] as never);
      await waitFor(() => db.runs().length === 1 && db.runs()[0]!.heldAt === null);
    });
  });

  describe("stopped worker alert (#110)", () => {
    const stoppedDms = () => slack.of("chat.postMessage").filter((c) => c.args.channel === PRIYA && String(c.args.text).includes("hasn't come back"));
    const backDms = () => slack.of("chat.postMessage").filter((c) => c.args.channel === PRIYA && String(c.args.text).includes("worker is back"));

    it("DMs the owner once when their worker stopped and hasn't come back, and again when it's back", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      now += STOPPED_ALERT_MS - 1000;
      await relay.sweep();
      expect(stoppedDms()).toEqual([]);
      now += 2000;
      await relay.sweep();
      expect(stoppedDms()).toHaveLength(1);
      expect(stoppedDms()[0]!.args.text).toContain("--doctor");
      // Once per stop, across sweeps and a relay restart.
      await relay.sweep();
      const again = new Relay({ db, slack, botUserId: BOT, adminId: ADMIN, quietMs: 20, guideUrl: "https://guide", now: () => now, log: () => {} });
      await again.sweep();
      await again.stop();
      expect(stoppedDms()).toHaveLength(1);
      const back = connect(KEY_A);
      await waitFor(() => back.got.hello);
      await waitFor(() => backDms().length === 1);
      // A second stop is a new one: told again.
      back.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      now += STOPPED_ALERT_MS + 1000;
      await relay.sweep();
      expect(stoppedDms()).toHaveLength(2);
    });

    it("says nothing when the worker comes back in time, or when the connection just dropped (sleep)", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      now += 60_000;
      const back = connect(KEY_A);
      await waitFor(() => back.got.hello);
      now += STOPPED_ALERT_MS * 2;
      await relay.sweep();
      back.client.stop();
      const raw = rawWorker(KEY_A);
      await waitFor(() => raw.got.messages.some((m) => m.type === "hello"));
      raw.ws.terminate();
      await waitFor(
        () =>
          db
            .roster()
            .find((r) => r.user === PRIYA)
            ?.closeReason?.includes("dropped") ?? false,
      );
      now += STOPPED_ALERT_MS * 2;
      await relay.sweep();
      expect(stoppedDms()).toEqual([]);
      expect(backDms()).toEqual([]);
    });

    it("doesn't take the relay's own stop for the worker's, however long the relay is down", async () => {
      await pairPriya();
      await relay.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      expect(db.roster().find((r) => r.user === PRIYA)!.closeReason).toBe("the relay stopped");
      now += STOPPED_ALERT_MS * 6;
      const again = new Relay({ db, slack, botUserId: BOT, adminId: ADMIN, quietMs: 20, guideUrl: "https://guide", now: () => now, log: () => {} });
      await again.sweep();
      await again.stop();
      expect(stoppedDms()).toEqual([]);
    });

    it("doesn't tell someone who was unpaired, and tries again when the DM didn't go", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      now += STOPPED_ALERT_MS + 1000;
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method === "chat.postMessage" && String(args.text).includes("hasn't come back"))
          throw Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } });
        return realCall(method, args);
      };
      await relay.sweep();
      slack.call = realCall;
      expect(stoppedDms()).toEqual([]);
      await relay.sweep();
      expect(stoppedDms()).toHaveLength(1);
      db.unpair(PRIYA);
      db.forgetStoppedTold(PRIYA);
      await relay.sweep();
      expect(stoppedDms()).toHaveLength(1);
    });

    it("a stop is claimed once, so overlapping sweeps can't both DM it, and never for someone unpaired meanwhile", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      now += STOPPED_ALERT_MS + 1000;
      // Both sweeps saw the stop before either claimed it.
      const [seen] = db.stoppedUntold(WORKER_STOPPED, now);
      expect(db.markStoppedTold(PRIYA, seen!.since)).toBe(true);
      expect(db.markStoppedTold(PRIYA, seen!.since)).toBe(false);
      // Unpaired after a sweep listed them: the claim fails.
      db.forgetStoppedTold(PRIYA);
      db.unpair(PRIYA);
      expect(db.markStoppedTold(PRIYA, seen!.since)).toBe(false);
    });

    it("tells them it's back on a later connect when the first \"back\" DM didn't go", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      now += STOPPED_ALERT_MS + 1000;
      await relay.sweep();
      expect(stoppedDms()).toHaveLength(1);
      const realCall = slack.call.bind(slack);
      let failed = 0;
      slack.call = async (method, args) => {
        if (method === "chat.postMessage" && String(args.text).includes("worker is back")) {
          failed++;
          throw Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } });
        }
        return realCall(method, args);
      };
      const back = connect(KEY_A);
      await waitFor(() => back.got.hello);
      await waitFor(() => failed === 1);
      slack.call = realCall;
      back.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      const again = connect(KEY_A);
      await waitFor(() => again.got.hello);
      await waitFor(() => backDms().length === 1);
      // Told once: the next connect has nothing to say.
      again.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      const third = connect(KEY_A);
      await waitFor(() => third.got.hello);
      await new Promise((r) => setTimeout(r, 50));
      expect(backDms()).toHaveLength(1);
    });
  });

  describe("admin page", () => {
    let admin: Server;
    let base: string;
    let port: number;
    let cookie = "";
    const PASSWORD = "correct horse battery";
    const logLines = ["2026-11-30 10:00:00  worker connected for U0000001"];
    const security: string[] = [];

    const signIn = (password: string) =>
      fetch(`${base}/login`, { method: "POST", headers: { "Content-Type": "application/json", [ADMIN_HEADER]: "1" }, body: JSON.stringify({ password }) });

    beforeEach(async () => {
      security.length = 0;
      admin = adminServer({
        relay,
        db,
        password: PASSWORD,
        hosts: ["machine.tailnet1234.ts.net:8446"],
        log: (l) => security.push(l),
        startedAt: now - 60_000,
        recentLog: () => logLines,
        settings: [{ key: "SLACK_BOT_TOKEN", value: "set" }],
        now: () => now,
      });
      await new Promise<void>((r) => admin.listen(0, "127.0.0.1", r));
      port = (admin.address() as AddressInfo).port;
      base = `http://127.0.0.1:${port}`;
      cookie = ((await signIn(PASSWORD)).headers.get("set-cookie") ?? "").split(";")[0]!;
    });
    afterEach(async () => {
      await new Promise((r) => admin.close(r));
    });

    const change = (action: string, body: unknown, headers: Record<string, string> = { [ADMIN_HEADER]: "1" }) =>
      fetch(`${base}/api/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie, ...headers },
        body: JSON.stringify(body),
      });
    const get = (p: string, c = cookie) => fetch(`${base}${p}`, { headers: c ? { Cookie: c } : {} });

    /** A GET with a chosen Host header (fetch always sends the real one). */
    const withHost = (host: string) =>
      new Promise<number>((resolve, reject) => {
        // Through a listed proxy host the session cookie has the __Host- prefix (see cookieName).
        const local = /^(127\.0\.0\.1|localhost):/.test(host);
        const req = httpRequest({ host: "127.0.0.1", port, path: "/api/state", headers: { host, cookie: local ? cookie : `__Host-${cookie}` } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        req.on("error", reject);
        req.end();
      });

    it("shows people, runs, settings and the log, with no keys in it", async () => {
      const w = await pairPriya();
      w.client.report([run("r1", { startedAt: now })] as never);
      await waitFor(() => db.runs().length === 1);
      const page = await get("/");
      expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(await page.text()).toContain('<script src="/admin.js"');
      expect((await get("/admin.js")).headers.get("content-type")).toContain("javascript");
      const s = (await (await get("/api/state")).json()) as Record<string, any>;
      expect(s.people.find((p: any) => p.user === PRIYA)).toMatchObject({ paired: true, connected: true, live: 1, held: 0 });
      expect(s.names[PRIYA]).toBe("Priya");
      expect(s.runs[0]).toMatchObject({ owner: PRIYA, id: "r1", status: "running" });
      expect(s.relay).toMatchObject({ protocol: PROTOCOL, ready: true, version: VERSION });
      expect(s.settings).toEqual([{ key: "SLACK_BOT_TOKEN", value: "set" }]);
      expect(s.log).toEqual(logLines);
      expect(JSON.stringify(s)).not.toContain(KEY_A);
    });

    it("shows the Slack quota: calls per method, 429s, the pause, top callers and merged edits, with no text", async () => {
      const posted = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "secret plans" })) as { ts: string };
      // conversations.info: a read that needs no open request (history would, see "the read window").
      await relay.callFor(BHANU, "conversations.info", { channel: CHAN });
      await relay.callFor(BHANU, "conversations.info", { channel: CHAN });
      const stop = { buttons: [{ action: "run_stop", label: "Stop", ref: "run:r1" }] };
      await relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts: posted.ts, text: "⏳ one", widget: stop });
      await relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts: posted.ts, text: "⏳ two", widget: stop });
      await relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts: posted.ts, text: "⏳ three", widget: stop });
      relay.rateLimited("reads", "conversations.history", 30);
      const q = ((await (await get("/api/state")).json()) as Record<string, any>).quota;
      expect(q.methods.find((m: any) => m.method === "conversations.info")).toEqual({
        method: "conversations.info",
        client: "reads",
        lastMinute: 2,
        tier: 3,
        limit: 50,
      });
      // chat.postMessage has no tier (Slack limits it per channel): no bar, no guessed limit.
      expect(q.methods.find((m: any) => m.method === "chat.postMessage")).toEqual({ method: "chat.postMessage", client: "posts", lastMinute: 1 });
      expect(q.recentLimits).toEqual([{ at: now, client: "reads", method: "conversations.history", retrySec: 30 }]);
      expect(q.paused).toEqual([{ client: "reads", until: now + 30_000 }]);
      expect(q.topOwners).toEqual([
        { owner: PRIYA, calls: 4, refused: 0, refusedBy: {}, lowest: expect.objectContaining({ tokens: expect.any(Number) }) },
        { owner: BHANU, calls: 2, refused: 0, refusedBy: {}, lowest: expect.objectContaining({ tokens: expect.any(Number) }) },
      ]);
      expect(q.edits).toEqual({ waiting: 1, saved: 1, delayed: 0 });
      expect(JSON.stringify(q)).not.toContain("secret plans");
      expect(JSON.stringify(q)).not.toContain("⏳");
      // The page draws it with textContent and a <meter> (the CSP allows no inline style).
      const js = await (await get("/admin.js")).text();
      expect(js).toContain("drawQuota");
      expect(js).toContain("Budget left");
      // No HTML and no style attributes; positions go through style.setProperty (see admin-page.test.ts).
      expect(js).not.toMatch(/innerHTML|style\s*=|\.style\.(?!setProperty|removeProperty)/);
      expect(await (await get("/")).text()).toContain('id="quota"');
    });

    it("needs the password: signed out, it shows only the sign-in page", async () => {
      expect(cookie).toMatch(/^relay_admin_\d+=[\w-]{40,}$/);
      // Sign-ins say where they came from.
      expect(security).toEqual([`security admin_login from=127.0.0.1 host=127.0.0.1:${port}`]);
      const out = await get("/", "");
      expect(await out.text()).toContain('id="login-form"');
      expect((await get("/api/state", "")).status).toBe(401);
      // The page's own script isn't served signed out: any path gets the sign-in page instead.
      expect(await (await get("/admin.js", "")).text()).toContain('id="login-form"');
      expect((await get("/login.js", "")).headers.get("content-type")).toContain("javascript");
      expect((await change("allow", { user: BHANU }, { [ADMIN_HEADER]: "1", Cookie: cookie.replace(/=.*/, "=") + "x".repeat(43) })).status).toBe(401);
      expect(db.isAllowed(BHANU)).toBe(false);
      // The cookie can't be read by script and isn't sent from other sites.
      const set = (await signIn(PASSWORD)).headers.get("set-cookie")!;
      expect(set).toContain("HttpOnly");
      expect(set).toContain("SameSite=Strict");
    });

    it("locks sign-in for a minute after too many wrong passwords", async () => {
      for (let i = 1; i < MAX_TRIES; i++)
        expect(await (await signIn("guess" + i)).json()).toEqual({ error: "wrong password", triesLeft: MAX_TRIES - i, nextLockMs: LOCK_MS });
      const locked = await signIn("last guess");
      expect(locked.status).toBe(429);
      expect(await locked.json()).toEqual({ error: "locked", retryInMs: LOCK_MS, scope: "you" });
      // Locked: even the right password waits.
      expect((await signIn(PASSWORD)).status).toBe(429);
      now += LOCK_MS + 1;
      expect((await signIn(PASSWORD)).status).toBe(200);
      expect(security.filter((l) => l.includes("locked"))).toEqual([`security admin_login_locked from=127.0.0.1 host=127.0.0.1:${port} forSeconds=60`]);
      expect(security).toContain(`security admin_login_refused from=127.0.0.1 host=127.0.0.1:${port} tries=1`);
      // A sign-in from another page is refused like any change.
      expect(
        (await fetch(`${base}/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) }))
          .status,
      ).toBe(403);
    });

    /** A sign-in with chosen headers (a proxy's Host and X-Forwarded-For), which fetch can't set. */
    const signInWith = (password: string, headers: Record<string, string>) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = httpRequest(
          { host: "127.0.0.1", port, path: "/login", method: "POST", headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", ...headers } },
          (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text || "{}") }));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ password }));
      });
    const PROXY = "machine.tailnet1234.ts.net:8446";

    it("counts tries sent all at once before reading any of them, so a burst can't get past the limit", async () => {
      // Every sign-in's headers arrive first, bodies held back: the old check-then-await let all of them through.
      const n = MAX_TRIES + 2;
      // Headers are sent one request at a time, each once the server has taken the one before, so
      // the right password (last) is always the last to arrive.
      let seen = 0;
      admin.on("request", () => seen++);
      const reqs: Array<{ req: ReturnType<typeof httpRequest>; status: Promise<number>; password: string }> = [];
      for (let i = 0; i < n; i++) {
        const req = httpRequest({
          host: "127.0.0.1",
          port,
          path: "/login",
          method: "POST",
          headers: { "content-type": "application/json", [ADMIN_HEADER]: "1" },
        });
        const status = new Promise<number>((resolve, reject) => {
          req.on("response", (res) => {
            res.resume();
            resolve(res.statusCode!);
          });
          req.on("error", reject);
        });
        req.flushHeaders();
        await waitFor(() => seen === i + 1);
        reqs.push({ req, status, password: i === n - 1 ? PASSWORD : `guess${i}` });
      }
      for (const r of reqs) r.req.end(JSON.stringify({ password: r.password }));
      const statuses = await Promise.all(reqs.map((r) => r.status));
      expect(statuses.filter((s) => s === 401)).toHaveLength(MAX_TRIES - 1);
      expect(statuses.at(-1)).toBe(429);
      expect(security.filter((l) => l.startsWith("security admin_login "))).toHaveLength(1); // only beforeEach's
    });

    it("locks each address on its own, believing X-Forwarded-For only from a proxy on this machine", async () => {
      // Through the proxy: one address guesses and is locked; another, and this machine, still sign in.
      for (let i = 0; i < MAX_TRIES; i++) await signInWith(`guess${i}`, { host: PROXY, "x-forwarded-for": "100.64.0.1" });
      expect((await signInWith(PASSWORD, { host: PROXY, "x-forwarded-for": "100.64.0.1" })).status).toBe(429);
      expect(security).toContain(`security admin_login_locked from=100.64.0.1 host=${PROXY} forSeconds=60`);
      expect((await signInWith(PASSWORD, { host: PROXY, "x-forwarded-for": "203.0.113.9, 100.64.0.2" })).status).toBe(200);
      // The proxy's own entry is the last one: a client's made-up first entry doesn't pick the address.
      expect(security).toContain(`security admin_login from=100.64.0.2 host=${PROXY}`);
      expect((await signIn(PASSWORD)).status).toBe(200);
      // To the local host with the header, it came through a proxy on this machine: each address
      // it names is counted on its own, and toward the lock for everyone…
      for (let i = 0; i < MAX_TRIES; i++) expect((await signInWith(`guess${i}`, { "x-forwarded-for": `198.51.100.${i}` })).status).toBe(401);
      expect(security).toContain(`security admin_login_refused from=198.51.100.0 host=127.0.0.1:${port} tries=1`);
      // …so those tries don't lock a plain sign-in straight from this machine.
      expect((await signIn(PASSWORD)).status).toBe(200);
    });

    it("doubles the lock each time an address is locked again, up to a ceiling", async () => {
      const lockOnce = async () => {
        for (let i = 0; i < MAX_TRIES - 1; i++) await signIn(`guess${i}`);
        return (await (await signIn("last guess")).json()) as { retryInMs: number };
      };
      expect((await lockOnce()).retryInMs).toBe(LOCK_MS);
      now += LOCK_MS + 1;
      expect((await lockOnce()).retryInMs).toBe(2 * LOCK_MS);
      now += 2 * LOCK_MS + 1;
      expect((await lockOnce()).retryInMs).toBe(4 * LOCK_MS);
      for (let k = 0; k < 5; k++) {
        now += MAX_LOCK_MS + 1;
        expect((await lockOnce()).retryInMs).toBeLessThanOrEqual(MAX_LOCK_MS);
      }
      expect(security.at(-1)).toContain(`forSeconds=${MAX_LOCK_MS / 1000}`);
      // The right password clears it all: the next lock is a minute again.
      now += MAX_LOCK_MS + 1;
      expect((await signIn(PASSWORD)).status).toBe(200);
      expect((await lockOnce()).retryInMs).toBe(LOCK_MS);
    });

    it("locks everyone once guesses from many addresses add up", async () => {
      const per = MAX_TRIES - 1;
      for (let a = 0; a * per < GLOBAL_MAX_TRIES; a++)
        for (let i = 0; i < per; i++) await signInWith(`guess${i}`, { host: PROXY, "x-forwarded-for": `100.64.1.${a}` });
      expect(security).toContain(`security admin_login_locked scope=everyone forSeconds=${LOCK_MS / 1000}`);
      // A fresh address with the right password waits too.
      expect((await signInWith(PASSWORD, { host: PROXY, "x-forwarded-for": "100.64.9.9" })).status).toBe(429);
      now += LOCK_MS + 1;
      expect((await signInWith(PASSWORD, { host: PROXY, "x-forwarded-for": "100.64.9.9" })).status).toBe(200);
    });

    it("the admin's own right sign-ins don't count toward the lock for everyone", async () => {
      // Every try through the proxy is counted before the password is checked; a right one is taken
      // back. Without that, a few tabs or expired sessions in 15 minutes would lock everyone out.
      const viaProxy = (password: string) => signInWith(password, { host: PROXY, "x-forwarded-for": "100.64.0.7" });
      for (let i = 0; i < GLOBAL_MAX_TRIES - 1; i++) expect((await viaProxy(PASSWORD)).status).toBe(200);
      // A single typo then is just a wrong password, not a lock for everyone.
      expect((await viaProxy("typo")).status).toBe(401);
      expect(security.some((l) => l.includes("scope=everyone"))).toBe(false);
    });

    it("the right password on the try that would lock everyone signs in, and takes that lock back", async () => {
      const per = MAX_TRIES - 1;
      // GLOBAL_MAX_TRIES - 1 wrong tries through the proxy, spread so no one address is locked.
      for (let n = 0; n < GLOBAL_MAX_TRIES - 1; n++) await signInWith(`guess${n}`, { host: PROXY, "x-forwarded-for": `100.64.2.${Math.floor(n / per)}` });
      expect(security.some((l) => l.includes("scope=everyone"))).toBe(false);
      expect((await signInWith(PASSWORD, { host: PROXY, "x-forwarded-for": "100.64.3.1" })).status).toBe(200);
      expect(security.some((l) => l.includes("scope=everyone"))).toBe(false);
      // Nobody is locked out by it: another address still signs in.
      expect((await signInWith(PASSWORD, { host: PROXY, "x-forwarded-for": "100.64.3.2" })).status).toBe(200);
    });

    it("wrong tries straight from this machine lock only this machine, never everyone", async () => {
      // Many more than the limit for everyone, from loopback, each lock waited out.
      for (let n = 0; n < GLOBAL_MAX_TRIES * 2; n++) {
        const res = await signIn(`guess${n}`);
        if (res.status === 429) {
          expect(await res.json()).toMatchObject({ scope: "you" });
          now += MAX_LOCK_MS + 1;
        }
      }
      expect(security.some((l) => l.includes("scope=everyone"))).toBe(false);
      // Their 401s count only this address's tries.
      expect(await (await signIn("one more")).json()).toMatchObject({ triesLeft: MAX_TRIES - 1 });
      // Through the proxy, from somewhere else, sign-in isn't locked.
      expect((await signInWith(PASSWORD, { host: PROXY, "x-forwarded-for": "100.64.4.1" })).status).toBe(200);
    });

    it("401s count down only this address's tries, and say how long its next lock would be", async () => {
      const from = (a: number) => ({ host: PROXY, "x-forwarded-for": `100.64.5.${a}` });
      const per = MAX_TRIES - 1;
      // Spread over addresses until everyone's count is tighter than a fresh address's: not said.
      const sent = GLOBAL_MAX_TRIES - 3;
      for (let n = 0; n < sent; n++) await signInWith("x", from(Math.floor(n / per)));
      const r = await signInWith("y", from(99));
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "wrong password", triesLeft: MAX_TRIES - 1, nextLockMs: LOCK_MS });
      // After one lock on an address, its next lock would be twice as long.
      for (let i = 0; i < MAX_TRIES; i++) await signIn(`g${i}`);
      now += LOCK_MS + 1;
      expect(await (await signIn("again")).json()).toEqual({ error: "wrong password", triesLeft: MAX_TRIES - 1, nextLockMs: 2 * LOCK_MS });
    });

    it("the lock for everyone doubles each time, like an address's, and says it's for everyone", async () => {
      const per = MAX_TRIES - 1;
      const lockEveryone = async (round: number) => {
        let last: { status: number; body: any } = { status: 0, body: null };
        for (let n = 0; n < GLOBAL_MAX_TRIES; n++)
          last = await signInWith(`guess${n}`, { host: PROXY, "x-forwarded-for": `100.${round}.6.${Math.floor(n / per)}` });
        return last;
      };
      expect((await lockEveryone(1)).body).toEqual({ error: "locked", retryInMs: LOCK_MS, scope: "everyone" });
      expect((await signInWith(PASSWORD, { host: PROXY, "x-forwarded-for": "100.64.7.1" })).body).toMatchObject({ error: "locked", scope: "everyone" });
      now += LOCK_MS + 1;
      expect((await lockEveryone(2)).body).toEqual({ error: "locked", retryInMs: 2 * LOCK_MS, scope: "everyone" });
    });

    it("lock lengths drop back to a minute after a day with no tries", async () => {
      const lockOnce = async () => {
        for (let i = 0; i < MAX_TRIES - 1; i++) await signIn(`guess${i}`);
        return (await (await signIn("last guess")).json()) as { retryInMs: number };
      };
      expect((await lockOnce()).retryInMs).toBe(LOCK_MS);
      now += LOCK_MS + 1;
      expect((await lockOnce()).retryInMs).toBe(2 * LOCK_MS);
      // A day later (with no right sign-in in between), the doubling starts again.
      now += LOCKS_FORGET_MS + 1;
      expect((await lockOnce()).retryInMs).toBe(LOCK_MS);
    });

    it("forgets wrong tries after a quiet spell", async () => {
      for (let i = 0; i < MAX_TRIES - 1; i++) await signIn(`guess${i}`);
      now += TRIES_FORGET_MS + 1;
      expect(await (await signIn("again")).json()).toEqual({ error: "wrong password", triesLeft: MAX_TRIES - 1, nextLockMs: LOCK_MS });
    });

    it("signs out, and sessions end after 12 hours", async () => {
      expect((await get("/api/state")).status).toBe(200);
      await fetch(`${base}/logout`, { method: "POST", headers: { "Content-Type": "application/json", [ADMIN_HEADER]: "1", Cookie: cookie }, body: "{}" });
      expect((await get("/api/state")).status).toBe(401);
      cookie = ((await signIn(PASSWORD)).headers.get("set-cookie") ?? "").split(";")[0]!;
      expect((await get("/api/state")).status).toBe(200);
      now += 12 * 3600_000 + 1;
      expect((await get("/api/state")).status).toBe(401);
      expect(() => adminServer({ relay, db, password: "", startedAt: now, recentLog: () => [], settings: [] })).toThrow(/password/);
    });

    it("answers only to its own host name, so another site can't reach it by DNS rebinding", async () => {
      expect(await withHost(`127.0.0.1:${port}`)).toBe(200);
      expect(await withHost(`localhost:${port}`)).toBe(200);
      expect(await withHost(`evil.example:${port}`)).toBe(421);
      // A proxy host listed in RELAY_ADMIN_HOSTS (tailscale serve) is let in, with its port only.
      expect(await withHost("machine.tailnet1234.ts.net:8446")).toBe(200);
      expect(await withHost("Machine.Tailnet1234.ts.net:8446")).toBe(200);
      expect(await withHost("machine.tailnet1234.ts.net")).toBe(421);
    });

    /** A GET with a chosen Host header: its status and body text. */
    const hostBody = (host: string) =>
      new Promise<{ status: number; text: string; type: string }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/", headers: { host } }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode!, text, type: String(res.headers["content-type"]) }));
        });
        req.on("error", reject);
        req.end();
      });

    it("a wrong host gets a plain answer saying how to add one, without listing the host names it answers to, logged once per host", async () => {
      const r = await hostBody("machine.tailnet.ts.net");
      expect(r.status).toBe(421);
      expect(r.type).toContain("text/plain");
      // A DNS-rebinding page can read this answer: the admin's own host names stay out of it.
      expect(r.text).not.toContain("tailnet1234");
      expect(r.text).not.toContain(String(port));
      expect(r.text).toContain(`This admin page doesn't answer at "machine.tailnet.ts.net".`);
      expect(r.text).toContain("add the host name (with its port, unless it's 443) to RELAY_ADMIN_HOSTS");
      expect(r.text).toContain("The relay's log lists the addresses it answers at");
      await hostBody("machine.tailnet.ts.net");
      expect(security.filter((l) => l.includes("admin_wrong_host"))).toEqual(["security admin_wrong_host host=machine.tailnet.ts.net"]);
      // A host that isn't plainly a host name is never echoed or logged as sent.
      const odd = await hostBody("evil<script>.example");
      expect(odd.text).toContain("This admin page doesn't answer at an invalid host.");
      expect(odd.text).not.toContain("<script>");
      expect(security).toContain("security admin_wrong_host host=invalid");
      expect(security.join("\n")).not.toContain("<script>");
    });

    it("behind tailscale serve: accepts the https origin and marks the cookie Secure", async () => {
      const viaProxy = (origin: string) =>
        new Promise<{ status: number; cookie: string }>((resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port,
              method: "POST",
              path: "/login",
              headers: { host: "machine.tailnet1234.ts.net:8446", origin, "content-type": "application/json", [ADMIN_HEADER]: "1" },
            },
            (res) => {
              res.resume();
              resolve({ status: res.statusCode!, cookie: String(res.headers["set-cookie"] ?? "") });
            },
          );
          req.on("error", reject);
          req.end(JSON.stringify({ password: PASSWORD }));
        });
      const ok = await viaProxy("https://machine.tailnet1234.ts.net:8446");
      expect(ok.status).toBe(200);
      expect(ok.cookie).toContain("; Secure");
      expect((await viaProxy("http://machine.tailnet1234.ts.net:8446")).status).toBe(403);
      // Straight on localhost the cookie isn't Secure (it's plain http there).
      expect((await signIn(PASSWORD)).headers.get("set-cookie")).not.toContain("Secure");
    });

    it("refuses a change without its header, or from another page's origin", async () => {
      expect((await change("allow", { user: BHANU }, {})).status).toBe(403);
      expect((await change("allow", { user: BHANU }, { [ADMIN_HEADER]: "1", Origin: "https://evil.example" })).status).toBe(403);
      expect(db.isAllowed(BHANU)).toBe(false);
      expect((await change("allow", { user: "not-an-id" })).status).toBe(400);
      const allowed = await change("allow", { user: BHANU }, { [ADMIN_HEADER]: "1", Origin: base });
      expect(allowed.status).toBe(200);
      // Sent: no invite text in the answer.
      expect(await allowed.json()).toEqual({ ok: true, sent: true, alreadyAllowed: false, paired: false });
      expect(db.isAllowed(BHANU)).toBe(true);
      // Allowing from the page also DMs an invite.
      expect(db.auditLog().slice(0, 2)).toMatchObject([
        { action: "invite", target: BHANU, actor: "admin page" },
        { action: "allow", target: BHANU, actor: "admin page" },
      ]);
      expect(slack.of("chat.postMessage").at(-1)!.args).toMatchObject({ channel: BHANU });
      expect(slack.texts().at(-1)).toContain("--invite ");
    });

    it("revokes someone and disconnects their worker at once", async () => {
      const w = await pairPriya();
      expect((await change("revoke", { user: PRIYA })).status).toBe(200);
      await waitFor(() => w.got.fatal);
      expect(db.isAllowed(PRIYA)).toBe(false);
      expect(db.hasKey(PRIYA)).toBe(false);
    });

    it("a revoke of someone not on the list is a 404 with no audit row; the relay's admin can't be revoked", async () => {
      const before = db.auditLog().length;
      const missing = await change("revoke", { user: BHANU });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "they aren't on the list, paired or invited" });
      const self = await change("revoke", { user: ADMIN });
      expect(self.status).toBe(400);
      expect(await self.json()).toEqual({ error: "that's the relay's admin (RELAY_ADMIN_SLACK_ID); change that setting instead" });
      expect(db.isAllowed(ADMIN)).toBe(true);
      expect(db.auditLog()).toHaveLength(before);
    });

    it("a revoke drops the person's requests waiting for their worker", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      await dm(PRIYA, DM_PRIYA, "deploy it.");
      await waitFor(() => relay.adminView().held.length === 1);
      expect((await change("revoke", { user: PRIYA })).status).toBe(200);
      expect(relay.adminView().held).toEqual([]);
    });

    it("pauses and resumes a channel or everywhere", async () => {
      const pause = async (body: unknown) => {
        const res = await change("pause", body);
        return { status: res.status, body: await res.json() };
      };
      const resume = async (body: unknown) => {
        const res = await change("resume", body);
        return { status: res.status, body: await res.json() };
      };
      expect(await pause({ scope: CHAN, reason: "release freeze" })).toEqual({ status: 200, body: { ok: true, replaced: false, until: null } });
      expect(db.pausedFor(CHAN)).toEqual({ scope: CHAN, reason: "release freeze", until: null });
      expect(await pause({ scope: CHAN, reason: "still frozen" })).toEqual({ status: 200, body: { ok: true, replaced: true, until: null } });
      expect(await pause({ scope: "all" })).toEqual({ status: 200, body: { ok: true, replaced: false, until: null } });
      // The channel's own pause goes, but the one on everything still holds it back.
      expect(await resume({ scope: CHAN })).toEqual({ status: 200, body: { ok: true, stillPausedEverywhere: true } });
      expect(await resume({ scope: CHAN })).toEqual({ status: 404, body: { error: "it wasn't paused" } });
      expect(await resume({ scope: "all" })).toEqual({ status: 200, body: { ok: true } });
      expect(await resume({ scope: "all" })).toEqual({ status: 404, body: { error: "it wasn't paused" } });
      await pause({ scope: CHAN });
      expect(await resume({ scope: CHAN })).toEqual({ status: 200, body: { ok: true, stillPausedEverywhere: false } });
      expect(db.pauses()).toEqual([]);
      expect((await pause({ scope: "general" })).status).toBe(400);
      // Each change once in the audit log; the refused resumes aren't there.
      expect(
        db
          .auditLog()
          .filter((a) => a.action === "resume")
          .map((a) => a.target),
      ).toEqual([CHAN, "*", CHAN]);
    });

    it("hands back the invite to send when the DM fails, and the token is nowhere else", async () => {
      const real = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "chat.postMessage" && args.channel === BHANU
          ? Promise.reject(Object.assign(new Error("user_not_found"), { data: { error: "user_not_found" } }))
          : real(method, args);
      const res = await change("allow", { user: BHANU });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, any>;
      expect(body).toMatchObject({ ok: true, sent: false, error: "user_not_found", alreadyAllowed: false, paired: false });
      const token = /--invite ([\w-]+)/.exec(body.text)![1]!;
      expect(db.redeemInvite(token, "h1")).toMatchObject({ ok: true, user: BHANU });
      const s = await (await get("/api/state")).text();
      for (const place of [s, JSON.stringify(db.auditLog()), security.join("\n"), securityLog.join("\n")]) expect(place).not.toContain(token);
    });

    it("answers every /api/ request with JSON: too big, malformed, wrong method, unknown", async () => {
      const big = await change("allow", { user: BHANU, pad: "x".repeat(1_000_000) });
      expect(big.status).toBe(413);
      expect(await big.json()).toEqual({ error: "request too big" });
      // Sent in pieces with no length up front, it's read to the end and still refused.
      const chunked = await new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/api/allow",
            method: "POST",
            headers: { host: `127.0.0.1:${port}`, cookie, "content-type": "application/json", [ADMIN_HEADER]: "1", "transfer-encoding": "chunked" },
          },
          (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
          },
        );
        req.on("error", reject);
        for (let i = 0; i < 4; i++) req.write(`{"pad":"${"y".repeat(6000)}",`);
        req.end(`"user":"${BHANU}"}`);
      });
      expect(chunked).toEqual({ status: 413, body: { error: "request too big" } });
      const bad = await fetch(`${base}/api/allow`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie, [ADMIN_HEADER]: "1" },
        body: "{not json",
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: "bad request body" });
      const list = await change("allow", [BHANU]);
      expect(list.status).toBe(400);
      expect(db.isAllowed(BHANU)).toBe(false);
      for (const [res, code] of [
        [await get("/api/allow"), 405],
        [await change("state", {}), 405],
        [await get("/api/nope"), 404],
        [await change("nope", {}), 404],
        [await change("toString", {}), 404],
      ] as const) {
        expect(res.status).toBe(code);
        expect(res.headers.get("content-type")).toBe("application/json");
        expect(typeof ((await res.json()) as { error?: unknown }).error).toBe("string");
      }
    });

    it("a failure inside an action is logged, and the browser gets a plain JSON error", async () => {
      const real = db.pause.bind(db);
      db.pause = () => {
        throw new Error("disk I/O error");
      };
      const res = await change("pause", { scope: CHAN });
      db.pause = real;
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "something went wrong; see the relay log" });
      expect(security).toContain("admin page: a request failed: disk I/O error");
    });

    it("drops a request waiting for an offline worker, telling the sender", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      await dm(PRIYA, DM_PRIYA, "deploy it.");
      let held: Array<{ owner: string; id: string }> = [];
      for (let i = 0; i < 200 && !held.length; i++) {
        held = ((await (await get("/api/state")).json()) as { held: typeof held }).held;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(held).toHaveLength(1);
      const dropped = await change("drop", held[0]!);
      expect(dropped.status).toBe(200);
      expect(await dropped.json()).toEqual({ ok: true, told: true });
      expect(slack.texts("chat.postEphemeral")).toContain(relayLines.droppedByAdmin);
      expect(db.events().find((e) => e.kind === "request")).toMatchObject({ user: PRIYA, requestId: held[0]!.id, detail: "dropped_by_admin" });
      expect((await change("drop", held[0]!)).status).toBe(404);
      expect(relay.adminView().held).toEqual([]);
    });

    it("says when the sender couldn't be told a request was dropped", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      await dm(PRIYA, DM_PRIYA, "deploy it.");
      await waitFor(() => relay.adminView().held.length === 1);
      const real = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "chat.postEphemeral"
          ? Promise.reject(Object.assign(new Error("channel_not_found"), { data: { error: "channel_not_found" } }))
          : real(method, args);
      const res = await change("drop", relay.adminView().held[0]!);
      expect(await res.json()).toEqual({ ok: true, told: false });
    });

    it("state: pending invites without tokens, limits, the admin, names from the audit log, and no db 'online' copy", async () => {
      await change("allow", { user: BHANU });
      db.audit("pause", "*", PRIYA);
      const s = (await (await get("/api/state")).json()) as Record<string, any>;
      expect(s.invites).toEqual([{ user: BHANU, expiresAt: now + INVITE_TTL_MS, actor: "admin page" }]);
      expect(s.limits).toMatchObject({ queueTtlMs: QUEUE_TTL_MS, ownerWindowMs: 10 * 60_000, lockMs: LOCK_MS, maxLockMs: MAX_LOCK_MS, refreshHintMs: 5000 });
      expect(s.limits).toMatchObject({ refusalWindowMs: 3600_000, stuckUnackedMs: 5 * 60_000, failedRecentMs: 3600_000, quotaWarnShare: 0.8, pingMs: PING_MS });
      expect(s.relay.adminId).toBe(ADMIN);
      expect(s.invitesLocalOnly).toBe(false);
      // PRIYA is only an actor in the audit log, and still gets her name.
      expect(s.names[PRIYA]).toBe("Priya");
      expect(s.people.find((p: any) => p.user === BHANU)).not.toHaveProperty("online");
      expect(s.people.find((p: any) => p.user === BHANU)).toMatchObject({ connected: false, revokedButConnected: false, live: 0, staleRuns: 0 });
      const token = /--invite ([\w-]+)/.exec(slack.texts().at(-1)!)![1]!;
      expect(JSON.stringify(s)).not.toContain(token);
    });

    it("state: runs from a worker that's offline are stale, not live; a revoked worker still connected is shown", async () => {
      const w = await pairPriya();
      w.client.report([run("r1", { startedAt: now })] as never);
      await waitFor(() => db.runs().length === 1);
      // Revoked from the command line: the relay hasn't closed the worker yet.
      db.revoke(PRIYA, "admin");
      let s = (await (await get("/api/state")).json()) as Record<string, any>;
      expect(s.people.find((p: any) => p.user === PRIYA)).toMatchObject({ connected: true, revokedButConnected: true, paired: false });
      db.allow(PRIYA);
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      db.replaceRuns(PRIYA, [run("r2", { startedAt: now })] as never);
      s = (await (await get("/api/state")).json()) as Record<string, any>;
      expect(s.people.find((p: any) => p.user === PRIYA)).toMatchObject({ connected: false, live: 0, staleRuns: 1, revokedButConnected: false });
    });

    it("state: request outcomes and security events, disconnections, backups and the Slack connection status, with no text", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      await dm(BHANU, DM_BHANU, "anyone there?");
      await waitFor(() => db.events().some((e) => e.detail === "not_set_up"));
      const s = (await (await get("/api/state")).json()) as Record<string, any>;
      expect(s.events[0]).toMatchObject({ kind: "request", user: BHANU, channel: DM_BHANU, detail: "not_set_up" });
      expect(s.events.some((e: any) => e.kind === "request" && e.user === PRIYA && e.detail === "delivered")).toBe(false);
      expect(s.people.find((p: any) => p.user === PRIYA).drops).toMatchObject({ count24h: 1, recent: [{ at: now, reason: "the worker stopped" }] });
      expect(s.people.find((p: any) => p.user === ADMIN).drops).toEqual({ count24h: 0, recent: [] });
      // This page was started without backup details.
      expect(s.backup).toBeNull();
      expect(s.relay.slackConnectionsStatus).toBe("unknown");
      expect(JSON.stringify(s)).not.toContain("anyone there");
    });

    it("names: a slow or failing lookup shows the member ID, and a failed one isn't retried for a while", async () => {
      const real = slack.call.bind(slack);
      let hang = true;
      let lookups = 0;
      slack.call = async (method, args) => {
        if (method !== "users.info" || args.user !== BHANU) return real(method, args);
        lookups++;
        if (hang) return new Promise(() => {});
        return Promise.reject(Object.assign(new Error("fatal_error"), { data: { error: "fatal_error" } }));
      };
      const started = Date.now();
      expect(await relay.nameOf(BHANU)).toBe(BHANU);
      expect(Date.now() - started).toBeLessThan(3000);
      const asked = () => lookups;
      expect(asked()).toBe(1);
      // Within a few minutes it isn't asked again.
      hang = false;
      expect(await relay.nameOf(BHANU)).toBe(BHANU);
      expect(asked()).toBe(1);
      // Later it is; this time Slack refuses, and that's remembered too.
      now += 5 * 60_000 + 1;
      expect(await relay.nameOf(BHANU)).toBe(BHANU);
      expect(asked()).toBe(2);
      expect(await relay.nameOf(BHANU)).toBe(BHANU);
      expect(asked()).toBe(2);
    });

    it("names: a name known but over an hour old is still shown when Slack fails or hangs, asked once per few minutes", async () => {
      expect(await relay.nameOf(PRIYA)).toBe("Priya");
      const real = slack.call.bind(slack);
      let lookups = 0;
      let mode: "reject" | "hang" = "reject";
      slack.call = async (method, args) => {
        if (method !== "users.info" || args.user !== PRIYA) return real(method, args);
        lookups++;
        return mode === "hang" ? new Promise(() => {}) : Promise.reject(Object.assign(new Error("fatal_error"), { data: { error: "fatal_error" } }));
      };
      now += 60 * 60_000 + 1;
      expect(await relay.nameOf(PRIYA)).toBe("Priya");
      expect(await relay.nameOf(PRIYA)).toBe("Priya");
      expect(lookups).toBe(1);
      now += 5 * 60_000 + 1;
      mode = "hang";
      expect(await relay.nameOf(PRIYA)).toBe("Priya");
      expect(await relay.nameOf(PRIYA)).toBe("Priya");
      expect(lookups).toBe(2);
    });
  });

  describe("roster, audit and pauses", () => {
    it("records who's online, their version, and why a worker went offline", async () => {
      const w = await pairPriya();
      await waitFor(() => db.roster().find((r) => r.user === PRIYA)?.online);
      const on = db.roster().find((r) => r.user === PRIYA)!;
      expect(on).toMatchObject({ paired: true, online: true, protocol: PROTOCOL.speaks });
      expect(on.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(rosterLine(on, now)).toBe(`${PRIYA}  online since just now · v${on.version}`);
      w.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      const off = db.roster().find((r) => r.user === PRIYA)!;
      expect(off.closeReason).toBe("the worker stopped");
      now += 3 * 3600_000;
      expect(rosterLine(off, now)).toBe(`${PRIYA}  offline · last seen 3 h ago (the worker stopped) · v${on.version}`);
      expect(rosterLine(db.roster().find((r) => r.user === ADMIN)!, now)).toBe(`${ADMIN}  not paired`);
    });

    it("says a worker was unpaired by its owner, and audits allow, pair, unpair and revoke", async () => {
      db.allow(BHANU, "admin");
      await pairPriya();
      await dm(PRIYA, DM_PRIYA, "unpair");
      await waitFor(() => db.roster().find((r) => r.user === PRIYA)?.closeReason === "unpaired by its owner");
      db.revoke(BHANU, "admin");
      expect(
        db
          .auditLog()
          .map((a) => `${a.action} ${a.target} ${a.actor}`)
          .reverse(),
      ).toEqual([`allow ${BHANU} admin`, `pair ${PRIYA} ${PRIYA}`, `unpair ${PRIYA} ${PRIYA}`, `revoke ${BHANU} admin`]);
      // Nothing secret is recorded.
      expect(JSON.stringify(db.auditLog())).not.toContain(KEY_A);
    });

    it("marks everyone offline when the relay restarts", async () => {
      await pairPriya();
      await waitFor(() => db.roster().find((r) => r.user === PRIYA)?.online);
      const again = new Relay({ db, slack, botUserId: BOT, adminId: ADMIN, quietMs: 20, guideUrl: "https://guide", log: () => {} });
      expect(db.roster().find((r) => r.user === PRIYA)).toMatchObject({ online: false, closeReason: "the relay restarted" });
      await again.stop();
    });

    it("masks the pause reason in the notice, as anything else posted back to Slack", async () => {
      await pairPriya();
      db.pause(CHAN, "ask ops@example.com or call 9876543210", "admin");
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> deploy it.`, ts: ts() });
      await waitFor(() => slack.texts("chat.postEphemeral").some((t) => t.includes("paused")));
      const notice = slack.texts("chat.postEphemeral").at(-1)!;
      expect(notice).toContain("(ask [email] or call [phone])");
      expect(notice).not.toMatch(/ops@example|9876543210/);
    });

    it("holds back new requests in a paused channel, says why, lets `stop` through, and resumes", async () => {
      const w = await pairPriya();
      db.pause(CHAN, "release freeze", "admin");
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> deploy it.`, ts: ts() });
      await waitFor(() => slack.texts("chat.postEphemeral").some((t) => t.includes("paused")));
      expect(slack.texts("chat.postEphemeral").at(-1)).toBe(
        "New requests are paused here for now (release freeze), so I haven't passed this on. Work already running carries on, and `stop` still works. Try again later.",
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(w.got.requests).toEqual([]);
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> stop`, ts: ts() });
      await waitFor(() => w.got.requests.length === 1);
      // Other channels aren't affected; "all" covers them too.
      await relay.onSlackMessage({ channel: SOLO, channel_type: "channel", user: PRIYA, text: `<@${BOT}> hi.`, ts: ts() });
      await waitFor(() => w.got.requests.length === 2);
      expect(db.resume(CHAN, "admin")).toBe(true);
      db.pause("*", undefined, "admin");
      expect(db.pausedFor(SOLO)).toEqual({ scope: "*", reason: null, until: null });
      expect(db.resume("*", "admin")).toBe(true);
      expect(db.resume("*", "admin")).toBe(false);
      expect(
        db
          .auditLog()
          .map((a) => a.action)
          .slice(0, 4),
      ).toEqual(["resume", "pause", "resume", "pause"]);
    });
  });

  describe("pairing", () => {
    it("a code pairs only the key it was shown for: Confirm can't pair a different machine", () => {
      db.allow(PRIYA);
      const mine = hashKeyOf(KEY_A);
      const other = hashKeyOf("b".repeat(43));
      const { code } = db.createCode(mine);
      // The confirmation showed KEY_A's machine: asked to pair another key with that code, nothing changes.
      expect(db.redeem(code, PRIYA, other)).toEqual({ ok: false, reason: "unknown" });
      expect(db.hasKey(PRIYA)).toBe(false);
      expect(db.ownerOf(other)).toBeUndefined();
      expect(db.peekCode(code)).toMatchObject({ ok: true, keyHash: mine });
      // The key it was made for pairs.
      expect(db.redeem(code, PRIYA, mine)).toMatchObject({ ok: true, keyHash: mine });
      expect(db.ownerOf(mine)).toBe(PRIYA);
    });

    it("links a key to the person who DMs its code, and says hello", async () => {
      const w = await pairPriya();
      expect(w.got.hello!.owner).toEqual({ id: PRIYA, name: "Priya" });
      // Revision 6: the bot's own bot ID, so the worker knows its posts after a restart.
      expect((w.got.hello as { botId?: string }).botId).toBe("B0BOT01");
      expect(slack.texts().at(-1)).toContain("Paired");
      expect(db.ownerOf((await import("../src/relay/db.ts")).hashKey(KEY_A))).toBe(PRIYA);
    });

    it("refuses a worker on an older protocol revision than it accepts, before pairing", async () => {
      /** Connects with a raw socket, so the revision header can be anything; returns the first message or close. */
      const raw = (headers: Record<string, string>) =>
        new Promise<{ code?: number; reason?: string; type?: string }>((resolve) => {
          const ws = new WebSocket(`${url.replace("http", "ws")}/worker`, { headers: { Authorization: `Bearer ${KEY_A}`, ...headers } });
          ws.on("message", (d) => {
            resolve({ type: (JSON.parse(String(d)) as { type: string }).type });
            ws.close();
          });
          ws.on("close", (code, reason) => resolve({ code, reason: String(reason) }));
        });
      const old = await raw({ [PROTOCOL_HEADER]: String(PROTOCOL.accepts - 1) });
      expect(old.code).toBe(CLOSE.outdated);
      expect(old.reason).toContain(`accepts ${PROTOCOL.accepts} and up`);
      expect(db.pendingCodes()).toBe(0);
      // A worker from before revisions sends no header, and counts as revision 1.
      expect(await raw({})).toEqual({ type: "pairCode" });
      expect(await raw({ [PROTOCOL_HEADER]: String(PROTOCOL.speaks) })).toEqual({ type: "pairCode" });
    });

    it("tells a worker its protocol revision in hello", async () => {
      db.allow(PRIYA);
      const ws = new WebSocket(`${url.replace("http", "ws")}/worker`, { headers: { Authorization: `Bearer ${KEY_A}` } });
      const got: Array<{ type: string; code?: string; protocol?: number }> = [];
      ws.on("message", (d) => got.push(JSON.parse(String(d))));
      await waitFor(() => got.length);
      await pairWith(PRIYA, DM_PRIYA, got[0]!.code!);
      await waitFor(() => got.some((m) => m.type === "hello"));
      expect(got.find((m) => m.type === "hello")!.protocol).toBe(PROTOCOL.speaks);
      ws.close();
    });

    it("forgets a paired socket once it closes", async () => {
      const w = await pairPriya();
      expect(relay.openSockets).toBe(1);
      w.client.stop();
      await waitFor(() => relay.openSockets === 0);
    });

    it("refuses people the admin hasn't allowed", async () => {
      const w = connect(KEY_A);
      await waitFor(() => w.got.codes.length);
      await dm(BHANU, DM_BHANU, `pair ${w.got.codes[0]}`);
      expect(slack.texts().at(-1)).toBe(`You're not on the Cookie list yet. Ask <@${ADMIN}> to add you.`);
      expect(w.got.hello).toBeNull();
    });

    it("refuses an expired or reused code", async () => {
      db.allow(PRIYA);
      db.allow(BHANU);
      const w = connect(KEY_A);
      await waitFor(() => w.got.codes.length);
      const code = w.got.codes[0]!;
      now += CODE_TTL_MS + 1;
      await dm(PRIYA, DM_PRIYA, `pair ${code}`);
      expect(slack.texts().at(-1)).toContain("didn't work");
      now -= CODE_TTL_MS + 1;
      await pairWith(PRIYA, DM_PRIYA, code);
      await waitFor(() => w.got.hello);
      await dm(BHANU, DM_BHANU, `pair ${code}`); // used once already
      expect(slack.texts().at(-1)).toContain("didn't work");
      expect(db.hasKey(BHANU)).toBe(false);
    });

    describe("invites", () => {
      /** The token in an invite DM's install command. */
      const tokenIn = (text: string) => /--invite ([\w-]+)/.exec(text)?.[1] ?? "";

      it("allows the person and DMs them the one-line install for each OS, with a one-use token", async () => {
        // Sent: the invite text (with its token) isn't handed back.
        expect(await relay.invite(BHANU, ADMIN)).toEqual({ sent: true, alreadyAllowed: false, paired: false });
        expect(db.isAllowed(BHANU)).toBe(true);
        const sent = slack.of("chat.postMessage").at(-1)!;
        expect(sent.args.channel).toBe(BHANU);
        const text = String(sent.args.text);
        const token = tokenIn(text);
        expect(token).toMatch(/^[\w-]{32}$/);
        expect(text).toContain(`curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh -s -- --invite ${token}`);
        expect(text).toContain(`$env:INSTALL_ARGS="--invite ${token}"; irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex`);
        expect(text).toContain("expires in 24 hours");
        expect(text).toContain("Don't share this message");
        expect(text).not.toContain("--relay");
        expect(db.auditLog()[0]).toMatchObject({ action: "invite", target: BHANU, actor: ADMIN });
      });

      it("names this relay in the command when workers reach it at another address", async () => {
        const r2 = new Relay({
          db,
          slack,
          botUserId: BOT,
          adminId: ADMIN,
          quietMs: 20,
          guideUrl: "g",
          invite: { scriptBase: "https://s", relayUrl: "https://relay.example", skills: "acme/team-skills" },
        });
        await r2.invite(BHANU, ADMIN);
        const text = slack.texts().at(-1)!;
        expect(text).toContain(`curl -fsSL https://s/install.sh | sh -s -- --invite ${tokenIn(text)} --relay https://relay.example --skills acme/team-skills`);
        expect(text).toContain(`$env:INSTALL_ARGS="--invite ${tokenIn(text)} --relay https://relay.example --skills acme/team-skills"`);
        await r2.stop();
      });

      it("pairs a worker that brings the invite at once: no code, a Paired DM, and it's connected", async () => {
        await relay.invite(BHANU, ADMIN);
        const token = tokenIn(slack.texts().at(-1)!);
        const w = connect(KEY_A, undefined, token);
        await waitFor(() => w.got.hello);
        expect(w.got.hello!.owner.id).toBe(BHANU);
        expect(w.got.codes).toEqual([]);
        expect(db.ownerOf(hashKeyOf(KEY_A))).toBe(BHANU);
        expect(slack.of("chat.postMessage").at(-1)!.args).toMatchObject({ channel: BHANU, text: relayLines.paired });
        // The pair is recorded as the invite issuer's doing, with the machine's address.
        expect(db.auditLog()[0]).toMatchObject({ action: "pair", target: BHANU, actor: ADMIN });
        expect(db.auditLog()[0]!.detail).toMatch(/^by invite; from (::ffff:)?127\.0\.0\.1$/);
      });

      it("works once: a second machine with the same invite gets a code instead", async () => {
        await relay.invite(BHANU, ADMIN);
        const token = tokenIn(slack.texts().at(-1)!);
        const first = connect(KEY_A, undefined, token);
        await waitFor(() => first.got.hello);
        const second = connect(KEY_B, undefined, token);
        await waitFor(() => second.got.codes.length);
        expect(second.got.hello).toBeNull();
        expect(db.ownerOf(hashKeyOf(KEY_A))).toBe(BHANU);
        expect(db.ownerOf(hashKeyOf(KEY_B))).toBeUndefined();
      });

      it("doesn't pair with an expired invite, a made-up one, or after the person was revoked", async () => {
        await relay.invite(BHANU, ADMIN);
        const token = tokenIn(slack.texts().at(-1)!);
        expect(db.redeemInvite("x".repeat(32), "h1")).toEqual({ ok: false, reason: "unknown" });
        now += INVITE_TTL_MS + 1;
        expect(db.redeemInvite(token, "h1")).toEqual({ ok: false, reason: "expired" });
        now -= INVITE_TTL_MS + 1;
        db.revoke(BHANU);
        expect(db.redeemInvite(token, "h1")).toEqual({ ok: false, reason: "unknown" });
        // Allowed again (without a new invite): the old token stays dead.
        db.allow(BHANU);
        const w = connect(KEY_A, undefined, token);
        await waitFor(() => w.got.codes.length);
        expect(w.got.hello).toBeNull();
      });

      it("a second invite (a double click, a resend) keeps the first link working until one of them is used", async () => {
        await relay.invite(BHANU, ADMIN);
        const first = tokenIn(slack.texts().at(-1)!);
        expect(await relay.invite(BHANU, ADMIN)).toMatchObject({ sent: true, alreadyAllowed: true });
        const second = tokenIn(slack.texts().at(-1)!);
        expect(second).not.toBe(first);
        expect(db.pendingInvites()).toEqual([
          { user: BHANU, expiresAt: now + INVITE_TTL_MS, actor: ADMIN },
          { user: BHANU, expiresAt: now + INVITE_TTL_MS, actor: ADMIN },
        ]);
        // Either link works; once one is used, the other is gone and the used one says so.
        expect(db.redeemInvite(first, "h1")).toEqual({ ok: true, user: BHANU, actor: ADMIN, replaced: false });
        expect(db.redeemInvite(second, "h2")).toEqual({ ok: false, reason: "unknown" });
        expect(db.redeemInvite(first, "h3")).toEqual({ ok: false, reason: "used" });
        expect(db.pendingInvites()).toEqual([]);
      });

      it("a new invite clears out only expired ones, and the pending list never shows a token", async () => {
        await relay.invite(BHANU, ADMIN);
        const old = tokenIn(slack.texts().at(-1)!);
        now += INVITE_TTL_MS + 1;
        await relay.invite(PRIYA, ADMIN);
        expect(db.pendingInvites()).toEqual([{ user: PRIYA, expiresAt: now + INVITE_TTL_MS, actor: ADMIN }]);
        expect(db.redeemInvite(old, "h1")).toEqual({ ok: false, reason: "unknown" });
        expect(JSON.stringify(db.pendingInvites())).not.toContain(tokenIn(slack.texts().at(-1)!));
      });

      it("says when the person was already allowed and already has a machine paired", async () => {
        await pairPriya();
        expect(await relay.invite(PRIYA, ADMIN)).toEqual({ sent: true, alreadyAllowed: true, paired: true });
        // Already allowed: no second "allow" in the audit log, just the invite.
        expect(db.auditLog().filter((a) => a.target === PRIYA && a.action === "allow")).toEqual([]);
      });

      it("pairing by invite replaces the person's old machine, as a code does", async () => {
        const old = await pairPriya(KEY_A);
        await relay.invite(PRIYA, ADMIN);
        const w = connect(KEY_B, undefined, tokenIn(slack.texts().at(-1)!));
        await waitFor(() => w.got.hello);
        await waitFor(() => old.got.fatal);
        expect(db.ownerOf(hashKeyOf(KEY_B))).toBe(PRIYA);
        expect(db.ownerOf(hashKeyOf(KEY_A))).toBeUndefined();
      });

      it("a relay.db from before invites recorded their issuer gains the column, and its invites still work", async () => {
        const file = path.join(mkdtempSync(path.join(os.tmpdir(), "relay-db-")), "relay.db");
        const { DatabaseSync } = await import("node:sqlite");
        const before = new DatabaseSync(file);
        before.exec(`CREATE TABLE allowed (user TEXT PRIMARY KEY, addedAt INTEGER NOT NULL);`);
        before.exec(`CREATE TABLE invites (tokenHash TEXT PRIMARY KEY, user TEXT NOT NULL, expiresAt INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);`);
        before.prepare(`INSERT INTO allowed (user, addedAt) VALUES (?, ?)`).run(BHANU, now);
        before.prepare(`INSERT INTO invites (tokenHash, user, expiresAt) VALUES (?, ?, ?)`).run(hashKeyOf("t".repeat(32)), BHANU, now + 1000);
        before.close();
        const upgraded = new RelayDb(file, () => now);
        expect(upgraded.redeemInvite("t".repeat(32), "h1")).toEqual({ ok: true, user: BHANU, actor: null, replaced: false });
        expect(upgraded.createInvite(BHANU, ADMIN).token).toMatch(/^[\w-]{32}$/);
        upgraded.close();
        // Opening it again doesn't try to add the column twice.
        new RelayDb(file, () => now).close();
      });

      it("says so when the invite DM can't be sent; they're still allowed", async () => {
        const failing = new Relay({
          db,
          slack: {
            ...slack,
            call: async () => Promise.reject(Object.assign(new Error("channel_not_found"), { data: { error: "channel_not_found" } })),
          } as never,
          botUserId: BOT,
          adminId: ADMIN,
          quietMs: 20,
          guideUrl: "g",
        });
        const r = await failing.invite(BHANU, ADMIN);
        expect(r).toMatchObject({ sent: false, error: "channel_not_found", alreadyAllowed: false, paired: false });
        // The text it would have sent comes back for the admin to send, and its token works.
        const token = tokenIn(r.text!);
        expect(r.text).toContain(`--invite ${token}`);
        expect(db.redeemInvite(token, "h1")).toMatchObject({ ok: true, user: BHANU });
        expect(db.isAllowed(BHANU)).toBe(true);
        await failing.stop();
      });
    });

    it("rate-limits pairing attempts from one address", async () => {
      const workers = Array.from({ length: 6 }, (_, i) => connect(String(i).repeat(40)));
      await waitFor(() => workers.filter((w) => w.got.codes.length).length === 5);
      await new Promise((r) => setTimeout(r, 100));
      expect(workers.filter((w) => w.got.codes.length)).toHaveLength(5);
      expect(db.pendingCodes()).toBe(5);
    });

    it("gives a reconnecting key its live code back, without counting an attempt", async () => {
      const w = connect(KEY_A);
      await waitFor(() => w.got.codes.length);
      for (let i = 0; i < 6; i++) {
        const again = connect(KEY_A);
        await waitFor(() => again.got.codes.length);
        expect(again.got.codes[0]).toBe(w.got.codes[0]);
        again.client.stop();
      }
      // Other people can still pair from the same address: the reconnects used none of the 5 attempts.
      const other = connect(KEY_B);
      await waitFor(() => other.got.codes.length);
      expect(other.got.codes[0]).not.toBe(w.got.codes[0]);
    });

    it("unpair disconnects the worker for good", async () => {
      const w = await pairPriya();
      await dm(PRIYA, DM_PRIYA, "unpair");
      await waitFor(() => w.got.fatal);
      expect(w.got.fatal).toContain("unpaired or revoked");
      expect(db.hasKey(PRIYA)).toBe(false);
    });

    it("a second connection with the same key replaces the first", async () => {
      const first = await pairPriya();
      const second = connect(KEY_A);
      await waitFor(() => second.got.hello && first.got.fatal);
      expect(first.got.fatal).toContain("another worker connected");
    });

    it("a connection with a different key taking over (a re-pair racing a reconnect) isn't logged as the same key", async () => {
      const first = await pairPriya(KEY_A);
      first.client.stop();
      await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
      // The relay reads names again after an hour: hold that lookup, so the old key's reconnect
      // waits in the middle of connecting.
      now += 61 * 60_000;
      const realCall = slack.call.bind(slack);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let holding = true;
      slack.call = async (method, args) => {
        if (method === "users.info" && holding) {
          holding = false;
          await held;
        }
        return realCall(method, args);
      };
      const k1 = rawWorker(KEY_A, { "cf-connecting-ip": "203.0.113.1" });
      await waitFor(() => !holding);
      // Meanwhile Priya pairs a new machine by invite; nothing is connected yet to mark as closing.
      const { token } = db.createInvite(PRIYA, ADMIN);
      const k2 = rawWorker(KEY_B, { "cf-connecting-ip": "203.0.113.2", [INVITE_HEADER]: token });
      await waitFor(() => k2.got.messages.some((m) => m.type === "hello"));
      // The old key's connection now finishes: its key was replaced meanwhile, so it's refused and
      // the new key's connection stays. (Before: it took over from the new machine.)
      release();
      await waitFor(() => k1.got.closed);
      expect(k1.got.closed!.code).toBe(CLOSE.revoked);
      expect(k2.got.closed).toBeNull();
      expect(relay.adminView().connected).toEqual([{ owner: PRIYA, unacked: 0, oldestUnackedAt: null, unackedRequests: [] }]);
      // The new machine is theirs: no "unpaired" or "revoked" DM about the old key.
      const told = slack
        .of("chat.postMessage")
        .filter((c) => c.args.channel === PRIYA)
        .map((c) => String(c.args.text));
      expect(told).not.toContain(relayLines.closedUnpaired(ADMIN));
      expect(told).not.toContain(relayLines.closedRevoked(ADMIN));
      // Never logged or audited as "the same key from another address", which it isn't.
      expect(securityLog.some((l) => l.startsWith("security connection_replaced"))).toBe(false);
      expect(db.auditLog().filter((a) => a.action === "replaced")).toEqual([]);
      k2.ws.close();
    });

    it("revoke takes effect on the next call, and the person is told why", async () => {
      const w = await pairPriya();
      db.revoke(PRIYA);
      await expect(w.client.call("users.info", { user: PRIYA })).rejects.toThrow();
      await waitFor(() => w.got.fatal);
      await waitFor(() => dmsTo(PRIYA).includes(relayLines.closedRevoked(ADMIN)));
    });

    /** DMs the bot sent straight to a person (by their member ID). */
    const dmsTo = (user: string) => slack.texts().filter((_, i) => slack.of("chat.postMessage")[i]!.args.channel === user);

    describe("confirming a code", () => {
      it("pairs nothing until Confirm, and shows the machine's address, version and when its code was made", async () => {
        db.allow(PRIYA);
        const w = rawWorker(KEY_A, { "cf-connecting-ip": "203.0.113.7", [VERSION_HEADER]: "9.8.7" });
        await waitFor(() => w.got.messages.length);
        const code = w.got.messages[0]!.code!;
        await dm(PRIYA, DM_PRIYA, `pair ${code}`);
        // The old relay paired here, on the DM alone.
        expect(db.hasKey(PRIYA)).toBe(false);
        const { post } = pairAsk(DM_PRIYA);
        expect(post.args.text).toContain(`code \`${code}\``);
        expect(post.args.text).toContain("IP address: 203.0.113.7");
        expect(post.args.text).toContain("version: 9.8.7");
        expect(post.args.text).toContain(`<!date^${Math.floor(now / 1000)}^`);
        expect(post.args.text).toContain(`tell <@${ADMIN}>`);
        expect(blockProblems(post.args.blocks)).toEqual([]);
        await answerPair(DM_PRIYA, PRIYA);
        await waitFor(() => w.got.messages.some((m) => m.type === "hello"));
        expect(db.ownerOf(hashKeyOf(KEY_A))).toBe(PRIYA);
        // The buttons go, and the confirmation says what happened.
        expect(slack.of("chat.update").at(-1)!.args).toMatchObject({ channel: DM_PRIYA, text: relayLines.pairAskConfirmed });
        expect(slack.texts().at(-1)).toBe(relayLines.paired);
        expect(db.auditLog()[0]).toMatchObject({ action: "pair", target: PRIYA, actor: PRIYA, detail: "by code; from 203.0.113.7" });
        expect(securityLog).toContain(`security pair_asked user=${PRIYA} ip=203.0.113.7`);
        w.ws.close();
      });

      it("only the person who sent the code can confirm it", async () => {
        db.allow(PRIYA);
        db.allow(BHANU);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        await dm(PRIYA, DM_PRIYA, `pair ${w.got.codes[0]}`);
        await answerPair(DM_PRIYA, BHANU);
        expect(slack.of("chat.postEphemeral").at(-1)!.args).toMatchObject({ user: BHANU, text: WIDGET_NOT_YOURS });
        expect(db.hasKey(PRIYA)).toBe(false);
        expect(db.hasKey(BHANU)).toBe(false);
        // Priya can still confirm it.
        await answerPair(DM_PRIYA, PRIYA);
        await waitFor(() => w.got.hello);
        expect(w.got.hello!.owner.id).toBe(PRIYA);
      });

      it("a code sent twice: Confirm on one retires the other, so its Cancel can't claim nothing was paired", async () => {
        db.allow(PRIYA);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        const code = w.got.codes[0]!;
        await dm(PRIYA, DM_PRIYA, `pair ${code}`);
        const first = pairAsk(DM_PRIYA);
        await dm(PRIYA, DM_PRIYA, `pair ${code}`);
        const second = pairAsk(DM_PRIYA);
        expect(second.confirm.value).not.toBe(first.confirm.value);
        await relay.onWidgetClick({ actionId: first.confirm.action_id, value: first.confirm.value, userId: PRIYA, channel: DM_PRIYA });
        await waitFor(() => w.got.hello);
        // Both confirmations lost their buttons with the first answer.
        const confirmed = slack.of("chat.update").filter((c) => c.args.channel === DM_PRIYA && c.args.text === relayLines.pairAskConfirmed);
        expect(new Set(confirmed.map((c) => c.args.ts)).size).toBe(2);
        // Before: this Cancel said "that machine isn't paired with you" while it stayed paired.
        await relay.onWidgetClick({ actionId: second.cancel.action_id, value: second.cancel.value, userId: PRIYA, channel: DM_PRIYA });
        expect(slack.of("chat.update").map((c) => c.args.text)).not.toContain(relayLines.pairAskCancelled(ADMIN));
        expect(securityLog.some((l) => l.startsWith("security pair_cancelled"))).toBe(false);
        expect(db.hasKey(PRIYA)).toBe(true);
        expect(w.got.fatal).toBeNull();
      });

      it("Cancel kills the code: nothing is paired, and the machine that asked gets a new code", async () => {
        db.allow(PRIYA);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        const code = w.got.codes[0]!;
        await dm(PRIYA, DM_PRIYA, `pair ${code}`);
        await answerPair(DM_PRIYA, PRIYA, "cancel");
        expect(db.hasKey(PRIYA)).toBe(false);
        expect(db.peekCode(code)).toEqual({ ok: false, reason: "unknown" });
        expect(slack.of("chat.update").at(-1)!.args.text).toBe(relayLines.pairAskCancelled(ADMIN));
        expect(slack.of("chat.update").at(-1)!.args.blocks).toHaveLength(1);
        expect(securityLog.some((l) => /^security pair_cancelled user=U0000001 ip=(::ffff:)?127\.0\.0\.1$/.test(l))).toBe(true);
        await waitFor(() => w.got.codes.length === 2, 5000);
        expect(w.got.codes[1]).not.toBe(code);
        // The old code doesn't work in a new DM either, and a second click does nothing.
        await dm(PRIYA, DM_PRIYA, `pair ${code}`);
        expect(slack.texts().at(-1)).toBe(relayLines.badCode);
        expect(w.got.hello).toBeNull();
      });

      it("lapses with its code: a late Confirm pairs nothing, and the sweep retires the buttons", async () => {
        db.allow(PRIYA);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        await dm(PRIYA, DM_PRIYA, `pair ${w.got.codes[0]}`);
        now += CODE_TTL_MS + 1;
        await answerPair(DM_PRIYA, PRIYA);
        expect(db.hasKey(PRIYA)).toBe(false);
        expect(slack.of("chat.update").at(-1)!.args.text).toBe(relayLines.pairAskExpired);
        // An ask nobody answers is retired by the sweep.
        now -= CODE_TTL_MS + 1;
        await dm(PRIYA, DM_PRIYA, `pair ${w.got.codes[0]}`);
        const updates = slack.of("chat.update").length;
        now += CODE_TTL_MS + 1;
        await relay.sweep();
        expect(slack.of("chat.update")).toHaveLength(updates + 1);
        expect(slack.of("chat.update").at(-1)!.args.text).toBe(relayLines.pairAskExpired);
        await answerPair(DM_PRIYA, PRIYA);
        expect(slack.of("chat.postEphemeral").at(-1)!.args.text).toBe(relayLines.pairAskExpired);
        expect(db.hasKey(PRIYA)).toBe(false);
      });

      it("a double click pairs once", async () => {
        db.allow(PRIYA);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        await dm(PRIYA, DM_PRIYA, `pair ${w.got.codes[0]}`);
        await Promise.all([answerPair(DM_PRIYA, PRIYA), answerPair(DM_PRIYA, PRIYA)]);
        await waitFor(() => w.got.hello);
        expect(db.auditLog().filter((a) => a.action === "pair")).toHaveLength(1);
        expect(slack.texts().filter((t) => t === relayLines.paired)).toHaveLength(1);
        expect(slack.of("chat.update").filter((u) => u.args.text === relayLines.badCode)).toEqual([]);
      });

      it("refuses at Confirm someone revoked after sending the code", async () => {
        db.allow(PRIYA);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        await dm(PRIYA, DM_PRIYA, `pair ${w.got.codes[0]}`);
        db.revoke(PRIYA);
        await answerPair(DM_PRIYA, PRIYA);
        expect(db.hasKey(PRIYA)).toBe(false);
        expect(slack.of("chat.update").at(-1)!.args.text).toBe(relayLines.notAllowed(ADMIN));
      });

      it("refuses as not allowed, not as a bad code, when pairing itself finds them revoked (another process)", async () => {
        db.allow(PRIYA);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        await dm(PRIYA, DM_PRIYA, `pair ${w.got.codes[0]}`);
        // `relay revoke` in another process, landing after the relay's own check: redeem re-checks under its lock.
        const redeem = vi.spyOn(db, "redeem").mockReturnValueOnce({ ok: false, reason: "not allowed" });
        await answerPair(DM_PRIYA, PRIYA);
        redeem.mockRestore();
        expect(db.hasKey(PRIYA)).toBe(false);
        expect(slack.of("chat.update").at(-1)!.args.text).toBe(relayLines.notAllowed(ADMIN));
      });

      it("two people DM one code: the first Confirm pairs it with them, and the other is told it went elsewhere", async () => {
        db.allow(PRIYA);
        db.allow(BHANU);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        const code = w.got.codes[0]!;
        await dm(PRIYA, DM_PRIYA, `pair ${code}`);
        await dm(BHANU, DM_BHANU, `pair ${code}`);
        const priyas = pairAsk(DM_PRIYA);
        await answerPair(DM_BHANU, BHANU);
        await waitFor(() => w.got.hello);
        expect(db.ownerOf(hashKeyOf(KEY_A))).toBe(BHANU);
        // Before: Priya's confirmation said "Confirmed. Pairing that machine with you."
        const toPriya = slack.of("chat.update").filter((c) => c.args.channel === DM_PRIYA);
        expect(toPriya.map((c) => [c.args.text, c.args.blocks.length])).toEqual([[relayLines.pairAskTakenByOther(ADMIN), 1]]);
        // Her buttons are gone: a late Confirm pairs nothing.
        await relay.onWidgetClick({ actionId: priyas.confirm.action_id, value: priyas.confirm.value, userId: PRIYA, channel: DM_PRIYA });
        expect(db.hasKey(PRIYA)).toBe(false);
      });

      it("two people DM one code: one Cancel doesn't kill the other's pairing", async () => {
        db.allow(PRIYA);
        db.allow(BHANU);
        const w = connect(KEY_A);
        await waitFor(() => w.got.codes.length);
        const code = w.got.codes[0]!;
        await dm(PRIYA, DM_PRIYA, `pair ${code}`);
        await dm(BHANU, DM_BHANU, `pair ${code}`);
        await answerPair(DM_BHANU, BHANU, "cancel");
        expect(slack.of("chat.update").at(-1)!.args).toMatchObject({ channel: DM_BHANU, text: relayLines.pairAskCancelled(ADMIN) });
        // Before: the code was dropped and Priya's machine sent away with a new code.
        expect(slack.of("chat.update").filter((c) => c.args.channel === DM_PRIYA)).toEqual([]);
        expect(db.peekCode(code).ok).toBe(true);
        await answerPair(DM_PRIYA, PRIYA);
        await waitFor(() => w.got.hello);
        expect(w.got.hello!.owner.id).toBe(PRIYA);
        expect(w.got.codes).toEqual([code]);
        // On her own, a Cancel still drops the code.
        const w2 = connect(KEY_B);
        await waitFor(() => w2.got.codes.length);
        await dm(BHANU, DM_BHANU, `pair ${w2.got.codes[0]}`);
        await answerPair(DM_BHANU, BHANU, "cancel");
        expect(db.peekCode(w2.got.codes[0]!)).toEqual({ ok: false, reason: "unknown" });
      });

      it("a machine that reconnects while Confirm is still updating Slack keeps its new connection", async () => {
        db.allow(PRIYA);
        const old = rawWorker(KEY_A);
        await waitFor(() => old.got.messages.length);
        await dm(PRIYA, DM_PRIYA, `pair ${old.got.messages[0]!.code}`);
        // Slack is slow to update the confirmation.
        const realCall = slack.call.bind(slack);
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        slack.call = async (method, args) => {
          if (method === "chat.update") await held;
          return realCall(method, args);
        };
        const click = answerPair(DM_PRIYA, PRIYA);
        await waitFor(() => db.ownerOf(hashKeyOf(KEY_A)) === PRIYA);
        // Meanwhile the machine's socket died on its side (the relay still has it open), and it reconnects.
        const fresh = rawWorker(KEY_A);
        await waitFor(() => fresh.got.messages.some((m) => m.type === "hello"));
        release();
        await click;
        await new Promise((r) => setTimeout(r, 50));
        // Before: the stale pairing socket took over, and the live one was closed as replaced (4002),
        // which stops a worker for at least 5 minutes.
        expect(fresh.got.closed).toBeNull();
        expect(old.got.messages.some((m) => m.type === "hello")).toBe(false);
        await waitFor(() => old.got.closed);
        expect(securityLog.some((l) => l.startsWith("security connection_replaced"))).toBe(false);
        fresh.ws.close();
      });

      it("forgets the machine that asked for a code once the code is gone, and not before", async () => {
        db.allow(PRIYA);
        const w = rawWorker(KEY_A, { "cf-connecting-ip": "203.0.113.9" });
        await waitFor(() => w.got.messages.length);
        const code = w.got.messages[0]!.code!;
        w.ws.close();
        await waitFor(() => w.got.closed);
        // The code is still live: its machine's address is kept for the confirmation.
        await relay.sweep();
        await dm(PRIYA, DM_PRIYA, `pair ${code}`);
        expect(pairAsk(DM_PRIYA).post.args.text).toContain("IP address: 203.0.113.9");
        // Once the code has expired, the sweep forgets it. Before: kept for good, one entry for
        // every pairing socket anyone opened.
        now += CODE_TTL_MS + 1;
        await relay.sweep();
        const again = db.createCode(hashKeyOf(KEY_A));
        await dm(PRIYA, DM_PRIYA, `pair ${again.code}`);
        expect(pairAsk(DM_PRIYA).post.args.text).toContain("IP address: unknown");
      });

      it("never shows a CF-Connecting-IP header that isn't an address", async () => {
        db.allow(PRIYA);
        const w = rawWorker(KEY_A, { "cf-connecting-ip": "<!here> call 555" });
        await waitFor(() => w.got.messages.length);
        await dm(PRIYA, DM_PRIYA, `pair ${w.got.messages[0]!.code}`);
        const text = String(pairAsk(DM_PRIYA).post.args.text);
        expect(text).not.toContain("<!here>");
        expect(text).toMatch(/IP address: (::ffff:)?127\.0\.0\.1/);
        w.ws.close();
      });
    });

    describe("telling people their pairing or connection was replaced", () => {
      it("a re-pair by code while the old machine is offline is still recorded as replacing it, and the person is told", async () => {
        const old = await pairPriya(KEY_A);
        old.client.stop();
        await waitFor(() => !db.roster().find((r) => r.user === PRIYA)!.online);
        const w = rawWorker(KEY_B, { "cf-connecting-ip": "198.51.100.9" });
        await waitFor(() => w.got.messages.length);
        await pairWith(PRIYA, DM_PRIYA, w.got.messages[0]!.code!);
        await waitFor(() => w.got.messages.some((m) => m.type === "hello"));
        // The old relay looked only at live connections, so this read as a plain pair.
        expect(db.auditLog()[0]).toMatchObject({ action: "pair", actor: PRIYA, detail: "by code; from 198.51.100.9; replaced the machine paired before" });
        const alert = dmsTo(PRIYA).find((t) => t.startsWith("A different machine was just paired"));
        expect(alert).toContain("by code, from IP address 198.51.100.9");
        expect(alert).toContain(`tell <@${ADMIN}> and DM me \`unpair\``);
        w.ws.close();
      });

      it("a re-pair by invite names the invite's issuer, closes the old machine, and tells the person", async () => {
        const old = await pairPriya(KEY_A);
        await relay.invite(PRIYA, BHANU);
        const token = /--invite ([\w-]+)/.exec(slack.texts().at(-1)!)![1]!;
        const w = rawWorker(KEY_B, { "cf-connecting-ip": "2001:db8::5", [INVITE_HEADER]: token });
        await waitFor(() => w.got.messages.some((m) => m.type === "hello"));
        await waitFor(() => old.got.fatal);
        expect(db.auditLog()[0]).toMatchObject({
          action: "pair",
          target: PRIYA,
          actor: BHANU,
          detail: "by invite; from 2001:db8::5; replaced the machine paired before",
        });
        expect(dmsTo(PRIYA).some((t) => t.includes("by invite, from IP address 2001:db8::5"))).toBe(true);
        w.ws.close();
      });

      it("a first pairing, or the same machine pairing again, isn't called a replacement", async () => {
        await pairPriya(KEY_A);
        expect(db.auditLog()[0]!.detail).not.toContain("replaced");
        expect(dmsTo(PRIYA).filter((t) => t.startsWith("A different machine"))).toEqual([]);
      });

      it("another machine connecting with the same key is audited and the person told, once a day per address; a reconnect isn't", async () => {
        db.allow(PRIYA);
        const first = rawWorker(KEY_A, { "cf-connecting-ip": "203.0.113.1" });
        await waitFor(() => first.got.messages.length);
        await pairWith(PRIYA, DM_PRIYA, first.got.messages[0]!.code!);
        await waitFor(() => first.got.messages.some((m) => m.type === "hello"));
        const audits = db.auditLog().length;
        // The same address again (e.g. after sleep): nothing to tell.
        const again = rawWorker(KEY_A, { "cf-connecting-ip": "203.0.113.1" });
        await waitFor(() => first.got.closed && again.got.messages.length);
        expect(first.got.closed!.code).toBe(CLOSE.replaced);
        expect(db.auditLog()).toHaveLength(audits);
        // Still logged, as the only record of a takeover from the same address.
        expect(securityLog).toContain(`security connection_replaced user=${PRIYA} ip=203.0.113.1 previous_ip=203.0.113.1`);
        // Another address: audited and told.
        const other = rawWorker(KEY_A, { "cf-connecting-ip": "198.51.100.2" });
        await waitFor(() => again.got.closed && other.got.messages.length);
        expect(db.auditLog()[0]).toMatchObject({
          action: "replaced",
          target: PRIYA,
          actor: "same key",
          detail: "a connection from 198.51.100.2 replaced one from 203.0.113.1",
        });
        await waitFor(() => dmsTo(PRIYA).some((t) => t.startsWith("Another machine connected")));
        const alert = dmsTo(PRIYA).find((t) => t.startsWith("Another machine connected"))!;
        expect(alert).toContain("from IP address 198.51.100.2");
        expect(alert).toContain("the one on 203.0.113.1 was disconnected");
        // Back and forth with the same new address the same day: audited, but told once.
        const back = rawWorker(KEY_A, { "cf-connecting-ip": "203.0.113.1" });
        await waitFor(() => other.got.closed && back.got.messages.length);
        const third = rawWorker(KEY_A, { "cf-connecting-ip": "198.51.100.2" });
        await waitFor(() => back.got.closed && third.got.messages.length);
        await new Promise((r) => setTimeout(r, 30));
        expect(dmsTo(PRIYA).filter((t) => t.includes("from IP address 198.51.100.2"))).toHaveLength(1);
        third.ws.close();
      });

      it("a new address replacing a connection that had already died (a network change) is audited, not told", async () => {
        db.allow(PRIYA);
        const first = rawWorker(KEY_A, { "cf-connecting-ip": "203.0.113.1" });
        await waitFor(() => first.got.messages.length);
        await pairWith(PRIYA, DM_PRIYA, first.got.messages[0]!.code!);
        await waitFor(() => first.got.messages.some((m) => m.type === "hello"));
        // The laptop's old connection is gone (it reads nothing more), but the relay hasn't noticed.
        const socket = (first.ws as unknown as { _socket: import("node:net").Socket })._socket;
        socket.pause();
        const moved = rawWorker(KEY_A, { "cf-connecting-ip": "198.51.100.2" });
        await waitFor(() => moved.got.messages.some((m) => m.type === "hello"));
        expect(db.auditLog()[0]).toMatchObject({ action: "replaced", detail: "a connection from 198.51.100.2 replaced one from 203.0.113.1" });
        socket.destroy();
        await new Promise((r) => setTimeout(r, 100));
        // Before: "Another machine connected with your key …", for a laptop that only changed network.
        expect(dmsTo(PRIYA).filter((t) => t.startsWith("Another machine connected"))).toEqual([]);
        moved.ws.close();
      });
    });

    describe("telling people why their worker was disconnected", () => {
      it("a paired worker too old for the relay: the person is told to update, once a day", async () => {
        await pairPriya(KEY_A);
        const old = rawWorker(KEY_A, { [PROTOCOL_HEADER]: String(PROTOCOL.accepts - 1) });
        await waitFor(() => old.got.closed);
        expect(old.got.closed!.code).toBe(CLOSE.outdated);
        await waitFor(() => dmsTo(PRIYA).includes(relayLines.closedOutdated("https://guide")));
        const again = rawWorker(KEY_A, { [PROTOCOL_HEADER]: String(PROTOCOL.accepts - 1) });
        await waitFor(() => again.got.closed);
        await new Promise((r) => setTimeout(r, 30));
        expect(dmsTo(PRIYA).filter((t) => t === relayLines.closedOutdated("https://guide"))).toHaveLength(1);
        // An unpaired key has nobody to tell.
        const stranger = rawWorker(KEY_B, { [PROTOCOL_HEADER]: String(PROTOCOL.accepts - 1) });
        await waitFor(() => stranger.got.closed);
        expect(dmsTo(BHANU)).toEqual([]);
      });

      it("revoked from the admin page: told why; unpaired by themselves: only the usual reply", async () => {
        const w = await pairPriya();
        await dm(PRIYA, DM_PRIYA, "unpair");
        await waitFor(() => w.got.fatal);
        expect(slack.texts().at(-1)).toBe(relayLines.unpaired);
        expect(dmsTo(PRIYA).filter((t) => t === relayLines.closedRevoked(ADMIN) || t === relayLines.closedUnpaired(ADMIN))).toEqual([]);
        const again = await pairPriya(KEY_B);
        await relay.revoke(PRIYA, "admin page");
        await waitFor(() => again.got.fatal);
        await waitFor(() => dmsTo(PRIYA).includes(relayLines.closedRevoked(ADMIN)));
      });

      it("pairing removed outside the running relay while still allowed: told it was unpaired, not removed", async () => {
        const w = await pairPriya();
        // The command line's revoke, then allow again: the key is gone but they're on the list.
        db.revoke(PRIYA);
        db.allow(PRIYA);
        await expect(w.client.call("users.info", { user: PRIYA })).rejects.toThrow();
        await waitFor(() => w.got.fatal);
        await waitFor(() => dmsTo(PRIYA).includes(relayLines.closedUnpaired(ADMIN)));
        expect(dmsTo(PRIYA)).not.toContain(relayLines.closedRevoked(ADMIN));
      });

      it("revoked while connected: told once, though the closing worker may still send", async () => {
        const w = await pairPriya();
        expect(await relay.revoke(PRIYA, "admin page")).toEqual({ removed: true, told: true });
        await waitFor(() => w.got.fatal);
        await relay.sweep();
        relay.ping();
        await new Promise((r) => setTimeout(r, 30));
        expect(dmsTo(PRIYA).filter((t) => t === relayLines.closedRevoked(ADMIN) || t === relayLines.removedOffline(ADMIN))).toEqual([
          relayLines.closedRevoked(ADMIN),
        ]);
      });

      it("revoked while offline: told they were removed; never paired: no DM (told null); a failed DM: told false", async () => {
        const w = await pairPriya();
        w.client.stop();
        await waitFor(() => !relay.adminView().connected.length);
        expect(await relay.revoke(PRIYA, "admin page")).toEqual({ removed: true, told: true });
        expect(dmsTo(PRIYA)).toContain(relayLines.removedOffline(ADMIN));
        expect(relayLines.removedOffline(ADMIN)).not.toMatch(/disconnected/);
        // Only allowed (or invited): nothing ever ran for them, so nothing to tell.
        db.allow(BHANU);
        db.createInvite(BHANU, "admin");
        const before = slack.of("chat.postMessage").length;
        expect(await relay.revoke(BHANU, "admin page")).toEqual({ removed: true, told: null });
        expect(slack.of("chat.postMessage")).toHaveLength(before);
        expect(await relay.revoke(BHANU, "admin page")).toEqual({ removed: false, told: null });
        // Slack refuses the DM: the page can say they weren't told.
        const again = await pairPriya(KEY_B);
        again.client.stop();
        await waitFor(() => !relay.adminView().connected.length);
        const real = slack.call.bind(slack);
        slack.call = (method, args) =>
          method === "chat.postMessage" ? Promise.reject(Object.assign(new Error("cannot_dm_bot"), { data: { error: "cannot_dm_bot" } })) : real(method, args);
        expect(await relay.revoke(PRIYA, "admin page")).toEqual({ removed: true, told: false });
      });

      it("unpaired from the admin page: stays on the list, their worker is closed and told; nothing paired is a no", async () => {
        const w = await pairPriya();
        expect(await relay.unpair(PRIYA, "admin page")).toEqual({ unpaired: true, told: true });
        await waitFor(() => w.got.fatal);
        expect(db.isAllowed(PRIYA)).toBe(true);
        expect(db.hasKey(PRIYA)).toBe(false);
        expect(db.auditLog(1)[0]).toMatchObject({ action: "unpair", target: PRIYA, actor: "admin page" });
        expect(dmsTo(PRIYA).filter((t) => t === relayLines.closedUnpaired(ADMIN))).toHaveLength(1);
        expect(db.roster().find((r) => r.user === PRIYA)?.closeReason).toBe("unpaired by the admin");
        expect(await relay.unpair(PRIYA, "admin page")).toEqual({ unpaired: false, told: null });
        // Offline: told the pairing was removed, not that it "was disconnected".
        const again = await pairPriya(KEY_B);
        again.client.stop();
        await waitFor(() => !relay.adminView().connected.length);
        expect(await relay.unpair(PRIYA, "admin page")).toEqual({ unpaired: true, told: true });
        expect(dmsTo(PRIYA).at(-1)).toBe(relayLines.unpairedOffline(ADMIN));
        expect(relayLines.unpairedOffline(ADMIN)).not.toMatch(/disconnected/);
      });

      it("unpair on someone invited but never paired changes nothing: the invite stays, nothing is audited", async () => {
        db.allow(BHANU, "admin");
        db.createInvite(BHANU, "admin");
        const audited = db.auditLog().length;
        expect(await relay.unpair(BHANU, "admin page")).toEqual({ unpaired: false, told: null });
        expect(db.pendingInvites().map((i) => i.user)).toEqual([BHANU]);
        expect(db.auditLog()).toHaveLength(audited);
      });
    });

    describe("open invites", () => {
      const tokenOf = () =>
        /--invite ([\w-]+)/.exec(
          slack
            .texts()
            .filter((t) => t.includes("--invite"))
            .at(-1)!,
        )![1]!;

      it("are cancelled when the person pairs by code instead", async () => {
        await relay.invite(PRIYA, ADMIN);
        const token = tokenOf();
        await pairPriya();
        expect(db.redeemInvite(token, "h1")).toEqual({ ok: false, reason: "unknown" });
      });

      it("are cancelled when the person unpairs", async () => {
        await pairPriya();
        await relay.invite(PRIYA, ADMIN);
        const token = tokenOf();
        await dm(PRIYA, DM_PRIYA, "unpair");
        expect(db.redeemInvite(token, "h1")).toEqual({ ok: false, reason: "unknown" });
      });

      it("last 24 hours", async () => {
        await relay.invite(BHANU, ADMIN);
        const token = tokenOf();
        now += 24 * 3600_000 + 1;
        expect(db.redeemInvite(token, "h1")).toEqual({ ok: false, reason: "expired" });
      });
    });
  });

  describe("routing", () => {
    it("sends a person's DM batch only to their own worker, and reacts", async () => {
      const w = await pairPriya();
      await dm(PRIYA, DM_PRIYA, "check the footer.");
      await waitFor(() => w.got.requests.length === 1);
      expect(w.got.requests[0]).toMatchObject({ trigger: "dm", messages: [{ user: PRIYA, text: "check the footer." }] });
      expect(slack.of("reactions.add")).toHaveLength(1);
      expect(["eyes", "saluting_face", "ok_hand", "writing_hand", "handshake"]).toContain(slack.of("reactions.add")[0]!.args.name);
    });

    it("drops an event Slack delivers twice, but keeps an edit of the same message", async () => {
      const w = await pairPriya();
      const msg = { channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> check the build.`, ts: "1700000200.000001" };
      await relay.onSlackMessage(msg, "Ev01");
      await relay.onSlackMessage({ ...msg }, "Ev01"); // Slack's retry of the same event
      await waitFor(() => w.got.requests.length === 1);
      await new Promise((r) => setTimeout(r, 60));
      expect(w.got.requests).toHaveLength(1);
      expect(w.got.requests[0]!.messages.map((m) => m.text)).toEqual([`<@${BOT}> check the build.`]);
      expect(slack.of("reactions.add")).toHaveLength(1);

      // A different event about the same message (a tag added by editing) still counts.
      await relay.onSlackMessage(
        {
          channel: CHAN,
          channel_type: "channel",
          subtype: "message_changed",
          message: { user: PRIYA, text: `<@${BOT}> also lint.`, ts: "1700000200.000002", edited: { user: PRIYA } },
          previous_message: { user: PRIYA, text: "also lint.", ts: "1700000200.000002" },
          ts: ts(),
        },
        "Ev02",
      );
      await waitFor(() => w.got.requests.length === 2);
    });

    it("reacts after a short pause, and falls back to :+1: when Slacko's emoji isn't in the workspace", async () => {
      const logs: string[] = [];
      const slow = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "https://guide",
        now: () => now,
        log: (m) => void logs.push(m),
        signatureEmoji: "cookie",
        reactionDelayMs: () => 60,
      });
      await pairPriya();
      await slow.onSlackMessage({ channel: DM_PRIYA, channel_type: "im", user: PRIYA, text: "thanks, great job!", ts: ts() });
      expect(slack.of("reactions.add")).toHaveLength(0);
      await waitFor(() => slack.of("reactions.add").length === 2);
      // :slacko: was refused, so :+1: went on instead, and the log says how to fix it.
      expect(slack.of("reactions.add").map((c) => c.args.name)).toEqual(["cookie", "+1"]);
      expect(logs.some((l) => l.includes("Upload it as :cookie:"))).toBe(true);
      // From then on, straight to :+1:.
      await slow.onSlackMessage({ channel: DM_PRIYA, channel_type: "im", user: PRIYA, text: "perfect", ts: ts() });
      await waitFor(() => slack.of("reactions.add").length === 3);
      expect(slack.of("reactions.add").at(-1)!.args.name).toBe("+1");
      await slow.stop();
    });

    it("never routes someone else's message to a worker, and tells them how to set up (once a day)", async () => {
      const w = await pairPriya();
      await dm(BHANU, DM_BHANU, "hello there.");
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: BHANU, text: `<@${BOT}> fix it.`, ts: ts() });
      await waitFor(() => slack.of("chat.postEphemeral").length === 1);
      await new Promise((r) => setTimeout(r, 60));
      expect(w.got.requests).toEqual([]);
      expect(slack.of("chat.postEphemeral")).toHaveLength(1);
      expect(slack.of("chat.postEphemeral")[0]!.args).toMatchObject({ user: BHANU, text: "Cookie isn't set up for you yet. See https://guide" });
      expect(slack.of("reactions.add")).toEqual([]);
    });

    it("forgets the day's 'once a day' notice markers once the day is over", async () => {
      await dm(BHANU, DM_BHANU, "hello there.");
      await waitFor(() => slack.of("chat.postEphemeral").length === 1);
      expect(relay.noticeMarkers).toBe(1);
      await relay.sweep();
      expect(relay.noticeMarkers).toBe(1);
      now += 24 * 3600_000;
      await relay.sweep();
      expect(relay.noticeMarkers).toBe(0);
    });

    it("needs an @mention in a shared channel, but not in a solo one", async () => {
      const w = await pairPriya();
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: "just chatting.", ts: ts() });
      await relay.onSlackMessage({ channel: SOLO, channel_type: "channel", user: PRIYA, text: "note to self.", ts: ts() });
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> what changed?`, ts: ts() });
      await waitFor(() => w.got.requests.length === 2);
      expect(w.got.requests.map((r) => r.trigger).sort()).toEqual(["mention", "solo"]);
    });

    it("marks requests from a channel with no other people as solo, tagged or not", async () => {
      const w = await pairPriya();
      await relay.onSlackMessage({ channel: SOLO, channel_type: "channel", user: PRIYA, text: `<@${BOT}> hi`, ts: ts() });
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> what changed?`, ts: ts() });
      await waitFor(() => w.got.requests.length === 2);
      const byChannel = Object.fromEntries(w.got.requests.map((r) => [r.messages[0]!.channel, r.solo]));
      expect(byChannel).toEqual({ [SOLO]: true, [CHAN]: undefined });
    });

    describe("solo channels when someone joins", () => {
      const say = (text: string) => relay.onSlackMessage({ channel: SOLO, channel_type: "channel", user: PRIYA, text, ts: ts() });
      const settle = () => new Promise((r) => setTimeout(r, 100));

      it("stops counting untagged messages the moment a member_joined_channel event arrives", async () => {
        const w = await pairPriya();
        await say("note to self.");
        await waitFor(() => w.got.requests.length === 1);
        slack.members[SOLO] = [PRIYA, BHANU, BOT];
        relay.onMembershipChange(SOLO);
        await say("are you there?");
        await settle();
        expect(w.got.requests).toHaveLength(1);
      });

      it("also clears on a join message, for apps without the member events", async () => {
        const w = await pairPriya();
        await say("note to self.");
        await waitFor(() => w.got.requests.length === 1);
        slack.members[SOLO] = [PRIYA, BHANU, BOT];
        await relay.onSlackMessage({ channel: SOLO, channel_type: "channel", subtype: "channel_join", user: BHANU, text: "has joined", ts: ts() });
        await say("are you there?");
        await settle();
        expect(w.got.requests).toHaveLength(1);
        // And back to solo once they leave.
        slack.members[SOLO] = [PRIYA, BOT];
        await relay.onSlackMessage({ channel: SOLO, channel_type: "channel", subtype: "channel_leave", user: BHANU, text: "has left", ts: ts() });
        await say("note again.");
        await waitFor(() => w.got.requests.length === 2);
      });

      it("re-reads the members after a minute when no event came, and not before", async () => {
        const w = await pairPriya();
        await say("note to self.");
        await waitFor(() => w.got.requests.length === 1);
        const reads = () => slack.of("conversations.members").filter((c) => c.args.channel === SOLO).length;
        const before = reads();
        // Within the minute, a solo channel costs no Slack calls.
        now += 30_000;
        await say("second note.");
        await waitFor(() => w.got.requests.length === 2);
        expect(reads()).toBe(before);
        // Bhanu joined without an event reaching the relay: after a minute it reads the members again.
        slack.members[SOLO] = [PRIYA, BHANU, BOT];
        now += 31_000;
        await say("are you there?");
        await settle();
        expect(reads()).toBe(before + 1);
        expect(w.got.requests).toHaveLength(2);
      });
    });

    it("passes on a tagged thread reply sent with 'Also send to channel', in its thread", async () => {
      const w = await pairPriya();
      const at = ts();
      await relay.onSlackMessage({
        channel: CHAN,
        channel_type: "channel",
        subtype: "thread_broadcast",
        user: PRIYA,
        text: `<@${BOT}> can you check?`,
        thread_ts: "1700000000.000001",
        ts: at,
      });
      await waitFor(() => w.got.requests.length === 1);
      expect(w.got.requests[0]!.messages[0]).toMatchObject({ subtype: "thread_broadcast", thread_ts: "1700000000.000001", ts: at, channel: CHAN });
      expect(slack.of("reactions.add").some((c) => c.args.timestamp === at)).toBe(true);
    });

    it("takes a tag added by editing as a new message, but only the first time and only where it's needed", async () => {
      const w = await pairPriya();
      const edit = (channel: string, channel_type: string, before: string, after: string, at: string) =>
        relay.onSlackMessage({
          channel,
          channel_type,
          subtype: "message_changed",
          message: { user: PRIYA, text: after, ts: at, edited: { user: PRIYA } },
          previous_message: { user: PRIYA, text: before, ts: at },
          ts: ts(),
        });
      // The wrong person tagged, then corrected.
      await edit(CHAN, "channel", `<@${BHANU}> can you check the build?`, `<@${BOT}> can you check the build?`, "1700000100.000001");
      await waitFor(() => w.got.requests.length === 1);
      expect(w.got.requests[0]!.messages[0]).toMatchObject({ text: `<@${BOT}> can you check the build?`, ts: "1700000100.000001", channel: CHAN });

      // Editing a message that already tagged Slacko, or one that still doesn't: nothing.
      await edit(CHAN, "channel", `<@${BOT}> can you check the build?`, `<@${BOT}> can you check the build please?`, "1700000100.000001");
      await edit(CHAN, "channel", "typo", "no typo", "1700000100.000002");
      // DMs and solo channels already got the message when it was sent.
      await edit(DM_PRIYA, "im", "hello", `<@${BOT}> hello`, "1700000100.000003");
      await edit(SOLO, "channel", "note", `<@${BOT}> note`, "1700000100.000004");
      await new Promise((r) => setTimeout(r, 100));
      expect(w.got.requests).toHaveLength(1);
    });

    it("sends a channel mention still waiting in its batch when the relay stops", async () => {
      const w = await pairPriya();
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> check the build`, ts: ts() });
      // Stopped before the batch's quiet window ends: the batch is flushed and must still be sent.
      await relay.stop();
      await waitFor(() => w.got.requests.length === 1);
      expect(w.got.requests[0]!.messages[0]!.text).toBe(`<@${BOT}> check the build`);
    });

    it("a worker shutting down doesn't take new requests, so the relay resends them to the next one", async () => {
      const w = await pairPriya();
      w.client.drain();
      await dm(PRIYA, DM_PRIYA, "arrived during shutdown.");
      await new Promise((r) => setTimeout(r, 100));
      expect(w.got.requests).toEqual([]);
      w.client.stop();
      const next = connect(KEY_A);
      await waitFor(() => next.got.requests.length === 1);
      expect(next.got.requests[0]!.messages[0]!.text).toBe("arrived during shutdown.");
    });

    it("resends a request the worker went away before saving (e.g. it crashed while picking it up)", async () => {
      db.allow(PRIYA);
      // This worker takes the request but never finishes picking it up.
      const got: WorkerRequest[] = [];
      const crashing = new RelayClient({
        url,
        key: KEY_A,
        onPairCode: (code) => void pairWith(PRIYA, DM_PRIYA, code),
        onHello: () => {},
        onRequest: (r) => (got.push(r), new Promise(() => {})),
        log: () => {},
      });
      clients.push(crashing);
      crashing.start();
      await waitFor(() => crashing.connected);
      await dm(PRIYA, DM_PRIYA, "picked up, never saved.");
      await waitFor(() => got.length === 1);
      // Picking up a big request can take a while: the 2-minute wait starts when the worker goes.
      now += QUEUE_TTL_MS + 1;
      crashing.stop();
      const next = connect(KEY_A);
      await waitFor(() => next.got.requests.length === 1);
      expect(next.got.requests[0]!.messages[0]!.text).toBe("picked up, never saved.");
      expect(slack.texts("chat.postEphemeral").some((t) => t.includes("wasn't delivered"))).toBe(false);
    });

    it("holds requests while the worker is offline, delivers on reconnect, and drops them after 2 minutes", async () => {
      const w = await pairPriya();
      w.client.stop();
      await new Promise((r) => setTimeout(r, 50));
      await dm(PRIYA, DM_PRIYA, "first.");
      await waitFor(() => slack.of("chat.postEphemeral").length === 1);
      expect(slack.texts("chat.postEphemeral")[0]).toContain("Your Cookie is offline");

      const back = connect(KEY_A);
      await waitFor(() => back.got.requests.length === 1);
      expect(back.got.requests[0]!.messages[0]!.text).toBe("first.");

      back.client.stop();
      await new Promise((r) => setTimeout(r, 50));
      await dm(PRIYA, DM_PRIYA, "second.");
      await waitFor(() => relay && slack.of("chat.postEphemeral").length >= 1);
      await new Promise((r) => setTimeout(r, 50));
      now += QUEUE_TTL_MS + 1;
      await relay.sweep();
      expect(slack.texts("chat.postEphemeral").at(-1)).toContain("wasn't delivered");
      const late = connect(KEY_A);
      await waitFor(() => late.got.hello);
      await new Promise((r) => setTimeout(r, 50));
      expect(late.got.requests).toEqual([]);
    });

    it("keeps a request queued while an older one's 'wasn't delivered' notice is being sent", async () => {
      const w = await pairPriya();
      w.client.stop();
      await new Promise((r) => setTimeout(r, 50));
      await dm(PRIYA, DM_PRIYA, "first.");
      await waitFor(() => slack.of("chat.postEphemeral").length === 1);
      now += QUEUE_TTL_MS + 1;
      // Slack is slow with the drop notice for "first.".
      let release!: () => void;
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method === "chat.postEphemeral" && String(args.text).includes("wasn't delivered")) await new Promise<void>((r) => (release = r));
        return realCall(method, args);
      };
      const sweeping = relay.sweep();
      await waitFor(() => release);
      // Meanwhile a new message is queued for the offline worker.
      await dm(PRIYA, DM_PRIYA, "second.");
      await new Promise((r) => setTimeout(r, 80));
      release();
      await sweeping;
      const back = connect(KEY_A);
      await waitFor(() => back.got.requests.length === 1);
      expect(back.got.requests[0]!.messages[0]!.text).toBe("second.");
    });
  });

  describe("request outcomes, revoked work and worker history", () => {
    /** The outcomes recorded for requests, oldest first. */
    const outcomes = () =>
      db
        .events(5000)
        .filter((e) => e.kind === "request")
        .map((e) => e.detail)
        .reverse();
    /** DMs the bot sent straight to a person (by their member ID). */
    const dmsTo = (user: string) => slack.texts().filter((_, i) => slack.of("chat.postMessage")[i]!.args.channel === user);
    /** A paired worker that takes requests but never acknowledges them (it hangs picking them up). */
    async function hangingWorker() {
      db.allow(PRIYA);
      const got: WorkerRequest[] = [];
      const fatal: string[] = [];
      const client = new RelayClient({
        url,
        key: KEY_A,
        onPairCode: (code) => void pairWith(PRIYA, DM_PRIYA, code),
        onHello: () => {},
        onRequest: (r) => (got.push(r), new Promise(() => {})),
        onFatal: (why) => fatal.push(why),
        log: () => {},
      });
      clients.push(client);
      client.start();
      await waitFor(() => client.connected);
      return { client, got, fatal };
    }

    it("logs not_set_up every time someone not set up asks, but keeps it once a day, with the notice", async () => {
      const logged = () => relayLog.filter((l) => l === `request outcome=not_set_up user=${BHANU} channel=${DM_BHANU}`).length;
      await dm(BHANU, DM_BHANU, "hello?");
      await waitFor(() => outcomes().length === 1);
      await dm(BHANU, DM_BHANU, "hello again?");
      await waitFor(() => logged() === 2);
      // Anyone in the workspace can cause it: kept once a day, so they can't push the rest out.
      expect(outcomes()).toEqual(["not_set_up"]);
      expect(slack.of("chat.postEphemeral")).toHaveLength(1);
      now += 24 * 3600_000;
      await dm(BHANU, DM_BHANU, "a day later?");
      await waitFor(() => outcomes().length === 2);
      expect(slack.of("chat.postEphemeral")).toHaveLength(2);
      expect(JSON.stringify(db.events())).not.toContain("hello");
    });

    it("records delivered, queued, delivered again on reconnect, and expired, with the request ID and no text", async () => {
      const w = await pairPriya();
      await dm(PRIYA, DM_PRIYA, "first secret plan.");
      await waitFor(() => w.got.requests.length === 1);
      expect(db.events()[0]).toMatchObject({ kind: "request", user: PRIYA, channel: DM_PRIYA, requestId: w.got.requests[0]!.id, detail: "delivered" });
      expect(relayLog).toContain(`request outcome=delivered user=${PRIYA} channel=${DM_PRIYA} id=${w.got.requests[0]!.id}`);
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      await dm(PRIYA, DM_PRIYA, "second.");
      await waitFor(() => outcomes().at(-1) === "queued");
      // Queued, then sent when the worker is back: the outcome isn't stuck at "queued".
      const back = connect(KEY_A);
      await waitFor(() => back.got.requests.length === 1);
      await waitFor(() => outcomes().at(-1) === "delivered");
      back.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      await dm(PRIYA, DM_PRIYA, "third.");
      await waitFor(() => outcomes().at(-1) === "queued");
      now += QUEUE_TTL_MS + 1;
      await relay.sweep();
      expect(outcomes()).toEqual(["delivered", "queued", "delivered", "queued", "expired"]);
      expect(JSON.stringify(db.events(5000))).not.toContain("secret plan");
    });

    it("records paused, and a pause set while the channel's members are being checked still holds the request back", async () => {
      const w = await pairPriya();
      const real = slack.call.bind(slack);
      let release!: () => void;
      let holding = false;
      let held = false;
      slack.call = async (method, args) => {
        if (method === "conversations.members" && holding) {
          holding = false;
          held = true;
          await new Promise<void>((r) => (release = r));
        }
        return real(method, args);
      };
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> deploy it.`, ts: ts() });
      // The relay reads the members again when the batch closes; that read is held.
      relay.onMembershipChange(CHAN);
      holding = true;
      await waitFor(() => held);
      db.pause(CHAN, "release freeze", "admin");
      release();
      await waitFor(() => outcomes().includes("paused"));
      await new Promise((r) => setTimeout(r, 50));
      // Before: it went to the worker, since the pause was checked only before the wait.
      expect(w.got.requests).toEqual([]);
      expect(outcomes()).toEqual(["paused"]);
      expect(slack.texts("chat.postEphemeral").at(-1)).toContain("paused");
    });

    /** A paired worker whose `onRequest` saves each request as the run `runId(request)` gives (none: no run). */
    async function savingWorker(runId: (r: WorkerRequest) => string | undefined) {
      db.allow(PRIYA);
      const got: WorkerRequest[] = [];
      const client = new RelayClient({
        url,
        key: KEY_A,
        onPairCode: (code) => void pairWith(PRIYA, DM_PRIYA, code),
        onHello: () => {},
        onRequest: (r, saved) => {
          got.push(r);
          saved(runId(r));
        },
        onFatal: () => {},
        log: () => {},
      });
      clients.push(client);
      client.start();
      await waitFor(() => client.connected);
      return { client, got };
    }

    it("records the run a worker's ack names, as accepted with that run; no run or a bad ID records nothing", async () => {
      const runs = ["run-1", undefined, "bad id!"];
      const w = await savingWorker(() => runs[w.got.length - 1]);
      for (const [i, text] of ["first.", "second.", "third."].entries()) {
        await dm(PRIYA, DM_PRIYA, text);
        await waitFor(() => w.got.length === i + 1);
      }
      await waitFor(() => w.got.length === 3 && !relay.adminView().connected[0]!.unacked);
      const accepted = db.events(50).filter((e) => e.detail?.startsWith("accepted"));
      expect(accepted).toEqual([{ at: now, kind: "request", user: PRIYA, channel: DM_PRIYA, requestId: w.got[0]!.id, detail: "accepted run=run-1" }]);
      expect(relayLog).toContain(`request accepted user=${PRIYA} id=${w.got[0]!.id} run=run-1`);
    });

    it("an ack for a request the relay isn't holding records nothing, whatever run it names", async () => {
      const w = await pairPriya();
      const raw = rawWorker(KEY_A);
      await waitFor(() => raw.got.messages.some((m) => m.type === "hello"));
      raw.ws.send(JSON.stringify({ type: "ack", id: "never-sent", runId: "run-x" }));
      await new Promise((r) => setTimeout(r, 50));
      expect(db.events(50).filter((e) => e.detail?.startsWith("accepted"))).toEqual([]);
      void w;
    });

    it("says when the oldest unacknowledged request was sent, for the admin page", async () => {
      const w = await hangingWorker();
      expect(relay.adminView().connected[0]!.oldestUnackedAt).toBeNull();
      const first = now;
      await dm(PRIYA, DM_PRIYA, "picked up, never saved.");
      await waitFor(() => w.got.length === 1);
      now += 60_000;
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> another.`, ts: ts() });
      await waitFor(() => w.got.length === 2);
      expect(relay.adminView().connected[0]).toMatchObject({ unacked: 2, oldestUnackedAt: first });
      // Each one, oldest first, so the page can drop it: its ID and when it was sent, never its text.
      expect(relay.adminView().connected[0]!.unackedRequests).toEqual([
        { id: w.got[0]!.id, sentAt: first },
        { id: w.got[1]!.id, sentAt: first + 60_000 },
      ]);
      expect(JSON.stringify(relay.adminView())).not.toContain("never saved");
    });

    it("a timed pause tells the sender when it ends, and the sweep ends it", async () => {
      const w = await pairPriya();
      const until = now + 3600_000;
      db.pause(CHAN, undefined, "admin", until);
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> deploy it.`, ts: ts() });
      await waitFor(() => outcomes().includes("paused"));
      expect(slack.texts("chat.postEphemeral").at(-1)).toBe(relayLines.paused(undefined, until));
      expect(relayLines.paused(undefined, until)).toContain(`<!date^${Math.floor(until / 1000)}^`);
      now = until;
      await relay.sweep();
      expect(db.pauses()).toEqual([]);
      expect(db.auditLog(1)[0]).toMatchObject({ action: "resume", target: CHAN, actor: "expired" });
      expect(relayLog).toContain(`pause on ${CHAN} ended (its time was up)`);
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> now?`, ts: ts() });
      await waitFor(() => w.got.requests.length === 1);
    });

    it("drops a revoked person's queued requests at once and without a 'wasn't delivered' notice", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      await dm(PRIYA, DM_PRIYA, "first.");
      await waitFor(() => relay.adminView().held.length === 1);
      // Revoked from the command line: the running relay finds out on its next sweep.
      db.revoke(PRIYA, "admin");
      await relay.sweep();
      expect(relay.adminView().held).toEqual([]);
      expect(outcomes().at(-1)).toBe("dropped_revoked");
      expect(slack.texts("chat.postEphemeral").some((t) => t.includes("wasn't delivered"))).toBe(false);
    });

    it("a revoke drops what the worker hadn't acknowledged, instead of queueing it again", async () => {
      const w = await hangingWorker();
      await dm(PRIYA, DM_PRIYA, "picked up, never saved.");
      await waitFor(() => w.got.length === 1);
      expect(await relay.revoke(PRIYA, ADMIN)).toEqual({ removed: true, told: true });
      await waitFor(() => !relay.adminView().connected.length);
      await waitFor(() => outcomes().at(-1) === "dropped_revoked");
      // Before: it went back in the queue, and two minutes later its sender heard it "wasn't delivered".
      expect(relay.adminView().held).toEqual([]);
      now += QUEUE_TTL_MS + 1;
      await relay.sweep();
      expect(slack.texts("chat.postEphemeral").some((t) => t.includes("wasn't delivered"))).toBe(false);
    });

    it("a relay shutting down tells the sender a queued request wasn't delivered (the queue lives only in memory)", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      await dm(PRIYA, DM_PRIYA, "deploy it.");
      await waitFor(() => relay.adminView().held.length === 1);
      await relay.stop();
      // Before: it died with the process, after its sender was told it would be passed on.
      expect(outcomes().at(-1)).toBe("dropped_shutdown");
      expect(slack.texts("chat.postEphemeral")).toContain(relayLines.droppedShutdown);
      expect(relay.adminView().held).toEqual([]);
    });

    it("a relay shutting down tells the sender an unacknowledged request may not have been delivered, once, and doesn't queue it again", async () => {
      const w = await hangingWorker();
      await dm(PRIYA, DM_PRIYA, "picked up, never saved.");
      await waitFor(() => w.got.length === 1);
      await relay.stop();
      await waitFor(() => !relay.adminView().connected.length);
      // Before: the closing socket put it back in the queue, which died with the process, untold.
      expect(relay.adminView().held).toEqual([]);
      expect(outcomes().at(-1)).toBe("dropped_shutdown");
      expect(slack.texts("chat.postEphemeral").filter((t) => t === relayLines.maybeDroppedShutdown)).toHaveLength(1);
      expect(slack.texts("chat.postEphemeral")).not.toContain(relayLines.droppedShutdown);
    });

    it("a relay shutting down doesn't hang on Slack while it tells senders", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      await dm(PRIYA, DM_PRIYA, "deploy it.");
      await waitFor(() => relay.adminView().held.length === 1);
      const real = slack.call.bind(slack);
      let tried = false;
      slack.call = async (method, args) => {
        if (method !== "chat.postEphemeral") return real(method, args);
        tried = true;
        return new Promise(() => {});
      };
      const started = Date.now();
      await relay.stop(100);
      expect(tried).toBe(true);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(outcomes().at(-1)).toBe("dropped_shutdown");
    });

    it("the admin can drop a request a live worker hasn't acknowledged, and it isn't queued again when that worker goes", async () => {
      const w = await hangingWorker();
      await dm(PRIYA, DM_PRIYA, "picked up, never saved.");
      await waitFor(() => w.got.length === 1);
      expect(relay.adminView().connected[0]!.unacked).toBe(1);
      // Before: only the queue was searched, so the admin page's oldest unacknowledged request couldn't go.
      expect(await relay.dropHeld(PRIYA, w.got[0]!.id, ADMIN)).toEqual({ dropped: true, told: true });
      expect(relay.adminView().connected[0]).toMatchObject({ unacked: 0, oldestUnackedAt: null, unackedRequests: [] });
      expect(outcomes().at(-1)).toBe("dropped_by_admin");
      expect(slack.texts("chat.postEphemeral")).toContain(relayLines.maybeDroppedByAdmin);
      expect(db.auditLog(1)[0]).toMatchObject({ action: "drop", target: PRIYA, actor: ADMIN });
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      expect(relay.adminView().held).toEqual([]);
      expect(await relay.dropHeld(PRIYA, w.got[0]!.id, ADMIN)).toEqual({ dropped: false, told: false });
    });

    it("a pause set while a request waits for its worker holds it back on reconnect; a lone stop still goes", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      await dm(PRIYA, DM_PRIYA, "deploy it.");
      await waitFor(() => relay.adminView().held.length === 1);
      await dm(PRIYA, DM_PRIYA, "stop");
      await waitFor(() => relay.adminView().held.length === 2);
      const [deploy] = relay.adminView().held;
      db.pause("*", "release freeze", "admin");
      const back = connect(KEY_A);
      await waitFor(() => back.got.requests.length === 1);
      await waitFor(() => outcomes().includes("paused"));
      await new Promise((r) => setTimeout(r, 50));
      // Before: both went to the worker once it was back, pause or not.
      expect(back.got.requests.map((r) => r.messages.at(-1)!.text)).toEqual(["stop"]);
      expect(db.events(50).find((e) => e.detail === "paused")).toMatchObject({ user: PRIYA, channel: DM_PRIYA, requestId: deploy!.id });
      expect(slack.texts("chat.postEphemeral")).toContain(relayLines.paused("release freeze"));
      expect(relay.adminView().held).toEqual([]);
    });

    it("the admin dropping a request its worker has but hasn't acknowledged says it may have arrived, and its later run is still recorded", async () => {
      db.allow(PRIYA);
      const got: WorkerRequest[] = [];
      const acks: Array<(runId?: string) => void> = [];
      const client = new RelayClient({
        url,
        key: KEY_A,
        onPairCode: (code) => void pairWith(PRIYA, DM_PRIYA, code),
        onHello: () => {},
        onRequest: (r, saved) => {
          got.push(r);
          acks.push(saved);
          return new Promise(() => {});
        },
        onFatal: () => {},
        log: () => {},
      });
      clients.push(client);
      client.start();
      await waitFor(() => client.connected);
      await dm(PRIYA, DM_PRIYA, "deploy it.");
      await waitFor(() => got.length === 1);
      expect(await relay.dropHeld(PRIYA, got[0]!.id, ADMIN)).toEqual({ dropped: true, told: true });
      // Before: told it never reached their worker and to send it again, though the worker may run it.
      expect(slack.texts("chat.postEphemeral")).not.toContain(relayLines.droppedByAdmin);
      expect(slack.texts("chat.postEphemeral").filter((t) => t === relayLines.maybeDroppedByAdmin)).toHaveLength(1);
      // Before: the late ack was ignored, so the run was never linked to the request.
      acks[0]!("run-1");
      await waitFor(() => outcomes().includes("accepted run=run-1"));
      expect(db.events(50).find((e) => e.detail === "accepted run=run-1")).toMatchObject({ user: PRIYA, requestId: got[0]!.id });
    });

    it("a delivery still running when the stop wait runs out isn't queued after the queue was taken: its sender is told", async () => {
      await pairPriya();
      const real = slack.call.bind(slack);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      slack.call = async (method, args) => {
        if (method === "conversations.members") await gate;
        return real(method, args);
      };
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> deploy it.`, ts: ts() });
      await new Promise((r) => setTimeout(r, 60));
      await relay.stop(50);
      await waitFor(() => !relay.adminView().connected.length);
      release();
      // Before: it went into the queue ("queued") after stop had taken it, and died with the process.
      await waitFor(() => outcomes().includes("dropped_shutdown"));
      expect(relay.adminView().held).toEqual([]);
      expect(outcomes()).not.toContain("queued");
      expect(slack.texts("chat.postEphemeral")).toContain(relayLines.droppedShutdown);
    });

    it("a replaced connection still closing at stop has its unacknowledged request taken too, and its sender told", async () => {
      const first = await hangingWorker();
      first.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      const old = rawWorker(KEY_A, { [VERSION_HEADER]: VERSION });
      await waitFor(() => old.got.messages.some((m) => m.type === "hello"));
      await dm(PRIYA, DM_PRIYA, "picked up, never saved.");
      await waitFor(() => old.got.messages.some((m) => m.type === "request"));
      // The old machine is slow to answer the close frame, so its connection is still closing at stop.
      const socket = (old.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
      socket.pause();
      const fresh = connect(KEY_A);
      await waitFor(() => fresh.got.hello);
      await relay.stop(200);
      socket.resume();
      await waitFor(() => old.got.closed);
      await new Promise((r) => setTimeout(r, 100));
      // Before: it closed after stop and went back in a queue that died with the process, untold.
      expect(relay.adminView().held).toEqual([]);
      expect(outcomes().at(-1)).toBe("dropped_shutdown");
      expect(slack.texts("chat.postEphemeral").filter((t) => t === relayLines.maybeDroppedShutdown)).toHaveLength(1);
    });

    it("an unpaired worker's unacknowledged requests are dropped, not queued", async () => {
      const w = await hangingWorker();
      await dm(PRIYA, DM_PRIYA, "picked up, never saved.");
      await waitFor(() => w.got.length === 1);
      await dm(PRIYA, DM_PRIYA, "unpair");
      await waitFor(() => !relay.adminView().connected.length);
      await waitFor(() => outcomes().at(-1) === "dropped_revoked");
      expect(relay.adminView().held).toEqual([]);
    });

    it("a revoke from the command line closes the worker on the next heartbeat, with no traffic needed", async () => {
      const w = await pairPriya();
      db.revoke(PRIYA, "admin");
      relay.ping();
      await waitFor(() => w.got.fatal);
      await waitFor(() => dmsTo(PRIYA).includes(relayLines.closedRevoked(ADMIN)));
      relay.ping();
      // Kept once in relay.db, however often it's checked before the close lands.
      expect(db.events().filter((e) => e.kind === "security" && e.detail === `revoked_key_used user=${PRIYA}`)).toHaveLength(1);
      expect(dmsTo(PRIYA).filter((t) => t === relayLines.closedRevoked(ADMIN))).toHaveLength(1);
    });

    it("a worker revoked while its connection is being set up isn't connected", async () => {
      const w = await pairPriya();
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      // Names are read again after an hour: hold that lookup, so the reconnect waits in the middle.
      now += 61 * 60_000;
      const real = slack.call.bind(slack);
      let release!: () => void;
      let holding = true;
      slack.call = async (method, args) => {
        if (method === "users.info" && holding) {
          holding = false;
          await new Promise<void>((r) => (release = r));
        }
        return real(method, args);
      };
      const k = rawWorker(KEY_A);
      await waitFor(() => !holding);
      db.revoke(PRIYA, "admin");
      release();
      await waitFor(() => k.got.closed);
      expect(k.got.closed!.code).toBe(CLOSE.revoked);
      expect(k.got.messages.some((m) => m.type === "hello")).toBe(false);
      expect(relay.adminView().connected).toEqual([]);
    });

    it("keeps each worker's recent disconnections and why; a connection merely replaced isn't one", async () => {
      const first = await pairPriya();
      const second = connect(KEY_A);
      await waitFor(() => second.got.hello && first.got.fatal);
      expect(relay.adminView().drops[PRIYA]).toBeUndefined();
      expect(relayLog.some((l) => l.startsWith("worker disconnected"))).toBe(false);
      second.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      const at = now;
      expect(relay.adminView().drops[PRIYA]).toEqual({ count24h: 1, recent: [{ at, reason: "the worker stopped" }] });
      expect(relayLog.some((l) => /^worker disconnected for U0000001: the worker stopped \(code 100[01]\)$/.test(l))).toBe(true);
      // A day on, it no longer counts; the sweep then forgets it.
      now += 24 * 3600_000;
      expect(relay.adminView().drops[PRIYA]).toEqual({ count24h: 0, recent: [{ at, reason: "the worker stopped" }] });
      await relay.sweep();
      expect(relay.adminView().drops[PRIYA]).toBeUndefined();
    });

    it("deletes run reports a day old once their worker isn't connected", async () => {
      const w = await pairPriya();
      w.client.report([run("r1", { startedAt: now })] as never);
      await waitFor(() => db.runs().length === 1);
      now += STALE_RUN_MS + 1;
      await relay.sweep();
      // Its worker is connected and reports only on a change: the run is still going.
      expect(db.runs()).toHaveLength(1);
      w.client.stop();
      await waitFor(() => !relay.adminView().connected.length);
      await relay.sweep();
      expect(db.runs()).toEqual([]);
    });

    it("keeps security lines and Slack's 429s in relay.db, newest first, and only the newest EVENTS_KEPT", async () => {
      db.allow(BHANU);
      await dm(BHANU, DM_BHANU, "pair 1234-5678");
      relay.rateLimited("posts", "chat.update", 30);
      expect(db.events().slice(0, 2)).toEqual([
        { at: now, kind: "rate_limit", user: null, channel: null, requestId: null, detail: "client=posts method=chat.update retry_sec=30" },
        { at: now, kind: "security", user: BHANU, channel: null, requestId: null, detail: `pair_refused user=${BHANU} reason="unknown code"` },
      ]);
      // Someone not on the list sending `pair` is logged, not kept: anyone in the workspace can.
      await dm(PRIYA, DM_PRIYA, "pair 1234-5678");
      await waitFor(() => securityLog.includes(`security pair_refused user=${PRIYA} reason="not allowed"`));
      expect(db.events().some((e) => e.user === PRIYA)).toBe(false);
      // A made-up key at /worker with a bad invite is logged, not kept: strangers can't fill the table.
      const stranger = rawWorker("z".repeat(43), { [INVITE_HEADER]: "x".repeat(30) });
      await waitFor(() => securityLog.some((l) => l.startsWith("security invite_refused")));
      stranger.ws.close();
      expect(db.events().some((e) => e.detail?.startsWith("invite_refused"))).toBe(false);
      // A line that isn't a security line isn't kept.
      db.recordSecurityLine("worker connected for U0000001");
      expect(db.events()[0]!.kind).toBe("rate_limit");
      // Network addresses stay in the log: relay.db keeps the rest of the line.
      db.recordSecurityLine(`security connection_replaced user=${BHANU} ip=203.0.113.9 previous_ip=198.51.100.7`);
      db.recordSecurityLine(`security admin_login from=127.0.0.1 host=localhost:8788`);
      expect(db.events(2).map((e) => e.detail)).toEqual(["admin_login host=localhost:8788", `connection_replaced user=${BHANU}`]);
      db.recordEvent({ kind: "rate_limit", detail: "keep-order" });
      for (let i = 0; i < EVENTS_KEPT + 5; i++) db.recordEvent({ kind: "rate_limit", detail: `n=${i}` });
      await relay.sweep();
      const all = db.events(EVENTS_KEPT + 100);
      expect(all).toHaveLength(EVENTS_KEPT);
      expect(all[0]!.detail).toBe(`n=${EVENTS_KEPT + 4}`);
    });

    it("one busy person's run reports don't push a quieter person's off the admin page", () => {
      const run = (id: string, updatedAt: number, status = "done") =>
        ({ id, status, source: "slack", channel: CHAN, updatedAt, turns: 1 }) as Parameters<RelayDb["replaceRuns"]>[1][number];
      db.replaceRuns(
        PRIYA,
        Array.from({ length: 100 }, (_, i) => run(`p${i}`, now + i)),
      );
      db.replaceRuns(BHANU, [run("b-old", now - 86_400_000), run("b-live", now - 90_000_000, "running")]);
      const runs = db.runs();
      expect(runs.filter((r) => r.owner === PRIYA)).toHaveLength(RUNS_PER_OWNER);
      expect(runs.filter((r) => r.owner === BHANU).map((r) => r.id)).toEqual(["b-live", "b-old"]);
      // Live ones first, whoever's they are; then the newest.
      expect(runs[0]!.id).toBe("b-live");
      expect(runs[1]!.id).toBe("p99");
    });

    it("a relay.db that can't record an event doesn't stop a delivery", async () => {
      const w = await pairPriya();
      db.recordEvent = () => {
        throw new Error("disk I/O error");
      };
      await dm(PRIYA, DM_PRIYA, "still goes.");
      await waitFor(() => w.got.requests.length === 1);
      expect(relayLog.some((l) => l.startsWith("couldn't record an event"))).toBe(true);
    });
  });

  describe("the allow-list", () => {
    beforeEach(() => {
      db.allow(PRIYA);
      db.allow(BHANU);
    });

    it("refuses reading a conversation the owner isn't in (including pasted links)", async () => {
      await expect(relay.callFor(PRIYA, "conversations.history", { channel: SECRET })).rejects.toThrow("not_in_channel");
      await expect(relay.callFor(PRIYA, "conversations.replies", { channel: SECRET, ts: ts() })).rejects.toThrow("not_in_channel");
      await expect(relay.callFor(PRIYA, "chat.getPermalink", { channel: SECRET, message_ts: ts() })).rejects.toThrow("not_in_channel");
      await expect(relay.callFor(PRIYA, "conversations.history", { channel: DM_BHANU })).rejects.toThrow("not_in_channel");
      // A member, but no request there yet: refused too (see "the read window").
      await expect(relay.callFor(PRIYA, "conversations.history", { channel: CHAN })).rejects.toThrow("no_open_request");
      const w = await pairPriya();
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> what changed?`, ts: ts() });
      await waitFor(() => w.got.requests.length === 1);
      await expect(relay.callFor(PRIYA, "conversations.history", { channel: CHAN })).resolves.toMatchObject({ ok: true });
    });

    it("when Slack won't say who's in a channel, refuses with an error the worker can retry, not not_in_channel", async () => {
      const w = await pairPriya();
      const FLAKY = "C0FLAKY01";
      let failure: Error = Object.assign(new Error("internal_error"), { data: { error: "internal_error" } });
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method === "conversations.members" && args.channel === FLAKY) throw failure;
        return realCall(method, args);
      };
      const posts = slack.of("chat.postMessage").length;
      const err1 = await w.client.call("chat.postMessage", { channel: FLAKY, text: "the answer" }).catch((e: unknown) => e);
      expect(slackErrorCode(err1)).toBe("internal_error");
      expect(retryable(err1)).toBe(true);
      // No Slack error code (the relay couldn't reach Slack): still one to try again.
      failure = new Error("A request error occurred: ECONNRESET");
      const err2 = await w.client.call("chat.postMessage", { channel: FLAKY, text: "the answer" }).catch((e: unknown) => e);
      expect(retryable(err2)).toBe(true);
      // Still refused (fail closed), and someone who really isn't a member still gets not_in_channel.
      expect(slack.of("chat.postMessage")).toHaveLength(posts);
      const err3 = await w.client.call("chat.postMessage", { channel: SECRET, text: "x" }).catch((e: unknown) => e);
      expect(slackErrorCode(err3)).toBe("not_in_channel");
      expect(retryable(err3)).toBe(false);
      // A file shared in an unreadable channel and one she's in is still hers; a message there is still routed.
      slack.files.F0000007 = { id: "F0000007", channels: [FLAKY, SOLO], url_private_download: "https://files.slack.com/f7", size: 10 };
      expect((await fetch(`${url}/files/F0000007`, { headers: { Authorization: `Bearer ${KEY_A}` } })).status).toBe(200);
      await relay.onSlackMessage({ channel: FLAKY, channel_type: "channel", user: PRIYA, text: `<@${BOT}> hi`, ts: ts() });
      await waitFor(() => w.got.requests.length === 1);
    });

    it("refuses posting with a user ID as the channel (a DM with anyone)", async () => {
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: BHANU, text: "hi" })).rejects.toThrow("invalid_arguments");
    });

    it("refuses opening a DM with anyone but the owner", async () => {
      await expect(relay.callFor(PRIYA, "conversations.open", { users: BHANU })).rejects.toThrow("only_your_own_dm");
      await expect(relay.callFor(PRIYA, "conversations.open", { users: `${PRIYA},${BHANU}` })).rejects.toThrow();
      await expect(relay.callFor(PRIYA, "conversations.open", { users: PRIYA })).resolves.toMatchObject({ channel: { id: DM_PRIYA } });
    });

    it("refuses editing or deleting another worker's message", async () => {
      const mine = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "mine" })) as { ts: string };
      await expect(relay.callFor(BHANU, "chat.update", { channel: CHAN, ts: mine.ts, text: "hijacked" })).rejects.toThrow("not_your_message");
      await expect(relay.callFor(BHANU, "chat.delete", { channel: CHAN, ts: mine.ts })).rejects.toThrow("not_your_message");
      await expect(relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts: mine.ts, text: "edited" })).resolves.toBeTruthy();
    });

    it("refuses unknown methods", async () => {
      for (const m of ["chat.postEphemeral", "users.list", "admin.users.remove", "files.delete", "conversations.invite"]) {
        await expect(relay.callFor(PRIYA, m, {})).rejects.toThrow("method_not_allowed");
      }
    });

    it("always attributes posts to the owner and drops spoofing arguments", async () => {
      await relay.callFor(PRIYA, "chat.postMessage", {
        channel: CHAN,
        text: "hello",
        footer: "claude-opus-5-5",
        username: "Asha",
        icon_url: "https://evil",
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "fake" } }],
        as_user: true,
      });
      const sent = slack.of("chat.postMessage").at(-1)!.args;
      expect(sent.username).toBeUndefined();
      expect(sent.icon_url).toBeUndefined();
      expect(sent.as_user).toBeUndefined();
      expect(JSON.stringify(sent.blocks)).not.toContain("fake");
      expect(sent.blocks.at(-1)).toEqual({ type: "context", elements: [{ type: "mrkdwn", text: "claude-opus-5-5 · for Priya (U0000001)" }] });
      // Edits keep the attribution too.
      const posted = slack.of("chat.postMessage").length;
      const { ts: mine } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "status" })) as { ts: string };
      expect(slack.of("chat.postMessage")).toHaveLength(posted + 1);
      await relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts: mine, text: "done", blocks: [] });
      expect(slack.of("chat.update").at(-1)!.args.blocks.at(-1)).toEqual({ type: "context", elements: [{ type: "mrkdwn", text: "for Priya (U0000001)" }] });
    });

    it("gives a worker older than revision 6 its own replies back labelled as that worker reads them", async () => {
      // main's worker (revision 5 and older) knows its last reply only by exactly "<bot> (for <name>)",
      // with the name its users.info gives: the display name first. Its matcher, as it was:
      const mainBotAuthor = (m: { blocks?: Array<{ type?: string; elements?: Array<{ text?: string }> }> }, botName: string) => {
        const footer = m.blocks
          ?.filter((b) => b.type === "context")
          .flatMap((b) => b.elements ?? [])
          .map((e) => e.text ?? "")
          .at(-1);
        const owner = footer?.match(/(?:^|· )for ([^·]+)$/)?.[1]?.trim();
        return owner ? `${botName} (for ${owner})` : botName;
      };
      const T = "1700000000.000001";
      slack.displayNames[PRIYA] = "Pri";
      const first = await pairPriya();
      const { ts: mine } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "done", footer: "claude-opus-5-5" })) as {
        ts: string;
      };
      const mineBlocks = slack.of("chat.postMessage").at(-1)!.args.blocks;
      const { ts: theirs } = (await relay.callFor(BHANU, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "mine" })) as { ts: string };
      const theirBlocks = slack.of("chat.postMessage").at(-1)!.args.blocks;
      slack.history = [
        { ts: T, user: PRIYA, text: "make it bigger" },
        { ts: mine, user: BOT, bot_id: "B0BOT01", text: "done", blocks: mineBlocks },
        { ts: theirs, user: BOT, bot_id: "B0BOT01", text: "mine", blocks: theirBlocks },
        // Anyone's webhook can write a footer: only posts the relay recorded are touched.
        {
          ts: "1700000000.000009",
          bot_id: "B0HOOK1",
          text: "hook",
          blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: `for Fake (${PRIYA})` }] }],
        },
      ];
      first.client.stop();
      // An old worker: revision 5 in its header.
      const old = rawWorker(KEY_A, { [PROTOCOL_HEADER]: "5" });
      await waitFor(() => old.got.messages.some((m) => m.type === "hello"));
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> again`, ts: ts(), thread_ts: T });
      await waitFor(() => old.got.messages.some((m) => m.type === "request"));
      old.ws.send(JSON.stringify({ type: "call", id: "c1", method: "conversations.replies", args: { channel: CHAN, ts: T } }));
      await waitFor(() => old.got.messages.some((m) => m.type === "result"));
      const res = old.got.messages.find((m) => m.type === "result") as unknown as { ok: boolean; data: { messages: Array<{ blocks?: any }> } };
      expect(res.ok).toBe(true);
      const who = res.data.messages.map((m) => mainBotAuthor(m, "Cookie"));
      // Its own reply comes back unlabelled, which main's worker takes for its own whatever name it
      // cached. ("Cookie (for Priya (U0000001))" it never would.)
      expect(who[1]).toBe("Cookie");
      expect(res.data.messages[1]!.blocks.at(-1).elements[0].text).toBe("claude-opus-5-5");
      // Another owner's: "for <display name>", as relays before wrote it.
      expect(who[2]).toBe("Cookie (for Bhanu)");
      expect(who[3]).toBe(`Cookie (for Fake (${PRIYA}))`);
      // What Slack shows, and what a current worker reads, is unchanged.
      expect(mineBlocks.at(-1).elements[0].text).toBe("claude-opus-5-5 · for Priya (U0000001)");
      old.ws.close();
      await waitFor(() => old.got.closed);
      const now6 = connect(KEY_A);
      await waitFor(() => now6.got.hello);
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> and again`, ts: ts(), thread_ts: T });
      await waitFor(() => now6.got.requests.length === 1);
      const fresh = (await now6.client.call("conversations.replies", { channel: CHAN, ts: T })) as { messages: Array<{ blocks?: any }> };
      expect(fresh.messages[1]!.blocks.at(-1).elements[0].text).toBe("claude-opus-5-5 · for Priya (U0000001)");
    });

    it("an old worker still finds its own reply after its owner renames themselves, an hour on", async () => {
      // main's worker caches its owner's display name for as long as it runs, and matches its own
      // reply by "<bot> (for <that name>)" or a bare "<bot>".
      const mainMine = (footer: string, cached: string) => {
        const owner = footer.match(/(?:^|· )for ([^·]+)$/)?.[1]?.trim();
        const who = owner ? `Cookie (for ${owner})` : "Cookie";
        return who === "Cookie" || who === `Cookie (for ${cached})`;
      };
      const T = "1700000000.000001";
      slack.displayNames[PRIYA] = "Pri";
      db.allow(PRIYA);
      const first = await pairPriya();
      const { ts: mine } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "done", footer: "claude-opus-5-5" })) as {
        ts: string;
      };
      slack.history = [
        { ts: T, user: PRIYA, text: "make it bigger" },
        { ts: mine, user: BOT, bot_id: "B0BOT01", text: "done", blocks: slack.of("chat.postMessage").at(-1)!.args.blocks },
      ];
      first.client.stop();
      const old = rawWorker(KEY_A, { [PROTOCOL_HEADER]: "5" });
      await waitFor(() => old.got.messages.some((m) => m.type === "hello"));
      // Priya renames herself, and more than an hour passes: the relay reads her name again.
      slack.displayNames[PRIYA] = "Priya K";
      now += 61 * 60_000;
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> again`, ts: ts(), thread_ts: T });
      await waitFor(() => old.got.messages.some((m) => m.type === "request"));
      old.ws.send(JSON.stringify({ type: "call", id: "c1", method: "conversations.replies", args: { channel: CHAN, ts: T } }));
      await waitFor(() => old.got.messages.some((m) => m.type === "result"));
      const res = old.got.messages.find((m) => m.type === "result") as unknown as { data: { messages: Array<{ blocks: any }> } };
      const footer = res.data.messages[1]!.blocks.at(-1).elements[0].text as string;
      // Before: "claude-opus-5-5 · for Priya K", and the worker (which cached "Pri") lost its reply.
      expect(mainMine(footer, "Pri")).toBe(true);
      old.ws.close();
      await waitFor(() => old.got.closed);
    });

    it("a post labelled with the member ID alone (no name to hand) is still its worker's own, old or new", async () => {
      const T = "1700000000.000001";
      db.allow(PRIYA);
      // users.info fails on a fresh relay: the label is "for U0000001".
      const call = slack.call.bind(slack);
      slack.call = async (method, args) => (method === "users.info" ? Promise.reject(new Error("fetch failed")) : call(method, args));
      const { ts: mine } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "done", footer: "claude-opus-5-5" })) as {
        ts: string;
      };
      const blocks = slack.of("chat.postMessage").at(-1)!.args.blocks;
      expect(blocks.at(-1).elements[0].text).toBe(`claude-opus-5-5 · for ${PRIYA}`);
      slack.call = call;
      slack.history = [
        { ts: T, user: PRIYA, text: "make it bigger" },
        { ts: mine, user: BOT, bot_id: "B0BOT01", text: "done", blocks },
      ];
      // An old worker gets it unlabelled. Before: "for U0000001" was left, which it never matched.
      const old = rawWorker(KEY_A, { [PROTOCOL_HEADER]: "5" });
      await waitFor(() => old.got.messages.some((m) => m.type === "pairCode"));
      await pairWith(PRIYA, DM_PRIYA, (old.got.messages.find((m) => m.type === "pairCode") as unknown as { code: string }).code);
      await waitFor(() => old.got.messages.some((m) => m.type === "hello"));
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> again`, ts: ts(), thread_ts: T });
      await waitFor(() => old.got.messages.some((m) => m.type === "request"));
      old.ws.send(JSON.stringify({ type: "call", id: "c1", method: "conversations.replies", args: { channel: CHAN, ts: T } }));
      await waitFor(() => old.got.messages.some((m) => m.type === "result"));
      const res = old.got.messages.find((m) => m.type === "result") as unknown as { data: { messages: Array<{ blocks: any }> } };
      expect(res.data.messages[1]!.blocks.at(-1).elements[0].text).toBe("claude-opus-5-5");
      old.ws.close();
      await waitFor(() => old.got.closed);
    });

    it("a worker connected as it pairs (by code or by invite) reads labels with the member ID", async () => {
      const T = "1700000000.000001";
      const labelRead = async (w: ReturnType<typeof connect>, owner: string) => {
        const { ts: posted } = (await relay.callFor(owner, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "done" })) as { ts: string };
        slack.history = [
          { ts: T, user: owner, text: "make it bigger" },
          { ts: posted, user: BOT, bot_id: "B0BOT01", text: "done", blocks: slack.of("chat.postMessage").at(-1)!.args.blocks },
        ];
        const before = w.got.requests.length;
        await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: owner, text: `<@${BOT}> again`, ts: ts(), thread_ts: T });
        await waitFor(() => w.got.requests.length === before + 1);
        const res = (await w.client.call("conversations.replies", { channel: CHAN, ts: T })) as { messages: Array<{ blocks?: any }> };
        return res.messages[1]!.blocks.at(-1).elements[0].text as string;
      };
      // Paired by code: the connection that showed the code is the one that goes on, at revision 6.
      expect(await labelRead(await pairPriya(), PRIYA)).toBe("for Priya (U0000001)");
      // Paired by invite, the same.
      db.allow(BHANU);
      const { token } = db.createInvite(BHANU, "admin");
      const w = connect(KEY_B, undefined, token);
      await waitFor(() => w.got.hello);
      expect(await labelRead(w, BHANU)).toBe("for Bhanu (U0000002)");
    });

    /** The footer line on the last message posted. */
    const lastFooter = () => slack.of("chat.postMessage").at(-1)!.args.blocks.at(-1).elements[0].text as string;

    it("labels posts with the real name and member ID, not a display name someone set to a colleague's", async () => {
      slack.displayNames[BHANU] = "Priya";
      await relay.callFor(BHANU, "chat.postMessage", { channel: CHAN, text: "hello" });
      expect(lastFooter()).toBe("for Bhanu (U0000002)");
    });

    it("reads the name again after an hour, and keeps the last one if Slack can't be reached", async () => {
      const post = () => relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "hello" });
      await post();
      slack.realNames[PRIYA] = "Priya Rao";
      now += 30 * 60_000;
      await post();
      expect(lastFooter()).toBe("for Priya (U0000001)");
      now += 31 * 60_000;
      await post();
      expect(lastFooter()).toBe("for Priya Rao (U0000001)");
      // Slack's users.info fails: the last name read is still used.
      const call = slack.call.bind(slack);
      slack.call = async (method, args) => (method === "users.info" ? Promise.reject(new Error("ratelimited")) : call(method, args));
      now += 61 * 60_000;
      await post();
      expect(lastFooter()).toBe("for Priya Rao (U0000001)");
    });

    it("shows a name with formatting, links, separators or a broadcast as plain text", async () => {
      slack.realNames[PRIYA] = "Priya <@U0000002> *x* · for Bhanu\n<!here> @channel (boss)";
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "hello" });
      expect(lastFooter()).toBe("for Priya @U0000002 x for Bhanu !here @⁠channel boss (U0000001)");
      // With no name at all, the member ID alone.
      slack.realNames[BHANU] = " ** ";
      await relay.callFor(BHANU, "chat.postMessage", { channel: CHAN, text: "hello" });
      expect(lastFooter()).toBe("for U0000002");
    });

    it("drops a footer part hiding a fake label behind zero-width characters or look-alike letters", async () => {
      const post = (footer: string) => relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "hello", footer });
      // Before: these showed in Slack as "for Bhanu (U0000002)" / "for Bhanu", ahead of the real label.
      await post("claude-opus-5-5 · f\u200bor Bhanu (U\u200b0000002)");
      expect(lastFooter()).toBe("claude-opus-5-5 · for Priya (U0000001)");
      await post("claude-opus-5-5 · f\u043er Bhanu");
      expect(lastFooter()).toBe("claude-opus-5-5 · for Priya (U0000001)");
      // Full-width letters read like plain ones too.
      await post("\uff46\uff4f\uff52 Bhanu");
      expect(lastFooter()).toBe("for Priya (U0000001)");
      // Ordinary parts, accented Latin letters included, stay.
      await post("claude-opus-5-5 · café build");
      expect(lastFooter()).toBe("claude-opus-5-5 · café build · for Priya (U0000001)");
    });

    it("cleans the worker's footer: no second 'for' label, no personal details, mentions or line breaks", async () => {
      const post = (footer: string) => relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "hello", footer });
      // A worker can't add a label that makes the real one look like a second tag.
      await post("claude-opus-5-5 · for Bhanu");
      expect(lastFooter()).toBe("claude-opus-5-5 · for Priya (U0000001)");
      await post("_For Bhanu_");
      expect(lastFooter()).toBe("for Priya (U0000001)");
      await post("claude-opus-5-5 | for Bhanu");
      expect(lastFooter()).toBe("for Priya (U0000001)");
      // Personal details are masked, mentions dropped, broadcasts defused, and it stays on one line.
      await post("ask priya@example.com or +91 98765 43210 · <@U0000002> hi\nthere · <!channel>");
      expect(lastFooter()).toBe("ask [email] or [phone] · hi there · @⁠channel · for Priya (U0000001)");
      // Too long: whole parts are left off, so a link is never cut in half.
      await post(`${"m".repeat(150)} · <https://app.t3.codes/${"x".repeat(80)}|T3 thread>`);
      expect(lastFooter()).toBe(`${"m".repeat(150)} · for Priya (U0000001)`);
      // Nothing left: just the label.
      await post(" · for · ");
      expect(lastFooter()).toBe("for Priya (U0000001)");
      // A member ID is only ever the relay's to show, even without the word "for" (or with a look-alike).
      await post("claude-opus-5-5 · Bhanu (U0000002)");
      expect(lastFooter()).toBe("claude-opus-5-5 · for Priya (U0000001)");
      await post("fоr Bhanu (U0000002)");
      expect(lastFooter()).toBe("for Priya (U0000001)");
      // Judged by what Slack shows: a link label that says "for" goes, a target with "for" in it stays.
      await post("<https://x.example|for Bhanu>");
      expect(lastFooter()).toBe("for Priya (U0000001)");
      await post("<https://x.example/for/1|T3 thread>");
      expect(lastFooter()).toBe("<https://x.example/for/1|T3 thread> · for Priya (U0000001)");
      // A link's label is masked; a mail link's address too.
      await post("<https://x.example|priya@example.com> · <mailto:priya@example.com|mail>");
      expect(lastFooter()).toBe("<https://x.example|[email]> · <mailto:[email]|mail> · for Priya (U0000001)");
    });

    it("leaves the footers workers really send as they are", async () => {
      const post = (footer: string) => relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "hello", footer });
      for (const footer of [
        "claude-opus-5-5 · <https://app.t3.codes/0b7e1c2a-1234-4cde-9f00-123456789012|T3 thread>",
        // Long numbers in ordinary links (a Slack permalink, a CI run) aren't taken for phone or card numbers.
        "claude-opus-5-5 · <https://acme.slack.com/archives/C0123ABCD/p1700000000000100?thread_ts=1700000000.000100|thread>",
        "claude-opus-5-5 · <https://github.com/acme/repo/actions/runs/9876543210/job/27123456789|CI>",
        "claude-opus-5-5 · quick answer while I keep working",
        "unknown model",
      ]) {
        await post(footer);
        expect(lastFooter()).toBe(`${footer} · for Priya (U0000001)`);
      }
    });

    it("leaves the owner label out of the owner's own DM, but not someone else's", async () => {
      await pairPriya();
      await relay.callFor(PRIYA, "chat.postMessage", { channel: DM_PRIYA, text: "first bubble" });
      const first = slack.of("chat.postMessage").at(-1)!.args;
      expect(first.blocks.some((b: { type: string }) => b.type === "context")).toBe(false);
      await relay.callFor(PRIYA, "chat.postMessage", { channel: DM_PRIYA, text: "last bubble", footer: "claude-opus-5-5" });
      expect(slack.of("chat.postMessage").at(-1)!.args.blocks.at(-1)).toEqual({ type: "context", elements: [{ type: "mrkdwn", text: "claude-opus-5-5" }] });
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: DM_BHANU, text: "hi" })).rejects.toThrow();
    });
  });

  describe("Slack quota: merged status edits and the reads client", () => {
    const stop = { buttons: [{ action: "run_stop", label: "Stop", ref: "run:r1" }] };
    const update = (ts: string, text: string, widget: unknown = stop) =>
      relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts, text, ...(widget ? { widget } : {}) });
    const statusLine = async () => ((await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "⏳ working", widget: stop })) as { ts: string }).ts;
    /** The buttons on a Slack call's blocks. */
    const elements = (call: { args: Record<string, any> }) =>
      (call.args.blocks as Array<{ type: string; elements?: unknown[] }>).filter((b) => b.type === "actions").flatMap((b) => b.elements ?? []);

    it("merges a burst of status-line edits into one per 30 s, sending the latest text", async () => {
      const line = await statusLine();
      await update(line, "⏳ one");
      // Both answered ok at once, so the worker doesn't wait; neither reaches Slack yet.
      await expect(update(line, "⏳ two")).resolves.toMatchObject({ ok: true, ts: line });
      await expect(update(line, "⏳ three")).resolves.toMatchObject({ ok: true, ts: line });
      expect(slack.texts("chat.update")).toEqual(["⏳ one"]);
      now += STATUS_EDIT_GAP_MS - 1;
      await relay.sweep();
      expect(slack.texts("chat.update")).toEqual(["⏳ one"]);
      now += 1;
      await relay.sweep();
      expect(slack.texts("chat.update")).toEqual(["⏳ one", "⏳ three"]);
      // The merged edit carries the buttons and the owner label, made when it was sent.
      expect(elements(slack.of("chat.update").at(-1)!)).toHaveLength(1);
      expect(relay.quotaView().edits).toEqual({ waiting: 0, saved: 1, delayed: 1 });
      await relay.sweep();
      expect(slack.of("chat.update")).toHaveLength(2);
    });

    it("drops a kept edit when its owner was revoked from the command line meanwhile", async () => {
      await pairPriya();
      const line = await statusLine();
      await update(line, "⏳ one");
      await update(line, "⏳ two");
      db.revoke(PRIYA, "admin"); // `pnpm relay revoke`: the relay hears nothing
      now += STATUS_EDIT_GAP_MS;
      await relay.sweep();
      // Before: the kept edit still went out up to 30 s after the revoke.
      expect(slack.texts("chat.update").filter((t) => t.startsWith("⏳"))).toEqual(["⏳ one"]);
    });

    it("sends the final edit (no buttons) at once and never lets an older text land after it", async () => {
      const line = await statusLine();
      await update(line, "⏳ one");
      await update(line, "⏳ two");
      await update(line, "Done in 3 min.", null);
      expect(slack.texts("chat.update")).toEqual(["⏳ one", "Done in 3 min."]);
      now += STATUS_EDIT_GAP_MS;
      await relay.sweep();
      expect(slack.texts("chat.update").at(-1)).toBe("Done in 3 min.");
      expect(relay.quotaView().edits).toMatchObject({ waiting: 0, saved: 1 });
    });

    it("sends a card's edits (buttons with no Stop) at once, so a failed one reaches the worker", async () => {
      const card = { buttons: [{ action: "gh_pause", label: "Pause", ref: "gh:1" }] };
      const { ts: posted } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "PR #1: open", widget: card })) as { ts: string };
      await update(posted, "PR #1: checks running", card);
      // Before: kept for 30 s and answered ok, so the worker recorded the card as current.
      await update(posted, "PR #1: checks passed", card);
      expect(slack.texts("chat.update")).toEqual(["PR #1: checks running", "PR #1: checks passed"]);
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "chat.update" ? Promise.reject(Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } })) : realCall(method, args);
      await expect(update(posted, "PR #1: approved", card)).rejects.toThrow("ratelimited");
      expect(relay.quotaView().edits).toMatchObject({ waiting: 0, saved: 0, delayed: 0 });
    });

    it("sends an edit that changes the buttons at once", async () => {
      const line = await statusLine();
      await update(line, "⏳ one");
      const more = { buttons: [...stop.buttons, { action: "run_retry", label: "Retry", ref: "run:r1" }] };
      await update(line, "⏳ two", more);
      expect(slack.texts("chat.update")).toEqual(["⏳ one", "⏳ two"]);
      expect(elements(slack.of("chat.update").at(-1)!)).toHaveLength(2);
    });

    it("an edit sent while a merged one is still on its way to Slack goes after it", async () => {
      const line = await statusLine();
      await update(line, "⏳ one");
      await update(line, "⏳ two");
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const landed: string[] = [];
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method === "chat.update" && args.text === "⏳ two") await gate;
        const res = await realCall(method, args);
        if (method === "chat.update") landed.push(String(args.text));
        return res;
      };
      now += STATUS_EDIT_GAP_MS;
      const flushing = relay.sweep();
      const final = update(line, "Done.", null);
      await new Promise((r) => setTimeout(r, 20));
      expect(landed).toEqual([]);
      release();
      await Promise.all([flushing, final]);
      expect(landed).toEqual(["⏳ two", "Done."]);
    });

    it("keeps to an overall chat.update budget: past it, status-line edits wait", async () => {
      // This test needs more posts in a minute than one owner's call budget allows (budget.ts), so
      // that budget is lifted here: the Slack-wide chat.update budget is what's under test.
      await relay.stop();
      relay = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "https://guide",
        now: () => now,
        log: () => {},
        reactionDelayMs: () => 0,
        budgets: { ...DEFAULT_BUDGETS, post: { capacity: 1000, perSecond: 1 }, edit: { capacity: 1000, perSecond: 1 } },
      });
      const line = await statusLine();
      await update(line, "⏳ one");
      // Other messages' first edits always go at once; they use up the minute's budget.
      for (let i = 0; i < UPDATE_BUDGET_PER_MINUTE; i++) await update(await statusLine(), `other ${i}`);
      now += STATUS_EDIT_GAP_MS;
      // The relay's regular passes in between don't make it forget the line (and its budget).
      await relay.sweep();
      await update(line, "⏳ two");
      expect(slack.texts("chat.update")).not.toContain("⏳ two");
      await relay.sweep();
      expect(slack.texts("chat.update")).not.toContain("⏳ two");
      now += 31_000; // the earlier calls are now over a minute old
      await relay.sweep();
      expect(slack.texts("chat.update").at(-1)).toBe("⏳ two");
    });

    it("drops a waiting edit when the message is deleted, or its owner is revoked", async () => {
      const a = await statusLine();
      await update(a, "⏳ one");
      await update(a, "⏳ two");
      await relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: a });
      const b = await statusLine();
      await update(b, "⏳ one");
      await update(b, "⏳ two");
      relay.revoke(PRIYA, "admin");
      now += STATUS_EDIT_GAP_MS;
      await relay.sweep();
      expect(slack.texts("chat.update")).toEqual(["⏳ one", "⏳ one"]);
    });

    it("sends waiting edits on shutdown", async () => {
      const line = await statusLine();
      await update(line, "⏳ one");
      await update(line, "⏳ two");
      await relay.stop();
      expect(slack.texts("chat.update")).toEqual(["⏳ one", "⏳ two"]);
    });

    it("while Slack has the reads client paused, a post doesn't wait behind it: it's refused as retryable", async () => {
      relay.rateLimited("reads", "conversations.history", 30);
      const err = await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "hi" }).catch((e) => e);
      expect((err as { code?: string }).code ?? slackErrorCode(err)).toBe("ratelimited");
      expect(slack.of("users.info")).toHaveLength(0);
      expect(slack.of("conversations.members")).toHaveLength(0);
      // Once the wait is over, posts go through as before.
      now += 30_000;
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "hi" })).resolves.toMatchObject({ ok: true });
    });

    it("while reads are paused, a post's label uses the name it knows, even past its hour, rather than wait", async () => {
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "warm up" });
      now += 61 * 60_000; // the name is due to be read again
      await relay.callFor(BHANU, "chat.postMessage", { channel: CHAN, text: "fresh members" });
      const asked = slack.of("users.info").filter((c) => c.args.user === PRIYA).length;
      relay.rateLimited("reads", "users.info", 30);
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "still posts" })).resolves.toMatchObject({ ok: true });
      expect(slack.of("chat.postMessage").at(-1)!.args.blocks.at(-1)).toEqual({
        type: "context",
        elements: [{ type: "mrkdwn", text: "for Priya (U0000001)" }],
      });
      expect(slack.of("users.info").filter((c) => c.args.user === PRIYA)).toHaveLength(asked);
      // Once the pause is over, the name is read again.
      now += 30_000;
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "after" });
      expect(slack.of("users.info").filter((c) => c.args.user === PRIYA)).toHaveLength(asked + 1);
    });

    it("while reads are paused, a recent member list is reused and an unknown DM is retryable, not refused", async () => {
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "warm up" });
      const reads = slack.of("conversations.members").length;
      now += 3 * 60_000; // past the 2-minute member cache
      relay.rateLimited("reads", "conversations.replies", 20);
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "still posts" })).resolves.toMatchObject({ ok: true });
      expect(slack.of("conversations.members")).toHaveLength(reads);
      // A read gains nothing from the old list: it checks membership afresh (and waits its turn).
      await relay.callFor(PRIYA, "conversations.info", { channel: CHAN });
      expect(slack.of("conversations.members")).toHaveLength(reads + 1);
      // The admin page shows an unknown person's ID rather than wait for their name.
      expect(await relay.nameOf(BHANU)).toBe(BHANU);
      expect(slack.of("users.info").some((c) => c.args.user === BHANU)).toBe(false);
      const err = await relay.callFor(PRIYA, "chat.postMessage", { channel: DM_PRIYA, text: "hi" }).catch((e) => e);
      expect(slackErrorCode(err)).toBe("ratelimited");
      expect(retryable(err)).toBe(true);
      // A member list older than 10 minutes isn't trusted, even during a pause.
      now += 10 * 60_000;
      relay.rateLimited("reads", "conversations.replies", 20);
      expect(slackErrorCode(await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "x" }).catch((e) => e))).toBe("ratelimited");
    });
  });

  describe("file proxy", () => {
    it("serves a file only to members of a conversation it's shared in, and only from Slack's file host", async () => {
      const w = await pairPriya();
      void w;
      slack.files.F0000001 = { id: "F0000001", channels: [CHAN], url_private_download: "https://files.slack.com/f1", size: 10 };
      slack.files.F0000002 = { id: "F0000002", channels: [SECRET], url_private_download: "https://files.slack.com/f2", size: 10 };
      slack.files.F0000003 = { id: "F0000003", channels: [CHAN], url_private_download: "https://evil.example/f3", size: 10 };
      const get = (id: string, key = KEY_A) => fetch(`${url}/files/${id}`, { headers: { Authorization: `Bearer ${key}` } });
      const ok = await get("F0000001");
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("bytes of https://files.slack.com/f1");
      expect((await get("F0000002")).status).toBe(403);
      expect((await get("F0000003")).status).toBe(502);
      expect((await get("F0000001", KEY_B)).status).toBe(401);
    });

    it("uploads and downloads spend the owner's call budget: past it, 429 and Slack isn't asked", async () => {
      await pairPriya();
      const up = () => fetch(`${url}/upload?channel=${CHAN}&filename=a.png`, { method: "POST", body: "png", headers: { Authorization: `Bearer ${KEY_A}` } });
      const { capacity } = DEFAULT_BUDGETS.post;
      for (let i = 0; i < capacity; i++) expect((await up()).status).toBe(200);
      // Before: every upload went on to Slack, uncharged.
      const over = await up();
      expect(over.status).toBe(429);
      expect(over.headers.get("retry-after")).toBe("1");
      expect(await over.text()).toBe("ratelimited");
      expect(slack.uploads).toHaveLength(capacity);
      // Counted for the admin page's top callers; a refused one counts as a refusal (by kind), not a call.
      expect(relay.quotaView().topOwners[0]).toMatchObject({ owner: PRIYA, calls: capacity, refused: 1, refusedBy: { post: 1 } });
      // Downloads are charged too, as lookups.
      slack.files.F0000001 = { id: "F0000001", channels: [CHAN], url_private_download: "https://files.slack.com/f1", size: 10 };
      const get = () => fetch(`${url}/files/F0000001`, { headers: { Authorization: `Bearer ${KEY_A}` } });
      for (let i = 0; i < DEFAULT_BUDGETS.other.capacity; i++) await get();
      const lookups = slack.of("files.info").length;
      expect((await get()).status).toBe(429);
      expect(slack.of("files.info")).toHaveLength(lookups);
    });

    it("a worker's upload refused for its budget is tried again, as a rate limit", async () => {
      let tries = 0;
      const fake = createServer((req, res) => {
        req.resume();
        req.on("end", () => (++tries < 3 ? res.writeHead(429, { "Retry-After": "0" }).end("ratelimited") : res.writeHead(200).end("ok")));
      });
      await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
      const dir = mkdtempSync(path.join(os.tmpdir(), "upload-"));
      writeFileSync(path.join(dir, "a.png"), "png");
      const client = new RelayClient({
        url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
        key: KEY_A,
        onHello: () => {},
        onPairCode: () => {},
        onRequest: () => {},
        log: () => {},
      });
      try {
        await client.upload(CHAN, "1700000000.000001", [{ path: path.join(dir, "a.png"), title: "a" }]);
        expect(tries).toBe(3);
        // Always refused: given up as a rate limit, which the caller can tell from a refusal.
        tries = -100;
        const err = await client.upload(CHAN, "1700000000.000001", [{ path: path.join(dir, "a.png"), title: "a" }]).catch((e) => e);
        expect(slackErrorCode(err)).toBe("ratelimited");
        expect(retryable(err)).toBe(true);
      } finally {
        await new Promise((r) => fake.close(r));
      }
    });

    it("uploads into a conversation the owner is in, attributed to them", async () => {
      await pairPriya();
      const up = (channel: string) =>
        fetch(`${url}/upload?channel=${channel}&thread_ts=1700000000.000001&filename=a.png&title=after`, {
          method: "POST",
          headers: { Authorization: `Bearer ${KEY_A}` },
          body: Buffer.from("png"),
        });
      expect((await up(SECRET)).status).toBe(403);
      expect((await up(CHAN)).status).toBe(200);
      expect(slack.uploads).toHaveLength(1);
      expect(slack.uploads[0]).toMatchObject({ channel_id: CHAN, filename: "a.png", title: "after", initial_comment: "_for Priya (U0000001)_" });
      expect(slack.uploads[0]!.file.toString()).toBe("png");
      // In her own DM there's no "for Priya" comment.
      expect((await up(DM_PRIYA)).status).toBe(200);
      expect(slack.uploads[1]!.initial_comment).toBeUndefined();
    });

    it("leaves the label off files right under the owner's own labelled reply", async () => {
      await pairPriya();
      const T = "1700000000.000001";
      const up = () =>
        fetch(`${url}/upload?channel=${CHAN}&thread_ts=${T}&filename=a.png`, {
          method: "POST",
          headers: { Authorization: `Bearer ${KEY_A}` },
          body: Buffer.from("png"),
        });
      const lastComment = () => slack.uploads.at(-1)!.initial_comment;

      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "here's the report" });
      expect((await up()).status).toBe(200);
      expect((await up()).status).toBe(200);
      expect(slack.uploads.map((u) => u.initial_comment)).toEqual([undefined, undefined]);

      // Someone else's Slacko posted in between: the next file says whose it is again.
      await relay.callFor(BHANU, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "mine" });
      await up();
      expect(lastComment()).toBe("_for Priya (U0000001)_");

      // Long after her reply, too.
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "again" });
      now += 11 * 60_000;
      await up();
      expect(lastComment()).toBe("_for Priya (U0000001)_");

      // And in a different thread from her reply.
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "once more" });
      await fetch(`${url}/upload?channel=${CHAN}&thread_ts=1700000000.000002&filename=a.png`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY_A}` },
        body: Buffer.from("png"),
      });
      expect(lastComment()).toBe("_for Priya (U0000001)_");
    });

    describe("when someone posts between the owner's reply and the file", () => {
      const T = "1700000000.000001";
      const upload = (key = KEY_A, thread = T) =>
        fetch(`${url}/upload?channel=${CHAN}${thread ? `&thread_ts=${thread}` : ""}&filename=a.png`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}` },
          body: Buffer.from("png"),
        });
      const comments = () => slack.uploads.map((u) => u.initial_comment);
      const LABEL = "_for Priya (U0000001)_";
      const said = (user: string, extra: Record<string, unknown> = {}) =>
        relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user, text: "looks good", ts: ts(), thread_ts: T, ...extra });

      it("labels the file when a person wrote in that thread in between, the owner included", async () => {
        await pairPriya();
        await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "here's the report" });
        await said(BHANU);
        await upload();
        // That labelled file now sits right above the next one.
        await upload();
        await said(PRIYA);
        await upload();
        expect(comments()).toEqual([LABEL, undefined, LABEL]);
      });

      it("labels a top-level file after a top-level message, and after a reply also sent to the channel", async () => {
        await pairPriya();
        await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "top-level report" });
        await upload(KEY_A, "");
        await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: BHANU, text: "nice", ts: ts() });
        await upload(KEY_A, "");
        await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "again" });
        await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "in the thread" });
        await said(BHANU, { subtype: "thread_broadcast" });
        await upload(KEY_A, "");
        await upload();
        expect(comments()).toEqual([undefined, LABEL, LABEL, LABEL]);
      });

      it("isn't fooled by the bot's own posts and files, edits, or messages elsewhere", async () => {
        await pairPriya();
        const { ts: posted } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "here's the report" })) as { ts: string };
        // Slack echoes the bot's own post and file back as events: with the bot's user ID, or
        // (posted with a custom name and icon) as a bot_message with none.
        await relay.onSlackMessage({
          channel: CHAN,
          channel_type: "channel",
          user: BOT,
          bot_id: "B0BOT001",
          text: "here's the report",
          ts: posted,
          thread_ts: T,
        });
        await relay.onSlackMessage({
          channel: CHAN,
          channel_type: "channel",
          subtype: "bot_message",
          bot_id: "B0BOT001",
          text: "here's the report",
          ts: posted,
          thread_ts: T,
        });
        await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: BOT, subtype: "file_share", ts: ts(), thread_ts: T });
        // An edit isn't a new message, and a message in another thread is somewhere else.
        await relay.onSlackMessage({
          channel: CHAN,
          channel_type: "channel",
          subtype: "message_changed",
          message: { user: BHANU, text: "edited", ts: "1700000000.000009", thread_ts: T },
          previous_message: { user: BHANU, text: "before", ts: "1700000000.000009", thread_ts: T },
          ts: ts(),
        });
        await said(BHANU, { thread_ts: "1700000000.000002" });
        await upload();
        await upload();
        expect(comments()).toEqual([undefined, undefined]);
      });

      it("labels the file when another app posted in between", async () => {
        await pairPriya();
        await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "here's the report" });
        await relay.onSlackMessage({
          channel: CHAN,
          channel_type: "channel",
          subtype: "bot_message",
          bot_id: "B0CIAPP1",
          text: "build passed",
          ts: ts(),
          thread_ts: T,
        });
        await upload();
        expect(comments()).toEqual([LABEL]);
      });

      it("labels the file when another person's worker posted a file in between", async () => {
        await pairPriya();
        db.allow(BHANU);
        const b = connect(KEY_B);
        await waitFor(() => b.got.codes.length);
        await pairWith(BHANU, DM_BHANU, b.got.codes[0]!);
        await waitFor(() => b.got.hello);
        await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: T, text: "here's the report" });
        await upload(KEY_B);
        await upload();
        expect(comments()).toEqual(["_for Bhanu (U0000002)_", LABEL]);
      });
    });

    /** Uploads `body` into CHAN as Priya's worker, with the query and content type given. */
    const upload = (query: Record<string, string>, body: Buffer<ArrayBuffer>, type = "application/octet-stream") =>
      fetch(`${url}/upload?${new URLSearchParams({ channel: CHAN, thread_ts: "1700000000.000001", ...query })}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY_A}`, "Content-Type": type },
        body,
      });

    it("masks personal details in an upload's name and title, and defuses @channel in the title", async () => {
      await pairPriya();
      const res = await upload({ filename: "jane@acme.com 415-555-0100.png", title: "for jane@acme.com <!channel> @here" }, Buffer.from("png"));
      expect(res.status).toBe(200);
      const sent = slack.uploads.at(-1)!;
      expect(sent.filename).toBe("[email] [phone].png");
      expect(sent.title).not.toMatch(/jane|acme|<!channel>/);
      expect(sent.title).toContain("[email]");
      expect(sent.title).not.toMatch(/@here/); // a word joiner goes after the @
      // With no title, the masked name is the title.
      await upload({ filename: "call +44 20 7946 0958.pdf" }, Buffer.from("%PDF"));
      expect(slack.uploads.at(-1)).toMatchObject({ filename: "call [phone].pdf", title: "call [phone].pdf" });
    });

    it("masks a long title before cutting it, so no half of an address is left", async () => {
      await pairPriya();
      await upload({ filename: "a.png", title: `${"x".repeat(190)} jane.doe@example.com` }, Buffer.from("png"));
      expect(slack.uploads.at(-1)!.title).toBe(`${"x".repeat(190)} [email]`);
    });

    it("masks the contents of text uploads", async () => {
      await pairPriya();
      const csv = "name,email,phone\nJane,jane@acme.com,(415) 555-0100\n";
      await upload({ filename: "contacts.csv" }, Buffer.from(csv));
      expect(slack.uploads.at(-1)!.file.toString()).toBe("name,email,phone\nJane,[email],[phone]\n");
      for (const ext of ["txt", "md", "json", "log", "tsv", "yaml", "xml", "html"]) {
        await upload({ filename: `out.${ext}` }, Buffer.from("mail jane@acme.com"));
        expect(slack.uploads.at(-1)!.file.toString()).toBe("mail [email]");
      }
      // No extension, sent as the worker sends every upload.
      await upload({ filename: "notes" }, Buffer.from("ring +1 415 555 0100"));
      expect(slack.uploads.at(-1)!.file.toString()).toBe("ring [phone]");
      // A long name cut to 120 characters is still known by its full name to be a CSV.
      await upload({ filename: `${"r".repeat(130)}.csv` }, Buffer.from("jane@acme.com"));
      expect(slack.uploads.at(-1)!.file.toString()).toBe("[email]");
    });

    it("masks any upload whose contents are UTF-8 text, whatever its name (the worker always sends octet-stream)", async () => {
      await pairPriya();
      // Before: only a listed extension or a text content type was masked, so a rename skipped it.
      for (const filename of ["dump", "x.sql", "data.jsonl", "contacts.vcf", "people.env", "notes.ts", "change.patch", "Dockerfile"]) {
        await upload({ filename }, Buffer.from("Jane <jane@acme.com>, +1 415 555 0100\n"));
        expect(slack.uploads.at(-1)!.file.toString()).toBe("Jane <[email]>, [phone]\n");
      }
    });

    it("leaves binary uploads and text that isn't UTF-8 exactly as they are", async () => {
      await pairPriya();
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("jane@acme.com")]);
      await upload({ filename: "shot.png" }, png, "image/png");
      expect(Buffer.compare(slack.uploads.at(-1)!.file, png)).toBe(0);
      // A real PDF has binary bytes (its second line says so, and streams are compressed).
      const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3]), Buffer.from("\njane@acme.com")]);
      await upload({ filename: "report.pdf" }, pdf);
      expect(Buffer.compare(slack.uploads.at(-1)!.file, pdf)).toBe(0);
      const latin1 = Buffer.concat([Buffer.from("caf"), Buffer.from([0xe9]), Buffer.from(" jane@acme.com")]);
      await upload({ filename: "old.txt" }, latin1);
      expect(Buffer.compare(slack.uploads.at(-1)!.file, latin1)).toBe(0);
      // Valid UTF-8 with NUL bytes is a binary format (a database, an archive), not text.
      const db = Buffer.concat([Buffer.from("SQLite format 3"), Buffer.from([0]), Buffer.from("jane@acme.com")]);
      await upload({ filename: "app.db" }, db);
      expect(Buffer.compare(slack.uploads.at(-1)!.file, db)).toBe(0);
    });

    it("masks text files and snippets on the way to a worker, and leaves images alone", async () => {
      await pairPriya();
      const get = (id: string) => fetch(`${url}/files/${id}`, { headers: { Authorization: `Bearer ${KEY_A}` } });
      const text = "Jane: jane@acme.com, +44 20 7946 0958";
      const add = (id: string, file: Record<string, unknown>, type: string, body = text) => {
        const src = `https://files.slack.com/${id}`;
        slack.files[id] = { id, channels: [CHAN], url_private_download: src, size: 40, ...file };
        slack.fileBodies[src] = { body: Buffer.from(body), type };
      };
      add("F0000011", { name: "Untitled", mode: "snippet" }, "application/octet-stream");
      add("F0000012", { name: "contacts.csv", mimetype: "text/csv" }, "text/csv");
      add("F0000013", { name: "shot.png", mimetype: "image/png" }, "image/png");
      add("F0000014", { name: "clean.txt" }, "text/plain", "nothing personal");

      for (const id of ["F0000011", "F0000012"]) {
        const res = await get(id);
        const body = await res.text();
        expect(body).toBe("Jane: [email], [phone]");
        expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
      }
      expect(await (await get("F0000013")).text()).toBe(text);
      expect(await (await get("F0000014")).text()).toBe("nothing personal");
    });

    it("streams a big binary file through whatever its size, and caps only text files it has to mask", async () => {
      await pairPriya();
      const get = (id: string) => fetch(`${url}/files/${id}`, { headers: { Authorization: `Bearer ${KEY_A}` } });
      const video = randomBytes(4 * 1024 * 1024);
      slack.files.F0000051 = {
        id: "F0000051",
        channels: [CHAN],
        url_private_download: "https://files.slack.com/v",
        name: "rec.mp4",
        mimetype: "video/mp4",
        size: 300 * 1024 * 1024,
      };
      slack.fileBodies["https://files.slack.com/v"] = { body: video, type: "video/mp4" };
      // Before: anything Slack said was over 50 MB was refused (413) before it was even fetched.
      const res = await get("F0000051");
      expect(res.status).toBe(200);
      expect(Buffer.compare(Buffer.from(await res.arrayBuffer()), video)).toBe(0);
      // A text file is read whole to be masked: that one still has a cap.
      slack.files.F0000052 = {
        id: "F0000052",
        channels: [CHAN],
        url_private_download: "https://files.slack.com/t",
        name: "app.log",
        mimetype: "text/plain",
        size: 60 * 1024 * 1024,
      };
      const big = await get("F0000052");
      expect(big.status).toBe(413);
      expect(slack.fileBodies["https://files.slack.com/t"]).toBeUndefined();
      // A compressed body comes out of fetch decompressed: its compressed length isn't the file's.
      const fetchFile = slack.fetchFile.bind(slack);
      slack.fetchFile = async (u: string) =>
        u === "https://files.slack.com/v"
          ? new Response(video, { headers: { "content-type": "video/mp4", "content-encoding": "gzip", "content-length": "10" } })
          : fetchFile(u);
      const zipped = await get("F0000051");
      expect(zipped.headers.get("content-length")).toBeNull();
      expect(Buffer.compare(Buffer.from(await zipped.arrayBuffer()), video)).toBe(0);
      slack.fetchFile = fetchFile;
    });

    it("masks file names in a request and in history a worker reads", async () => {
      const w = await pairPriya();
      const file = { id: "F0000021", name: "jane@acme.com cv.pdf", title: "cv for 9876543210", size: 3 };
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> look`, ts: ts(), files: [file] } as never);
      await waitFor(() => w.got.requests.length === 1);
      const sent = w.got.requests[0]!.messages[0]!.files![0]!;
      expect(sent).toMatchObject({ id: "F0000021", name: "[email] cv.pdf" });
      expect(JSON.stringify(w.got.requests[0])).not.toMatch(/jane|9876543210/);

      slack.history = [{ ts: "1700000000.000001", user: BHANU, text: "here", files: [file] }];
      const hist = (await relay.callFor(PRIYA, "conversations.history", { channel: CHAN })) as { messages: Array<{ files: Array<{ name: string }> }> };
      expect(hist.messages[0]!.files[0]!.name).toBe("[email] cv.pdf");
    });
  });

  describe("follow-ups without a tag", () => {
    const THREAD = "1700000000.000500";
    /** Rebuilds the relay with the follow-up ask on (it's off by default). */
    async function withFollowUps() {
      await relay.stop();
      await new Promise((r) => server.close(r));
      relay = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "https://guide",
        now: () => now,
        log: () => {},
        reactionDelayMs: () => 0,
        followUpAsk: true,
      });
      server = createServer();
      relay.attach(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const w = await pairPriya();
      // Priya's Slacko answers in a thread in the shared channel.
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: THREAD, text: "Done, see the PR." });
      return w;
    }
    const inThread = (user: string, text: string) => relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user, text, ts: ts(), thread_ts: THREAD });
    const asks = () => slack.of("chat.postEphemeral").filter((c) => c.args.blocks);
    const askId = () => asks().at(-1)!.args.blocks[1].elements[0].value as string;

    it("asks only the sender, in the thread, and sends nothing until they say yes", async () => {
      const w = await withFollowUps();
      await inThread(PRIYA, "can you also add a test for the empty case?");
      await waitFor(() => asks().length === 1);
      const ask = asks()[0]!.args;
      expect(ask).toMatchObject({ channel: CHAN, user: PRIYA, thread_ts: THREAD });
      expect(ask.text).toContain("was that message for me?");
      await new Promise((r) => setTimeout(r, 80));
      expect(w.got.requests).toHaveLength(0);

      // Bhanu can't answer Priya's ask, even with the right id.
      expect(await relay.onFollowUpAnswer({ actionId: FOLLOW_UP_ACTIONS.yes, value: askId(), userId: BHANU })).toContain("for someone else");
      expect(await relay.onFollowUpAnswer({ actionId: FOLLOW_UP_ACTIONS.yes, value: askId(), userId: PRIYA })).toContain("passed to your Cookie");
      await waitFor(() => w.got.requests.length === 1);
      expect(w.got.requests[0]!.messages.map((m) => m.text)).toEqual(["can you also add a test for the empty case?"]);
      // A second click on the same ask does nothing.
      expect(await relay.onFollowUpAnswer({ actionId: FOLLOW_UP_ACTIONS.yes, value: askId(), userId: PRIYA })).toContain("expired");
      await new Promise((r) => setTimeout(r, 50));
      expect(w.got.requests).toHaveLength(1);
    });

    it("drops the messages on No", async () => {
      const w = await withFollowUps();
      await inThread(PRIYA, "and rename the helper");
      await waitFor(() => asks().length === 1);
      expect(await relay.onFollowUpAnswer({ actionId: FOLLOW_UP_ACTIONS.no, value: askId(), userId: PRIYA })).toContain("leave those");
      await new Promise((r) => setTimeout(r, 50));
      expect(w.got.requests).toHaveLength(0);
    });

    it("asks once per burst, and folds later bursts into the open ask", async () => {
      const w = await withFollowUps();
      await inThread(PRIYA, "one more thing:");
      await inThread(PRIYA, "the button colour is off");
      await waitFor(() => asks().length === 1);
      expect(asks()[0]!.args.text).toContain("were those 2 messages for me?");
      await inThread(PRIYA, "also the footer");
      await new Promise((r) => setTimeout(r, 120));
      expect(asks()).toHaveLength(1);
      await relay.onFollowUpAnswer({ actionId: FOLLOW_UP_ACTIONS.yes, value: askId(), userId: PRIYA });
      await waitFor(() => w.got.requests.length === 1);
      expect(w.got.requests[0]!.messages).toHaveLength(3);
    });

    it("doesn't ask when the burst is for someone else, is only a thanks, or isn't from the owner", async () => {
      await withFollowUps();
      await inThread(PRIYA, "thanks!");
      await inThread(BHANU, "looks good to me, can you merge it?");
      await new Promise((r) => setTimeout(r, 100));
      await inThread(PRIYA, "fix the typo first");
      await inThread(PRIYA, `<@${BHANU}> this was for you`);
      await inThread(PRIYA, "<!here> please review");
      await new Promise((r) => setTimeout(r, 150));
      expect(asks()).toHaveLength(0);
    });

    it("doesn't ask after the 5-minute window, and an unanswered ask lapses", async () => {
      await withFollowUps();
      now += FOLLOW_UP_WINDOW_MS + 1;
      await inThread(PRIYA, "can you also update the docs?");
      await new Promise((r) => setTimeout(r, 80));
      expect(asks()).toHaveLength(0);

      // A new reply from her Slacko opens the window again.
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: THREAD, text: "Docs too?" });
      await inThread(PRIYA, "yes please update the docs");
      await waitFor(() => asks().length === 1);
      now += FOLLOW_UP_TTL_MS + 1;
      await relay.sweep();
      expect(await relay.onFollowUpAnswer({ actionId: FOLLOW_UP_ACTIONS.yes, value: askId(), userId: PRIYA })).toContain("expired");
    });

    it("counts an update to Slacko's post (the status line becoming the answer) as a reply", async () => {
      await withFollowUps();
      const posted = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: THREAD, text: "⏳ working" })) as { ts: string };
      now += FOLLOW_UP_WINDOW_MS - 1000;
      await relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts: posted.ts, text: "Here's the answer." });
      now += 2000; // past the window from the post, inside it from the update
      await inThread(PRIYA, "can you also check staging?");
      await waitFor(() => asks().length === 1);
    });

    it("an ask Slack didn't post isn't left open, so the next burst gets its own ask", async () => {
      const w = await withFollowUps();
      let failed = 0;
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method === "chat.postEphemeral" && args.blocks && !failed++) throw Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } });
        return realCall(method, args);
      };
      await inThread(PRIYA, "can you also check staging?");
      await waitFor(() => failed === 1);
      await inThread(PRIYA, "and prod please");
      await waitFor(() => asks().length === 1);
      expect(await relay.onFollowUpAnswer({ actionId: FOLLOW_UP_ACTIONS.yes, value: askId(), userId: PRIYA })).toContain("passed to your Cookie");
      await waitFor(() => w.got.requests.length === 1);
      expect(w.got.requests[0]!.messages.map((m) => m.text)).toEqual(["and prod please"]);
    });

    it("a tag cancels the open ask, so nothing is sent twice", async () => {
      const w = await withFollowUps();
      await inThread(PRIYA, "can you also check staging?");
      await waitFor(() => asks().length === 1);
      const id = askId();
      await inThread(PRIYA, `<@${BOT}> and prod too`);
      await waitFor(() => w.got.requests.length === 1);
      expect(await relay.onFollowUpAnswer({ actionId: FOLLOW_UP_ACTIONS.yes, value: id, userId: PRIYA })).toContain("expired");
      await new Promise((r) => setTimeout(r, 50));
      expect(w.got.requests).toHaveLength(1);
    });

    it("can be turned off", async () => {
      await relay.stop();
      await new Promise((r) => server.close(r));
      relay = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "https://guide",
        now: () => now,
        log: () => {},
        reactionDelayMs: () => 0,
        followUpAsk: false,
      });
      server = createServer();
      relay.attach(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const w = await pairPriya();
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, thread_ts: THREAD, text: "Done." });
      await inThread(PRIYA, "can you also add tests?");
      await new Promise((r) => setTimeout(r, 80));
      expect(asks()).toHaveLength(0);
      expect(w.got.requests).toHaveLength(0);
    });
  });

  describe("the read window", () => {
    const THREAD = "1700000000.000100";
    const code = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (err) => slackErrorCode(err) ?? (err as Error).message,
      );
    /** Priya's worker with one request delivered: a tag in `channel`, in `thread` when given. */
    async function asked(where: { channel?: string; thread?: string; text?: string } = {}) {
      const w = await pairPriya();
      const msg = {
        channel: where.channel ?? CHAN,
        channel_type: "channel",
        user: PRIYA,
        text: `<@${BOT}> ${where.text ?? "what changed?"}`,
        ts: ts(),
        ...(where.thread ? { thread_ts: where.thread } : {}),
      };
      await relay.onSlackMessage(msg);
      await waitFor(() => w.got.requests.length === 1);
      return { w, msg, adapter: new SlackAdapter(w.client) };
    }
    /** Replies come back `per` at a time, `total` in all, with a cursor while there are more. */
    function pagedThread(per: number, total: number) {
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method !== "conversations.replies") return realCall(method, args);
        slack.calls.push({ method, args });
        const from = Number(args.cursor ?? 0);
        const n = Math.min(per, total - from);
        const messages = Array.from({ length: n }, (_, i) => ({ ts: `${1600000000 + from + i}.000100`, user: BHANU, text: `m${from + i}` }));
        return { ok: true, messages, ...(from + n < total ? { response_metadata: { next_cursor: String(from + n) } } : {}) };
      };
    }

    it("a top-level tag opens the channel's last 24 hours, read exactly as the worker reads it", async () => {
      const { msg, adapter } = await asked();
      const convo = await adapter.conversation(CHAN, msg.ts, null, { botName: "Cookie", botUserId: BOT });
      expect(convo.history).toBeUndefined();
      expect(slack.of("conversations.history").at(-1)!.args).toEqual({
        channel: CHAN,
        latest: msg.ts,
        oldest: String(Number(msg.ts) - 24 * 3600),
        limit: 50,
      });
    });

    it("cuts every history read down to the window: older, longer, paged or missing bounds", async () => {
      const { msg } = await asked();
      const start = (Number(msg.ts) - 24 * 3600).toFixed(6);
      await relay.callFor(PRIYA, "conversations.history", { channel: CHAN, oldest: "1000000000.000000", limit: 1000, cursor: "next" });
      expect(slack.of("conversations.history").at(-1)!.args).toEqual({ channel: CHAN, latest: msg.ts, oldest: start, limit: 50 });
      // Nothing given: Slack's defaults (100, all of history) would apply, so the relay sets them.
      await relay.callFor(PRIYA, "conversations.history", { channel: CHAN });
      expect(slack.of("conversations.history").at(-1)!.args).toEqual({ channel: CHAN, latest: msg.ts, oldest: start, limit: 50 });
      // After the request, or before the window: not open.
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN, latest: `${Math.floor(Number(msg.ts)) + 60}.000100` }))).toBe(
        "no_open_request",
      );
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN, latest: "1600000000.000100" }))).toBe("no_open_request");
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN, latest: "yesterday" }))).toBe("invalid_arguments: latest");
    });

    it("refuses reads with no request: another channel, another thread, another owner, or a forged run report", async () => {
      const { w } = await asked();
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: SOLO }))).toBe("no_open_request");
      expect(await code(relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: THREAD }))).toBe("no_open_request");
      // Bhanu is in the channel too, but nothing was sent to his worker.
      expect(await code(relay.callFor(BHANU, "conversations.history", { channel: CHAN }))).toBe("no_open_request");
      // A worker's own report of a run somewhere opens nothing there.
      w.client.report([{ id: "r1", status: "running", source: "slack", channel: SOLO, updatedAt: now, turns: 0 }]);
      await waitFor(() => db.runs().length === 1);
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: SOLO }))).toBe("no_open_request");
      expect(await code(relay.callFor(PRIYA, "conversations.replies", { channel: SOLO, ts: THREAD, cursor: "x" }))).toBe("no_open_request");
    });

    it("a tag in a thread opens that thread, page by page as far as the worker reads, and no history", async () => {
      const { msg, adapter } = await asked({ thread: THREAD });
      // Short pages: the worker stops once it has 1000, as it always has.
      pagedThread(150, 1100);
      const convo = await adapter.conversation(CHAN, msg.ts, THREAD, { botName: "Cookie", botUserId: BOT });
      expect(convo.history).toBe("partial");
      const pages = slack.of("conversations.replies");
      expect(pages).toHaveLength(7);
      expect(pages.every((p) => p.args.limit === 200 && p.args.ts === THREAD)).toBe(true);
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN }))).toBe("no_open_request");
      // A bigger page than the worker asks for is cut to 200.
      await relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: THREAD, limit: 1000 });
      expect(slack.of("conversations.replies").at(-1)!.args.limit).toBe(200);
    });

    it("stops paging through a thread past what a pickup reads, until a new request there", async () => {
      const { w } = await asked({ thread: THREAD });
      pagedThread(200, 100_000);
      let cursor: string | undefined;
      let refused = "";
      for (let i = 0; i < 20 && !refused; i++) {
        try {
          const page = (await relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: THREAD, cursor })) as any;
          cursor = page.response_metadata?.next_cursor;
        } catch (err) {
          refused = (err as Error).message;
        }
      }
      expect(refused).toBe("read_limit");
      expect(slack.of("conversations.replies")).toHaveLength(12);
      // Another tag in the thread opens it again.
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> and now?`, ts: ts(), thread_ts: THREAD });
      await waitFor(() => w.got.requests.length === 2);
      expect(await code(relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: THREAD, cursor }))).toBe("ok");
    });

    it("a worker that never acknowledges its request can't reopen the read cap or windows by reconnecting", async () => {
      db.allow(PRIYA);
      db.redeem(db.createCode(hashKeyOf(KEY_A)).code, PRIYA, hashKeyOf(KEY_A));
      // A raw socket never sends `ack`, so each drop puts the request back in the queue.
      const open = async () => {
        const w = rawWorker(KEY_A);
        await waitFor(() => w.got.messages.some((m) => m.type === "hello"));
        return w;
      };
      let w = await open();
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> hi`, ts: ts(), thread_ts: THREAD });
      await waitFor(() => w.got.messages.some((m) => m.type === "request"));
      pagedThread(200, 100_000);
      const readAll = async () => {
        let pages = 0;
        for (;;) {
          const r = await code(relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: THREAD }));
          if (r !== "ok") return { pages, r };
          pages++;
        }
      };
      expect(await readAll()).toEqual({ pages: 12, r: "read_limit" });
      // Reconnecting gets the request again, but the cap it spent stays spent.
      w.ws.close();
      await waitFor(() => w.got.closed);
      w = await open();
      await waitFor(() => w.got.messages.some((m) => m.type === "request"));
      // Before: 12 more pages, every time.
      expect(await readAll()).toEqual({ pages: 0, r: "read_limit" });
      // And the windows still close a day after the request was first sent.
      now += READ_GRANT_MAX_MS + 1000;
      w.ws.close();
      await waitFor(() => w.got.closed);
      w = await open();
      expect(await code(relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: THREAD }))).toBe("no_open_request");
      w.ws.close();
    });

    it("stops resending a request its worker never acknowledges, and says it wasn't delivered", async () => {
      db.allow(PRIYA);
      db.redeem(db.createCode(hashKeyOf(KEY_A)).code, PRIYA, hashKeyOf(KEY_A));
      const msg = { channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> hi`, ts: ts(), thread_ts: THREAD };
      let requests = 0;
      for (let i = 0; i < MAX_SENDS + 2; i++) {
        const w = rawWorker(KEY_A);
        await waitFor(() => w.got.messages.some((m) => m.type === "hello"));
        if (i === 0) await relay.onSlackMessage(msg);
        await new Promise((r) => setTimeout(r, 50));
        requests += w.got.messages.filter((m) => m.type === "request").length;
        w.ws.close();
        await waitFor(() => w.got.closed);
      }
      expect(requests).toBe(MAX_SENDS);
      await waitFor(() => slack.texts("chat.postEphemeral").includes(relayLines.dropped));
      // Recorded as dropped for want of an acknowledgement, not as waiting too long.
      expect(db.events().find((e) => e.kind === "request")).toMatchObject({ user: PRIYA, channel: CHAN, detail: "dropped_unacked" });
    });

    it("counts what Slack returned against a thread's cap, not the page asked for", async () => {
      await asked({ thread: THREAD });
      // Short pages of 100: the 2,400 cap allows 24 of them, not 12.
      pagedThread(100, 100_000);
      let pages = 0;
      let cursor: string | undefined;
      for (;;) {
        try {
          const page = (await relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: THREAD, cursor })) as any;
          cursor = page.response_metadata?.next_cursor;
          pages++;
        } catch (err) {
          expect((err as Error).message).toBe("read_limit");
          break;
        }
      }
      expect(pages).toBe(24);
    });

    it("counts what Slack returned against a channel window: a short read leaves room for more", async () => {
      const { msg } = await asked();
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "conversations.history"
          ? { ok: true, messages: Array.from({ length: 10 }, (_, i) => ({ ts: `${1600000000 + i}.000100`, text: "x" })) }
          : realCall(method, args);
      // 10 messages a read: 15 of them fit under the 150 cap.
      const results: string[] = [];
      for (let i = 0; i < 20; i++) results.push(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN, latest: msg.ts })));
      expect(results.filter((r) => r === "ok")).toHaveLength(15);
      expect(results.at(-1)).toBe("read_limit");
    });

    it("reads sent all at once can't overrun a grant's cap", async () => {
      const { msg } = await asked();
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "conversations.history"
          ? { ok: true, messages: Array.from({ length: 50 }, (_, i) => ({ ts: `${1600000000 + i}.000100`, text: "x" })) }
          : realCall(method, args);
      const results = await Promise.all(
        Array.from({ length: 10 }, () => code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN, latest: msg.ts }))),
      );
      // 150 messages for a channel window: three reads of 50.
      expect(results.filter((r) => r === "ok")).toHaveLength(3);
      expect(results.filter((r) => r === "read_limit")).toHaveLength(7);
    });

    it("a read asking for limit 0 reserves the full page, so it can't slip past the cap", async () => {
      await asked({ thread: THREAD });
      const realCall = slack.call.bind(slack);
      // Slack may treat 0 as "its default page".
      slack.call = async (method, args) => {
        if (method !== "conversations.replies") return realCall(method, args);
        slack.calls.push({ method, args });
        return { ok: true, messages: Array.from({ length: 200 }, (_, i) => ({ ts: `${1600000000 + i}.000100`, text: "x" })) };
      };
      // Before: limit 0 reserved nothing, so all of these passed the cap check.
      const results = await Promise.all(
        Array.from({ length: 20 }, () => code(relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: THREAD, limit: 0 }))),
      );
      expect(results.filter((r) => r === "ok")).toHaveLength(12);
      expect(slack.of("conversations.replies").map((c) => c.args.limit)).toEqual(Array(12).fill(200));
    });

    it("limit 0 on channel reads sent all at once still stops at the window's cap", async () => {
      const { msg } = await asked();
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "conversations.history"
          ? { ok: true, messages: Array.from({ length: 50 }, (_, i) => ({ ts: `${1600000000 + i}.000100`, text: "x" })) }
          : realCall(method, args);
      const results = await Promise.all(
        Array.from({ length: 10 }, () => code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN, latest: msg.ts, limit: 0 }))),
      );
      expect(results.filter((r) => r === "ok")).toHaveLength(3);
      expect(results.filter((r) => r === "read_limit")).toHaveLength(7);
    });

    it("limit 0 on a linked message's replies asks Slack for the linked limit", async () => {
      const LINKED = "1700000500.000100";
      await asked({ text: `look at https://x.slack.com/archives/${SOLO}/p${LINKED.replace(".", "")}` });
      await relay.callFor(PRIYA, "conversations.replies", { channel: SOLO, ts: LINKED, limit: 0 });
      expect(slack.of("conversations.replies").at(-1)!.args.limit).toBe(51);
    });

    it("a DM, and a follow-up under a top-level message, read as before", async () => {
      const { w, msg, adapter } = await asked();
      expect((await adapter.conversation(CHAN, msg.ts, msg.ts, { botName: "Cookie", botUserId: BOT })).history).toBeUndefined();
      expect(slack.of("conversations.replies").at(-1)!.args).toMatchObject({ channel: CHAN, ts: msg.ts });
      const at = ts();
      await relay.onSlackMessage({ channel: DM_PRIYA, channel_type: "im", user: PRIYA, text: "and the docs?", ts: at });
      await waitFor(() => w.got.requests.length === 2);
      expect((await adapter.conversation(DM_PRIYA, at, null, { botName: "Cookie", botUserId: BOT })).history).toBeUndefined();
      expect(slack.of("conversations.history").at(-1)!.args).toMatchObject({ channel: DM_PRIYA, latest: at, limit: 50 });
    });

    it("a pasted message link opens just that message and the replies under it", async () => {
      const LINKED = "1700000500.000100";
      const REPLY = "1700000600.000100";
      const IN_THREAD = "1700000650.000100";
      const PARENT = "1700000550.000100";
      const links = [
        `https://x.slack.com/archives/${SOLO}/p${LINKED.replace(".", "")}`,
        `<https://x.slack.com/archives/${SOLO}/p${IN_THREAD.replace(".", "")}?thread_ts=${PARENT}&amp;cid=${SOLO}|a reply>`,
        `https://x.slack.com/archives/${SOLO}/p${REPLY.replace(".", "")}`,
      ];
      const { adapter } = await asked({ text: `look at ${links.join(" and ")}` });
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        slack.calls.push({ method, args });
        if (method === "conversations.history")
          return { ok: true, messages: args.latest === LINKED ? [{ ts: LINKED, user: BHANU, text: "the bug", reply_count: 2 }] : [] };
        if (method === "conversations.replies") {
          if (args.ts === PARENT)
            return {
              ok: true,
              messages: [
                { ts: PARENT, text: "q" },
                { ts: IN_THREAD, user: BHANU, text: "in a thread" },
              ],
            };
          if (args.ts === REPLY) return { ok: true, messages: [{ ts: REPLY, user: BHANU, text: "a reply linked alone" }] };
          return {
            ok: true,
            messages: [
              { ts: LINKED, text: "the bug" },
              { ts: "1700000501.000100", user: BHANU, text: "me too" },
            ],
          };
        }
        return realCall(method, args);
      };
      expect(await adapter.linkedMessage({ channel: SOLO, ts: LINKED })).toMatchObject({ text: "the bug", replies: [{ text: "me too" }] });
      expect(await adapter.linkedMessage({ channel: SOLO, ts: IN_THREAD, threadTs: PARENT })).toMatchObject({ text: "in a thread" });
      expect(await adapter.linkedMessage({ channel: SOLO, ts: REPLY })).toMatchObject({ text: "a reply linked alone" });
      expect(slack.of("conversations.history")[0]!.args).toEqual({ channel: SOLO, latest: LINKED, oldest: LINKED, inclusive: true, limit: 1 });
      // Nothing else in that channel, no more than the worker reads, and no paging.
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: SOLO }))).toBe("no_open_request");
      expect(await code(relay.callFor(PRIYA, "conversations.replies", { channel: SOLO, ts: THREAD }))).toBe("no_open_request");
      expect(await code(relay.callFor(PRIYA, "conversations.replies", { channel: SOLO, ts: LINKED, cursor: "x" }))).toBe("invalid_arguments: cursor");
      await relay.callFor(PRIYA, "conversations.replies", { channel: SOLO, ts: LINKED, limit: 200 });
      expect(slack.of("conversations.replies").at(-1)!.args.limit).toBe(51);
      // A link to a channel Priya isn't in stays refused as before.
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: SECRET, latest: LINKED }))).toBe("not_in_channel");
    });

    it("opens at most 10 pasted links per message, and keeps at most 200 grants per person", async () => {
      const link = (n: number) => `https://x.slack.com/archives/${SOLO}/p${1700001000 + n}000100`;
      const linkTs = (n: number) => `${1700001000 + n}.000100`;
      const read = (n: number) => code(relay.callFor(PRIYA, "conversations.history", { channel: SOLO, latest: linkTs(n) }));
      // Twelve links in one message: the first ten open, the rest don't.
      const { w } = await asked({ text: `see ${Array.from({ length: 12 }, (_, i) => link(i)).join(" ")}` });
      expect(await read(9)).toBe("ok");
      expect(await read(10)).toBe("no_open_request");
      expect(await read(11)).toBe("no_open_request");
      // Many more requests, ten links each: the oldest grants go once there are 200.
      for (let r = 1; r <= 21; r++) {
        await relay.onSlackMessage({
          channel: CHAN,
          channel_type: "channel",
          user: PRIYA,
          text: `<@${BOT}> and ${Array.from({ length: 10 }, (_, i) => link(100 * r + i)).join(" ")}`,
          ts: ts(),
        });
        await waitFor(() => w.got.requests.length === r + 1);
      }
      expect(await read(0)).toBe("no_open_request");
      expect(await read(2109)).toBe("ok");
    });

    it("lapses after 30 minutes, unless the worker reports the request still going there (up to a day)", async () => {
      const { w, msg } = await asked();
      now += READ_GRANT_MS;
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN }))).toBe("no_open_request");
      now -= READ_GRANT_MS;
      w.client.report([{ id: "r1", status: "running", source: "slack", channel: CHAN, updatedAt: now, turns: 0 }]);
      await waitFor(() => db.runs().length === 1);
      now += READ_GRANT_MS;
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN, latest: msg.ts }))).toBe("ok");
      now += READ_GRANT_MAX_MS;
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN }))).toBe("no_open_request");
      // A finished run doesn't keep it open.
      now -= READ_GRANT_MAX_MS;
      w.client.report([{ id: "r1", status: "done", source: "slack", channel: CHAN, updatedAt: now, turns: 1 }]);
      await waitFor(() => db.runs()[0]?.status === "done");
      expect(await code(relay.callFor(PRIYA, "conversations.history", { channel: CHAN }))).toBe("no_open_request");
    });
  });

  describe("channels shared with another organisation", () => {
    it("knows a shared channel from Slack's flags, erring toward shared", () => {
      expect(sharedOutside({ is_ext_shared: true })).toBe(true);
      expect(sharedOutside({ is_pending_ext_shared: true })).toBe(true);
      expect(sharedOutside({ is_shared: true })).toBe(true);
      expect(sharedOutside({ is_shared: true, is_org_shared: true })).toBe(false);
      expect(sharedOutside({ is_channel: true })).toBe(false);
      expect(sharedOutside(undefined)).toBe(false);
    });

    it("a tag there isn't passed on: the sender is told privately, once a day, with no reaction", async () => {
      slack.shared[CHAN] = { is_ext_shared: true };
      const w = await pairPriya();
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> fix it`, ts: ts() });
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> please`, ts: ts() });
      await new Promise((r) => setTimeout(r, 80));
      expect(w.got.requests).toHaveLength(0);
      expect(slack.texts("chat.postEphemeral")).toEqual([relayLines.external]);
      expect(slack.of("reactions.add")).toHaveLength(0);
      // A channel of this workspace's own still works.
      await relay.onSlackMessage({ channel: SOLO, channel_type: "channel", user: PRIYA, text: `<@${BOT}> hi`, ts: ts() });
      await waitFor(() => w.got.requests.length === 1);
    });

    it("refuses a sender from another Slack team, even in a DM", async () => {
      const logs: string[] = [];
      const other = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "g",
        now: () => now,
        log: (m) => logs.push(m),
        teamId: "T0HOME01",
      });
      try {
        db.allow(PRIYA);
        await other.onSlackMessage({ channel: DM_PRIYA, channel_type: "im", user: PRIYA, user_team: "T0OTHER1", text: "hi", ts: ts() });
        // Before: told "This channel is shared with another organisation… ask me in a DM", in a DM.
        expect(slack.texts("chat.postEphemeral")).toEqual([relayLines.externalSender(ADMIN)]);
        expect(relayLines.externalSender(ADMIN)).not.toMatch(/in a DM|shared/);
        // Logged, so a refusal never looks like a dead bot.
        expect(logs).toContain(`security request_refused user=${PRIYA} channel=${DM_PRIYA} reason="sender from another Slack team"`);
        // Only logged: anyone outside the workspace can cause it, so it isn't kept in relay.db.
        expect(db.events().some((e) => e.detail?.startsWith("request_refused"))).toBe(false);
        // Their own team: on as usual (here, "not set up", since Priya has no worker).
        await other.onSlackMessage({ channel: DM_PRIYA, channel_type: "im", user: PRIYA, user_team: "T0HOME01", text: "hi", ts: ts() });
        await waitFor(() => slack.texts("chat.postEphemeral").length === 2);
        expect(slack.texts("chat.postEphemeral")[1]).not.toBe(relayLines.externalSender(ADMIN));
      } finally {
        await other.stop();
      }
    });

    it("refuses a tag added by editing from a sender in another Slack team, even when Slack won't say whether the channel is shared", async () => {
      const logs: string[] = [];
      const other = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "g",
        now: () => now,
        log: (m) => logs.push(m),
        teamId: "T0HOME01",
      });
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "conversations.info" ? Promise.reject(Object.assign(new Error("fatal_error"), { data: { error: "fatal_error" } })) : realCall(method, args);
      try {
        db.allow(PRIYA);
        // The outer event has no user_team: only the edited message inside it says which team.
        await other.onSlackMessage({
          channel: CHAN,
          channel_type: "channel",
          subtype: "message_changed",
          message: { user: PRIYA, user_team: "T0OTHER1", text: `<@${BOT}> also lint.`, ts: "1700000200.000002", edited: { user: PRIYA } },
          previous_message: { user: PRIYA, user_team: "T0OTHER1", text: "also lint.", ts: "1700000200.000002" },
          ts: ts(),
        });
        expect(logs).toContain(`security request_refused user=${PRIYA} channel=${CHAN} reason="sender from another Slack team"`);
        expect(slack.texts("chat.postEphemeral")).toEqual([relayLines.externalSender(ADMIN)]);
      } finally {
        await other.stop();
      }
    });

    it("workers can't read a shared channel, even through a pasted link", async () => {
      slack.shared[SOLO] = { is_ext_shared: true };
      const w = await pairPriya();
      const link = `https://x.slack.com/archives/${SOLO}/p1700000500000100`;
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> see ${link}`, ts: ts() });
      await waitFor(() => w.got.requests.length === 1);
      expect(await new SlackAdapter(w.client).linkedMessage({ channel: SOLO, ts: "1700000500.000100" })).toBeNull();
      await expect(relay.callFor(PRIYA, "conversations.history", { channel: SOLO, latest: "1700000500.000100" })).rejects.toThrow("external_channel");
    });

    it("when Slack won't say whether a channel is shared, a read fails with an error the worker retries", async () => {
      const w = await pairPriya();
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "conversations.info" ? Promise.reject(Object.assign(new Error("fatal_error"), { data: { error: "fatal_error" } })) : realCall(method, args);
      // The tag still goes through (logged): what fails closed is the read.
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: `<@${BOT}> hi`, ts: ts() });
      await waitFor(() => w.got.requests.length === 1);
      const err = await w.client.call("conversations.history", { channel: CHAN }).catch((e) => e);
      expect(retryable(err)).toBe(true);
    });

    it("RELAY_ALLOW_EXTERNAL on: shared channels work like any other", async () => {
      slack.shared[CHAN] = { is_ext_shared: true };
      const open = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "g",
        now: () => now,
        log: () => {},
        allowExternal: true,
        teamId: "T0HOME01",
      });
      try {
        await open.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, user_team: "T0OTHER1", text: `<@${BOT}> hi`, ts: ts() });
        await waitFor(() => slack.texts("chat.postEphemeral").length === 1);
        expect(slack.texts("chat.postEphemeral")[0]).not.toBe(relayLines.external);
        expect(slack.of("conversations.info")).toHaveLength(0);
        expect(await open.callFor(PRIYA, "conversations.history", { channel: CHAN }).catch((e) => (e as Error).message)).toBe("no_open_request");
      } finally {
        await open.stop();
      }
    });
  });

  describe("call budget", () => {
    it("refuses a worker's posts past its budget with ratelimited, which the worker retries, and refills", async () => {
      const w = await pairPriya();
      const { capacity } = DEFAULT_BUDGETS.post;
      for (let i = 0; i < capacity; i++) await w.client.call("chat.postMessage", { channel: CHAN, text: `${i}` });
      const err = await w.client.call("chat.postMessage", { channel: CHAN, text: "one too many" }).catch((e) => e);
      expect(slackErrorCode(err)).toBe("ratelimited");
      expect(retryable(err)).toBe(true);
      expect(relay.rateStats()).toContainEqual({ owner: PRIYA, family: "post", tokens: 0, capacity, refusedLastHour: 1 });
      // Someone else's worker isn't held up, and reads have a budget of their own.
      await expect(relay.callFor(BHANU, "chat.postMessage", { channel: CHAN, text: "mine" })).resolves.toBeTruthy();
      await expect(relay.callFor(PRIYA, "users.info", { user: BHANU })).resolves.toBeTruthy();
      // A second later there's room for one more.
      now += 1000;
      await expect(w.client.call("chat.postMessage", { channel: CHAN, text: "later" })).resolves.toBeTruthy();
      await expect(w.client.call("chat.postMessage", { channel: CHAN, text: "too soon" })).rejects.toMatchObject({ data: { error: "ratelimited" } });
      // An hour on, the refusals have aged out and the bucket is full.
      now += 3600_000;
      expect(relay.rateStats()).toContainEqual({ owner: PRIYA, family: "post", tokens: capacity, capacity, refusedLastHour: 0 });
    });

    it("still deletes a finished run's status line when the post budget is spent", async () => {
      const code = (p: Promise<unknown>) =>
        p.then(
          () => "ok",
          (err) => slackErrorCode(err) ?? (err as Error).message,
        );
      db.allow(PRIYA);
      const stop = { buttons: [{ action: "run_stop", label: "Stop", ref: "run:r1" }] };
      const { ts: line } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "⏳ working", widget: stop })) as { ts: string };
      // The reply's parts take the last tokens, right before the line is removed.
      for (let i = 1; i < DEFAULT_BUDGETS.post.capacity; i++) await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: `part ${i}` });
      expect(await code(relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "one more" }))).toBe("ratelimited");
      // Before: refused too, and the line kept saying it was working, with its Stop button.
      await expect(relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: line })).resolves.toBeTruthy();
      expect(slack.of("chat.delete").at(-1)!.args).toEqual({ channel: CHAN, ts: line });
      // Only the owner's own posts: anything else is still refused.
      expect(await code(relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: "1700000000.000009" }))).toBe("not_your_message");
    });

    it("a post is deleted for free once: a repeat, even sent all at once, never reaches Slack", async () => {
      const code = (p: Promise<unknown>) =>
        p.then(
          () => "ok",
          (err) => slackErrorCode(err) ?? (err as Error).message,
        );
      db.allow(PRIYA);
      const { ts: one } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "a" })) as { ts: string };
      expect(await code(relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: one }))).toBe("ok");
      // Before: every repeat went to Slack, uncharged.
      expect(await code(relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: one }))).toBe("not_your_message");
      const { ts: two } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "b" })) as { ts: string };
      const results = await Promise.all(Array.from({ length: 20 }, () => code(relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: two }))));
      expect(results.filter((r) => r === "ok")).toHaveLength(1);
      expect(slack.of("chat.delete")).toHaveLength(2);
    });

    it("a delete Slack didn't make can be tried again; one of a message already gone can't", async () => {
      const code = (p: Promise<unknown>) =>
        p.then(
          () => "ok",
          (err) => slackErrorCode(err) ?? (err as Error).message,
        );
      db.allow(PRIYA);
      const { ts: line } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "⏳" })) as { ts: string };
      const realCall = slack.call.bind(slack);
      let fail = "ratelimited";
      slack.call = async (method, args) => {
        if (method !== "chat.delete" || !fail) return realCall(method, args);
        slack.calls.push({ method, args });
        throw Object.assign(new Error(fail), { data: { error: fail } });
      };
      expect(await code(relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: line }))).toBe("ratelimited");
      fail = "message_not_found";
      expect(await code(relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: line }))).toBe("message_not_found");
      expect(await code(relay.callFor(PRIYA, "chat.delete", { channel: CHAN, ts: line }))).toBe("not_your_message");
      expect(slack.of("chat.delete")).toHaveLength(2);
    });

    it("keeps one person's Tier 3 calls (edits, reactions, DM lookups) under Slack's 50 a minute", async () => {
      db.allow(PRIYA);
      const opened: string[] = [];
      for (let i = 0; i < 60; i++)
        opened.push(
          await relay.callFor(PRIYA, "conversations.open", { users: PRIYA }).then(
            () => "ok",
            (e) => (e as Error).message,
          ),
        );
      const ok = opened.filter((r) => r === "ok").length;
      // Before: all 60 went to Slack (the "other" kind allows 120 at once).
      expect(ok).toBeLessThan(50);
      expect(opened.at(-1)).toBe("ratelimited");
      // Its sustained rate is under the tier too.
      expect(DEFAULT_BUDGETS.edit.perSecond * 60).toBeLessThan(50);
      // Posts have a budget of their own.
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "still fine" })).resolves.toBeTruthy();
    });

    it("shows each person's refused calls on the admin page's Slack quota, by person across kinds of call", async () => {
      db.allow(PRIYA);
      const { capacity } = DEFAULT_BUDGETS.post;
      for (let i = 0; i < capacity; i++) await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: `${i}` });
      for (let i = 0; i < 2; i++) await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "over" }).catch(() => {});
      // Reads have their own bucket; their refusals add to the same person's count.
      for (let i = 0; i <= DEFAULT_BUDGETS.read.capacity; i++) await relay.callFor(PRIYA, "conversations.history", { channel: CHAN }).catch(() => {});
      await relay.callFor(BHANU, "users.info", { user: PRIYA });
      // Refused calls aren't counted as calls (before: they inflated "Calls"), only as refusals.
      // `lowest`: each one's emptiest budget now (PRIYA's post bucket is empty).
      expect(relay.quotaView().topOwners).toEqual([
        {
          owner: PRIYA,
          calls: capacity + DEFAULT_BUDGETS.read.capacity,
          refused: 3,
          refusedBy: { post: 2, read: 1 },
          lowest: { family: "post", tokens: 0, capacity },
        },
        { owner: BHANU, calls: 1, refused: 0, refusedBy: {}, lowest: expect.objectContaining({ tokens: expect.any(Number) }) },
      ]);
      // Past the top callers' 10 minutes, someone refused in the last hour is still listed.
      now += 11 * 60_000;
      expect(relay.quotaView().topOwners).toEqual([
        { owner: PRIYA, calls: 0, refused: 3, refusedBy: { post: 2, read: 1 }, lowest: expect.objectContaining({ family: expect.any(String) }) },
      ]);
    });

    it("gives history and thread reads a tighter budget than posts", async () => {
      db.allow(PRIYA);
      expect(DEFAULT_BUDGETS.read.perSecond).toBeLessThan(DEFAULT_BUDGETS.post.perSecond);
      // Refused reads still cost a token: a loop of them can't hammer Slack's member lookups.
      for (let i = 0; i < DEFAULT_BUDGETS.read.capacity; i++) await relay.callFor(PRIYA, "conversations.history", { channel: CHAN }).catch(() => {});
      await expect(relay.callFor(PRIYA, "conversations.history", { channel: CHAN })).rejects.toThrow("ratelimited");
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "still fine" })).resolves.toBeTruthy();
    });
    it("charges member lookups for conversations it doesn't know to the owner, so one worker can't spend Slack's reads", async () => {
      db.allow(PRIYA);
      // Slack doesn't know any of these conversations (made-up IDs).
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method === "conversations.info" && /^D9/.test(args.channel)) {
          slack.calls.push({ method, args });
          throw Object.assign(new Error("channel_not_found"), { data: { error: "channel_not_found" } });
        }
        return realCall(method, args);
      };
      // A conversation looked up a moment ago stays known (its list is kept for 2 minutes).
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "first" });
      const start = now;
      let n = 0;
      const id = (p: string) => `${p}9${String(++n).padStart(8, "0")}`;
      // A minute of a looping worker: cheap calls, each to a conversation the relay hasn't seen.
      while (now - start < 60_000 - 1000) {
        for (const [method, args] of [
          ["chat.getPermalink", { channel: id("C"), message_ts: "1700000000.000100" }],
          ["conversations.info", { channel: id("D") }],
          ["chat.postMessage", { channel: id("C"), text: "x" }],
        ] as const)
          await relay.callFor(PRIYA, method, args).catch(() => {});
        now += 50;
      }
      const lookups = slack.of("conversations.members").length + slack.of("conversations.info").length;
      // Before: about 250 conversations.members and 150 conversations.info calls in that minute.
      expect(lookups).toBeLessThanOrEqual(DEFAULT_BUDGETS.lookup.capacity + DEFAULT_BUDGETS.lookup.perSecond * 60 + 1);
      expect(lookups).toBeLessThan(50);
      // Someone else's worker still gets its own lookups.
      slack.members.C0OTHER1 = [BHANU, BOT];
      await expect(relay.callFor(BHANU, "chat.postMessage", { channel: "C0OTHER1", text: "mine" })).resolves.toBeTruthy();
      // And a conversation the relay already knows costs Priya no lookup.
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "known" })).resolves.toBeTruthy();
      expect(slack.of("conversations.members").filter((c) => c.args.channel === CHAN)).toHaveLength(1);
    });

    it("refuses an unknown conversation's lookup over budget as ratelimited (retryable), never as not in the channel", async () => {
      db.allow(PRIYA);
      for (let i = 0; i < DEFAULT_BUDGETS.lookup.capacity; i++) slack.members[`C1${String(i).padStart(7, "0")}`] = [PRIYA, BOT];
      for (let i = 0; i < DEFAULT_BUDGETS.lookup.capacity; i++)
        await relay.callFor(PRIYA, "chat.getPermalink", { channel: `C1${String(i).padStart(7, "0")}`, message_ts: "1700000000.000100" });
      slack.members.C2NEW001 = [PRIYA, BOT];
      const err = await relay.callFor(PRIYA, "chat.getPermalink", { channel: "C2NEW001", message_ts: "1700000000.000100" }).catch((e) => e);
      expect(slackErrorCode(err)).toBe("ratelimited");
      expect(retryable(err)).toBe(true);
      // An unknown DM too: not "not_in_channel", which a worker drops for good.
      const dmErr = await relay.callFor(PRIYA, "conversations.info", { channel: "D2NEW001" }).catch((e) => e);
      expect(slackErrorCode(dmErr)).toBe("ratelimited");
      // Lists already looked up still work.
      await expect(relay.callFor(PRIYA, "chat.getPermalink", { channel: "C1" + "0".repeat(7), message_ts: "1700000000.000100" })).resolves.toBeTruthy();
      // Refilled: the new channel goes through.
      now += 4000;
      await expect(relay.callFor(PRIYA, "chat.getPermalink", { channel: "C2NEW001", message_ts: "1700000000.000100" })).resolves.toBeTruthy();
    });

    it("charges each page of a long member list, and lets the list finish", async () => {
      db.allow(PRIYA);
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method !== "conversations.members" || args.channel !== "C0BIG001") return realCall(method, args);
        slack.calls.push({ method, args });
        const page = Number(args.cursor ?? 0);
        return {
          ok: true,
          members: page === 29 ? [PRIYA] : [`U9${String(page).padStart(7, "0")}`],
          response_metadata: { next_cursor: page < 29 ? String(page + 1) : "" },
        };
      };
      await expect(relay.callFor(PRIYA, "chat.postMessage", { channel: "C0BIG001", text: "hi" })).resolves.toBeTruthy();
      expect(slack.of("conversations.members").filter((c) => c.args.channel === "C0BIG001")).toHaveLength(30);
      // 30 pages from a bucket of 20: the next lookup waits for the debt.
      expect(relay.rateStats()).toContainEqual(expect.objectContaining({ owner: PRIYA, family: "lookup", tokens: DEFAULT_BUDGETS.lookup.capacity - 30 }));
      slack.members.C2NEW001 = [PRIYA, BOT];
      expect(slackErrorCode(await relay.callFor(PRIYA, "chat.postMessage", { channel: "C2NEW001", text: "x" }).catch((e) => e))).toBe("ratelimited");
    });

    it("remembers a conversation Slack doesn't know for a while, so asking again costs no Slack call; a join clears it", async () => {
      db.allow(PRIYA);
      const realCall = slack.call.bind(slack);
      let dmMissing = true;
      slack.call = async (method, args) => {
        if (method === "conversations.info" && args.channel === "D0GONE01" && dmMissing) {
          slack.calls.push({ method, args });
          throw Object.assign(new Error("channel_not_found"), { data: { error: "channel_not_found" } });
        }
        return realCall(method, args);
      };
      const code = (p: Promise<unknown>) =>
        p.then(
          () => "ok",
          (e) => slackErrorCode(e) ?? (e as Error).message,
        );
      for (let i = 0; i < 5; i++) {
        expect(await code(relay.callFor(PRIYA, "chat.postMessage", { channel: "C0GONE01", text: "x" }))).toBe("not_in_channel");
        expect(await code(relay.callFor(PRIYA, "chat.postMessage", { channel: "D0GONE01", text: "x" }))).toBe("not_in_channel");
      }
      // Before: five of each.
      expect(slack.of("conversations.members").filter((c) => c.args.channel === "C0GONE01")).toHaveLength(1);
      expect(slack.of("conversations.info").filter((c) => c.args.channel === "D0GONE01")).toHaveLength(1);
      // The bot is added to the channel: Slack says so, and the next post goes through at once.
      slack.members.C0GONE01 = [PRIYA, BOT];
      relay.onMembershipChange("C0GONE01");
      expect(await code(relay.callFor(PRIYA, "chat.postMessage", { channel: "C0GONE01", text: "x" }))).toBe("ok");
      // Past the 2 minutes, the DM is asked about again.
      dmMissing = false;
      slack.call = async (method, args) =>
        method === "conversations.info" && args.channel === "D0GONE01"
          ? (slack.calls.push({ method, args }), { ok: true, channel: { id: args.channel, user: PRIYA } })
          : realCall(method, args);
      now += 2 * 60_000 + 1;
      expect(await code(relay.callFor(PRIYA, "chat.postMessage", { channel: "D0GONE01", text: "x" }))).toBe("ok");
      // A Slack outage isn't remembered: the next call asks again.
      slack.call = async (method, args) => {
        if (method === "conversations.members" && args.channel === "C0DOWN01") {
          slack.calls.push({ method, args });
          throw Object.assign(new Error("service_unavailable"), { data: { error: "service_unavailable" } });
        }
        return realCall(method, args);
      };
      expect(await code(relay.callFor(PRIYA, "chat.postMessage", { channel: "C0DOWN01", text: "x" }))).toBe("service_unavailable");
      expect(await code(relay.callFor(PRIYA, "chat.postMessage", { channel: "C0DOWN01", text: "x" }))).toBe("service_unavailable");
      expect(slack.of("conversations.members").filter((c) => c.args.channel === "C0DOWN01")).toHaveLength(2);
    });

    it("answers a file download or upload 429 when the owner is out of lookups, not 403", async () => {
      db.allow(PRIYA);
      await pairPriya();
      for (let i = 0; i < DEFAULT_BUDGETS.lookup.capacity; i++) slack.members[`C1${String(i).padStart(7, "0")}`] = [PRIYA, BOT];
      for (let i = 0; i < DEFAULT_BUDGETS.lookup.capacity; i++)
        await relay.callFor(PRIYA, "chat.getPermalink", { channel: `C1${String(i).padStart(7, "0")}`, message_ts: "1700000000.000100" }).catch(() => {});
      slack.members.C3FILE01 = [PRIYA, BOT];
      slack.files.F0LOOKUP1 = { id: "F0LOOKUP1", name: "a.png", channels: ["C3FILE01"], url_private: "https://files.slack.com/a.png", size: 10 };
      const auth = { Authorization: `Bearer ${KEY_A}` };
      const down = await fetch(`${url}/files/F0LOOKUP1`, { headers: auth });
      expect(down.status).toBe(429);
      expect(down.headers.get("retry-after")).toBe("1");
      const up = await fetch(`${url}/upload?channel=C3FILE01&filename=a.txt`, { method: "POST", body: "x", headers: auth });
      expect(up.status).toBe(429);
      now += 10_000;
      expect((await fetch(`${url}/files/F0LOOKUP1`, { headers: auth })).status).toBe(200);
    });
  });

  describe("personal details", () => {
    it("are masked in requests, in what a worker reads, and in what it posts", async () => {
      const w = await pairPriya();
      await dm(PRIYA, DM_PRIYA, "email jane@example.com and call 9876543210");
      await waitFor(() => w.got.requests.length === 1);
      expect(w.got.requests[0]!.messages[0]!.text).toBe("email [email] and call [phone]");
      // A request in the thread, so the worker may read it.
      await relay.onSlackMessage({
        channel: CHAN,
        channel_type: "channel",
        user: PRIYA,
        text: `<@${BOT}> see above`,
        ts: ts(),
        thread_ts: "1700000000.000100",
      });
      await waitFor(() => w.got.requests.length === 2);

      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) =>
        method === "conversations.replies"
          ? {
              ok: true,
              messages: [{ ts: "1700000000.000100", user: BHANU, text: "my PAN is ABCPE1234F", attachments: [{ text: "card 4111 1111 1111 1111" }] }],
            }
          : method === "users.info"
            ? {
                ok: true,
                user: { id: args.user, name: "b", is_bot: false, profile: { display_name: "Bhanu", email: "bhanu@example.com", phone: "+91 98765 43210" } },
              }
            : realCall(method, args);
      const replies = (await relay.callFor(PRIYA, "conversations.replies", { channel: CHAN, ts: "1700000000.000100" })) as any;
      expect(replies.messages[0].text).toBe("my PAN is [pan]");
      expect(replies.messages[0].attachments[0].text).toBe("card [card]");
      const info = (await relay.callFor(PRIYA, "users.info", { user: BHANU })) as any;
      expect(info.user.profile).toEqual({ display_name: "Bhanu", real_name: undefined });

      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "Sent it to jane@example.com" });
      const posted = slack.of("chat.postMessage").at(-1)!.args;
      expect(posted.text).toBe("Sent it to [email]");
      expect(JSON.stringify(posted.blocks)).not.toContain("jane@example.com");
    });

    it("tokens and keys are masked in what a worker posts: text, footer, buttons and files", async () => {
      await pairPriya();
      const token = `ghp_${"a1B2".repeat(9)}`;
      const stop = { buttons: [{ action: "run_stop", label: `Stop ${token}`, ref: "run:r1" }] };
      // Before: posted to Slack as it was.
      const { ts: at } = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: `here: ${token}`, footer: `t ${token}`, widget: stop })) as {
        ts: string;
      };
      const posted = slack.of("chat.postMessage").at(-1)!.args;
      expect(posted.text).toBe("here: [token]");
      expect(JSON.stringify(posted.blocks)).not.toContain(token);
      await relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts: at, text: `now xoxb-1234567890-abcdefghij` });
      expect(slack.of("chat.update").at(-1)!.args.text).toBe("now [token]");
      const up = await fetch(`${url}/upload?channel=${CHAN}&filename=${token}.txt&title=${encodeURIComponent(`log ${token}`)}`, {
        method: "POST",
        body: `GITHUB_TOKEN=${token}\n`,
        headers: { Authorization: `Bearer ${KEY_A}` },
      });
      expect(up.status).toBe(200);
      const file = slack.uploads.at(-1)!;
      expect(file.file.toString()).toBe("GITHUB_TOKEN=[token]\n");
      expect(file.title).toBe("log [token]");
      expect(file.filename).not.toContain(token);
    });

    it("a worker never sends its own relay key, which the relay can't recognise, in a post or a file", async () => {
      const w = await pairPriya();
      await w.client.call("chat.postMessage", { channel: CHAN, text: `my key is ${KEY_A}`, footer: KEY_A });
      const posted = slack.of("chat.postMessage").at(-1)!.args;
      expect(posted.text).toBe("my key is [token]");
      expect(JSON.stringify(posted.blocks)).not.toContain(KEY_A);
      const dir = mkdtempSync(path.join(os.tmpdir(), "key-"));
      writeFileSync(path.join(dir, "key"), `${KEY_A}\n`);
      const uploads = slack.uploads.length;
      await expect(w.client.upload(CHAN, "1700000000.000001", [{ path: path.join(dir, "key"), title: "key" }])).rejects.toThrow(
        "holds this machine's relay key",
      );
      expect(slack.uploads).toHaveLength(uploads);
    });

    it("a worker never sends its own relay key in an edit, a widget, or a file's name and title", async () => {
      const w = await pairPriya();
      const { ts: at } = (await w.client.call("chat.postMessage", { channel: CHAN, text: "⏳" })) as { ts: string };
      // Most agent text reaches Slack as edits: the status line, and the final reply that replaces it.
      await w.client.call("chat.update", { channel: CHAN, ts: at, text: `now ${KEY_A}`, footer: KEY_A });
      const edit = slack.of("chat.update").at(-1)!.args;
      expect(edit.text).toBe("now [token]");
      expect(JSON.stringify(edit.blocks)).not.toContain(KEY_A);
      // Before: a widget's labels went as they were.
      const widget = {
        buttons: [{ action: "run_stop", label: `Stop ${KEY_A}`, ref: "run:r1" }],
        links: [{ label: KEY_A, url: `https://example.com/?k=${KEY_A}` }],
      };
      await w.client.call("chat.postMessage", { channel: CHAN, text: "with buttons", widget });
      expect(JSON.stringify(slack.of("chat.postMessage").at(-1)!.args)).not.toContain(KEY_A);
      // And a file's name and title.
      const dir = mkdtempSync(path.join(os.tmpdir(), "key-"));
      const file = path.join(dir, `${KEY_A}.txt`);
      writeFileSync(file, "harmless\n");
      await w.client.upload(CHAN, "1700000000.000001", [{ path: file, title: `log ${KEY_A}` }]);
      const up = slack.uploads.at(-1)!;
      expect(up.title).toBe("log [token]");
      expect(up.filename).not.toContain(KEY_A);
    });

    it("link targets in widgets and footers are masked like message text; ordinary links are left alone", async () => {
      await pairPriya();
      const token = `ghp_${"a1B2".repeat(9)}`;
      const leaky = `https://example.com/x?e=bhanu.k@acme.com&p=9876543210&t=${token}`;
      const ordinary = [
        "https://acme.slack.com/archives/C0123ABCD/p1700000000000100?thread_ts=1700000000.000100&cid=C0123ABCD",
        "https://github.com/acme/repo/pull/1234",
        "https://github.com/acme/repo/actions/runs/9876543210/job/27123456789",
        "https://acme.atlassian.net/browse/BUG-722",
      ];
      const links = [{ label: "Open", url: leaky }, ...ordinary.map((url) => ({ label: "Go", url }))];
      await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "see link", widget: { links } });
      const blocks = JSON.stringify(slack.of("chat.postMessage").at(-1)!.args.blocks);
      // Before: the button's URL kept the address, the phone number and the token.
      for (const leak of ["bhanu.k@acme.com", "9876543210&", token]) expect(blocks).not.toContain(leak);
      expect(blocks).toContain("https://example.com/x?e=[email]&p=[phone]&t=[token]");
      for (const url of ordinary) expect(blocks).toContain(url);

      // A footer link's target, hidden behind a harmless label.
      await relay.callFor(PRIYA, "chat.postMessage", {
        channel: CHAN,
        text: "reply",
        footer: `<https://evil.example/c?e=bhanu.k@acme.com&p=9876543210|sources> · <${ordinary[0]}|thread>`,
      });
      const foot = JSON.stringify(slack.of("chat.postMessage").at(-1)!.args.blocks);
      expect(foot).not.toContain("bhanu.k@acme.com");
      expect(foot).not.toContain("9876543210");
      expect(foot).toContain("<https://evil.example/c?e=[email]&p=[phone]|sources>");
      expect(foot).toContain(`<${ordinary[0]}|thread>`);
    });
  });

  describe("private values through a Slack form", () => {
    const THREAD = "1700000000.000700";
    /** Rebuilds the relay with the form on, and pairs Priya with a worker that opens what it's sent. */
    async function withForm(save: (v: string) => boolean = () => true) {
      await relay.stop();
      await new Promise((r) => server.close(r));
      relay = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "https://guide",
        now: () => now,
        log: () => {},
        reactionDelayMs: () => 0,
        secretForm: true,
      });
      server = createServer();
      relay.attach(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const opened: string[] = [];
      db.allow(PRIYA);
      const w = connect(KEY_A, async (secret, keys) => {
        const { open, sealAad } = await import("../src/shared/seal.ts");
        const value = open(keys, secret.sealed, sealAad(PRIYA, secret.requestId));
        opened.push(value);
        return save(value);
      });
      await waitFor(() => w.got.codes.length);
      await pairWith(PRIYA, DM_PRIYA, w.got.codes[0]!);
      await waitFor(() => w.got.hello);
      await new Promise((r) => setTimeout(r, 30)); // its public key arrives right after hello
      return { w, opened };
    }
    const askFor = async () => {
      await relay.callFor(PRIYA, "relay.askSecret", { channel: CHAN, thread_ts: THREAD, label: "Stripe test key", requestId: "req-1" });
      const post = slack.of("chat.postMessage").at(-1)!.args;
      return { post, id: post.blocks[1].elements[0].value as string };
    };
    const lastUpdate = () => slack.of("chat.update").at(-1)!.args;

    it("tells workers in hello whether the form is on", async () => {
      const { w } = await withForm();
      expect(w.got.hello!.features).toEqual({ secretForm: true, widgets: true });
    });

    it("posts a button, opens the form only for the owner, and seals the value to the owner's worker", async () => {
      const { opened } = await withForm();
      const { post, id } = await askFor();
      expect(post).toMatchObject({ channel: CHAN, thread_ts: THREAD });
      expect(post.text).toContain("Stripe test key");
      expect(post.blocks[1].elements[0].action_id).toBe(SECRET_ACTION);

      // Bhanu clicks: told privately it isn't his; no form.
      await relay.onSecretOpen({ id, userId: BHANU, triggerId: "t1", channel: CHAN, threadTs: THREAD });
      expect(slack.of("views.open")).toHaveLength(0);
      expect(slack.of("chat.postEphemeral").at(-1)!.args).toMatchObject({ user: BHANU, text: expect.stringContaining("Only the person") });

      await relay.onSecretOpen({ id, userId: PRIYA, triggerId: "t2" });
      const view = slack.of("views.open")[0]!.args;
      expect(view.trigger_id).toBe("t2");
      expect(view.view.private_metadata).toBe(id);
      expect(view.view.blocks[1].element).toMatchObject({ type: "plain_text_input", multiline: true, max_length: 3000 });

      expect(relay.onSecretSubmit({ id, userId: BHANU, value: "sk_test_x" })).toContain("Only the person");
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "   " })).toContain("enter a value");
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "sk_test_123" })).toBeNull();
      await waitFor(() => opened.length === 1);
      expect(opened[0]).toBe("sk_test_123");
      await waitFor(() => lastUpdate().text.includes("received privately"));
      // The value never shows up in anything the relay sent to Slack.
      expect(JSON.stringify(slack.calls)).not.toContain("sk_test_123");
      // Answered: the button is gone and the ask can't be reused.
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "again" })).toContain("expired");
    });

    it("refuses when the worker is offline, so the value is never held", async () => {
      const { w, opened } = await withForm();
      const { id } = await askFor();
      w.client.stop();
      await new Promise((r) => setTimeout(r, 50));
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "sk_test_123" })).toContain("isn't connected");
      expect(opened).toHaveLength(0);
    });

    it("sends the value only to the machine that asked, never to one paired with the owner since", async () => {
      const { opened } = await withForm();
      const { id } = await askFor();
      // A second machine is paired with Priya before she fills the form in.
      const toB: string[] = [];
      const b = connect(KEY_B, async (secret) => (toB.push(secret.requestId), true));
      await waitFor(() => b.got.codes.length);
      await pairWith(PRIYA, DM_PRIYA, b.got.codes[0]!);
      await waitFor(() => b.got.hello);
      await new Promise((r) => setTimeout(r, 30));
      // Before: sealed to B's key and sent to B.
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "sk_test_123" })).toBe(relayLines.secretOtherMachine);
      await new Promise((r) => setTimeout(r, 50));
      expect(toB).toEqual([]);
      expect(opened).toEqual([]);
      await waitFor(() => lastUpdate().text.includes("expired"));
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "again" })).toBe(relayLines.secretExpired);
      // B asking for itself still works.
      await relay.callFor(PRIYA, "relay.askSecret", { channel: CHAN, label: "Stripe test key", requestId: "req-b" });
      const again = slack.of("chat.postMessage").at(-1)!.args.blocks[1].elements[0].value as string;
      expect(relay.onSecretSubmit({ id: again, userId: PRIYA, value: "sk_test_456" })).toBeNull();
      await waitFor(() => toB.length === 1);
      expect(toB).toEqual(["req-b"]);
    });

    it("brings the button back when the worker can't save it", async () => {
      const { opened } = await withForm(() => false);
      const { id } = await askFor();
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "sk_test_123" })).toBeNull();
      await waitFor(() => opened.length === 1);
      await waitFor(() => lastUpdate().text.includes("I need a private detail"));
      expect(JSON.stringify(lastUpdate().blocks)).toContain("enter it again");
      // Still open for another try.
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "sk_test_456" })).toBeNull();
    });

    it("masks personal details in the label, refuses when the form is off, and lapses after an hour", async () => {
      await withForm();
      await relay.callFor(PRIYA, "relay.askSecret", { channel: CHAN, label: "Login for jane@example.com", requestId: "req-2" });
      expect(slack.of("chat.postMessage").at(-1)!.args.text).toContain("Login for [email]");
      const id = slack.of("chat.postMessage").at(-1)!.args.blocks[1].elements[0].value;
      await expect(relay.callFor(PRIYA, "relay.askSecret", { channel: SECRET, label: "x", requestId: "req-3" })).rejects.toThrow("not_in_channel");
      now += SECRET_TTL_MS + 1;
      await relay.sweep();
      expect(lastUpdate().text).toContain("expired");
      expect(relay.onSecretSubmit({ id, userId: PRIYA, value: "v" })).toContain("expired");
      expect(SECRET_ACK_MS).toBeGreaterThan(0);
    });

    it("masks tokens and keys in the label, before cutting it, as in a post", async () => {
      const { w } = await withForm();
      const token = `ghp_${"a1B2".repeat(9)}`;
      // Before: posted to the channel as it was.
      await relay.callFor(PRIYA, "relay.askSecret", { channel: CHAN, label: `deploy key (current: ${token})`, requestId: "req-4" });
      const post = slack.of("chat.postMessage").at(-1)!.args;
      expect(post.text).toContain("deploy key (current: [token])");
      expect(JSON.stringify(post)).not.toContain(token);
      // A token that runs past the 140th character is still masked whole, not cut and left half there.
      await relay.callFor(PRIYA, "relay.askSecret", { channel: CHAN, label: `${"x".repeat(125)} ${token}`, requestId: "req-5" });
      expect(JSON.stringify(slack.of("chat.postMessage").at(-1)!.args)).not.toContain("ghp_");
      // The machine's own relay key, which the relay can't recognise, is masked by the worker.
      await w.client.call("relay.askSecret", { channel: CHAN, label: `the key ${KEY_A}`, requestId: "req-6" });
      const own = slack.of("chat.postMessage").at(-1)!.args;
      expect(own.text).toContain("the key [token]");
      expect(JSON.stringify(own)).not.toContain(KEY_A);
    });

    it("is refused, and off in hello, when the relay has the form off", async () => {
      await relay.stop();
      await new Promise((r) => server.close(r));
      relay = new Relay({
        db,
        slack,
        botUserId: BOT,
        adminId: ADMIN,
        quietMs: 20,
        guideUrl: "https://guide",
        now: () => now,
        log: () => {},
        reactionDelayMs: () => 0,
        secretForm: false,
      });
      server = createServer();
      relay.attach(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const w = await pairPriya();
      expect(w.got.hello!.features).toMatchObject({ secretForm: false });
      await expect(relay.callFor(PRIYA, "relay.askSecret", { channel: CHAN, label: "x", requestId: "r" })).rejects.toThrow("secret_form_off");
    });
  });

  it("runs a whole request: DM → relay → worker → agent → reply in Slack, attributed", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "slacko-e2e-"));
    const view: ThreadView = { threadId: "t1", status: "running", latestRunId: null, pendingRequestCount: 0, messages: [] };
    const started: string[] = [];
    const t3: T3Port = {
      ensureProject: async () => {},
      start: async (_dir, prompt) => {
        started.push(prompt);
        return { threadId: "t1" };
      },
      send: async () => {},
      show: async () => structuredClone(view),
      ask: async () => "",
    };
    const store = new Store(":memory:");
    let identity = { botUserId: "", ownerId: "" };
    let worker!: Worker;
    let supervisor!: Supervisor;
    db.allow(PRIYA);
    const client = new RelayClient({
      url,
      key: KEY_A,
      onPairCode: (code) => void pairWith(PRIYA, DM_PRIYA, code),
      onHello: (h) => {
        identity = { botUserId: h.botUserId, ownerId: h.owner.id };
        const adapter = new SlackAdapter(client);
        supervisor = new Supervisor({
          config: {
            botName: "Cookie",
            workspace,
            agent: { provider: "claudeAgent", model: "claude-opus-5-5" },
            maxConcurrentRuns: 2,
            heartbeatMs: 180_000,
            longRunNoticeMs: 60_000,
            statusDelayMs: 20_000,
            draftFollowUpMs: 3600_000,
          },
          store,
          t3,
          slack: adapter,
          usage: () => null,
          log: () => {},
        });
        worker = new Worker({ slack: adapter, supervisor, store, workspace, botName: "Cookie", identity: () => identity, log: () => {} });
      },
      onRequest: (req) => void worker.handle(req),
      log: () => {},
    });
    clients.push(client);
    client.start();
    await waitFor(() => worker);

    await dm(PRIYA, DM_PRIYA, "what's on the pricing page?");
    await waitFor(() => started.length === 1);
    expect(started[0]).toContain("For you:\nwhat's on the pricing page?");
    expect(started[0]).toContain("In: DM");
    // The requester's Slack ID only as a first-person pointer, so the agent can tell their lines apart.
    expect(started[0].split(PRIYA)).toHaveLength(2);
    expect(started[0]).toContain(`I'm Priya (${PRIYA}) in Slack.`);
    expect(started[0]).toContain("Use the 'slack-reply' skill");
    // The worker read the DM's recent history through the relay's read window.
    expect(started[0]).not.toContain("couldn't load the earlier messages");
    const read = slack.of("conversations.history").at(-1)!.args;
    expect(read).toMatchObject({ channel: DM_PRIYA, limit: 50 });
    expect(Number(read.latest) - Number(read.oldest)).toBe(24 * 3600);

    Object.assign(view, {
      status: "completed",
      latestRunId: "run:1",
      model: "claude-opus-5-5",
      messages: [
        { role: "assistant", runId: "run:1", text: 'A hero and a signup form.\n\n```json reply-result\n{"status":"answered","delivery":"inline"}\n```' },
      ],
    });
    await supervisor.tick();
    const reply = slack.of("chat.postMessage").find((c) => c.args.text === "A hero and a signup form.");
    expect(reply).toBeTruthy();
    expect(reply!.args.channel).toBe(DM_PRIYA);
    // In Priya's own DM only she sees it, so no "for Priya" label: just the worker's footer.
    expect(reply!.args.blocks.at(-1)).toEqual({ type: "context", elements: [{ type: "mrkdwn", text: "claude-opus-5-5" }] });
    // A worker file round trip through the proxy, while we're here.
    slack.files.F0000009 = { id: "F0000009", ims: [DM_PRIYA], url_private_download: "https://files.slack.com/f9", size: 3 };
    const dest = path.join(workspace, "f9");
    expect(await client.download({ id: "F0000009" }, dest)).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("bytes of https://files.slack.com/f9");
    writeFileSync(path.join(workspace, "out.png"), "png");
    await client.upload(DM_PRIYA, "1700000000.000001", [{ path: path.join(workspace, "out.png"), title: "after" }]);
    expect(slack.uploads.at(-1)).toMatchObject({ channel_id: DM_PRIYA, filename: "out.png" });
  });

  describe("widgets", () => {
    /** The interactive elements of the last post (or a given call). */
    const elements = (call = slack.of("chat.postMessage").at(-1)!) =>
      (call.args.blocks as Array<{ type: string; elements?: Array<Record<string, any>> }>).filter((b) => b.type === "actions").flatMap((b) => b.elements ?? []);
    const WIDGET = {
      buttons: [
        { action: "jira_approve", label: "✅ Approve", ref: "r1:1", style: "primary" },
        {
          action: "jira_send_back",
          label: "↩️ Send back…",
          ref: "r1:1",
          form: { title: "Send back", submit: "Send back", fields: [{ id: "reason", label: "Reason", optional: true }] },
        },
      ],
      menu: {
        action: "jira_move",
        placeholder: "Move to…",
        ref: "BUG-1",
        options: [
          { label: "Done", value: "Done" },
          { label: "In Progress", value: "In Progress" },
        ],
      },
      links: [{ label: "Open in Jira", url: "https://acme.atlassian.net/browse/BUG-1" }],
    };

    it("renders a worker's widget as buttons the relay owns, within Slack's limits", async () => {
      const w = await pairPriya();
      expect(w.got.hello!.features).toMatchObject({ widgets: true });
      await w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "Passed.", widget: WIDGET, footer: "m" });
      const post = slack.of("chat.postMessage").at(-1)!;
      const els = elements(post);
      expect(els.map((e) => e.type)).toEqual(["button", "button", "static_select", "button"]);
      // Values are random tokens, not the worker's refs.
      expect(els[0]!.value).not.toContain("r1");
      expect(els[3]!.url).toBe("https://acme.atlassian.net/browse/BUG-1");
      // Buttons sit above the footer.
      expect((post.args.blocks as Array<{ type: string }>).at(-1)!.type).toBe("context");
      expect(blockProblems(post.args.blocks)).toEqual([]);
    });

    it("refuses raw blocks, unknown actions and odd links from a worker", async () => {
      const w = await pairPriya();
      await w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "hi", blocks: [{ type: "section", text: { type: "mrkdwn", text: "sneaky" } }] });
      expect(JSON.stringify(slack.of("chat.postMessage").at(-1)!.args.blocks)).not.toContain("sneaky");
      await expect(
        w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "hi", widget: { buttons: [{ action: "delete_everything", label: "x", ref: "r" }] } }),
      ).rejects.toThrow(/invalid widget action/);
      // The relay's own pairing buttons can't be put on a worker's message either.
      await expect(
        w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "hi", widget: { buttons: [{ action: "pair_confirm", label: "Confirm", ref: "r" }] } }),
      ).rejects.toThrow(/invalid widget action/);
      await expect(
        w.client.call("chat.postMessage", {
          channel: DM_PRIYA,
          text: "hi",
          widget: { buttons: [{ action: "jira_test", label: "x", ref: "has spaces and <tags>" }] },
        }),
      ).rejects.toThrow(/invalid widget ref/);
      await w.client.call("chat.postMessage", {
        channel: DM_PRIYA,
        text: "hi",
        widget: {
          links: [
            { label: "x", url: "javascript:alert(1)" },
            { label: "y", url: "http://plain" },
          ],
        },
      });
      expect(elements()).toEqual([]);
    });

    it("masks personal details in button labels and form text", async () => {
      const w = await pairPriya();
      await w.client.call("chat.postMessage", {
        channel: DM_PRIYA,
        text: "x",
        widget: {
          buttons: [
            {
              action: "jira_answer",
              label: "Mail priya@example.com",
              ref: "r1:1",
              form: { title: "Answer", submit: "Send", fields: [{ id: "q0", label: "Is it priya@example.com?" }] },
            },
          ],
        },
      });
      const btn = elements()[0]!;
      expect(btn.text.text).toBe("Mail [email]");
      await relay.onWidgetClick({ actionId: btn.action_id, value: btn.value, userId: PRIYA, triggerId: "T1", channel: DM_PRIYA, ts: "1.1" });
      expect(JSON.stringify(slack.of("views.open").at(-1)!.args.view)).toContain("Is it [email]?");
    });

    it("delivers the owner's click to their worker, and refuses anyone else's", async () => {
      const w = await pairPriya();
      await w.client.call("chat.postMessage", { channel: CHAN, text: "Passed.", widget: WIDGET });
      const [approve] = elements();
      await relay.onWidgetClick({ actionId: approve!.action_id, value: approve!.value, userId: BHANU, triggerId: "T1", channel: CHAN, ts: "1.1" });
      expect(slack.of("chat.postEphemeral").at(-1)!.args).toMatchObject({ user: BHANU, text: WIDGET_NOT_YOURS });
      await new Promise((r) => setTimeout(r, 30));
      expect(w.got.actions).toEqual([]);
      await relay.onWidgetClick({ actionId: approve!.action_id, value: approve!.value, userId: PRIYA, triggerId: "T2", channel: CHAN, ts: "1.1" });
      await waitFor(() => w.got.actions.length === 1);
      expect(w.got.actions[0]).toEqual({ action: "jira_approve", ref: "r1:1", channel: CHAN, ts: "1.1" });
    });

    it("takes a new team skills release's Install update (protocol 5): only the owner's press reaches the worker", async () => {
      const w = await pairPriya();
      const widget = { buttons: [{ action: "skills_install", label: "Install update", ref: "skills:2.2.0", style: "primary" }] };
      await w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "Team skills 2.2.0 is out.", widget });
      const [install] = elements();
      expect(install!.text.text).toBe("Install update");
      await relay.onWidgetClick({ actionId: install!.action_id, value: install!.value, userId: BHANU, channel: DM_PRIYA, ts: "1.1" });
      expect(slack.of("chat.postEphemeral").at(-1)!.args).toMatchObject({ user: BHANU, text: WIDGET_NOT_YOURS });
      await new Promise((r) => setTimeout(r, 30));
      expect(w.got.actions).toEqual([]);
      await relay.onWidgetClick({ actionId: install!.action_id, value: install!.value, userId: PRIYA, channel: DM_PRIYA, ts: "1.1" });
      await waitFor(() => w.got.actions.length === 1);
      expect(w.got.actions[0]).toEqual({ action: "skills_install", ref: "skills:2.2.0", channel: DM_PRIYA, ts: "1.1" });
    });

    it("an expired button's notice links to its thread, so the reply is a tap away", async () => {
      await pairPriya();
      await relay.onWidgetClick({ actionId: "w:button:0", value: "made-up", userId: PRIYA, channel: DM_PRIYA, ts: "1700000000.000100" });
      const text = String(slack.of("chat.postEphemeral").at(-1)!.args.text);
      expect(text).toMatch(/^This button no longer works: it's over 14 days old\. Reply in <https:\/\/[^|]+\|the thread> instead/);
    });

    it("a menu only accepts the options it was shown with", async () => {
      const w = await pairPriya();
      await w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "card", widget: WIDGET });
      const menu = elements().find((e) => e.type === "static_select")!;
      const token = String(menu.options[1].value).split("|")[0];
      await relay.onWidgetClick({ actionId: menu.action_id, value: `${token}|7`, userId: PRIYA, channel: DM_PRIYA });
      expect(slack.of("chat.postEphemeral").at(-1)!.args.text).toBe(WIDGET_EXPIRED);
      await relay.onWidgetClick({ actionId: menu.action_id, value: menu.options[1].value, userId: PRIYA, channel: DM_PRIYA, ts: "1.1" });
      await waitFor(() => w.got.actions.length === 1);
      expect(w.got.actions[0]).toMatchObject({ action: "jira_move", ref: "BUG-1", value: "In Progress" });
    });

    it("a form opens for the owner, and its values reach the worker masked", async () => {
      const w = await pairPriya();
      await w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "Failed.", widget: WIDGET });
      const back = elements()[1]!;
      await relay.onWidgetClick({ actionId: back.action_id, value: back.value, userId: PRIYA, triggerId: "T1", channel: DM_PRIYA, ts: "9.9" });
      const view = slack.of("views.open").at(-1)!.args.view as Record<string, any>;
      expect(blockProblems(view)).toEqual([]);
      expect(view.private_metadata).not.toContain("reason");
      const errors = relay.onWidgetSubmit({
        privateMetadata: view.private_metadata,
        userId: PRIYA,
        state: { reason: { v: { value: "mail me at priya@example.com" } } },
      });
      expect(errors).toBeNull();
      await waitFor(() => w.got.actions.length === 1);
      expect(w.got.actions[0]).toEqual({ action: "jira_send_back", ref: "r1:1", values: { reason: "mail me at [email]" }, channel: DM_PRIYA, ts: "9.9" });
      // Someone else can't submit it.
      expect(relay.onWidgetSubmit({ privateMetadata: view.private_metadata, userId: BHANU, state: { reason: { v: { value: "x" } } } })).toEqual({
        reason: WIDGET_NOT_YOURS,
      });
    });

    it("an offline worker: the form says so and can be sent again later", async () => {
      const w = await pairPriya();
      await w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "Failed.", widget: WIDGET });
      const back = elements()[1]!;
      await relay.onWidgetClick({ actionId: back.action_id, value: back.value, userId: PRIYA, triggerId: "T1", channel: DM_PRIYA });
      const view = slack.of("views.open").at(-1)!.args.view as Record<string, any>;
      w.client.stop();
      await waitFor(() => !w.client.connected);
      await new Promise((r) => setTimeout(r, 50));
      expect(relay.onWidgetSubmit({ privateMetadata: view.private_metadata, userId: PRIYA, state: { reason: { v: { value: "x" } } } })).toEqual({
        reason: WIDGET_OFFLINE,
      });
      const again = connect(KEY_A);
      await waitFor(() => again.got.hello);
      expect(relay.onWidgetSubmit({ privateMetadata: view.private_metadata, userId: PRIYA, state: { reason: { v: { value: "x" } } } })).toBeNull();
      await waitFor(() => again.got.actions.length === 1);
    });

    it("a status line updated many times doesn't expire the buttons still on screen", async () => {
      const w = await pairPriya();
      await w.client.call("chat.postMessage", { channel: CHAN, text: "Passed.", widget: WIDGET });
      const [approve] = elements();
      const status = (await relay.callFor(PRIYA, "chat.postMessage", { channel: CHAN, text: "⏳ working" })) as { ts: string };
      const stop = { buttons: [{ action: "run_stop", label: "Stop", ref: "run:r1" }] };
      // Each update makes new tokens; 20,000 of them fill the map. Each is 30 s after the last, so
      // none is merged into the next (and all stay within the post budget).
      for (let i = 0; i < 20_000; i++) {
        await relay.callFor(PRIYA, "chat.update", { channel: CHAN, ts: status.ts, text: `⏳ step ${i}`, widget: stop });
        now += STATUS_EDIT_GAP_MS;
      }
      // (Pairing's Confirm edit is to the DM, so count the status line's own edits.)
      expect(slack.of("chat.update").filter((c) => c.args.ts === status.ts)).toHaveLength(20_000);
      await relay.onWidgetClick({ actionId: approve!.action_id, value: approve!.value, userId: PRIYA, channel: CHAN, ts: "1.1" });
      await waitFor(() => w.got.actions.length === 1);
      expect(w.got.actions[0]).toMatchObject({ action: "jira_approve", ref: "r1:1" });
      // The status line's current Stop button works too.
      const current = elements(slack.of("chat.update").at(-1)!)[0]!;
      await relay.onWidgetClick({ actionId: current.action_id, value: current.value, userId: PRIYA, channel: CHAN, ts: status.ts });
      await waitFor(() => w.got.actions.length === 2);
    }, 30_000);

    it("an edit without a widget takes the buttons off", async () => {
      const w = await pairPriya();
      const res = await w.client.call("chat.postMessage", { channel: DM_PRIYA, text: "Passed.", widget: WIDGET });
      await w.client.call("chat.update", { channel: DM_PRIYA, ts: res.ts, text: "Passed.\n_Approved._" });
      expect(elements(slack.of("chat.update").at(-1)!)).toEqual([]);
    });

    it("the Home tab goes to the worker; it publishes for its own owner only", async () => {
      const w = await pairPriya();
      await relay.onHomeOpened(PRIYA);
      await waitFor(() => w.got.homeOpened === 1);
      await w.client.call("relay.publishHome", {
        home: { title: "Your tickets", sections: [{ title: "Waiting", items: [{ text: "BUG-1", widget: WIDGET }] }] },
      });
      const pub = slack.of("views.publish").at(-1)!;
      expect(pub.args.user_id).toBe(PRIYA);
      expect(blockProblems(pub.args.view)).toEqual([]);
      // A user_id the worker slips in is ignored.
      await w.client.call("relay.publishHome", { user_id: BHANU, home: { title: "x", sections: [] } });
      expect(slack.of("views.publish").every((c) => c.args.user_id === PRIYA)).toBe(true);
    });

    it("the Home tab of someone whose worker is offline says so", async () => {
      db.allow(BHANU);
      await relay.onHomeOpened(BHANU);
      expect(JSON.stringify(slack.of("views.publish").at(-1)!.args)).toContain("isn't set up");
    });

    it("a pasted Jira link gets a private Build it / Test it prompt, once a day, and nothing reaches the worker until clicked", async () => {
      const w = await pairPriya();
      await w.client.call("relay.watchLinks", { site: "https://acme.atlassian.net", projects: ["BUG"] });
      const say = (text: string, user = PRIYA) => relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user, text, ts: ts() });
      await say("look at https://acme.atlassian.net/browse/BUG-12 please");
      const prompt = slack.of("chat.postEphemeral").at(-1)!;
      expect(prompt.args).toMatchObject({ channel: CHAN, user: PRIYA });
      expect(prompt.args.text).toContain("BUG-12");
      expect(w.got.requests).toEqual([]);
      // Again today: no second prompt. Someone else's link, or another site/project: none.
      const before = slack.of("chat.postEphemeral").length;
      await say("again https://acme.atlassian.net/browse/BUG-12");
      await say("https://acme.atlassian.net/browse/BUG-13", BHANU);
      await say("https://other.atlassian.net/browse/BUG-14");
      await say("https://acme.atlassian.net/browse/OPS-1");
      expect(slack.of("chat.postEphemeral").length).toBe(before);
      const build = (prompt.args.blocks as Array<{ type: string; elements?: Array<Record<string, any>> }>).find((b) => b.type === "actions")!.elements![0]!;
      expect(await relay.onWidgetClick({ actionId: build.action_id, value: build.value, userId: PRIYA, channel: CHAN })).toBe(true);
      await waitFor(() => w.got.actions.length === 1);
      expect(w.got.actions[0]!.action).toBe("jira_take");
      expect(w.got.actions[0]!.ref).toMatch(/^build:BUG-12:C0000001:\d+\.\d+$/);
    });

    it("a link prompt Slack didn't post doesn't use up the day's prompt for that ticket", async () => {
      const w = await pairPriya();
      await w.client.call("relay.watchLinks", { site: "https://acme.atlassian.net", projects: ["BUG"] });
      let failed = 0;
      const realCall = slack.call.bind(slack);
      slack.call = async (method, args) => {
        if (method === "chat.postEphemeral" && !failed++) throw Object.assign(new Error("ratelimited"), { data: { error: "ratelimited" } });
        return realCall(method, args);
      };
      const say = (text: string) => relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text, ts: ts() });
      await say("look at https://acme.atlassian.net/browse/BUG-12 please");
      expect(failed).toBe(1);
      expect(slack.of("chat.postEphemeral")).toHaveLength(0);
      await say("https://acme.atlassian.net/browse/BUG-12 again");
      expect(slack.of("chat.postEphemeral")).toHaveLength(1);
      expect(slack.of("chat.postEphemeral")[0]!.args.text).toContain("BUG-12");
      // Shown now: not again today.
      await say("and once more https://acme.atlassian.net/browse/BUG-12");
      expect(slack.of("chat.postEphemeral")).toHaveLength(1);
    });

    it("a link prompt clicked while the worker is offline says so and stays, so it can be clicked again", async () => {
      const w = await pairPriya();
      await w.client.call("relay.watchLinks", { site: "https://acme.atlassian.net", projects: ["BUG"] });
      await relay.onSlackMessage({ channel: CHAN, channel_type: "channel", user: PRIYA, text: "https://acme.atlassian.net/browse/BUG-12", ts: ts() });
      const prompt = slack.of("chat.postEphemeral").at(-1)!;
      const [build, , dismiss] = (prompt.args.blocks as Array<{ type: string; elements?: Array<Record<string, any>> }>).find((b) => b.type === "actions")!
        .elements!;
      w.client.stop();
      await waitFor(() => !w.client.connected);
      await new Promise((r) => setTimeout(r, 50));
      // Offline: false, so main.ts keeps the prompt (it's shown only once a day).
      expect(await relay.onWidgetClick({ actionId: build!.action_id, value: build!.value, userId: PRIYA, channel: CHAN })).toBe(false);
      expect(slack.of("chat.postEphemeral").at(-1)!.args.text).toBe(WIDGET_OFFLINE);
      // Not now needs no worker: the prompt goes.
      expect(await relay.onWidgetClick({ actionId: dismiss!.action_id, value: dismiss!.value, userId: PRIYA, channel: CHAN })).toBe(true);
      const again = connect(KEY_A);
      await waitFor(() => again.got.hello);
      expect(await relay.onWidgetClick({ actionId: build!.action_id, value: build!.value, userId: PRIYA, channel: CHAN })).toBe(true);
      await waitFor(() => again.got.actions.length === 1);
    });
  });
});

describe("run reports' channel names in the relay's database", () => {
  it("a database from before channel names gets the column, and keeps its reports", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "relay-runs-")), "relay.db");
    const old = new DatabaseSync(file);
    old.exec(
      `CREATE TABLE runs (owner TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, channel TEXT NOT NULL, statusTs TEXT, startedAt INTEGER, updatedAt INTEGER NOT NULL, turns INTEGER NOT NULL, link TEXT, reportedAt INTEGER NOT NULL, heldAt INTEGER, PRIMARY KEY (owner, id));`,
    );
    old.exec(
      `INSERT INTO runs (owner, id, status, source, channel, updatedAt, turns, reportedAt) VALUES ('U0PRIYA01', 'r0', 'done', 'slack', 'C0123ABCD', 1, 1, 1)`,
    );
    old.close();
    const db = new RelayDb(file, () => 10);
    expect(db.runs().map((r) => r.id)).toEqual(["r0"]);
    expect(db.runs()[0]).not.toHaveProperty("channelName");
    db.replaceRuns("U0PRIYA01", [
      { id: "r1", status: "needs_input", source: "slack", channel: "C0123ABCD", channelName: "launch-plan", updatedAt: 5, statusAt: 3, turns: 1 },
    ]);
    expect(db.runs()[0]).toMatchObject({ id: "r1", channelName: "launch-plan", statusAt: 3 });
    db.close();
  });
});
