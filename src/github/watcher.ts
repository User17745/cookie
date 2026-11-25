// Watches GitHub for the worker's owner, by polling with their own `gh` login:
// - each conversation's PR: AI review findings and red CI start automatic turns (validate, fix,
//   reply), within a budget; a PR card in the Slack thread is edited as things change; the owner
//   is pinged only when they're needed (ready, stuck, a person asked for changes).
// - repos in GITHUB_REPOS (and the PRs it watches): the owner's own `/cook` comments start or
//   continue a conversation, answered on GitHub as well as in Slack.
// See docs/GITHUB.md.
import type { AgentResult } from "../agent/result.ts";
import type { Store, RequestRow } from "../store/db.ts";
import type { NewRequestInput, Requester } from "../runs/supervisor.ts";
import { anchorOf } from "../runs/supervisor.ts";
import type { GhComment, GhPort } from "./gh.ts";
import { runIdsOf } from "./gh.ts";
import { botsCaughtUp, isFailing, isInfraFailure, parsePrUrl, reviewHasBodyFindings, ticketKey, type PrSnapshot } from "./snapshot.ts";
import type { GithubStore, Watch } from "./store.ts";
import { ciPrompt, ghLines, githubBody, openList, parseTrigger, renderCard, reviewPrompt, triggerFollowUp, triggerMessage, triggerNote } from "./text.ts";
import { brand } from "../brand.ts";

export interface GithubSettings {
  /** AI reviewers whose findings are handled automatically (bare logins, lower case). */
  bots: ReadonlySet<string>;
  /** owner/repo where /cook comments are picked up. */
  repos: string[];
  maxRounds: number;
  maxCiFixes: number;
}

/** What the watcher needs from Slack (the SlackAdapter has all of it). */
export interface GithubSlack {
  post(channel: string, threadTs: string | null, text: string): Promise<string | undefined>;
  update(channel: string, ts: string, text: string): Promise<void>;
  openDm(userId: string): Promise<string | undefined>;
  userName(userId: string): Promise<string>;
}

/** What the watcher needs from the supervisor. */
export interface GithubRuns {
  submitAuto(row: RequestRow, prompt: string): Promise<boolean>;
  submitNew(input: NewRequestInput): Promise<RequestRow>;
  submitFollowUp(row: RequestRow, requester: Requester, messages: string[]): Promise<void>;
  outputsDir(requestId: string): string;
}

export type PrEvent = "opened" | "ready" | "merged" | "closed";

export interface WatcherDeps {
  gh: GhPort;
  gstore: GithubStore;
  store: Store;
  runs: GithubRuns;
  slack: GithubSlack;
  settings: GithubSettings;
  /** The owner's Slack user ID. */
  ownerId: () => string;
  /** Other parts (the Jira work) hear about PR events here, once each. */
  onPrEvent?: (row: RequestRow, event: PrEvent, snap: PrSnapshot | null) => void;
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}

/** Turns for minor findings only (not counted as review rounds). */
const MAX_POLISH = 2;
/** Ready waits this long after a new head commit, for the AI reviewers to start. */
const READY_MIN_MS = 3 * 60_000;
/** …and at most this long for reviewers that don't review again when there's nothing new to say. */
const READY_MAX_WAIT_MS = 20 * 60_000;
/** After rerunning failed jobs, wait this long before reading CI again. */
const RERUN_WAIT_MS = 3 * 60_000;
/** A /cook older than this (e.g. written while the laptop slept for a day) is skipped. */
const TRIGGER_MAX_AGE_MS = 6 * 3600_000;
const COMMANDS = /^(pause|resume|rerun|ready)[.!]?$/i;

export class GithubWatcher {
  readonly #d: Required<Omit<WatcherDeps, "onPrEvent">> & Pick<WatcherDeps, "onPrEvent">;
  #viewer: string | null = null;
  #polling = false;
  /** Latest snapshot per PR, for the turn-end bookkeeping. */
  readonly #snaps = new Map<string, PrSnapshot>();

  constructor(deps: WatcherDeps) {
    this.#d = { now: Date.now, log: (msg, extra) => console.log(`${brand.tag} github: ${msg}`, extra ?? ""), ...deps };
  }

  /** The owner's GitHub login (cached once known). */
  async viewer(): Promise<string | null> {
    if (this.#viewer) return this.#viewer;
    try {
      this.#viewer = await this.#d.gh.viewer();
    } catch (err) {
      this.#d.log("can't read the gh login; is gh signed in?", err);
    }
    return this.#viewer;
  }

  // ---- Hooks the supervisor calls ------------------------------------------------------------

  /** True while an automatic turn runs: no status line, and the reply goes to the card, not the thread. */
  isQuiet(requestId: string): boolean {
    const kind = this.#d.gstore.origin(requestId)?.kind;
    return kind === "review" || kind === "ci";
  }

  /** The owner wrote in the thread while an automatic turn ran: its reply is for them now. */
  ownerJoined(requestId: string): void {
    if (this.isQuiet(requestId)) this.#d.gstore.clearOrigin(requestId);
  }

  /** A turn ended: record its findings, and answer on GitHub if GitHub started it. */
  async turnEnded(row: RequestRow, end: { reply: string; result: AgentResult | null; failed: boolean }): Promise<void> {
    const { gstore, gh, slack } = this.#d;
    const origin = gstore.origin(row.id);
    if (!origin) return;
    gstore.clearOrigin(row.id);
    if (origin.kind === "review" && row.prUrl) {
      const snap = this.#snaps.get(row.prUrl);
      for (const f of end.result?.findings ?? []) {
        const bot = snap?.findings.find((x) => x.url === f.url)?.bot ?? "unknown";
        gstore.recordFinding({ url: f.url, prUrl: row.prUrl, bot, outcome: f.outcome, reason: f.reason ?? null });
      }
    }
    if (origin.kind !== "trigger" || end.failed || !end.reply.trim()) return;
    const where = `https://github.com/${origin.repo}/issues/${origin.number}`;
    const body = githubBody(end.reply);
    if (!body) {
      await slack.post(row.channel, anchorOf(row), ghLines.secretBlocked(`<@${row.requesterId}>`, where)).catch(() => {});
      return;
    }
    try {
      if (origin.commentKind === "review" && origin.commentId) await gh.replyToReview(origin.repo, origin.number, origin.commentId, body);
      else await gh.comment(origin.repo, origin.number, body);
    } catch (err) {
      this.#d.log(`posting the answer on ${origin.repo}#${origin.number} failed`, err);
      await slack.post(row.channel, anchorOf(row), ghLines.postFailed(where)).catch(() => {});
    }
  }

  /**
   * The agent opened a PR in this conversation: watch it from the start (nothing on it is old).
   * Returns true: the card stands in for the plain "PR opened" message.
   */
  async prOpened(row: RequestRow, prUrl: string): Promise<boolean> {
    if (!parsePrUrl(prUrl)) return false;
    this.#d.gstore.addWatch(row.id, prUrl, false);
    this.#d.onPrEvent?.(row, "opened", null);
    const watch = this.#d.gstore.watch(row.id)!;
    await this.#checkPr(row, watch).catch((err) => this.#d.log(`first look at ${prUrl} failed`, err));
    // No card could be made (GitHub unreachable): fall back to the plain message.
    return !!this.#d.gstore.watch(row.id)?.cardTs;
  }

  /** `stop` in the thread also pauses automatic fixes on its PR. */
  pause(requestId: string): void {
    if (this.#d.gstore.watch(requestId)) this.#d.gstore.updateWatch(requestId, { paused: 1 });
  }

  /** A one-word command in a conversation with a PR. Returns the reply, or null if it isn't one. */
  async command(row: RequestRow, text: string): Promise<string | null> {
    const m = COMMANDS.exec(text.trim());
    const watch = this.#d.gstore.watch(row.id);
    if (!m || !watch) return null;
    const { gstore, gh, settings } = this.#d;
    const word = m[1]!.toLowerCase();
    if (word === "pause") {
      gstore.updateWatch(row.id, { paused: 1 });
      return ghLines.paused;
    }
    if (word === "resume") {
      gstore.updateWatch(row.id, { paused: 0, rounds: 0, polish: 0, ciFixes: 0, ciSha: null, ciRerun: 0, stuck: null });
      return ghLines.resumed(settings.maxRounds);
    }
    try {
      const snap = await gh.pr(watch.prUrl, settings.bots);
      if (word === "rerun") {
        const ids = runIdsOf(snap.checks.filter((c) => isFailing(c.state)).map((c) => c.url));
        if (ids.length) await gh.rerunFailed(parsePrUrl(watch.prUrl)!.repo, ids);
        return ghLines.rerun(ids.length);
      }
      if (!snap.isDraft) return ghLines.alreadyReady;
      await gh.ready(watch.prUrl);
      return ghLines.markedReady;
    } catch (err) {
      this.#d.log(`${word} on ${watch.prUrl} failed`, err);
      return ghLines.commandFailed(word === "rerun" ? "rerun CI" : "mark it ready");
    }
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
      // Open PRs this worker hasn't watched yet (from before GitHub support, or missed): what's on
      // them already counts as seen.
      for (const row of store.openPrRequests()) {
        const w = gstore.watch(row.id);
        if (!w || w.prUrl !== row.prUrl) gstore.addWatch(row.id, row.prUrl!, true);
      }
      for (const w of gstore.watches()) {
        if (w.state && w.state !== "OPEN") continue;
        const row = store.get(w.requestId);
        if (!row) continue;
        try {
          await this.#checkPr(row, w);
        } catch (err) {
          this.#d.log(`checking ${w.prUrl} failed`, err);
        }
      }
      await this.#scanTriggers(viewer);
    } finally {
      this.#polling = false;
    }
  }

  async #checkPr(row: RequestRow, w: Watch): Promise<void> {
    const { gh, gstore, settings, now: clock } = this.#d;
    const viewer = await this.viewer();
    const snap = await gh.pr(w.prUrl, settings.bots);
    this.#snaps.set(w.prUrl, snap);
    const now = clock();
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
      Object.assign(patch, { baseline: 0, readySha: head, ...(isFailing(snap.ci) ? { ciSha: head, ciRerun: 2 } : {}) });
    }

    if (snap.state !== "OPEN") {
      if (w.state !== snap.state) this.#d.onPrEvent?.(row, snap.state === "MERGED" ? "merged" : "closed", snap);
      await this.#card(row, { ...w, ...patch }, snap, !!viewer && snap.author === viewer, false, firstLook);
      gstore.updateWatch(row.id, patch);
      return;
    }

    // Auto-fix only on the owner's own PR, opened during this conversation (the agent's result
    // names the PR, so it could name anyone's).
    const mine = !!viewer && snap.author?.toLowerCase() === viewer.toLowerCase() && (snap.createdAt ?? 0) >= row.createdAt - 60_000;
    const idle = row.status !== "running" && row.status !== "queued";
    const paused = !!(patch.paused ?? w.paused);

    for (const cr of snap.changesRequested) {
      if (gstore.seen(`human:${cr.id}`)) continue;
      gstore.markSeen(`human:${cr.id}`);
      await this.#ping(row, ghLines.changesRequested(who, cr.url ?? snap.url, cr.author));
    }
    // Reviews with nothing outside the diff need nothing; only their threads do.
    gstore.markSeen(...snap.botReviews.filter((r) => !reviewHasBodyFindings(r.body)).map((r) => `review:${r.id}`));

    const fresh = snap.findings.filter((f) => !f.resolved && !f.outdated && !gstore.seen(`finding:${f.commentId}`));
    const bodyReviews = snap.botReviews.filter((r) => !gstore.seen(`review:${r.id}`));
    let started = false;

    if (mine && !paused && idle && !firstLook) {
      if (fresh.length || bodyReviews.length) {
        const major = bodyReviews.length > 0 || fresh.some((f) => f.severity === "major");
        if (major && w.rounds >= settings.maxRounds) {
          if (w.stuck !== "rounds") await this.#ping(row, ghLines.stuckRounds(who, snap.url, settings.maxRounds));
          patch.stuck = "rounds";
        } else if (!major && w.polish >= MAX_POLISH) {
          // Minor findings after the polish turns are used up: left for the owner (listed when ready).
          gstore.markSeen(...fresh.map((f) => `finding:${f.commentId}`));
        } else {
          const prompt = reviewPrompt({ requestId: row.id, outputsDir: this.#d.runs.outputsDir(row.id), snap, findings: fresh, reviewIds: bodyReviews.map((r) => r.id) });
          if (await this.#auto(row, "review", snap, prompt)) {
            started = true;
            gstore.markSeen(...fresh.map((f) => `finding:${f.commentId}`), ...bodyReviews.map((r) => `review:${r.id}`));
            Object.assign(patch, major ? { rounds: w.rounds + 1 } : { polish: w.polish + 1 });
          }
        }
      }
      if (!started && isFailing(snap.ci)) started = await this.#handleCi(row, w, snap, patch, now);
    }

    // Ready: green CI, every AI finding handled, the reviewers had their look at this commit.
    const waited = now - headSeenAt;
    const caughtUp = botsCaughtUp(snap) ? waited >= READY_MIN_MS : waited >= READY_MAX_WAIT_MS;
    const unhandled = snap.findings.some((f) => !f.resolved && !f.outdated && !gstore.seen(`finding:${f.commentId}`));
    if (mine && idle && !started && snap.ci === "SUCCESS" && !unhandled && caughtUp && (patch.readySha ?? w.readySha) !== head && !snap.changesRequested.length) {
      await this.#ping(row, ghLines.ready(who, snap.url, openList(snap, gstore.findings(snap.url))));
      patch.readySha = head;
      this.#d.onPrEvent?.(row, "ready", snap);
    }

    await this.#card(row, { ...w, ...patch }, snap, mine, started, firstLook);
    gstore.updateWatch(row.id, patch);
  }

  /** Red CI: rerun the failed jobs once, then let the agent fix it, within the budget. */
  async #handleCi(row: RequestRow, w: Watch, snap: PrSnapshot, patch: Partial<Watch>, now: number): Promise<boolean> {
    const { gh, settings } = this.#d;
    const who = `<@${row.requesterId}>`;
    const failing = snap.checks.filter((c) => isFailing(c.state));
    let stage = w.ciSha === snap.headSha ? w.ciRerun : 0;
    if (w.ciSha !== snap.headSha) Object.assign(patch, { ciSha: snap.headSha, ciRerun: 0, ciAt: now });

    // Also failing on the base branch: not this PR's fault.
    if (failing.length && failing.every((c) => snap.baseFailing.includes(c.name))) {
      if (w.stuck !== `base:${snap.headSha}`) await this.#ping(row, ghLines.baseRed(who, snap.url, failing.map((c) => c.name)));
      patch.stuck = `base:${snap.headSha}`;
      return false;
    }
    if (stage === 0) {
      const ids = runIdsOf(failing.map((c) => c.url));
      if (ids.length) await gh.rerunFailed(parsePrUrl(snap.url)!.repo, ids).catch((err) => this.#d.log(`rerun on ${snap.url} failed`, err));
      Object.assign(patch, { ciRerun: 1, ciAt: now });
      // With nothing to rerun (CI outside Actions), go straight to a fix next time.
      return false;
    }
    if (stage === 1) {
      if (now - (w.ciAt ?? 0) < RERUN_WAIT_MS) return false;
      if (failing.every((c) => isInfraFailure(c.state))) return false;
      if (w.ciFixes >= settings.maxCiFixes) {
        if (w.stuck !== "ci") await this.#ping(row, ghLines.stuckCi(who, snap.url, settings.maxCiFixes));
        patch.stuck = "ci";
        return false;
      }
      const prompt = ciPrompt({ requestId: row.id, outputsDir: this.#d.runs.outputsDir(row.id), snap });
      if (!(await this.#auto(row, "ci", snap, prompt))) return false;
      Object.assign(patch, { ciRerun: 2, ciFixes: w.ciFixes + 1 });
      return true;
    }
    // stage 2: a fix was tried on this commit; wait for a new one.
    return false;
  }

  async #auto(row: RequestRow, kind: "review" | "ci", snap: PrSnapshot, prompt: string): Promise<boolean> {
    const { gstore, runs } = this.#d;
    const pr = parsePrUrl(snap.url)!;
    gstore.setOrigin({ requestId: row.id, kind, repo: pr.repo, number: pr.number, commentId: null, commentKind: null });
    const ok = await runs.submitAuto(row, prompt).catch((err) => {
      this.#d.log(`starting a ${kind} turn for ${row.id} failed`, err);
      return false;
    });
    if (!ok) gstore.clearOrigin(row.id);
    else this.#d.log(`${kind} turn started for ${snap.url}`);
    return ok;
  }

  /** Edits the PR card, or posts it the first time there's something to show. */
  async #card(row: RequestRow, w: Watch, snap: PrSnapshot, mine: boolean, starting = false, firstLook = false): Promise<void> {
    const { gstore, slack, settings } = this.#d;
    const origin = gstore.origin(row.id);
    const working = origin && origin.kind !== "trigger" && (starting || row.status === "running" || row.status === "queued") ? origin.kind : null;
    const ticket = (row as RequestRow & { jiraKey?: string | null }).jiraKey ?? ticketKey(snap);
    const text = `<@${row.requesterId}> ${renderCard({ snap, watch: w, outcomes: gstore.findings(snap.url), working, maxRounds: settings.maxRounds, ticket, mine })}`;
    if (text === w.cardText) return;
    w.cardText = text;
    // A PR that was open before GitHub support: no card until something changes on it.
    if (!w.cardTs && firstLook) {
      gstore.updateWatch(row.id, { cardText: text });
      return;
    }
    try {
      if (w.cardTs) await slack.update(row.channel, w.cardTs, text);
      else w.cardTs = (await slack.post(row.channel, anchorOf(row), text)) ?? null;
      gstore.updateWatch(row.id, { cardText: text, cardTs: w.cardTs });
    } catch (err) {
      this.#d.log(`card update failed for ${row.id}`, err);
    }
  }

  async #ping(row: RequestRow, text: string): Promise<void> {
    await this.#d.slack.post(row.channel, anchorOf(row), text).catch((err) => this.#d.log(`ping failed for ${row.id}`, err));
  }

  // ---- /cook on GitHub ------------------------------------------------------------------------

  async #scanTriggers(viewer: string): Promise<void> {
    const { gh, gstore, settings } = this.#d;
    const listed = new Set(settings.repos.map((r) => r.toLowerCase()));
    const watched = new Map<string, string>();
    for (const w of gstore.watches()) {
      const pr = parsePrUrl(w.prUrl);
      if (pr && (!w.state || w.state === "OPEN")) watched.set(`${pr.repo}#${pr.number}`.toLowerCase(), w.requestId);
    }
    const repos = new Set([...listed, ...[...watched.keys()].map((k) => k.split("#")[0]!)]);
    const now = this.#d.now();
    for (const repo of repos) {
      // First time: from now on, no backlog.
      const since = gstore.cursor(repo) ?? new Date(now - 60_000).toISOString();
      let comments: GhComment[];
      try {
        comments = await gh.comments(repo, since);
      } catch (err) {
        this.#d.log(`reading comments in ${repo} failed`, err);
        continue;
      }
      let next = Date.parse(since);
      let deferredAt: number | null = null;
      for (const c of comments) {
        next = Math.max(next, c.updatedAt);
        const key = `comment:${c.kind}:${c.id}`;
        if (gstore.seen(key) || c.authorType === "Bot" || c.author.toLowerCase() !== viewer.toLowerCase()) continue;
        const text = parseTrigger(c.body);
        if (text === null) continue;
        const target = `${c.repo}#${c.number}`.toLowerCase();
        const requestId = gstore.linked(target) ?? watched.get(target);
        if (!listed.has(repo) && !requestId) continue;
        if (now - c.createdAt > TRIGGER_MAX_AGE_MS) {
          gstore.markSeen(key);
          continue;
        }
        const done = await this.#trigger(c, text, requestId).catch((err) => {
          this.#d.log(`picking up ${c.url} failed`, err);
          return false;
        });
        if (done) gstore.markSeen(key);
        else deferredAt = Math.min(deferredAt ?? c.updatedAt, c.updatedAt);
      }
      // A comment that couldn't be picked up yet (its conversation is busy) is read again next time.
      gstore.setCursor(repo, new Date(deferredAt !== null ? deferredAt - 1000 : next).toISOString());
    }
  }

  /** Starts or continues a conversation for a /cook comment. False: try again later. */
  async #trigger(c: GhComment, text: string, requestId: string | undefined): Promise<boolean> {
    const { gh, gstore, store, runs, slack } = this.#d;
    const ownerId = this.#d.ownerId();
    const requester = { id: ownerId, name: await slack.userName(ownerId) };
    const row = requestId ? store.get(requestId) : undefined;
    const origin = { kind: "trigger" as const, repo: c.repo, number: c.number, commentId: c.id, commentKind: c.kind };

    if (row) {
      if (row.status === "running" || row.status === "queued") return false;
      await gh.react(c.repo, c, "eyes").catch(() => {});
      await slack.post(row.channel, anchorOf(row), triggerNote({ url: c.url, repo: c.repo, number: c.number, text }));
      gstore.setOrigin({ requestId: row.id, ...origin });
      await runs.submitFollowUp(row, requester, [triggerFollowUp({ url: c.url, text })]);
      this.#d.log(`/cook on ${c.url} continues ${row.id}`);
      return true;
    }

    const issue = await gh.issue(c.repo, c.number);
    const channel = await slack.openDm(ownerId);
    if (!channel) throw new Error("couldn't open the owner's DM");
    await gh.react(c.repo, c, "eyes").catch(() => {});
    const threadTs = await slack.post(channel, null, `🍪 \`/cook\` on <${issue.url}|${c.repo}#${c.number}> · ${issue.title}\n>${text.slice(0, 600).replace(/\n/g, "\n>")}`);
    if (!threadTs) throw new Error("couldn't post in the owner's DM");
    const created = await runs.submitNew({
      channel,
      threadTs,
      requester,
      channelKind: "dm",
      messages: [triggerMessage({ url: c.url, repo: c.repo, number: c.number, onPr: issue.isPr, title: issue.title, text })],
      transcript: [],
    });
    gstore.link(`${c.repo}#${c.number}`.toLowerCase(), created.id);
    gstore.setOrigin({ requestId: created.id, ...origin });
    this.#d.log(`/cook on ${c.url} started ${created.id}`);
    return true;
  }
}
