import type { GhComment } from "./gh.ts";
// GitHub state, in its own tables of the worker's database. Kept out of the `requests` table on
// purpose: every write there bumps `updatedAt`, which DM continuation and queue order rely on.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** What the worker tracks for one conversation's pull request. */
export interface Watch {
  requestId: string;
  prUrl: string;
  /** 1 until the first snapshot: everything already on the PR then counts as seen (no backlog burst). */
  baseline: number;
  /** Review rounds used (turns with at least one major finding). */
  rounds: number;
  /** Turns for minor findings only. */
  polish: number;
  /** CI fix turns used. */
  ciFixes: number;
  /** Head commit a CI fix or rerun was last tried on, so the same failure isn't handled twice. */
  ciSha: string | null;
  /** On ciSha: 0 nothing tried, 1 failed jobs rerun (a rerun comes before a fix), 2 a fix turn ran. */
  ciRerun: number;
  /** When ciRerun last changed. */
  ciAt: number | null;
  paused: number;
  cardTs: string | null;
  cardText: string | null;
  /** The card's text, footer and buttons as last sent: an update is sent only when one changed. */
  cardKey: string | null;
  /** Head commit the owner was told is ready; null again after something new, so it's said once per PR until then. */
  readySha: string | null;
  /** The head commit, and when the worker first saw it (Ready waits from then, not the commit date). */
  headSha: string | null;
  headSeenAt: number | null;
  /**
   * Automatic review fixes stopped: "failed" (a review turn failed; waits for `retry` or `resume`) or
   * "rounds" (the round budget is used up; said once).
   */
  stuck: string | null;
  /**
   * What's been said about red CI, so it's said once: "ci" (the fix budget is used up), or for one head
   * commit "base:<sha>" (red on the base branch too), "infra:<sha>" (only cancelled or timed-out jobs)
   * or "nofix:<sha>" (a fix turn changed nothing or couldn't run). Kept apart from `stuck`, so neither
   * replaces the other.
   */
  ciStuck: string | null;
  /** Last known PR state, to notice changes. */
  state: string | null;
  /** The last automatic turn's summary (said when CI stays red after it). */
  note: string | null;
  /** The kind of the last automatic turn ("review" or "ci"). */
  lastAuto: string | null;
  /** The head commit right after a CI fix turn ended: only that commit skips the flaky-job rerun. */
  ciFixSha: string | null;
  /** 1 for the owner's own PR enrolled by a /cook on it (not opened in the conversation). */
  enrolled: number;
  updatedAt: number;
}

/** Why a turn started from GitHub, read when it ends. */
export interface Origin {
  requestId: string;
  /** review / ci: automatic, reported on the card. trigger: a /cook comment, answered on GitHub too. */
  kind: "review" | "ci" | "trigger";
  repo: string;
  number: number;
  /** The /cook comment (to reply in its review thread). */
  commentId: number | null;
  commentKind: "issue" | "review" | null;
  /** 1 once the owner wrote in the thread during an automatic turn: its reply is posted for them. */
  joined?: number;
  /** A review turn: the "seen" keys of what it was given, JSON (retried if the turn fails). */
  items?: string | null;
  /** A review turn: 1 when it used a review round (major findings), 0 when a polish turn. */
  major?: number;
  /** 1 for a review started because the owner's review was requested: its answer opens with a notice. */
  auto?: number;
  /** A trigger turn's "working on it" comment on GitHub, edited with progress and then the answer. */
  progressId?: number | null;
  progressKind?: "issue" | "review" | null;
  /** When that comment was last written (0: write the next update straight away). */
  progressAt?: number;
}

/**
 * A post waiting to go to GitHub (kept until it's delivered, so a GitHub hiccup doesn't lose it):
 * - finding: the agent's reply on an AI finding (`url`); its thread is looked up when sending, and
 *   resolved too when `outcome` is "fixed".
 * - reply: in the review thread of comment `commentId`.
 * - comment: on the issue or PR.
 * - review: a comment-only review with comments on lines; `body` is its JSON (a ReviewPayload).
 */
export interface OutboxItem {
  id: number;
  requestId: string;
  /** edit-issue / edit-review: replace the text of comment `commentId` (the "working on it" one). */
  kind: "finding" | "reply" | "comment" | "edit-issue" | "edit-review" | "review";
  repo: string;
  number: number;
  commentId: number | null;
  url: string | null;
  outcome: string | null;
  /** Ready to post: GitHub Markdown, masked, with the marker. */
  body: string;
  attempts: number;
  /** 1 once a finding's reply is posted (only its resolve is left to retry). */
  replied: number;
  /** Not tried again before this (backoff). */
  nextAt: number;
  createdAt: number;
}

/**
 * The latest turn GitHub was handed the end of (afterReply), per conversation: `runId` is that turn's
 * T3 run, `baseline` the conversation's baselineRunId while it ran, and `origin` why it started (its
 * origin is cleared then). Until the supervisor saves the turn's end, which moves baselineRunId on, a
 * worker that stops and restarts sees the same run again; this says it was already handled.
 */
export interface Answered {
  requestId: string;
  runId: string;
  baseline: string | null;
  origin: Origin;
}

/**
 * The open round of a /cook turn's questions, for its ✍️ Answer form. `seq` counts rounds, so a form
 * from an older round is refused. `message` is the Slack message holding the form, to take its
 * button off when the round closes.
 */
export interface Ask {
  seq: number;
  questions: string[];
  options: string[][];
  message?: { channel: string; ts: string; text: string };
}

/**
 * A PR reviewed automatically (its owner's review was requested), followed for new pushes: once its
 * head has moved and stayed put for a while, the same conversation reviews what changed.
 */
export interface Rereview {
  /** "owner/repo#12", lower case. */
  target: string;
  repo: string;
  number: number;
  /** The conversation that reviewed it, continued by each re-review. */
  requestId: string;
  /** The head commit last reviewed. */
  sha: string;
  /** A newer head commit waiting for the push to settle, and when it was first seen. */
  pendingSha: string | null;
  pendingAt: number | null;
  /** Re-reviews done so far (capped). */
  count: number;
}

export interface FindingOutcome {
  url: string;
  prUrl: string;
  bot: string;
  outcome: "fixed" | "pushed_back";
  reason: string | null;
}

const WATCH_DEFAULTS: Omit<Watch, "requestId" | "prUrl" | "updatedAt"> = {
  baseline: 0,
  rounds: 0,
  polish: 0,
  ciFixes: 0,
  ciSha: null,
  ciRerun: 0,
  ciAt: null,
  paused: 0,
  cardTs: null,
  cardText: null,
  cardKey: null,
  readySha: null,
  headSha: null,
  headSeenAt: null,
  stuck: null,
  ciStuck: null,
  state: null,
  note: null,
  lastAuto: null,
  ciFixSha: null,
  enrolled: 0,
};

export class GithubStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.#db = new DatabaseSync(file);
    this.#now = now;
    this.#db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`);
    this.#table(
      "gh_watch",
      `requestId TEXT PRIMARY KEY, prUrl TEXT NOT NULL, baseline INTEGER NOT NULL DEFAULT 0,
      rounds INTEGER NOT NULL DEFAULT 0, polish INTEGER NOT NULL DEFAULT 0, ciFixes INTEGER NOT NULL DEFAULT 0,
      ciSha TEXT, ciRerun INTEGER NOT NULL DEFAULT 0, ciAt INTEGER, paused INTEGER NOT NULL DEFAULT 0, cardTs TEXT, cardText TEXT, cardKey TEXT,
      readySha TEXT, headSha TEXT, headSeenAt INTEGER, stuck TEXT, state TEXT, note TEXT, lastAuto TEXT, ciFixSha TEXT, enrolled INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL DEFAULT 0, ciStuck TEXT`,
    );
    // CI's stuck values used to share `stuck`: moved to their own column (a no-op once done).
    this.#db.exec(`UPDATE gh_watch SET ciStuck = stuck, stuck = NULL WHERE stuck IS NOT NULL AND stuck NOT IN ('failed', 'rounds')`);
    // Things already handled, by source id: "finding:<id>", "review:<id>", "human:<id>", "comment:<id>".
    this.#table("gh_seen", `key TEXT PRIMARY KEY, at INTEGER NOT NULL`);
    this.#table(
      "gh_origin",
      `requestId TEXT PRIMARY KEY, kind TEXT NOT NULL, repo TEXT NOT NULL,
      number INTEGER NOT NULL, commentId INTEGER, commentKind TEXT, joined INTEGER NOT NULL DEFAULT 0, items TEXT, major INTEGER NOT NULL DEFAULT 0, auto INTEGER NOT NULL DEFAULT 0,
      progressId INTEGER, progressKind TEXT, progressAt INTEGER NOT NULL DEFAULT 0`,
    );
    // See Answered. `origin` is JSON.
    this.#table("gh_answered", `requestId TEXT PRIMARY KEY, runId TEXT NOT NULL, baseline TEXT, origin TEXT NOT NULL`);
    // Which conversation an issue or PR belongs to ("owner/repo#12"), so a later /cook there continues it.
    this.#table("gh_link", `target TEXT PRIMARY KEY, requestId TEXT NOT NULL`);
    // Read points. "feed": when the owner's activity feed was first read (no backlog before it).
    // Older per-repo rows ("owner/repo:issue") are left from before the feed and unused.
    this.#table("gh_cursor", `repo TEXT PRIMARY KEY, since TEXT NOT NULL`);
    // /cook comments waiting for their turn (the conversation was busy, or GitHub didn't answer),
    // kept so they're tried again even once they've dropped off the feed. JSON GhComment.
    this.#table("gh_pending", `key TEXT PRIMARY KEY, comment TEXT NOT NULL`);
    this.#table(
      "gh_outbox",
      `id INTEGER PRIMARY KEY AUTOINCREMENT, requestId TEXT NOT NULL,
      kind TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, commentId INTEGER, url TEXT, outcome TEXT,
      body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL,
      replied INTEGER NOT NULL DEFAULT 0, nextAt INTEGER NOT NULL DEFAULT 0`,
    );
    // Automatically reviewed PRs followed for new pushes (see Rereview).
    this.#table(
      "gh_rereview",
      `target TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, requestId TEXT NOT NULL,
      sha TEXT NOT NULL, pendingSha TEXT, pendingAt INTEGER, count INTEGER NOT NULL DEFAULT 0`,
    );
    // A /cook turn's open round of questions (see Ask). `asked` is JSON, null once the round is closed.
    this.#table("gh_ask", `requestId TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0, asked TEXT, message TEXT`);
    // What happened to each AI finding: kept for a later "which reviewer is worth it" count.
    this.#table(
      "gh_findings",
      `url TEXT PRIMARY KEY, prUrl TEXT NOT NULL, bot TEXT NOT NULL,
      outcome TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL`,
    );
  }

  /** Creates a table, and adds columns introduced after an existing database was made. */
  #table(name: string, columns: string): void {
    this.#db.exec(`CREATE TABLE IF NOT EXISTS ${name} (${columns});`);
    const existing = new Set((this.#db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const def of columns.split(",").map((d) => d.trim())) {
      const col = def.split(/\s+/)[0]!;
      if (!existing.has(col)) this.#db.exec(`ALTER TABLE ${name} ADD COLUMN ${def};`);
    }
  }

  watch(requestId: string): Watch | undefined {
    return this.#db.prepare(`SELECT * FROM gh_watch WHERE requestId = ?`).get(requestId) as Watch | undefined;
  }

  watches(): Watch[] {
    return this.#db.prepare(`SELECT * FROM gh_watch ORDER BY updatedAt`).all() as unknown as Watch[];
  }

  /** Starts watching a conversation's PR (or switches it to a new PR, starting over). */
  addWatch(requestId: string, prUrl: string, baseline: boolean): Watch {
    const row: Watch = { ...WATCH_DEFAULTS, requestId, prUrl, baseline: baseline ? 1 : 0, updatedAt: this.#now() };
    const cols = Object.keys(row) as Array<keyof Watch>;
    this.#db
      .prepare(`INSERT OR REPLACE INTO gh_watch (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...cols.map((c) => row[c] as string | number | null));
    return row;
  }

  updateWatch(requestId: string, patch: Partial<Omit<Watch, "requestId">>): Watch {
    const entries = Object.entries({ ...patch, updatedAt: this.#now() });
    this.#db
      .prepare(`UPDATE gh_watch SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE requestId = ?`)
      .run(...entries.map(([, v]) => (v ?? null) as string | number | null), requestId);
    return this.watch(requestId)!;
  }

  /** Stops watching a conversation's PR (its Slack thread can't be reached any more). */
  dropWatch(requestId: string): void {
    this.#db.prepare(`DELETE FROM gh_watch WHERE requestId = ?`).run(requestId);
  }

  unsee(...keys: string[]): void {
    const stmt = this.#db.prepare(`DELETE FROM gh_seen WHERE key = ?`);
    for (const k of keys) stmt.run(k);
  }

  seen(key: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM gh_seen WHERE key = ?`).get(key);
  }

  markSeen(...keys: string[]): void {
    const stmt = this.#db.prepare(`INSERT OR IGNORE INTO gh_seen (key, at) VALUES (?, ?)`);
    for (const k of keys) stmt.run(k, this.#now());
  }

  setOrigin(o: Origin): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO gh_origin (requestId, kind, repo, number, commentId, commentKind, joined, items, major, auto, progressId, progressKind, progressAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.requestId,
        o.kind,
        o.repo,
        o.number,
        o.commentId,
        o.commentKind,
        o.joined ?? 0,
        o.items ?? null,
        o.major ?? 0,
        o.auto ?? 0,
        o.progressId ?? null,
        o.progressKind ?? null,
        o.progressAt ?? 0,
      );
  }

  /** Records the "working on it" comment, or when it was last written. */
  setProgress(requestId: string, p: { progressId?: number; progressKind?: "issue" | "review"; progressAt: number }): void {
    if (p.progressId !== undefined) {
      this.#db
        .prepare(`UPDATE gh_origin SET progressId = ?, progressKind = ?, progressAt = ? WHERE requestId = ?`)
        .run(p.progressId, p.progressKind ?? "issue", p.progressAt, requestId);
    } else this.#db.prepare(`UPDATE gh_origin SET progressAt = ? WHERE requestId = ?`).run(p.progressAt, requestId);
  }

  joinOrigin(requestId: string): void {
    this.#db.prepare(`UPDATE gh_origin SET joined = 1 WHERE requestId = ?`).run(requestId);
  }

  origin(requestId: string): Origin | undefined {
    return this.#db.prepare(`SELECT * FROM gh_origin WHERE requestId = ?`).get(requestId) as Origin | undefined;
  }

  clearOrigin(requestId: string): void {
    this.#db.prepare(`DELETE FROM gh_origin WHERE requestId = ?`).run(requestId);
  }

  setAnswered(a: Answered): void {
    this.#db
      .prepare(`INSERT OR REPLACE INTO gh_answered (requestId, runId, baseline, origin) VALUES (?, ?, ?, ?)`)
      .run(a.requestId, a.runId, a.baseline, JSON.stringify(a.origin));
  }

  answered(requestId: string): Answered | undefined {
    const row = this.#db.prepare(`SELECT * FROM gh_answered WHERE requestId = ?`).get(requestId) as (Omit<Answered, "origin"> & { origin: string }) | undefined;
    return row && { ...row, origin: JSON.parse(row.origin) as Origin };
  }

  /** Opens a new round of questions (closing any earlier one) and returns its number. */
  openAsk(requestId: string, asked: { questions: string[]; options: string[][] }): number {
    const prev = this.#db.prepare(`SELECT seq FROM gh_ask WHERE requestId = ?`).get(requestId) as { seq: number } | undefined;
    const seq = (prev?.seq ?? 0) + 1;
    this.#db.prepare(`INSERT OR REPLACE INTO gh_ask (requestId, seq, asked, message) VALUES (?, ?, ?, NULL)`).run(requestId, seq, JSON.stringify(asked));
    return seq;
  }

  /** Remembers the Slack message that holds the round's form. */
  setAskMessage(requestId: string, message: { channel: string; ts: string; text: string }): void {
    this.#db.prepare(`UPDATE gh_ask SET message = ? WHERE requestId = ? AND asked IS NOT NULL`).run(JSON.stringify(message), requestId);
  }

  /** The open round, if any. */
  ask(requestId: string): Ask | undefined {
    const row = this.#db.prepare(`SELECT seq, asked, message FROM gh_ask WHERE requestId = ? AND asked IS NOT NULL`).get(requestId) as
      | { seq: number; asked: string; message: string | null }
      | undefined;
    if (!row) return undefined;
    const asked = JSON.parse(row.asked) as { questions?: string[]; options?: string[][] };
    return {
      seq: row.seq,
      questions: asked.questions ?? [],
      options: asked.options ?? [],
      ...(row.message ? { message: JSON.parse(row.message) as Ask["message"] } : {}),
    };
  }

  /** Closes the open round (its number is kept). Returns the message holding its form, if any. */
  closeAsk(requestId: string): Ask["message"] | undefined {
    const open = this.ask(requestId);
    if (!open) return undefined;
    this.#db.prepare(`UPDATE gh_ask SET asked = NULL, message = NULL WHERE requestId = ?`).run(requestId);
    return open.message;
  }

  link(target: string, requestId: string): void {
    this.#db.prepare(`INSERT OR REPLACE INTO gh_link (target, requestId) VALUES (?, ?)`).run(target, requestId);
  }

  /** Every issue or PR linked to a conversation ("owner/repo#12", lower case). */
  linkedTo(requestId: string): string[] {
    return (this.#db.prepare(`SELECT target FROM gh_link WHERE requestId = ?`).all(requestId) as Array<{ target: string }>).map((r) => r.target);
  }

  linked(target: string): string | undefined {
    return (this.#db.prepare(`SELECT requestId FROM gh_link WHERE target = ?`).get(target) as { requestId: string } | undefined)?.requestId;
  }

  cursor(repo: string): string | undefined {
    return (this.#db.prepare(`SELECT since FROM gh_cursor WHERE repo = ?`).get(repo) as { since: string } | undefined)?.since;
  }

  setCursor(repo: string, since: string): void {
    this.#db.prepare(`INSERT OR REPLACE INTO gh_cursor (repo, since) VALUES (?, ?)`).run(repo, since);
  }

  /** /cook comments waiting for their turn, oldest first. */
  pending(): GhComment[] {
    const rows = this.#db.prepare(`SELECT comment FROM gh_pending`).all() as Array<{ comment: string }>;
    return rows.map((r) => JSON.parse(r.comment) as GhComment).sort((a, b) => a.createdAt - b.createdAt);
  }

  pend(key: string, comment: GhComment): void {
    this.#db.prepare(`INSERT OR REPLACE INTO gh_pending (key, comment) VALUES (?, ?)`).run(key, JSON.stringify(comment));
  }

  unpend(key: string): void {
    this.#db.prepare(`DELETE FROM gh_pending WHERE key = ?`).run(key);
  }

  enqueue(item: Omit<OutboxItem, "id" | "attempts" | "replied" | "nextAt" | "createdAt">): void {
    // An edit replaces the comment's whole text, so only the latest one matters. An older edit of the
    // same comment still waiting (backing off after a failure) is dropped: sent later, it would
    // overwrite this one (a "stopped" landing on top of the retry's answer).
    if (item.kind === "edit-issue" || item.kind === "edit-review") {
      this.#db.prepare(`DELETE FROM gh_outbox WHERE kind = ? AND repo = ? AND commentId = ?`).run(item.kind, item.repo, item.commentId);
    }
    this.#db
      .prepare(`INSERT INTO gh_outbox (requestId, kind, repo, number, commentId, url, outcome, body, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(item.requestId, item.kind, item.repo, item.number, item.commentId, item.url, item.outcome, item.body, this.#now());
  }

  /** Posts due now. */
  outbox(): OutboxItem[] {
    return this.#db.prepare(`SELECT * FROM gh_outbox WHERE nextAt <= ? ORDER BY id`).all(this.#now()) as unknown as OutboxItem[];
  }

  markReplied(id: number): void {
    this.#db.prepare(`UPDATE gh_outbox SET replied = 1 WHERE id = ?`).run(id);
  }

  /**
   * A review item whose review posted: its body becomes only what's left to post (the comments that
   * go in a PR comment), and it's marked replied, in one step, so a retry posts exactly that.
   */
  reviewPosted(id: number, rest: string): void {
    this.#db.prepare(`UPDATE gh_outbox SET body = ?, replied = 1 WHERE id = ?`).run(rest, id);
  }

  /** Replaces a waiting post's body (what's left to post), without marking it replied. */
  rewrite(id: number, body: string): void {
    this.#db.prepare(`UPDATE gh_outbox SET body = ? WHERE id = ?`).run(body, id);
  }

  /** Whether a post queued before `id` for the same request is still waiting (due now or backing off). */
  waitingBefore(id: number, requestId: string): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM gh_outbox WHERE requestId = ? AND id < ? LIMIT 1`).get(requestId, id);
  }

  delivered(id: number): void {
    this.#db.prepare(`DELETE FROM gh_outbox WHERE id = ?`).run(id);
  }

  /** One more failed try: the next is after `waitMs`. */
  failedTry(id: number, waitMs: number): void {
    this.#db.prepare(`UPDATE gh_outbox SET attempts = attempts + 1, nextAt = ? WHERE id = ?`).run(this.#now() + waitMs, id);
  }

  recordFinding(f: FindingOutcome): void {
    this.#db
      .prepare(`INSERT OR REPLACE INTO gh_findings (url, prUrl, bot, outcome, reason, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(f.url, f.prUrl, f.bot, f.outcome, f.reason, this.#now());
  }

  findings(prUrl: string): FindingOutcome[] {
    return this.#db.prepare(`SELECT url, prUrl, bot, outcome, reason FROM gh_findings WHERE prUrl = ? ORDER BY at`).all(prUrl) as unknown as FindingOutcome[];
  }

  /** Per reviewer: findings fixed and pushed back on, since `sinceMs`. */
  scorecard(sinceMs: number): Array<{ bot: string; fixed: number; pushedBack: number }> {
    return this.#db
      .prepare(
        `SELECT bot, SUM(outcome = 'fixed') AS fixed, SUM(outcome = 'pushed_back') AS pushedBack
         FROM gh_findings WHERE at >= ? GROUP BY bot ORDER BY bot`,
      )
      .all(sinceMs) as unknown as Array<{ bot: string; fixed: number; pushedBack: number }>;
  }

  /** Starts following a PR for re-reviews (replacing an earlier entry for it). */
  setRereview(r: Pick<Rereview, "repo" | "number" | "requestId" | "sha">): void {
    this.#db
      .prepare(`INSERT OR REPLACE INTO gh_rereview (target, repo, number, requestId, sha, pendingSha, pendingAt, count) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0)`)
      .run(`${r.repo}#${r.number}`.toLowerCase(), r.repo, r.number, r.requestId, r.sha);
  }

  rereviews(): Rereview[] {
    return this.#db.prepare(`SELECT * FROM gh_rereview`).all() as unknown as Rereview[];
  }

  updateRereview(target: string, patch: Partial<Pick<Rereview, "sha" | "pendingSha" | "pendingAt" | "count">>): void {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (!keys.length) return;
    this.#db.prepare(`UPDATE gh_rereview SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE target = ?`).run(...keys.map((k) => patch[k] ?? null), target);
  }

  dropRereview(target: string): void {
    this.#db.prepare(`DELETE FROM gh_rereview WHERE target = ?`).run(target);
  }

  close(): void {
    this.#db.close();
  }
}
