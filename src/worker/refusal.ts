// What a worker does when the relay won't take it (too old, replaced by another machine with the
// same key, revoked or unpaired, a relay too old for it, or a hello naming someone else).
//
// It exits with REFUSED_EXIT_CODE, not 0, so the service manager counts it as failed and starts it
// again (launchd: KeepAlive SuccessfulExit=false, ThrottleInterval 30 s; systemd: Restart=on-failure,
// RestartSec=30; Windows: the task's RestartOnFailure, if Task Scheduler counts the exit code). Those
// restarts come within a minute, so each refusal is also saved in `refused.json` next to the key, and
// the next start waits before connecting: 5 minutes after the first refusal, doubling to 6 hours. A
// refusal more than a day after the last one starts again from 5 minutes, and a new version (an
// update is how `outdated` is fixed) doesn't wait. Pairing again (`--pair`) clears it, and a waiting
// worker looks again every 30 s, so it connects soon after.
import { readFileSync, rmSync, writeFileSync } from "node:fs";

/** The exit code for "the relay refused this worker". Not 0, so services restart it. */
export const REFUSED_EXIT_CODE = 3;
const FIRST_WAIT_MS = 5 * 60_000;
const MAX_WAIT_MS = 6 * 3600_000;
/** A refusal this long after the previous one counts as the first again. */
const FORGET_AFTER_MS = 24 * 3600_000;

/** One saved refusal: when, how many in a row, why, whether pairing again fixes it, and by which version. */
export interface Refusal {
  at: number;
  count: number;
  reason: string;
  pairAgain: boolean;
  version: string;
}

/** How long to wait before connecting after `count` refusals in a row: 5 min, doubling, to 6 h. */
export function refusalWaitMs(count: number): number {
  return Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.max(0, count - 1));
}

/** The saved refusal, or null when there's none (or it can't be read). */
export function readRefusal(file: string): Refusal | null {
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as Partial<Refusal>;
    if (typeof r.at !== "number" || typeof r.count !== "number" || typeof r.reason !== "string" || typeof r.version !== "string") return null;
    return { at: r.at, count: r.count, reason: r.reason, pairAgain: r.pairAgain === true, version: r.version };
  } catch {
    return null;
  }
}

/**
 * Saves a refusal (synchronously: the process exits right after) and returns it. Counts up from the
 * last one when that was by this version and less than a day ago.
 */
export function recordRefusal(file: string, reason: string, pairAgain: boolean, version: string, now = Date.now()): Refusal {
  const last = readRefusal(file);
  const counts = last && last.version === version && now - last.at < FORGET_AFTER_MS;
  const refusal: Refusal = { at: now, count: counts ? last.count + 1 : 1, reason, pairAgain, version };
  writeFileSync(file, `${JSON.stringify(refusal)}\n`, { mode: 0o600 });
  return refusal;
}

/**
 * How long this start should still wait before connecting, and the refusal it's waiting out; null
 * when there's nothing to wait for (no refusal, an older version's, or its wait is over).
 */
export function pendingWait(file: string, version: string, now = Date.now()): { ms: number; refusal: Refusal } | null {
  const refusal = readRefusal(file);
  if (!refusal || refusal.version !== version) return null;
  // Capped at the full wait, in case the clock went back since.
  const ms = Math.min(refusalWaitMs(refusal.count), refusal.at + refusalWaitMs(refusal.count) - now);
  return ms > 0 ? { ms, refusal } : null;
}

/**
 * Waits out a recent refusal before connecting, looking again every `sliceMs`: a `--pair` (which
 * clears the file) or an update ends the wait within that time. `onWait` is told once, when there's
 * a wait at all.
 */
export async function waitOutRefusal(
  file: string,
  version: string,
  onWait: (wait: { ms: number; refusal: Refusal }) => void,
  sliceMs = 30_000,
  now: () => number = Date.now,
): Promise<void> {
  let told = false;
  for (let w = pendingWait(file, version, now()); w; w = pendingWait(file, version, now())) {
    if (!told) onWait(w);
    told = true;
    await new Promise((r) => setTimeout(r, Math.min(w.ms, sliceMs)));
  }
}

/** What to do after a refusal, when pairing again is the fix. */
export function refusedFix(pairAgain: boolean): string {
  return pairAgain ? " Run `node src/index.ts --pair` to pair again." : "";
}

/**
 * What a run does once the relay refuses it: the exit code and the line to log. `--pair` exits
 * with 1 and saves nothing (the installer says what to do). A service run saves the refusal, so
 * its next start waits, and exits with REFUSED_EXIT_CODE.
 */
export function refusalExit(o: { file: string; why: string; pairAgain: boolean; pairOnly: boolean; version: string; now?: number }): {
  code: number;
  line: string;
} {
  const stopping = `stopping: ${o.why}.${refusedFix(o.pairAgain)}`;
  if (o.pairOnly) return { code: 1, line: stopping };
  let next: string;
  try {
    const r = recordRefusal(o.file, o.why, o.pairAgain, o.version, o.now);
    next = `When the service starts it again, it waits ${formatWait(refusalWaitMs(r.count))} before reconnecting.`;
  } catch (err) {
    next = `(Couldn't save the refusal in ${o.file}: ${(err as Error).message}.)`;
  }
  return { code: REFUSED_EXIT_CODE, line: `${stopping} Exiting with code ${REFUSED_EXIT_CODE}. ${next}` };
}

/**
 * Whether a pairing code from the relay ends this run. A service run whose last refusal was about
 * its pairing (unpaired, revoked, replaced) can't use one: nobody reads its log for the code, and
 * waiting for it keeps asking the relay for new ones. A `--pair` run, or a first start with no
 * refusal saved, shows the code as usual.
 */
export function pairCodeEndsRun(file: string, pairOnly: boolean): boolean {
  return !pairOnly && readRefusal(file)?.pairAgain === true;
}

/** Forgets the saved refusal (after pairing again). */
export function clearRefusal(file: string): void {
  rmSync(file, { force: true });
}

/** A wait as people say it: "5 min", "2 h 40 min". */
export function formatWait(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(mins / 60);
  return h ? `${h} h${mins % 60 ? ` ${mins % 60} min` : ""}` : `${mins} min`;
}
