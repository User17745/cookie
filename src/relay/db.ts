// The relay's own state, in SQLite (relay.db): who may use the bot, each person's key hash,
// pairing codes, which worker posted which message, and the state of each worker's requests as it
// reports them (where and when, for the admin page). No message content is stored.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { isIP } from "node:net";
import { DatabaseSync } from "node:sqlite";
import type { RunReport } from "../shared/protocol.ts";
import type { Token } from "../slack/widgets.ts";

/** Pairing codes work once and expire after this long. */
export const CODE_TTL_MS = 10 * 60_000;

/**
 * Invites (`relay invite`) work once and expire after this long. Short, because an unused invite
 * pairs whoever runs it as the person it was for.
 */
export const INVITE_TTL_MS = 24 * 3600_000;

/**
 * How long a write waits for another connection's lock (the running relay and a `pnpm relay`
 * command share relay.db) before it fails with "database is locked".
 */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * The newest events kept in relay.db (request outcomes, security lines, 429s); older ones are pruned.
 * Each request writes two or three rows: with 50 people sending ~40 requests a day each, that's
 * about ten days of history (longer with fewer requests).
 */
export const EVENTS_KEPT = 50_000;

/** The most run reports read per person for the admin page, so one busy person can't push everyone else's off. */
export const RUNS_PER_OWNER = 30;

/** What an event is about: a request's outcome, a security line, a Slack 429, or the relay itself (started, Slack socket down or back). */
export type EventKind = "request" | "security" | "rate_limit" | "relay";
/** Every EventKind, for the `pnpm relay events --kind` check. */
export const EVENT_KINDS: readonly EventKind[] = ["request", "security", "rate_limit", "relay"];

/** One stored event (see RelayDb.recordEvent). No message text. */
export interface EventRow {
  at: number;
  kind: EventKind;
  user: string | null;
  channel: string | null;
  requestId: string | null;
  detail: string | null;
}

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

/**
 * One roster line: who, paired or not, online or since when, why it went, and which version.
 * `staleAfterMs`: a worker recorded as online that the relay hasn't heard from for this long is
 * shown as in doubt (the relay that recorded it may have stopped).
 */
export function rosterLine(r: ReturnType<RelayDb["roster"]>[number], now = Date.now(), staleAfterMs = Infinity): string {
  const version = r.version ? ` · v${r.version}` : "";
  if (!r.paired) return `${r.user}  not paired`;
  if (r.online && r.lastSeen !== null && now - r.lastSeen > staleAfterMs)
    return `${r.user}  online? relay hasn't heard from it since ${ago(r.lastSeen, now)} (is the relay running?)${version}`;
  if (r.online) return `${r.user}  online since ${ago(r.since!, now)}${version}`;
  if (r.lastSeen === null) return `${r.user}  paired · never connected to this relay`;
  return `${r.user}  offline · last seen ${ago(r.lastSeen, now)}${r.closeReason ? ` (${r.closeReason})` : ""}${version}`;
}

/** One `security <action> key=value …` log line; values with spaces are quoted. */
export function securityLine(action: string, fields: Record<string, string>): string {
  const parts = Object.entries(fields).map(([k, v]) => `${k}=${/^[\w.:@^-]+$/.test(v) ? v : JSON.stringify(v)}`);
  return ["security", action, ...parts].join(" ");
}

/** A security line's network-address fields (`ip=`, `previous_ip=`, `from=`), quoted or not, with the space before each. */
const ADDRESS_FIELDS = / (?:ip|previous_ip|from)=(?:"(?:[^"\\]|\\.)*"|\S*)/g;

/** A security line without its network-address fields (see ADDRESS_FIELDS): what relay.db's events and the admin page keep of it. */
export function stripAddressFields(line: string): string {
  return line.replace(ADDRESS_FIELDS, "");
}

/** What a network address is replaced with where it's masked (see maskAddresses). */
export const ADDRESS_MASK = "[address]";
/** Something shaped like an IPv6 address (two colons or more, maybe ending in IPv4); isIP decides. */
const IPV6_LIKE = /(?<![\w:.])(?:[0-9A-Fa-f]{0,4}:){2,7}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f]{0,4})(?![\w:]|\.\d)/g;
/** Something shaped like an IPv4 address, not part of a longer dotted number (a version, a Slack ts). */
const IPV4_LIKE = /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w]|\.\d)/g;

/**
 * Text with every IPv4 and IPv6 address in it (loopback too) replaced by ADDRESS_MASK. Only real
 * addresses are replaced (net.isIP): a log line's time (`09:30:00`), a version or a Slack ts stays.
 */
export function maskAddresses(text: string): string {
  const mask = (m: string) => (isIP(m) ? ADDRESS_MASK : m);
  return text.replace(IPV6_LIKE, mask).replace(IPV4_LIKE, mask);
}

/** `replaced`: the person already had a different key paired, which this pairing replaced. */
export type RedeemResult = { ok: true; keyHash: string; replaced: boolean } | { ok: false; reason: "unknown" | "expired" | "used" | "not allowed" };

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
    // Set first, so even switching to WAL waits for a lock rather than failing at once.
    this.#db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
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
    // The relay protocol revision the person was last told to update their worker for (see
    // Relay's update nudge), so they're told once per revision, across restarts. Older databases get it added.
    const workerColumns = new Set((this.#db.prepare(`PRAGMA table_info(workers)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!workerColumns.has("updateTold")) this.#db.exec(`ALTER TABLE workers ADD COLUMN updateTold INTEGER;`);
    // The `since` of the stop the person was DMed about (see Relay's stopped-worker alert, #110), so
    // they're told once per stop, across relay restarts.
    if (!workerColumns.has("stoppedTold")) this.#db.exec(`ALTER TABLE workers ADD COLUMN stoppedTold INTEGER;`);
    // When the person was last told a newer release is out (see Relay's version nudge), so it's at
    // most once a week, across restarts.
    if (!workerColumns.has("versionTold")) this.#db.exec(`ALTER TABLE workers ADD COLUMN versionTold INTEGER;`);
    // Admin changes: who was allowed, revoked, paired, unpaired or paused, when, and by whom.
    this.#db.exec(
      `CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT);`,
    );
    // Channels (or "*" for everywhere) where new requests are held back for now. See `relay pause`.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS pauses (scope TEXT PRIMARY KEY, reason TEXT, at INTEGER NOT NULL, until INTEGER);`);
    // When a pause ends by itself (null: until resumed). Older databases get the column added.
    const pauseColumns = this.#db.prepare(`PRAGMA table_info(pauses)`).all() as Array<{ name: string }>;
    if (!pauseColumns.some((c) => c.name === "until")) this.#db.exec(`ALTER TABLE pauses ADD COLUMN until INTEGER;`);
    // Each worker's requests as it last reported them (protocol revision 4): state, place and times,
    // no text. Replaced whole on each report; a worker reports a finished one for a day. `heldAt`:
    // when the relay marked its status line on hold because the worker had gone offline.
    this.#db.exec(
      `CREATE TABLE IF NOT EXISTS runs (owner TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, channel TEXT NOT NULL, statusTs TEXT, startedAt INTEGER, updatedAt INTEGER NOT NULL, turns INTEGER NOT NULL, link TEXT, reportedAt INTEGER NOT NULL, heldAt INTEGER, channelName TEXT, statusAt INTEGER, PRIMARY KEY (owner, id));`,
    );
    // A channel's name and when the status last changed, as its worker reported them. Older
    // databases get the columns added.
    const runColumns = new Set((this.#db.prepare(`PRAGMA table_info(runs)`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!runColumns.has("channelName")) this.#db.exec(`ALTER TABLE runs ADD COLUMN channelName TEXT;`);
    if (!runColumns.has("statusAt")) this.#db.exec(`ALTER TABLE runs ADD COLUMN statusAt INTEGER;`);
    // Live button tokens (WidgetKit, src/slack/widgets.ts), so a button outlives a relay restart:
    // whose it is, what it does (an action and the worker's reference), the menu values or form it
    // carries (masked like anything the relay posts), when it was made. Pruned after 14 days and
    // deleted on revoke or unpair.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS widget_tokens (id TEXT PRIMARY KEY, owner TEXT NOT NULL, at INTEGER NOT NULL, token TEXT NOT NULL);`);
    // What happened to each request, security lines and Slack's 429s, so a restart doesn't erase
    // them (see recordEvent). IDs, outcomes and times only: never message text. Kept to EVENTS_KEPT rows.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS events (at INTEGER NOT NULL, kind TEXT NOT NULL, user TEXT, channel TEXT, requestId TEXT, detail TEXT);`);
  }

  // ---- Events: request outcomes, security lines, rate limits ---------------------------------------

  /**
   * Records one event. `kind`: "request" (detail is the outcome, e.g. "delivered" or "paused"),
   * "security" (detail is a security line without its "security " prefix) or "rate_limit".
   * Never pass message text: `detail` is a short key=value note or an outcome word.
   */
  recordEvent(e: { kind: EventKind; user?: string; channel?: string; requestId?: string; detail?: string }): void {
    this.#db
      .prepare(`INSERT INTO events (at, kind, user, channel, requestId, detail) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(this.#now(), e.kind, e.user ?? null, e.channel ?? null, e.requestId ?? null, e.detail?.slice(0, 300) ?? null);
  }

  /**
   * Records a `security …` log line (see securityLine) as a "security" event; any other line is
   * ignored. Its `user=` or `target=` field, when it's a member ID, is kept as the event's user.
   * Network addresses (`ip=`, `previous_ip=`, `from=`) stay in the log only: the events table doesn't
   * keep them (see docs/PRIVACY.md). The audit table's pair and replaced-connection notes still hold
   * a worker's address.
   */
  recordSecurityLine(line: string): void {
    if (!line.startsWith("security ")) return;
    const detail = stripAddressFields(line.slice("security ".length)).trim();
    const user = /(?:^| )(?:user|target)=([UW][A-Z0-9]{6,})(?: |$)/.exec(detail)?.[1];
    this.recordEvent({ kind: "security", ...(user ? { user } : {}), detail });
  }

  /** The latest events, newest first. */
  events(limit = 200): EventRow[] {
    return this.#db.prepare(`SELECT at, kind, user, channel, requestId, detail FROM events ORDER BY rowid DESC LIMIT ?`).all(limit) as never;
  }

  /** The latest events of one kind and/or one request, newest first: filtered before the limit (for `pnpm relay events`). */
  eventsWhere(f: { kind?: EventKind; requestId?: string }, limit = 200): EventRow[] {
    return this.#db
      .prepare(
        `SELECT at, kind, user, channel, requestId, detail FROM events WHERE (?1 IS NULL OR kind = ?1) AND (?2 IS NULL OR requestId = ?2) ORDER BY rowid DESC LIMIT ?3`,
      )
      .all(f.kind ?? null, f.requestId ?? null, limit) as never;
  }

  /**
   * Keeps only the newest `keep` events. Rows are only ever appended, so rowids rise with time and a
   * threshold finds the old ones without sorting the table (this runs every 10 seconds).
   */
  pruneEvents(keep = EVENTS_KEPT): void {
    this.#db.prepare(`DELETE FROM events WHERE rowid <= (SELECT max(rowid) FROM events) - ?`).run(keep);
  }

  // ---- Run reports -----------------------------------------------------------------------------

  // ---- Button tokens -------------------------------------------------------------------------------

  /** Every button token made at or after `since`, as the kit keeps them. */
  widgetTokens(since: number): Array<[string, Token]> {
    const rows = this.#db.prepare(`SELECT id, token FROM widget_tokens WHERE at >= ?`).all(since) as Array<{ id: string; token: string }>;
    const out: Array<[string, Token]> = [];
    for (const r of rows) {
      try {
        out.push([r.id, JSON.parse(r.token) as Token]);
      } catch {
        // A row that doesn't parse is dropped by the next prune.
      }
    }
    return out;
  }

  saveWidgetToken(id: string, t: Token): void {
    const { old: _old, ...kept } = t;
    this.#db.prepare(`INSERT OR REPLACE INTO widget_tokens (id, owner, at, token) VALUES (?, ?, ?, ?)`).run(id, t.owner, t.at, JSON.stringify(kept));
  }

  dropWidgetTokens(ids: string[]): void {
    const del = this.#db.prepare(`DELETE FROM widget_tokens WHERE id = ?`);
    this.#db.exec("BEGIN");
    try {
      for (const id of ids) del.run(id);
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Deletes button tokens older than `before`. */
  pruneWidgetTokens(before: number): void {
    this.#db.prepare(`DELETE FROM widget_tokens WHERE at < ?`).run(before);
  }

  /** Replaces a worker's reported requests with its latest report (already checked by cleanRunReports). */
  replaceRuns(owner: string, runs: RunReport[]): void {
    const now = this.#now();
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare(`DELETE FROM runs WHERE owner = ?`).run(owner);
      const add = this.#db.prepare(
        `INSERT OR REPLACE INTO runs (owner, id, status, source, channel, channelName, statusTs, startedAt, updatedAt, statusAt, turns, link, reportedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of runs)
        add.run(
          owner,
          r.id,
          r.status,
          r.source,
          r.channel,
          r.channelName ?? null,
          r.statusTs ?? null,
          r.startedAt ?? null,
          r.updatedAt,
          r.statusAt ?? null,
          r.turns,
          r.link ?? null,
          now,
        );
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Reported requests, live ones first, then the most recently changed: up to RUNS_PER_OWNER per
   * person, so everyone's lane keeps its own recent requests however busy someone else is.
   */
  runs(): Array<RunReport & { owner: string; reportedAt: number; heldAt: number | null }> {
    const live = `status IN ('queued','running','needs_input')`;
    return (
      this.#db
        .prepare(
          `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY owner ORDER BY ${live} DESC, updatedAt DESC) AS n FROM runs) WHERE n <= ? ORDER BY ${live} DESC, updatedAt DESC`,
        )
        .all(RUNS_PER_OWNER) as Array<Record<string, unknown>>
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
      ...(r.channelName ? { channelName: String(r.channelName) } : {}),
      ...(r.statusAt ? { statusAt: Number(r.statusAt) } : {}),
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

  /**
   * Deletes run reports last reported before `before`, except those of owners `keep` says yes to
   * (a connected worker only reports when something changes, so its old reports are still true).
   * @returns how many were deleted
   */
  dropRunsReportedBefore(before: number, keep: (owner: string) => boolean): number {
    const old = this.#db.prepare(`SELECT owner, id FROM runs WHERE reportedAt < ?`).all(before) as Array<{ owner: string; id: string }>;
    const del = this.#db.prepare(`DELETE FROM runs WHERE owner = ? AND id = ?`);
    let n = 0;
    for (const r of old) if (!keep(r.owner)) n += Number(del.run(r.owner, r.id).changes);
    return n;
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

  /**
   * Runs `fn` as one transaction: all of its writes happen, or (when it throws) none do.
   * It takes the write lock at the start (IMMEDIATE), so what `fn` reads can't be changed by another
   * process (the command line, say) before `fn` writes.
   * Not nestable: `fn` mustn't call `transaction` again.
   */
  transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (err) {
      // Some errors (a full disk, a trigger's RAISE(ROLLBACK)) roll SQLite back by themselves.
      // Rolling back again would throw "no transaction is active" and hide the real error.
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * `actor`: who did it ("admin" for the command line, else a Slack ID). Returns true when the
   * person was added now, false when they were already on the list (nothing is audited then).
   */
  allow(user: string, actor?: string): boolean {
    const added = Number(this.#db.prepare(`INSERT OR IGNORE INTO allowed (user, addedAt) VALUES (?, ?)`).run(user, this.#now()).changes) > 0;
    if (added && actor) this.audit("allow", user, actor);
    return added;
  }

  /**
   * Removes the person from the list and drops their key and invites. Returns true (and audits it)
   * when it removed anything at all: their place on the list, a key or an invite. False when there
   * was nothing of theirs (nothing is audited then).
   */
  revoke(user: string, actor?: string): boolean {
    const listed = Number(this.#db.prepare(`DELETE FROM allowed WHERE user = ?`).run(user).changes) > 0;
    // Their buttons stop working at once.
    this.#db.prepare(`DELETE FROM widget_tokens WHERE owner = ?`).run(user);
    const invited = Number(this.#db.prepare(`DELETE FROM invites WHERE user = ?`).run(user).changes) > 0;
    const keyed = this.unpair(user);
    const removed = listed || invited || keyed;
    if (removed && actor) this.audit("revoke", user, actor);
    return removed;
  }

  /**
   * Cancels the person's open invites (used or not), leaving them on the list and any machine they
   * paired. Returns how many unused, unexpired ones it cancelled; audits `invite_cancelled` (with
   * `actor`) when that's any.
   */
  cancelInvites(user: string, actor?: string): number {
    const open = (this.#db.prepare(`SELECT COUNT(*) AS n FROM invites WHERE user = ? AND used = 0 AND expiresAt >= ?`).get(user, this.#now()) as { n: number })
      .n;
    this.#db.prepare(`DELETE FROM invites WHERE user = ?`).run(user);
    if (open && actor) this.audit("invite_cancelled", user, actor, `${open} open`);
    return open;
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

  /**
   * True the first time it's asked about this person for relay protocol `revision`, false after
   * that (it's recorded). For the "please update your worker" DM. Needs the person's workers row.
   */
  firstUpdateNudge(user: string, revision: number): boolean {
    const r = this.#db.prepare(`UPDATE workers SET updateTold = ? WHERE user = ? AND (updateTold IS NULL OR updateTold < ?)`).run(revision, user, revision);
    return Number(r.changes) > 0;
  }

  /** Undoes firstUpdateNudge when its DM didn't go, so the next connect tries again. */
  forgetUpdateNudge(user: string): void {
    this.#db.prepare(`UPDATE workers SET updateTold = NULL WHERE user = ?`).run(user);
  }

  /**
   * True, and recorded, when the person hasn't been told about a newer release in the last `gapMs`
   * (or ever); false otherwise. For the "a newer version is out" DM. Needs the person's workers row.
   * Returns what was recorded before, so `forgetVersionNudge` can put it back when the DM didn't go.
   */
  claimVersionNudge(user: string, gapMs: number): { claimed: false } | { claimed: true; before: number | null } {
    const now = this.#now();
    const row = this.#db.prepare(`SELECT versionTold FROM workers WHERE user = ?`).get(user) as { versionTold: number | null } | undefined;
    if (!row) return { claimed: false };
    const r = this.#db.prepare(`UPDATE workers SET versionTold = ? WHERE user = ? AND (versionTold IS NULL OR versionTold <= ?)`).run(now, user, now - gapMs);
    return Number(r.changes) > 0 ? { claimed: true, before: row.versionTold } : { claimed: false };
  }

  /** Undoes claimVersionNudge when its DM didn't go, so the next connect tries again. */
  forgetVersionNudge(user: string, before: number | null): void {
    this.#db.prepare(`UPDATE workers SET versionTold = ? WHERE user = ?`).run(before, user);
  }

  /**
   * Workers that closed their connection with `reason` (a clean stop) at or before `before` and
   * haven't been back since, whose owners aren't told about this stop yet. Revoked or unpaired
   * owners are left out. For the stopped-worker alert (#110).
   */
  stoppedUntold(reason: string, before: number): Array<{ user: string; since: number }> {
    return this.#db
      .prepare(
        `SELECT w.user, w.since FROM workers w JOIN allowed a ON a.user = w.user JOIN keys k ON k.user = w.user
         WHERE w.online = 0 AND w.closeReason = ? AND w.since <= ? AND (w.stoppedTold IS NULL OR w.stoppedTold <> w.since)`,
      )
      .all(reason, before) as never;
  }

  /**
   * Claims telling the person about the stop that started at `since`. False when that stop is over
   * (they're back, or stopped again), another sweep already claimed it, or they're no longer allowed
   * or paired (a revoke or unpair can land while an earlier DM in the same sweep is being sent).
   */
  markStoppedTold(user: string, since: number): boolean {
    const r = this.#db
      .prepare(
        `UPDATE workers SET stoppedTold = since WHERE user = ? AND online = 0 AND since = ? AND (stoppedTold IS NULL OR stoppedTold <> since)
           AND EXISTS (SELECT 1 FROM allowed a WHERE a.user = workers.user) AND EXISTS (SELECT 1 FROM keys k WHERE k.user = workers.user)`,
      )
      .run(user, since);
    return Number(r.changes) > 0;
  }

  /** Undoes markStoppedTold when its DM didn't go, so the next sweep tries again. */
  forgetStoppedTold(user: string): void {
    this.#db.prepare(`UPDATE workers SET stoppedTold = NULL WHERE user = ?`).run(user);
  }

  /**
   * Clears the mark when the worker is back. The mark it cleared (the person had been told it
   * stopped, so they're told it's back), or null. Cleared before the "back" DM, so two quick
   * reconnects can't both send it; put back with restoreStoppedTold if the DM didn't go.
   */
  clearStoppedTold(user: string): number | null {
    const row = this.#db.prepare(`SELECT stoppedTold FROM workers WHERE user = ?`).get(user) as { stoppedTold: number | null } | undefined;
    if (row?.stoppedTold == null) return null;
    this.#db.prepare(`UPDATE workers SET stoppedTold = NULL WHERE user = ?`).run(user);
    return row.stoppedTold;
  }

  /** Puts back the mark clearStoppedTold cleared when the "back" DM didn't go, so the next connect tells them. Not over a newer mark. */
  restoreStoppedTold(user: string, told: number): void {
    this.#db.prepare(`UPDATE workers SET stoppedTold = ? WHERE user = ? AND stoppedTold IS NULL`).run(told, user);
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
    /** When they were put on the list. */
    addedAt: number | null;
    paired: boolean;
    /** When their current machine was paired (a re-pair replaces it); null when none is. */
    pairedAt: number | null;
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
          `SELECT a.user, a.addedAt, k.keyHash IS NOT NULL AS paired, k.pairedAt, w.online, w.since, w.lastSeen, w.version, w.protocol, w.closeReason
         FROM allowed a LEFT JOIN keys k ON k.user = a.user LEFT JOIN workers w ON w.user = a.user ORDER BY a.addedAt`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({
      user: String(r.user),
      addedAt: (r.addedAt as number | null) ?? null,
      paired: !!r.paired,
      pairedAt: (r.pairedAt as number | null) ?? null,
      online: !!r.online,
      since: (r.since as number | null) ?? null,
      lastSeen: (r.lastSeen as number | null) ?? null,
      version: (r.version as string | null) ?? null,
      protocol: (r.protocol as number | null) ?? null,
      closeReason: (r.closeReason as string | null) ?? null,
    }));
  }

  // ---- Intake pauses ----------------------------------------------------------------------------

  /**
   * Holds back new requests in a channel, or everywhere ("*"). Runs already going carry on.
   * `until`: when it ends by itself (see expirePauses); without it, it holds until resumed.
   * Returns true when that scope was paused already (its reason and end are replaced).
   */
  pause(scope: string, reason: string | undefined, actor: string, until?: number): boolean {
    const replaced = !!this.#db.prepare(`SELECT 1 FROM pauses WHERE scope = ? AND (until IS NULL OR until > ?)`).get(scope, this.#now());
    this.#db
      .prepare(
        `INSERT INTO pauses (scope, reason, at, until) VALUES (?, ?, ?, ?) ON CONFLICT(scope) DO UPDATE SET reason = excluded.reason, at = excluded.at, until = excluded.until`,
      )
      .run(scope, reason ?? null, this.#now(), until ?? null);
    const ends = until === undefined ? undefined : `until ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    this.audit("pause", scope, actor, [reason, ends].filter(Boolean).join("; ") || undefined);
    return replaced;
  }

  /**
   * Ends the pauses whose time is up: deletes them and audits each as a `resume` by "expired".
   * Returns the scopes it ended. The running relay calls it on its sweep; until then, pausedFor
   * and pauses() already leave them out.
   */
  expirePauses(): string[] {
    // One statement, so a pause renewed meanwhile (`relay pause` runs in another process) can't be
    // deleted as if it had expired: only rows still past their end go.
    const ended = (
      this.#db.prepare(`DELETE FROM pauses WHERE until IS NOT NULL AND until <= ? RETURNING scope`).all(this.#now()) as Array<{ scope: string }>
    ).map((r) => r.scope);
    for (const scope of ended) this.audit("resume", scope, "expired");
    return ended;
  }

  /** Returns false when it wasn't paused (an expired pause counts as not paused). */
  resume(scope: string, actor: string): boolean {
    const had = Number(this.#db.prepare(`DELETE FROM pauses WHERE scope = ? AND (until IS NULL OR until > ?)`).run(scope, this.#now()).changes) > 0;
    if (had) this.audit("resume", scope, actor);
    return had;
  }

  /**
   * The pause covering a channel (its own, or everywhere), if any. One past its end doesn't count
   * (filtered before the channel's own is preferred, so an expired channel pause can't hide a live
   * pause everywhere).
   */
  pausedFor(channel: string): { scope: string; reason: string | null; until: number | null } | undefined {
    return this.#db
      .prepare(`SELECT scope, reason, until FROM pauses WHERE (scope = ? OR scope = '*') AND (until IS NULL OR until > ?) ORDER BY scope = '*' LIMIT 1`)
      .get(channel, this.#now()) as never;
  }

  /** The pauses in force, oldest first. `until`: when one ends by itself, or null (until resumed). */
  pauses(): Array<{ scope: string; reason: string | null; at: number; until: number | null }> {
    return this.#db.prepare(`SELECT scope, reason, at, until FROM pauses WHERE until IS NULL OR until > ? ORDER BY at`).all(this.#now()) as never;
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

  /**
   * Drops the person's key and cancels their open invites. Returns true if they had a key. With no
   * key it changes nothing (an invited-but-unpaired person keeps their invite: cancelInvites is for that).
   */
  unpair(user: string): boolean {
    if (Number(this.#db.prepare(`DELETE FROM keys WHERE user = ?`).run(user).changes) === 0) return false;
    // Their worker's reports go too: nothing of theirs is shown once they've no paired machine.
    this.#db.prepare(`DELETE FROM runs WHERE owner = ?`).run(user);
    this.#db.prepare(`DELETE FROM widget_tokens WHERE owner = ?`).run(user);
    // An unused invite would pair a machine as them again, so it goes too.
    this.#db.prepare(`DELETE FROM invites WHERE user = ?`).run(user);
    return true;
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
   * `keyHash`, when given, must be the key the code was shown for. Refused when they're no longer
   * allowed, checked here too (the caller checks first) since a revoke can land in between.
   */
  redeem(code: string, user: string, keyHash?: string): RedeemResult {
    // One transaction, checks included: a revoke from the command line can't land between the checks
    // and the writes, and a failure part way (say, after the old key is dropped) mustn't burn the
    // code and leave the person with no key at all.
    return this.transaction((): RedeemResult => {
      const peek = this.peekCode(code);
      if (!peek.ok) return peek;
      if (keyHash !== undefined && peek.keyHash !== keyHash) return { ok: false, reason: "unknown" };
      if (!this.isAllowed(user)) return { ok: false, reason: "not allowed" };
      // Read before the old key is dropped: it says whether a machine paired before is being
      // replaced, whether or not that machine is online now.
      const replaced = this.#hasOtherKey(user, peek.keyHash);
      this.#db.prepare(`UPDATE codes SET used = 1 WHERE code = ?`).run(code);
      // A key belongs to one person: drop it from anyone else, then (re)link it to this person.
      this.#db.prepare(`DELETE FROM keys WHERE keyHash = ? OR user = ?`).run(peek.keyHash, user);
      this.#db.prepare(`INSERT INTO keys (user, keyHash, pairedAt) VALUES (?, ?, ?)`).run(user, peek.keyHash, this.#now());
      // They're paired now: an invite still open would pair another machine as them.
      this.#db.prepare(`DELETE FROM invites WHERE user = ?`).run(user);
      return { ok: true, keyHash: peek.keyHash, replaced };
    });
  }

  /**
   * A new invite for an allowed person: a one-use token. Their other unused invites stay valid (a
   * second click or a resend mustn't break a link they already have) until one of them is used.
   * The token itself is returned once, to send to them; only its hash is kept, with who issued it
   * (`actor`: "admin" for the command line, "admin page", or a Slack ID).
   */
  createInvite(user: string, actor: string): { token: string; expiresAt: number } {
    const now = this.#now();
    this.#db.prepare(`DELETE FROM invites WHERE expiresAt < ?`).run(now);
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
    // One transaction, checks included, as in redeem: a revoke can't land between the checks and the
    // writes, and a failure leaves the invite usable.
    return this.transaction((): InviteRedeemResult => {
      const row = this.#db.prepare(`SELECT user, expiresAt, used, actor FROM invites WHERE tokenHash = ?`).get(hashKey(token)) as
        | { user: string; expiresAt: number; used: number; actor: string | null }
        | undefined;
      if (!row) return { ok: false, reason: "unknown" };
      if (row.used) return { ok: false, reason: "used" };
      if (row.expiresAt < this.#now()) return { ok: false, reason: "expired" };
      if (!this.isAllowed(row.user)) return { ok: false, reason: "not allowed" };
      const replaced = this.#hasOtherKey(row.user, keyHash);
      this.#db.prepare(`UPDATE invites SET used = 1 WHERE tokenHash = ?`).run(hashKey(token));
      // Their other invites go: once paired, one still open would pair another machine as them. This
      // one stays, marked used, so trying it again is refused as "used".
      this.#db.prepare(`DELETE FROM invites WHERE user = ? AND tokenHash != ?`).run(row.user, hashKey(token));
      this.#db.prepare(`DELETE FROM keys WHERE keyHash = ? OR user = ?`).run(keyHash, row.user);
      this.#db.prepare(`INSERT INTO keys (user, keyHash, pairedAt) VALUES (?, ?, ?)`).run(row.user, keyHash, this.#now());
      return { ok: true, user: row.user, actor: row.actor ?? null, replaced };
    });
  }

  /** Unused, unexpired invites (who for, when each expires, who issued it), soonest to expire first. Never the tokens. */
  pendingInvites(): Array<{ user: string; expiresAt: number; actor: string | null }> {
    return this.#db.prepare(`SELECT user, expiresAt, actor FROM invites WHERE used = 0 AND expiresAt >= ? ORDER BY expiresAt`).all(this.#now()) as never;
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
