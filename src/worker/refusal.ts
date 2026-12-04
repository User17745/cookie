// What a worker does when the relay won't take it (too old, replaced by another machine with the
// same key, revoked or unpaired, a relay too old for it, or a hello naming someone else).
//
// It exits with REFUSED_EXIT_CODE, not 0, so the service manager counts it as failed and starts it
// again (launchd: KeepAlive SuccessfulExit=false, ThrottleInterval 30 s; systemd: Restart=on-failure,
// RestartSec=30; Windows: the launcher script itself, after 30 s; see windowsCmd in scripts/install.mjs). Those
// restarts come within a minute, so each refusal is also saved in `refused.json` next to the key, and
// the next start waits before connecting: 5 minutes after the first refusal, doubling to 6 hours. A
// refusal more than a day after the last one starts again from 5 minutes, and a new version (an
// update is how `outdated` is fixed) doesn't wait. Pairing again (`--pair`) clears it, and a waiting
// worker looks again every 30 s, so it connects soon after. A run that stayed connected for
// SETTLED_MS before it was refused starts the count again: refusals hours apart, with a working
// connection between them, aren't "in a row".
//
// Exceptions. A run replaced by another connection with the same key twice in a row exits 0 and
// stays stopped: another machine is using the key, and restarting would only knock it off in turn.
// So does a run offered a pairing code after its pairing was refused: the relay no longer knows its
// key, and only `--pair` can fix that. And while `--pair` runs on this machine (a `pairing.json`
// marker next to the key), a service start waits for it, so it doesn't connect with the same key
// and take over the pairing.
import { readFileSync, rmSync, writeFileSync } from "node:fs";

/** The exit code for "the relay refused this worker". Not 0, so services restart it. */
export const REFUSED_EXIT_CODE = 3;
const FIRST_WAIT_MS = 5 * 60_000;
const MAX_WAIT_MS = 6 * 3600_000;
/** A refusal this long after the previous one counts as the first again. */
const FORGET_AFTER_MS = 24 * 3600_000;
/**
 * A run connected this long before it was refused had settled: its last refusal doesn't count. Well
 * past the first wait (5 min), so two machines taking turns with one key still count as in a row.
 */
export const SETTLED_MS = 3 * FIRST_WAIT_MS;

/** How long a `--pair` marker counts after it was last written (a code lasts 10 minutes). */
const PAIRING_FRESH_MS = 15 * 60_000;

/**
 * One saved refusal: when, how many in a row, why, whether pairing again fixes it, whether it was a
 * replacement by another connection with the same key (4002), and by which version.
 */
export interface Refusal {
  at: number;
  count: number;
  reason: string;
  pairAgain: boolean;
  replaced: boolean;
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
    return { at: r.at, count: r.count, reason: r.reason, pairAgain: r.pairAgain === true, replaced: r.replaced === true, version: r.version };
  } catch {
    return null;
  }
}

/**
 * Saves a refusal (synchronously: the process exits right after) and returns it. Counts up from the
 * last one when that was by this version and less than a day ago.
 */
export function recordRefusal(file: string, reason: string, pairAgain: boolean, version: string, now = Date.now(), replaced = false): Refusal {
  const last = readRefusal(file);
  const counts = last && inARow(last, version, now);
  const refusal: Refusal = { at: now, count: counts ? last.count + 1 : 1, reason, pairAgain, replaced, version };
  writeFileSync(file, `${JSON.stringify(refusal)}\n`, { mode: 0o600 });
  return refusal;
}

/** Whether a new refusal follows `last` in a row: by the same version, less than a day later. */
function inARow(last: Refusal, version: string, now: number): boolean {
  return last.version === version && now - last.at < FORGET_AFTER_MS;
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

/**
 * What to do after a refusal: pair again, or for a replacement, make sure only one machine uses the
 * key (`--pair` there would only knock the other machine off again).
 */
export function refusedFix(pairAgain: boolean, replaced = false): string {
  if (replaced) return " If another machine uses this key, stop the worker on one of them.";
  return pairAgain ? " Run `node src/index.ts --pair` to pair again." : "";
}

/**
 * What a run does once the relay refuses it: the exit code and the line to log. `--pair` exits
 * with 1 and saves nothing (the installer says what to do). A service run saves the refusal, so
 * its next start waits, and exits with REFUSED_EXIT_CODE; except that a run `replaced` (4002) right
 * after being replaced before, or one offered a pairing code (`codeOffered`) after its pairing was
 * refused, exits 0, which services leave stopped. `connectedAt`: when this run first connected; one
 * that had settled (SETTLED_MS) before this refusal starts the count again.
 */
export function refusalExit(o: {
  file: string;
  why: string;
  pairAgain: boolean;
  replaced?: boolean;
  codeOffered?: boolean;
  pairOnly: boolean;
  version: string;
  now?: number;
  connectedAt?: number;
}): {
  code: number;
  line: string;
} {
  const replaced = o.replaced === true;
  if (o.pairOnly) return { code: 1, line: `stopping: ${o.why}.${refusedFix(o.pairAgain, replaced)}` };
  const now = o.now ?? Date.now();
  // Worked for a while since the last refusal: that one is over.
  if (o.connectedAt !== undefined && now - o.connectedAt >= SETTLED_MS) clearRefusal(o.file);
  if (o.codeOffered) {
    try {
      recordRefusal(o.file, o.why, true, o.version, now);
    } catch {
      // Exiting 0 doesn't depend on it.
    }
    // `--pair` only pairs: the service, which left this run stopped, needs starting again.
    return {
      code: 0,
      line: `stopping: ${o.why}. It stays stopped. Run \`node src/index.ts --pair\` in the app folder to pair it again, then run the installer again to start it.`,
    };
  }
  const last = readRefusal(o.file);
  if (replaced && last?.replaced && inARow(last, o.version, now)) {
    try {
      recordRefusal(o.file, o.why, o.pairAgain, o.version, now, true);
    } catch {
      // Exiting 0 doesn't depend on it: the service leaves this run stopped either way.
    }
    return {
      code: 0,
      line: `stopping: ${o.why}. It happened twice in a row, so another machine is using this key: this one stays stopped. Stop the worker on one of them; if this is the one to keep, run the installer again to start it.`,
    };
  }
  const stopping = `stopping: ${o.why}.${refusedFix(o.pairAgain, replaced)}`;
  let next: string;
  try {
    const r = recordRefusal(o.file, o.why, o.pairAgain, o.version, now, replaced);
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

/** Marks `--pair` as running on this machine (written again with each new code). Owner-only. */
export function markPairing(file: string, now = Date.now()): void {
  writeFileSync(file, `${JSON.stringify({ at: now })}\n`, { mode: 0o600 });
}

/** Removes the `--pair` marker (when `--pair` ends, however it ends). */
export function clearPairing(file: string): void {
  rmSync(file, { force: true });
}

/** Whether `--pair` is running on this machine: its marker was written in the last 15 minutes. */
export function pairingInProgress(file: string, now = Date.now()): boolean {
  try {
    const at = (JSON.parse(readFileSync(file, "utf8")) as { at?: unknown }).at;
    return typeof at === "number" && now - at < PAIRING_FRESH_MS && at - now < PAIRING_FRESH_MS;
  } catch {
    return false;
  }
}

/**
 * Waits while `--pair` runs on this machine, looking again every `sliceMs`. A service run that
 * connected meanwhile with the same, still unpaired key would take over the pairing socket, and
 * the person's Confirm would pair a machine with no worker connected. `onWait` is told once.
 */
export async function waitOutPairing(file: string, onWait: () => void, sliceMs = 30_000, now: () => number = Date.now): Promise<void> {
  let told = false;
  while (pairingInProgress(file, now())) {
    if (!told) onWait();
    told = true;
    await new Promise((r) => setTimeout(r, sliceMs));
  }
}
