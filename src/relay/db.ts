// The relay's own state, in SQLite (relay.db): who may use the bot, each person's key hash,
// pairing codes, and which worker posted which message. No message content is stored.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createHash, randomInt } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** Pairing codes work once and expire after this long. */
export const CODE_TTL_MS = 10 * 60_000;

/** One-way hash of a worker key. Only the hash is stored. */
export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export type RedeemResult = { ok: true; keyHash: string } | { ok: false; reason: "unknown" | "expired" | "used" };

export class RelayDb {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.#db = new DatabaseSync(file);
    this.#now = now;
    this.#db.exec(`PRAGMA journal_mode = WAL;`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS allowed (user TEXT PRIMARY KEY, addedAt INTEGER NOT NULL);`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS keys (user TEXT PRIMARY KEY, keyHash TEXT NOT NULL UNIQUE, pairedAt INTEGER NOT NULL);`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, keyHash TEXT NOT NULL, expiresAt INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);`);
    // Which owner's worker posted a message: only that worker may edit or delete it.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS posts (channel TEXT NOT NULL, ts TEXT NOT NULL, user TEXT NOT NULL, PRIMARY KEY (channel, ts));`);
    // DM channels with the bot, learned from events and conversations.open: channel → the person.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS dms (channel TEXT PRIMARY KEY, user TEXT NOT NULL);`);
  }

  allow(user: string): void {
    this.#db.prepare(`INSERT OR IGNORE INTO allowed (user, addedAt) VALUES (?, ?)`).run(user, this.#now());
  }

  /** Removes the person from the list and drops their key. */
  revoke(user: string): void {
    this.#db.prepare(`DELETE FROM allowed WHERE user = ?`).run(user);
    this.unpair(user);
  }

  isAllowed(user: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM allowed WHERE user = ?`).get(user);
  }

  listAllowed(): Array<{ user: string; paired: boolean }> {
    return (this.#db.prepare(`SELECT a.user, k.keyHash IS NOT NULL AS paired FROM allowed a LEFT JOIN keys k ON k.user = a.user ORDER BY a.addedAt`).all() as Array<{
      user: string;
      paired: number;
    }>).map((r) => ({ user: r.user, paired: !!r.paired }));
  }

  /** Drops the person's key. Returns true if they had one. */
  unpair(user: string): boolean {
    return Number(this.#db.prepare(`DELETE FROM keys WHERE user = ?`).run(user).changes) > 0;
  }

  /** The owner of a key, if it's paired and they're still allowed. */
  ownerOf(keyHash: string): string | undefined {
    const r = this.#db
      .prepare(`SELECT k.user FROM keys k JOIN allowed a ON a.user = k.user WHERE k.keyHash = ?`)
      .get(keyHash) as { user: string } | undefined;
    return r?.user;
  }

  hasKey(user: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM keys WHERE user = ?`).get(user);
  }

  /** A fresh pairing code for a key, replacing any earlier one for that key. */
  createCode(keyHash: string): { code: string; expiresAt: number } {
    const now = this.#now();
    this.#db.prepare(`DELETE FROM codes WHERE keyHash = ? OR expiresAt < ?`).run(keyHash, now - CODE_TTL_MS);
    for (;;) {
      const code = `${randomInt(0, 10_000).toString().padStart(4, "0")}-${randomInt(0, 10_000).toString().padStart(4, "0")}`;
      const expiresAt = now + CODE_TTL_MS;
      try {
        this.#db.prepare(`INSERT INTO codes (code, keyHash, expiresAt) VALUES (?, ?, ?)`).run(code, keyHash, expiresAt);
        return { code, expiresAt };
      } catch {
        // Clash with a live code: draw again.
      }
    }
  }

  /** The key's unused, unexpired code, if it has one. */
  liveCode(keyHash: string): { code: string; expiresAt: number } | undefined {
    return this.#db.prepare(`SELECT code, expiresAt FROM codes WHERE keyHash = ? AND used = 0 AND expiresAt >= ?`).get(keyHash, this.#now()) as
      | { code: string; expiresAt: number }
      | undefined;
  }

  pendingCodes(): number {
    return (this.#db.prepare(`SELECT COUNT(*) AS n FROM codes WHERE used = 0 AND expiresAt >= ?`).get(this.#now()) as { n: number }).n;
  }

  /**
   * Links the code's key to `user` (whose identity Slack confirmed, since they sent the code in a
   * DM). Pairing again replaces the person's old key. The caller checks they're allowed.
   */
  redeem(code: string, user: string): RedeemResult {
    const row = this.#db.prepare(`SELECT keyHash, expiresAt, used FROM codes WHERE code = ?`).get(code) as
      | { keyHash: string; expiresAt: number; used: number }
      | undefined;
    if (!row) return { ok: false, reason: "unknown" };
    if (row.used) return { ok: false, reason: "used" };
    if (row.expiresAt < this.#now()) return { ok: false, reason: "expired" };
    this.#db.prepare(`UPDATE codes SET used = 1 WHERE code = ?`).run(code);
    // A key belongs to one person: drop it from anyone else, then (re)link it to this person.
    this.#db.prepare(`DELETE FROM keys WHERE keyHash = ? OR user = ?`).run(row.keyHash, user);
    this.#db.prepare(`INSERT INTO keys (user, keyHash, pairedAt) VALUES (?, ?, ?)`).run(user, row.keyHash, this.#now());
    return { ok: true, keyHash: row.keyHash };
  }

  recordPost(channel: string, ts: string, user: string): void {
    this.#db.prepare(`INSERT OR REPLACE INTO posts (channel, ts, user) VALUES (?, ?, ?)`).run(channel, ts, user);
  }

  postOwner(channel: string, ts: string): string | undefined {
    return (this.#db.prepare(`SELECT user FROM posts WHERE channel = ? AND ts = ?`).get(channel, ts) as { user: string } | undefined)?.user;
  }

  recordDm(channel: string, user: string): void {
    this.#db.prepare(`INSERT OR REPLACE INTO dms (channel, user) VALUES (?, ?)`).run(channel, user);
  }

  dmUser(channel: string): string | undefined {
    return (this.#db.prepare(`SELECT user FROM dms WHERE channel = ?`).get(channel) as { user: string } | undefined)?.user;
  }

  /** True when the database answers a query (for /ready). */
  ping(): boolean {
    try {
      this.#db.prepare(`SELECT 1`).get();
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.#db.close();
  }
}
