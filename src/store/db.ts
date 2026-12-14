import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChannelKind } from "../agent/prompt.ts";
import { MAX_RUN_REPORTS, type RunReport } from "../shared/protocol.ts";

/** How long the worker remembers its own posts (Store.recordOwnPost). */
const OWN_POST_DAYS = 90;

export type RequestStatus = "queued" | "running" | "done" | "needs_input" | "failed";

/**
 * One request = one T3 thread, across all its follow-up turns: a Slack thread, or in a 1:1 DM a
 * conversation of top-level messages close together (see recentDm).
 */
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
  /** 1 when the request was a top-level message (so a short answer may be posted inline). */
  topLevel: number;
  /** 1 when the requester was the only person in the channel (bots aside): replies follow the DM rules. */
  solo: number;
  /** Finished turns so far. */
  turns: number;
  /** ts of an inline answer; thread replies under it belong to this request too. */
  aliasTs: string | null;
  /**
   * DM conversations: the owner's latest top-level message that joined this request (a new DM
   * soon after the bot's last reply continues the same agent thread). Replies for the current
   * turn go there.
   */
  chatTs: string | null;
  /**
   * The failure message whose 🔁 Retry is still on screen, and the failure it reported, so a retry
   * from anywhere (the button, the Home tab, a typed `retry`) can take that button off.
   */
  failureTs: string | null;
  failureKind: string | null;
  /** When the bot last said "still on this, reply stop to stop it" (once per turn). */
  longNoticeAt: number | null;
  /** This turn's progress notes for the status timeline, as JSON: { turn: turnStartedAt, items: string[] }. */
  steps: string | null;
  /** Pull request opened for this conversation, and its last known state (OPEN, MERGED, CLOSED). */
  prUrl: string | null;
  prState: string | null;
  prCheckedAt: number | null;
  /** Set when an agentic/code turn ended without a result (unfinished); the bot keeps watching. */
  interimAt: number | null;
  /** Nudges sent to an unfinished turn. */
  nudges: number;
  /** When a follow-up was last sent to the agent mid-turn (the "folded into one run" wait counts from it). */
  followUpAt: number | null;
  /** Text of the live status line, to avoid re-posting the same thing. */
  lastStatusText: string | null;
  /** When the latest draft change was shared (no PR yet), what it is, and whether the bot followed up. */
  draftAt: number | null;
  draftLabel: string | null;
  draftNudged: number;
  /** Jira jobs (docs/JIRA.md): the ticket, and whether it's a build or a test job. */
  jiraKey: string | null;
  jiraMode: string | null;
  /** The `jira` CLI profile (so the site) the ticket is on: one key can exist on two sites. */
  jiraProfile: string | null;
  /** A test job's latest verdict ("pass" / "fail" / "blocked"), and 1 once the owner signed it off. */
  jiraQa: string | null;
  jiraSigned: number;
  /** 1 while the current turn's reply should also go on the ticket (a Jira turn, or an answer to questions). */
  jiraPost: number;
  /** 1 once the owner said `new` in the DM: a new top-level message there starts a fresh agent thread. */
  sessionClosed: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  /** When the status last changed (null on rows the migration couldn't date). */
  statusAt: number | null;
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
  ["topLevel", "INTEGER NOT NULL DEFAULT 0"],
  ["turns", "INTEGER NOT NULL DEFAULT 0"],
  ["aliasTs", "TEXT"],
  ["chatTs", "TEXT"],
  ["failureTs", "TEXT"],
  ["failureKind", "TEXT"],
  ["longNoticeAt", "INTEGER"],
  ["steps", "TEXT"],
  ["prUrl", "TEXT"],
  ["prState", "TEXT"],
  ["prCheckedAt", "INTEGER"],
  ["interimAt", "INTEGER"],
  ["nudges", "INTEGER NOT NULL DEFAULT 0"],
  ["followUpAt", "INTEGER"],
  ["lastStatusText", "TEXT"],
  ["draftAt", "INTEGER"],
  ["draftLabel", "TEXT"],
  ["draftNudged", "INTEGER NOT NULL DEFAULT 0"],
  ["jiraKey", "TEXT"],
  ["jiraMode", "TEXT"],
  ["jiraProfile", "TEXT"],
  ["jiraQa", "TEXT"],
  ["jiraSigned", "INTEGER NOT NULL DEFAULT 0"],
  ["jiraPost", "INTEGER NOT NULL DEFAULT 0"],
  ["error", "TEXT"],
  ["solo", "INTEGER NOT NULL DEFAULT 0"],
  ["sessionClosed", "INTEGER NOT NULL DEFAULT 0"],
  ["createdAt", "INTEGER NOT NULL"],
  ["updatedAt", "INTEGER NOT NULL"],
  ["statusAt", "INTEGER"],
];

export interface TurnMetrics {
  requestId: string;
  turn: number;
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

/** The columns the Home tab reads (see Store.homeRows). */
export type HomeRow = Pick<
  RequestRow,
  "id" | "status" | "channelKind" | "channelName" | "permalink" | "prUrl" | "error" | "turns" | "turnStartedAt" | "updatedAt" | "requestText"
>;

export type NewRequest = Pick<RequestRow, "id" | "channel" | "threadTs" | "requesterId" | "requesterName" | "channelKind" | "channelName" | "permalink"> &
  Partial<RequestRow>;

/** One `jira` CLI profile's view of the store (Store.jira): its jobs, handled events and state. */
export interface JiraStore {
  profile: string;
  jiraSeen(id: string): boolean;
  markJiraSeen(id: string): void;
  jiraState(key: string): string | undefined;
  setJiraState(key: string, value: string): void;
  /** A ticket's job of this mode, or (no mode) its most recent job. */
  findByJira(key: string, mode?: string): RequestRow | undefined;
  /** A ticket's jobs, newest first. */
  jiraJobs(key: string): RequestRow[];
  /** All this profile's Jira jobs, newest first. */
  jiraRequests(): RequestRow[];
}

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
    const existing = new Set((this.#db.prepare(`PRAGMA table_info(requests)`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const [c, t] of COLUMNS) if (!existing.has(c)) this.#db.exec(`ALTER TABLE requests ADD COLUMN ${c} ${t};`);
    // Rows from before statusAt: their last turn's end is the closest record of their last change of
    // status (updatedAt isn't: a PR check bumps it every few minutes).
    if (!existing.has("statusAt") && existing.size)
      this.#db.exec(`UPDATE requests SET statusAt = COALESCE(lastHeartbeatAt, turnStartedAt, updatedAt) WHERE statusAt IS NULL;`);
    this.#db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS requests_thread ON requests(channel, threadTs);`);
    // One row per agent turn: what ran, why, and what it cost. Everything else is derived later.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS turn_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requestId TEXT NOT NULL, turn INTEGER NOT NULL,
      provider TEXT, model TEXT, t3ThreadId TEXT, t3RunId TEXT,
      status TEXT, inputTokens INTEGER, cacheReadTokens INTEGER, cacheWriteTokens INTEGER,
      outputTokens INTEGER, reasoningTokens INTEGER, usageSource TEXT,
      durationMs INTEGER, prUrl TEXT, createdAt INTEGER NOT NULL);`);
    // Jira, per `jira` CLI profile (one site each): events already handled (changelog entries,
    // comments, and the worker's own comments), and small bits of state (where polling got to, moves
    // it made, unfollowed tickets). Before v0.30 there was one profile and no profile column: those
    // rows stay in `jira_seen` / `jira_state` until `migrateJira` moves them over.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS jira_profile_seen (profile TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (profile, id));`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS jira_profile_state (profile TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (profile, key));`);
    // Relay requests already saved or handled, by the relay's request id: one resent because its
    // acknowledgement was lost (e.g. the worker restarted) is acknowledged, not handled again.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS relay_requests (id TEXT PRIMARY KEY, at INTEGER NOT NULL);`);
    // Messages this worker posted itself, so "my last reply" in a thread is found by ts, not by a
    // name anyone's webhook could show.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS own_posts (channel TEXT NOT NULL, ts TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (channel, ts));`);
  }

  /** Remembers a message this worker posted, for 90 days. */
  recordOwnPost(channel: string, ts: string): void {
    const now = this.#now();
    this.#db.prepare(`INSERT OR IGNORE INTO own_posts (channel, ts, at) VALUES (?, ?, ?)`).run(channel, ts, now);
    this.#db.prepare(`DELETE FROM own_posts WHERE at < ?`).run(now - OWN_POST_DAYS * 24 * 3600_000);
  }

  /** Which of these messages in `channel` this worker posted itself. */
  ownPosts(channel: string, ts: string[]): Set<string> {
    const found = new Set<string>();
    const q = this.#db.prepare(`SELECT 1 FROM own_posts WHERE channel = ? AND ts = ?`);
    for (const t of ts) if (q.get(channel, t)) found.add(t);
    return found;
  }

  relayRequestSeen(id: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM relay_requests WHERE id = ?`).get(id);
  }

  /** Remembers a relay request id for a week (the relay only ever resends within minutes). */
  markRelayRequest(id: string): void {
    const now = this.#now();
    this.#db.prepare(`INSERT OR IGNORE INTO relay_requests (id, at) VALUES (?, ?)`).run(id, now);
    this.#db.prepare(`DELETE FROM relay_requests WHERE at < ?`).run(now - 7 * 24 * 3600_000);
  }

  /** One profile's Jira jobs and state: every lookup is kept to that profile (that site). */
  jira(profile: string): JiraStore {
    const db = this.#db;
    const now = this.#now;
    return {
      profile,
      jiraSeen: (id) => !!db.prepare(`SELECT 1 FROM jira_profile_seen WHERE profile = ? AND id = ?`).get(profile, id),
      markJiraSeen: (id) => void db.prepare(`INSERT OR IGNORE INTO jira_profile_seen (profile, id, at) VALUES (?, ?, ?)`).run(profile, id, now()),
      jiraState: (key) =>
        (db.prepare(`SELECT value FROM jira_profile_state WHERE profile = ? AND key = ?`).get(profile, key) as { value: string } | undefined)?.value,
      setJiraState: (key, value) =>
        void db
          .prepare(`INSERT INTO jira_profile_state (profile, key, value) VALUES (?, ?, ?) ON CONFLICT(profile, key) DO UPDATE SET value = excluded.value`)
          .run(profile, key, value),
      findByJira: (key, mode) =>
        (mode
          ? db.prepare(`SELECT * FROM requests WHERE jiraProfile = ? AND jiraKey = ? AND jiraMode = ? ORDER BY createdAt DESC LIMIT 1`).get(profile, key, mode)
          : db.prepare(`SELECT * FROM requests WHERE jiraProfile = ? AND jiraKey = ? ORDER BY updatedAt DESC LIMIT 1`).get(profile, key)) as
          | RequestRow
          | undefined,
      jiraJobs: (key) =>
        db.prepare(`SELECT * FROM requests WHERE jiraProfile = ? AND jiraKey = ? ORDER BY updatedAt DESC`).all(profile, key) as unknown as RequestRow[],
      jiraRequests: () =>
        db.prepare(`SELECT * FROM requests WHERE jiraProfile = ? AND jiraKey IS NOT NULL ORDER BY updatedAt DESC`).all(profile) as unknown as RequestRow[],
    };
  }

  /** Jira jobs and state from before v0.30 that no profile has yet (see migrateJira). */
  jiraUnmigrated(): { jobs: number; state: number } {
    const has = (t: string) => !!this.#db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t);
    const count = (sql: string) => (this.#db.prepare(sql).get() as { n: number }).n;
    return {
      jobs: count(`SELECT COUNT(*) AS n FROM requests WHERE jiraKey IS NOT NULL AND jiraProfile IS NULL`),
      state: (has("jira_seen") ? count(`SELECT COUNT(*) AS n FROM jira_seen`) : 0) + (has("jira_state") ? count(`SELECT COUNT(*) AS n FROM jira_state`) : 0),
    };
  }

  /**
   * Gives Jira jobs and state from before v0.30 (one profile, no profile column) to `profile`, the
   * one that was configured then: jobs, handled events and state (the poll cursor included) all move
   * together, in one transaction, so nothing is handled twice. Nothing is dropped until it's copied.
   * Running it again does nothing. Returns how many jobs it moved.
   */
  migrateJira(profile: string): number {
    const has = (t: string) => !!this.#db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const jobs = Number(this.#db.prepare(`UPDATE requests SET jiraProfile = ? WHERE jiraKey IS NOT NULL AND jiraProfile IS NULL`).run(profile).changes);
      if (has("jira_seen")) {
        this.#db.prepare(`INSERT OR IGNORE INTO jira_profile_seen (profile, id, at) SELECT ?, id, at FROM jira_seen`).run(profile);
        this.#db.exec(`DROP TABLE jira_seen`);
      }
      if (has("jira_state")) {
        this.#db.prepare(`INSERT OR IGNORE INTO jira_profile_state (profile, key, value) SELECT ?, key, value FROM jira_state`).run(profile);
        this.#db.exec(`DROP TABLE jira_state`);
      }
      this.#db.exec("COMMIT");
      return jobs;
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  recordTurn(m: TurnMetrics): void {
    const cols = Object.keys(m) as Array<keyof TurnMetrics>;
    this.#db
      .prepare(`INSERT INTO turn_metrics (${cols.join(", ")}, createdAt) VALUES (${cols.map(() => "?").join(", ")}, ?)`)
      .run(...cols.map((c) => (m[c] ?? null) as string | number | null), this.#now());
  }

  /**
   * Turns since `sinceMs`, by model: how many, total time, and tokens where they were measured.
   * `unmeasured` counts turns with no token figures (unknown, not zero).
   */
  usageSince(
    sinceMs: number,
  ): Array<{ model: string; turns: number; durationMs: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; unmeasured: number }> {
    return this.#db
      .prepare(
        `SELECT COALESCE(model, 'unknown model') AS model, COUNT(*) AS turns, COALESCE(SUM(durationMs), 0) AS durationMs,
                COALESCE(SUM(inputTokens), 0) AS inputTokens, COALESCE(SUM(outputTokens), 0) AS outputTokens,
                COALESCE(SUM(cacheReadTokens), 0) AS cacheReadTokens,
                SUM(CASE WHEN inputTokens IS NULL AND outputTokens IS NULL THEN 1 ELSE 0 END) AS unmeasured
         FROM turn_metrics WHERE createdAt >= ? GROUP BY COALESCE(model, 'unknown model') ORDER BY turns DESC`,
      )
      .all(sinceMs) as never;
  }

  /** Metrics rows for one request, oldest first (for inspection and tests). */
  turnMetrics(requestId: string): Array<TurnMetrics & { createdAt: number }> {
    return this.#db.prepare(`SELECT * FROM turn_metrics WHERE requestId = ? ORDER BY id`).all(requestId) as never;
  }

  /** Draft changes shared before `beforeMs` with no PR and no follow-up yet. */
  draftsDue(beforeMs: number): RequestRow[] {
    return this.#db
      .prepare(
        // Not when the latest reply asked the owner something: that question is already waiting on them.
        `SELECT * FROM requests WHERE draftAt IS NOT NULL AND draftAt <= ? AND draftNudged = 0 AND prUrl IS NULL
         AND status = 'done'`,
      )
      .all(beforeMs) as unknown as RequestRow[];
  }

  /** Requests with an open PR that the bot should keep an eye on. */
  openPrRequests(): RequestRow[] {
    return this.#db.prepare(`SELECT * FROM requests WHERE prUrl IS NOT NULL AND (prState IS NULL OR prState = 'OPEN')`).all() as unknown as RequestRow[];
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
      topLevel: 0,
      solo: 0,
      turns: 0,
      aliasTs: null,
      chatTs: null,
      failureTs: null,
      failureKind: null,
      longNoticeAt: null,
      steps: null,
      prUrl: null,
      prState: null,
      prCheckedAt: null,
      interimAt: null,
      nudges: 0,
      followUpAt: null,
      lastStatusText: null,
      draftAt: null,
      draftLabel: null,
      draftNudged: 0,
      jiraKey: null,
      jiraMode: null,
      jiraProfile: null,
      jiraQa: null,
      jiraSigned: 0,
      jiraPost: 0,
      sessionClosed: 0,
      error: null,
      createdAt: now,
      updatedAt: now,
      statusAt: now,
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
      .prepare(`SELECT * FROM requests WHERE channel = ? AND (threadTs = ? OR aliasTs = ? OR chatTs = ?) ORDER BY threadTs = ? DESC LIMIT 1`)
      .get(channel, threadTs, threadTs, threadTs, threadTs) as RequestRow | undefined;
  }

  /**
   * The owner's latest request in a 1:1 DM, or a channel where they were the only person, active
   * since `sinceMs` (not failed), to continue as a conversation.
   */
  recentDm(requesterId: string, channel: string, sinceMs: number): RequestRow | undefined {
    return this.#db
      .prepare(
        `SELECT * FROM requests WHERE requesterId = ? AND channel = ? AND (channelKind = 'dm' OR solo = 1) AND status != 'failed'
         AND jiraKey IS NULL AND sessionClosed = 0 AND updatedAt >= ? ORDER BY updatedAt DESC LIMIT 1`,
      )
      .get(requesterId, channel, sinceMs) as RequestRow | undefined;
  }

  /**
   * Changes a request. Every write bumps updatedAt (Jira polling, the Home tab and DM continuation
   * rely on that, including the periodic PR check's writes); a change of status also sets statusAt,
   * which is what the admin page's "waiting for" shows.
   */
  update(id: string, patch: Partial<Omit<RequestRow, "id" | "createdAt">>): RequestRow {
    const now = this.#now();
    const newStatus = patch.status !== undefined && patch.status !== this.get(id)?.status;
    const entries = Object.entries({ ...patch, updatedAt: now, ...(newStatus ? { statusAt: now } : {}) });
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

  /** This person's request currently being worked on in this channel, if any. */
  runningFor(requesterId: string, channel: string): RequestRow | undefined {
    return this.#db
      .prepare(`SELECT * FROM requests WHERE requesterId = ? AND channel = ? AND status IN ('running','queued') ORDER BY updatedAt DESC LIMIT 1`)
      .get(requesterId, channel) as RequestRow | undefined;
  }

  /**
   * Conversations that aren't Jira jobs, changed since `sinceMs`, newest first: only what the Home
   * tab shows (no prompts), so publishing it stays cheap however long the history.
   */
  homeRows(sinceMs: number): HomeRow[] {
    return this.#db
      .prepare(
        `SELECT id, status, channelKind, channelName, permalink, prUrl, error, turns, turnStartedAt, updatedAt, substr(requestText, 1, 200) AS requestText
         FROM requests WHERE jiraKey IS NULL AND updatedAt >= ? ORDER BY updatedAt DESC LIMIT 200`,
      )
      .all(sinceMs) as unknown as HomeRow[];
  }

  /**
   * What the relay is told about this worker's requests (protocol revision 4): every live one, and
   * the ones that changed since `sinceMs`, newest first. Pointers and state only, no text.
   */
  runReports(sinceMs: number): RunReport[] {
    const rows = this.#db
      .prepare(
        `SELECT id, status, channel, channelKind, channelName, statusMsgTs, turnStartedAt, updatedAt, statusAt, turns, permalink, jiraKey FROM requests
         WHERE status IN ('queued','running','needs_input') OR updatedAt >= ? ORDER BY updatedAt DESC LIMIT ${MAX_RUN_REPORTS}`,
      )
      .all(sinceMs) as unknown as Array<
      Pick<
        RequestRow,
        | "id"
        | "status"
        | "channel"
        | "channelKind"
        | "channelName"
        | "statusMsgTs"
        | "turnStartedAt"
        | "updatedAt"
        | "statusAt"
        | "turns"
        | "permalink"
        | "jiraKey"
      >
    >;
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      source: r.jiraKey ? "jira" : "slack",
      channel: r.channel,
      updatedAt: r.updatedAt,
      ...(r.statusAt ? { statusAt: r.statusAt } : {}),
      turns: r.turns,
      ...(r.statusMsgTs && (r.status === "running" || r.status === "queued") ? { statusTs: r.statusMsgTs } : {}),
      ...(r.turnStartedAt ? { startedAt: r.turnStartedAt } : {}),
      ...(r.permalink ? { link: r.permalink } : {}),
      // A channel's name only: a DM's would be a person's.
      ...(r.channelName && (r.channelKind === "channel" || r.channelKind === "private_channel") ? { channelName: r.channelName } : {}),
    }));
  }

  /**
   * Forgets the text last written on each live status line, so the next poll writes it again. Used
   * after a reconnect: the relay may have changed the line meanwhile (on hold while offline).
   */
  forgetStatusText(): void {
    this.#db.prepare(`UPDATE requests SET lastStatusText = NULL WHERE status IN ('queued','running')`).run();
  }

  countRunning(): number {
    const r = this.#db.prepare(`SELECT COUNT(*) AS n FROM requests WHERE status = 'running'`).get() as { n: number };
    return r.n;
  }

  close(): void {
    this.#db.close();
  }
}
