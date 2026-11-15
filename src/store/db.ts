import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChannelKind } from "../agent/prompt.ts";
import type { Tier } from "../agent/tiers.ts";

export type RequestStatus = "queued" | "running" | "done" | "needs_input" | "failed";

/** One Slack thread = one request = one T3 thread, across all its follow-up turns. */
export interface RequestRow {
  id: string;
  channel: string;
  threadTs: string;
  requesterId: string;
  requesterName: string;
  channelKind: ChannelKind;
  channelName: string | null;
  permalink: string | null;
  status: RequestStatus;
  t3ThreadId: string | null;
  statusMsgTs: string | null;
  /** Prompt waiting to be sent when the request leaves the queue. */
  pendingPrompt: string | null;
  /** Last prompt sent, for `retry`. */
  lastPrompt: string | null;
  /** T3 latestRunId before the current turn; a different id marks a new run. */
  baselineRunId: string | null;
  /** Turns sent to T3 that haven't produced a result yet. */
  pendingTurns: number;
  turnStartedAt: number | null;
  lastHeartbeatAt: number | null;
  pollFailures: number;
  waitingNotified: number;
  /** Status line to post if the run turns out to be slow (quick answers skip it). */
  pendingStatus: string | null;
  /** What was asked (the first turn's messages), for conversation history. */
  requestText: string | null;
  /** Short summary of the latest answer, for conversation history. */
  replySummary: string | null;
  /** Model tier the current T3 thread runs at (chat | answer | agentic | code). */
  tier: Tier;
  /** 1 when the request was a top-level message (so a short answer may be posted inline). */
  topLevel: number;
  /** Finished turns so far. */
  turns: number;
  /** ts of an inline answer; thread replies under it belong to this request too. */
  aliasTs: string | null;
  /** JSON: the chat's last messages before the request (kept so a tier hand-off can pass them on). */
  recentChat: string | null;
  /** Why the current tier was chosen (classifier match, escalation, follow-up). */
  tierReason: string | null;
  /** Pull request opened for this conversation, and its last known state (OPEN, MERGED, CLOSED). */
  prUrl: string | null;
  prState: string | null;
  prCheckedAt: number | null;
  /** Set when an agentic/code turn ended without a result (unfinished); Cookie keeps watching. */
  interimAt: number | null;
  /** Nudges sent to an unfinished turn. */
  nudges: number;
  /** Text of the live status line, to avoid re-posting the same thing. */
  lastStatusText: string | null;
  /** When the latest draft change was shared (no PR yet), what it is, and whether Cookie followed up. */
  draftAt: number | null;
  draftLabel: string | null;
  draftNudged: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

const COLUMNS: Array<[keyof RequestRow, string]> = [
  ["id", "TEXT PRIMARY KEY"],
  ["channel", "TEXT NOT NULL"],
  ["threadTs", "TEXT NOT NULL"],
  ["requesterId", "TEXT NOT NULL"],
  ["requesterName", "TEXT NOT NULL"],
  ["channelKind", "TEXT NOT NULL"],
  ["channelName", "TEXT"],
  ["permalink", "TEXT"],
  ["status", "TEXT NOT NULL"],
  ["t3ThreadId", "TEXT"],
  ["statusMsgTs", "TEXT"],
  ["pendingPrompt", "TEXT"],
  ["lastPrompt", "TEXT"],
  ["baselineRunId", "TEXT"],
  ["pendingTurns", "INTEGER NOT NULL DEFAULT 0"],
  ["turnStartedAt", "INTEGER"],
  ["lastHeartbeatAt", "INTEGER"],
  ["pollFailures", "INTEGER NOT NULL DEFAULT 0"],
  ["waitingNotified", "INTEGER NOT NULL DEFAULT 0"],
  ["pendingStatus", "TEXT"],
  ["requestText", "TEXT"],
  ["replySummary", "TEXT"],
  ["tier", "TEXT NOT NULL DEFAULT 'code'"],
  ["topLevel", "INTEGER NOT NULL DEFAULT 0"],
  ["turns", "INTEGER NOT NULL DEFAULT 0"],
  ["aliasTs", "TEXT"],
  ["recentChat", "TEXT"],
  ["tierReason", "TEXT"],
  ["prUrl", "TEXT"],
  ["prState", "TEXT"],
  ["prCheckedAt", "INTEGER"],
  ["interimAt", "INTEGER"],
  ["nudges", "INTEGER NOT NULL DEFAULT 0"],
  ["lastStatusText", "TEXT"],
  ["draftAt", "INTEGER"],
  ["draftLabel", "TEXT"],
  ["draftNudged", "INTEGER NOT NULL DEFAULT 0"],
  ["error", "TEXT"],
  ["createdAt", "INTEGER NOT NULL"],
  ["updatedAt", "INTEGER NOT NULL"],
];

export interface TurnMetrics {
  requestId: string;
  turn: number;
  tier: string;
  tierReason?: string | null;
  provider?: string | null;
  model?: string | null;
  t3ThreadId?: string | null;
  t3RunId?: string | null;
  status?: string | null;
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  usageSource?: string | null;
  durationMs?: number | null;
  prUrl?: string | null;
}

export type NewRequest = Pick<
  RequestRow,
  "id" | "channel" | "threadTs" | "requesterId" | "requesterName" | "channelKind" | "channelName" | "permalink"
> &
  Partial<RequestRow>;

export class Store {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.#db = new DatabaseSync(file);
    this.#now = now;
    this.#db.exec(`PRAGMA journal_mode = WAL;`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS requests (${COLUMNS.map(([c, t]) => `${c} ${t}`).join(", ")});`);
    // Add columns introduced after a database was created.
    const existing = new Set(
      (this.#db.prepare(`PRAGMA table_info(requests)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const [c, t] of COLUMNS) if (!existing.has(c)) this.#db.exec(`ALTER TABLE requests ADD COLUMN ${c} ${t};`);
    this.#db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS requests_thread ON requests(channel, threadTs);`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS channels (channel TEXT PRIMARY KEY, listen INTEGER NOT NULL DEFAULT 0);`);
    // One row per agent turn: what ran, why, and what it cost. Everything else is derived later.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS turn_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requestId TEXT NOT NULL, turn INTEGER NOT NULL, tier TEXT NOT NULL, tierReason TEXT,
      provider TEXT, model TEXT, t3ThreadId TEXT, t3RunId TEXT,
      status TEXT, inputTokens INTEGER, cacheReadTokens INTEGER, cacheWriteTokens INTEGER,
      outputTokens INTEGER, reasoningTokens INTEGER, usageSource TEXT,
      durationMs INTEGER, prUrl TEXT, createdAt INTEGER NOT NULL);`);
    // Long-lived facts about people, keyed by Slack user ID (names aren't unique).
    this.#db.exec(`CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId TEXT NOT NULL, userName TEXT NOT NULL, fact TEXT NOT NULL,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      UNIQUE(userId, fact));`);
  }

  recordTurn(m: TurnMetrics): void {
    const cols = Object.keys(m) as Array<keyof TurnMetrics>;
    this.#db
      .prepare(`INSERT INTO turn_metrics (${cols.join(", ")}, createdAt) VALUES (${cols.map(() => "?").join(", ")}, ?)`)
      .run(...cols.map((c) => (m[c] ?? null) as string | number | null), this.#now());
  }

  turnMetrics(requestId: string): Array<TurnMetrics & { createdAt: number }> {
    return this.#db.prepare(`SELECT * FROM turn_metrics WHERE requestId = ? ORDER BY id`).all(requestId) as never;
  }

  /** Durations of finished turns at a tier (most recent first), for time estimates. */
  recentTurnDurations(tier: string, limit = 10): Array<{ requestId: string; turn: number; durationMs: number; status: string | null }> {
    return this.#db
      .prepare(
        `SELECT requestId, turn, durationMs, status FROM turn_metrics WHERE tier = ? AND durationMs IS NOT NULL ORDER BY id DESC LIMIT ?`,
      )
      .all(tier, limit) as never;
  }

  /** What Cookie remembers about a person (by Slack ID), oldest first. */
  memoriesFor(userId: string, limit = 20): Array<{ id: number; fact: string }> {
    return this.#db
      .prepare(`SELECT id, fact FROM memories WHERE userId = ? ORDER BY updatedAt DESC, id DESC LIMIT ?`)
      .all(userId, limit)
      .reverse() as never;
  }

  remember(userId: string, userName: string, fact: string): void {
    const now = this.#now();
    this.#db
      .prepare(
        `INSERT INTO memories (userId, userName, fact, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(userId, fact) DO UPDATE SET updatedAt = excluded.updatedAt, userName = excluded.userName`,
      )
      .run(userId, userName, fact.trim(), now, now);
  }

  /** Removes facts about a person that contain the given text (case-insensitive). */
  forget(userId: string, text: string): number {
    const r = this.#db
      .prepare(`DELETE FROM memories WHERE userId = ? AND lower(fact) LIKE ?`)
      .run(userId, `%${text.trim().toLowerCase()}%`);
    return Number(r.changes);
  }

  /** Draft changes shared before `beforeMs` with no PR and no follow-up yet. */
  draftsDue(beforeMs: number): RequestRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM requests WHERE draftAt IS NOT NULL AND draftAt <= ? AND draftNudged = 0 AND prUrl IS NULL
         AND status IN ('done', 'needs_input')`,
      )
      .all(beforeMs) as unknown as RequestRow[];
  }

  /** Requests with an open PR that Cookie should keep an eye on. */
  openPrRequests(): RequestRow[] {
    return this.#db
      .prepare(`SELECT * FROM requests WHERE prUrl IS NOT NULL AND (prState IS NULL OR prState = 'OPEN')`)
      .all() as unknown as RequestRow[];
  }

  /** Channels in "listen" mode: Cookie answers every top-level message there, no tag needed. */
  isListening(channel: string): boolean {
    const r = this.#db.prepare(`SELECT listen FROM channels WHERE channel = ?`).get(channel) as { listen: number } | undefined;
    return r?.listen === 1;
  }

  setListening(channel: string, listen: boolean): void {
    this.#db
      .prepare(`INSERT INTO channels (channel, listen) VALUES (?, ?) ON CONFLICT(channel) DO UPDATE SET listen = excluded.listen`)
      .run(channel, listen ? 1 : 0);
  }

  create(input: NewRequest): RequestRow {
    const now = this.#now();
    const row: RequestRow = {
      status: "queued",
      t3ThreadId: null,
      statusMsgTs: null,
      pendingPrompt: null,
      lastPrompt: null,
      baselineRunId: null,
      pendingTurns: 0,
      turnStartedAt: null,
      lastHeartbeatAt: null,
      pollFailures: 0,
      waitingNotified: 0,
      pendingStatus: null,
      requestText: null,
      replySummary: null,
      tier: "code",
      topLevel: 0,
      turns: 0,
      aliasTs: null,
      recentChat: null,
      tierReason: null,
      prUrl: null,
      prState: null,
      prCheckedAt: null,
      interimAt: null,
      nudges: 0,
      lastStatusText: null,
      draftAt: null,
      draftLabel: null,
      draftNudged: 0,
      error: null,
      createdAt: now,
      updatedAt: now,
      ...input,
    };
    const cols = COLUMNS.map(([c]) => c);
    this.#db
      .prepare(`INSERT INTO requests (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...cols.map((c) => row[c] as string | number | null));
    return row;
  }

  get(id: string): RequestRow | undefined {
    return this.#db.prepare(`SELECT * FROM requests WHERE id = ?`).get(id) as RequestRow | undefined;
  }

  /** The request a Slack thread belongs to: started there, or answered inline with that message. */
  findByThread(channel: string, threadTs: string): RequestRow | undefined {
    return this.#db
      .prepare(`SELECT * FROM requests WHERE channel = ? AND (threadTs = ? OR aliasTs = ?) ORDER BY threadTs = ? DESC LIMIT 1`)
      .get(channel, threadTs, threadTs, threadTs) as RequestRow | undefined;
  }

  update(id: string, patch: Partial<Omit<RequestRow, "id" | "createdAt">>): RequestRow {
    const entries = Object.entries({ ...patch, updatedAt: this.#now() });
    this.#db
      .prepare(`UPDATE requests SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`)
      .run(...entries.map(([, v]) => (v ?? null) as string | number | null), id);
    const row = this.get(id);
    if (!row) throw new Error(`request ${id} not found`);
    return row;
  }

  listByStatus(...statuses: RequestStatus[]): RequestRow[] {
    return this.#db
      .prepare(`SELECT * FROM requests WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY updatedAt ASC`)
      .all(...statuses) as unknown as RequestRow[];
  }

  /**
   * Earlier finished conversations with this person in this same channel or DM, oldest first.
   * Limited to one channel so nothing said in a DM leaks into a channel, or between channels.
   */
  recentConversations(requesterId: string, channel: string, excludeId: string, limit = 5, sinceMs = 7 * 86_400_000) {
    const rows = this.#db
      .prepare(
        `SELECT id, requestText, replySummary, createdAt FROM requests
         WHERE requesterId = ? AND channel = ? AND id != ? AND requestText IS NOT NULL AND createdAt >= ?
         ORDER BY createdAt DESC LIMIT ?`,
      )
      .all(requesterId, channel, excludeId, this.#now() - sinceMs, limit) as Array<
      Pick<RequestRow, "id" | "requestText" | "replySummary" | "createdAt">
    >;
    return rows.reverse();
  }

  /** When Cookie last finished answering this person in this channel, if ever. */
  lastAnsweredAt(requesterId: string, channel: string): number | undefined {
    const r = this.#db
      .prepare(
        `SELECT MAX(updatedAt) AS t FROM requests
         WHERE requesterId = ? AND channel = ? AND turns > 0 AND status IN ('done', 'needs_input')`,
      )
      .get(requesterId, channel) as { t: number | null };
    return r.t ?? undefined;
  }

  /** This person's request currently being worked on in this channel, if any. */
  runningFor(requesterId: string, channel: string): RequestRow | undefined {
    return this.#db
      .prepare(`SELECT * FROM requests WHERE requesterId = ? AND channel = ? AND status IN ('running','queued') ORDER BY updatedAt DESC LIMIT 1`)
      .get(requesterId, channel) as RequestRow | undefined;
  }

  countRunning(): number {
    const r = this.#db.prepare(`SELECT COUNT(*) AS n FROM requests WHERE status = 'running'`).get() as { n: number };
    return r.n;
  }

  close(): void {
    this.#db.close();
  }
}
