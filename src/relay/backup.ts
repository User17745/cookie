// Backups of relay.db: who's allowed, every worker's key hash, the audit log and who posted what.
// Losing it sends every teammate back to pairing, so the relay copies it once a day, and
// `pnpm relay backup` copies it on demand. See docs/RELAY.md, "Backups".
//
// Each copy is a whole, consistent database (SQLite's VACUUM INTO, which includes rows still in the
// write-ahead log), written under a temporary name of its own (owner-only from the start) and
// renamed when complete, so a folder never holds half a backup. Only the newest `keep` copies stay;
// other files in the folder are never touched, except partial copies an hour old (a backup killed
// mid-write), which are removed.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { expandHome } from "../config.ts";
import type { RelayDb } from "./db.ts";

/** How many backups are kept unless RELAY_BACKUP_KEEP says otherwise. */
export const DEFAULT_BACKUP_KEEP = 14;
/** The relay backs up when its newest backup is older than this. */
export const BACKUP_EVERY_MS = 24 * 3600_000;
/** How often the running relay checks whether a backup is due. */
export const BACKUP_CHECK_MS = 3600_000;

/**
 * The backup settings from the relay's .env: RELAY_BACKUP=off stops the daily backup (the
 * `backup` command still works), RELAY_BACKUP_DIR picks the folder (default <relay home>/backups)
 * and RELAY_BACKUP_KEEP how many are kept (default 14).
 */
export function backupSettings(env: NodeJS.ProcessEnv, relayHome: string): { daily: boolean; dir: string; keep: number } {
  const keep = Math.floor(Number(env.RELAY_BACKUP_KEEP));
  return {
    daily: env.RELAY_BACKUP?.trim().toLowerCase() !== "off",
    dir: path.resolve(expandHome(env.RELAY_BACKUP_DIR?.trim() || path.join(relayHome, "backups"))),
    keep: keep >= 1 ? keep : DEFAULT_BACKUP_KEEP,
  };
}

/** A partial copy, while a backup is written (its backup's name, then a unique part). */
const PARTIAL = /^relay-.*\.partial$/;
/** A partial copy this old is left over from a backup that was killed, not one in progress. */
const STALE_PARTIAL_MS = 3600_000;

/** A backup's file name:`relay-2026-12-04T09-30-00Z.db` (no colons, which Windows refuses). */
const NAME = /^relay-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.db$/;

/** The file name for a backup taken at `at` (UTC). */
export function backupName(at: number): string {
  return `relay-${new Date(at).toISOString().slice(0, 19).replace(/:/g, "-")}Z.db`;
}

/** When a backup was taken, from its file name; undefined for any other file. */
export function backupTime(name: string): number | undefined {
  const m = NAME.exec(name);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : undefined;
}

/** The backups in a folder, oldest first (only files named like ours). */
export function listBackups(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => backupTime(n) !== undefined)
    .sort();
}

/** Whether the newest backup in `dir` is older than a day (or there is none). */
export function backupDue(dir: string, now: number): boolean {
  const newest = listBackups(dir).at(-1);
  return newest === undefined || now - backupTime(newest)! >= BACKUP_EVERY_MS;
}

/**
 * Writes one backup of `db` into `dir` (made owner-only if new), then removes the oldest ones
 * beyond `keep`. A failed backup throws and removes nothing.
 * @returns the new backup's path and the files removed
 */
export function backupNow(o: { db: RelayDb; dir: string; keep: number; now: number }): { file: string; removed: string[] } {
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  removeStalePartials(o.dir);
  const file = path.join(o.dir, backupName(o.now));
  // Unique, so two backups in the same second (`pnpm relay backup` during the daily check) don't
  // share one. Created empty and owner-only first ("wx": never someone else's file), which VACUUM
  // INTO accepts: the copy is never readable by others, even while it's written.
  const partial = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.partial`;
  closeSync(openSync(partial, "wx", 0o600));
  try {
    o.db.backupTo(partial);
    // It holds key hashes and member IDs: readable only by the relay's user.
    if (process.platform !== "win32") chmodSync(partial, 0o600);
    renameSync(partial, file);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
  const keep = Math.max(1, o.keep);
  const all = listBackups(o.dir);
  const removed = all.slice(0, Math.max(0, all.length - keep));
  for (const n of removed) rmSync(path.join(o.dir, n), { force: true });
  return { file, removed };
}

/** Removes partial copies an hour old or more in `dir`: left by a backup that was killed mid-write. */
function removeStalePartials(dir: string): void {
  for (const n of readdirSync(dir).filter((x) => PARTIAL.test(x))) {
    const p = path.join(dir, n);
    try {
      if (Date.now() - statSync(p).mtimeMs >= STALE_PARTIAL_MS) rmSync(p, { force: true });
    } catch {
      // Gone already (another backup cleared it).
    }
  }
}

/**
 * The running relay's daily backup: checks at once and then every hour, and backs up when the
 * newest backup is a day old. Checking (rather than a plain 24-hour timer) means a relay that
 * restarts often still backs up once a day, and doesn't push older copies out with every start.
 * @returns a function that stops the checks
 */
export function scheduleBackups(o: {
  db: RelayDb;
  dir: string;
  keep: number;
  log: (line: string, err?: unknown) => void;
  now?: () => number;
  checkMs?: number;
}): () => void {
  const now = o.now ?? Date.now;
  const check = () => {
    try {
      if (!backupDue(o.dir, now())) return;
      const { file, removed } = backupNow({ db: o.db, dir: o.dir, keep: o.keep, now: now() });
      o.log(`backed up the database to ${file}${removed.length ? ` (removed ${removed.length} older)` : ""}`);
    } catch (err) {
      o.log(`couldn't back up the database to ${o.dir}`, err);
    }
  };
  check();
  const timer = setInterval(check, o.checkMs ?? BACKUP_CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
