import { describe, expect, it, vi } from "vitest";
import { Batcher, batchKey, decide, mentionAddedByEdit, SeenEvents, type DecideContext } from "../src/shared/router.ts";
import type { SlackMessage } from "../src/shared/protocol.ts";

const BOT = "UBOT";
const msg = (over: Partial<SlackMessage> = {}): SlackMessage => ({
  channel: "C1",
  channel_type: "channel",
  user: "U1",
  text: "hello there",
  ts: "100.000001",
  ...over,
});
const ctx = (over: Partial<DecideContext> = {}): DecideContext => ({ botUserId: BOT, hasOpenBatch: () => false, isSolo: async () => false, ...over });

describe("decide: when Slacko acts", () => {
  it("acts on every DM", async () => {
    expect(await decide(msg({ channel: "D1", channel_type: "im" }), ctx())).toMatchObject({ kind: "collect", trigger: "dm", first: true });
  });

  it("needs an @mention in channels, private channels, group DMs and threads", async () => {
    for (const channel_type of ["channel", "group", "mpim"]) {
      expect(await decide(msg({ channel_type }), ctx())).toEqual({ kind: "ignore" });
      expect(await decide(msg({ channel_type, text: `<@${BOT}> fix the footer` }), ctx())).toMatchObject({ kind: "collect", trigger: "mention" });
    }
    const reply = { thread_ts: "99.000001", ts: "100.000002" };
    expect(await decide(msg(reply), ctx())).toEqual({ kind: "ignore" });
    expect(await decide(msg({ ...reply, text: `<@${BOT}> and this` }), ctx())).toMatchObject({ kind: "collect", key: "C1:99.000001:U1" });
  });

  it("treats a channel where the sender is the only human like a DM", async () => {
    const isSolo = vi.fn(async () => true);
    expect(await decide(msg(), ctx({ isSolo }))).toMatchObject({ kind: "collect", trigger: "solo" });
    // A mention or a DM doesn't need the (cached, but not free) membership check.
    isSolo.mockClear();
    await decide(msg({ text: `<@${BOT}> hi there` }), ctx({ isSolo }));
    expect(isSolo).not.toHaveBeenCalled();
  });

  it("lets the sender's next messages join an open batch without a tag", async () => {
    expect(await decide(msg({ text: "and the header too" }), ctx({ hasOpenBatch: (k) => k === "C1:top:U1" }))).toMatchObject({ kind: "collect", first: false });
    // Someone else's message in the same place doesn't join it.
    expect(await decide(msg({ user: "U2", text: "and the header too" }), ctx({ hasOpenBatch: (k) => k === "C1:top:U1" }))).toEqual({ kind: "ignore" });
  });

  it("ignores the word Slacko without the @, bots, Slacko itself, edits and joins", async () => {
    expect(await decide(msg({ text: "Slacko, fix this" }), ctx())).toEqual({ kind: "ignore" });
    expect(await decide(msg({ channel_type: "im", bot_id: "B1" }), ctx())).toEqual({ kind: "ignore" });
    expect(await decide(msg({ channel_type: "im", user: BOT }), ctx())).toEqual({ kind: "ignore" });
    for (const subtype of ["message_changed", "message_deleted", "channel_join", "bot_message"]) {
      expect(await decide(msg({ channel_type: "im", subtype }), ctx())).toEqual({ kind: "ignore" });
    }
    expect(await decide(msg({ channel_type: "im", subtype: "file_share", files: [{ id: "F1" }] }), ctx())).toMatchObject({ kind: "collect" });
  });

  it("takes a tagged thread reply sent with 'Also send to channel' as a request in that thread", async () => {
    const broadcast = msg({ subtype: "thread_broadcast", thread_ts: "99.000001", ts: "100.000002", text: `<@${BOT}> please check this` });
    expect(await decide(broadcast, ctx())).toEqual({ kind: "collect", key: "C1:99.000001:U1", trigger: "mention", first: true });
    // Untagged, it's a thread reply like any other: ignored.
    expect(await decide({ ...broadcast, text: "fyi everyone" }, ctx())).toEqual({ kind: "ignore" });
    // It joins the sender's open batch in that thread.
    expect(await decide({ ...broadcast, text: "and the header" }, ctx({ hasOpenBatch: (k) => k === "C1:99.000001:U1" }))).toMatchObject({
      kind: "collect",
      first: false,
    });
  });

  it("just reacts to a thanks, and takes a bare mention as a request", async () => {
    expect(await decide(msg({ channel_type: "im", text: "thanks!" }), ctx())).toEqual({ kind: "thanks" });
    expect(await decide(msg({ text: `<@${BOT}>` }), ctx())).toMatchObject({ kind: "collect", trigger: "mention" });
    expect(await decide(msg({ text: `  <@${BOT}>  `, thread_ts: "1.0", ts: "2.0" }), ctx())).toMatchObject({ kind: "collect", trigger: "mention" });
    // An empty message that doesn't mention Slacko is still nothing.
    expect(await decide(msg({ text: "   " }), ctx({ isSolo: async () => true }))).toEqual({ kind: "ignore" });
  });
});

describe("mentionAddedByEdit", () => {
  const changed = (before: string | undefined, after: string, extra: Record<string, unknown> = {}) => ({
    channel: "C1",
    channel_type: "channel",
    subtype: "message_changed",
    message: { user: "U1", text: after, ts: "100.000001", thread_ts: "99.000001", ...extra },
    ...(before === undefined ? {} : { previous_message: { user: "U1", text: before, ts: "100.000001" } }),
  });
  it("returns the edited message when the edit adds the tag, keeping its place", () => {
    expect(mentionAddedByEdit(changed("hi <@U2>", `hi <@${BOT}>`), BOT)).toMatchObject({
      channel: "C1",
      channel_type: "channel",
      user: "U1",
      text: `hi <@${BOT}>`,
      ts: "100.000001",
      thread_ts: "99.000001",
    });
    expect(mentionAddedByEdit(changed(undefined, `hi <@${BOT}>`), BOT)).not.toBeNull();
  });
  it("ignores edits that keep, remove or never add the tag, and other events", () => {
    expect(mentionAddedByEdit(changed(`hi <@${BOT}>`, `hey <@${BOT}>`), BOT)).toBeNull();
    expect(mentionAddedByEdit(changed(`hi <@${BOT}>`, "hi"), BOT)).toBeNull();
    expect(mentionAddedByEdit(changed("hi", "hey"), BOT)).toBeNull();
    expect(mentionAddedByEdit({ channel: "C1", text: `<@${BOT}> hi`, ts: "1.0" }, BOT)).toBeNull();
    expect(mentionAddedByEdit({ subtype: "message_changed", channel: "C1" }, BOT)).toBeNull();
  });
});

describe("Batcher", () => {
  it("sends one batch per sender per place once they pause, adapting the wait", async () => {
    vi.useFakeTimers();
    try {
      const batches: Array<[string, string, string[]]> = [];
      const b = new Batcher(1000, (owner, trigger, ms) => batches.push([owner, trigger, ms.map((m) => m.text ?? "")]));
      const a = msg({ text: `<@${BOT}> change the hero:` });
      b.add(batchKey(a), "mention", a);
      vi.advanceTimersByTime(1500); // ends with ":" → waits 2× the base
      expect(batches).toEqual([]);
      const c = msg({ text: "make it green.", ts: "101.000001" });
      b.add(batchKey(c), "mention", c);
      vi.advanceTimersByTime(499);
      expect(batches).toEqual([]);
      vi.advanceTimersByTime(1); // ends with "." → half the base
      expect(batches).toEqual([["U1", "mention", [`<@${BOT}> change the hero:`, "make it green."]]]);

      const go = msg({ channel: "D1", text: "go" });
      b.add(batchKey(go), "dm", go);
      vi.advanceTimersByTime(0);
      expect(batches).toHaveLength(2); // "go" sends now
    } finally {
      vi.useRealTimers();
    }
  });

  it("judges a message by its words, not a trailing @mention", async () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      const b = new Batcher(1000, (_o, _t, ms) => sent.push(ms[0]!.text!));
      const m = msg({ text: `fix the footer. <@${BOT}>` });
      b.add(batchKey(m), "mention", m);
      vi.advanceTimersByTime(500);
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SeenEvents", () => {
  it("lets each Slack event ID through once, forgets it after an hour, and always lets ID-less events through", () => {
    let now = 0;
    const seen = new SeenEvents(() => now);
    expect(seen.first("Ev1")).toBe(true);
    expect(seen.first("Ev1")).toBe(false);
    expect(seen.first("Ev2")).toBe(true);
    expect(seen.first(undefined)).toBe(true);
    expect(seen.first(undefined)).toBe(true);
    now += 60 * 60_000;
    expect(seen.first("Ev1")).toBe(true); // long gone from memory; Slack never retries this late
  });
});
