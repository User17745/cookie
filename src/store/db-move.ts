// Moves the worker's database out of the workspace and into the worker's home (#111).
//
// Before 0.60 the database defaulted to `<workspace>/cookiebot.db`, so changing WORKER_WORKSPACE
// quietly started an empty one: jobs, threads and Jira/GitHub state were left in the old folder.
// It now defaults to `~/.cookiebot/cookiebot.db` (config.ts, workerDbPath). A service start that
// finds one still in the workspace, and none in the home, moves it once, before anything opens it.
//
// The copy is made with VACUUM INTO (one consistent file, whatever was in the -wal, and it works
// across volumes) under a temporary name, checked, then renamed into place, so a crash part-way
// leaves the old database as it was and nothing half-written under the new name. Only then are the
// old files removed. When anything fails, the worker keeps using the old one where it is.
import { renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { hasDb } from "../config.ts";

/** The database's own files: the file itself, and SQLite's write-ahead log and shared-memory index. */
const parts = (file: string): string[] => [file, `${file}-wal`, `${file}-shm`];

/**
 * Moves the database at `from` to `to` (see the top). Returns where the worker's database is now:
 * `to` once moved, else `from`. Does nothing when there's already a database at `to`, or none at
 * `from` (an empty file counts as none: config.ts, hasDb).
 */
export function moveDb(from: string, to: string, log: (line: string) => void): string {
  if (from === to || hasDb(to) || !hasDb(from)) return hasDb(to) ? to : from;
  const tmp = `${to}.moving`;
  try {
    for (const p of parts(tmp)) rmSync(p, { force: true });
    const src = new DatabaseSync(from);
    try {
      src.prepare("VACUUM INTO ?").run(tmp);
    } finally {
      src.close();
    }
    const copy = new DatabaseSync(tmp);
    try {
      const ok = copy.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
      if (ok?.quick_check !== "ok") throw new Error(`the copy failed its check (${ok?.quick_check ?? "no answer"})`);
    } finally {
      copy.close();
    }
    // An empty file in the new place (see hasDb) is replaced.
    for (const p of parts(to)) rmSync(p, { force: true });
    renameSync(tmp, to);
  } catch (err) {
    for (const p of parts(tmp)) rmSync(p, { force: true });
    log(`couldn't move the database from ${from} to ${to}, so it's used where it is: ${(err as Error).message}`);
    return from;
  }
  for (const p of parts(from)) {
    try {
      rmSync(p, { force: true });
    } catch (err) {
      log(`moved the database, but couldn't remove the old ${p}: ${(err as Error).message}`);
    }
  }
  log(`moved the database from ${from} to ${to}`);
  return to;
}
