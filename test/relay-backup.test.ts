// relay.db backups (src/relay/backup.ts): a consistent copy that includes rows still in the
// write-ahead log, rotation that keeps the newest N and nothing else, and the daily schedule.
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RelayDb, hashKey } from "../src/relay/db.ts";
import {
  BACKUP_EVERY_MS,
  BackupStatus,
  DEFAULT_BACKUP_KEEP,
  backupFromPage,
  backupDue,
  backupSettings,
  backupName,
  backupNow,
  backupTime,
  listBackups,
  scheduleBackups,
} from "../src/relay/backup.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 4, 9, 30, 0);

describe("relay.db backups", () => {
  const open: RelayDb[] = [];
  const tmp = () => mkdtempSync(path.join(os.tmpdir(), "relay-backup-"));
  const db = (file: string) => {
    const d = new RelayDb(file);
    open.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of open.splice(0))
      try {
        d.close();
      } catch {
        // Already closed by the test.
      }
  });

  it("reads its settings: on by default, 14 kept in <relay home>/backups; off, a folder and a count by setting", () => {
    const home = path.join(os.tmpdir(), "relay-home");
    expect(backupSettings({}, home)).toEqual({ daily: true, dir: path.join(home, "backups"), keep: DEFAULT_BACKUP_KEEP });
    expect(backupSettings({ RELAY_BACKUP: "OFF", RELAY_BACKUP_DIR: "~/elsewhere", RELAY_BACKUP_KEEP: "30" }, home)).toEqual({
      daily: false,
      dir: path.join(os.homedir(), "elsewhere"),
      keep: 30,
    });
    // A count that makes no sense keeps the default rather than deleting every backup.
    for (const bad of ["0", "-3", "lots", ""]) expect(backupSettings({ RELAY_BACKUP_KEEP: bad }, home).keep).toBe(DEFAULT_BACKUP_KEEP);
  });

  it("names backups by UTC time with no colons, and reads the time back", () => {
    expect(backupName(T0)).toBe("relay-2026-12-04T09-30-00Z.db");
    expect(backupTime(backupName(T0))).toBe(T0);
    expect(backupTime("relay.db")).toBeUndefined();
    expect(backupTime("relay-2026-12-04T09-30-00Z.db.partial")).toBeUndefined();
  });

  it("copies rows still in the write-ahead log while the relay has the database open", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    live.allow("U0000001");
    const { token } = live.createInvite("U0000001", "admin");
    live.redeemInvite(token, hashKey("k".repeat(43)));
    // The relay is still running: its last writes may sit in relay.db-wal, not relay.db.
    expect(existsSync(path.join(dir, "relay.db-wal"))).toBe(true);
    // Copying relay.db alone misses them: the trap this backup avoids.
    copyFileSync(path.join(dir, "relay.db"), path.join(dir, "naive.db"));
    const naive = new DatabaseSync(path.join(dir, "naive.db"));
    expect(naive.prepare(`SELECT name FROM sqlite_master WHERE name = 'keys'`).get()).toBeUndefined();
    naive.close();

    const { file } = backupNow({ db: live, dir: path.join(dir, "backups"), keep: 14, now: T0 });
    // A backup is a whole database on its own: no -wal file is needed next to it.
    expect(existsSync(`${file}-wal`)).toBe(false);
    const copy = db(file);
    expect(copy.isAllowed("U0000001")).toBe(true);
    expect(copy.ownerOf(hashKey("k".repeat(43)))).toBe("U0000001");
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(dir, "backups")).mode & 0o777).toBe(0o700);
    }
  });

  it("keeps the newest N and never touches other files in the folder", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    for (let i = 0; i < 5; i++) backupNow({ db: live, dir: out, keep: 3, now: T0 + i * DAY });
    writeFileSync(path.join(out, "notes.txt"), "mine");
    writeFileSync(path.join(out, "relay-copy-by-hand.db"), "mine");
    const { removed } = backupNow({ db: live, dir: out, keep: 3, now: T0 + 5 * DAY });
    expect(removed).toEqual([backupName(T0 + 2 * DAY)]);
    expect(listBackups(out)).toEqual([3, 4, 5].map((i) => backupName(T0 + i * DAY)));
    expect(readdirSync(out)).toEqual(expect.arrayContaining(["notes.txt", "relay-copy-by-hand.db"]));
  });

  it("a failed backup removes nothing and leaves no partial file", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    for (let i = 0; i < 3; i++) backupNow({ db: live, dir: out, keep: 3, now: T0 + i * DAY });
    live.close();
    expect(() => backupNow({ db: live, dir: out, keep: 3, now: T0 + 3 * DAY })).toThrow();
    expect(listBackups(out)).toHaveLength(3);
    expect(readdirSync(out).some((n) => n.endsWith(".partial"))).toBe(false);
  });

  it("Back up now: writes one, answers its name without the folder and the count, and clears an earlier failure", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    const status = new BackupStatus({ enabled: true, dir: out });
    status.failed(T0 - HOUR, new Error("disk full"));
    const lines: string[] = [];
    backupNow({ db: live, dir: out, keep: 14, now: T0 - DAY });
    const made = backupFromPage({ db: live, dir: out, keep: 14, status, log: (l) => lines.push(l), now: () => T0 });
    expect(made).toEqual({ file: backupName(T0), kept: 2 });
    expect(listBackups(out)).toContain(backupName(T0));
    expect(status.view()).toMatchObject({ lastOkAt: T0, lastError: null, kept: 2 });
    expect(lines).toEqual([`backed up the database to ${path.join(out, backupName(T0))} from the admin page`]);
  });

  it("Back up now that fails: recorded for the page, logged, and thrown", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    const status = new BackupStatus({ enabled: true, dir: out });
    live.close();
    const lines: string[] = [];
    expect(() => backupFromPage({ db: live, dir: out, keep: 14, status, log: (l) => lines.push(l), now: () => T0 })).toThrow();
    expect(status.view()).toMatchObject({ lastErrorAt: T0, lastOkAt: null, kept: 0 });
    expect(status.view().lastError).toBeTruthy();
    expect(lines).toEqual([`couldn't back up the database to ${out} from the admin page`]);
  });

  it("clears a partial copy a killed backup left behind, and never collides with one in progress", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    backupNow({ db: live, dir: out, keep: 3, now: T0 });
    // A backup killed mid-write an hour ago (its partial copy holds key hashes and member IDs), and
    // one another process is writing right now.
    const stale = path.join(out, `${backupName(T0)}.123-abcd.partial`);
    const busy = path.join(out, `${backupName(T0 + DAY)}.456-ef01.partial`);
    writeFileSync(stale, "half a database");
    writeFileSync(busy, "being written");
    const hourAgo = new Date(Date.now() - 2 * 3600_000);
    utimesSync(stale, hourAgo, hourAgo);
    // Before: only a partial with this backup's own name was removed, so the old one stayed for good.
    backupNow({ db: live, dir: out, keep: 3, now: T0 + DAY });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(busy)).toBe(true);
    // Two backups in the same second (`pnpm relay backup` during the daily check) both work.
    backupNow({ db: live, dir: out, keep: 3, now: T0 + 2 * DAY });
    backupNow({ db: live, dir: out, keep: 3, now: T0 + 2 * DAY });
    expect(listBackups(out)).toEqual([0, 1, 2].map((i) => backupName(T0 + i * DAY)));
    if (process.platform !== "win32") expect(statSync(path.join(out, backupName(T0 + 2 * DAY))).mode & 0o777).toBe(0o600);
  });

  it("is due when there's no backup or the newest is a day old", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    expect(backupDue(out, T0)).toBe(true);
    backupNow({ db: live, dir: out, keep: 14, now: T0 });
    expect(backupDue(out, T0 + BACKUP_EVERY_MS - 1)).toBe(false);
    expect(backupDue(out, T0 + BACKUP_EVERY_MS)).toBe(true);
  });

  it("the running relay backs up once a day, however often it restarts", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    const lines: string[] = [];
    let now = T0;
    // Twenty restarts in a day: one backup, not twenty (which would push every older copy out).
    for (let i = 0; i < 20; i++) {
      scheduleBackups({ db: live, dir: out, keep: 14, log: (l) => lines.push(l), now: () => now })();
      now += 3600_000;
    }
    expect(listBackups(out)).toEqual([backupName(T0)]);
    now = T0 + DAY;
    scheduleBackups({ db: live, dir: out, keep: 14, log: (l) => lines.push(l), now: () => now })();
    expect(listBackups(out)).toHaveLength(2);
    expect(lines.filter((l) => l.startsWith("backed up"))).toHaveLength(2);
  });

  it("logs a failed scheduled backup instead of throwing", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    // The folder's place is taken by a file.
    const out = path.join(dir, "taken");
    writeFileSync(out, "");
    const lines: string[] = [];
    expect(() => scheduleBackups({ db: live, dir: out, keep: 14, log: (l) => lines.push(l), now: () => T0 })()).not.toThrow();
    expect(lines).toEqual([`couldn't back up the database to ${out}`]);
  });

  it("tells the admin page how backups stand: the newest one, how many are kept, and a failure until one works", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    const status = new BackupStatus({ enabled: true, dir: out });
    expect(status.view()).toEqual({ enabled: true, lastOkAt: null, lastError: null, lastErrorAt: null, kept: 0 });
    // A failed daily backup is shown, with when it failed.
    const taken = path.join(dir, "taken");
    writeFileSync(taken, "");
    const failing = new BackupStatus({ enabled: true, dir: taken });
    scheduleBackups({ db: live, dir: taken, keep: 14, log: () => {}, status: failing, now: () => T0 })();
    expect(failing.view()).toMatchObject({ lastOkAt: null, lastError: expect.any(String), lastErrorAt: T0, kept: 0 });
    // A backup that works clears the failure; the folder says when the newest one was taken.
    status.failed(T0 - 1, new Error("disk full"));
    expect(status.view()).toMatchObject({ lastError: "disk full", lastErrorAt: T0 - 1 });
    scheduleBackups({ db: live, dir: out, keep: 14, log: () => {}, status, now: () => T0 })();
    expect(status.view()).toEqual({ enabled: true, lastOkAt: T0, lastError: null, lastErrorAt: null, kept: 1 });
    // A backup made by `pnpm relay backup` counts too; with the daily one off, it says so.
    backupNow({ db: live, dir: out, keep: 14, now: T0 + DAY });
    expect(new BackupStatus({ enabled: false, dir: out }).view()).toEqual({ enabled: false, lastOkAt: T0 + DAY, lastError: null, lastErrorAt: null, kept: 2 });
  });

  it("a failure stays until a backup works: a daily one clears it, and so does a newer one from the backup command", () => {
    const dir = tmp();
    const live = db(path.join(dir, "relay.db"));
    const out = path.join(dir, "backups");
    const status = new BackupStatus({ enabled: true, dir: out });
    backupNow({ db: live, dir: out, keep: 14, now: T0 });
    // A daily backup fails after the newest one in the folder: shown.
    status.failed(T0 + HOUR, new Error("disk full"));
    expect(status.view()).toMatchObject({ lastOkAt: T0, lastError: "disk full", lastErrorAt: T0 + HOUR });
    // `pnpm relay backup` (another process: it can't tell this status) then works: the failure is over.
    backupNow({ db: live, dir: out, keep: 14, now: T0 + 2 * HOUR });
    expect(status.view()).toMatchObject({ lastOkAt: T0 + 2 * HOUR, lastError: null, lastErrorAt: null });
    // A new failure after that is shown again, and a working daily backup clears it.
    status.failed(T0 + 3 * HOUR, new Error("disk full"));
    expect(status.view()).toMatchObject({ lastError: "disk full" });
    scheduleBackups({ db: live, dir: out, keep: 14, log: () => {}, status, now: () => T0 + 2 * DAY })();
    expect(status.view()).toMatchObject({ lastOkAt: T0 + 2 * DAY, lastError: null });
  });
});
