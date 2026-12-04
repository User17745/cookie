// A worker the relay refuses exits non-zero (so its service restarts it) and the next start waits
// before reconnecting: src/worker/refusal.ts.
import { mkdtempSync, statSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  REFUSED_EXIT_CODE,
  clearPairing,
  clearRefusal,
  formatWait,
  markPairing,
  pairCodeEndsRun,
  pairingInProgress,
  pendingWait,
  readRefusal,
  recordRefusal,
  refusalExit,
  refusalWaitMs,
  waitOutPairing,
  waitOutRefusal,
} from "../src/worker/refusal.ts";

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
    expect(r).toEqual({ at: now, count: 1, reason: "this worker was unpaired or revoked", pairAgain: true, replaced: false, version: "1.0.0" });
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

  it("a service run that's refused saves it and exits with the failure code; it used to exit 0, which no service restarts", () => {
    const f = file();
    const now = 1_000_000_000_000;
    const first = refusalExit({ file: f, why: "this worker was unpaired or revoked", pairAgain: true, pairOnly: false, version: "1.0.0", now });
    expect(first.code).toBe(REFUSED_EXIT_CODE);
    expect(first.code).not.toBe(0);
    expect(first.line).toBe(
      "stopping: this worker was unpaired or revoked. Run `node src/index.ts --pair` to pair again. Exiting with code 3. When the service starts it again, it waits 5 min before reconnecting.",
    );
    expect(readRefusal(f)).toMatchObject({ count: 1, pairAgain: true });
    // Refused again soon after: the next wait is longer. No pairing hint when pairing won't fix it.
    const second = refusalExit({
      file: f,
      why: "this worker is too old for the relay",
      pairAgain: false,
      pairOnly: false,
      version: "1.0.0",
      now: now + 6 * MIN,
    });
    expect(second.line).toBe(
      "stopping: this worker is too old for the relay. Exiting with code 3. When the service starts it again, it waits 10 min before reconnecting.",
    );
  });

  it("a run replaced by another machine twice in a row stays down, so two machines with one key don't take turns for ever", () => {
    const f = file();
    const now = 1_000_000_000_000;
    const why = "another worker connected with the same key";
    const replaced = (at: number) => refusalExit({ file: f, why, pairAgain: true, replaced: true, pairOnly: false, version: "1.0.0", now: at });
    // The first time may be this machine reconnecting: the service starts it again, after a wait.
    const first = replaced(now);
    expect(first.code).toBe(REFUSED_EXIT_CODE);
    // `--pair` wouldn't help (it would only knock the other machine off again).
    expect(first.line).not.toContain("--pair");
    expect(first.line).toContain("If another machine uses this key, stop the worker on one of them.");
    // Replaced again after its wait: another machine holds the key. Before: exit 3, and the two took
    // turns knocking each other off (5, 10, 20, 30, 50, 70 … minutes) with no end.
    const second = replaced(now + 6 * MIN);
    expect(second.code).toBe(0);
    expect(second.line).toBe(
      "stopping: another worker connected with the same key. It happened twice in a row, so another machine is using this key: this one stays stopped. Stop the worker on one of them; if this is the one to keep, run the installer again to start it.",
    );
    // A replacement after some other refusal, or a day later, is a first one again.
    const g = file();
    recordRefusal(g, "this worker was unpaired or revoked", true, "1.0.0", now);
    expect(refusalExit({ file: g, why, pairAgain: true, replaced: true, pairOnly: false, version: "1.0.0", now: now + MIN }).code).toBe(REFUSED_EXIT_CODE);
    expect(refusalExit({ file: g, why, pairAgain: true, replaced: true, pairOnly: false, version: "1.0.0", now: now + 25 * HOUR }).code).toBe(
      REFUSED_EXIT_CODE,
    );
    // Still a pairing refusal for pairCodeEndsRun.
    expect(pairCodeEndsRun(f, false)).toBe(true);
  });

  it("a run that worked for a while starts a fresh count: two replacements hours apart aren't 'in a row'", () => {
    const f = file();
    const now = 1_000_000_000_000;
    const why = "another worker connected with the same key";
    const replaced = (at: number, connectedAt?: number) =>
      refusalExit({ file: f, why, pairAgain: true, replaced: true, pairOnly: false, version: "1.0.0", now: at, connectedAt });
    expect(replaced(now).code).toBe(REFUSED_EXIT_CODE);
    // The service starts it again; after its wait it connects, and works for hours.
    const connected = now + 6 * MIN;
    // Before: exit 0 (stays stopped), though no other machine was involved.
    const later = replaced(now + 8 * HOUR, connected);
    expect(later.code).toBe(REFUSED_EXIT_CODE);
    expect(later.line).toContain("it waits 5 min before reconnecting");
    expect(readRefusal(f)!.count).toBe(1);
    // Two machines really taking turns: each run is replaced minutes after it connects, so the
    // second time still stops this one.
    const g = file();
    const turn = (at: number, connectedAt: number) =>
      refusalExit({ file: g, why, pairAgain: true, replaced: true, pairOnly: false, version: "1.0.0", now: at, connectedAt });
    expect(turn(now, now - 2 * MIN).code).toBe(REFUSED_EXIT_CODE);
    expect(turn(now + 11 * MIN, now + 6 * MIN).code).toBe(0);
    // Any refusal after a run that worked for a while waits from 5 minutes again, not 10 or 20.
    const h = file();
    recordRefusal(h, "this worker is too old for the relay", false, "1.0.0", now);
    recordRefusal(h, "this worker is too old for the relay", false, "1.0.0", now + MIN);
    const out = refusalExit({ file: h, why: "x", pairAgain: false, pairOnly: false, version: "1.0.0", now: now + 3 * HOUR, connectedAt: now + HOUR });
    expect(out.line).toContain("it waits 5 min before reconnecting");
  });

  it("a service run offered a pairing code after its pairing was refused exits 0 and stays stopped", () => {
    const f = file();
    const now = 1_000_000_000_000;
    // Paired a new laptop: this one is told 4003, and the service starts it again after a wait.
    const revoked = refusalExit({ file: f, why: "this worker was unpaired or revoked", pairAgain: true, pairOnly: false, version: "1.0.0", now });
    expect(revoked.code).toBe(REFUSED_EXIT_CODE);
    // It connects with a key the relay no longer knows, and is offered a code. Before: exit 3, so it
    // asked the relay for a new code every few hours for as long as its service was installed.
    expect(pairCodeEndsRun(f, false)).toBe(true);
    const offered = refusalExit({
      file: f,
      why: "this machine isn't paired any more (the relay offered a new pairing code)",
      pairAgain: true,
      codeOffered: true,
      pairOnly: false,
      version: "1.0.0",
      now: now + 6 * MIN,
    });
    expect(offered.code).toBe(0);
    expect(offered.line).toBe(
      // Before: "--pair" alone, which pairs but leaves the stopped service stopped.
      "stopping: this machine isn't paired any more (the relay offered a new pairing code). It stays stopped. Run `node src/index.ts --pair` in the app folder to pair it again, then run the installer again to start it.",
    );
    // Still saved, so the next start (a login, a reboot) ends the same way.
    expect(pairCodeEndsRun(f, false)).toBe(true);
  });

  it("a --pair marker dated in the future (the clock went back) doesn't hold the service up", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "slacko-pairing-"));
    const f = path.join(dir, "pairing.json");
    const now = 1_000_000_000_000;
    markPairing(f, now + 2 * HOUR);
    expect(pairingInProgress(f, now)).toBe(false);
    // A little ahead (another process's clock) still counts.
    markPairing(f, now + MIN);
    expect(pairingInProgress(f, now)).toBe(true);
    markPairing(f, now + 2 * HOUR);
    const told: number[] = [];
    await waitOutPairing(
      f,
      () => told.push(1),
      20,
      () => now,
    );
    expect(told).toEqual([]);
  });

  it("a service start waits while --pair runs on this machine, so it doesn't take over the pairing", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "slacko-pairing-"));
    const f = path.join(dir, "pairing.json");
    const now = 1_000_000_000_000;
    expect(pairingInProgress(f, now)).toBe(false);
    markPairing(f, now);
    if (process.platform !== "win32") expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(pairingInProgress(f, now + 14 * MIN)).toBe(true);
    // A --pair that was killed without cleaning up stops counting after 15 minutes.
    expect(pairingInProgress(f, now + 16 * MIN)).toBe(false);
    // Waits in slices until --pair is done (it removes the marker), and says so once.
    markPairing(f);
    const told: number[] = [];
    const started = Date.now();
    setTimeout(() => clearPairing(f), 60);
    await waitOutPairing(f, () => told.push(1), 20);
    expect(told).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(existsSync(f)).toBe(false);
    // Nothing running: no wait, nothing said.
    await waitOutPairing(f, () => told.push(2), 20);
    expect(told).toHaveLength(1);
    clearPairing(f); // nothing to clear: fine
  });

  it("--pair exits with 1 and saves nothing, so a failed pairing never delays the service", () => {
    const f = file();
    expect(refusalExit({ file: f, why: "this worker is too old for the relay", pairAgain: false, pairOnly: true, version: "1.0.0" })).toEqual({
      code: 1,
      line: "stopping: this worker is too old for the relay.",
    });
    expect(existsSync(f)).toBe(false);
  });

  it("still exits with the failure code when the refusal can't be saved", () => {
    const f = path.join(file(), "no-such-dir", "refused.json");
    const out = refusalExit({ file: f, why: "x", pairAgain: false, pairOnly: false, version: "1.0.0" });
    expect(out.code).toBe(REFUSED_EXIT_CODE);
    expect(out.line).toContain("Couldn't save the refusal");
  });

  it("a pairing code ends a service run that was refused for its pairing, but not --pair or a first start", () => {
    const f = file();
    expect(pairCodeEndsRun(f, false)).toBe(false); // first start, never refused: shows the code
    recordRefusal(f, "this worker is too old for the relay", false, "1.0.0");
    expect(pairCodeEndsRun(f, false)).toBe(false);
    recordRefusal(f, "this worker was unpaired or revoked", true, "1.0.0");
    expect(pairCodeEndsRun(f, false)).toBe(true);
    expect(pairCodeEndsRun(f, true)).toBe(false);
  });

  it("waits out a refusal in slices, and stops waiting as soon as --pair clears it", async () => {
    const f = file();
    recordRefusal(f, "this worker was unpaired or revoked", true, "1.0.0");
    const told: number[] = [];
    const started = Date.now();
    setTimeout(() => clearRefusal(f), 60);
    await waitOutRefusal(f, "1.0.0", (w) => told.push(w.ms), 20);
    // Told once, with the full 5 minutes still to go, yet it ended about when the file was cleared.
    expect(told).toHaveLength(1);
    expect(told[0]).toBeGreaterThan(4 * MIN);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("doesn't wait at all with nothing to wait for", async () => {
    const told: unknown[] = [];
    await waitOutRefusal(file(), "1.0.0", (w) => told.push(w), 20);
    expect(told).toEqual([]);
  });

  it("waits until the refusal's time is up", async () => {
    const f = file();
    let clock = 1_000_000_000_000;
    recordRefusal(f, "x", false, "1.0.0", clock);
    // A clock that jumps 2 minutes per slice: done after three slices.
    let slices = 0;
    await waitOutRefusal(
      f,
      "1.0.0",
      () => {},
      1,
      () => {
        slices++;
        return (clock += 2 * MIN);
      },
    );
    expect(slices).toBe(3);
  });

  it("says a wait the way people do", () => {
    expect(formatWait(10_000)).toBe("1 min");
    expect(formatWait(4.5 * MIN)).toBe("5 min");
    expect(formatWait(6 * HOUR)).toBe("6 h");
    expect(formatWait(2 * HOUR + 40 * MIN)).toBe("2 h 40 min");
  });
});
