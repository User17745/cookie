// What the worker knows about one pull request at a time: a plain summary built from one GraphQL
// answer (PR_QUERY in gh.ts). Pure functions only, so they're tested on real saved answers.

/** How much a finding matters. Only "major" findings use up the review-round budget. */
export type Severity = "major" | "minor";

/** The first comment of a review thread by an allow-listed AI reviewer: one finding. */
export interface Finding {
  /** GraphQL id of the review thread (to reply to it and resolve it). */
  threadId: string;
  /** Database id of the thread's first comment; "seen" is keyed on it. */
  commentId: number;
  /** The reviewer's login, without "[bot]". */
  bot: string;
  path: string | null;
  line: number | null;
  url: string;
  body: string;
  severity: Severity;
  resolved: boolean;
  outdated: boolean;
}

export interface BotReview {
  id: number;
  bot: string;
  state: string;
  body: string;
  /** The commit the review was made on. */
  commit: string | null;
}

export interface Check {
  name: string;
  /** SUCCESS, FAILURE, ERROR, PENDING, … (a check run's conclusion or status, or a status's state). */
  state: string;
  url: string | null;
}

export interface PrSnapshot {
  url: string;
  number: number;
  title: string;
  /** OPEN, MERGED or CLOSED. */
  state: string;
  isDraft: boolean;
  author: string | null;
  /** When the PR was opened (ms). */
  createdAt: number | null;
  branch: string;
  headSha: string;
  /** When the head commit was made (ms). */
  headAt: number | null;
  /** The head commit's combined CI state (SUCCESS, FAILURE, ERROR, PENDING, EXPECTED), or null (no CI). */
  ci: string | null;
  checks: Check[];
  /** Names of checks failing on the base branch's latest commit too (so not this PR's fault). */
  baseFailing: string[];
  findings: Finding[];
  botReviews: BotReview[];
  /** Reviews by people asking for changes (each pinged once), including ones settled since. */
  changesRequested: Array<{ id: number; author: string; url: string | null }>;
  /** True while a person's request for changes still stands (GitHub's review decision). */
  changesPending: boolean;
  /** Conversation comments and reviews by people other than the PR's author. */
  humanComments: number;
  /** Unresolved review threads started by people other than the PR's author. */
  humanThreads: Array<{ url: string; author: string; path: string | null }>;
}

type Author = { login?: string; __typename?: string } | null | undefined;

/** "coderabbitai[bot]" → "coderabbitai" (REST names Apps with the suffix, GraphQL without). */
export function bareLogin(login: string): string {
  return login.replace(/\[bot\]$/i, "").toLowerCase();
}

/**
 * Hidden in everything the worker posts on GitHub (see text.ts), so its own comments are never read
 * as triggers, and its own review comments never count as open threads from people.
 */
export const MARKER = "<!-- cookie -->";

/**
 * True for an allow-listed AI reviewer. It must be a GitHub App (a Bot), not only a matching
 * name: some of these names are also ordinary user accounts (greptile-apps is).
 */
export function isReviewBot(author: Author, bots: ReadonlySet<string>): boolean {
  return !!author?.login && author.__typename === "Bot" && bots.has(bareLogin(author.login));
}

const FAILING = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
export const isFailing = (state: string | null | undefined): boolean => !!state && FAILING.has(state);
/** Failures that aren't the code's fault: the job never got to run it. Rerun, don't fix. */
export const isInfraFailure = (state: string): boolean => state === "CANCELLED" || state === "TIMED_OUT" || state === "STARTUP_FAILURE";

/**
 * A finding's severity from the reviewer's own label. Unknown labels count as major, so nothing
 * important is skipped; the cost is a review round.
 * - CodeRabbit: **Critical** / **Major** vs **Minor** / **Trivial** / Nitpick.
 * - Greptile: P0 / P1 vs P2 / P3 badges.
 * - Macroscope: 🔴 High / 🟡 Medium vs 🟢 / 🔵 Low.
 */
export function severityOf(body: string): Severity {
  const head = body.replace(/<!--[\s\S]*?-->/g, "").slice(0, 600);
  if (/badges\/p[23]\.svg|alt="P[23]"/i.test(head)) return "minor";
  if (/badges\/p[01]\.svg|alt="P[01]"/i.test(head)) return "major";
  if (/\*\*(?:Minor|Trivial|Low|Nitpick|Info)\*\*|🧹\s*Nitpick|[🟢🔵]\s*\*\*/u.test(head)) return "minor";
  return "major";
}

/** Builds a snapshot from PR_QUERY's answer. Throws if the PR isn't in it. */
export function parseSnapshot(raw: unknown, bots: ReadonlySet<string>): PrSnapshot {
  const pr = (raw as { data?: { repository?: { pullRequest?: any } } })?.data?.repository?.pullRequest;
  if (!pr) throw new Error("pull request not found");
  const commit = pr.commits?.nodes?.[0]?.commit ?? {};
  const rollup = commit.statusCheckRollup ?? null;
  const toCheck = (c: Record<string, unknown>): Check =>
    c.__typename === "StatusContext"
      ? { name: String(c.context ?? ""), state: String(c.state ?? ""), url: (c.targetUrl as string) ?? null }
      : { name: String(c.name ?? ""), state: String(c.conclusion ?? c.status ?? ""), url: (c.detailsUrl as string) ?? null };
  const checks: Check[] = (rollup?.contexts?.nodes ?? []).map(toCheck);
  const baseFailing: string[] = (pr.baseRef?.target?.statusCheckRollup?.contexts?.nodes ?? [])
    .map(toCheck)
    .filter((c: Check) => isFailing(c.state))
    .map((c: Check) => c.name);

  const findings: Finding[] = [];
  const humanThreads: PrSnapshot["humanThreads"] = [];
  for (const t of pr.reviewThreads?.nodes ?? []) {
    const first = t.comments?.nodes?.[0];
    if (!first) continue;
    if (!isReviewBot(first.author, bots)) {
      // A line comment from the owner's own review: not a person's thread waiting on the owner.
      if (String(first.body ?? "").includes(MARKER)) continue;
      const a = first.author as Author;
      if (!t.isResolved && !t.isOutdated && a?.login && a.__typename !== "Bot" && a.login !== pr.author?.login) {
        humanThreads.push({ url: first.url, author: a.login, path: t.path ?? null });
      }
      continue;
    }
    const body = String(first.body ?? "");
    findings.push({
      threadId: t.id,
      commentId: first.databaseId,
      bot: bareLogin(first.author.login),
      path: t.path ?? null,
      line: t.line ?? null,
      url: first.url,
      body,
      severity: severityOf(body),
      resolved: !!t.isResolved,
      outdated: !!t.isOutdated,
    });
  }

  const author: string | null = pr.author?.login ?? null;
  const botReviews: BotReview[] = [];
  const changesRequested: PrSnapshot["changesRequested"] = [];
  let humanComments = 0;
  const isPerson = (a: Author) => !!a?.login && a.__typename !== "Bot" && a.login !== author;
  for (const r of pr.reviews?.nodes ?? []) {
    if (isReviewBot(r.author, bots)) {
      botReviews.push({ id: r.databaseId, bot: bareLogin(r.author.login), state: r.state, body: String(r.body ?? ""), commit: r.commit?.oid ?? null });
    } else if (isPerson(r.author)) {
      humanComments++;
      if (r.state === "CHANGES_REQUESTED") changesRequested.push({ id: r.databaseId, author: r.author.login, url: r.url ?? null });
    }
  }
  for (const c of pr.comments?.nodes ?? []) if (isPerson(c.author)) humanComments++;

  return {
    url: pr.url,
    number: pr.number,
    title: pr.title ?? "",
    state: pr.state,
    isDraft: !!pr.isDraft,
    author,
    createdAt: pr.createdAt ? Date.parse(pr.createdAt) : null,
    branch: pr.headRefName ?? "",
    headSha: commit.oid ?? pr.headRefOid ?? "",
    headAt: commit.committedDate ? Date.parse(commit.committedDate) : null,
    ci: rollup?.state ?? null,
    checks,
    baseFailing,
    findings,
    botReviews,
    changesRequested,
    changesPending: pr.reviewDecision === "CHANGES_REQUESTED",
    humanComments,
    humanThreads,
  };
}

/**
 * Findings a bot review lists in its own text rather than as review threads: "major" for notes
 * outside the diff (CodeRabbit "Outside diff range comments", Greptile "Comments Outside Diff"),
 * "minor" for a nitpick section only (CodeRabbit "🧹 Nitpick comments (n)"), null for none.
 */
export function bodyFindings(body: string): Severity | null {
  const text = body.replace(/<!--[\s\S]*?-->/g, "");
  const outside =
    !/no (?:findings|comments) outside (?:of )?the diff/i.test(text) && /outside (?:of )?(?:the )?diff range|comments? outside (?:the )?diff/i.test(text);
  if (outside) return "major";
  return /nitpick comments? \((?!0\))\d+\)/i.test(text) ? "minor" : null;
}

/** A ticket key like BUG-123 in the branch name or title (the Jira work links on it). */
export function ticketKey(snap: Pick<PrSnapshot, "branch" | "title">): string | null {
  const m = /\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/.exec(`${snap.branch.toUpperCase()} ${snap.title}`);
  return m ? m[1]! : null;
}

/** "https://github.com/o/r/pull/12" → { repo: "o/r", number: 12 }, or null. */
export function parsePrUrl(url: string): { repo: string; number: number } | null {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(url.trim());
  return m ? { repo: m[1]!, number: Number(m[2]) } : null;
}

/** The newest review by each bot that has reviewed: did it look at the current head commit? */
export function botsCaughtUp(snap: Pick<PrSnapshot, "botReviews" | "headSha">): boolean {
  const latest = new Map<string, BotReview>();
  for (const r of snap.botReviews) latest.set(r.bot, r);
  return [...latest.values()].every((r) => r.commit === snap.headSha);
}
