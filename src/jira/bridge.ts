// The Jira integration (docs/JIRA.md): polls Jira with the owner's own login, starts jobs for
// tickets handed over, copies comments and answers between the ticket and the job's Slack thread, and
// posts the agent's results, files and moves back on the ticket. Every Jira write is made here, in
// code; the agent only works and replies.
import path from "node:path";
import { mkdirSync } from "node:fs";
import type { JiraConfig } from "../config.ts";
import type { Store, RequestRow } from "../store/db.ts";
import type { AfterReplyInfo, Requester, Supervisor, SupervisorHooks } from "../runs/supervisor.ts";
import type { PromptContext } from "../agent/prompt.ts";
import { redactText } from "../relay/redact.ts";
import { brand } from "../brand.ts";
import { footerMark, jiraLines } from "../copy/jira.ts";
import { adfToText, mentionParagraph, toAdf, withAdfFooter, type AdfDoc } from "./adf.ts";
import type { JiraIssue, JiraPort, JiraUser } from "./cli.ts";
import { eventsFor, isQaStatus, type JiraEvent, type JobMode } from "./events.ts";
import { buildJiraFollowUp, buildRetest, buildSentBack, buildTicketPrompt, jiraRules } from "./prompt.ts";

/** The Slack calls the bridge makes (SlackAdapter has them all). */
export interface JiraSlack {
  post(channel: string, threadTs: string | null, text: string): Promise<string | undefined>;
  openDm(userId: string): Promise<string | undefined>;
  permalink(channel: string, ts: string): Promise<string | undefined>;
  userName(userId: string): Promise<string>;
}

export interface JiraBridgeDeps {
  config: JiraConfig;
  jira: JiraPort;
  store: Store;
  supervisor: Supervisor;
  slack: JiraSlack;
  workspace: string;
  /** The owner's Slack user ID, once known. */
  ownerId: () => string;
  /** Relay mode: personal details are masked in Jira text, both ways, as Slack text is. */
  redact: boolean;
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}

/** Catch up on at most this much after the worker was off. */
const CATCH_UP_MS = 24 * 3600_000;
/** Look a little further back than the last poll: Jira's search index can lag behind a change. */
const OVERLAP_MS = 10 * 60_000;
const MAX_ATTEMPTS = 3;
const MAX_ATTACHMENT = 20 * 1024 * 1024;
const PROMPT_COMMENTS = 10;
/** `take BUG-123 …` / `test BUG-123 …`: the key in capitals, so "test utf-8 handling" isn't one. */
const TAKE = /^(take|test)\s+([A-Z][A-Z0-9_]+-\d+)\b[\s:,.-]*([\s\S]*)$/;
const TAKE_WORD = /^(?:take|test)\s/i;
const APPROVE = /^approve\W*$/i;
/** `send back`, optionally with a reason: `send back: the button is still hidden`. */
const SEND_BACK = /^send\s+back\b(?:\s*[:,-]\s*|\s+(?:because\s+)?)?([\s\S]*)$/i;
const TEST = /^(?:test|test it|qa)\W*$/i;

export class JiraBridge {
  readonly #d: Required<JiraBridgeDeps>;
  #me: (JiraUser & { site: string }) | null = null;
  #polling = false;
  #down = false;
  readonly #attempts = new Map<string, number>();
  /** Polls in a row a ticket's comments couldn't be read. */
  readonly #ticketFailures = new Map<string, number>();

  constructor(deps: JiraBridgeDeps) {
    this.#d = { now: Date.now, log: (m, e) => console.log(`${brand.tag} jira: ${m}`, e ?? ""), ...deps };
  }

  /** The supervisor hooks that tie a conversation to its ticket. */
  hooks(): SupervisorHooks {
    return {
      notes: (row) => (row.jiraKey ? jiraRules(row.jiraKey, mode(row)) : undefined),
      afterReply: (row, info) => this.#afterReply(row, info),
      prChanged: (row, state) => this.#prChanged(row, state),
    };
  }

  async #whoami(): Promise<JiraUser & { site: string }> {
    this.#me ??= await this.#d.jira.me();
    return this.#me;
  }

  #url(key: string): string {
    return `${this.#me?.site ?? ""}/browse/${key}`;
  }

  #commentUrl(key: string, eventId: string): string {
    return `${this.#url(key)}?focusedCommentId=${eventId.replace(/^comment:/, "")}`;
  }

  #clean(text: string): string {
    return this.#d.redact ? redactText(text) : text;
  }

  // ---- Polling -----------------------------------------------------------------------------

  /** One poll: every new event on the watched projects, oldest first. Safe to call on an interval. */
  async poll(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    const { store, config, jira } = this.#d;
    const now = this.#d.now();
    try {
      const me = await this.#whoami();
      const startedAt = Number(store.jiraState("startedAt"));
      if (!Number.isFinite(startedAt) || !startedAt) {
        // First start: only what happens from now on counts (no backfill).
        store.setJiraState("startedAt", String(now));
        store.setJiraState("lastPoll", String(now));
        this.#d.log(`watching ${[...config.projects.keys()].join(", ")} as ${me.displayName}`);
        return;
      }
      const lastPoll = Number(store.jiraState("lastPoll")) || now;
      const floor = Math.max(startedAt, lastPoll - OVERLAP_MS, now - CATCH_UP_MS);
      const keys = store
        .jiraRequests()
        .filter((r) => now - r.updatedAt < 30 * 24 * 3600_000 && store.jiraState(`unwatched:${r.jiraKey}`) !== "1")
        .map((r) => r.jiraKey!)
        .filter((k, i, all) => all.indexOf(k) === i)
        .slice(0, 100);
      const issues = await jira.updatedIssues([...config.projects.keys()], (now - floor) / 60_000 + 1, {
        words: triggerWords(config.trigger),
        label: config.trigger,
        keys,
      });
      let failed = false;
      for (const issue of issues) {
        let comments;
        try {
          comments = await jira.comments(issue.key);
        } catch (err) {
          // One unreadable ticket doesn't hold up the others. The cursor stays put, so it's read again
          // next time (events already handled are skipped by id); after 3 tries it's skipped, and said.
          const n = (this.#ticketFailures.get(issue.key) ?? 0) + 1;
          this.#ticketFailures.set(issue.key, n);
          this.#d.log(`couldn't read ${issue.key}'s comments (try ${n})`, err);
          if (n < MAX_ATTEMPTS) failed = true;
          else if (n === MAX_ATTEMPTS) await this.#dmOwner(jiraLines.ticketUnreadable(issue.key, errText(err))).catch(() => {});
          continue;
        }
        this.#ticketFailures.delete(issue.key);
        const events = eventsFor(issue, comments, {
          ownerId: me.accountId,
          trigger: triggerWords(config.trigger),
          sinceMs: floor,
          seen: (id) => store.jiraSeen(id),
          isOwn: (text) => text.includes(footerMark()),
        });
        for (const ev of events) await this.#handleOnce(issue, ev);
      }
      if (!failed) store.setJiraState("lastPoll", String(now));
      if (this.#down) {
        this.#down = false;
        await this.#dmOwner(jiraLines.jiraBack);
      }
    } catch (err) {
      this.#d.log("poll failed", err);
      if (!this.#down) {
        this.#down = true;
        await this.#dmOwner(jiraLines.jiraDown(errText(err))).catch(() => {});
      }
    } finally {
      this.#polling = false;
    }
  }

  /** Handles an event, marking it done; a failing one is retried on the next polls, then skipped. */
  async #handleOnce(issue: JiraIssue, ev: JiraEvent): Promise<void> {
    try {
      await this.#handle(issue, ev);
      this.#d.store.markJiraSeen(ev.id);
      this.#attempts.delete(ev.id);
    } catch (err) {
      const n = (this.#attempts.get(ev.id) ?? 0) + 1;
      this.#attempts.set(ev.id, n);
      this.#d.log(`${ev.kind} on ${ev.key} failed (try ${n})`, err);
      if (n >= MAX_ATTEMPTS) {
        this.#d.store.markJiraSeen(ev.id);
        this.#attempts.delete(ev.id);
        await this.#dmOwner(jiraLines.eventFailed(ev.key, errText(err))).catch(() => {});
      }
    }
  }

  async #handle(issue: JiraIssue, ev: JiraEvent): Promise<void> {
    const { store, config } = this.#d;
    switch (ev.kind) {
      case "trigger": {
        // A named mode picks that job; otherwise the ticket's latest job carries on, and only a
        // ticket with no job yet gets its mode from its status.
        const latest = ev.mode ? undefined : store.findByJira(ev.key);
        const m: JobMode = ev.mode ?? (latest ? mode(latest) : isQaStatus(issue.status, config.qaStatuses) ? "test" : "build");
        const existing = latest ?? store.findByJira(ev.key, m);
        // A closed ticket asks first: a new job, or the label put back on (a comment to an existing job is deliberate).
        if (!ev.mode && issue.statusCategory === "done" && (!existing || ev.via === "label")) {
          await this.#dmOwner(jiraLines.closed(ev.key, this.#url(ev.key), issue.status));
          return;
        }
        // Accepted: the ticket is followed again (if it wasn't).
        store.setJiraState(`unwatched:${ev.key}`, "");
        if (existing) {
          // The label put back with nothing to do: follow the ticket again, without a turn.
          if (ev.via === "label" && !ev.text) {
            await this.#d.slack.post(existing.channel, existing.threadTs, jiraLines.followingAgain(ev.key));
            return;
          }
          // Handed to a test job again: a re-test, the same as `test` in Slack.
          if (mode(existing) === "test") {
            await this.#d.slack.post(existing.channel, existing.threadTs, jiraLines.comment(ev.by.displayName || "someone", this.#clean(ev.raw ?? ev.text), this.#commentUrl(ev.key, ev.id)));
            const blocked = this.#testBlocked(ev.key, existing);
            if (blocked) {
              await this.#d.slack.post(existing.channel, existing.threadTs, blocked);
              return;
            }
            await this.#retest(existing, ev.text);
            return;
          }
          const requester = await this.#requester();
          const note = ev.text || "(handed over again, with no note)";
          await this.#d.slack.post(existing.channel, existing.threadTs, jiraLines.comment(ev.by.displayName || requester.name, this.#clean(ev.raw ?? note), this.#commentUrl(ev.key, ev.id)));
          store.update(existing.id, { jiraPost: 1 });
          await this.#d.supervisor.submitFollowUp(existing, requester, [note], undefined, undefined, "jira", (ctx) =>
            buildJiraFollowUp(ev.key, [{ who: requester.name, text: this.#clean(note) }], ctx, { from: "Jira", answer: false }),
          );
          return;
        }
        await this.startJob({ issue, mode: m, instruction: ev.text, via: "Jira" });
        return;
      }
      case "untrigger": {
        const row = store.findByJira(ev.key);
        store.setJiraState(`unwatched:${ev.key}`, "1");
        if (!row) return;
        await this.#stopAll(ev.key);
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.unlabeled(ev.key, config.trigger));
        return;
      }
      case "verdict": {
        const row = store.findByJira(ev.key, "test");
        if (!row) {
          const latest = this.#watched(ev.key);
          if (latest) await this.#d.slack.post(latest.channel, latest.threadTs, jiraLines.signOffElsewhere(ev.key, undefined));
          return;
        }
        await this.verdict(row, ev.pass, ev.reason);
        return;
      }
      case "comment": {
        // Comments go to the job waiting on its questions, if one is; else the latest job.
        const waiting = this.#unwatched(ev.key) ? undefined : store.jiraJobs(ev.key).find((r) => r.status === "needs_input");
        const row = waiting ?? this.#watched(ev.key);
        if (!row) return;
        const url = this.#commentUrl(ev.key, ev.id);
        const who = ev.by.displayName || "someone";
        if (ev.restricted) {
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.restrictedComment(who, url));
          return;
        }
        // Masked here, before it leaves the worker (the relay masks again).
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.comment(who, this.#clean(ev.text), url));
        if (row.status !== "needs_input") return;
        // Only the reporter (who the questions were addressed to) or the owner may resume the agent,
        // once per round of questions: the job leaves needs_input as soon as the answer is sent. Not
        // the assignee: anyone who can assign can make themselves the assignee.
        const me = await this.#whoami();
        const allowed = [issue.reporter?.accountId, me.accountId].filter(Boolean);
        if (!allowed.includes(ev.by.accountId)) {
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.notAnAnswer(who));
          return;
        }
        const requester = await this.#requester();
        store.update(row.id, { jiraPost: 1 });
        await this.#d.supervisor.submitFollowUp(row, requester, [ev.text], undefined, undefined, "jira", (ctx) =>
          buildJiraFollowUp(ev.key, [{ who, text: this.#clean(ev.text) }], ctx, { from: "Jira", answer: true }),
        );
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.sentAsAnswer);
        await this.#startMove(store.get(row.id)!);
        return;
      }
      case "status": {
        const row = this.#watched(ev.key);
        if (!row) return;
        // Each move the worker made is remembered by ticket and status (it can make two in a row).
        const ours = `ourMove:${ev.key}:${ev.to.toLowerCase()}`;
        const own = store.jiraState(ours) === "1" && ev.by.accountId === (await this.#whoami()).accountId;
        if (own) store.setJiraState(ours, "");
        const who = ev.by.displayName || "someone";
        // Closed (by anyone, the worker's own sign-off move included): stop following it.
        if (issue.status === ev.to && issue.statusCategory === "done") {
          store.setJiraState(`unwatched:${ev.key}`, "1");
          await this.#stopAll(ev.key);
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.closedNow(ev.key, ev.to));
          return;
        }
        if (own) return;
        const testJob = store.findByJira(ev.key, "test");
        const qa = isQaStatus(ev.to, config.qaStatuses) && !(testJob && (testJob.status === "running" || testJob.status === "queued"));
        await this.#d.slack.post(row.channel, row.threadTs, qa ? jiraLines.movedToQa(ev.key, ev.to, who) : jiraLines.moved(ev.key, ev.to, who));
        return;
      }
    }
  }

  /** The ticket's latest job, unless the owner stopped following it. */
  #watched(key: string): RequestRow | undefined {
    return this.#unwatched(key) ? undefined : this.#d.store.findByJira(key);
  }

  /** The owner stopped following this ticket (label removed, or closed): nothing more goes on it. */
  #unwatched(key: string): boolean {
    return this.#d.store.jiraState(`unwatched:${key}`) === "1";
  }

  async #requester(): Promise<Requester> {
    const id = this.#d.ownerId();
    return { id, name: await this.#d.slack.userName(id) };
  }

  async #dmOwner(text: string): Promise<void> {
    const dm = await this.#d.slack.openDm(this.#d.ownerId());
    if (dm) await this.#d.slack.post(dm, null, text);
  }

  // ---- Starting jobs -----------------------------------------------------------------------

  /**
   * Starts a job on a ticket: a thread in the owner's DM, the agent's first prompt, a receipt on
   * the ticket, and the start move. `origin` is the Slack thread where `take` / `test` was typed.
   */
  async startJob(opts: { issue: JiraIssue; mode: JobMode; instruction: string; via: "Jira" | "Slack"; origin?: { channel: string; threadTs: string } }): Promise<RequestRow> {
    const { issue, mode: m } = opts;
    const { jira, config, store } = this.#d;
    await this.#whoami();
    const url = this.#url(issue.key);
    const project = config.projects.get(issue.key.split("-")[0]!) ?? {};
    const requester = await this.#requester();

    const comments = (await jira.comments(issue.key, 30))
      .filter((c) => !adfToText(c.body).includes(footerMark()))
      .slice(-PROMPT_COMMENTS)
      .map((c) => ({ who: c.author?.displayName ?? "someone", when: c.created.slice(0, 10), text: c.restricted ? "(restricted comment, not shown)" : this.#clean(adfToText(c.body)) }));
    const dir = path.join(this.#d.workspace, "inbox", `jira-${issue.key}-${this.#d.now().toString(36)}`);
    const attachments: string[] = [];
    for (const a of issue.attachments.filter((a) => a.size <= MAX_ATTACHMENT).slice(0, 10)) {
      mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, `${a.id}-${a.filename.replace(/[^\w.-]+/g, "_")}`);
      if (await jira.download(a.id, dest)) attachments.push(dest);
    }

    const dm = await this.#d.slack.openDm(requester.id);
    if (!dm) throw new Error("couldn't open a DM with the owner");
    const summary = this.#clean(issue.summary);
    const headerTs = await this.#d.slack.post(dm, null, jiraLines.header(issue.key, url, summary, m, opts.via));
    if (!headerTs) throw new Error("couldn't post the job's Slack thread");
    const permalink = await this.#d.slack.permalink(dm, headerTs);
    const buildRow = m === "test" ? store.findByJira(issue.key, "build") : undefined;

    const row = await this.#d.supervisor.submitNew({
      channel: dm,
      threadTs: headerTs,
      requester,
      channelKind: "dm",
      permalink,
      messages: [`${issue.key}: ${summary}`],
      jiraKey: issue.key,
      jiraMode: m,
      prompt: (ctx) =>
        buildTicketPrompt(
          {
            key: issue.key,
            url,
            summary,
            issueType: issue.issueType,
            status: issue.status,
            reporter: issue.reporter?.displayName,
            description: this.#clean(adfToText(issue.description)),
            comments,
            attachments,
            mode: m,
            instruction: this.#clean(opts.instruction),
            via: opts.via,
            repo: project.repo,
            qaUrl: project.qaUrl,
            prUrl: buildRow?.prUrl ?? undefined,
          },
          ctx,
        ),
    });
    this.#d.log(`started a ${m} job for ${issue.key} (${row.id})`);

    // The receipt and the start move tell people watching the ticket that it was picked up.
    const extra: string[] = [];
    try {
      await this.#comment(issue.key, toAdf(jiraLines.receipt(m)), requester.name);
      extra.push(jiraLines.receiptPosted);
    } catch (err) {
      extra.push(`couldn't comment on the ticket: ${errText(err)}`);
    }
    await this.#d.slack.post(dm, headerTs, jiraLines.pickedUp(issue.key, url, extra));
    if (opts.origin) await this.#d.slack.post(opts.origin.channel, opts.origin.threadTs, jiraLines.startedElsewhere(issue.key, permalink));
    return row;
  }

  /**
   * `take BUG-123` / `test BUG-123` typed to the bot in Slack. True when it was one (handled,
   * including when it couldn't start); false for anything else.
   */
  async startFromSlack(text: string, origin: { channel: string; threadTs: string }): Promise<boolean> {
    const t = text.trim();
    // The command word may be capitalised ("Take BUG-1"); the key must be as Jira writes it.
    const m = TAKE_WORD.test(t) ? TAKE.exec(t.replace(/^\S+/, (w) => w.toLowerCase())) : null;
    if (!m) return false;
    const key = m[2]!;
    const want: JobMode = m[1] === "test" ? "test" : "build";
    const note = m[3]!.trim();
    const { config, store } = this.#d;
    // Not a watched project: an ordinary request ("take SHA-256 out of the hasher"), for the agent.
    if (!config.projects.has(key.split("-")[0]!)) return false;
    store.setJiraState(`unwatched:${key}`, "");
    const existing = store.findByJira(key, want);
    if (existing) {
      const say = (line: string) => this.#d.slack.post(origin.channel, origin.threadTs, line);
      // `test BUG-123` again: the same re-test as everywhere else.
      if (want === "test") {
        const blocked = this.#testBlocked(key, existing);
        if (blocked) await say(blocked);
        else {
          await this.#retest(existing, note);
          await say(jiraLines.retesting(key, existing.permalink ?? undefined));
        }
        return true;
      }
      await say(jiraLines.alreadyRunning(key, want, existing.permalink ?? undefined, !!note));
      if (note) {
        // On the ticket too, so people there see what the reply answers.
        try {
          await this.#comment(key, toAdf(jiraLines.slackNote((await this.#requester()).name, this.#clean(note))), (await this.#requester()).name);
        } catch (err) {
          await say(jiraLines.postFailed(key, errText(err)));
        }
        store.update(existing.id, { jiraPost: 1 });
        await this.#d.supervisor.submitFollowUp(existing, await this.#requester(), [note], undefined, undefined, "jira", (ctx) =>
          buildJiraFollowUp(key, [{ who: ctx.ownerName, text: this.#clean(note) }], ctx, { from: "Slack", answer: false }),
        );
      }
      return true;
    }
    let issue: JiraIssue;
    try {
      issue = await this.#d.jira.issue(key);
    } catch (err) {
      await this.#d.slack.post(origin.channel, origin.threadTs, jiraLines.notFound(key, errText(err)));
      return true;
    }
    await this.startJob({ issue, mode: want, instruction: note, via: "Slack", origin });
    return true;
  }

  // ---- Slack replies in a job's thread -------------------------------------------------------

  /**
   * `approve`, `send back` or `test` in a job's thread. "done" when it worked (the worker reacts ✅),
   * "refused" when it was a command that couldn't run (the reason is posted in this thread), false
   * when it isn't a command here and goes to the agent as an ordinary message.
   *
   * - While a job waits on its questions, every reply is an answer, even "approve".
   * - Sign-off (`approve`, `send back`) only in a test job's thread; in a build thread it points there.
   * - `test` in a build thread starts the test job, or re-tests in it; in an idle test thread it re-tests.
   */
  async slackCommand(row: RequestRow, text: string): Promise<"done" | "refused" | false> {
    if (!row.jiraKey || row.status === "needs_input") return false;
    const key = row.jiraKey;
    const t = text.trim();
    const signOff = APPROVE.test(t) || SEND_BACK.test(t);
    const test = TEST.test(t);
    if (!signOff && !test) return false;
    const say = (line: string) => this.#d.slack.post(row.channel, row.threadTs, line);
    if (this.#unwatched(key)) {
      await say(jiraLines.unfollowed(key));
      return "refused";
    }
    const testJob = row.jiraMode === "test" ? row : this.#d.store.findByJira(key, "test");
    if (signOff) {
      if (row.jiraMode !== "test") {
        await say(jiraLines.signOffElsewhere(key, testJob?.permalink ?? undefined));
        return "refused";
      }
      const reason = APPROVE.test(t) ? undefined : SEND_BACK.exec(t)![1]!.trim() || undefined;
      return (await this.verdict(row, APPROVE.test(t), reason)) ? "done" : "refused";
    }
    const blocked = this.#testBlocked(key, testJob);
    if (blocked) {
      await say(blocked);
      return "refused";
    }
    if (testJob) {
      await this.#retest(testJob, "");
      if (testJob.id !== row.id) await say(jiraLines.retesting(key, testJob.permalink ?? undefined));
      return "done";
    }
    const issue = await this.#d.jira.issue(key);
    await this.startJob({ issue, mode: "test", instruction: "", via: "Slack", origin: { channel: row.channel, threadTs: row.threadTs } });
    return "done";
  }

  /**
   * Why a test can't start now, or null: a test is already running, or the build job is still making
   * its fix (a result would be against old code). The same check for every way a test is asked for.
   */
  #testBlocked(key: string, testJob?: RequestRow): string | null {
    const busy = (r?: RequestRow) => !!r && (r.status === "running" || r.status === "queued");
    if (busy(testJob)) return jiraLines.testRunning;
    if (busy(this.#d.store.findByJira(key, "build"))) return jiraLines.buildRunning(key);
    return null;
  }

  /** The test job tests again, against the build job's current PR. The old result is void. */
  async #retest(testJob: RequestRow, note: string): Promise<void> {
    const key = testJob.jiraKey!;
    const requester = await this.#requester();
    const prUrl = this.#d.store.findByJira(key, "build")?.prUrl ?? undefined;
    this.#d.store.update(testJob.id, { jiraPost: 1, jiraQa: null, jiraSigned: 0 });
    await this.#d.supervisor.submitFollowUp(testJob, requester, [note || "Test it again"], undefined, undefined, "jira", (ctx) => buildRetest(key, prUrl, ctx, note && this.#clean(note)));
  }

  /**
   * The owner replied in a job's thread. While the agent is waiting on its questions, the reply is
   * an answer: it's copied to the ticket, and the agent is told so. Returns the prompt to use, or
   * undefined for an ordinary follow-up.
   */
  async fromSlack(row: RequestRow, requester: Requester, texts: string[]): Promise<((ctx: PromptContext) => string) | "held" | undefined> {
    if (!row.jiraKey || row.status !== "needs_input" || this.#unwatched(row.jiraKey)) return undefined;
    const text = texts.join("\n\n");
    try {
      await this.#comment(row.jiraKey, toAdf(jiraLines.slackAnswer(requester.name, this.#clean(text))), requester.name);
    } catch (err) {
      // Not copied, so not sent either: both sides keep reading the same. The job keeps waiting.
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.answerHeld(row.jiraKey, errText(err)));
      return "held";
    }
    this.#d.store.update(row.id, { jiraPost: 1 });
    await this.#d.slack.post(row.channel, row.threadTs, jiraLines.answerCopied(row.jiraKey, this.#url(row.jiraKey)));
    await this.#startMove(row);
    return (ctx) => buildJiraFollowUp(row.jiraKey!, [{ who: requester.name, text }], ctx, { from: "Slack", answer: true });
  }

  /** The owner's sign-off on a test job: comment it on the ticket and make the pass or fail move. */
  /** True when it was signed off; false when it couldn't be (the reason is posted). */
  async verdict(row: RequestRow, pass: boolean, reason?: string): Promise<boolean> {
    const key = row.jiraKey!;
    if (this.#unwatched(key)) {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.unfollowed(key));
      return false;
    }
    // Only the latest finished result counts: not while a test runs (its old result is void).
    if (row.status === "running" || row.status === "queued") {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.testRunning);
      return false;
    }
    if (row.jiraMode !== "test" || !row.jiraQa || row.jiraQa === "blocked") {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.nothingToSignOff);
      return false;
    }
    if (row.jiraSigned) {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.alreadySigned);
      return false;
    }
    const requester = await this.#requester();
    const extra: string[] = [];
    try {
      await this.#comment(key, toAdf(jiraLines.verdictComment(requester.name, pass, reason && this.#clean(reason))), requester.name);
    } catch (err) {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.postFailed(key, errText(err)));
      return false;
    }
    // Signed off once the comment is on the ticket, so trying again never posts it twice.
    this.#d.store.update(row.id, { jiraSigned: 1 });
    const target = pass ? this.#d.config.moves.pass : this.#d.config.moves.fail;
    if (target) {
      try {
        extra.push(await this.#move(key, target));
      } catch (err) {
        extra.push(jiraLines.moveFailed(target, errText(err)));
      }
    }
    // Sent back: the test report goes, word for word, to the build job as its next message.
    const build = pass ? undefined : this.#d.store.findByJira(key, "build");
    const report = this.#d.store.jiraState(`qaReport:${row.id}`);
    if (build && report) {
      this.#d.store.update(build.id, { jiraPost: 1 });
      // When its fix is done, the PR move is made again (the ticket was moved back).
      this.#d.store.setJiraState(`sentBack:${build.id}`, "1");
      // Merged or closed: pushing to it ships nothing, so the fix needs a new PR.
      const merged = build.prState === "MERGED" || build.prState === "CLOSED";
      await this.#d.supervisor.submitFollowUp(build, requester, [report], undefined, undefined, "jira", (ctx) => buildSentBack(key, requester.name, report, ctx, reason, merged ? build.prUrl ?? undefined : undefined));
      await this.#d.slack.post(build.channel, build.threadTs, jiraLines.sentBackToBuild(key, row.permalink ?? undefined));
      extra.push(jiraLines.reportPassed);
    }
    await this.#d.slack.post(row.channel, row.threadTs, jiraLines.signedOff(key, pass, extra));
    return true;
  }

  // ---- After the agent replies, and PR events ------------------------------------------------

  async #afterReply(row: RequestRow, info: AfterReplyInfo): Promise<void> {
    const key = row.jiraKey;
    const status = info.result?.status;
    // Automatic turns (the GitHub integration's review and CI fixes) stay off the ticket.
    if (!key || !info.result || info.auto || this.#unwatched(key)) return;
    // What goes on the ticket: replies to turns Jira started (and the job's first turn), answers to
    // its questions, new questions, finished work, failures and test results. Ordinary Slack chat
    // in the thread ("answered", started in Slack) stays in Slack.
    const post = row.jiraPost === 1 || status !== "answered" || !!info.result.qa;
    if (row.jiraPost) this.#d.store.update(row.id, { jiraPost: 0 });
    if (!post) return;
    const { config, jira } = this.#d;
    await this.#whoami();
    const extra: string[] = [];
    try {
      let doc = toAdf(this.#clean(info.reply));
      if (status === "needs_input") {
        const reporter = (await jira.issue(key)).reporter;
        if (reporter) doc = { ...doc, content: [mentionParagraph(reporter.accountId, reporter.displayName, jiraLines.questionsIntro), ...doc.content] };
      }
      await this.#comment(key, doc, row.requesterName, row.prUrl);
      if (info.media.length) {
        await jira.upload(key, info.media).catch((err) => extra.push(`couldn't attach the files: ${errText(err)}`));
        if (!extra.length) extra.push(`${info.media.length} file${info.media.length === 1 ? "" : "s"} attached`);
      }
      // Work began (it didn't stop to ask first): the start move, then the PR move.
      if (status !== "needs_input") {
        const started = await this.#startMove(row, false);
        if (started) extra.push(started);
      }
      // After a send-back, the fix counts once it's on a PR that can still merge: a new one, or the open one.
      const fixedAfterSendBack =
        (status === "done" || status === "answered") && this.#d.store.jiraState(`sentBack:${row.id}`) === "1" && (info.prOpened || (!!row.prUrl && row.prState === "OPEN"));
      if (mode(row) === "build" && (info.prOpened || fixedAfterSendBack) && config.moves.pr) extra.push(await this.#move(key, config.moves.pr));
      if (fixedAfterSendBack) this.#d.store.setJiraState(`sentBack:${row.id}`, "");
      else if (status === "done" && this.#d.store.jiraState(`sentBack:${row.id}`) === "1") extra.push(jiraLines.fixNotOnOpenPr);
    } catch (err) {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.postFailed(key, errText(err)));
      return;
    }
    let tail = "";
    if (mode(row) === "test" && info.result.qa) {
      this.#d.store.update(row.id, { jiraQa: info.result.qa, jiraSigned: 0 });
      this.#d.store.setJiraState(`qaReport:${row.id}`, this.#clean(info.reply));
      if (info.result.qa !== "blocked") tail = `\n${jiraLines.signOff(info.result.qa, config.moves.pass, config.moves.fail)}`;
    }
    await this.#d.slack.post(row.channel, row.threadTs, jiraLines.posted(key, this.#url(key), extra) + tail);
  }

  async #prChanged(row: RequestRow, state: "MERGED" | "CLOSED"): Promise<void> {
    if (!row.jiraKey || mode(row) !== "build" || !row.prUrl || this.#unwatched(row.jiraKey)) return;
    const extra: string[] = [];
    try {
      await this.#whoami();
      await this.#comment(row.jiraKey, toAdf(jiraLines.prComment(state, row.prUrl)), row.requesterName);
      if (state === "MERGED" && this.#d.config.moves.merge) extra.push(await this.#move(row.jiraKey, this.#d.config.moves.merge));
    } catch (err) {
      // Shown, not just logged: the merge is recorded already, so nothing would try this again.
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.postFailed(row.jiraKey, errText(err)));
      return;
    }
    await this.#d.slack.post(row.channel, row.threadTs, jiraLines.prMerged(row.jiraKey, extra, state === "MERGED"));
  }

  /**
   * The start move (JIRA_ON_START), once per build job, when the agent actually starts work: an
   * answer to its questions arrived, or a turn ended without questions. Not at pickup, so a ticket the
   * agent is still asking about doesn't look like it's being worked on. `announce`: say so in Slack.
   */
  async #startMove(row: RequestRow, announce = true): Promise<string | undefined> {
    const target = this.#d.config.moves.start;
    const key = row.jiraKey;
    if (!target || !key || mode(row) !== "build" || this.#d.store.jiraState(`started:${row.id}`) === "1" || this.#unwatched(key)) return undefined;
    this.#d.store.setJiraState(`started:${row.id}`, "1");
    try {
      const line = await this.#move(key, target);
      if (announce) await this.#d.slack.post(row.channel, row.threadTs, jiraLines.workStarted(key, this.#url(key), line));
      return line;
    } catch (err) {
      const line = jiraLines.moveFailed(target, errText(err));
      if (announce) await this.#d.slack.post(row.channel, row.threadTs, jiraLines.workStarted(key, this.#url(key), line));
      return line;
    }
  }

  /** Stops every running or queued job on a ticket. */
  async #stopAll(key: string): Promise<void> {
    for (const r of this.#d.store.jiraJobs(key)) if (r.status === "running" || r.status === "queued") await this.#d.supervisor.stop(r);
  }

  // ---- Jira writes -------------------------------------------------------------------------

  /** Posts a comment with the footer, and remembers it so it's never read back as an event. */
  async #comment(key: string, doc: AdfDoc, owner: string, prUrl?: string | null): Promise<void> {
    // The last line of defence: nothing is posted on a ticket the owner stopped following.
    if (this.#unwatched(key)) throw new Error("you stopped following this ticket");
    const id = await this.#d.jira.comment(key, withAdfFooter(doc, jiraLines.footer(owner, prUrl)));
    this.#d.store.markJiraSeen(`comment:${id}`);
  }

  /** Makes a move by transition or status name. Returns a short line saying what happened (never throws for a refused move). */
  async #move(key: string, name: string): Promise<string> {
    if (this.#unwatched(key)) return jiraLines.moveFailed(name, "you stopped following this ticket");
    const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
    const options = await this.#d.jira.transitions(key);
    const t = options.find((o) => norm(o.name) === norm(name)) ?? options.find((o) => norm(o.to) === norm(name));
    if (!t) return jiraLines.moveUnavailable(name, options.map((o) => o.to));
    const ours = `ourMove:${key}:${t.to.toLowerCase()}`;
    this.#d.store.setJiraState(ours, "1");
    try {
      await this.#d.jira.transition(key, t.id);
    } catch (err) {
      // Not moved: a later move to this status by someone else must still be announced.
      this.#d.store.setJiraState(ours, "");
      return jiraLines.moveFailed(name, errText(err));
    }
    return jiraLines.movedTo(t.to);
  }
}

/** The words that hand a ticket over: the trigger, and `/cook` as on GitHub when it's "cookie". */
function triggerWords(trigger: string): string[] {
  return trigger.toLowerCase() === "cookie" ? ["cookie", "cook"] : [trigger];
}

function mode(row: RequestRow): JobMode {
  return row.jiraMode === "test" ? "test" : "build";
}

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}
