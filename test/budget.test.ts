// The per-owner budget for worker calls (src/relay/budget.ts): token buckets per kind of call.
import { describe, expect, it } from "vitest";
import { CallBudget, DEFAULT_BUDGETS, familyOf } from "../src/relay/budget.ts";
import { METHOD_TIER, TIER_PER_MINUTE } from "../src/relay/quota.ts";

const SPECS = {
  post: { capacity: 3, perSecond: 1 },
  edit: { capacity: 3, perSecond: 1 },
  read: { capacity: 2, perSecond: 0.5 },
  other: { capacity: 5, perSecond: 5 },
  lookup: { capacity: 2, perSecond: 1 },
};

describe("call budget", () => {
  it("sorts calls into posts, Tier 3 edits and lookups, reads and the rest", () => {
    for (const m of ["chat.postMessage", "relay.askSecret", "relay.publishHome", "files.uploadV2"]) expect(familyOf(m)).toBe("post");
    for (const m of ["chat.update", "chat.delete", "reactions.add", "conversations.open", "conversations.info"]) expect(familyOf(m)).toBe("edit");
    expect(familyOf("conversations.history")).toBe("read");
    expect(familyOf("conversations.replies")).toBe("read");
    for (const m of ["users.info", "files.info", "relay.watchLinks", "no.such.method"]) expect(familyOf(m)).toBe("other");
  });

  it("allows a burst up to the bucket's size, then one call per refill", () => {
    let now = 0;
    const b = new CallBudget(() => now, SPECS);
    expect([1, 2, 3, 4].map(() => b.take("U1", "chat.postMessage"))).toEqual([true, true, true, false]);
    now += 999;
    expect(b.take("U1", "chat.postMessage")).toBe(false);
    now += 1;
    expect(b.take("U1", "chat.postMessage")).toBe(true);
    // Refills stop at the bucket's size.
    now += 60_000;
    expect([1, 2, 3, 4].map(() => b.take("U1", "chat.update"))).toEqual([true, true, true, false]);
  });

  it("keeps owners and kinds of call apart", () => {
    const b = new CallBudget(() => 0, SPECS);
    expect(b.take("U1", "conversations.history")).toBe(true);
    expect(b.take("U1", "conversations.replies")).toBe(true);
    expect(b.take("U1", "conversations.history")).toBe(false);
    expect(b.take("U2", "conversations.history")).toBe(true);
    expect(b.take("U1", "chat.postMessage")).toBe(true);
    expect(b.take("U1", "users.info")).toBe(true);
  });

  it("reports tokens left and refusals in the last hour, without changing anything", () => {
    let now = 0;
    const b = new CallBudget(() => now, SPECS);
    expect(b.stats()).toEqual([]);
    b.take("U1", "conversations.history");
    b.take("U1", "conversations.history");
    b.take("U1", "conversations.history");
    expect(b.stats()).toEqual([{ owner: "U1", family: "read", tokens: 0, capacity: 2, refusedLastHour: 1 }]);
    now += 2000;
    expect(b.stats()[0]).toMatchObject({ tokens: 1, refusedLastHour: 1 });
    // Looking twice gives the same answer: stats doesn't spend or bank tokens.
    expect(b.stats()[0]).toMatchObject({ tokens: 1 });
    expect(b.take("U1", "conversations.history")).toBe(true);
    expect(b.take("U1", "conversations.history")).toBe(false);
    now += 3600_000;
    expect(b.stats()[0]).toMatchObject({ tokens: 2, refusedLastHour: 0 });
  });

  it("forgets buckets that are full again with no recent refusals", () => {
    let now = 0;
    const b = new CallBudget(() => now, SPECS);
    b.take("U1", "chat.postMessage");
    for (let i = 0; i < 3; i++) b.take("U2", "conversations.history");
    b.sweep();
    expect(b.stats().map((s) => s.owner)).toEqual(["U1", "U2"]);
    now += 10_000;
    b.sweep();
    // U2's bucket is full again but was refused within the hour: still shown.
    expect(b.stats().map((s) => s.owner)).toEqual(["U2"]);
    now += 3600_000;
    b.sweep();
    expect(b.stats()).toEqual([]);
  });

  it("defaults leave room for a busy pickup and a reply in parts, and refill reads slowest", () => {
    // A pickup reads a thread (5 pages) plus up to 10 pasted links at 3 reads each.
    expect(DEFAULT_BUDGETS.read.capacity).toBeGreaterThanOrEqual(5 + 10 * 3);
    expect(DEFAULT_BUDGETS.post.perSecond).toBe(1);
    expect(DEFAULT_BUDGETS.read.perSecond).toBeLessThan(DEFAULT_BUDGETS.post.perSecond);
  });

  it("refills one person's Tier 3 calls slower than Slack's limit for the whole app", () => {
    for (const m of ["chat.update", "chat.delete", "reactions.add", "conversations.open", "conversations.info"]) expect(METHOD_TIER[m]).toBe(3);
    expect(DEFAULT_BUDGETS.edit.perSecond * 60).toBeLessThan(TIER_PER_MINUTE[3]);
    // A run's status line is edited at most once a poll: a few runs at once still fit.
    expect(DEFAULT_BUDGETS.edit.perSecond * 60).toBeGreaterThanOrEqual(4 * 6);
  });

  it("lets a lookup under way finish past zero, then makes the owner wait for the debt", () => {
    let now = 0;
    const b = new CallBudget(() => now, SPECS);
    expect(b.takeFrom("U1", "lookup")).toBe(true);
    expect(b.takeFrom("U1", "lookup")).toBe(true);
    expect(b.takeFrom("U1", "lookup")).toBe(false);
    // The rest of a long member list: taken anyway, and not counted as refused.
    expect(b.takeFrom("U1", "lookup", true)).toBe(true);
    expect(b.takeFrom("U1", "lookup", true)).toBe(true);
    expect(b.stats()).toEqual([{ owner: "U1", family: "lookup", tokens: -2, capacity: 2, refusedLastHour: 1 }]);
    // Two tokens owed: one a second, so the next lookup waits three seconds, not one.
    now += 2000;
    expect(b.takeFrom("U1", "lookup")).toBe(false);
    now += 1000;
    expect(b.takeFrom("U1", "lookup")).toBe(true);
    // Lookups don't touch the budget for the calls that needed them.
    expect(b.take("U1", "users.info")).toBe(true);
  });

  it("keeps one person's member lookups under Slack's Tier 3 limit for the whole app", () => {
    const { capacity, perSecond } = DEFAULT_BUDGETS.lookup;
    // In any one minute: the burst plus a minute of refills.
    expect(capacity + perSecond * 60).toBeLessThan(TIER_PER_MINUTE[3]);
  });
});
