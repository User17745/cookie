// Watches GitHub for the worker's owner, by polling with their own `gh` login:
// - each conversation's PR: AI review findings and red CI start automatic turns (validate, fix),
//   within a budget; the worker posts the agent's replies on the threads; a PR card in the Slack
//   thread is edited as things change; the owner is pinged only when needed (ready, stuck, a person
//   asked for changes).
// - the owner's activity feed: their own `/cook` comments, in any repo they can see, start or
//   continue a conversation, answered on GitHub as well as in Slack.
// See docs/GITHUB.md.
import type { AgentResult } from "../agent/result.ts";

/** What a turn's result gives for its line comments. */
type LineReview = Pick<AgentResult, "comments" | "commentsOverCap" | "commit" | "merge" | "risk">;
import type { Store, RequestRow } from "../store/db.ts";
import type { NewRequestInput, Requester, SupervisorHooks } from "../runs/supervisor.ts";
import { anchorOf } from "../runs/supervisor.ts";
import type { GhComment, GhPort, GhReviewRequest } from "./gh.ts";
import { runIdsOf } from "./gh.ts";
import { bodyFindings, botsCaughtUp, isFailing, isInfraFailure, parsePrUrl, ticketKey, type PrSnapshot } from "./snapshot.ts";
import type { Answered, GithubStore, Origin, OutboxItem, Rereview, Watch } from "./store.ts";
import {
  AUTO_REVIEW_ASK,
  autoReviewHead,
  cardControls,
  ciPrompt,
  ghLines,
  githubBody,
  openList,
  parseTrigger,
  progressLines,
  renderCard,
  reviewBody,
  reviewFallback,
  reviewPayload,
  rereviewCapNote,
  rereviewNote,
  rereviewPrompt,
  reviewPrompt,
  triggerFollowUp,
  triggerNote,
  triggerPrompt,
} from "./text.ts";
import type { PromptContext, PromptFile } from "../agent/prompt.ts";
import { lines, renderTimeline } from "../copy/lines.ts";
import { GH_BUTTONS, type GhCommand, type ReviewPayload, type Signer } from "./text.ts";
import { answerText, answerWidget, type Widget, type WidgetAction, type WidgetEvent } from "../slack/widgets.ts";
import { redactText } from "../relay/redact.ts";
import { brand } from "../brand.ts";

export interface GithubSettings {
  /** AI reviewers whose findings are handled automatically (bare logins, lower case). */
  bots: ReadonlySet<string>;
  /** Review PRs where the owner's review is requested, and post the review (GITHUB_AUTO_REVIEW). */
  autoReview?: boolean;
  /**
   * Public repos (owner/repo, lower case) where an automatic review may start anyway
   * (GITHUB_AUTO_REVIEW_PUBLIC). Every other public repo is skipped.
   */
  autoReviewPublic?: ReadonlySet<string>;
  maxRounds: number;
  maxCiFixes: number;
}

/** What the watcher needs from Slack (the SlackAdapter has all of it). */
export interface GithubSlack {
  post(channel: string, threadTs: string | null, text: string, opts?: { broadcast?: boolean; footer?: string; widget?: Widget }): Promise<string | undefined>;
  /** Without `widget`, buttons on the message are removed. */
  update(channel: string, ts: string, text: string, widget?: Widget, footer?: string): Promise<void>;
  openDm(userId: string): Promise<string | undefined>;
  userName(userId: string): Promise<string>;
  /** A message's Slack link (undefined when Slack won't give one): the admin page's "Open in Slack". */
  permalink(channel: string, ts: string): Promise<string | undefined>;
}

/** What the watcher needs from the supervisor. */
export interface GithubRuns {
  submitAuto(row: RequestRow, prompt: string): Promise<boolean>;
  /** A failed request holding the owner's prompt that never reached the agent: submitAuto refuses it. */
  holdsPrompt(row: RequestRow): boolean;
  /** Runs a failed turn again (the `retry` reply). */
  retry(row: RequestRow): Promise<void>;
  submitNew(input: NewRequestInput): Promise<RequestRow>;
  submitFollowUp(
    row: RequestRow,
    requester: Requester,
    messages: string[],
    attachments?: PromptFile[],
    since?: Array<{ who: string; text: string }>,
    source?: "slack" | "github",
    custom?: (ctx: PromptContext) => string,
  ): Promise<void>;
  outputsDir(requestId: string): string;
}

export interface WatcherDeps {
  gh: GhPort;
  gstore: GithubStore;
  store: Store;
  runs: GithubRuns;
  slack: GithubSlack;
  settings: GithubSettings;
  /** The owner's Slack user ID. */
  ownerId: () => string;
  /** True when the relay renders buttons (src/slack/widgets.ts); otherwise typed replies only. */
  widgets?: () => boolean;
  /**
   * True when the relay also knows the ✍️ Answer form's action (protocol revision 3): a /cook turn's
   * questions get the form. Without it, nothing the owner says in Slack is copied to GitHub.
   */
  answerForm?: () => boolean;
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}

/** A GitHub post is retried with growing waits (1, 2, 4… up to 60 min) for this long, then the owner is told. */
const OUTBOX_GIVE_UP_MS = 6 * 3600_000;
/** Slack errors that mean a conversation's thread can't be posted in any more. */
const LOST_CHANNEL = /\b(?:not_in_channel|channel_not_found|is_archived)\b/;
/** How often the "working on it" comment on GitHub is edited with the agent's progress. */
export const PROGRESS_EVERY_MS = 2 * 60_000;
/** Turns for minor findings only (not counted as review rounds). */
const MAX_POLISH = 2;
/** Ready waits this long after a new head commit, for the AI reviewers to start. */
const READY_MIN_MS = 3 * 60_000;
/** …and at most this long for reviewers that don't review again when there's nothing new to say. */
const READY_MAX_WAIT_MS = 20 * 60_000;
/** …and this long when no AI reviewer has reviewed the PR at all yet. */
const READY_NO_REVIEW_MS = 10 * 60_000;
/** A closed (not merged) PR is read again this often, in case it's reopened… */
const REOPEN_CHECK_MS = 15 * 60_000;
/** …for this long after it closed. */
const REOPEN_WINDOW_MS = 7 * 24 * 3600_000;
/** After rerunning failed jobs, wait this long before reading CI again. */
const RERUN_WAIT_MS = 3 * 60_000;
/** A /cook older than this when first seen (e.g. written while the laptop slept for a day) is skipped. */
const TRIGGER_MAX_AGE_MS = 6 * 3600_000;
/** gh_cursor row: review requests are read from here (notifications updated since). */
const REVIEW_CURSOR = "review-requests";
const reviewKey = (repo: string, number: number) => `review-request:${repo.toLowerCase()}#${number}`;
/** What became of a review request: "done" (started, or skipped for good), "later" (skipped for now), "retry". */
type AutoReviewOutcome = "done" | "later" | "retry";
/** gh_cursor row: when review requests were first searched for (requests already there then are old). */
const REVIEW_SEARCH_CURSOR = "review-search";
/**
 * PR authors whose PRs an automatic review may start on: people with a say in the repo, not anyone
 * who can open a PR there (GitHub's author_association).
 */
const AUTO_REVIEW_AUTHORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
/**
 * Re-reviews of an automatically reviewed PR: its head is read at most this often, a new head must
 * stay put this long (pushes come in bursts) before it's reviewed, and a PR gets at most this many.
 */
const REREVIEW_CHECK_MS = 3 * 60_000;
export const REREVIEW_QUIET_MS = 10 * 60_000;
export const MAX_REREVIEWS = 10;
/** How long a repo's visibility (public or not) is reused before asking GitHub again. */
const VISIBILITY_TTL_MS = 10 * 60_000;
/** gh_cursor row: when the owner's activity feed was first read. */
const FEED_CURSOR = "feed";
/**
 * /cook is also read from the comment lists of the repos the owner is active in: the activity feed
 * can lag by minutes. At most this many repos, re-listed this often, read this far back.
 */
const COMMENT_REPOS_MAX = 10;
const COMMENT_REPOS_EVERY_MS = 10 * 60_000;
const COMMENT_LOOKBACK_MS = 10 * 60_000;
const COMMANDS = /^(pause|resume|rerun|ready)[.!]?$/i;
/** Widget actions for GitHub buttons are "gh_" plus the command (see WIDGET_ACTIONS). */
const ACTION_PREFIX = "gh_";

export class GithubWatcher implements SupervisorHooks {
  readonly #d: Required<WatcherDeps>;
  #viewer: string | null = null;
  #signer: Signer | null = null;
  #polling = false;
  #flushing = false;
  /** Latest snapshot per PR (to know which reviewer wrote a finding when the agent reports on it). */
  readonly #snaps = new Map<string, PrSnapshot>();
  /** Button presses in progress, per conversation (see onAction). */
  readonly #lanes = new Map<string, Promise<void>>();
  /** Pings with buttons, by message ts: their text, to rewrite with what a press did. */
  readonly #pings = new Map<string, string>();
  /** When each closed PR was last read for a reopen, by conversation (in memory: a restart reads each once). */
  readonly #reopenChecks = new Map<string, number>();
  /** When each followed PR's head was last read for a re-review, by target (in memory). */
  readonly #rereviewChecks = new Map<string, number>();
  /** Repos the owner was recently active in (see #repoComments), and when they were listed. */
  #activeRepos: string[] = [];
  #activeReposAt = 0;
  /** "Working on it" comments that show the agent's steps already (the first step is shown at once). */
  readonly #stepsShown = new Set<number>();
  /** Whether each repo (lower case) is private, and when GitHub said so (see #repoPrivate). */
  readonly #visibility = new Map<string, { private: boolean; at: number }>();

  constructor(deps: WatcherDeps) {
    this.#d = {
      now: Date.now,
      log: (msg, extra) => console.log(`${brand.tag} github: ${msg}`, extra ?? ""),
      widgets: () => false,
      answerForm: () => false,
      ...deps,
    };
  }

  /** The owner's GitHub login (cached once known). */
  async viewer(): Promise<string | null> {
    if (this.#viewer) return this.#viewer;
    try {
      this.#viewer = await this.#d.gh.viewer();
    } catch (err) {
      // A missing gh is expected (GitHub is optional): say so in one line, without a stack trace.
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") this.#d.log("gh isn't installed");
      else this.#d.log("can't read the gh login; is gh signed in?", err);
    }
    return this.#viewer;
  }

  /** Who comments are posted on behalf of: the login and, if gh can read it, the profile name. */
  async #sign(): Promise<Signer | null> {
    if (this.#signer) return this.#signer;
    const login = await this.viewer();
    if (!login) return null;
    const name = await this.#d.gh.viewerName?.().catch(() => "");
    this.#signer = { login, ...(name ? { name } : {}) };
    return this.#signer;
  }

  // ---- Supervisor hooks -----------------------------------------------------------------------

  /**
   * The turn now ending, when GitHub was already handed its end (afterReply, which cleared its origin)
   * but the supervisor hadn't saved it yet: the worker stopped in between, and after a restart the
   * supervisor sees the same run again. Saving the turn's end moves baselineRunId on, so then it's none.
   * Nor when a follow-up was sent during that turn (pendingTurns above 1): the run ending may be the
   * follow-up's, whose reply isn't posted yet.
   */
  #handed(requestId: string): Answered | undefined {
    const a = this.#d.gstore.answered(requestId);
    if (!a) return undefined;
    const row = this.#d.store.get(requestId);
    return row?.status === "running" && row.pendingTurns <= 1 && row.baselineRunId === a.baseline ? a : undefined;
  }

  /** True while an automatic turn runs: no status line, and the reply goes to the card, not the thread. */
  isQuiet(requestId: string): boolean {
    // Seen again after a restart: its Slack reply was posted (or held back) before GitHub got it.
    if (this.#handed(requestId)) return true;
    const o = this.#d.gstore.origin(requestId);
    if (!o || o.joined) return false;
    if (o.kind === "review" || o.kind === "ci") return true;
    // A /cook answered in a channel conversation: people there may not see the repo, so the answer
    // goes to GitHub and the thread gets a link (see afterReply).
    return this.#d.store.get(requestId)?.channelKind !== "dm";
  }

  /** True while a /cook turn's round of questions is open: its ✍️ Answer form is in the thread. */
  asksOwn(row: { id: string }): boolean {
    return !!this.#d.gstore.ask(row.id);
  }

  /** A turn nobody typed (fixing review comments or CI). A /cook is the owner's own, even when quiet. */
  isAuto(requestId: string): boolean {
    const o = this.#handed(requestId)?.origin ?? this.#d.gstore.origin(requestId);
    return !!o && !o.joined && (o.kind === "review" || o.kind === "ci" || !!o.auto);
  }

  /** A channel /cook turn that failed or asks something: a link in the channel, not repo text. */
  slackReplacement(requestId: string, failed: boolean): string | undefined {
    const o = this.#handed(requestId)?.origin ?? this.#d.gstore.origin(requestId);
    if (!o || o.joined || o.kind !== "trigger" || this.#d.store.get(requestId)?.channelKind === "dm") return undefined;
    const where = o.commentKind === "review" ? `https://github.com/${o.repo}/pull/${o.number}` : `https://github.com/${o.repo}/issues/${o.number}`;
    return ghLines.linkOnly(where, `${o.repo}#${o.number}`, failed);
  }

  /**
   * The owner wrote in the thread while an automatic turn ran: its reply is for them now (posted in
   * Slack), and the replies on GitHub threads are still posted when it ends.
   */
  ownerJoined(requestId: string, said?: string[]): void {
    // An automatic review the owner has taken over in Slack: what follows is theirs, so new commits
    // aren't re-reviewed on the PR any more (a /cook there still asks). Only their own words count:
    // a private-form value (no `said`) just answers what the agent asked.
    for (const r of said ? this.#d.gstore.rereviews() : []) {
      if (r.requestId !== requestId) continue;
      this.#unfollow(r.target);
      this.#d.log(`${r.repo}#${r.number}: the owner joined ${requestId} in Slack, no more re-reviews`);
    }
    const o = this.#d.gstore.origin(requestId);
    if (!o) return;
    if (o.kind === "trigger" && !o.joined && this.#d.store.get(requestId)?.status === "needs_input") {
      // A private-form value (no `said`): never copied, and the next reply still answers on GitHub.
      if (!said) return;
      // A plain Slack reply to what a /cook turn asked: it reaches the agent but stays in Slack, and so
      // does the reply; GitHub only hears "Answered in Slack". Only the ✍️ Answer form copies an
      // answer to GitHub (#answer), so that round's form is closed.
      this.#d.gstore.joinOrigin(requestId);
      void this.#closeAsk(requestId, ghLines.answerInThread).catch((err) => this.#d.log(`couldn't close ${requestId}'s answer form`, err));
      return;
    }
    if (o.kind === "trigger") {
      // A /cook whose turn never finished (the conversation is idle again): the next turn is Slack's
      // own. While it runs, a check-in or note from the owner doesn't change where the answer goes.
      // While it runs, the owner's Slack message joins the turn: its reply then stays in Slack (it may
      // use what they wrote there), and GitHub just hears it was answered in Slack.
      const row = this.#d.store.get(requestId);
      if (row && row.status !== "running" && row.status !== "queued") {
        this.#d.gstore.clearOrigin(requestId);
        if (o.progressId) this.#stepsShown.delete(o.progressId);
      } else this.#d.gstore.joinOrigin(requestId);
      return;
    }
    // A review or CI turn: while it runs, the owner's message joins it. Kept after a failed review turn
    // (for `retry`) but the conversation is idle: the owner's message is a turn of its own.
    const row = this.#d.store.get(requestId);
    // The owner answering a review turn's question: that answer's turn finishes the review.
    if (row?.status === "needs_input" && o.kind === "review") {
      this.#d.gstore.joinOrigin(requestId);
      return;
    }
    if (row && row.status !== "running" && row.status !== "queued") {
      // After a failed review turn the owner moved on in Slack: their findings (already counted as not
      // handled) go to a fresh automatic turn next time, rather than staying stopped for good.
      this.#d.gstore.clearOrigin(requestId);
      if (this.#d.gstore.watch(requestId)?.stuck === "failed") this.#d.gstore.updateWatch(requestId, { stuck: null });
    } else this.#d.gstore.joinOrigin(requestId);
  }

  /** A turn ended: post the agent's answers on GitHub for turns GitHub started, and keep score. */
  async afterReply(row: RequestRow, info: { reply: string; result: AgentResult | null; quiet?: boolean; runId?: string | null }): Promise<void> {
    const { gstore } = this.#d;
    // This run's end was handled already, and the worker stopped before the supervisor saved it: the
    // answer is in the outbox and the budget booked, so nothing is done twice.
    if (info.runId && gstore.answered(row.id)?.runId === info.runId) return;
    // The turn has ended, so its round of questions is over; a new one opens below, if any.
    await this.#closeAsk(row.id);
    if (!gstore.origin(row.id)) return;
    // Who posts are signed as is looked up before the origin is cleared (a GitHub call, the first
    // time). From the clear below until a /cook answer is in the outbox nothing waits on the network,
    // so a worker that stops meanwhile can't lose it: after a restart the supervisor sees the run
    // again and comes back here with the origin still there.
    await this.#sign();
    // Read again after that wait: another end of this turn (a stop racing it) may have handled it.
    const origin = gstore.origin(row.id);
    if (!origin) return;
    gstore.clearOrigin(row.id);
    // The /cook this turn ran for is handled, if it wasn't yet: the worker stopped while handing it
    // over (after the conversation took it), so a restart must not run it a second time (see #trigger).
    if (origin.kind === "trigger" && origin.commentId && origin.commentKind) gstore.markSeen(`comment:${origin.commentKind}:${origin.commentId}`);
    // Kept past the clear, for a restart before the supervisor saves the turn's end (see #handed).
    if (info.runId) gstore.setAnswered({ requestId: row.id, runId: info.runId, baseline: row.baselineRunId, origin });
    // Its "working on it" comment: a `retry` shows its first step at once again (and the set stays small).
    if (origin.progressId) this.#stepsShown.delete(origin.progressId);
    const note = (info.result?.summary ?? info.reply).replace(/\s+/g, " ").trim().slice(0, 200) || null;
    const watch = gstore.watch(row.id);
    // A CI turn that failed or asked the owner something already tagged them: no second "not fixed" ping.
    const toldOwner = origin.kind === "ci" && (!info.result || info.result.status === "failed" || info.result.status === "needs_input");
    if (watch) gstore.updateWatch(row.id, { note, ...(toldOwner && watch.headSha ? { ciStuck: `nofix:${watch.headSha}` } : {}) });
    if (origin.kind === "review") {
      const items = JSON.parse(origin.items ?? "[]") as string[];
      if (!info.result || info.result.status === "failed") {
        // A review turn that failed, crashed, or never started (the owner was tagged with why; the card
        // says what to reply). It isn't run
        // again by itself: a failing agent would ping every minute. Its findings count as not handled
        // again (so nothing is lost, and Ready waits), the budget it used is given back, and every
        // automatic fix on this PR, CI included, waits for `retry` (this turn again, still quiet) or
        // `resume` (a fresh one).
        gstore.unsee(...items);
        gstore.setOrigin(origin);
        // "failed" is set exactly when the budget is given back, so a `retry` that fails again (still
        // "failed") gives nothing more back: once per booking.
        if (watch && watch.stuck !== "failed") {
          gstore.updateWatch(row.id, {
            stuck: "failed",
            ...(origin.major ? { rounds: Math.max(0, watch.rounds - 1) } : { polish: Math.max(0, watch.polish - 1) }),
          });
        }
        return;
      }
      // A turn that worked (a `retry` of a failed one, too): its findings are handled.
      gstore.markSeen(...items);
      // It asked the owner something: still attached, so the turn that answers it posts the outcomes.
      const asked = info.result.status === "needs_input";
      if (asked) gstore.setOrigin({ ...origin, joined: 1 });
      // A `retry` that worked: the budget given back when it failed is used again.
      if (watch?.stuck === "failed")
        gstore.updateWatch(row.id, { stuck: null, ...(origin.major ? { rounds: watch.rounds + 1 } : { polish: watch.polish + 1 }) });
      const replied = await this.#postFindingReplies(row, origin, info.result);
      // The findings replied to now are done with: if the answer's turn fails, only the rest count as
      // not handled again (a fresh turn would otherwise reply to these a second time).
      const kept = asked ? gstore.origin(row.id) : undefined;
      if (kept && replied.size) gstore.setOrigin({ ...kept, items: JSON.stringify(items.filter((i) => !replied.has(i))) });
    }
    if (origin.kind === "ci" && watch) {
      // The commit the CI fix pushed (or the same one, if it pushed nothing).
      const head = await this.#d.gh
        .pr(watch.prUrl, this.#d.settings.bots)
        .then((s) => s.headSha)
        .catch(() => null);
      if (head) gstore.updateWatch(row.id, { ciFixSha: head });
    }
    if (origin.kind === "trigger" && (!info.result || info.result.status === "failed")) {
      // A /cook turn that failed or was stopped: kept, so `retry` answers on GitHub (and, in a channel,
      // stays a link there). Anything else the owner writes first is a turn of its own (ownerJoined).
      // Its "working on it" comment says so, unless `ended` already did (a stop or crash: it zeroes
      // progressAt), and `retry` writes its progress there again straight away.
      gstore.setOrigin({ ...origin, progressAt: 0 });
      if (origin.progressAt) await this.#editProgress(row, origin, progressLines.failed);
      return;
    }
    if (origin.auto && info.result && (info.result.status === "needs_input" || origin.joined)) {
      // An automatic review that asks the owner something, or that the owner joined in Slack, carries
      // on in Slack: nobody asked for it on GitHub, so no question (or "answered in Slack") goes on
      // someone else's PR. The owner's own `/cook` there posts an answer.
      await this.#editProgress(row, origin, progressLines.inSlack);
      return;
    }
    if (origin.kind === "trigger" && info.result && info.result.status !== "failed" && info.reply.trim()) {
      // A question asked on GitHub stays tied to it, so an answer from Slack is copied there (ownerJoined).
      // The question replaces the "working on it" comment, so a later answer is a new comment.
      const asks = info.result.status === "needs_input" && !origin.joined;
      if (asks) gstore.setOrigin({ ...origin, progressId: null, progressKind: null });
      const posted = await this.#postAnswer(
        row,
        origin,
        origin.joined ? ghLines.answeredInSlack : info.reply,
        undefined,
        origin.joined ? undefined : info.result,
      );
      // Questions now on GitHub get the ✍️ Answer form in Slack (not a private-value ask: that has its own form).
      if (asks && posted && !info.result.secret) await this.#offerAnswer(row, origin, info.result);
      if (info.quiet) {
        const where =
          origin.commentKind === "review"
            ? `https://github.com/${origin.repo}/pull/${origin.number}`
            : `https://github.com/${origin.repo}/issues/${origin.number}`;
        await this.#d.slack.post(row.channel, anchorOf(row), ghLines.answeredOnGithub(where, `${origin.repo}#${origin.number}`)).catch(() => {});
      }
    }
  }

  /**
   * The agent's progress on a /cook (or requested review) turn: its "working on it" comment on
   * GitHub shows the steps so far, as the Slack status line does. Edited as soon as the first step
   * arrives, then at most every PROGRESS_EVERY_MS. On a public repo (or one whose visibility can't
   * be read) it shows only the minutes: step titles can name private files, tickets or hosts.
   */
  async progress(row: RequestRow, info: { steps: readonly string[]; elapsedMs: number }): Promise<void> {
    const { gh, gstore } = this.#d;
    const o = gstore.origin(row.id);
    if (o?.kind !== "trigger" || o.joined || !o.progressId) return;
    const now = this.#d.now();
    const firstStep = info.steps.length > 0 && !this.#stepsShown.has(o.progressId);
    if (!firstStep && now - (o.progressAt ?? 0) < PROGRESS_EVERY_MS) return;
    // Booked first: a slow or failing edit (or visibility lookup) isn't tried again on every poll.
    gstore.setProgress(row.id, { progressAt: now });
    if (info.steps.length) this.#stepsShown.add(o.progressId);
    const minutes = Math.max(1, Math.round(info.elapsedMs / 60_000));
    const showSteps =
      info.steps.length > 0 &&
      (await this.#repoPrivate(o.repo).catch((err) => (this.#d.log(`can't tell whether ${o.repo} is public; its progress shows no steps`, err), false)));
    // The same text as the Slack status line; with no notes from the agent yet (or none to show), "still working".
    const text = progressLines.update(showSteps ? renderTimeline(info.steps, minutes) : lines.stillWorking(minutes));
    const body = githubBody(text, await this.#sign(), { autoReview: !!o.auto });
    if (!body) return;
    await gh
      .editComment(o.repo, o.progressKind ?? "issue", o.progressId, body)
      .catch((err) => this.#d.log(`progress on ${o.repo}#${o.number} not updated`, err));
  }

  /** A turn was stopped or failed before it replied: the "working on it" comment says so. */
  async ended(row: RequestRow, how: "stopped" | "failed"): Promise<void> {
    const o = this.#d.gstore.origin(row.id);
    if (o?.kind !== "trigger") return;
    // A `retry` writes its progress there again straight away.
    this.#d.gstore.setProgress(row.id, { progressAt: 0 });
    await this.#editProgress(row, o, how === "stopped" ? progressLines.stopped : progressLines.failed);
  }

  /**
   * The agent opened a PR in this conversation: watch it from the start (nothing on it is old).
   * True when the PR card was posted, standing in for the plain "PR opened" message.
   */
  async announcePr(row: RequestRow, prUrl: string): Promise<boolean> {
    if (!parsePrUrl(prUrl)) return false;
    const old = this.#d.gstore.watch(row.id);
    if (old && old.prUrl !== prUrl) await this.#retire(row, old);
    this.#d.gstore.addWatch(row.id, prUrl, false);
    await this.#checkPr(row, this.#d.gstore.watch(row.id)!).catch((err) => this.#d.log(`first look at ${prUrl} failed`, err));
    // No card could be made (GitHub unreachable): the plain message goes instead.
    return !!this.#d.gstore.watch(row.id)?.cardTs;
  }

  // ---- Slack commands -------------------------------------------------------------------------

  /** `stop` in the thread also pauses automatic fixes on its PR. */
  pause(requestId: string): void {
    if (this.#d.gstore.watch(requestId)) this.#d.gstore.updateWatch(requestId, { paused: 1 });
  }

  /**
   * A one-word command in a conversation with a PR (typed, or a button). Returns the reply, or null
   * if it isn't one. The card is redrawn, so its buttons match what's true now.
   */
  async command(row: RequestRow, text: string): Promise<string | null> {
    const m = COMMANDS.exec(text.trim());
    const watch = this.#d.gstore.watch(row.id);
    if (!m || !watch) return null;
    const reply = await this.#run(row, watch, m[1]!.toLowerCase());
    await this.#redraw(row);
    return reply;
  }

  async #run(row: RequestRow, watch: Watch, word: string): Promise<string> {
    const { gstore, gh, settings } = this.#d;
    if (word === "pause") {
      gstore.updateWatch(row.id, { paused: 1 });
      return ghLines.paused;
    }
    if (word === "resume") {
      // A failed review turn's findings go to a fresh turn. A failed /cook kept for `retry` is dropped
      // too, so automatic fixes really are back on (a later `retry` of it answers in Slack only).
      const o = gstore.origin(row.id);
      if (o && row.status !== "running" && row.status !== "queued" && (o.kind !== "trigger" || row.status === "failed")) {
        gstore.clearOrigin(row.id);
        if (o.progressId) this.#stepsShown.delete(o.progressId);
        // A review or CI turn that couldn't reach the agent kept its prompt for `retry`. Dropped with
        // its origin, or it would hold every automatic fix (see heldPrompt). Not one the owner joined:
        // that prompt may be theirs.
        if (o.kind !== "trigger" && !o.joined && row.status === "failed" && row.pendingPrompt) this.#d.store.update(row.id, { pendingPrompt: null });
      }
      gstore.updateWatch(row.id, { paused: 0, rounds: 0, polish: 0, ciFixes: 0, ciSha: null, ciRerun: 0, stuck: null, ciStuck: null });
      return ghLines.resumed(settings.maxRounds);
    }
    try {
      const snap = await gh.pr(watch.prUrl, settings.bots);
      this.#snaps.set(watch.prUrl, snap);
      if (word === "rerun") {
        const ids = runIdsOf(snap.checks.filter((c) => isFailing(c.state)).map((c) => c.url));
        if (ids.length) {
          await gh.rerunFailed(parsePrUrl(watch.prUrl)!.repo, ids);
          this.#snaps.set(watch.prUrl, { ...snap, ci: "PENDING" });
        }
        return ghLines.rerun(ids.length);
      }
      if (!snap.isDraft) return ghLines.alreadyReady;
      await gh.ready(watch.prUrl);
      this.#snaps.set(watch.prUrl, { ...snap, isDraft: false });
      return ghLines.markedReady;
    } catch (err) {
      this.#d.log(`${word} on ${watch.prUrl} failed`, err);
      return ghLines.commandFailed(word === "rerun" ? "rerun CI" : "mark it ready");
    }
  }

  /** True for the widget actions this watcher handles (the rest are Jira's). */
  static handles(action: string): boolean {
    return action.startsWith(ACTION_PREFIX);
  }

  /**
   * The owner pressed a button on the card or a ping. The relay checked who pressed it; the
   * conversation is checked again here. Presses on one conversation run one at a time, so a double
   * click acts once. The reply goes in the thread, as for a typed command; on a ping, the ping's
   * buttons are replaced with it instead, so an old ping can't be pressed twice.
   */
  async onAction(ev: WidgetEvent): Promise<void> {
    const m = /^gh:([\w-]{1,64}):(\d{1,9})$/.exec(ev.ref);
    const command = ev.action.slice(ACTION_PREFIX.length) as GhCommand;
    const answer = ev.action === "gh_answer";
    const row = m ? this.#d.store.get(m[1]!) : undefined;
    if (!m || !row || (!answer && !Object.hasOwn(GH_BUTTONS, command)) || row.requesterId !== this.#d.ownerId() || (ev.channel && ev.channel !== row.channel)) {
      this.#d.log(`ignored a button (${ev.action} ${ev.ref}): not one of this owner's conversations`);
      return;
    }
    // The ✍️ Answer form's ref is `gh:<conversation>:<round>`; the card's is `gh:<conversation>:<PR number>`.
    const act = () => (answer ? this.#answer(row, Number(m[2]), ev.values ?? {}) : this.#press(row, command, Number(m[2]), ev.ts));
    const prev = this.#lanes.get(row.id) ?? Promise.resolve();
    const run = prev.then(act).catch((err) => this.#d.log(`button ${command} on ${row.id} failed`, err));
    this.#lanes.set(row.id, run);
    await run;
    if (this.#lanes.get(row.id) === run) this.#lanes.delete(row.id);
  }

  async #press(row: RequestRow, command: GhCommand, pr: number, ts: string | undefined): Promise<void> {
    const { gstore, slack } = this.#d;
    const watch = gstore.watch(row.id);
    const pingText = ts ? this.#pings.get(ts) : undefined;
    let reply: string;
    // A stale button: another PR is watched in this conversation now, or this one is merged or closed.
    if (!watch || parsePrUrl(watch.prUrl)?.number !== pr || (watch.state && watch.state !== "OPEN")) reply = ghLines.buttonStale;
    else if (command === "retry") {
      const cur = this.#d.store.get(row.id) ?? row;
      if (cur.status !== "failed") reply = ghLines.nothingToRetry;
      else {
        await this.#d.runs.retry(cur);
        reply = ghLines.retrying;
      }
      await this.#redraw(row);
    } else {
      reply = (await this.command(row, command)) ?? ghLines.buttonStale;
    }
    if (ts && pingText) {
      this.#pings.delete(ts);
      const shown = await slack
        .update(row.channel, ts, ghLines.done(pingText, reply))
        .then(() => true)
        .catch(() => false);
      if (shown) return;
    }
    await slack.post(row.channel, anchorOf(row), reply).catch((err) => this.#d.log(`couldn't post a button's reply on ${row.id}`, err));
  }

  /** Redraws the card from the last snapshot (after a command), if there is one. */
  async #redraw(row: RequestRow): Promise<void> {
    const fresh = this.#d.store.get(row.id) ?? row;
    const w = this.#d.gstore.watch(row.id);
    const snap = w && this.#snaps.get(w.prUrl);
    if (!w?.cardTs || !snap) return;
    await this.#card(fresh, w, snap, this.#mine(fresh, w, snap, await this.viewer()), false, false);
  }

  /**
   * Auto-fix only on the owner's own PR, opened during this conversation (the agent's result names
   * the PR, so it could name anyone's), or enrolled (the owner asked with a /cook on their own PR).
   */
  #mine(row: RequestRow, w: Watch, snap: PrSnapshot, viewer: string | null): boolean {
    return !!viewer && snap.author?.toLowerCase() === viewer.toLowerCase() && (!!w.enrolled || (snap.createdAt ?? 0) >= row.createdAt - 60_000);
  }

  /** Buttons for a message about this conversation's PR, when the relay renders them. */
  #buttons(row: RequestRow, prUrl: string, commands: GhCommand[]): Widget | undefined {
    const pr = parsePrUrl(prUrl);
    if (!pr || !commands.length || !this.#d.widgets()) return undefined;
    const ref = `gh:${row.id}:${pr.number}`;
    return {
      buttons: commands.map((c) => ({
        action: `${ACTION_PREFIX}${c}` as WidgetAction,
        label: GH_BUTTONS[c].label,
        ref,
        ...(GH_BUTTONS[c].style ? { style: GH_BUTTONS[c].style } : {}),
      })),
      links: [{ label: "Open on GitHub ↗", url: `https://github.com/${pr.repo}/pull/${pr.number}` }],
    };
  }

  // ---- Polling --------------------------------------------------------------------------------

  /** One pass over everything watched. Safe to call on an interval; overlapping calls are skipped. */
  async poll(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const viewer = await this.viewer();
      if (!viewer) return;
      const { store, gstore } = this.#d;
      await this.#flush();
      // Open PRs this worker hasn't watched yet (from before GitHub support, or missed): what's on
      // them already counts as seen.
      for (const row of store.openPrRequests()) {
        const w = gstore.watch(row.id);
        if (!w || w.prUrl !== row.prUrl) {
          // A /cook moved this PR to a new conversation (this one's Slack thread can't be reached; see
          // #trigger): it's watched from there only, though this conversation still names it.
          const pr = parsePrUrl(row.prUrl!);
          const owner = pr && gstore.linked(`${pr.repo}#${pr.number}`.toLowerCase());
          if (owner && owner !== row.id) continue;
          if (w) await this.#retire(row, w);
          gstore.addWatch(row.id, row.prUrl!, true);
        }
      }
      for (const w of gstore.watches()) {
        if (w.state && w.state !== "OPEN" && !this.#mayReopen(w)) continue;
        const row = store.get(w.requestId);
        if (!row) continue;
        try {
          await this.#checkPr(row, w);
        } catch (err) {
          this.#d.log(`checking ${w.prUrl} failed`, err);
        }
      }
      await this.#scanTriggers(viewer);
      if (this.#d.settings.autoReview) {
        await this.#scanReviewRequests(viewer);
        await this.#scanRereviews();
      }
    } finally {
      this.#polling = false;
    }
  }

  /**
   * A note on each issue linked to the conversation (the one its /cook came from) that the PR it
   * watches is merged. Once per issue and PR; queued, so a GitHub hiccup doesn't lose it.
   */
  async #issueMergedNotes(row: RequestRow, snap: PrSnapshot): Promise<void> {
    const { gstore } = this.#d;
    const keyOf = (url: string) => {
      const p = parsePrUrl(url);
      return p ? `${p.repo}#${p.number}`.toLowerCase() : null;
    };
    const prKey = keyOf(snap.url);
    if (!prKey) return;
    // Links are kept for issues (a /cook there continues the conversation) and for the owner's PRs
    // that are watched (#enroll): only an issue gets the note. Told apart from the watches, with no
    // GitHub call, so a GitHub error can't lose the note (this runs once, at the merge).
    const watchedPrs = new Set(gstore.watches().map((w) => keyOf(w.prUrl)));
    let queued = false;
    for (const target of gstore.linkedTo(row.id)) {
      const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(target);
      if (!m || target === prKey || watchedPrs.has(target)) continue;
      const seenKey = `merged-note:${target}:${prKey}`;
      if (gstore.seen(seenKey)) continue;
      const repo = m[1]!;
      const number = Number(m[2]);
      const body = githubBody(ghLines.issuePrMerged(snap.url, snap.number), await this.#sign());
      gstore.markSeen(seenKey);
      if (!body) continue;
      gstore.enqueue({ requestId: row.id, kind: "comment", repo, number, commentId: null, url: null, outcome: null, body });
      queued = true;
      this.#d.log(`${snap.url} merged: noted on ${repo}#${number}`);
    }
    if (queued) await this.#flush();
  }

  /**
   * A closed PR can be reopened (a merged one can't): read again now and then, for a while after it
   * closed (`updatedAt` stays at its close, as nothing is written while it stays closed).
   */
  #mayReopen(w: Watch): boolean {
    const now = this.#d.now();
    if (w.state !== "CLOSED" || now - w.updatedAt > REOPEN_WINDOW_MS) return false;
    if (now - (this.#reopenChecks.get(w.requestId) ?? 0) < REOPEN_CHECK_MS) return false;
    this.#reopenChecks.set(w.requestId, now);
    return true;
  }

  async #checkPr(row: RequestRow, watch: Watch): Promise<void> {
    const { gh, gstore, settings } = this.#d;
    const viewer = await this.viewer();
    const snap = await gh.pr(watch.prUrl, settings.bots);
    this.#snaps.set(watch.prUrl, snap);
    // Read again after waiting on GitHub: a command (typed or a button) may have changed it meanwhile,
    // and acting on the old copy would undo it (a resumed PR stuck again, a paused one fixed anyway).
    const w = gstore.watch(row.id) ?? watch;
    const now = this.#d.now();
    const head = snap.headSha;
    const patch: Partial<Watch> = { state: snap.state };
    if (head !== w.headSha) Object.assign(patch, { headSha: head, headSeenAt: now });
    const headSeenAt = patch.headSeenAt ?? w.headSeenAt ?? now;
    const who = `<@${row.requesterId}>`;
    const firstLook = !!w.baseline;

    // First look at a PR that was already open: nothing on it now is new.
    if (firstLook) {
      gstore.markSeen(
        ...snap.findings.map((f) => `finding:${f.commentId}`),
        ...snap.botReviews.map((r) => `review:${r.id}`),
        ...snap.changesRequested.map((r) => `human:${r.id}`),
      );
      // Red CI from before: left alone, silently, until a new commit.
      Object.assign(patch, { baseline: 0, readySha: head, ...(isFailing(snap.ci) ? { ciSha: head, ciRerun: 2, ciStuck: `nofix:${head}` } : {}) });
    }

    const mine = this.#mine(row, w, snap, viewer);

    if (w.state === "CLOSED" && snap.state === "OPEN") {
      // Reopened: watched again, and the conversation's own PR check reports its merge or close again.
      this.#reopenChecks.delete(row.id);
      if (row.prUrl === w.prUrl && row.prState !== "OPEN") this.#d.store.update(row.id, { prState: "OPEN", prCheckedAt: now });
      this.#d.log(`${w.prUrl} was reopened: watching it again`);
    }

    if (snap.state !== "OPEN") {
      // Still closed, as already known (a look for a reopen): nothing to write.
      if (w.state === snap.state && head === w.headSha && !firstLook) return;
      await this.#card(row, { ...w, ...patch }, snap, mine, false, firstLook);
      // Merged while watched (not already merged at the first look): the issue the conversation
      // started from says so, since its last word was the reply that opened the PR.
      if (snap.state === "MERGED" && !firstLook) await this.#issueMergedNotes(row, snap);
      gstore.updateWatch(row.id, patch);
      return;
    }

    // Free for an automatic turn: not busy, and not waiting on the owner's answer.
    const idle = row.status !== "running" && row.status !== "queued" && row.status !== "needs_input";
    for (const cr of snap.changesRequested) {
      if (gstore.seen(`human:${cr.id}`)) continue;
      patch.readySha = null;
      if (!mine || (await this.#ping(row, ghLines.changesRequested(who, cr.url ?? snap.url, cr.author)))) gstore.markSeen(`human:${cr.id}`);
    }
    // Reviews with nothing outside the diff need nothing; only their threads do.
    gstore.markSeen(...snap.botReviews.filter((r) => !bodyFindings(r.body)).map((r) => `review:${r.id}`));

    const fresh = snap.findings.filter((f) => !f.resolved && !f.outdated && !gstore.seen(`finding:${f.commentId}`));
    const bodyReviews = snap.botReviews.filter((r) => !gstore.seen(`review:${r.id}`));
    // Something new to look at, or CI went red: the next "ready" is worth saying again.
    if (fresh.length || bodyReviews.length || isFailing(snap.ci)) patch.readySha = null;
    let started = false;
    let cur = w;

    // A failed review turn holds every automatic fix on the PR until `retry` or `resume`, so nothing
    // replaces the turn `retry` would run. So does a failed /cook (its origin is kept for `retry`),
    // until it's retried, the owner writes, or `resume`.
    const heldCook = row.status === "failed" && gstore.origin(row.id)?.kind === "trigger";
    // So does the owner's prompt that never reached the agent (a follow-up that couldn't be sent),
    // until it's retried or the owner writes: the supervisor wouldn't replace it, so it isn't asked.
    const heldPrompt = this.#d.runs.holdsPrompt(row);
    if (mine && !w.paused && idle && !firstLook && w.stuck !== "failed" && !heldCook && !heldPrompt) {
      if (fresh.length || bodyReviews.length) {
        const major = bodyReviews.some((r) => bodyFindings(r.body) === "major") || fresh.some((f) => f.severity === "major");
        if (major && w.rounds >= settings.maxRounds) {
          if (w.stuck === "rounds" || (await this.#ping(row, ghLines.stuckRounds(who, snap.url, settings.maxRounds), this.#buttons(row, snap.url, ["resume"]))))
            patch.stuck = "rounds";
        } else if (!major && w.polish >= MAX_POLISH) {
          // Minor findings after the polish turns are used up: left for the owner (listed when ready).
          gstore.markSeen(...fresh.map((f) => `finding:${f.commentId}`), ...bodyReviews.map((r) => `review:${r.id}`));
        } else {
          const prompt = reviewPrompt({
            requestId: row.id,
            outputsDir: this.#d.runs.outputsDir(row.id),
            snap,
            findings: fresh,
            reviewIds: bodyReviews.map((r) => r.id),
          });
          const items = [...fresh.map((f) => `finding:${f.commentId}`), ...bodyReviews.map((r) => `review:${r.id}`)];
          // Booked before the turn is queued (handled, and its budget used). However the turn ends
          // without a reply (it never starts, fails later in the queue, or the worker restarts),
          // afterReply undoes this.
          const budget = major ? { rounds: w.rounds + 1 } : { polish: w.polish + 1 };
          gstore.markSeen(...items);
          gstore.updateWatch(row.id, budget);
          const how = await this.#auto(row, "review", snap, prompt, items, major);
          if (how === "started") started = true;
          else if (how === "busy") {
            gstore.unsee(...items);
            gstore.updateWatch(row.id, major ? { rounds: w.rounds } : { polish: w.polish });
          }
        }
      }
      // Read again: a review turn that failed to start just now already ended (afterReply set
      // "failed"), and then CI waits too, as for any failed review turn.
      cur = gstore.watch(row.id) ?? w;
      if (!started && cur.stuck !== "failed" && isFailing(snap.ci)) started = await this.#handleCi(row, cur, snap, patch, now);
    }

    // Ready: green CI, every AI finding handled, the reviewers had their look at this commit. Said
    // once, and again only after something new (red CI, new findings, a person asking for changes).
    const waited = now - headSeenAt;
    // No AI review yet at all: give the reviewers longer to start.
    const caughtUp = !snap.botReviews.length ? waited >= READY_NO_REVIEW_MS : botsCaughtUp(snap) ? waited >= READY_MIN_MS : waited >= READY_MAX_WAIT_MS;
    const unhandled =
      snap.findings.some((f) => !f.resolved && !f.outdated && !gstore.seen(`finding:${f.commentId}`)) ||
      snap.botReviews.some((r) => !gstore.seen(`review:${r.id}`));
    const readySaid = patch.readySha !== undefined ? patch.readySha : cur.readySha;
    if (
      mine &&
      idle &&
      !started &&
      !cur.paused &&
      cur.stuck !== "failed" &&
      row.status !== "needs_input" &&
      (snap.ci === "SUCCESS" || (snap.ci === null && !snap.checks.length)) &&
      !unhandled &&
      caughtUp &&
      !readySaid &&
      !snap.changesPending
    ) {
      const open = openList(snap, gstore.findings(snap.url));
      if (
        await this.#ping(
          row,
          ghLines.ready(who, snap.url, open.text, snap.isDraft, open.unanswered),
          this.#buttons(row, snap.url, snap.isDraft ? ["ready"] : []),
        )
      )
        patch.readySha = head;
    }

    await this.#card(row, { ...cur, ...patch }, snap, mine, started, firstLook);
    gstore.updateWatch(row.id, patch);
  }

  /** Red CI: rerun the failed jobs once, then let the agent fix it, within the budget. */
  async #handleCi(row: RequestRow, w: Watch, snap: PrSnapshot, patch: Partial<Watch>, now: number): Promise<boolean> {
    const { gh, settings } = this.#d;
    const who = `<@${row.requesterId}>`;
    const failing = snap.checks.filter((c) => isFailing(c.state));
    let stage = w.ciRerun;
    if (w.ciSha !== snap.headSha) {
      // A commit the agent pushed as a CI fix goes straight to fixing again: no second rerun.
      stage = w.ciRerun === 2 && w.ciFixSha === snap.headSha ? 1 : 0;
      Object.assign(patch, { ciSha: snap.headSha, ciRerun: stage, ciAt: stage === 1 ? 0 : now });
    }
    const ciAt = patch.ciAt !== undefined ? patch.ciAt : w.ciAt;

    // Also failing on the base branch: not this PR's fault.
    if (failing.length && failing.every((c) => snap.baseFailing.includes(c.name))) {
      if (
        w.ciStuck === `base:${snap.headSha}` ||
        (await this.#ping(
          row,
          ghLines.baseRed(
            who,
            snap.url,
            failing.map((c) => c.name),
          ),
        ))
      )
        patch.ciStuck = `base:${snap.headSha}`;
      return false;
    }
    if (stage === 0) {
      const ids = runIdsOf(failing.map((c) => c.url));
      let rerun = false;
      if (ids.length) {
        rerun = await gh
          .rerunFailed(parsePrUrl(snap.url)!.repo, ids)
          .then(() => true)
          .catch((err) => (this.#d.log(`rerun on ${snap.url} failed`, err), false));
      }
      // Nothing was rerun (CI outside Actions, or the rerun was refused): a fix comes next time.
      Object.assign(patch, { ciRerun: 1, ciAt: rerun ? now : 0 });
      return false;
    }
    if (stage === 1) {
      if (now - (ciAt ?? 0) < RERUN_WAIT_MS) return false;
      // A fix turn on this commit couldn't start (the owner was told): not again every minute.
      if (w.ciStuck === `nofix:${snap.headSha}`) return false;
      if (failing.every((c) => isInfraFailure(c.state))) {
        if (
          w.ciStuck === `infra:${snap.headSha}` ||
          (await this.#ping(
            row,
            ghLines.infraRed(
              who,
              snap.url,
              failing.map((c) => c.name),
            ),
            this.#buttons(row, snap.url, ["rerun"]),
          ))
        )
          patch.ciStuck = `infra:${snap.headSha}`;
        return false;
      }
      if (w.ciFixes >= settings.maxCiFixes) {
        if (w.ciStuck === "ci" || (await this.#ping(row, ghLines.stuckCi(who, snap.url, settings.maxCiFixes), this.#buttons(row, snap.url, ["resume"]))))
          patch.ciStuck = "ci";
        return false;
      }
      const prompt = ciPrompt({ requestId: row.id, outputsDir: this.#d.runs.outputsDir(row.id), snap });
      const how = await this.#auto(row, "ci", snap, prompt);
      // Never reached the agent: the owner was tagged with why; don't try again on this commit.
      if (how === "failed") patch.ciStuck = `nofix:${snap.headSha}`;
      if (how !== "started") return false;
      Object.assign(patch, { ciRerun: 2, ciFixes: w.ciFixes + 1 });
      return true;
    }
    // Stage 2: a fix turn ran on this commit and pushed nothing (no new commit): say why, once.
    if (w.ciStuck === `nofix:${snap.headSha}` || (await this.#ping(row, ghLines.ciNotFixed(who, snap.url, w.note), this.#buttons(row, snap.url, ["rerun"]))))
      patch.ciStuck = `nofix:${snap.headSha}`;
    return false;
  }

  /**
   * Starts an automatic turn. "busy": the conversation wasn't free (try next poll). "failed": it was
   * queued but couldn't reach the agent (the supervisor tagged the owner with why); its origin is
   * kept so `retry` runs it quietly.
   */
  async #auto(
    row: RequestRow,
    kind: "review" | "ci",
    snap: PrSnapshot,
    prompt: string,
    items: string[] = [],
    major = false,
  ): Promise<"started" | "busy" | "failed"> {
    const { gstore, runs, store } = this.#d;
    const pr = parsePrUrl(snap.url)!;
    // Another turn's origin may still be here (its end being handled: see the supervisor's #ending):
    // put back if this turn is refused, so that turn's afterReply still finds its own.
    const prev = gstore.origin(row.id);
    gstore.setOrigin({
      requestId: row.id,
      kind,
      repo: pr.repo,
      number: pr.number,
      commentId: null,
      commentKind: null,
      items: JSON.stringify(items),
      major: major ? 1 : 0,
    });
    const ok = await runs.submitAuto(row, prompt).catch((err) => {
      this.#d.log(`starting a ${kind} turn for ${row.id} failed`, err);
      return false;
    });
    if (!ok) {
      if (prev) gstore.setOrigin(prev);
      else gstore.clearOrigin(row.id);
      return "busy";
    }
    gstore.updateWatch(row.id, { lastAuto: kind });
    if (store.get(row.id)?.status === "failed") {
      this.#d.log(`${kind} turn for ${snap.url} couldn't start`);
      return "failed";
    }
    this.#d.log(`${kind} turn started for ${snap.url}`);
    return "started";
  }

  /** The agent's reply on each finding, queued for GitHub (masked, marked); fixed threads get resolved. */
  /** Returns the turn's items (`finding:…`, `review:…`) that got a reply. */
  async #postFindingReplies(row: RequestRow, origin: Origin, result: AgentResult | null): Promise<Set<string>> {
    const { gstore } = this.#d;
    const replied = new Set<string>();
    const prUrl = gstore.watch(row.id)?.prUrl;
    if (!prUrl || !result?.findings?.length) return replied;
    const snap = this.#snaps.get(prUrl) ?? (await this.#d.gh.pr(prUrl, this.#d.settings.bots).catch(() => undefined));
    const byUrl = new Map((snap?.findings ?? []).map((f) => [f.url, f]));
    const bots = new Map([...byUrl].map(([url, f]) => [url, f.bot]));
    // Only findings this turn was given: the agent's list can't close any other thread.
    const given = origin.items ? new Set(JSON.parse(origin.items) as string[]) : null;
    /** The item a finding's URL stands for, when known. */
    const itemOf = (url: string) => {
      const t = byUrl.get(url);
      if (t) return `finding:${t.commentId}`;
      const review = /pullrequestreview-(\d+)/.exec(url)?.[1];
      return review ? `review:${review}` : null;
    };
    const wasGiven = (url: string) => {
      if (!given) return true;
      const item = itemOf(url);
      return !!item && given.has(item);
    };
    const signer = await this.#sign();
    for (const f of result.findings) {
      if (!wasGiven(f.url)) {
        this.#d.log(`ignoring a reply for ${f.url}: not one this turn was given`);
        continue;
      }
      gstore.recordFinding({ url: f.url, prUrl, bot: bots.get(f.url) ?? "unknown", outcome: f.outcome, reason: f.reason ?? null });
      const body = githubBody(f.reply ?? (f.outcome === "fixed" ? "Fixed." : `Not changed: ${f.reason ?? "see the PR"}.`), signer);
      if (body)
        gstore.enqueue({ requestId: row.id, kind: "finding", repo: origin.repo, number: origin.number, commentId: null, url: f.url, outcome: f.outcome, body });
      const item = itemOf(f.url);
      if (item) replied.add(item);
    }
    await this.#flush();
    return replied;
  }

  /** A /cook answer, queued for where it was asked. */
  /**
   * Posts on GitHub where the /cook was written (through the outbox). False when it looked like it
   * held a token and wasn't posted: Slack is told with `blocked` (the agent's answer by default).
   */
  async #postAnswer(row: RequestRow, origin: Origin, reply: string, blocked = ghLines.secretBlocked, review?: LineReview): Promise<boolean> {
    // A review (it has a merge verdict or a risk) opens with a note that it's AI's and may be wrong;
    // an automatic one says why it was written.
    const body = githubBody(reply, await this.#sign(), { autoReview: !!origin.auto && !origin.joined, aiReview: !!(review?.merge || review?.risk) });
    if (!body) {
      const where = `https://github.com/${origin.repo}/issues/${origin.number}`;
      await this.#d.slack.post(row.channel, anchorOf(row), blocked(`<@${row.requesterId}>`, where)).catch(() => {});
      await this.#editProgress(row, origin, progressLines.secret);
      return false;
    }
    // A review with comments on lines: one GitHub review carries the summary and the line comments,
    // and replaces the "working on it" comment, so the answer is one item on the PR (ADR 0005). Not
    // for a /cook written in a review thread: its answer is a reply there.
    if (origin.commentKind !== "review" && origin.progressKind !== "review") {
      const payload = await this.#linePayload(origin, review);
      if (payload?.comments.length) {
        this.#d.gstore.enqueue({
          requestId: row.id,
          kind: "review",
          repo: origin.repo,
          number: origin.number,
          commentId: null,
          url: null,
          outcome: null,
          body: JSON.stringify({ ...payload, summary: body, ...(origin.progressId ? { progressId: origin.progressId } : {}) }),
        });
        await this.#flush();
        return true;
      }
    }
    // The answer replaces the "working on it" comment.
    if (origin.progressId) {
      this.#d.gstore.enqueue({
        requestId: row.id,
        kind: origin.progressKind === "review" ? "edit-review" : "edit-issue",
        repo: origin.repo,
        number: origin.number,
        commentId: origin.progressId,
        url: null,
        outcome: null,
        body,
      });
      await this.#enqueueLineComments(row, origin, review);
      await this.#flush();
      return true;
    }
    const inThread = origin.commentKind === "review" && !!origin.commentId;
    this.#d.gstore.enqueue({
      requestId: row.id,
      kind: inThread ? "reply" : "comment",
      repo: origin.repo,
      number: origin.number,
      commentId: inThread ? origin.commentId : null,
      url: null,
      outcome: null,
      body,
    });
    await this.#enqueueLineComments(row, origin, review);
    await this.#flush();
    return true;
  }

  /** The line comments of a result as a review, masked and capped; null when there's nothing to post. */
  async #linePayload(origin: Origin, result: LineReview | undefined): Promise<ReviewPayload | null> {
    if (!result?.comments?.length) return null;
    // The commit the agent read, so a push since doesn't shift the lines; without one, the head now
    // (as close to what it read as the worker can tell). Unknown: GitHub uses the latest.
    const commit = result.commit ?? (await this.#d.gh.prHead?.(origin.repo, origin.number).catch(() => undefined))?.sha;
    // #postAnswer has already signed its summary, so the signer is known.
    return reviewPayload(result.comments, this.#signer, { commit, leftOut: { overCap: result.commentsOverCap } });
  }

  /** A review's findings on the lines they're about: one comment-only GitHub review, posted after the summary. */
  async #enqueueLineComments(row: RequestRow, origin: Origin, result: LineReview | undefined): Promise<void> {
    const review = await this.#linePayload(origin, result);
    if (!review) return;
    this.#d.gstore.enqueue({
      requestId: row.id,
      kind: "review",
      repo: origin.repo,
      number: origin.number,
      commentId: null,
      url: null,
      outcome: null,
      body: JSON.stringify(review),
    });
  }

  // ---- The ✍️ Answer form for a /cook turn's questions -----------------------------------------

  /** Where a /cook was written, as a link and a label ("acme/app#3"). */
  #where(origin: Origin): { url: string; label: string } {
    const url =
      origin.commentKind === "review" ? `https://github.com/${origin.repo}/pull/${origin.number}` : `https://github.com/${origin.repo}/issues/${origin.number}`;
    return { url, label: `${origin.repo}#${origin.number}` };
  }

  /** A /cook turn asked something on GitHub: a new round of questions, with its form in the Slack thread. */
  async #offerAnswer(row: RequestRow, origin: Origin, result: AgentResult): Promise<void> {
    if (!this.#d.answerForm()) return;
    const questions = (result.questions ?? []).map((q) => redactText(q));
    const options = (result.options ?? []).map((o) => o.map((c) => redactText(c)));
    const seq = this.#d.gstore.openAsk(row.id, { questions, options });
    const { url, label } = this.#where(origin);
    const text = ghLines.answerOffer(url, label);
    const widget = answerWidget("gh_answer", `gh:${row.id}:${seq}`, ghLines.answerIntro, questions, options);
    const ts = await this.#d.slack
      .post(row.channel, anchorOf(row), text, { widget })
      .catch((err) => this.#d.log(`couldn't post the answer form on ${row.id}`, err));
    if (ts) this.#d.gstore.setAskMessage(row.id, { channel: row.channel, ts, text });
  }

  /**
   * Closes a conversation's round of questions: a click on its form is refused from now on, and the
   * form's button comes off (with `note`). The round is closed before the first await.
   */
  async #closeAsk(requestId: string, note = ghLines.answerClosed): Promise<void> {
    const m = this.#d.gstore.closeAsk(requestId);
    if (!m) return;
    await this.#d.slack.update(m.channel, m.ts, `${m.text}\n${note}`).catch((err) => this.#d.log(`couldn't close the answer form on ${requestId}`, err));
  }

  /**
   * The owner sent the ✍️ Answer form: copied to GitHub (masked; not if it looks like a token) and
   * sent to the agent, whose reply goes to GitHub too. Only the open round's form counts: one
   * already sent, replaced by newer questions, or answered in Slack is refused.
   */
  async #answer(row: RequestRow, seq: number, values: Record<string, string>): Promise<void> {
    const { gstore, store, slack } = this.#d;
    const cur = store.get(row.id) ?? row;
    const origin = gstore.origin(row.id);
    const ask = gstore.ask(row.id);
    if (origin?.kind !== "trigger" || origin.joined || cur.status !== "needs_input" || !ask || ask.seq !== seq) {
      await slack.post(row.channel, anchorOf(row), ghLines.staleAsk).catch(() => {});
      return;
    }
    // Masked here too: the relay masks form values, and nothing unmasked should reach the agent or GitHub.
    const text = redactText(answerText(ask.questions, values));
    if (!text) return;
    // Claimed first (the round closes before #closeAsk's first await), so a second send of this form is refused.
    await this.#closeAsk(row.id);
    const { url, label } = this.#where(origin);
    const copied = await this.#postAnswer(cur, origin, ghLines.fromSlack(text), ghLines.answerSecretBlocked);
    if (copied) await slack.post(row.channel, anchorOf(row), ghLines.formAnswer(url, label, cur.channelKind === "dm" ? text : undefined)).catch(() => {});
    const ownerId = this.#d.ownerId();
    // As "github": the turn stays this /cook's (not the owner joining it in Slack), so its reply goes to GitHub.
    await this.#d.runs.submitFollowUp(store.get(row.id) ?? cur, { id: ownerId, name: await slack.userName(ownerId) }, [text], undefined, undefined, "github");
  }

  /** Replaces the "working on it" comment's text (no-op when there's none). */
  async #editProgress(row: RequestRow, origin: Origin, text: string): Promise<void> {
    if (!origin.progressId) return;
    const body = githubBody(text, await this.#sign(), { autoReview: !!origin.auto && !origin.joined });
    if (!body) return;
    this.#d.gstore.enqueue({
      requestId: row.id,
      kind: origin.progressKind === "review" ? "edit-review" : "edit-issue",
      repo: origin.repo,
      number: origin.number,
      commentId: origin.progressId,
      url: null,
      outcome: null,
      body,
    });
    await this.#flush();
  }

  /**
   * Posts the "working on it" comment where a /cook was written (its review thread, or the
   * conversation), or on the PR for a requested review. Null when it couldn't be posted: the
   * answer is then a new comment, as before.
   */
  async #startProgress(
    origin: Pick<Origin, "repo" | "number" | "commentId" | "commentKind" | "auto">,
  ): Promise<Pick<Origin, "progressId" | "progressKind" | "progressAt">> {
    // A public repo's comment doesn't promise steps: they aren't shown there (see progress).
    const isPrivate = await this.#repoPrivate(origin.repo).catch(() => false);
    const body = githubBody(isPrivate ? progressLines.start : progressLines.startPublic, await this.#sign(), { autoReview: !!origin.auto });
    if (!body) return {};
    const inThread = origin.commentKind === "review" && !!origin.commentId;
    try {
      const id = inThread
        ? await this.#d.gh.replyToReview(origin.repo, origin.number, origin.commentId!, body)
        : await this.#d.gh.comment(origin.repo, origin.number, body);
      return id ? { progressId: id, progressKind: inThread ? "review" : "issue", progressAt: this.#d.now() } : {};
    } catch (err) {
      this.#d.log(`"working on it" not posted on ${origin.repo}#${origin.number}`, err);
      return {};
    }
  }

  /**
   * Whether a repo is private (or internal), reused for VISIBILITY_TTL_MS. Throws when GitHub can't
   * say: callers treat that as public. A failed lookup isn't cached.
   */
  async #repoPrivate(repo: string): Promise<boolean> {
    const key = repo.toLowerCase();
    const now = this.#d.now();
    const known = this.#visibility.get(key);
    if (known && now - known.at < VISIBILITY_TTL_MS) return known.private;
    const isPrivate = await this.#d.gh.repoPrivate(repo);
    this.#visibility.set(key, { private: isPrivate, at: now });
    return isPrivate;
  }

  /** Sends what's waiting for GitHub. A post that keeps failing is given up after a few polls, and the owner told. */
  async #flush(): Promise<void> {
    // One at a time: a turn ending (supervisor timer) and a poll (GitHub timer) can both flush.
    if (this.#flushing) return;
    this.#flushing = true;
    try {
      await this.#flushOnce();
    } finally {
      this.#flushing = false;
    }
  }

  async #flushOnce(): Promise<void> {
    const { gh, gstore, store, settings } = this.#d;
    const snaps = new Map<string, PrSnapshot>();
    for (const item of gstore.outbox()) {
      try {
        if (item.kind === "comment") await gh.comment(item.repo, item.number, item.body);
        else if (item.kind === "edit-issue" || item.kind === "edit-review") {
          try {
            await gh.editComment(item.repo, item.kind === "edit-review" ? "review" : "issue", item.commentId!, item.body);
          } catch (err) {
            // The "working on it" comment was deleted: a new comment instead.
            if (!/\b404\b|Not Found/i.test(String(err))) throw err;
            await gh.comment(item.repo, item.number, item.body);
          }
        } else if (item.kind === "reply") await gh.replyToReview(item.repo, item.number, item.commentId!, item.body);
        else if (item.kind === "review") {
          // After the summary: while an earlier post of this request waits (backing off), so does this.
          if (gstore.waitingBefore(item.id, item.requestId)) continue;
          const review = JSON.parse(item.body) as ReviewPayload;
          if (review.summary) await this.#postSummaryReview(item, review);
          else if (item.replied) {
            // The review posted on an earlier try; what's saved is exactly what's left to post.
            if (review.comments.length) await gh.comment(item.repo, item.number, reviewFallback(review, { beside: true }));
          } else if (!review.comments.length) {
            // Every line comment was left out: the note saying so still goes on the PR.
            await gh.comment(item.repo, item.number, review.body);
          } else {
            // Comments on lines the diff doesn't show would make GitHub refuse the whole review, so
            // those go in one PR comment and the rest on the diff. Unknown lines: all are tried.
            const shown = await gh
              .diffLines?.(item.repo, item.number)
              .catch((err) => (this.#d.log(`couldn't read the diff of ${item.repo}#${item.number}`, err), null));
            const fits = (c: ReviewPayload["comments"][number]) => {
              if (!shown) return true;
              const lines = shown.get(c.path);
              if (!lines) return false;
              for (let n = c.start_line ?? c.line; n <= c.line; n++) if (!lines.has(n)) return false;
              return true;
            };
            let rest = review.comments.filter((c) => !fits(c));
            let beside = false;
            const onDiff = review.comments.filter(fits);
            if (onDiff.length) {
              try {
                if (!gh.review) throw new Error("no review support (422)");
                await gh.review(item.repo, item.number, { ...review, comments: onDiff });
                // Saved with the review's success, so a retry posts exactly this rest, never the
                // review again, whatever the diff says by then.
                gstore.reviewPosted(item.id, JSON.stringify({ ...review, comments: rest }));
                beside = true;
              } catch (err) {
                // GitHub still refused a line (422): every comment goes in the PR comment. Anything
                // else (a network blip) is tried again as usual.
                if (!/\b422\b|Unprocessable|Validation Failed/i.test(String(err))) throw err;
                this.#d.log(`line comments on ${item.repo}#${item.number} didn't fit the diff; posting them as one comment`, err);
                rest = review.comments;
              }
            }
            if (rest.length) await gh.comment(item.repo, item.number, reviewFallback({ ...review, comments: rest }, { beside }));
          }
        } else {
          const prUrl = `https://github.com/${item.repo}/pull/${item.number}`;
          if (!snaps.has(prUrl)) snaps.set(prUrl, await gh.pr(prUrl, settings.bots));
          const thread = snaps.get(prUrl)!.findings.find((t) => t.url === item.url);
          // Its reply was posted, and the thread has since dropped out of what GitHub lists (the last
          // 100): nothing is left to post, so the reply isn't posted again as a comment.
          if (!thread && item.replied) this.#d.log(`not resolving ${item.url}: its thread is no longer listed`);
          // Not a thread (a note in a review's body): a PR comment that links it.
          else if (!thread) await gh.comment(item.repo, item.number, `About ${item.url}:\n\n${item.body}`);
          else {
            // The reply once only; if resolving fails, only that is tried again.
            if (!item.replied) {
              await gh.replyToReview(item.repo, item.number, thread.commentId, item.body);
              gstore.markReplied(item.id);
            }
            if (item.outcome === "fixed" && !thread.resolved) await gh.resolveThread(thread.threadId);
          }
        }
        gstore.delivered(item.id);
      } catch (err) {
        this.#d.log(`posting on ${item.repo}#${item.number} failed`, err);
        if (this.#d.now() - item.createdAt < OUTBOX_GIVE_UP_MS) {
          gstore.failedTry(item.id, Math.min(60, 2 ** item.attempts) * 60_000);
          continue;
        }
        // Given up: dropped once the owner has been told. A ping Slack didn't take is tried again, for
        // a day at most (Slack may refuse it for good, e.g. an archived channel).
        const row = store.get(item.requestId);
        const where = `https://github.com/${item.repo}/${item.kind === "finding" ? "pull" : "issues"}/${item.number}`;
        const told = !row || (await this.#ping(row, ghLines.postFailed(`<@${row.requesterId}>`, where, item.kind === "finding" ? "finding" : "answer")));
        if (told || this.#d.now() - item.createdAt >= OUTBOX_GIVE_UP_MS + 24 * 3600_000) gstore.delivered(item.id);
        else gstore.failedTry(item.id, 60_000);
      }
    }
  }

  /**
   * A review that carries the answer: the summary as its body and the line comments on the diff, in
   * one GitHub review; then the "working on it" comment goes. Lines the diff doesn't show go in one
   * PR comment beside it. If none can go on the diff (or GitHub refuses one, 422), it's as before
   * the single review: the summary in the "working on it" comment, and the line comments in one PR
   * comment. Each step is saved as it succeeds, so a retry neither repeats nor drops anything.
   */
  async #postSummaryReview(item: OutboxItem, review: ReviewPayload): Promise<void> {
    const { gh, gstore } = this.#d;
    // The review posted on an earlier try: what's saved is exactly what's left to post, including the
    // "working on it" comment if the worker stopped before it went.
    if (item.replied) {
      if (review.progressId) await this.#dropProgress(item, review);
      if (review.comments.length) await gh.comment(item.repo, item.number, reviewFallback(review, { beside: true }));
      return;
    }
    // The summary went in as a comment on an earlier try: only the line comments are left.
    if (review.summaryPosted) {
      await gh.comment(item.repo, item.number, reviewFallback(review));
      return;
    }
    // Comments on lines the diff doesn't show would make GitHub refuse the whole review.
    const shown = await gh
      .diffLines?.(item.repo, item.number)
      .catch((err) => (this.#d.log(`couldn't read the diff of ${item.repo}#${item.number}`, err), null));
    const fits = (c: ReviewPayload["comments"][number]) => {
      if (!shown) return true;
      const lines = shown.get(c.path);
      if (!lines) return false;
      for (let n = c.start_line ?? c.line; n <= c.line; n++) if (!lines.has(n)) return false;
      return true;
    };
    const onDiff = review.comments.filter(fits);
    const rest = review.comments.filter((c) => !fits(c));
    let posted = false;
    if (onDiff.length) {
      try {
        if (!gh.review) throw new Error("no review support (422)");
        await gh.review(item.repo, item.number, { ...review, body: reviewBody(review), comments: onDiff });
        posted = true;
      } catch (err) {
        // GitHub still refused a line: as before the single review. Anything else is tried again.
        if (!/\b422\b|Unprocessable|Validation Failed/i.test(String(err))) throw err;
        this.#d.log(`line comments on ${item.repo}#${item.number} didn't fit the diff; posting them as one comment`, err);
      }
    }
    if (posted) {
      const left = { ...review, comments: rest };
      gstore.reviewPosted(item.id, JSON.stringify(left));
      await this.#dropProgress(item, left);
      if (rest.length) await gh.comment(item.repo, item.number, reviewFallback({ ...review, comments: rest }, { beside: true }));
      return;
    }
    // Nothing on the diff: the summary where the answer always went, then every line comment in one PR comment.
    let edited = false;
    if (review.progressId) {
      try {
        await gh.editComment(item.repo, "issue", review.progressId, review.summary!);
        edited = true;
      } catch (err) {
        // The "working on it" comment was deleted: a new comment instead.
        if (!/\b404\b|Not Found/i.test(String(err))) throw err;
      }
    }
    if (!edited) await gh.comment(item.repo, item.number, review.summary!);
    gstore.rewrite(item.id, JSON.stringify({ ...review, summaryPosted: true }));
    await gh.comment(item.repo, item.number, reviewFallback(review));
  }

  /**
   * The "working on it" comment a posted review replaced: deleted, or, if GitHub won't, pointing at
   * the review. Then forgotten (saved), so a retry for what's left doesn't touch it again.
   * `left` is what's saved for the item (a posted review: replied).
   */
  async #dropProgress(item: OutboxItem, left: ReviewPayload): Promise<void> {
    const progressId = left.progressId;
    if (!progressId) return;
    const { gh, gstore } = this.#d;
    let deleted = false;
    try {
      if (!gh.deleteComment) throw new Error("no delete support");
      await gh.deleteComment(item.repo, progressId);
      deleted = true;
    } catch (err) {
      this.#d.log(`couldn't delete the "working on it" comment on ${item.repo}#${item.number}`, err);
    }
    const body = !deleted && githubBody(progressLines.reviewPosted, this.#signer);
    if (body) await gh.editComment(item.repo, "issue", progressId, body).catch((err) => this.#d.log(`couldn't edit it either`, err));
    const { progressId: _gone, ...rest } = left;
    gstore.rewrite(item.id, JSON.stringify(rest));
  }

  /** Edits the PR card, or posts it the first time there's something to show. */
  async #card(row: RequestRow, w: Watch, snap: PrSnapshot, mine: boolean, starting: boolean, firstLook: boolean): Promise<void> {
    const { gstore, slack, settings } = this.#d;
    const origin = gstore.origin(row.id);
    const working = origin && origin.kind !== "trigger" && (starting || row.status === "running" || row.status === "queued") ? origin.kind : null;
    // The Jira work puts the ticket on the conversation (jiraKey); without it, a key in the branch or title.
    const ticket = (row as RequestRow & { jiraKey?: string | null }).jiraKey ?? ticketKey(snap);
    const input = { snap, watch: w, outcomes: gstore.findings(snap.url), working, maxRounds: settings.maxRounds, ticket, mine };
    const text = `<@${row.requesterId}> ${renderCard(input)}`;
    const controls = cardControls(input);
    // Someone else's PR (only watched) gets no buttons, not even the link: the card has the link.
    const buttons = this.#buttons(row, snap.url, controls.commands);
    const key = JSON.stringify([text, controls.footer, buttons ? controls.commands : null]);
    if (key === w.cardKey || (!w.cardKey && text === w.cardText && !w.cardTs)) return;
    // A PR that was open before GitHub support: no card until something changes on it.
    if (!w.cardTs && firstLook) {
      gstore.updateWatch(row.id, { cardText: text, cardKey: key });
      return;
    }
    try {
      let cardTs = w.cardTs;
      const footer = controls.footer || undefined;
      if (cardTs) await slack.update(row.channel, cardTs, text, buttons, footer);
      // The card announces the PR: in a channel it's also sent to the channel, as that message was.
      else cardTs = (await slack.post(row.channel, anchorOf(row), text, { footer, widget: buttons, broadcast: row.channelKind !== "dm" })) ?? null;
      gstore.updateWatch(row.id, { cardText: text, cardKey: key, cardTs });
    } catch (err) {
      this.#d.log(`card update failed for ${row.id}`, err);
    }
  }

  /** A message that tags the owner. False when Slack didn't take it (then it's tried again next poll). */
  /** A conversation moved on to another PR: one PR is watched per conversation, so the old card says so. */
  async #retire(row: RequestRow, old: Watch): Promise<void> {
    if (!old.cardTs || !old.cardText || (old.state && old.state !== "OPEN")) return;
    await this.#d.slack.update(row.channel, old.cardTs, `${old.cardText}\n${ghLines.retired}`).catch(() => {});
  }

  async #ping(row: RequestRow, text: string, widget?: Widget): Promise<boolean> {
    try {
      const ts = await this.#d.slack.post(row.channel, anchorOf(row), text, widget ? { widget } : {});
      // Kept so a press can rewrite the ping with what happened (in memory: after a restart, the
      // relay's buttons have expired anyway).
      if (ts && widget) this.#pings.set(ts, text);
      return !!ts;
    } catch (err) {
      this.#d.log(`ping failed for ${row.id}`, err);
      return false;
    }
  }

  // ---- /cook on GitHub ------------------------------------------------------------------------

  /**
   * The owner's own /cook comments, in any repo they can see: read from their activity feed, plus
   * the ones still waiting for their turn.
   */
  async #scanTriggers(viewer: string): Promise<void> {
    const { gh, gstore } = this.#d;
    const now = this.#d.now();
    // First time: from now on, no backlog.
    let start = gstore.cursor(FEED_CURSOR);
    if (!start) {
      start = new Date(now - 60_000).toISOString();
      gstore.setCursor(FEED_CURSOR, start);
    }
    let fresh: GhComment[] = [];
    try {
      fresh = await gh.myComments(viewer, Math.max(Date.parse(start), now - TRIGGER_MAX_AGE_MS));
    } catch (err) {
      this.#d.log("reading the owner's GitHub activity failed", err);
    }
    // The feed can lag by minutes: the comment lists of the repos the owner works in don't.
    const since = new Date(Math.max(Date.parse(start), now - COMMENT_LOOKBACK_MS)).toISOString();
    fresh.push(...(await this.#repoComments(viewer, since, now)));
    fresh.sort((a, b) => a.createdAt - b.createdAt);
    // Waiting ones first (oldest first), then new ones; each comment once.
    const todo = new Map<string, GhComment>();
    for (const c of [...gstore.pending(), ...fresh]) {
      const key = `comment:${c.kind}:${c.id}`;
      if (!todo.has(key)) todo.set(key, c);
    }
    for (const [key, c] of todo) {
      const wait = await this.#consider(key, c, viewer, now);
      if (wait && !gstore.seen(key)) gstore.pend(key, c);
      else gstore.unpend(key);
    }
  }

  /**
   * The owner's comments updated since `since` in the repos they're active in (from their feed,
   * re-listed every 10 minutes) and the repos of the PRs being watched. A repo that can't be read is
   * skipped this time; the feed still covers it.
   */
  async #repoComments(viewer: string, since: string, now: number): Promise<GhComment[]> {
    const { gh, gstore } = this.#d;
    if (!gh.repoComments) return [];
    if (gh.activeRepos && now - this.#activeReposAt >= COMMENT_REPOS_EVERY_MS) {
      try {
        this.#activeRepos = await gh.activeRepos(viewer);
        this.#activeReposAt = now;
      } catch (err) {
        this.#d.log("listing the owner's GitHub repos failed", err);
      }
    }
    const repos: string[] = [];
    const add = (r: string) => {
      if (repos.length < COMMENT_REPOS_MAX && !repos.some((x) => x.toLowerCase() === r.toLowerCase())) repos.push(r);
    };
    for (const w of gstore.watches()) {
      const pr = parsePrUrl(w.prUrl);
      if (pr && (!w.state || w.state === "OPEN")) add(pr.repo);
    }
    for (const r of this.#activeRepos) add(r);
    const out: GhComment[] = [];
    for (const repo of repos) {
      try {
        const list = await gh.repoComments(repo, since);
        out.push(...list.filter((c) => c.author.toLowerCase() === viewer.toLowerCase()));
      } catch (err) {
        this.#d.log(`reading comments in ${repo} failed`, err);
      }
    }
    return out;
  }

  /** Handles one comment of the owner's. True: not done yet, try it again next time. */
  async #consider(key: string, c: GhComment, viewer: string, now: number): Promise<boolean> {
    const { gh, gstore } = this.#d;
    if (gstore.seen(key) || c.authorType === "Bot" || c.author.toLowerCase() !== viewer.toLowerCase()) return false;
    const text = parseTrigger(c.body);
    if (text === null) return false;
    const target = `${c.repo}#${c.number}`.toLowerCase();
    // A /cook on a PR always starts a fresh conversation (and agent thread): a review is more reliable
    // without the context of the work it reviews. On an issue it continues the one already there.
    const requestId = c.onPr ? undefined : gstore.linked(target);
    // Edited by someone other than the owner (or GitHub won't say who): not a request. REST's
    // updated_at can't tell this (a comment in a submitted review is "updated" at submit time),
    // so GitHub is asked who edited it, only for comments that would trigger.
    if (c.updatedAt !== c.createdAt) {
      let editor: string | null;
      try {
        editor = await gh.editedBy(c.nodeId);
      } catch (err) {
        // GitHub didn't answer: try again next time, don't drop it.
        this.#d.log(`checking who edited ${c.url} failed`, err);
        return true;
      }
      if (editor !== null && editor.toLowerCase() !== viewer.toLowerCase()) {
        gstore.markSeen(key);
        return false;
      }
    }
    const acked = gstore.seen(`ack:${key}`);
    // Too old when first seen (written while the worker was off for long): not a request.
    if (!acked && now - c.createdAt > TRIGGER_MAX_AGE_MS) {
      gstore.markSeen(key);
      return false;
    }
    const done = await this.#trigger(c, text, requestId, acked, viewer).catch((err) => {
      this.#d.log(`picking up ${c.url} failed`, err);
      return false;
    });
    if (done) gstore.markSeen(key);
    return !done;
  }

  // ---- Review requests ---------------------------------------------------------------------------

  /**
   * PRs where the owner's review was requested: each new one that passes #autoReviewGate gets a
   * conversation in the owner's DM that reviews it, and the review is posted on the PR with a notice
   * that it's automatic. Requests already there the first time are left alone (no backlog), and each
   * PR's request starts one review; its new commits are re-reviewed by #scanRereviews.
   */
  async #scanReviewRequests(viewer: string): Promise<void> {
    const { gh, gstore } = this.#d;
    const now = this.#d.now();
    const since = gstore.cursor(REVIEW_CURSOR);
    let list: GhReviewRequest[] | null = null;
    try {
      // The first time, every request there is (read or not) counts as old.
      list = await gh.reviewRequests(since ?? null);
    } catch (err) {
      this.#d.log("reading review requests failed", err);
    }
    if (list && !since) {
      gstore.markSeen(...list.map((r) => reviewKey(r.repo, r.number)));
      gstore.setCursor(REVIEW_CURSOR, new Date(now - 60_000).toISOString());
      list = [];
    }
    // Requests the owner made themselves send them no notification: search finds those too.
    const all = [...(list ?? []), ...(await this.#searchedReviewRequests(now))];
    // Read again next time: notifications that couldn't be read (the cursor stays put).
    let failed = list === null;
    const tried = new Set<string>();
    for (const r of all) {
      const key = reviewKey(r.repo, r.number);
      if (tried.has(key) || gstore.seen(key)) continue;
      tried.add(key);
      const outcome = await this.#autoReview(r, viewer).catch((err): AutoReviewOutcome => {
        this.#d.log(`starting a review of ${r.repo}#${r.number} failed`, err);
        return "retry";
      });
      if (outcome === "done") gstore.markSeen(key);
      else if (outcome === "retry") failed = true;
    }
    // A request that couldn't start yet is read again next time (notifications are read from here).
    if (!failed) gstore.setCursor(REVIEW_CURSOR, new Date(now - 60_000).toISOString());
  }

  /**
   * Open PRs waiting for the owner's review, from GitHub search. The first time, they're all old (no
   * backlog). Empty when search isn't there or fails (the notifications still count).
   */
  async #searchedReviewRequests(now: number): Promise<GhReviewRequest[]> {
    const { gh, gstore } = this.#d;
    if (!gh.requestedReviews) return [];
    let found: GhReviewRequest[];
    try {
      found = await gh.requestedReviews();
    } catch (err) {
      this.#d.log("searching for review requests failed", err);
      return [];
    }
    if (!gstore.cursor(REVIEW_SEARCH_CURSOR)) {
      gstore.markSeen(...found.map((r) => reviewKey(r.repo, r.number)));
      gstore.setCursor(REVIEW_SEARCH_CURSOR, new Date(now).toISOString());
      return [];
    }
    return found;
  }

  /**
   * Whether a requested PR may be reviewed without anyone asking, checked before anything is posted.
   * Null: it may. Otherwise why not, and whether that's final ("done": never for this PR) or may
   * change ("later": a team's request now, the owner's own one later, is still reviewed).
   * An automatic review runs the owner's agent on text the PR's author wrote, so it starts only when
   * the owner was asked by name, by a person (not through a team or CODEOWNERS), the author has a say
   * in the repo, and the repo is private or listed in GITHUB_AUTO_REVIEW_PUBLIC.
   */
  async #autoReviewGate(r: GhReviewRequest, viewer: string): Promise<{ outcome: "done" | "later"; reason: string } | null> {
    const info = await this.#d.gh.reviewInfo(r.repo, r.number, viewer);
    if (info.request === "team") return { outcome: "later", reason: "requested from a team, not from you" };
    if (info.request === "none") return { outcome: "later", reason: "no open request for you" };
    if (info.request === "codeowner") return { outcome: "done", reason: "requested by CODEOWNERS, not by a person" };
    if (!AUTO_REVIEW_AUTHORS.has(info.authorAssociation)) {
      return { outcome: "done", reason: `its author isn't a member or collaborator (${info.authorAssociation || "unknown"})` };
    }
    const allowed = this.#d.settings.autoReviewPublic?.has(r.repo.toLowerCase()) ?? false;
    if (!allowed && !(await this.#repoPrivate(r.repo))) return { outcome: "done", reason: "public repo, not in GITHUB_AUTO_REVIEW_PUBLIC" };
    return null;
  }

  /**
   * Starts the review of one requested PR. "done": started, or skipped for good. "later": skipped
   * for now (seen again if it changes). "retry": try again next poll.
   */
  async #autoReview(r: GhReviewRequest, viewer: string): Promise<AutoReviewOutcome> {
    const { gh, gstore, runs, slack } = this.#d;
    const skip = (outcome: "done" | "later", reason: string) => {
      this.#d.log(`automatic review of ${r.repo}#${r.number} skipped: ${reason}`);
      return outcome;
    };
    const pr = await gh.issue(r.repo, r.number);
    if (!pr.isPr) return skip("done", "not a pull request");
    if (!pr.open) return skip("done", "closed or merged");
    if (pr.author.toLowerCase() === viewer.toLowerCase()) return skip("done", "your own PR");
    const gate = await this.#autoReviewGate(r, viewer);
    if (gate) return skip(gate.outcome, gate.reason);
    const ownerId = this.#d.ownerId();
    const requester = { id: ownerId, name: await slack.userName(ownerId) };
    const channel = await slack.openDm(ownerId);
    if (!channel) return "retry";
    const threadTs = await slack.post(channel, null, autoReviewHead(pr.url, r.repo, r.number, pr.title || r.title));
    if (!threadTs) return "retry";
    const permalink = await slack.permalink(channel, threadTs);
    // Marked handled once the request is saved (onCreated), or once starting it failed (said in the DM
    // thread): never a second review. Not before, so a worker that stops in between picks the request
    // up again after a restart (its DM heading is then posted again), as for a /cook.
    const handled = () => gstore.markSeen(reviewKey(r.repo, r.number));
    // The commit this review sees: later pushes are re-reviewed from it (#scanRereviews). Without
    // it, the review still runs, just without re-reviews.
    const head = gh.prHead ? await gh.prHead(r.repo, r.number).catch(() => null) : null;
    const base = { kind: "trigger" as const, repo: r.repo, number: r.number, commentId: null, commentKind: null, auto: 1 };
    const origin = { ...base, ...(await this.#startProgress(base)) };
    try {
      const created = await runs.submitNew({
        channel,
        threadTs,
        requester,
        channelKind: "dm",
        permalink,
        messages: [`Review requested on ${r.repo}#${r.number}`],
        prompt: (ctx) => triggerPrompt({ url: pr.url, onPr: true, text: AUTO_REVIEW_ASK }, ctx),
        transcript: [],
        // Tied before its turn starts, like a /cook. Always a fresh conversation, even when the PR has
        // one; the PR's link stays with the conversation that watches it.
        onCreated: (row) => {
          handled();
          gstore.setOrigin({ requestId: row.id, ...origin });
          if (head) gstore.setRereview({ repo: r.repo, number: r.number, requestId: row.id, sha: head.sha });
        },
      });
      this.#d.log(`review requested on ${pr.url}: started ${created.id}`);
    } catch (err) {
      handled();
      await slack.post(channel, threadTs, ghLines.startFailed(`<@${ownerId}>`)).catch(() => {});
      await this.#failedStart(origin);
      throw err;
    }
    return "done";
  }

  /**
   * Automatically reviewed PRs with new commits. Once a new head has stayed put for
   * REREVIEW_QUIET_MS, the conversation that reviewed the PR reviews what changed since, and its
   * answer is posted on the PR with the automatic-review notice. A PR stops being followed when it
   * closes or merges, when its conversation or Slack thread is gone, or after MAX_REREVIEWS.
   */
  async #scanRereviews(): Promise<void> {
    const { gh, gstore, store, slack } = this.#d;
    if (!gh.prHead) return;
    const now = this.#d.now();
    for (const r of gstore.rereviews()) {
      const row = store.get(r.requestId);
      if (!row) {
        this.#unfollow(r.target);
        continue;
      }
      if (now - (this.#rereviewChecks.get(r.target) ?? 0) < REREVIEW_CHECK_MS) continue;
      this.#rereviewChecks.set(r.target, now);
      let head: { sha: string; open: boolean };
      try {
        head = await gh.prHead(r.repo, r.number);
      } catch (err) {
        this.#d.log(`checking ${r.repo}#${r.number} for new commits failed`, err);
        continue;
      }
      if (!head.open) {
        this.#unfollow(r.target);
        this.#d.log(`${r.repo}#${r.number} is closed or merged: no more re-reviews`);
        continue;
      }
      if (head.sha === r.sha) {
        // Pushed and then reset back to what was reviewed: nothing new.
        if (r.pendingSha) gstore.updateRereview(r.target, { pendingSha: null, pendingAt: null });
        continue;
      }
      // A newer head than the one waiting: the quiet period starts again from it.
      if (head.sha !== r.pendingSha) {
        gstore.updateRereview(r.target, { pendingSha: head.sha, pendingAt: now });
        continue;
      }
      if (now - (r.pendingAt ?? now) < REREVIEW_QUIET_MS) continue;
      // Working, or waiting for the owner's answer: tried again at a later check.
      if (row.status === "running" || row.status === "queued" || row.status === "needs_input") continue;
      const url = `https://github.com/${r.repo}/pull/${r.number}`;
      if (r.count >= MAX_REREVIEWS) {
        this.#unfollow(r.target);
        this.#d.log(`${r.repo}#${r.number} had ${MAX_REREVIEWS} re-reviews: no more`);
        await slack.post(row.channel, anchorOf(row), rereviewCapNote(url, r.repo, r.number, MAX_REREVIEWS)).catch(() => {});
        continue;
      }
      await this.#rereview(row, r, head.sha, url).catch((err) => this.#d.log(`re-review of ${r.repo}#${r.number} didn't start`, err));
    }
  }

  /** Stops following a PR for re-reviews. */
  #unfollow(target: string): void {
    this.#d.gstore.dropRereview(target);
    this.#rereviewChecks.delete(target);
  }

  /** Continues the review's conversation with the changes from the reviewed commit to `sha`. */
  async #rereview(row: RequestRow, r: Rereview, sha: string, url: string): Promise<void> {
    const { gstore, runs, slack } = this.#d;
    const ownerId = this.#d.ownerId();
    const requester = { id: ownerId, name: await slack.userName(ownerId) };
    try {
      await slack.post(row.channel, anchorOf(row), rereviewNote(url, r.repo, r.number));
    } catch (err) {
      if (!LOST_CHANNEL.test(String(err))) throw err;
      // Its Slack thread can't be reached any more: stop following rather than start a new thread.
      this.#unfollow(r.target);
      this.#d.log(`${r.repo}#${r.number}: ${row.id}'s Slack thread can't be reached, no more re-reviews`);
      return;
    }
    // Moved on before the turn is queued, so a worker that stops in between doesn't review this push twice.
    gstore.updateRereview(r.target, { sha, pendingSha: null, pendingAt: null, count: r.count + 1 });
    const base = { kind: "trigger" as const, repo: r.repo, number: r.number, commentId: null, commentKind: null, auto: 1 };
    const started = { ...base, ...(await this.#startProgress(base)) };
    gstore.setOrigin({ requestId: row.id, ...started });
    try {
      await runs.submitFollowUp(row, requester, [`New commits on ${r.repo}#${r.number}`], undefined, undefined, "github", (ctx) =>
        rereviewPrompt({ url, from: r.sha, to: sha }, ctx),
      );
    } catch (err) {
      // Not tried again on its own (that would repeat the 🔄 line each time): said on the PR and in
      // the thread. The next push is still followed.
      await slack.post(row.channel, anchorOf(row), ghLines.startFailed(`<@${ownerId}>`)).catch(() => {});
      await this.#failedStart(started);
      throw err;
    }
    this.#d.log(`new commits on ${url}: re-review ${r.count + 1} continues ${row.id}`);
  }

  /**
   * A /cook on the owner's own PR that this conversation didn't open: from now on it's watched and
   * handled like one it did (a card, AI findings and red CI). What's on it already counts as seen.
   */
  async #enroll(requestId: string, c: GhComment, viewer: string, author?: string): Promise<void> {
    const prAuthor =
      author ??
      (await this.#d.gh
        .issue(c.repo, c.number)
        .then((i) => i.author)
        .catch(() => ""));
    if (prAuthor.toLowerCase() !== viewer.toLowerCase()) return;
    const prUrl = `https://github.com/${c.repo}/pull/${c.number}`;
    // Another conversation (the one that opened it, or an earlier /cook) already watches it while it's
    // open: one card is enough.
    const other = this.#d.gstore
      .watches()
      .some((w) => w.requestId !== requestId && w.prUrl.toLowerCase() === prUrl.toLowerCase() && (!w.state || w.state === "OPEN"));
    if (other) return;
    this.#d.gstore.addWatch(requestId, prUrl, true);
    this.#d.gstore.link(`${c.repo}#${c.number}`.toLowerCase(), requestId);
    this.#d.gstore.updateWatch(requestId, { enrolled: 1 });
    // On the conversation too, so its merge or close is reported (and Jira hears it) like any other PR.
    const row = this.#d.store.get(requestId);
    if (row && !row.prUrl) this.#d.store.update(requestId, { prUrl, prState: "OPEN", prCheckedAt: this.#d.now() });
    this.#d.log(`watching ${c.repo}#${c.number} for ${requestId} (the owner's /cook)`);
  }

  /** Starts or continues a conversation for a /cook comment. False: try again later. */
  async #trigger(c: GhComment, text: string, requestId: string | undefined, acked: boolean, viewer: string): Promise<boolean> {
    const { gh, gstore, store, runs, slack } = this.#d;
    const ownerId = this.#d.ownerId();
    const requester = { id: ownerId, name: await slack.userName(ownerId) };
    let row = requestId ? store.get(requestId) : undefined;
    const origin = { kind: "trigger" as const, repo: c.repo, number: c.number, commentId: c.id, commentKind: c.kind };
    const ackKey = `ack:comment:${c.kind}:${c.id}`;

    if (row && !acked) {
      // Seen straight away (👀, and the comment copied into the Slack thread), even while busy.
      const busy = row.status === "running" || row.status === "queued";
      try {
        await slack.post(
          row.channel,
          anchorOf(row),
          triggerNote({ url: c.url, repo: c.repo, number: c.number, text, busy, linkOnly: row.channelKind !== "dm" }),
        );
        await gh.react(c.repo, c, "eyes").catch(() => {});
        gstore.markSeen(ackKey);
      } catch (err) {
        if (!LOST_CHANNEL.test(String(err))) throw err;
        // Its Slack thread can't be reached any more (the bot or the owner left that channel, or it
        // was archived): a new conversation in the owner's DM takes over this issue or PR.
        this.#d.log(`/cook on ${c.url}: ${row.id}'s Slack thread can't be reached (${String(err)}), starting a new conversation`);
        if (gstore.watch(row.id)?.prUrl.toLowerCase() === `https://github.com/${c.repo}/pull/${c.number}`.toLowerCase()) gstore.dropWatch(row.id);
        row = undefined;
      }
    }
    if (row) {
      if (row.status === "running" || row.status === "queued") return false;
      // A failed review turn kept for `retry`: the owner's /cook moves on from it, as a Slack message
      // does (ownerJoined), so the card offers no Retry and its findings go to a fresh turn later.
      if (gstore.origin(row.id)?.kind === "review" && gstore.watch(row.id)?.stuck === "failed") gstore.updateWatch(row.id, { stuck: null });
      // The origin is set before the turn is queued, so a Slack message that arrives while it starts
      // joins it ("Answered in Slack") rather than slipping into a GitHub answer.
      // Tried before and the turn couldn't be queued: its "working on it" comment is reused.
      const prev = gstore.origin(row.id);
      const reuse =
        prev?.commentId === c.id && prev.commentKind === c.kind && prev.progressId
          ? { progressId: prev.progressId, progressKind: prev.progressKind, progressAt: 0 }
          : null;
      const started = { ...origin, ...(reuse ?? (await this.#startProgress(origin))) };
      gstore.setOrigin({ requestId: row.id, ...started });
      try {
        await runs.submitFollowUp(row, requester, [text], undefined, undefined, "github", (ctx) => triggerFollowUp({ url: c.url, onPr: c.onPr, text }, ctx));
      } catch (err) {
        await this.#failedStart(started);
        throw err;
      }
      // Handled from here, whatever happens next: never queued twice. If the worker stops before this
      // line, the conversation is busy with it after the restart (the /cook waits), and its turn's end
      // marks it handled (afterReply).
      gstore.markSeen(`comment:${c.kind}:${c.id}`);
      this.#d.log(`/cook on ${c.url} continues ${row.id}`);
      return true;
    }

    const issue = await gh.issue(c.repo, c.number);
    const channel = await slack.openDm(ownerId);
    if (!channel) throw new Error("couldn't open the owner's DM");
    const threadTs = await slack.post(
      channel,
      null,
      `🍪 \`/cook\` on <${issue.url}|${c.repo}#${c.number}> · ${issue.title}\n>${text.slice(0, 600).replace(/\n/g, "\n>")}`,
    );
    if (!threadTs) throw new Error("couldn't post in the owner's DM");
    const permalink = await slack.permalink(channel, threadTs);
    // Marked handled once the request is saved (onCreated), or once starting it failed (said in the DM
    // thread): never a second conversation. Not before, so a worker that stops in between picks the
    // /cook up again after a restart (its DM heading is then posted again).
    const handled = () => gstore.markSeen(`comment:${c.kind}:${c.id}`);
    const started = { ...origin, ...(await this.#startProgress(origin)) };
    let created: RequestRow;
    try {
      created = await runs.submitNew({
        channel,
        threadTs,
        requester,
        channelKind: "dm",
        permalink,
        messages: [text || `/cook on ${c.repo}#${c.number}`],
        prompt: (ctx) => triggerPrompt({ url: c.url, onPr: issue.isPr, text }, ctx),
        transcript: [],
        // Tied before its turn starts: a Slack reply in the new thread then joins it, not GitHub.
        onCreated: (r) => {
          handled();
          // An issue's next /cook continues this conversation. A PR's link stays with the
          // conversation that watches it (#enroll); every /cook on a PR is a fresh conversation.
          if (!issue.isPr) gstore.link(`${c.repo}#${c.number}`.toLowerCase(), r.id);
          gstore.setOrigin({ requestId: r.id, ...started });
        },
      });
    } catch (err) {
      handled();
      await slack.post(channel, threadTs, ghLines.startFailed(`<@${ownerId}>`)).catch(() => {});
      await this.#failedStart(started);
      throw err;
    }
    // 👀 only once it's really queued.
    await gh.react(c.repo, c, "eyes").catch(() => {});
    if (issue.isPr && issue.author.toLowerCase() === viewer.toLowerCase()) await this.#enroll(created.id, c, viewer, issue.author);
    this.#d.log(`/cook on ${c.url} started ${created.id}`);
    return true;
  }

  /** The turn couldn't be queued: its "working on it" comment says so, best effort. */
  async #failedStart(origin: Pick<Origin, "repo" | "progressId" | "progressKind" | "auto">): Promise<void> {
    if (!origin.progressId) return;
    const body = githubBody(progressLines.failed, await this.#sign(), { autoReview: !!origin.auto });
    if (body) await this.#d.gh.editComment(origin.repo, origin.progressKind ?? "issue", origin.progressId, body).catch(() => {});
  }
}
