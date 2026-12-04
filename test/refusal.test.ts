// A worker the relay refuses exits non-zero (so its service restarts it) and the next start waits
// before reconnecting: src/worker/refusal.ts.
import { mkdtempSync, statSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REFUSED_EXIT_CODE, clearRefusal, formatWait, pendingWait, readRefusal, recordRefusal, refusalWaitMs } from "../src/worker/refusal.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const file = () => path.join(mkdtempSync(path.join(os.tmpdir(), "slacko-refused-")), "refused.json");

describe("refusals", () => {
  it("exits with a code services count as failed", () => {
    expect(REFUSED_EXIT_CODE).not.toBe(0);
  });

  it("waits 5 minutes after the first refusal, doubling to 6 hours", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) => refusalWaitMs(n) / MIN)).toEqual([5, 10, 20, 40, 80, 160, 320, 360, 360]);
    expect(refusalWaitMs(0)).toBe(5 * MIN);
  });

  it("saves a refusal readable only by this user, and the next start waits out the rest of it", () => {
    const f = file();
    const now = 1_000_000_000_000;
    expect(pendingWait(f, "1.0.0", now)).toBeNull();
    const r = recordRefusal(f, "this worker was unpaired or revoked", true, "1.0.0", now);
    expect(r).toEqual({ at: now, count: 1, reason: "this worker was unpaired or revoked", pairAgain: true, version: "1.0.0" });
    if (process.platform !== "win32") expect(statSync(f).mode & 0o777).toBe(0o600);
    // launchd and systemd restart it 30 s later: it waits the other 4.5 minutes.
    expect(pendingWait(f, "1.0.0", now + 30_000)).toEqual({ ms: 4.5 * MIN, refusal: r });
    // Started after the wait is over (by hand, or a slow restart): connects at once.
    expect(pendingWait(f, "1.0.0", now + 5 * MIN)).toBeNull();
  });

  it("counts refusals in a row, so two machines sharing a key don't keep knocking each other off every minute", () => {
    const f = file();
    let now = 1_000_000_000_000;
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      // Each refusal comes right after the previous wait: the connection never lasts.
      const r = recordRefusal(f, "another worker connected with the same key", true, "1.0.0", now);
      waits.push(refusalWaitMs(r.count) / MIN);
      now += refusalWaitMs(r.count) + MIN;
    }
    expect(waits).toEqual([5, 10, 20, 40]);
  });

  it("starts from 5 minutes again a day after the last refusal, or on a new version", () => {
    const f = file();
    const now = 1_000_000_000_000;
    recordRefusal(f, "x", false, "1.0.0", now);
    expect(recordRefusal(f, "x", false, "1.0.0", now + HOUR).count).toBe(2);
    expect(recordRefusal(f, "x", false, "1.0.0", now + HOUR + 25 * HOUR).count).toBe(1);
    expect(recordRefusal(f, "x", false, "1.1.0", now + 26 * HOUR).count).toBe(1);
  });

  it("doesn't wait after an update: a new version is how a too-old worker is fixed", () => {
    const f = file();
    const now = 1_000_000_000_000;
    recordRefusal(f, "this worker is too old for the relay", false, "1.0.0", now);
    expect(pendingWait(f, "1.0.0", now + MIN)).not.toBeNull();
    expect(pendingWait(f, "1.1.0", now + MIN)).toBeNull();
  });

  it("never waits longer than the full wait, even if the clock went back", () => {
    const f = file();
    const now = 1_000_000_000_000;
    recordRefusal(f, "x", false, "1.0.0", now);
    expect(pendingWait(f, "1.0.0", now - 10 * HOUR)!.ms).toBe(5 * MIN);
  });

  it("ignores a missing, broken or hand-edited file", () => {
    const f = file();
    expect(readRefusal(f)).toBeNull();
    writeFileSync(f, "not json");
    expect(readRefusal(f)).toBeNull();
    expect(pendingWait(f, "1.0.0")).toBeNull();
    writeFileSync(f, JSON.stringify({ at: "soon", count: 1, reason: "x", version: "1.0.0" }));
    expect(readRefusal(f)).toBeNull();
    // A broken file is replaced by the next refusal, counting from 1.
    expect(recordRefusal(f, "x", false, "1.0.0").count).toBe(1);
  });

  it("forgets the refusal after pairing again", () => {
    const f = file();
    recordRefusal(f, "x", true, "1.0.0");
    clearRefusal(f);
    expect(existsSync(f)).toBe(false);
    expect(pendingWait(f, "1.0.0")).toBeNull();
    clearRefusal(f); // nothing to clear: fine
  });

  it("says a wait the way people do", () => {
    expect(formatWait(10_000)).toBe("1 min");
    expect(formatWait(4.5 * MIN)).toBe("5 min");
    expect(formatWait(6 * HOUR)).toBe("6 h");
    expect(formatWait(2 * HOUR + 40 * MIN)).toBe("2 h 40 min");
  });
});
