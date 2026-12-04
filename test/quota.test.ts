// The relay's Slack quota parts on their own (src/relay/quota.ts): which client a call goes through,
// the call and 429 counts the admin page shows, and the scoped rate-limit log lines. Merging status
// edits through the relay is tested end to end in relay.test.ts.
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  FORGET_EDITS_MS,
  OWNER_WINDOW_MS,
  READ_METHODS,
  STATUS_EDIT_GAP_MS,
  SlackQuota,
  StatusEdits,
  UPDATE_BUDGET_PER_MINUTE,
  clientFor,
  splitCalls,
} from "../src/relay/quota.ts";
import { logRateLimits } from "../src/slack/transport.ts";

const noEdits = { waiting: 0, saved: 0, delayed: 0 };

describe("clientFor and splitCalls", () => {
  it("sends reads through the reads client and everything else through the posts client", () => {
    for (const m of ["conversations.history", "conversations.replies", "conversations.members", "conversations.info", "users.info", "files.info"])
      expect(clientFor(m)).toBe("reads");
    for (const m of [
      "chat.postMessage",
      "chat.update",
      "chat.delete",
      "reactions.add",
      "views.open",
      "views.publish",
      "chat.postEphemeral",
      "conversations.open",
    ])
      expect(clientFor(m)).toBe("posts");
    // Unknown methods go with posts: a new write must never be counted as a read.
    expect(clientFor("files.completeUploadExternal")).toBe("posts");
    expect(READ_METHODS.has("chat.update")).toBe(false);
  });

  it("a reads client stuck on a 429 doesn't hold up posts", async () => {
    const seen: string[] = [];
    const call = splitCalls({
      reads: { apiCall: (m) => (seen.push(`reads ${m}`), new Promise(() => {})) },
      posts: { apiCall: async (m) => (seen.push(`posts ${m}`), { ok: true }) },
    });
    void call("conversations.history", { channel: "C1" });
    await expect(call("chat.postMessage", { channel: "C1", text: "hi" })).resolves.toEqual({ ok: true });
    await expect(call("chat.update", { channel: "C1", ts: "1.1", text: "hi" })).resolves.toEqual({ ok: true });
    expect(seen).toEqual(["reads conversations.history", "posts chat.postMessage", "posts chat.update"]);
  });
});

describe("SlackQuota", () => {
  it("counts calls per method over the last minute, with the tier's limit when Slack documents one", () => {
    let now = 1_000_000;
    const q = new SlackQuota(() => now);
    q.called("conversations.history");
    now += 30_000;
    q.called("conversations.history");
    q.called("chat.postMessage");
    expect(q.view(noEdits).methods).toEqual([
      { method: "conversations.history", client: "reads", lastMinute: 2, tier: 3, limit: 50 },
      { method: "chat.postMessage", client: "posts", lastMinute: 1 },
    ]);
    now += 30_000; // the first call is now a minute old
    expect(q.lastMinute("conversations.history")).toBe(1);
    now += 30_000;
    expect(q.view(noEdits).methods).toEqual([]);
  });

  it("lists the top callers over the last 10 minutes", () => {
    let now = 1_000_000;
    const q = new SlackQuota(() => now);
    q.calledFor("U1");
    now += OWNER_WINDOW_MS - 1;
    q.calledFor("U2");
    q.calledFor("U2");
    expect(q.view(noEdits).topOwners).toEqual([
      { owner: "U2", calls: 2, refused: 0, refusedBy: {} },
      { owner: "U1", calls: 1, refused: 0, refusedBy: {} },
    ]);
    now += 1;
    expect(q.view(noEdits).topOwners).toEqual([{ owner: "U2", calls: 2, refused: 0, refusedBy: {} }]);
  });

  it("lists the calls each owner's budget refused, by kind, and anyone with refusals even outside the top callers", () => {
    const now = 1_000_000;
    const q = new SlackQuota(() => now);
    // Twelve busy owners: only the top 10 are listed, unless their budget refused some of their calls.
    for (let i = 0; i < 12; i++) for (let n = 0; n <= i; n++) q.calledFor(`U${String(i).padStart(2, "0")}`);
    const refused = new Map([
      ["U11", { read: 2, lookup: 1 }], // the busiest
      ["U00", { post: 2 }], // the quietest, outside the top 10
      ["U99", { read: 5 }], // refused an hour ago, no calls in the last 10 minutes
      ["U05", { read: 0 }], // nothing refused
    ]);
    const top = q.view(noEdits, refused).topOwners;
    expect(top[0]).toEqual({ owner: "U11", calls: 12, refused: 3, refusedBy: { read: 2, lookup: 1 } });
    expect(top.map((o) => o.owner)).toEqual(["U11", "U10", "U09", "U08", "U07", "U06", "U05", "U04", "U03", "U02", "U00", "U99"]);
    expect(top.find((o) => o.owner === "U00")).toEqual({ owner: "U00", calls: 1, refused: 2, refusedBy: { post: 2 } });
    expect(top.find((o) => o.owner === "U99")).toEqual({ owner: "U99", calls: 0, refused: 5, refusedBy: { read: 5 } });
    expect(top.find((o) => o.owner === "U05")).toEqual({ owner: "U05", calls: 6, refused: 0, refusedBy: {} });
    expect(top.some((o) => o.owner === "U01")).toBe(false);
    // Without the budget's counts, the list is the top 10 as before.
    expect(q.view(noEdits).topOwners).toHaveLength(10);
  });

  it("keeps the latest 20 rate limits, and a shorter 429 doesn't end a pause early", () => {
    let now = 1_000_000;
    const q = new SlackQuota(() => now);
    q.rateLimited("posts", "chat.update", 30);
    q.rateLimited("posts", "reactions.add", 5);
    expect(q.paused("posts")).toBe(true);
    expect(q.paused("reads")).toBe(false);
    expect(q.view(noEdits).paused).toEqual([{ client: "posts", until: now + 30_000 }]);
    now += 29_999;
    expect(q.paused("posts")).toBe(true);
    now += 1;
    expect(q.paused("posts")).toBe(false);
    expect(q.view(noEdits).paused).toEqual([]);
    for (let i = 0; i < 25; i++) q.rateLimited("reads", `m${i}`, 1);
    const limits = q.view(noEdits).recentLimits;
    expect(limits).toHaveLength(20);
    expect(limits[0]).toMatchObject({ method: "m24", client: "reads", retrySec: 1 });
  });
});

describe("StatusEdits", () => {
  it("the first edit of a message and an edit with no buttons always go at once", async () => {
    const now = 1_000_000;
    const sent: string[] = [];
    const edits = new StatusEdits({ now: () => now, updatesLastMinute: () => 0, onError: () => {} });
    await edits.submit("C1:1", "U1", '{"b":1}', async () => sent.push("first"));
    await edits.submit("C1:1", "U1", null, async () => sent.push("final"));
    await edits.submit("C1:1", "U1", null, async () => sent.push("final again"));
    expect(sent).toEqual(["first", "final", "final again"]);
  });

  it("forgets a message left alone for 15 minutes: its next edit counts as a first one, even over the budget", async () => {
    let now = 1_000_000;
    let updates = 0;
    const sent: string[] = [];
    const edits = new StatusEdits({ now: () => now, updatesLastMinute: () => updates, onError: () => {} });
    await edits.submit("C1:1", "U1", "w", async () => sent.push("one"));
    now += FORGET_EDITS_MS;
    await edits.flush();
    // Over the minute's budget, a status-line edit would wait; a forgotten message's edit doesn't.
    // Before (without the forgetting), this one was kept, and #last grew with every message edited.
    updates = UPDATE_BUDGET_PER_MINUTE;
    await expect(edits.submit("C1:1", "U1", "w", async () => sent.push("two"))).resolves.toBe(2);
    expect(sent).toEqual(["one", "two"]);
    // A message edited within the 15 minutes is still a status line: kept while over the budget.
    now += STATUS_EDIT_GAP_MS;
    await edits.flush();
    await expect(edits.submit("C1:1", "U1", "w", async () => sent.push("three"))).resolves.toBeUndefined();
  });

  it("a failed merged send is reported, not thrown, and the next edit still goes", async () => {
    let now = 1_000_000;
    const errors: string[] = [];
    const edits = new StatusEdits({ now: () => now, updatesLastMinute: () => 0, onError: (key) => errors.push(key) });
    await edits.submit("C1:1", "U1", "w", async () => "ok");
    await edits.submit("C1:1", "U1", "w", async () => Promise.reject(new Error("message_not_found")));
    now += 30_000;
    await edits.flush();
    expect(errors).toEqual(["C1:1"]);
    await expect(edits.submit("C1:1", "U1", null, async () => "final")).resolves.toBe("final");
  });

  it("after a failed merged send, the next edit to that message goes at once and its answer reaches the worker", async () => {
    let now = 1_000_000;
    const edits = new StatusEdits({ now: () => now, updatesLastMinute: () => 0, onError: () => {} });
    await edits.submit("C1:1", "U1", "w", async () => "ok");
    await edits.submit("C1:1", "U1", "w", async () => Promise.reject(new Error("ratelimited")));
    now += 30_000;
    await edits.flush();
    now += 1_000;
    // Before: kept another 30 s and answered ok, though the last text never showed.
    await expect(edits.submit("C1:1", "U1", "w", async () => "sent")).resolves.toBe("sent");
  });
});

describe("logRateLimits with a scope (the relay's two clients)", () => {
  it("names the client, reports only the method and wait, and logs the end", () => {
    vi.useFakeTimers();
    try {
      const client = new EventEmitter();
      const logs: string[] = [];
      const limits: Array<[string, number]> = [];
      logRateLimits(client as never, (m) => logs.push(m), Date.now, { scope: "reads", onLimit: (method, sec) => limits.push([method, sec]) });
      client.emit("rate_limited", 20, { url: "https://slack.com/api/conversations.history", body: { text: "private words" } });
      expect(logs).toEqual(["Slack rate-limited conversations.history: the relay's reads wait 20 s"]);
      expect(limits).toEqual([["conversations.history", 20]]);
      vi.advanceTimersByTime(20_000);
      expect(logs.at(-1)).toBe("The relay's reads are going through again after the rate limit");
      expect(logs.join("\n")).not.toContain("private words");
    } finally {
      vi.useRealTimers();
    }
  });
});
