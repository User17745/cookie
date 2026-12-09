import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { moveDb } from "../src/store/db-move.ts";
import { hasDb, oldDbPath, workerDbPath } from "../src/config.ts";
import { SLUG, workerHome } from "../src/brand.ts";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "db-move-"));

/** A database in WAL mode with a row still in its -wal (the connection is left open, as a crash would). */
function walDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE jobs (id TEXT); INSERT INTO jobs VALUES ('job-1'), ('job-2');");
  return db;
}

describe("the worker's database location (#111)", () => {
  it("defaults to the worker's home, not the workspace, so changing the workspace keeps it", () => {
    const none = () => false;
    expect(workerDbPath({}, "/w/a", none)).toBe(path.join(workerHome(), `${SLUG}.db`));
    expect(workerDbPath({}, "/w/b", none)).toBe(workerDbPath({}, "/w/a", none));
  });

  it("uses one still in the workspace until it's moved, so --doctor and --cleanup never make an empty one", () => {
    const old = oldDbPath("/w/a");
    expect(workerDbPath({}, "/w/a", (p) => p === old)).toBe(old);
    // Once there's one in the home, that's the one.
    expect(workerDbPath({}, "/w/a", () => true)).toBe(path.join(workerHome(), `${SLUG}.db`));
  });

  it("WORKER_DB wins", () => {
    expect(workerDbPath({ WORKER_DB: "/data/x.db" }, "/w/a", () => true)).toBe(path.resolve("/data/x.db"));
  });
});

describe("moveDb", () => {
  it("moves the database with what's in its -wal, and removes the old files", () => {
    const dir = tmp();
    const from = path.join(dir, "ws", `${SLUG}.db`);
    mkdirSync(path.dirname(from));
    // Left open, so the rows are only in the -wal when the move reads it. Windows can't delete a
    // file that's open, so there it's closed first (a service start has nothing open either).
    const open = walDb(from);
    expect(existsSync(`${from}-wal`)).toBe(true);
    if (process.platform === "win32") open.close();
    const to = path.join(dir, "home", `${SLUG}.db`);
    mkdirSync(path.dirname(to));
    const logs: string[] = [];
    expect(moveDb(from, to, (l) => logs.push(l))).toBe(to);
    if (process.platform !== "win32") open.close();
    const moved = new DatabaseSync(to);
    expect(
      moved
        .prepare("SELECT id FROM jobs ORDER BY id")
        .all()
        .map((r) => r.id),
    ).toEqual(["job-1", "job-2"]);
    moved.close();
    for (const p of [from, `${from}-wal`, `${from}-shm`, `${to}.moving`]) expect(existsSync(p)).toBe(false);
    expect(logs.at(-1)).toContain("moved the database");
  });

  it("leaves things alone when there's already one in the new place, or nothing to move", () => {
    const dir = tmp();
    const from = path.join(dir, "old.db");
    const to = path.join(dir, "new.db");
    walDb(to).close();
    walDb(from).close();
    expect(moveDb(from, to, () => {})).toBe(to);
    expect(existsSync(from)).toBe(true);
    expect(moveDb(path.join(dir, "missing.db"), path.join(dir, "other.db"), () => {})).toBe(path.join(dir, "missing.db"));
  });

  it("replaces an empty file in the new place instead of taking it for the database", () => {
    const dir = tmp();
    const from = path.join(dir, "ws.db");
    walDb(from).close();
    const to = path.join(dir, "home.db");
    writeFileSync(to, "");
    expect(hasDb(to)).toBe(false);
    expect(workerDbPath({}, "/w", (p) => (p === oldDbPath("/w") ? true : hasDb(p)))).toBe(oldDbPath("/w"));
    expect(moveDb(from, to, () => {})).toBe(to);
    const moved = new DatabaseSync(to);
    expect(moved.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 2 });
    moved.close();
    expect(existsSync(from)).toBe(false);
  });

  it("counts a 0-byte file with data in its -wal as a database (a new WAL database before its first checkpoint)", () => {
    const dir = tmp();
    const f = path.join(dir, "x.db");
    writeFileSync(f, "");
    writeFileSync(`${f}-wal`, "x");
    expect(hasDb(f)).toBe(true);
    expect(hasDb(path.join(dir, "none.db"))).toBe(false);
  });

  it("keeps using the old one, untouched, when the move fails", () => {
    const dir = tmp();
    const from = path.join(dir, "old.db");
    walDb(from).close();
    // Not a database: VACUUM INTO can't read it.
    const bad = path.join(dir, "bad.db");
    writeFileSync(bad, "not a database, just text that is long enough to look like a header ".repeat(10));
    const logs: string[] = [];
    expect(moveDb(bad, path.join(dir, "to.db"), (l) => logs.push(l))).toBe(bad);
    expect(existsSync(bad)).toBe(true);
    expect(existsSync(path.join(dir, "to.db"))).toBe(false);
    expect(existsSync(path.join(dir, "to.db.moving"))).toBe(false);
    expect(logs[0]).toContain("so it's used where it is");
    // A folder that can't be written to.
    expect(moveDb(from, path.join(dir, "no", "such", "dir", "to.db"), () => {})).toBe(from);
    expect(existsSync(from)).toBe(true);
  });
});
