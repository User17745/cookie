// The relay's own state, in SQLite (relay.db): who may use the bot, each person's key hash,
// pairing codes, which worker posted which message, and the state of each worker's requests as it
// reports them (where and when, for the admin page). No message content is stored.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { RunReport } from "../shared/protocol.ts";

/** Pairing codes work once and expire after this long. */
export const CODE_TTL_MS = 10 * 60_000;

/**
 * Invites (`relay invite`) work once and expire after this long. Short, because an unused invite
 * pairs whoever runs it as the person it was for.
 */
export const INVITE_TTL_MS = 24 * 3600_000;

/** One-way hash of a worker key. Only the hash is stored. */
export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** "3 min ago", "2 h ago", "4 days ago". */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return "just now";
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** One roster line: who, paired or not, online or since when, why it went, and which version. */
export function rosterLine(r: ReturnType<RelayDb["roster"]>[number], now = Date.now()): string {
  const version = r.version ? ` · v${r.version}` : "";
  if (!r.paired) return `${r.user}  not paired`;
  if (r.online) return `${r.user}  online since ${ago(r.since!, now)}${version}`;
  if (r.lastSeen === null) return `${r.user}  paired · never connected to this relay`;
  return `${r.user}  offline · last seen ${ago(r.lastSeen, now)}${r.closeReason ? ` (${r.closeReason})` : ""}${version}`;
}

/** One `security <action> key=value …` log line; values with spaces are quoted. */
export function securityLine(action: string, fields: Record<string, string>): string {
  const parts = Object.entries(fields).map(([k, v]) => `${k}=${/^[\w.:@^-]+$/.test(v) ? v : JSON.stringify(v)}`);
  return ["security", action, ...parts].join(" ");
}

/** `replaced`: the person already had a different key paired, which this pairing replaced. */
export type RedeemResult = { ok: true; keyHash: string; replaced: boolean } | { ok: false; reason: "unknown" | "expired" | "used" };

/** `actor`: who issued the invite (null for invites made before this was recorded). */
export type InviteRedeemResult =
  | { ok: true; user: string; actor: string | null; replaced: boolean }
  | { ok: false; reason: "unknown" | "used" | "expired" | "not allowed" };

/** A live code, looked at without using it: which key it's for and when it was made. */
export type CodePeek = { ok: true; keyHash: string; createdAt: number; expiresAt: number } | { ok: false; reason: "unknown" | "expired" | "used" };

export class RelayDb {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #log: (line: string) => void;

  /** `log`: where each admin change is also written as one line, for a log that alerts on it. */
  constructor(file: string, now: () => number = Date.now, log: (line: string) => void = () => {}) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.#db = new DatabaseSync(file);
    this.#now = now;
    this.#log = log;
    this.#db.exec(`PRAGMA journal_mode = WAL;`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS allowed (user TEXT PRIMARY KEY, addedAt INTEGER NOT NULL);`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS keys (user TEXT PRIMARY KEY, keyHash TEXT NOT NULL UNIQUE, pairedAt INTEGER NOT NULL);`);
    this.#db.exec(
      `CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, keyHash TEXT NOT NULL, expiresAt INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);`,
    );
    // Invites: a one-use token the admin's invite DMs to one person. A worker that connects with it
    // pairs as that person, with no code to DM back. Only the token's hash is stored.
    this.#db.exec(
      `CREATE TABLE IF NOT EXISTS invites (tokenHash TEXT PRIMARY KEY, user TEXT NOT NULL, expiresAt INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, actor TEXT);`,
    );
    // Who issued each invite, for the pair's audit row. Older databases get the column added.
    const inviteColumns = this.#db.prepare(`PRAGMA table_info(invites)`).all() as Array<{ name: string }>;
    if (!inviteColumns.some((c) => c.name === "actor")) this.#db.exec(`ALTER TABLE invites ADD COLUMN actor TEXT;`);
    // Which owner's worker posted a message: only that worker may edit or delete it.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS posts (channel TEXT NOT NULL, ts TEXT NOT NULL, user TEXT NOT NULL, PRIMARY KEY (channel, ts));`);
    // DM channels with the bot, learned from events and conversations.open: channel → the person.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS dms (channel TEXT PRIMARY KEY, user TEXT NOT NULL);`);
    // Each person's worker connection as the running relay last saw it, so `relay list` (another
    // process) can show who's online. No message content.
    this.#db.exec(
      `CREATE TABLE IF NOT EXISTS workers (user TEXT PRIMARY KEY, online INTEGER NOT NULL, since INTEGER NOT NULL, lastSeen INTEGER NOT NULL, version TEXT, protocol INTEGER, closeReason TEXT);`,
    );
    // Admin changes: who was allowed, revoked, paired, unpaired or paused, when, and by whom.
    this.#db.exec(
      `CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT);`,
    );
    // Channels (or "*" for everywhere) where new requests are held back for now. See `relay pause`.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS pauses (scope TEXT PRIMARY KEY, reason TEXT, at INTEGER NOT NULL);`);
    // Each worker's requests as it last reported them (protocol revision 4): state, place and times,
    // no text. Replaced whole on each report; a worker reports a finished one for a day. `heldAt`:
    // when the relay marked its status line on hold because the worker had gone offline.
    this.#db.exec(
      `CREATE TABLE IF NOT EXISTS runs (owner TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, channel TEXT NOT NULL, statusTs TEXT, startedAt INTEGER, updatedAt INTEGER NOT NULL, turns INTEGER NOT NULL, link TEXT, reportedAt INTEGER NOT NULL, heldAt INTEGER, PRIMARY KEY (owner, id));`,
    );
  }

  // ---- Run reports -----------------------------------------------------------------------------

  /** Replaces a worker's reported requests with its latest report (already checked by cleanRunReports). */
  replaceRuns(owner: string, runs: RunReport[]): void {
    const now = this.#now();
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare(`DELETE FROM runs WHERE owner = ?`).run(owner);
      const add = this.#db.prepare(
        `INSERT OR REPLACE INTO runs (owner, id, status, source, channel, statusTs, startedAt, updatedAt, turns, link, reportedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of runs)
        add.run(owner, r.id, r.status, r.source, r.channel, r.statusTs ?? null, r.startedAt ?? null, r.updatedAt, r.turns, r.link ?? null, now);
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Every reported request, live ones first, then the most recently changed. */
  runs(): Array<RunReport & { owner: string; reportedAt: number; heldAt: number | null }> {
    return (
      this.#db.prepare(`SELECT * FROM runs ORDER BY status IN ('queued','running','needs_input') DESC, updatedAt DESC LIMIT 500`).all() as Array<
        Record<string, unknown>
      >
    ).map((r) => ({
      owner: String(r.owner),
      id: String(r.id),
      status: r.status as RunReport["status"],
      source: r.source as RunReport["source"],
      channel: String(r.channel),
      updatedAt: Number(r.updatedAt),
      turns: Number(r.turns),
      reportedAt: Number(r.reportedAt),
      heldAt: (r.heldAt as number | null) ?? null,
      ...(r.statusTs ? { statusTs: String(r.statusTs) } : {}),
      ...(r.startedAt ? { startedAt: Number(r.startedAt) } : {}),
      ...(r.link ? { link: String(r.link) } : {}),
    }));
  }

  /**
   * Queued or running requests with a status line, not yet marked on hold, whose worker has been
   * offline since `offlineBefore` or earlier.
   */
  runsToHold(offlineBefore: number): Array<{ owner: string; id: string; channel: string; statusTs: string }> {
    return this.#db
      .prepare(
        `SELECT r.owner, r.id, r.channel, r.statusTs FROM runs r JOIN workers w ON w.user = r.owner
         WHERE r.status IN ('queued','running') AND r.statusTs IS NOT NULL AND r.heldAt IS NULL AND w.online = 0 AND w.since <= ?`,
      )
      .all(offlineBefore) as never;
  }

  markHeld(owner: string, id: string): void {
    this.#db.prepare(`UPDATE runs SET heldAt = ? WHERE owner = ? AND id = ?`).run(this.#now(), owner, id);
  }

  /** True when the owner's worker last reported a request still going (queued, running or waiting) in this conversation. */
  hasLiveRun(owner: string, channel: string): boolean {
    return !!this.#db
      .prepare(`SELECT 1 FROM runs WHERE owner = ? AND channel = ? AND status IN ('queued','running','needs_input') LIMIT 1`)
      .get(owner, channel);
  }

  /** `actor`: who did it ("admin" for the command line, else a Slack ID). */
  allow(user: string, actor?: string): void {
    const added = Number(this.#db.prepare(`INSERT OR IGNORE INTO allowed (user, addedAt) VALUES (?, ?)`).run(user, this.#now()).changes) > 0;
    if (added && actor) this.audit("allow", user, actor);
  }

  /** Removes the person from the list and drops their key and open invites. */
  revoke(user: string, actor?: string): void {
    this.#db.prepare(`DELETE FROM allowed WHERE user = ?`).run(user);
    this.unpair(user);
    if (actor) this.audit("revoke", user, actor);
  }

  // ---- Audit trail ------------------------------------------------------------------------------

  /**
   * Records an admin change, and writes it as one `security` log line too: the table only shows up
   * when someone queries it. `detail` is a short plain note (never a key or message text).
   */
  audit(action: string, target: string, actor: string, detail?: string): void {
    const note = detail?.slice(0, 200);
    this.#db.prepare(`INSERT INTO audit (at, action, target, actor, detail) VALUES (?, ?, ?, ?, ?)`).run(this.#now(), action, target, actor, note ?? null);
    this.#log(securityLine(action, { target, actor, ...(note ? { detail: note } : {}) }));
  }

  /** The latest admin changes, newest first. */
  auditLog(limit = 50): Array<{ at: number; action: string; target: string; actor: string; detail: string | null }> {
    return this.#db.prepare(`SELECT at, action, target, actor, detail FROM audit ORDER BY id DESC LIMIT ?`).all(limit) as never;
  }

  // ---- Worker roster ----------------------------------------------------------------------------

  workerConnected(user: string, info: { version?: string; protocol?: number }): void {
    const now = this.#now();
    this.#db
      .prepare(
        `INSERT INTO workers (user, online, since, lastSeen, version, protocol, closeReason) VALUES (?, 1, ?, ?, ?, ?, NULL)
         ON CONFLICT(user) DO UPDATE SET online = 1, since = excluded.since, lastSeen = excluded.lastSeen, version = excluded.version, protocol = excluded.protocol, closeReason = NULL`,
      )
      .run(user, now, now, info.version ?? null, info.protocol ?? null);
  }

  workerSeen(user: string): void {
    this.#db.prepare(`UPDATE workers SET lastSeen = ? WHERE user = ? AND online = 1`).run(this.#now(), user);
  }

  workerDisconnected(user: string, reason: string): void {
    const now = this.#now();
    this.#db.prepare(`UPDATE workers SET online = 0, since = ?, lastSeen = ?, closeReason = ? WHERE user = ?`).run(now, now, reason, user);
  }

  /** At startup no worker is connected yet, whatever the last run recorded. */
  allWorkersOffline(reason: string): void {
    this.#db.prepare(`UPDATE workers SET online = 0, since = ?, closeReason = ? WHERE online = 1`).run(this.#now(), reason);
  }

  /** Everyone allowed, with their pairing and last known connection. */
  roster(): Array<{
    user: string;
    paired: boolean;
    online: boolean;
    since: number | null;
    lastSeen: number | null;
    version: string | null;
    protocol: number | null;
    closeReason: string | null;
  }> {
    return (
      this.#db
        .prepare(
          `SELECT a.user, k.keyHash IS NOT NULL AS paired, w.online, w.since, w.lastSeen, w.version, w.protocol, w.closeReason
         FROM allowed a LEFT JOIN keys k ON k.user = a.user LEFT JOIN workers w ON w.user = a.user ORDER BY a.addedAt`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({
      user: String(r.user),
      paired: !!r.paired,
      online: !!r.online,
      since: (r.since as number | null) ?? null,
      lastSeen: (r.lastSeen as number | null) ?? null,
      version: (r.version as string | null) ?? null,
      protocol: (r.protocol as number | null) ?? null,
      closeReason: (r.closeReason as string | null) ?? null,
    }));
  }

  // ---- Intake pauses ----------------------------------------------------------------------------

  /** Holds back new requests in a channel, or everywhere ("*"). Runs already going carry on. */
  pause(scope: string, reason: string | undefined, actor: string): void {
    this.#db
      .prepare(`INSERT INTO pauses (scope, reason, at) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET reason = excluded.reason, at = excluded.at`)
      .run(scope, reason ?? null, this.#now());
    this.audit("pause", scope, actor, reason);
  }

  /** Returns false when it wasn't paused. */
  resume(scope: string, actor: string): boolean {
    const had = Number(this.#db.prepare(`DELETE FROM pauses WHERE scope = ?`).run(scope).changes) > 0;
    if (had) this.audit("resume", scope, actor);
    return had;
  }

  /** The pause covering a channel (its own, or everywhere), if any. */
  pausedFor(channel: string): { scope: string; reason: string | null } | undefined {
    return this.#db.prepare(`SELECT scope, reason FROM pauses WHERE scope = ? OR scope = '*' ORDER BY scope = '*' LIMIT 1`).get(channel) as never;
  }

  pauses(): Array<{ scope: string; reason: string | null; at: number }> {
    return this.#db.prepare(`SELECT scope, reason, at FROM pauses ORDER BY at`).all() as never;
  }

  isAllowed(user: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM allowed WHERE user = ?`).get(user);
  }

  listAllowed(): Array<{ user: string; paired: boolean }> {
    return (
      this.#db.prepare(`SELECT a.user, k.keyHash IS NOT NULL AS paired FROM allowed a LEFT JOIN keys k ON k.user = a.user ORDER BY a.addedAt`).all() as Array<{
        user: string;
        paired: number;
      }>
    ).map((r) => ({ user: r.user, paired: !!r.paired }));
  }

  /** Drops the person's key and cancels their open invites. Returns true if they had a key. */
  unpair(user: string): boolean {
    // Their worker's reports go too: nothing of theirs is shown once they've no paired machine.
    this.#db.prepare(`DELETE FROM runs WHERE owner = ?`).run(user);
    // An unused invite would pair a machine as them again, so it goes too.
    this.#db.prepare(`DELETE FROM invites WHERE user = ?`).run(user);
    return Number(this.#db.prepare(`DELETE FROM keys WHERE user = ?`).run(user).changes) > 0;
  }

  /** The owner of a key, if it's paired and they're still allowed. */
  ownerOf(keyHash: string): string | undefined {
    const r = this.#db.prepare(`SELECT k.user FROM keys k JOIN allowed a ON a.user = k.user WHERE k.keyHash = ?`).get(keyHash) as { user: string } | undefined;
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

  /** A code's state without using it: for the "is this your machine?" step before pairing. */
  peekCode(code: string): CodePeek {
    const row = this.#db.prepare(`SELECT keyHash, expiresAt, used FROM codes WHERE code = ?`).get(code) as
      | { keyHash: string; expiresAt: number; used: number }
      | undefined;
    if (!row) return { ok: false, reason: "unknown" };
    if (row.used) return { ok: false, reason: "used" };
    if (row.expiresAt < this.#now()) return { ok: false, reason: "expired" };
    return { ok: true, keyHash: row.keyHash, createdAt: row.expiresAt - CODE_TTL_MS, expiresAt: row.expiresAt };
  }

  /** Kills a code (the person pressed Cancel): it can't be used again, and its key gets a new one. */
  dropCode(code: string): void {
    this.#db.prepare(`DELETE FROM codes WHERE code = ?`).run(code);
  }

  /** True when the person has a key paired other than `keyHash`, so pairing `keyHash` replaces it. */
  #hasOtherKey(user: string, keyHash: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM keys WHERE user = ? AND keyHash != ?`).get(user, keyHash);
  }

  /**
   * Links the code's key to `user` (whose identity Slack confirmed: they sent the code in a DM and
   * pressed Confirm). Pairing again replaces the person's old key, and cancels their open invites.
   * `keyHash`, when given, must be the key the code was shown for. The caller checks they're allowed.
   */
  redeem(code: string, user: string, keyHash?: string): RedeemResult {
    const peek = this.peekCode(code);
    if (!peek.ok) return peek;
    if (keyHash !== undefined && peek.keyHash !== keyHash) return { ok: false, reason: "unknown" };
    // Read before the old key is dropped: it says whether a machine paired before is being replaced,
    // whether or not that machine is online now.
    const replaced = this.#hasOtherKey(user, peek.keyHash);
    this.#db.prepare(`UPDATE codes SET used = 1 WHERE code = ?`).run(code);
    // A key belongs to one person: drop it from anyone else, then (re)link it to this person.
    this.#db.prepare(`DELETE FROM keys WHERE keyHash = ? OR user = ?`).run(peek.keyHash, user);
    this.#db.prepare(`INSERT INTO keys (user, keyHash, pairedAt) VALUES (?, ?, ?)`).run(user, peek.keyHash, this.#now());
    // They're paired now: an invite still open would pair another machine as them.
    this.#db.prepare(`DELETE FROM invites WHERE user = ?`).run(user);
    return { ok: true, keyHash: peek.keyHash, replaced };
  }

  /**
   * A new invite for an allowed person: a one-use token, replacing any unused one they had. The
   * token itself is returned once, to send to them; only its hash is kept, with who issued it
   * (`actor`: "admin" for the command line, "admin page", or a Slack ID).
   */
  createInvite(user: string, actor: string): { token: string; expiresAt: number } {
    const now = this.#now();
    this.#db.prepare(`DELETE FROM invites WHERE user = ? OR expiresAt < ?`).run(user, now);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = now + INVITE_TTL_MS;
    this.#db.prepare(`INSERT INTO invites (tokenHash, user, expiresAt, actor) VALUES (?, ?, ?, ?)`).run(hashKey(token), user, expiresAt, actor);
    return { token, expiresAt };
  }

  /**
   * Pairs `keyHash` to the person an invite was for. The token was sent only to them, in a Slack
   * DM, so holding it stands in for DMing a code. Works once, before it expires, while they're
   * still allowed. Pairing replaces their old key, as with a code.
   */
  redeemInvite(token: string, keyHash: string): InviteRedeemResult {
    const row = this.#db.prepare(`SELECT user, expiresAt, used, actor FROM invites WHERE tokenHash = ?`).get(hashKey(token)) as
      | { user: string; expiresAt: number; used: number; actor: string | null }
      | undefined;
    if (!row) return { ok: false, reason: "unknown" };
    if (row.used) return { ok: false, reason: "used" };
    if (row.expiresAt < this.#now()) return { ok: false, reason: "expired" };
    if (!this.isAllowed(row.user)) return { ok: false, reason: "not allowed" };
    const replaced = this.#hasOtherKey(row.user, keyHash);
    this.#db.prepare(`UPDATE invites SET used = 1 WHERE tokenHash = ?`).run(hashKey(token));
    this.#db.prepare(`DELETE FROM keys WHERE keyHash = ? OR user = ?`).run(keyHash, row.user);
    this.#db.prepare(`INSERT INTO keys (user, keyHash, pairedAt) VALUES (?, ?, ?)`).run(row.user, keyHash, this.#now());
    return { ok: true, user: row.user, actor: row.actor ?? null, replaced };
  }

  recordPost(channel: string, ts: string, user: string): void {
    this.#db.prepare(`INSERT OR REPLACE INTO posts (channel, ts, user) VALUES (?, ?, ?)`).run(channel, ts, user);
  }

  /** Forgets a post of `user`'s (it's being deleted). False when there was none to forget. */
  forgetPost(channel: string, ts: string, user: string): boolean {
    return Number(this.#db.prepare(`DELETE FROM posts WHERE channel = ? AND ts = ? AND user = ?`).run(channel, ts, user).changes) > 0;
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

  /**
   * Writes a consistent copy of the whole database to `file` (which must not exist yet), with
   * SQLite's `VACUUM INTO`: it includes rows still in the write-ahead log, and other connections
   * keep reading and writing meanwhile. See src/relay/backup.ts.
   */
  backupTo(file: string): void {
    this.#db.prepare(`VACUUM INTO ?`).run(file);
  }

  close(): void {
    this.#db.close();
  }
}
