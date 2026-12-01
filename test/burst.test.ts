import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BurstCollector, quietWindowFor } from "../src/slack/burst.ts";

describe("BurstCollector", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("flushes messages together after the quiet window", () => {
    const flushed: Array<[string, string[]]> = [];
    const c = new BurstCollector<string>(1000, (k, items) => flushed.push([k, items]));
    c.add("a", "one");
    vi.advanceTimersByTime(800);
    c.add("a", "two");
    vi.advanceTimersByTime(800);
    expect(flushed).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(flushed).toEqual([["a", ["one", "two"]]]);
    expect(c.has("a")).toBe(false);
  });

  it("keeps keys independent", () => {
    const flushed: string[] = [];
    const c = new BurstCollector<string>(1000, (k) => flushed.push(k));
    c.add("a", "x");
    vi.advanceTimersByTime(500);
    c.add("b", "y");
    vi.advanceTimersByTime(500);
    expect(flushed).toEqual(["a"]);
    vi.advanceTimersByTime(500);
    expect(flushed).toEqual(["a", "b"]);
  });

  it("uses the latest item's quiet window", () => {
    const flushed: string[][] = [];
    const c = new BurstCollector<string>(
      (t) => quietWindowFor(t, 1000),
      (_k, items) => flushed.push(items),
    );
    c.add("a", "on the pricing page:");
    vi.advanceTimersByTime(1500);
    expect(flushed).toEqual([]);
    c.add("a", "go");
    vi.advanceTimersByTime(0);
    expect(flushed).toEqual([["on the pricing page:", "go"]]);
  });
});

describe("quietWindowFor", () => {
  it("waits longer for unfinished messages", () => {
    expect(quietWindowFor("change these:", 15000)).toBe(30000);
    expect(quietWindowFor("make it green and", 15000)).toBe(30000);
    expect(quietWindowFor("also…", 15000)).toBe(30000);
  });

  it("waits less for finished messages", () => {
    expect(quietWindowFor("Make the CTA green.", 15000)).toBe(7500);
    expect(quietWindowFor("can you check?", 15000)).toBe(7500);
  });

  it("flushes right away on go", () => {
    expect(quietWindowFor("go", 15000)).toBe(0);
    expect(quietWindowFor("that's it!", 15000)).toBe(0);
  });

  it("uses the default otherwise", () => {
    expect(quietWindowFor("make the CTA green", 15000)).toBe(15000);
  });
});
