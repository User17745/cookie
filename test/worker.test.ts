import { mkdtempSync, statSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Worker } from "../src/worker/worker.ts";
import { SlackAdapter } from "../src/slack/adapter.ts";
import type { SlackTransport } from "../src/slack/transport.ts";
import { Store } from "../src/store/db.ts";
import type { Supervisor } from "../src/runs/supervisor.ts";
import { RelayClient, backoffMs, loadOrCreateKey, relayAddresses } from "../src/worker/relay-client.ts";
import { botAuthor } from "../src/slack/adapter.ts";
import { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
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

function setup() {
  const t = new FakeTransport();
  const store = new Store(":memory:");
  const calls: Array<{ kind: string; args: unknown[] }> = [];
  const supervisor = {
    submitNew: async (...args: unknown[]) => void calls.push({ kind: "new", args }),
    submitFollowUp: async (...args: unknown[]) => void calls.push({ kind: "followUp", args }),
    retry: async (...args: unknown[]) => void calls.push({ kind: "retry", args }),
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

  it("sends messages in an existing Slacko thread as a follow-up, and `retry` as a retry", async () => {
    const { worker, store, calls } = setup();
    store.create({ id: "q1", channel: "C0000001", threadTs: "1700000000.000001", requesterId: OWNER, requesterName: "Priya", channelKind: "channel", channelName: null, permalink: null, status: "failed" });
    const inThread = (text: string) => ({ channel: "C0000001", user: OWNER, text, ts: "1700000000.000009", thread_ts: "1700000000.000001" });
    await worker.handle({ id: "a", trigger: "mention", messages: [inThread("<@U0BOT001> retry")] });
    await worker.handle({ id: "b", trigger: "mention", messages: [inThread("<@U0BOT001> make it bigger")] });
    expect(calls.map((c) => c.kind)).toEqual(["retry", "followUp"]);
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
    expect(c.workspace).toBe(path.join(os.homedir(), ".slacko", "workspace"));
  });

  it("standalone needs its own Slack app and owner", () => {
    expect(() => loadConfig({})).toThrow(/SLACK_BOT_TOKEN/);
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_APP_TOKEN: "y" })).toThrow(/OWNER_SLACK_ID/);
    expect(loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_APP_TOKEN: "y", OWNER_SLACK_ID: OWNER }).ownerSlackId).toBe(OWNER);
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
