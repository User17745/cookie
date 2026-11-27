import { existsSync, mkdirSync, mkdtempSync, statSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BARE_TAG, Worker, repeat } from "../src/worker/worker.ts";
import { SlackAdapter } from "../src/slack/adapter.ts";
import { retryable, slackErrorCode, type SlackTransport } from "../src/slack/transport.ts";
import { Store } from "../src/store/db.ts";
import type { Supervisor } from "../src/runs/supervisor.ts";
import { RelayClient, backoffMs, loadOrCreateKey, relayAddresses } from "../src/worker/relay-client.ts";
import { botAuthor } from "../src/slack/adapter.ts";
import { WebSocketServer } from "ws";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { loadConfig, defaultT3Bin } from "../src/config.ts";
import { winQuote } from "../src/agent/t3.ts";

const OWNER = "U0000001";

class FakeTransport implements SlackTransport {
  calls: Array<{ method: string; args: Record<string, any> }> = [];
  async call(method: string, args: Record<string, any>): Promise<any> {
    this.calls.push({ method, args });
    if (method === "users.info") return { user: { profile: { display_name: "Priya" } } };
    if (method === "conversations.replies" || method === "conversations.history") return { messages: [] };
    if (method === "chat.postMessage") return { ts: "1.1" };
    return {};
  }
  async download() {
    return false;
  }
  async upload() {}
}

function setup(opts: { dmSessionMs?: number; now?: () => number; command?: never; onStop?: (row: { id: string }) => void } = {}) {
  const t = new FakeTransport();
  const store = new Store(":memory:", opts.now);
  const calls: Array<{ kind: string; args: unknown[] }> = [];
  const supervisor = {
    submitNew: async (...args: unknown[]) => void calls.push({ kind: "new", args }),
    submitFollowUp: async (...args: unknown[]) => void calls.push({ kind: "followUp", args }),
    retry: async (...args: unknown[]) => void calls.push({ kind: "retry", args }),
    stop: async (...args: unknown[]) => void calls.push({ kind: "stop", args }),
    progressFor: async () => "⏳ progress",
  } as unknown as Supervisor;
  const worker = new Worker({
    slack: new SlackAdapter(t),
    supervisor,
    store,
    workspace: mkdtempSync(path.join(os.tmpdir(), "slacko-w-")),
    botName: "Slacko",
    identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }),
    log: () => {},
    ...opts,
  });
  return { t, store, worker, calls };
}

describe("Worker", () => {
  it("acts only on its owner's messages, even if handed someone else's", async () => {
    const { worker, calls } = setup();
    await worker.handle({ id: "r", trigger: "mention", messages: [{ channel: "C0000001", user: "U0000009", text: "do my thing", ts: "1700000000.000001" }] });
    expect(calls).toEqual([]);
  });

  it("starts a new request with the @mention stripped and the batch in order", async () => {
    const { worker, calls } = setup();
    await worker.handle({
      id: "r",
      trigger: "mention",
      messages: [
        { channel: "C0000001", channel_type: "channel", user: OWNER, text: "<@U0BOT001> change the hero:", ts: "1700000000.000001" },
        { channel: "C0000001", channel_type: "channel", user: OWNER, text: "make it green.", ts: "1700000000.000002" },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.kind).toBe("new");
    expect(calls[0]!.args[0]).toMatchObject({ messages: ["change the hero:", "make it green."], threadTs: "1700000000.000002", topLevel: true, requester: { id: OWNER, name: "Priya" } });
  });

  it("treats a bare tag as pointing at the message before it, new request or follow-up", async () => {
    const { worker, store, calls } = setup();
    await worker.handle({ id: "r", trigger: "mention", messages: [{ channel: "C0000001", channel_type: "channel", user: OWNER, text: "<@U0BOT001>", ts: "1700000000.000002" }] });
    expect(calls[0]!.kind).toBe("new");
    expect(calls[0]!.args[0]).toMatchObject({ messages: [BARE_TAG] });

    store.create({ id: "q1", channel: "C0000001", threadTs: "1700000000.000001", requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status: "done" });
    await worker.handle({ id: "s", trigger: "mention", messages: [{ channel: "C0000001", user: OWNER, text: " <@U0BOT001> ", ts: "1700000000.000009", thread_ts: "1700000000.000001" }] });
    expect(calls[1]!.kind).toBe("followUp");
    expect(calls[1]!.args[2]).toEqual([BARE_TAG]);
  });

  it("routes `stop` to the request in that thread, or the one running at the top level", async () => {
    const { worker, store, calls } = setup();
    const mk = (id: string, threadTs: string, status: "running" | "done") =>
      store.create({ id, channel: "C0000001", threadTs, requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status });
    mk("q1", "1700000000.000001", "done");
    mk("q2", "1700000000.000005", "running");
    // In a thread: that thread's request, whatever its state (the supervisor says if nothing's running).
    await worker.handle({ id: "a", trigger: "mention", messages: [{ channel: "C0000001", user: OWNER, text: "<@U0BOT001> stop", ts: "1700000000.000009", thread_ts: "1700000000.000001" }] });
    // At the top level: their running request in this channel.
    await worker.handle({ id: "b", trigger: "mention", messages: [{ channel: "C0000001", channel_type: "channel", user: OWNER, text: "<@U0BOT001> please stop!", ts: "1700000000.000010" }] });
    expect(calls.map((c) => [c.kind, (c.args[0] as { id: string }).id])).toEqual([["stop", "q1"], ["stop", "q2"]]);
    // "stop the build when tests fail" is a request, not a stop.
    await worker.handle({ id: "c", trigger: "mention", messages: [{ channel: "C0000001", channel_type: "channel", user: OWNER, text: "<@U0BOT001> stop the build when tests fail", ts: "1700000000.000011" }] });
    expect(calls.at(-1)!.kind).toBe("new");
  });

  it("hands one-word GitHub commands in a PR thread to GitHub support, and stop pauses it", async () => {
    const said: string[] = [];
    const paused: string[] = [];
    const { worker, store, calls, t } = setup({
      command: async (_row: unknown, text: string) => (text === "pause" ? "⏸️ Paused" : null),
      onStop: (row: { id: string }) => void paused.push(row.id),
    } as never);
    store.create({ id: "q1", channel: "C0000001", threadTs: "1700000000.000001", requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status: "done" });
    const inThread = (text: string) => ({ channel: "C0000001", user: OWNER, text, ts: "1700000000.000009", thread_ts: "1700000000.000001" });
    await worker.handle({ id: "a", trigger: "mention", messages: [inThread("<@U0BOT001> pause")] });
    for (const c of t.calls) if (c.method === "chat.postMessage") said.push(c.args.text);
    expect(said).toEqual(["⏸️ Paused"]);
    expect(calls).toEqual([]);
    // Not a command (the hook says null): an ordinary follow-up.
    await worker.handle({ id: "b", trigger: "mention", messages: [inThread("<@U0BOT001> pause the deploy")] });
    expect(calls.map((c) => c.kind)).toEqual(["followUp"]);
    await worker.handle({ id: "c", trigger: "mention", messages: [inThread("<@U0BOT001> stop")] });
    expect(paused).toEqual(["q1"]);
  });

  it("sends messages in an existing Slacko thread as a follow-up, and `retry` as a retry", async () => {
    const { worker, store, calls } = setup();
    store.create({ id: "q1", channel: "C0000001", threadTs: "1700000000.000001", requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status: "failed" });
    const inThread = (text: string) => ({ channel: "C0000001", user: OWNER, text, ts: "1700000000.000009", thread_ts: "1700000000.000001" });
    await worker.handle({ id: "a", trigger: "mention", messages: [inThread("<@U0BOT001> retry")] });
    await worker.handle({ id: "b", trigger: "mention", messages: [inThread("<@U0BOT001> make it bigger")] });
    expect(calls.map((c) => c.kind)).toEqual(["retry", "followUp"]);
  });

  it("continues a 1:1 DM conversation for a new top-level message soon after, and starts fresh after a gap", async () => {
    let now = 1_000_000;
    const { worker, store, calls } = setup({ dmSessionMs: 30 * 60_000, now: () => now });
    const dm = (text: string, ts: string, extra = {}) => ({ id: ts, trigger: "dm" as const, messages: [{ channel: "D0000001", channel_type: "im", user: OWNER, text, ts, ...extra }] });
    store.create({ id: "q1", channel: "D0000001", threadTs: "1700000000.000001", requesterId: OWNER, requesterName: "Priya", channelKind: "dm", channelName: null, permalink: null, status: "done", topLevel: 1 });

    now += 10 * 60_000;
    await worker.handle(dm("what do you mean 42?", "1700000600.000001"));
    expect(calls.at(-1)!.kind).toBe("followUp");
    expect(store.get("q1")).toMatchObject({ chatTs: "1700000600.000001", topLevel: 1 });
    expect(store.findByThread("D0000001", "1700000600.000001")?.id).toBe("q1");

    // A reply in a thread is answered there: no longer a top-level conversation.
    await worker.handle(dm("more detail", "1700000700.000001", { thread_ts: "1700000600.000001" }));
    expect(calls.at(-1)!.kind).toBe("followUp");
    expect(store.get("q1")).toMatchObject({ chatTs: null, topLevel: 0, threadTs: "1700000600.000001" });

    // After a longer gap, a new thread starts.
    now += 31 * 60_000;
    await worker.handle(dm("new topic", "1700002600.000001"));
    expect(calls.at(-1)!.kind).toBe("new");
  });

  it("continues a conversation in a channel where the owner is the only person, like a DM", async () => {
    let now = 1_000_000;
    const { worker, store, calls } = setup({ dmSessionMs: 30 * 60_000, now: () => now });
    const msg = (text: string, ts: string, solo: boolean) => ({ id: ts, trigger: "mention" as const, ...(solo ? { solo } : {}), messages: [{ channel: "C0000002", channel_type: "group", user: OWNER, text, ts }] });
    store.create({ id: "q1", channel: "C0000002", threadTs: "1.1", requesterId: OWNER, requesterName: "Priya", channelKind: "private_channel", channelName: null, permalink: null, status: "done", topLevel: 1, solo: 1 });

    now += 10 * 60_000;
    await worker.handle(msg("<@U0BOT001> and the footer?", "2.1", true));
    expect(calls.at(-1)!.kind).toBe("followUp");
    expect(store.get("q1")).toMatchObject({ chatTs: "2.1" });

    // Someone else joined (no longer solo): a new request, answered in a thread as usual.
    await worker.handle(msg("<@U0BOT001> and the header?", "3.1", false));
    expect(calls.at(-1)!.kind).toBe("new");
    expect(calls.at(-1)!.args[0]).toMatchObject({ solo: false });
  });

  it("doesn't continue DM conversations in channels, group DMs, or when turned off", async () => {
    const now = 1_000_000;
    const make = (dmSessionMs: number) => {
      const s = setup({ dmSessionMs, now: () => now });
      for (const [id, channel, kind] of [["c", "C0000001", "channel"], ["g", "G0000001", "group_dm"], ["d", "D0000001", "dm"]] as const) {
        s.store.create({ id, channel, threadTs: "1.1", requesterId: OWNER, requesterName: "Priya", channelKind: kind, channelName: null, permalink: null, status: "done" });
      }
      return s;
    };
    const on = make(30 * 60_000);
    await on.worker.handle({ id: "1", trigger: "mention", messages: [{ channel: "C0000001", channel_type: "channel", user: OWNER, text: "<@U0BOT001> hi", ts: "2.1" }] });
    await on.worker.handle({ id: "2", trigger: "mention", messages: [{ channel: "G0000001", channel_type: "mpim", user: OWNER, text: "<@U0BOT001> hi", ts: "2.2" }] });
    expect(on.calls.map((c) => c.kind)).toEqual(["new", "new"]);
    const off = make(0);
    await off.worker.handle({ id: "3", trigger: "dm", messages: [{ channel: "D0000001", channel_type: "im", user: OWNER, text: "hi", ts: "2.3" }] });
    expect(off.calls.map((c) => c.kind)).toEqual(["new"]);
  });

  it("saves a private value to a file only its owner can read, and tells the agent where (not what)", async () => {
    const { generateSealKeys, seal, sealAad } = await import("../src/shared/seal.ts");
    const { store, worker, calls } = setup();
    store.create({ id: "q1", channel: "C0000001", threadTs: "1700000000.000001", requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status: "needs_input" });
    const keys = generateSealKeys();
    const sealed = seal(keys.publicKey, "sk_test_123", sealAad(OWNER, "q1"));
    expect(await worker.receiveSecret({ id: "s1", requestId: "q1", label: "Stripe test key", sealed }, keys)).toBe(true);
    await worker.settle(1000); // the agent is told after the value is confirmed
    const followUp = calls.find((c) => c.kind === "followUp")!.args as [unknown, unknown, string[]];
    const note = followUp[2][0]!;
    const file = /in this file: (\S+)\./.exec(note)![1]!;
    expect(readFileSync(file, "utf8")).toBe("sk_test_123");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(note).toContain("Stripe test key");
    expect(note).not.toContain("sk_test_123");

    // Sealed for another request, another key, or another person's request: refused.
    const other = generateSealKeys();
    expect(await worker.receiveSecret({ id: "s2", requestId: "q1", label: "x", sealed: seal(keys.publicKey, "v", sealAad(OWNER, "q2")) }, keys)).toBe(false);
    expect(await worker.receiveSecret({ id: "s3", requestId: "q1", label: "x", sealed: seal(other.publicKey, "v", sealAad(OWNER, "q1")) }, keys)).toBe(false);
    store.create({ id: "q9", channel: "C0000001", threadTs: "1.1", requesterId: "U0000009", requesterName: "Bhanu", channelKind: "channel", channelName: null, permalink: null, status: "needs_input" });
    expect(await worker.receiveSecret({ id: "s4", requestId: "q9", label: "x", sealed: seal(keys.publicKey, "v", sealAad(OWNER, "q9")) }, keys)).toBe(false);
  });

  it("deletes private values after a day, without waiting for another one to arrive", () => {
    let now = Date.now();
    const workspace = mkdtempSync(path.join(os.tmpdir(), "slacko-w-"));
    const worker = new Worker({ slack: new SlackAdapter(new FakeTransport()), supervisor: {} as Supervisor, store: new Store(":memory:"), workspace, botName: "Slacko", identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }), log: () => {}, now: () => now });
    // No value saved yet: nothing to do.
    worker.sweepSecrets();
    const dir = path.join(workspace, "secrets");
    mkdirSync(dir, { recursive: true });
    const old = path.join(dir, "s1.txt");
    writeFileSync(old, "sk_old");
    now += 25 * 3600_000;
    const fresh = path.join(dir, "s2.txt");
    writeFileSync(fresh, "sk_new");
    utimesSync(fresh, new Date(now), new Date(now));
    worker.sweepSecrets();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("confirms a private value once it's saved, without waiting for the agent's turn", async () => {
    const { generateSealKeys, seal, sealAad } = await import("../src/shared/seal.ts");
    const t = new FakeTransport();
    const store = new Store(":memory:");
    const logs: string[] = [];
    let followUp: (v?: unknown) => void = () => {};
    let fail: (e: Error) => void = () => {};
    const supervisor = { submitFollowUp: () => new Promise((resolve, reject) => ((followUp = resolve), (fail = reject))) } as unknown as Supervisor;
    const worker = new Worker({ slack: new SlackAdapter(t), supervisor, store, workspace: mkdtempSync(path.join(os.tmpdir(), "slacko-w-")), botName: "Slacko", identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }), log: (m) => void logs.push(m) });
    store.create({ id: "q1", channel: "C0000001", threadTs: "1700000000.000001", requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status: "needs_input" });
    const keys = generateSealKeys();
    const send = (id: string) => worker.receiveSecret({ id, requestId: "q1", label: "Stripe test key", sealed: seal(keys.publicKey, "sk", sealAad(OWNER, "q1")) }, keys);
    // The agent's turn hasn't started (it may take longer than the relay waits): still confirmed.
    const ok = await Promise.race([send("s1"), new Promise((r) => setTimeout(() => r("timed out"), 500))]);
    expect(ok).toBe(true);
    expect(worker.inFlight.size).toBe(1);
    followUp();
    await worker.settle(1000);
    // A follow-up that fails is logged and said in the thread, as a failed pickup is.
    expect(await send("s2")).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    fail(new Error("boom"));
    await worker.settle(1000);
    expect(logs.some((l) => l.includes("private value"))).toBe(true);
    expect(t.calls.filter((c) => c.method === "chat.postMessage").map((c) => [c.args.thread_ts, c.args.text])).toEqual([["1700000000.000001", expect.stringContaining("haven't started on it")]]);
  });

  it("takes two batches for the same thread one at a time, so the second is a follow-up", async () => {
    const t = new FakeTransport();
    const store = new Store(":memory:");
    const calls: string[] = [];
    const supervisor = {
      // Like the real one: the row is created, keyed by (channel, threadTs).
      submitNew: async (input: { channel: string; threadTs: string }) => {
        store.create({ id: `q${calls.length}`, channel: input.channel, threadTs: input.threadTs, requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null });
        calls.push("new");
      },
      submitFollowUp: async () => void calls.push("followUp"),
    } as unknown as Supervisor;
    const worker = new Worker({ slack: new SlackAdapter(t), supervisor, store, workspace: mkdtempSync(path.join(os.tmpdir(), "slacko-w-")), botName: "Slacko", identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }), log: () => {} });
    const msg = (text: string, ts: string, thread_ts?: string) => ({ channel: "C0000001", channel_type: "channel", user: OWNER, text, ts, ...(thread_ts ? { thread_ts } : {}) });
    // Two tags in one thread at once.
    await Promise.all([
      worker.handle({ id: "a", trigger: "mention", messages: [msg("<@U0BOT001> first", "1700000000.000002", "1700000000.000001")] }),
      worker.handle({ id: "b", trigger: "mention", messages: [msg("<@U0BOT001> second", "1700000000.000003", "1700000000.000001")] }),
    ]);
    // A top-level batch, and a reply under its last message, at once.
    await Promise.all([
      worker.handle({ id: "c", trigger: "mention", messages: [msg("<@U0BOT001> one", "1700000001.000001"), msg("two", "1700000001.000002")] }),
      worker.handle({ id: "d", trigger: "mention", messages: [msg("<@U0BOT001> three", "1700000001.000003", "1700000001.000002")] }),
    ]);
    expect(calls).toEqual(["new", "followUp", "new", "followUp"]);
    expect(t.calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args.text)).toEqual([]);
    expect(worker.inFlight.size).toBe(0);
  });

  it("says a new request is saved as soon as it exists, before its agent turn has started", async () => {
    const t = new FakeTransport();
    const store = new Store(":memory:");
    const events: string[] = [];
    let release!: () => void;
    const supervisor = {
      // Like the real one: the row is created first (onCreated), then the T3 start can take a while.
      submitNew: async (input: { onCreated?: (row: unknown) => void }) => {
        input.onCreated?.({ id: "q1" });
        events.push("created");
        await new Promise<void>((r) => (release = r));
        events.push("started");
      },
    } as unknown as Supervisor;
    const worker = new Worker({ slack: new SlackAdapter(t), supervisor, store, workspace: mkdtempSync(path.join(os.tmpdir(), "slacko-w-")), botName: "Slacko", identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }), log: () => {} });
    const done = worker.handle({ id: "r", trigger: "dm", messages: [{ channel: "D0000001", channel_type: "im", user: OWNER, text: "hi there", ts: "1700000000.000001" }] }, () => events.push("saved"));
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toEqual(["saved", "created"]);
    release();
    await done;
    expect(events).toEqual(["saved", "created", "started"]);
  });

  it("a relay request resent after a restart (its ack was lost) isn't handled again", async () => {
    let now = 1_000_000;
    const store = new Store(":memory:", () => now);
    const calls: string[] = [];
    const t = new FakeTransport();
    const supervisor = {
      // Like the real one: the row is created under the batch's thread, then onCreated.
      submitNew: async (input: { channel: string; threadTs: string; onCreated?: (row: unknown) => void }) => {
        const row = store.create({ id: `q${calls.length}`, channel: input.channel, threadTs: input.threadTs, requesterId: OWNER, requesterName: "Priya", channelKind: "dm", channelName: null, permalink: null, status: "running" });
        input.onCreated?.(row);
        calls.push("new");
      },
      submitFollowUp: async () => void calls.push("followUp"),
    } as unknown as Supervisor;
    const workspace = mkdtempSync(path.join(os.tmpdir(), "slacko-w-"));
    // A fresh Worker on the same database: the process restarted, so nothing is remembered in memory.
    const run = () => new Worker({ slack: new SlackAdapter(t), supervisor, store, workspace, botName: "Slacko", identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }), log: () => {}, dmSessionMs: 30 * 60_000, now: () => now });
    const msg = (text: string, ts: string, extra = {}) => ({ channel: "C0000001", channel_type: "channel", user: OWNER, text, ts, ...extra });
    const burst = { id: "burst", trigger: "mention" as const, messages: [msg("<@U0BOT001> one", "1700000000.000001"), msg("two", "1700000000.000002")] };
    const reply = { id: "reply", trigger: "mention" as const, messages: [msg("<@U0BOT001> fix it", "1700000001.000002", { thread_ts: "1700000001.000001" })] };
    const dm = { id: "dm", trigger: "dm" as const, messages: [{ channel: "D0000001", channel_type: "im", user: OWNER, text: "and the footer", ts: "1700000002.000001" }] };
    store.create({ id: "d1", channel: "D0000001", threadTs: "1700000000.000009", requesterId: OWNER, requesterName: "Priya", channelKind: "dm", channelName: null, permalink: null, status: "done", topLevel: 1 });
    for (const req of [burst, reply, dm]) await run().handle(req, () => {});
    expect(calls).toEqual(["new", "new", "followUp"]);
    // Restarted, and the relay resends all three: each is acknowledged, none handled again.
    const acked: string[] = [];
    for (const req of [burst, reply, dm]) await run().handle(req, () => acked.push(req.id));
    expect(acked).toEqual(["burst", "reply", "dm"]);
    expect(calls).toEqual(["new", "new", "followUp"]);
    expect(t.calls.filter((c) => c.method === "chat.postMessage")).toEqual([]);
    // A standalone worker's ids (local-1, …) start again each run: never treated as seen.
    const local = { id: "local-1", trigger: "dm" as const, messages: [{ channel: "D0000002", channel_type: "im", user: OWNER, text: "hi", ts: "1700000003.000001" }] };
    await run().handle(local);
    now += 31 * 60_000;
    await run().handle({ ...local, messages: [{ ...local.messages[0]!, ts: "1700000004.000001" }] });
    expect(calls).toEqual(["new", "new", "followUp", "new", "new"]);
  });

  it("a lone stop in a thread acts at once, without waiting behind a slow pickup there", async () => {
    const t = new FakeTransport();
    const store = new Store(":memory:");
    store.create({ id: "q1", channel: "C0000001", threadTs: "1700000000.000001", requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status: "running" });
    const calls: string[] = [];
    let release!: () => void;
    const supervisor = {
      // A side answer, or a T3 start, that takes a long while.
      submitFollowUp: () => new Promise<void>((r) => (release = () => (calls.push("followUp"), r()))),
      stop: async () => void calls.push("stop"),
    } as unknown as Supervisor;
    const worker = new Worker({ slack: new SlackAdapter(t), supervisor, store, workspace: mkdtempSync(path.join(os.tmpdir(), "slacko-w-")), botName: "Slacko", identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }), log: () => {} });
    const msg = (text: string, ts: string) => ({ channel: "C0000001", channel_type: "channel", user: OWNER, text, ts, thread_ts: "1700000000.000001" });
    const slow = worker.handle({ id: "a", trigger: "mention", messages: [msg("<@U0BOT001> what does the footer do?", "1700000000.000002")] });
    await new Promise((r) => setTimeout(r, 20));
    await worker.handle({ id: "b", trigger: "mention", messages: [msg("<@U0BOT001> stop", "1700000000.000003")] });
    expect(calls).toEqual(["stop"]);
    release();
    await slow;
    expect(calls).toEqual(["stop", "followUp"]);
  });

  it("a stop in a thread whose first request is still being picked up waits, and stops that request", async () => {
    const t = new FakeTransport();
    const store = new Store(":memory:");
    const calls: string[] = [];
    let release!: () => void;
    const supervisor = {
      submitNew: async (input: { channel: string; threadTs: string }) => {
        await new Promise<void>((r) => (release = r));
        store.create({ id: "q1", channel: input.channel, threadTs: input.threadTs, requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status: "running" });
        calls.push("new");
      },
      stop: async (row: { id: string }) => void calls.push(`stop ${row.id}`),
    } as unknown as Supervisor;
    const worker = new Worker({ slack: new SlackAdapter(t), supervisor, store, workspace: mkdtempSync(path.join(os.tmpdir(), "slacko-w-")), botName: "Slacko", identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }), log: () => {} });
    const msg = (text: string, ts: string) => ({ channel: "C0000001", channel_type: "channel", user: OWNER, text, ts, thread_ts: "1700000000.000001" });
    const first = worker.handle({ id: "a", trigger: "mention", messages: [msg("<@U0BOT001> fix the footer", "1700000000.000002")] });
    await new Promise((r) => setTimeout(r, 20));
    const stop = worker.handle({ id: "b", trigger: "mention", messages: [msg("<@U0BOT001> stop", "1700000000.000003")] });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([]);
    release();
    await Promise.all([first, stop]);
    expect(calls).toEqual(["new", "stop q1"]);
  });

  it("settle waits for requests picked up while it waits, up to its cap", async () => {
    const { worker } = setup();
    const gates: Array<() => void> = [];
    const slow = new Worker({
      slack: new SlackAdapter(new FakeTransport()),
      supervisor: { submitNew: () => new Promise<void>((r) => gates.push(r)) } as unknown as Supervisor,
      store: new Store(":memory:"),
      workspace: mkdtempSync(path.join(os.tmpdir(), "slacko-w-")),
      botName: "Slacko",
      identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }),
      log: () => {},
    });
    const req = (id: string, ts: string) => ({ id, trigger: "dm" as const, messages: [{ channel: "D0000001", channel_type: "im", user: OWNER, text: "hi", ts }] });
    void slow.handle(req("a", "1700000000.000001"));
    let settled = false;
    const waiting = slow.settle(5000).then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 20));
    // A second request starts while the first is still being picked up.
    void slow.handle(req("b", "1700000000.000002"));
    await new Promise((r) => setTimeout(r, 20));
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    gates.shift()!();
    await waiting;
    expect(slow.inFlight.size).toBe(0);
    // Nothing in flight: returns at once. Something stuck: gives up at the cap.
    await worker.settle(5000);
    void slow.handle(req("c", "1700000000.000003"));
    const t0 = Date.now();
    await slow.settle(50);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("says so in Slack when picking up a request fails", async () => {
    const { t } = setup();
    const broken = new Worker({
      slack: new SlackAdapter(t),
      supervisor: { submitNew: async () => Promise.reject(new Error("boom")) } as unknown as Supervisor,
      store: new Store(":memory:"),
      workspace: mkdtempSync(path.join(os.tmpdir(), "slacko-w-")),
      botName: "Slacko",
      identity: () => ({ botUserId: "U0BOT001", ownerId: OWNER }),
      log: () => {},
    });
    await broken.handle({ id: "r", trigger: "dm", messages: [{ channel: "D0000001", channel_type: "im", user: OWNER, text: "hi there", ts: "1700000000.000001" }] });
    expect(t.calls.filter((c) => c.method === "chat.postMessage").at(-1)!.args.text).toContain("haven't started on it");
  });
});

describe("repeat (the worker's polls)", () => {
  it("runs one at a time, and stop ends the timer and waits for the run in progress", async () => {
    let runs = 0;
    let finished = 0;
    const gates: Array<() => void> = [];
    const poll = repeat(
      async () => {
        runs++;
        await new Promise<void>((r) => gates.push(r));
        finished++;
      },
      10,
      { now: true },
    );
    // Started at once; ticks while it runs don't start another.
    expect(runs).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(1);
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(2);
    // Shutdown: no new runs, and it waits for the one in progress (it may have just taken work).
    let stopped = false;
    const stopping = poll.stop(5000).then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(stopped).toBe(false);
    gates.shift()!();
    await stopping;
    expect(finished).toBe(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(2);
  });

  it("stop gives up waiting at its cap, and a failed run is reported, not thrown", async () => {
    const errors: unknown[] = [];
    const failing = repeat(async () => Promise.reject(new Error("gh down")), 10, { now: true, onError: (e) => void errors.push(e) });
    await new Promise((r) => setTimeout(r, 30));
    await failing.stop(1000);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const stuck = repeat(() => new Promise(() => {}), 1000, { now: true });
    const t0 = Date.now();
    await stuck.stop(50);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe("relay client helpers", () => {
  it("derives WebSocket and HTTP addresses from RELAY_URL", () => {
    expect(relayAddresses("https://slacko.example.com")).toEqual({ ws: "wss://slacko.example.com/worker", http: "https://slacko.example.com" });
    expect(relayAddresses("ws://127.0.0.1:8787/")).toEqual({ ws: "ws://127.0.0.1:8787/worker", http: "http://127.0.0.1:8787" });
  });

  it("backs off from 1 s, doubling, to 30 s, with jitter", () => {
    expect([0, 1, 2, 5, 10].map((n) => backoffMs(n, () => 1))).toEqual([1000, 2000, 4000, 30000, 30000]);
    expect(backoffMs(0, () => 0)).toBe(700);
  });

  it("creates the key once, readable only by this user, and reuses it", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "slacko-key-")), "nested", "key");
    const key = loadOrCreateKey(file);
    expect(key.length).toBeGreaterThanOrEqual(43);
    expect(loadOrCreateKey(file)).toBe(key);
    expect(readFileSync(file, "utf8").trim()).toBe(key);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("config", () => {
  it("relay mode needs no Slack tokens and defaults to Opus 5.5", () => {
    const c = loadConfig({ RELAY_URL: "https://relay" });
    expect(c.relayUrl).toBe("https://relay");
    expect(c.slackBotToken).toBeUndefined();
    expect(c.agent).toEqual({ provider: "claudeAgent", model: "claude-opus-5-5" });
    // The old ~/.slacko workspace is used only while it exists and the new one doesn't (before migrating).
    const [now, old] = [path.join(os.homedir(), ".cookiebot", "workspace"), path.join(os.homedir(), ".slacko", "workspace")];
    expect(c.workspace).toBe(!existsSync(now) && existsSync(old) ? old : now);
  });

  it("standalone needs its own Slack app and owner", () => {
    expect(() => loadConfig({})).toThrow(/SLACK_BOT_TOKEN/);
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_APP_TOKEN: "y" })).toThrow(/OWNER_SLACK_ID/);
    expect(loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_APP_TOKEN: "y", OWNER_SLACK_ID: OWNER }).ownerSlackId).toBe(OWNER);
  });

  it("continues DM conversations for 30 minutes by default; 0 turns it off", () => {
    expect(loadConfig({ RELAY_URL: "r" }).dmSessionMs).toBe(30 * 60_000);
    expect(loadConfig({ RELAY_URL: "r", SLACKO_DM_SESSION_MIN: "0" }).dmSessionMs).toBe(0);
    expect(() => loadConfig({ RELAY_URL: "r", SLACKO_DM_SESSION_MIN: "-5" })).toThrow(/SLACKO_DM_SESSION_MIN/);
    expect(() => loadConfig({ RELAY_URL: "r", MAX_CONCURRENT_RUNS: "0" })).toThrow(/positive integer/);
  });

  it("takes a model or provider/model", () => {
    expect(loadConfig({ RELAY_URL: "r", AGENT_MODEL: "claude-sonnet-5-5" }).agent).toEqual({ provider: "claudeAgent", model: "claude-sonnet-5-5" });
    expect(loadConfig({ RELAY_URL: "r", AGENT_MODEL: "codex/gpt-6-astra" }).agent).toEqual({ provider: "codex", model: "gpt-6-astra" });
  });

  it("uses t3.cmd on Windows and t3 elsewhere", () => {
    expect(defaultT3Bin("win32")).toMatch(/[\\/]\.t3[\\/]bin[\\/]t3\.cmd$/);
    expect(defaultT3Bin("darwin")).toMatch(/[\\/]\.t3[\\/]bin[\\/]t3$/);
  });
});

describe("winQuote", () => {
  it("wraps arguments for cmd.exe and drops characters that could escape the quotes", () => {
    expect(winQuote("Slacko: fix & ship | now > out")).toBe('"Slacko: fix & ship | now > out"');
    expect(winQuote('say "hi" 100% !now')).toBe('"say hi 100 now"');
  });
});

describe("relay client connection handling", () => {
  it("reconnects when the relay goes silent (no close event, e.g. after sleep), and skips resent requests", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    let connections = 0;
    wss.on("connection", (ws) => {
      connections++;
      ws.send(JSON.stringify({ type: "hello", botUserId: "U0BOT001", owner: { id: OWNER, name: "Priya" } }));
      // The same request on every connection, like a resend after a reconnect.
      ws.send(JSON.stringify({ type: "request", id: "req-1", trigger: "dm", messages: [] }));
      // …and then nothing: no pings, no close.
    });
    const port = (wss.address() as AddressInfo).port;
    const got: string[] = [];
    const client = new RelayClient({ url: `ws://127.0.0.1:${port}`, key: "k".repeat(43), onHello: () => {}, onPairCode: () => {}, onRequest: (r) => got.push(r.id), log: () => {}, deadAfterMs: 200 });
    client.start();
    try {
      const end = Date.now() + 5000;
      while (connections < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      expect(connections).toBeGreaterThanOrEqual(2);
      expect(got).toEqual(["req-1"]);
    } finally {
      client.stop();
      await new Promise((r) => wss.close(r));
    }
  });

  it("acknowledges a request once it's picked up, not when it arrives, and handles a resend only once", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    const acks: string[] = [];
    let relay!: { send: (m: unknown) => void };
    wss.on("connection", (ws) => {
      relay = { send: (m) => ws.send(JSON.stringify(m)) };
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data));
        if (msg.type === "ack") acks.push(msg.id);
      });
      relay.send({ type: "hello", botUserId: "U0BOT001", owner: { id: OWNER, name: "Priya" } });
    });
    const port = (wss.address() as AddressInfo).port;
    const got: string[] = [];
    let release!: () => void;
    let saved!: () => void;
    const client = new RelayClient({
      url: `ws://127.0.0.1:${port}`,
      key: "k".repeat(43),
      onHello: () => {},
      onPairCode: () => {},
      onRequest: (r, ack) => {
        got.push(r.id);
        if (r.id === "quick") return; // returns nothing: acknowledged at once
        if (r.id === "early") {
          // Says it's saved before it's done (a new request, once its row exists).
          saved = ack;
          return new Promise(() => {});
        }
        return new Promise<void>((res) => (release = res));
      },
      log: () => {},
    });
    client.start();
    const settle = () => new Promise((r) => setTimeout(r, 50));
    try {
      const end = Date.now() + 2000;
      while (!client.connected && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      relay.send({ type: "request", id: "slow", trigger: "dm", messages: [] });
      await settle();
      expect(got).toEqual(["slow"]);
      expect(acks).toEqual([]);
      // Resent (e.g. after a reconnect) while still being picked up: neither handled again nor acknowledged.
      relay.send({ type: "request", id: "slow", trigger: "dm", messages: [] });
      await settle();
      expect(got).toEqual(["slow"]);
      expect(acks).toEqual([]);
      release();
      await settle();
      expect(acks).toEqual(["slow"]);
      // Resent after it was picked up: acknowledged at once, not handled again.
      relay.send({ type: "request", id: "slow", trigger: "dm", messages: [] });
      relay.send({ type: "request", id: "quick", trigger: "dm", messages: [] });
      relay.send({ type: "request", id: "early", trigger: "dm", messages: [] });
      await settle();
      expect(got).toEqual(["slow", "quick", "early"]);
      expect(acks).toEqual(["slow", "slow", "quick"]);
      saved();
      saved();
      await settle();
      expect(acks).toEqual(["slow", "slow", "quick", "early"]);
    } finally {
      client.stop();
      await new Promise((r) => wss.close(r));
    }
  });

  it("while shutting down, still acknowledges a resend of a request it already handled", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    const acks: string[] = [];
    let relay!: { send: (m: unknown) => void };
    wss.on("connection", (ws) => {
      relay = { send: (m) => ws.send(JSON.stringify(m)) };
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data));
        if (msg.type === "ack") acks.push(msg.id);
      });
      relay.send({ type: "hello", botUserId: "U0BOT001", owner: { id: OWNER, name: "Priya" } });
    });
    const port = (wss.address() as AddressInfo).port;
    const got: string[] = [];
    const client = new RelayClient({ url: `ws://127.0.0.1:${port}`, key: "k".repeat(43), onHello: () => {}, onPairCode: () => {}, onRequest: (r) => void got.push(r.id), log: () => {} });
    client.start();
    const settle = () => new Promise((r) => setTimeout(r, 50));
    try {
      const end = Date.now() + 2000;
      while (!client.connected && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      relay.send({ type: "request", id: "done-1", trigger: "dm", messages: [] });
      await settle();
      expect(acks).toEqual(["done-1"]);
      client.drain();
      // Its ack was lost, so the relay sends it again, and a new one arrives too.
      relay.send({ type: "request", id: "done-1", trigger: "dm", messages: [] });
      relay.send({ type: "request", id: "new-1", trigger: "dm", messages: [] });
      await settle();
      // The handled one is acknowledged (or the next run would handle it again); the new one isn't taken.
      expect(acks).toEqual(["done-1", "done-1"]);
      expect(got).toEqual(["done-1"]);
    } finally {
      client.stop();
      await new Promise((r) => wss.close(r));
    }
  });

  it("a call cut off by the connection dropping fails as retryable, like one made while disconnected", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "hello", botUserId: "U0BOT001", owner: { id: OWNER, name: "Priya" } }));
      // The connection drops while the call is in flight.
      ws.on("message", (data) => void (JSON.parse(String(data)).type === "call" && ws.terminate()));
    });
    const port = (wss.address() as AddressInfo).port;
    let hello = false;
    const client = new RelayClient({ url: `ws://127.0.0.1:${port}`, key: "k".repeat(43), onHello: () => (hello = true), onPairCode: () => {}, onRequest: () => {}, log: () => {} });
    client.start();
    try {
      const end = Date.now() + 2000;
      while (!hello && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      const err = await client.call("chat.postMessage", { channel: "C0000001", text: "draft reminder" }).catch((e: unknown) => e);
      expect(slackErrorCode(err)).toBe("relay_disconnected");
      // So a draft reminder or a merged notice is tried again on the next poll, not given up.
      expect(retryable(err)).toBe(true);
    } finally {
      client.stop();
      await new Promise((r) => wss.close(r));
    }
  });
});

describe("relay client handshake", () => {
  it("gives up on a connect that never completes, and tries again", async () => {
    // Accepts the TCP connection, then never answers the WebSocket upgrade.
    const sockets: Socket[] = [];
    const server = createNetServer((s) => void sockets.push(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const client = new RelayClient({ url: `ws://127.0.0.1:${port}`, key: "k".repeat(43), onHello: () => {}, onPairCode: () => {}, onRequest: () => {}, log: () => {}, handshakeTimeoutMs: 100 });
    client.start();
    try {
      // The first retry comes about 1 s after the first attempt times out.
      const end = Date.now() + 4000;
      while (sockets.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      expect(sockets.length).toBeGreaterThanOrEqual(2);
    } finally {
      client.stop();
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  });
});

describe("Worker.onStopButton", () => {
  it("stops the owner's own request, the same as replying stop", async () => {
    const stopped: string[] = [];
    const { worker, store, calls } = setup({ onStop: (row) => void stopped.push(row.id) });
    const row = store.create({ id: "r1", channel: "C0000001", threadTs: "1.0", requesterId: OWNER, requesterName: "P", channelKind: "channel", channelName: null, permalink: null });
    await worker.onStopButton({ action: "run_stop", ref: `run:${row.id}`, channel: "C0000001", ts: "1.5" });
    expect(stopped).toEqual(["r1"]);
    expect(calls).toEqual([{ kind: "stop", args: [expect.objectContaining({ id: "r1" })] }]);
  });

  it("ignores someone else's request, another channel, or a bad ref", async () => {
    const { worker, store, calls } = setup();
    store.create({ id: "theirs", channel: "C0000001", threadTs: "1.0", requesterId: "U0000009", requesterName: "B", channelKind: "channel", channelName: null, permalink: null });
    store.create({ id: "r1", channel: "C0000001", threadTs: "2.0", requesterId: OWNER, requesterName: "P", channelKind: "channel", channelName: null, permalink: null });
    await worker.onStopButton({ action: "run_stop", ref: "run:theirs" });
    await worker.onStopButton({ action: "run_stop", ref: "run:r1", channel: "C0000002" });
    await worker.onStopButton({ action: "run_stop", ref: "gh:r1:7" });
    await worker.onStopButton({ action: "run_stop", ref: "run:nope" });
    expect(calls).toEqual([]);
  });
});

describe("botAuthor", () => {
  it("tells two owners' Slackos apart by the relay's footer", () => {
    const ctx = (text: string) => ({ blocks: [{ type: "section" }, { type: "context", elements: [{ text }] }] });
    expect(botAuthor(ctx("claude-opus-5-5 · <t3://x|T3 thread> · for Priya"), "Slacko")).toBe("Slacko (for Priya)");
    expect(botAuthor(ctx("for Bhanu"), "Slacko")).toBe("Slacko (for Bhanu)");
    expect(botAuthor(ctx("claude-opus-5-5"), "Slacko")).toBe("Slacko");
    expect(botAuthor({}, "Slacko")).toBe("Slacko");
  });
});

describe("SlackAdapter.conversation", () => {
  it("marks top-level messages that have a thread, so the agent doesn't answer them again", async () => {
    const t = new FakeTransport();
    t.call = async (method: string, args: Record<string, any>): Promise<any> => {
      t.calls.push({ method, args });
      if (method === "users.info") return { user: { profile: { display_name: "Priya" } } };
      if (method === "conversations.history")
        return {
          messages: [
            { ts: "1700000002.000000", user: OWNER, text: "what is RTR?", reply_count: 3 },
            { ts: "1700000001.000000", user: OWNER, text: "hi", reply_count: 1 },
            { ts: "1700000000.500000", user: OWNER, text: "no thread here" },
          ],
        };
      if (method === "conversations.replies") return { messages: [{ ts: "1700000002.000000", user: OWNER, text: "what is RTR?", reply_count: 3 }] };
      return {};
    };
    const slack = new SlackAdapter(t);
    const top = await slack.conversation("D0000001", "1700000009.000000", null, "Slacko");
    expect(top.chat.map((c) => c.text.replace(/^\[\d\d:\d\d\] /, ""))).toEqual([
      "no thread here",
      "hi [1 reply in its thread, not shown]",
      "what is RTR? [3 replies in its thread, not shown]",
    ]);
    // Inside a thread the replies are shown, so no marker.
    const inThread = await slack.conversation("D0000001", "1700000009.000000", "1700000002.000000", "Slacko");
    expect(inThread.chat[0]!.text).not.toContain("in its thread");
  });
});
