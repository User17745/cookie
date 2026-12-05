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

/** How backups stand, for the admin page. */
export interface BackupView {
  /** The daily backup is on (RELAY_BACKUP isn't off). */
  enabled: boolean;
  /** When the newest backup in the folder was taken (daily or `pnpm relay backup`), or null for none. */
  lastOkAt: number | null;
  /** Why the daily backup last failed, when it hasn't worked since; null otherwise. */
  lastError: string | null;
  lastErrorAt: number | null;
  /** Backups in the folder now. */
  kept: number;
}

/**
 * The running relay's backup status: the last failure of the daily backup, and what's in the backup
 * folder. In memory; the folder itself says when the last one worked. A later daily backup that
 * works clears the failure (succeeded). `pnpm relay backup` runs in its own process and can't reach
 * this, so a backup in the folder newer than the failure (by its name, to the second) hides it too.
 */
export class BackupStatus {
  readonly #o: { enabled: boolean; dir: string };
  #error: { at: number; message: string } | null = null;

  constructor(o: { enabled: boolean; dir: string }) {
    this.#o = o;
  }

  /** A backup worked. */
  succeeded(): void {
    this.#error = null;
  }

  /** A backup failed at `at`. */
  failed(at: number, err: unknown): void {
    this.#error = { at, message: err instanceof Error ? err.message : String(err) };
  }

  view(): BackupView {
    let names: string[] = [];
    try {
      names = listBackups(this.#o.dir);
    } catch {
      // The folder can't be read: nothing to count.
    }
    const newest = names.at(-1);
    const lastOkAt = newest === undefined ? null : backupTime(newest)!;
    const error = this.#error && (lastOkAt === null || lastOkAt <= this.#error.at) ? this.#error : null;
    return {
      enabled: this.#o.enabled,
      lastOkAt,
      lastError: error?.message ?? null,
      lastErrorAt: error?.at ?? null,
      kept: names.length,
    };
  }
}

/**
 * One backup now, for the admin page's "Back up now": like `pnpm relay backup`, but in the running
 * relay, so `status` hears how it went (a success clears an earlier failure). Logs either way.
 * @returns the new file's name (no folder) and how many backups the folder holds now
 * @throws when the backup fails, after recording and logging why
 */
export function backupFromPage(o: {
  db: RelayDb;
  dir: string;
  keep: number;
  status: BackupStatus;
  log: (line: string, err?: unknown) => void;
  now?: () => number;
}): { file: string; kept: number } {
  const now = o.now ?? Date.now;
  try {
    const { file, removed } = backupNow({ db: o.db, dir: o.dir, keep: o.keep, now: now() });
    o.status.succeeded();
    o.log(`backed up the database to ${file} from the admin page${removed.length ? ` (removed ${removed.length} older)` : ""}`);
    return { file: path.basename(file), kept: listBackups(o.dir).length };
  } catch (err) {
    o.status.failed(now(), err);
    o.log(`couldn't back up the database to ${o.dir} from the admin page`, err);
    throw err;
  }
}

/**
 * The running relay's daily backup: checks at once and then every hour, and backs up when the
 * newest backup is a day old. Checking (rather than a plain 24-hour timer) means a relay that
 * restarts often still backs up once a day, and doesn't push older copies out with every start.
 * `status`, when given, is told how each backup went (for the admin page).
 * @returns a function that stops the checks
 */
export function scheduleBackups(o: {
  db: RelayDb;
  dir: string;
  keep: number;
  log: (line: string, err?: unknown) => void;
  status?: BackupStatus;
  now?: () => number;
  checkMs?: number;
}): () => void {
  const now = o.now ?? Date.now;
  const check = () => {
    try {
      if (!backupDue(o.dir, now())) return;
      const { file, removed } = backupNow({ db: o.db, dir: o.dir, keep: o.keep, now: now() });
      o.status?.succeeded();
      o.log(`backed up the database to ${file}${removed.length ? ` (removed ${removed.length} older)` : ""}`);
    } catch (err) {
      o.status?.failed(now(), err);
      o.log(`couldn't back up the database to ${o.dir}`, err);
    }
  };
  check();
  const timer = setInterval(check, o.checkMs ?? BACKUP_CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
