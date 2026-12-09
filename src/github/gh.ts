// The only module that talks to GitHub: the `gh` CLI, logged in as the worker's owner. Everything
// the worker reads or writes on GitHub goes through GhPort, so tests swap in a fake.
// With GITHUB_ACCOUNT set, every call uses that login's token, whichever account is active in gh.
import { spawnRunner, type Runner } from "../agent/t3.ts";
import type { AppTokens } from "./app.ts";
import { parseSnapshot, type PrSnapshot } from "./snapshot.ts";
import type { ReviewPayload } from "./text.ts";

/** A comment on an issue or PR: a conversation comment, or an inline review comment. */
export interface GhComment {
  id: number;
  kind: "issue" | "review";
  author: string;
  /** "Bot" for GitHub Apps, "User" for people. */
  authorType: string;
  body: string;
  /** Link to the comment itself. */
  url: string;
  /** owner/repo */
  repo: string;
  /** Issue or PR number. */
  number: number;
  /** True when the comment is on a pull request. */
  onPr: boolean;
  createdAt: number;
  updatedAt: number;
  /** GraphQL id, to ask who last edited it. */
  nodeId: string;
}

export interface GhIssue {
  title: string;
  isPr: boolean;
  url: string;
  /** Who opened it. */
  author: string;
  /** False once it's closed or merged. */
  open: boolean;
}

/** A pull request someone asked the owner (or a team they're in) to review, from their notifications or search. */
export interface GhReviewRequest {
  /** owner/repo, as GitHub writes it. */
  repo: string;
  number: number;
  title: string;
}

/**
 * How the owner was asked to review a PR, from the PR's open review requests:
 * - "direct": by name, by a person.
 * - "codeowner": by name, but only because CODEOWNERS lists them.
 * - "team": only through a team.
 * - "none": no open request for them (already reviewed, or the request was removed).
 */
export type GhReviewRequestKind = "direct" | "codeowner" | "team" | "none";

/** What decides whether a requested review may start on its own (GITHUB_AUTO_REVIEW). */
export interface GhReviewInfo {
  /**
   * The PR author's tie to the repo, as GitHub names it: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR,
   * FIRST_TIME_CONTRIBUTOR, FIRST_TIMER or NONE. "" when GitHub doesn't say.
   */
  authorAssociation: string;
  request: GhReviewRequestKind;
}

/** The GraphQL query behind GhPort.reviewInfo: the PR author's association and its open review requests. */
export const REVIEW_INFO_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      authorAssociation
      reviewRequests(first:100){ nodes{ asCodeOwner requestedReviewer{ __typename ... on User{ login } } } }
    }
  }
}`;

/**
 * Reads REVIEW_INFO_QUERY's answer for `viewer`. A reply in an unexpected shape gives no
 * association and no request, so nothing starts.
 */
export function parseReviewInfo(raw: unknown, viewer: string): GhReviewInfo {
  const pr = (raw as any)?.data?.repository?.pullRequest;
  const nodes = (pr?.reviewRequests?.nodes ?? []) as Array<Record<string, any>>;
  const mine = nodes.filter(
    (n) => n?.requestedReviewer?.__typename === "User" && String(n.requestedReviewer.login ?? "").toLowerCase() === viewer.toLowerCase(),
  );
  let request: GhReviewRequestKind = "none";
  if (mine.some((n) => n.asCodeOwner === false)) request = "direct";
  else if (mine.length) request = "codeowner";
  else if (nodes.some((n) => n?.requestedReviewer?.__typename === "Team")) request = "team";
  return { authorAssociation: String(pr?.authorAssociation ?? "").toUpperCase(), request };
}

export interface GhPort {
  /** The logged-in user's login. */
  viewer(): Promise<string>;
  /** The logged-in user's profile name ("" when not set), for the signature on GitHub comments. */
  viewerName?(): Promise<string>;
  pr(url: string, bots: ReadonlySet<string>): Promise<PrSnapshot>;
  /**
   * The owner's own comments from their activity feed (every repo they can see, private ones
   * included), created at or after `since` (ms), oldest first. Issue and PR comments, inline review
   * comments, and the inline comments of a review they submitted.
   */
  myComments(login: string, since: number): Promise<GhComment[]>;
  issue(repo: string, number: number): Promise<GhIssue>;
  /**
   * Review requests in the owner's notifications (read or not; they're never marked read), updated
   * at or after `since` (ISO time), or all of them when it's null.
   */
  reviewRequests(since: string | null): Promise<GhReviewRequest[]>;
  /**
   * Open PRs where the owner's review is requested by name (not through a team), from GitHub
   * search. Unlike notifications, this includes a request the owner made themselves.
   */
  requestedReviews?(): Promise<GhReviewRequest[]>;
  /** Who wrote a PR (their association with the repo), and how `viewer` was asked to review it. */
  reviewInfo(repo: string, number: number, viewer: string): Promise<GhReviewInfo>;
  /** True when the repo isn't public (private, or internal to an enterprise). */
  repoPrivate(repo: string): Promise<boolean>;
  /** A PR's head commit, and whether it's still open (not closed or merged). One REST call. */
  prHead?(repo: string, number: number): Promise<{ sha: string; open: boolean }>;
  /** Repos the owner was recently active in, newest first, from their activity feed. */
  activeRepos?(login: string): Promise<string[]>;
  /**
   * One repo's issue/PR comments and inline review comments updated at or after `since` (ISO time).
   * Unlike the activity feed, these lists are up to date within seconds.
   */
  repoComments?(repo: string, since: string): Promise<GhComment[]>;
  /** A new conversation comment on an issue or PR. Returns its id. */
  comment(repo: string, number: number, body: string): Promise<number>;
  /** A reply in an inline review comment's thread. Returns its id. */
  replyToReview(repo: string, prNumber: number, commentId: number, body: string): Promise<number>;
  /** A comment-only review (never approve or request changes) with comments on lines. Returns its id. */
  review?(repo: string, prNumber: number, review: ReviewPayload): Promise<number>;
  /** The lines a PR's diff shows in each file's new version: the ones a review comment can be on. */
  diffLines?(repo: string, prNumber: number): Promise<Map<string, Set<number>>>;
  /** Deletes an issue or PR conversation comment the worker posted. */
  deleteComment?(repo: string, id: number): Promise<void>;
  /** Replaces the text of a comment the worker posted (an issue/PR comment, or a review-thread reply). */
  editComment(repo: string, kind: GhComment["kind"], id: number, body: string): Promise<void>;
  /**
   * Who last edited a comment: null when it was never edited, "" when GitHub doesn't say who.
   * (REST's updated_at can't tell: a comment in a submitted review is "updated" at submit time.)
   */
  editedBy(nodeId: string): Promise<string | null>;
  /** Marks a review thread resolved. */
  resolveThread(threadId: string): Promise<void>;
  /** 👀 on a comment, to say it was picked up. */
  react(repo: string, comment: Pick<GhComment, "id" | "kind">, content: string): Promise<void>;
  /** Reruns the failed jobs of these Actions runs. */
  rerunFailed(repo: string, runIds: number[]): Promise<void>;
  /** Marks a draft PR ready for review. */
  ready(url: string): Promise<void>;
}

/** One GraphQL call per PR: everything the watcher and the card need. */
export const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      number title state isDraft headRefName headRefOid url createdAt reviewDecision
      author{login __typename}
      reviews(last:100){ nodes{ databaseId url state author{login __typename} commit{oid} body } }
      reviewThreads(last:100){ nodes{ id isResolved isOutdated path line
        comments(first:1){ nodes{ databaseId author{login __typename} body url } } } }
      comments(last:100){ nodes{ author{login __typename} } }
      commits(last:1){ nodes{ commit{ oid committedDate statusCheckRollup{ state contexts(first:100){ nodes{
        __typename
        ... on CheckRun{ name conclusion status detailsUrl }
        ... on StatusContext{ context state targetUrl } } } } } } }
      baseRef{ target{ ... on Commit{ statusCheckRollup{ contexts(first:100){ nodes{
        __typename
        ... on CheckRun{ name conclusion status }
        ... on StatusContext{ context state } } } } } } }
    }
  }
}`;

const REPO = /^[\w.-]+\/[\w.-]+$/;

/** Pages of the activity feed read at most (GitHub keeps 300 events). */
const FEED_PAGES = 3;

/** The environment without GitHub tokens, so gh reads its own logins. */
function withoutTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { GH_TOKEN: _a, GITHUB_TOKEN: _b, ...rest } = env;
  return rest;
}

/** How long a looked-up token is reused before asking gh again (gh refreshes or rotates it). */
const TOKEN_TTL_MS = 10 * 60_000;

export class GhCli implements GhPort {
  readonly #bin: string;
  readonly #run: Runner;
  readonly #account: string | undefined;
  readonly #app: AppTokens | undefined;
  readonly #log: (msg: string, err?: unknown) => void;
  #token: { value: string; at: number } | null = null;

  /**
   * `account` is a gh login (GITHUB_ACCOUNT). Without it, gh picks the account as usual.
   * `app`: Cookie's GitHub App. Comments, replies and reactions are posted as the App where it's
   * installed, and as the owner elsewhere (or if the App's post fails).
   */
  constructor(bin = "gh", run: Runner = spawnRunner, account?: string, app?: AppTokens, log: (msg: string, err?: unknown) => void = () => {}) {
    this.#bin = bin;
    this.#run = run;
    this.#account = account;
    this.#app = app;
    this.#log = log;
  }

  /**
   * The environment for gh calls: unchanged without an account, else with GH_TOKEN set to that
   * login's token, so the call can't fall to another login (an active-account switch, or a wrapper
   * that picks one per repo).
   */
  async env(): Promise<NodeJS.ProcessEnv | undefined> {
    if (!this.#account) return undefined;
    if (!this.#token || Date.now() - this.#token.at > TOKEN_TTL_MS) {
      const { stdout, stderr, code } = await this.#run(
        this.#bin,
        ["auth", "token", "--hostname", "github.com", "--user", this.#account],
        undefined,
        withoutTokens(process.env),
      );
      const value = stdout.trim();
      if (code !== 0 || !value) throw new Error(`gh has no login for GITHUB_ACCOUNT=${this.#account} (run: gh auth login): ${stderr.trim().slice(0, 200)}`);
      this.#token = { value, at: Date.now() };
    }
    return { ...withoutTokens(process.env), GH_TOKEN: this.#token.value };
  }

  /** Posts something visible on GitHub: as the App where it's installed, else as the owner. */
  async #post(repo: string, args: string[], stdin?: string): Promise<string> {
    const token = this.#app
      ? await this.#app.token(repo).catch((err) => (this.#log(`GitHub App: no token for ${repo}, posting as the owner`, err), null))
      : null;
    if (token) {
      try {
        return await this.#gh(args, stdin, { ...withoutTokens(process.env), GH_TOKEN: token });
      } catch (err) {
        // Not posted (e.g. a permission the App lacks): the owner's post goes out instead.
        this.#log(`GitHub App: posting in ${repo} failed, posting as the owner`, err);
      }
    }
    return this.#gh(args, stdin);
  }

  async #gh(args: string[], stdin?: string, env?: NodeJS.ProcessEnv): Promise<string> {
    const { stdout, stderr, code } = await this.#run(this.#bin, args, stdin, env ?? (await this.env()));
    if (code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${code}): ${stderr.trim().slice(0, 300)}`);
    return stdout;
  }

  async #json(args: string[], stdin?: string): Promise<unknown> {
    return JSON.parse(await this.#gh(args, stdin));
  }

  async viewer(): Promise<string> {
    return (await this.#gh(["api", "user", "--jq", ".login"])).trim();
  }

  async viewerName(): Promise<string> {
    return (await this.#gh(["api", "user", "--jq", '.name // ""'])).trim();
  }

  async pr(url: string, bots: ReadonlySet<string>): Promise<PrSnapshot> {
    const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url);
    if (!m) throw new Error(`not a pull request link: ${url}`);
    const raw = await this.#json(["api", "graphql", "-F", `owner=${m[1]}`, "-F", `name=${m[2]}`, "-F", `number=${m[3]}`, "-f", `query=${PR_QUERY}`]);
    return parseSnapshot(raw, bots);
  }

  async myComments(login: string, since: number): Promise<GhComment[]> {
    if (!/^[A-Za-z0-9-]+$/.test(login)) throw new Error(`bad login: ${login}`);
    const out: GhComment[] = [];
    // Newest first, 100 a page; GitHub keeps at most 300 events (3 pages).
    for (let page = 1; page <= FEED_PAGES; page++) {
      const events = (await this.#json(["api", `users/${login}/events?per_page=100&page=${page}`])) as Array<Record<string, any>>;
      for (const e of events) {
        if (Date.parse(String(e.created_at ?? "")) < since) continue;
        out.push(...(await this.#feedComments(e)));
      }
      const last = events.at(-1);
      if (events.length < 100 || !last || Date.parse(String(last.created_at ?? "")) < since) break;
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** The comments in one feed event (none for other kinds of event). */
  async #feedComments(e: Record<string, any>): Promise<GhComment[]> {
    const p = e.payload ?? {};
    const prNumber = (c: Record<string, any>) => Number(/\/pull\/(\d+)/.exec(String(c.html_url ?? ""))?.[1] ?? p.pull_request?.number ?? 0);
    if (e.type === "IssueCommentEvent" && p.action === "created" && p.comment) {
      return [toComment(p.comment, "issue", Number(p.issue?.number ?? 0), !!p.issue?.pull_request)];
    }
    if (e.type === "PullRequestReviewCommentEvent" && p.action === "created" && p.comment) {
      return [toComment(p.comment, "review", prNumber(p.comment), true)];
    }
    // A submitted review: its inline comments may not each get an event of their own, so they're read.
    if (e.type === "PullRequestReviewEvent" && p.review?.id && p.pull_request?.number && REPO.test(String(e.repo?.name ?? ""))) {
      const n = Number(p.pull_request.number);
      const list = (await this.#json(["api", `repos/${e.repo.name}/pulls/${n}/reviews/${Number(p.review.id)}/comments?per_page=100`])) as Array<
        Record<string, any>
      >;
      return list.map((c) => toComment(c, "review", n, true));
    }
    return [];
  }

  async issue(repo: string, number: number): Promise<GhIssue> {
    const r = (await this.#json(["api", `repos/${repo}/issues/${number}`])) as Record<string, any>;
    return {
      title: String(r.title ?? ""),
      isPr: !!r.pull_request,
      url: String(r.html_url ?? ""),
      author: String(r.user?.login ?? ""),
      open: r.state === "open",
    };
  }

  async reviewRequests(since: string | null): Promise<GhReviewRequest[]> {
    const q = `all=true&per_page=50${since ? `&since=${encodeURIComponent(since)}` : ""}`;
    const pages = (await this.#json(["api", "--paginate", "--slurp", `notifications?${q}`])) as Array<Array<Record<string, any>>>;
    const out: GhReviewRequest[] = [];
    for (const n of pages.flat()) {
      if (n.reason !== "review_requested" || n.subject?.type !== "PullRequest") continue;
      const m = /\/repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)$/.exec(String(n.subject?.url ?? ""));
      if (m) out.push({ repo: m[1]!, number: Number(m[2]), title: String(n.subject?.title ?? "") });
    }
    return out;
  }

  async requestedReviews(): Promise<GhReviewRequest[]> {
    const res = (await this.#json([
      "api",
      "-X",
      "GET",
      "search/issues",
      "-f",
      "q=is:pr is:open user-review-requested:@me archived:false",
      "-f",
      "per_page=100",
    ])) as Record<string, any> | null;
    const out: GhReviewRequest[] = [];
    for (const i of (res?.items ?? []) as Array<Record<string, any>>) {
      const repo = /\/repos\/([\w.-]+\/[\w.-]+)$/.exec(String(i.repository_url ?? ""))?.[1];
      if (repo && i.number) out.push({ repo, number: Number(i.number), title: String(i.title ?? "") });
    }
    return out;
  }

  async reviewInfo(repo: string, number: number, viewer: string): Promise<GhReviewInfo> {
    const m = /^([\w.-]+)\/([\w.-]+)$/.exec(repo);
    if (!m) throw new Error(`bad repo: ${repo}`);
    const raw = await this.#json(["api", "graphql", "-F", `owner=${m[1]}`, "-F", `name=${m[2]}`, "-F", `number=${number}`, "-f", `query=${REVIEW_INFO_QUERY}`]);
    return parseReviewInfo(raw, viewer);
  }

  async prHead(repo: string, number: number): Promise<{ sha: string; open: boolean }> {
    if (!REPO.test(repo)) throw new Error(`bad repo: ${repo}`);
    const r = (await this.#json(["api", `repos/${repo}/pulls/${number}`])) as Record<string, any>;
    const sha = String(r.head?.sha ?? "");
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`no head commit for ${repo}#${number}`);
    return { sha, open: r.state === "open" };
  }

  async repoPrivate(repo: string): Promise<boolean> {
    if (!REPO.test(repo)) throw new Error(`bad repo: ${repo}`);
    const r = (await this.#json(["api", `repos/${repo}`])) as Record<string, any>;
    // "internal": private to the members of an enterprise.
    return r.private === true || r.visibility === "private" || r.visibility === "internal";
  }

  async activeRepos(login: string): Promise<string[]> {
    if (!/^[A-Za-z0-9-]+$/.test(login)) throw new Error(`bad login: ${login}`);
    const events = (await this.#json(["api", `users/${login}/events?per_page=100`])) as Array<Record<string, any>>;
    const repos: string[] = [];
    for (const e of events ?? []) {
      const name = String(e.repo?.name ?? "");
      if (REPO.test(name) && !repos.some((r) => r.toLowerCase() === name.toLowerCase())) repos.push(name);
    }
    return repos;
  }

  async repoComments(repo: string, since: string): Promise<GhComment[]> {
    if (!REPO.test(repo)) throw new Error(`bad repo: ${repo}`);
    const q = `since=${encodeURIComponent(since)}&per_page=100&sort=updated&direction=asc`;
    const out: GhComment[] = [];
    for (const kind of ["issue", "review"] as const) {
      const path = kind === "issue" ? "issues/comments" : "pulls/comments";
      const pages = (await this.#json(["api", "--paginate", "--slurp", `repos/${repo}/${path}?${q}`])) as Array<Array<Record<string, any>>>;
      for (const c of (pages ?? []).flat()) {
        const n = kind === "issue" ? /\/issues\/(\d+)$/.exec(String(c.issue_url ?? "")) : /\/pulls\/(\d+)$/.exec(String(c.pull_request_url ?? ""));
        if (!n) continue;
        out.push(toComment(c, kind, Number(n[1]), kind === "review" || /\/pull\/\d+/.test(String(c.html_url ?? ""))));
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  async comment(repo: string, number: number, body: string): Promise<number> {
    return idOf(
      await this.#post(repo, ["api", "-X", "POST", `repos/${repo}/issues/${number}/comments`, "--input", "-", "--jq", ".id"], JSON.stringify({ body })),
    );
  }

  async replyToReview(repo: string, prNumber: number, commentId: number, body: string): Promise<number> {
    return idOf(
      await this.#post(
        repo,
        ["api", "-X", "POST", `repos/${repo}/pulls/${prNumber}/comments/${commentId}/replies`, "--input", "-", "--jq", ".id"],
        JSON.stringify({ body }),
      ),
    );
  }

  async review(repo: string, prNumber: number, review: ReviewPayload): Promise<number> {
    return idOf(
      await this.#post(
        repo,
        ["api", "-X", "POST", `repos/${repo}/pulls/${prNumber}/reviews`, "--input", "-", "--jq", ".id"],
        JSON.stringify({ event: "COMMENT", body: review.body, comments: review.comments, ...(review.commit_id ? { commit_id: review.commit_id } : {}) }),
      ),
    );
  }

  async diffLines(repo: string, prNumber: number): Promise<Map<string, Set<number>>> {
    const out = await this.#gh(["api", "--paginate", `repos/${repo}/pulls/${prNumber}/files?per_page=100`, "--jq", ".[] | {filename, patch}"]);
    const files = new Map<string, Set<number>>();
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      const f = JSON.parse(line) as { filename: string; patch?: string | null };
      files.set(f.filename, newSideLines(f.patch ?? ""));
    }
    return files;
  }

  async deleteComment(repo: string, id: number): Promise<void> {
    if (!REPO.test(repo)) throw new Error(`bad repo: ${repo}`);
    await this.#post(repo, ["api", "-X", "DELETE", `repos/${repo}/issues/comments/${id}`]);
  }

  async editComment(repo: string, kind: GhComment["kind"], id: number, body: string): Promise<void> {
    const path = kind === "issue" ? "issues/comments" : "pulls/comments";
    await this.#post(repo, ["api", "-X", "PATCH", `repos/${repo}/${path}/${id}`, "--input", "-", "--jq", ".id"], JSON.stringify({ body }));
  }

  async editedBy(nodeId: string): Promise<string | null> {
    const q = "query($id:ID!){node(id:$id){... on IssueComment{lastEditedAt editor{login}} ... on PullRequestReviewComment{lastEditedAt editor{login}}}}";
    const r = (await this.#json(["api", "graphql", "-f", `id=${nodeId}`, "-f", `query=${q}`])) as {
      data?: { node?: { lastEditedAt?: string | null; editor?: { login?: string } | null } };
    };
    const node = r.data?.node;
    if (!node?.lastEditedAt) return null;
    return node.editor?.login ?? "";
  }

  async resolveThread(threadId: string): Promise<void> {
    await this.#gh(["api", "graphql", "-f", `id=${threadId}`, "-f", "query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}"]);
  }

  async react(repo: string, comment: Pick<GhComment, "id" | "kind">, content: string): Promise<void> {
    const path = comment.kind === "issue" ? "issues/comments" : "pulls/comments";
    await this.#post(repo, ["api", "-X", "POST", `repos/${repo}/${path}/${comment.id}/reactions`, "-f", `content=${content}`]);
  }

  async rerunFailed(repo: string, runIds: number[]): Promise<void> {
    for (const id of runIds) await this.#gh(["run", "rerun", String(id), "--failed", "-R", repo]);
  }

  async ready(url: string): Promise<void> {
    await this.#gh(["pr", "ready", url]);
  }
}

/** The id `gh api … --jq .id` printed (0 when it printed nothing). */
function idOf(stdout: string): number {
  return Number(stdout.trim()) || 0;
}

function toComment(c: Record<string, any>, kind: GhComment["kind"], number: number, onPr: boolean): GhComment {
  // The repo as GitHub writes it (settings are lower-cased).
  const repo = /github\.com\/([\w.-]+\/[\w.-]+)\//.exec(String(c.html_url ?? ""))?.[1] ?? "";
  return {
    id: Number(c.id),
    kind,
    author: String(c.user?.login ?? ""),
    authorType: String(c.user?.type ?? ""),
    body: String(c.body ?? ""),
    url: String(c.html_url ?? ""),
    repo,
    number,
    onPr,
    createdAt: Date.parse(String(c.created_at ?? "")) || 0,
    updatedAt: Date.parse(String(c.updated_at ?? c.created_at ?? "")) || 0,
    nodeId: String(c.node_id ?? ""),
  };
}

/** Actions run ids in check links (…/actions/runs/123/job/456), for rerunning. */
export function runIdsOf(urls: Array<string | null>): number[] {
  const ids = new Set<number>();
  for (const u of urls) {
    const m = /\/actions\/runs\/(\d+)/.exec(u ?? "");
    if (m) ids.add(Number(m[1]));
  }
  return [...ids];
}

/**
 * The line numbers a unified diff patch shows in the file's new version (context and added lines):
 * where GitHub lets a review comment go. A file without a patch (binary, too big) has none.
 */
export function newSideLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let n = 0;
  for (const l of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) n = Number(hunk[1]);
    else if (n && (l.startsWith("+") || l.startsWith(" "))) lines.add(n++);
    // "-" lines are only in the old version; "\ No newline at end of file" is a note.
  }
  return lines;
}
