// The Jira integration (docs/JIRA.md) for one `jira` CLI profile (one site): polls Jira with the
// owner's own login, starts jobs for tickets handed over, copies comments and answers between the
// ticket and the job's Slack thread, and posts the agent's results, files and moves back on the
// ticket. Every Jira write is made here, in code; the agent only works and replies. With several
// profiles, there's one bridge per profile, and src/jira/sites.ts hands each its own work.
import { createHash } from "node:crypto";
import type { JiraConfig } from "../config.ts";
import type { JiraStore, Store, RequestRow } from "../store/db.ts";
import type { AfterReplyInfo, Requester, Supervisor, SupervisorHooks } from "../runs/supervisor.ts";
import type { PromptContext } from "../agent/prompt.ts";
import { unfold } from "../agent/result.ts";
import { redactText } from "../relay/redact.ts";
import { retryable } from "../slack/transport.ts";
import { DEFAULT_TRIGGER, SHORT_TRIGGER, brand } from "../brand.ts";
import { footerMark, jiraLines } from "../copy/jira.ts";
import { fileHoldsOwnSecret, looksSecret, maskSecrets } from "../shared/secrets.ts";
import { adfToText, mapAdfText, mediaNodes, mentionParagraph, toAdf, withAdfFooter, withAdfNotice, type AdfDoc, type AdfNode } from "./adf.ts";
import type { JiraIssue, JiraPort, JiraUser } from "./cli.ts";
import { eventsFor, isQaStatus, otherLiveJob, type JiraEvent, type JobMode } from "./events.ts";
import { buildJiraFollowUp, buildJiraLinked, buildRetest, buildSentBack, buildTicketPrompt, jiraRules } from "./prompt.ts";
import { answerText, answerWidget, type HomeSpec, type Widget, type WidgetEvent } from "../slack/widgets.ts";
import { card, failedChecks, homeSpec, signOffWidget, testWidget, type HomeItem } from "./widgets.ts";

/** The Slack calls the bridge makes (SlackAdapter has them all). */
export interface JiraSlack {
  post(channel: string, threadTs: string | null, text: string, opts?: { widget?: Widget }): Promise<string | undefined>;
  /** Edits a message; without `widget`, its buttons go. */
  update(channel: string, ts: string, text: string, widget?: Widget): Promise<void>;
  publishHome(home: HomeSpec): Promise<void>;
  watchLinks(site: string, projects: string[]): Promise<void>;
  openDm(userId: string): Promise<string | undefined>;
  permalink(channel: string, ts: string): Promise<string | undefined>;
  userName(userId: string): Promise<string>;
}

/** The Home tab, shared by every profile's bridge: published once the owner has opened it. */
export interface HomeBoard {
  seen: boolean;
  publish(idle?: Settled): Promise<void>;
}

export interface JiraBridgeDeps {
  config: JiraConfig;
  /** The `jira` CLI profile this bridge works through; its jobs and state are kept apart from other profiles'. */
  profile: string;
  jira: JiraPort;
  store: Store;
  supervisor: Supervisor;
  slack: JiraSlack;
  /** The owner's Slack user ID, once known. */
  ownerId: () => string;
  /** Relay mode: personal details are masked in Jira text, both ways, as Slack text is. */
  redact: boolean;
  /** The owner's conversations that aren't Jira jobs, for the Home tab (src/worker/home.ts). */
  otherWork?: () =>
    | { waiting: Array<{ text: string; widget?: Widget }>; running: Array<{ text: string; widget?: Widget }>; recent: Array<{ text: string; widget?: Widget }> }
    | undefined;
  /** Buttons, forms, the live card and the Home tab are on (the relay offers them). */
  widgets?: () => boolean;
  /** The GitHub card's CI and review line for a conversation's PR, when GitHub support has one. */
  prLine?: (requestId: string) => string | undefined;
  /** Ask the relay for pasted-link prompts for this site (it keeps one site per owner, so one bridge does). */
  links?: boolean;
  /** The shared Home tab (several profiles); by default this bridge publishes its own tickets. */
  home?: HomeBoard;
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}

/** Catch up on at most this much after the worker was off. */
const CATCH_UP_MS = 24 * 3600_000;
/** Look a little further back than the last poll: Jira's search index can lag behind a change. */
const OVERLAP_MS = 10 * 60_000;
const MAX_ATTEMPTS = 3;
/**
 * The owner is told Jira is unreachable only once polls have failed this many times in a row,
 * for at least DOWN_AFTER_MS. A network blip or waking from sleep fails a poll or two; it isn't news.
 */
const DOWN_AFTER_FAILURES = 3;
const DOWN_AFTER_MS = 5 * 60_000;
/** `take BUG-123 …` / `test BUG-123 …`: the key in capitals, so "test utf-8 handling" isn't one. */
const TAKE = /^(take|test)\s+([A-Z][A-Z0-9_]+-\d+)\b[\s:,.-]*([\s\S]*)$/;
const TAKE_WORD = /^(?:take|test)\s/i;
/** `anyway` first in the note of a `take` / `test`: start even though a teammate's agent has the ticket. */
const ANYWAY = /^anyway\b[\s:,.-]*([\s\S]*)$/i;
const APPROVE = /^approve\W*$/i;
/** `send back`, optionally with a reason: `send back: the button is still hidden`. */
const SEND_BACK = /^send\s+back\b(?:\s*[:,-]\s*|\s+(?:because\s+)?)?([\s\S]*)$/i;
const TEST = /^(?:test|test it|qa)\W*$/i;
const REMIND_MS = 3600_000;
/** A Jira error saying what was asked for isn't there (HTTP 404: already deleted, say). */
const GONE = /\b404\b/;
/** The start of a private key block, which masking per piece of a comment can't cover. */
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
/** How often the worker tells the relay which Jira links to prompt about (it forgets on restart). */
const LINKS_EVERY_MS = 10 * 60_000;
/** How long the list of projects the login can see is kept (with no JIRA_PROJECTS). */
const PROJECTS_EVERY_MS = 3600_000;

export class JiraBridge {
  readonly #d: Required<JiraBridgeDeps>;
  /** This profile's jobs and Jira state. */
  readonly #j: JiraStore;
  readonly #home: HomeBoard;
  #projects: { keys: string[]; at: number } | null = null;
  #me: (JiraUser & { site: string }) | null = null;
  #polling = false;
  readonly #attempts = new Map<string, number>();
  /** Polls in a row a ticket's comments couldn't be read. */
  readonly #ticketFailures = new Map<string, number>();
  /** Widget actions in progress, per ticket (see onAction). */
  readonly #lanes = new Map<string, Promise<void>>();
  /**
   * Whatever can start a job on a ticket, in progress, per ticket (see #oneStart): `take` / `test`
   * from Slack, `test` in a job's thread or on its card, and a hand-over on the ticket. Separate from
   * `#lanes`: a link prompt's button runs `startFromSlack` inside its ticket's lane, and would wait on
   * itself. So nothing run under #oneStart goes back through `onAction`, `startFromSlack` or
   * `slackCommand`.
   */
  readonly #starts = new Map<string, Promise<unknown>>();
  /** Test jobs whose sign-off is being posted right now (see verdict). */
  readonly #signing = new Set<string>();
  #linksAt = 0;

  constructor(deps: JiraBridgeDeps) {
    const home: HomeBoard = { seen: false, publish: (idle) => this.#publishHome(idle) };
    this.#d = {
      now: Date.now,
      log: (m, e) => console.log(`${brand.tag} jira (${deps.profile}): ${m}`, e ?? ""),
      widgets: () => false,
      prLine: () => undefined,
      otherWork: () => undefined,
      links: true,
      home,
      ...deps,
    };
    this.#j = deps.store.jira(deps.profile);
    this.#home = this.#d.home;
  }

  get profile(): string {
    return this.#d.profile;
  }

  /**
   * The projects this bridge watches: those in JIRA_PROJECTS that this site has (all of them, if Jira
   * can't say), else every project the login can see. The list is asked for once an hour. Used for
   * `take KEY` from Slack and for link prompts; polling needs no list.
   */
  async watchedProjects(): Promise<string[]> {
    const listed = [...this.#d.config.projects.keys()];
    const now = this.#d.now();
    if (!this.#projects || now - this.#projects.at >= PROJECTS_EVERY_MS) {
      try {
        this.#projects = { keys: await this.#d.jira.projects(), at: now };
      } catch (err) {
        // Jira can't say right now: the last list it gave, else the listed projects as they are.
        if (this.#projects) return listed.length ? listed.filter((p) => this.#projects!.keys.includes(p)) : this.#projects.keys;
        if (!listed.length) throw err;
        return listed;
      }
    }
    const visible = this.#projects.keys;
    return listed.length ? listed.filter((p) => visible.includes(p)) : visible;
  }

  /** True when this bridge watches the project (`BUG` for BUG-123). False when it can't tell (Jira unreachable). */
  async watches(project: string): Promise<boolean> {
    return (await this.watchedProjects().catch(() => [] as string[])).includes(project);
  }

  #w(): boolean {
    return this.#d.widgets();
  }

  /** The supervisor hooks that tie a conversation to its ticket. */
  hooks(): SupervisorHooks {
    return {
      notes: (row) => (row.jiraKey ? jiraRules(row.jiraKey, this.#d.profile) : undefined),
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
    const { config, jira } = this.#d;
    const now = this.#d.now();
    try {
      const me = await this.#whoami();
      const startedAt = Number(this.#j.jiraState("startedAt"));
      if (!Number.isFinite(startedAt) || !startedAt) {
        // First start: only what happens from now on counts (no backfill).
        this.#j.setJiraState("startedAt", String(now));
        this.#j.setJiraState("lastPoll", String(now));
        this.#d.log(`watching ${config.projects.size ? [...config.projects.keys()].join(", ") : "every project"} on ${me.site} as ${me.displayName}`);
        return;
      }
      if (this.#w() && this.#d.links && now - this.#linksAt >= LINKS_EVERY_MS) {
        this.#linksAt = now;
        // The relay takes up to 50 projects for one site.
        await this.watchedProjects()
          .then((projects) => this.#d.slack.watchLinks(me.site, projects.slice(0, 50)))
          .catch((err) => this.#d.log("couldn't ask for link prompts", err));
      }
      await this.#dueReminders(now);
      const lastPoll = Number(this.#j.jiraState("lastPoll")) || now;
      const floor = Math.max(startedAt, lastPoll - OVERLAP_MS, now - CATCH_UP_MS);
      // Only this profile's tickets: another site may have the same key.
      const keys = this.#j
        .jiraRequests()
        .filter((r) => now - r.updatedAt < 30 * 24 * 3600_000 && this.#j.jiraState(`unwatched:${r.jiraKey}`) !== "1")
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
          seen: (id) => this.#j.jiraSeen(id),
          isOwn: (text) => text.includes(footerMark()),
        });
        // An event to try again keeps the cursor put too, or the next poll might no longer reach it.
        for (const ev of events) if (!(await this.#handleOnce(issue, ev))) failed = true;
      }
      if (!failed) this.#j.setJiraState("lastPoll", String(now));
      // Kept in the database, so a restart during an outage neither says it again nor forgets "back".
      if (this.#j.jiraState("failures")) {
        this.#j.setJiraState("failures", "");
        this.#j.setJiraState("failingSince", "");
      }
      if (this.#j.jiraState("down") === "1") {
        this.#j.setJiraState("down", "");
        await this.#dmOwner(jiraLines.jiraBack(this.#d.profile));
      }
    } catch (err) {
      this.#d.log("poll failed", err);
      const failures = (Number(this.#j.jiraState("failures")) || 0) + 1;
      const since = Number(this.#j.jiraState("failingSince")) || now;
      this.#j.setJiraState("failures", String(failures));
      this.#j.setJiraState("failingSince", String(since));
      if (this.#j.jiraState("down") !== "1" && failures >= DOWN_AFTER_FAILURES && now - since >= DOWN_AFTER_MS) {
        this.#j.setJiraState("down", "1");
        await this.#dmOwner(jiraLines.jiraDown(this.#d.profile, downReason(err))).catch(() => {});
      }
    } finally {
      this.#polling = false;
    }
  }

  /**
   * Handles an event, marking it done; a failing one is retried on the next polls, then skipped.
   * False when it failed and is to be tried again.
   */
  async #handleOnce(issue: JiraIssue, ev: JiraEvent): Promise<boolean> {
    try {
      await this.#handle(issue, ev);
      this.#j.markJiraSeen(ev.id);
      this.#attempts.delete(ev.id);
      return true;
    } catch (err) {
      const n = (this.#attempts.get(ev.id) ?? 0) + 1;
      this.#attempts.set(ev.id, n);
      this.#d.log(`${ev.kind} on ${ev.key} failed (try ${n})`, err);
      if (n < MAX_ATTEMPTS) return false;
      this.#j.markJiraSeen(ev.id);
      this.#attempts.delete(ev.id);
      await this.#dmOwner(jiraLines.eventFailed(ev.key, errText(err))).catch(() => {});
      return true;
    }
  }

  async #handle(issue: JiraIssue, ev: JiraEvent): Promise<void> {
    const { store, config } = this.#d;
    switch (ev.kind) {
      case "trigger": {
        // One at a time per ticket with `take` / `test` from Slack (see #starts): a job one of them
        // is starting is found here once it has started.
        await this.#oneStart(ev.key, async () => {
          // The ticket's latest job carries on; a ticket with no job gets one, and the agent decides
          // from the request whether it's a build or a test.
          const existing = this.#j.findByJira(ev.key);
          // A closed ticket asks first when the label is put on it (a comment is deliberate).
          if (issue.statusCategory === "done" && ev.via === "label") {
            await this.#dmOwner(jiraLines.closed(ev.key, this.#url(ev.key), issue.status));
            return;
          }
          // Accepted: the ticket is followed again (if it wasn't).
          this.#j.setJiraState(`unwatched:${ev.key}`, "");
          if (existing) {
            // The label put back with nothing to do: follow the ticket again, without a turn.
            if (ev.via === "label" && !ev.text) {
              await this.#d.slack.post(existing.channel, existing.threadTs, jiraLines.followingAgain(ev.key));
              return;
            }
            const requester = await this.#requester();
            const note = ev.text || "(handed over again, with no note)";
            await this.#d.slack.post(
              existing.channel,
              existing.threadTs,
              jiraLines.comment(ev.by.displayName || requester.name, this.#clean(ev.raw ?? note), this.#commentUrl(ev.key, ev.id)),
            );
            store.update(existing.id, { jiraPost: 1 });
            // The answer replies in this comment's thread (none for the label: it goes on the ticket).
            this.#j.setJiraState(`thread:${existing.id}`, ev.thread ?? "");
            await this.#d.supervisor.submitFollowUp(existing, requester, [note], undefined, undefined, "jira", (ctx) =>
              buildJiraFollowUp(ev.key, [{ text: this.#clean(note) }], ctx, { from: "Jira", answer: false }),
            );
            return;
          }
          await this.#startUnlessTaken({ issue, instruction: ev.text, via: "Jira", ...(ev.thread ? { thread: ev.thread } : {}) });
        });
        return;
      }
      case "untrigger": {
        const row = this.#j.findByJira(ev.key);
        // Before it's unwatched: nothing can go on the ticket after that.
        await this.#closeQuestions(ev.key);
        this.#j.setJiraState(`unwatched:${ev.key}`, "1");
        if (!row) return;
        // Nobody works on it now: no receipt says otherwise.
        for (const job of this.#j.jiraJobs(ev.key)) await this.#dropReceipt(job, ev.key);
        await this.#stopAll(ev.key);
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.unlabeled(ev.key, config.trigger));
        await this.#retireAll(ev.key);
        await this.#refresh(ev.key);
        return;
      }
      case "verdict": {
        const row = withResult(this.#j.jiraJobs(ev.key));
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
        const waiting = this.#unwatched(ev.key) ? undefined : this.#j.jiraJobs(ev.key).find((r) => r.status === "needs_input");
        const row = waiting ?? this.#watched(ev.key);
        const url = this.#commentUrl(ev.key, ev.id);
        const me = await this.#whoami();
        // The owner's own hand-over, edited by someone else: not acted on, and the owner is told why
        // (in the job's thread, or by DM when the ticket has no job yet).
        if (ev.addressed && ev.editedBy && ev.by.accountId === me.accountId) {
          const line = jiraLines.editedTrigger(ev.key, url, ev.editedBy.displayName || "someone");
          if (row) await this.#d.slack.post(row.channel, row.threadTs, line);
          else await this.#dmOwner(line);
          return;
        }
        if (!row) return;
        const who = ev.by.displayName || "someone";
        if (ev.restricted) {
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.restrictedComment(who, url));
          return;
        }
        // Masked here, before it leaves the worker (the relay masks again).
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.comment(who, this.#clean(ev.text), url));
        if (row.status !== "needs_input") return;
        // Edited by someone other than its writer (or the owner): the words may not be the writer's.
        if (ev.editedBy) {
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.editedNotUsed(who, ev.editedBy.displayName || "someone"));
          return;
        }
        // Calls the bot (the trigger anywhere in it), whoever wrote it: a request for the writer's own agent (a
        // teammate's worker reads the same comment), never an answer to this job's questions.
        if (ev.addressed) {
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.handedOverNotAnswer(who));
          return;
        }
        // Only the reporter (who the questions were addressed to) or the owner may resume the agent,
        // once per round of questions: the job leaves needs_input as soon as the answer is sent. Not
        // the assignee: anyone who can assign can make themselves the assignee.
        const allowed = [issue.reporter?.accountId, me.accountId].filter(Boolean);
        if (!allowed.includes(ev.by.accountId)) {
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.notAnAnswer(who));
          return;
        }
        const requester = await this.#requester();
        // The reporter's words are quoted as theirs; the owner's go as the owner's own, unnamed.
        const by = ev.by.accountId === me.accountId ? undefined : who;
        store.update(row.id, { jiraPost: 1 });
        this.#j.setJiraState(`thread:${row.id}`, ev.thread);
        await this.#d.supervisor.submitFollowUp(row, requester, [ev.text], undefined, undefined, "jira", (ctx) =>
          buildJiraFollowUp(ev.key, [{ ...(by ? { who: by } : {}), text: this.#clean(ev.text) }], ctx, { from: "Jira", answer: true }),
        );
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.sentAsAnswer);
        await this.#closeAsk(row.id, jiraLines.answered);
        await this.#startMove(store.get(row.id)!);
        return;
      }
      case "status": {
        // Each move the worker made is remembered by ticket and status (it can make two in a row).
        const ours = `ourMove:${ev.key}:${ev.to.toLowerCase()}`;
        const row = this.#watched(ev.key);
        // Not followed now: nothing to announce, but the mark goes, or a later move by the owner to
        // the same status (followed again by then) would be taken for the worker's own.
        if (!row) return void this.#j.setJiraState(ours, "");
        const own = this.#j.jiraState(ours) === "1" && ev.by.accountId === (await this.#whoami()).accountId;
        if (own) this.#j.setJiraState(ours, "");
        this.#j.setJiraState(`status:${ev.key}`, ev.to);
        const who = ev.by.displayName || "someone";
        // Closed (by anyone, the worker's own sign-off move included): stop following it.
        if (issue.status === ev.to && issue.statusCategory === "done") {
          // Before it's unwatched, as for the label coming off: nothing can go on the ticket after that.
          await this.#closeQuestions(ev.key);
          this.#j.setJiraState(`unwatched:${ev.key}`, "1");
          await this.#stopAll(ev.key);
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.closedNow(ev.key, ev.to));
          await this.#retireAll(ev.key);
          await this.#refresh(ev.key);
          return;
        }
        await this.#refresh(ev.key);
        if (own) return;
        const testJob = this.#j.findByJira(ev.key, "test");
        const qa = isQaStatus(ev.to, config.qaStatuses) && !(testJob && (testJob.status === "running" || testJob.status === "queued"));
        if (qa) await this.#offerTest(row, jiraLines.movedToQa(ev.key, ev.to, who));
        else await this.#d.slack.post(row.channel, row.threadTs, jiraLines.moved(ev.key, ev.to, who));
        return;
      }
    }
  }

  /** The ticket's job of this mode; else its latest job, if the agent hasn't said what kind it is yet. */
  #job(key: string, want: JobMode): RequestRow | undefined {
    const latest = this.#j.findByJira(key);
    return this.#j.findByJira(key, want) ?? (latest && !known(latest) ? latest : undefined);
  }

  /** The ticket's latest job, unless the owner stopped following it. */
  #watched(key: string): RequestRow | undefined {
    return this.#unwatched(key) ? undefined : this.#j.findByJira(key);
  }

  /** The owner stopped following this ticket (label removed, or closed): nothing more goes on it. */
  #unwatched(key: string): boolean {
    return this.#j.jiraState(`unwatched:${key}`) === "1";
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
  async startJob(opts: StartOpts): Promise<RequestRow> {
    const { issue, mode: m } = opts;
    const { config } = this.#d;
    await this.#whoami();
    const url = this.#url(issue.key);
    const project = config.projects.get(issue.key.split("-")[0]!) ?? {};
    const requester = await this.#requester();

    const dm = await this.#d.slack.openDm(requester.id);
    if (!dm) throw new Error("couldn't open a DM with the owner");
    const summary = this.#clean(issue.summary);
    const headerTs = await this.#d.slack.post(dm, null, jiraLines.header(issue.key, url, summary, m, opts.via, this.#w()));
    if (!headerTs) throw new Error("couldn't post the job's Slack thread");
    const permalink = await this.#d.slack.permalink(dm, headerTs);
    const buildRow = m === "build" ? undefined : this.#j.findByJira(issue.key, "build");

    const row = await this.#d.supervisor.submitNew({
      channel: dm,
      threadTs: headerTs,
      requester,
      channelKind: "dm",
      permalink,
      messages: [`${issue.key}: ${summary}`],
      jiraKey: issue.key,
      jiraMode: m,
      jiraProfile: this.#d.profile,
      linked: opts.linked,
      prompt: (ctx) =>
        buildTicketPrompt(
          {
            key: issue.key,
            profile: this.#d.profile,
            url,
            mode: m,
            instruction: this.#clean(opts.instruction),
            repo: project.repo,
            qaUrl: project.qaUrl,
            prUrl: buildRow?.prUrl ?? undefined,
          },
          ctx,
        ),
    });
    this.#d.log(`started a ${m ?? "new"} job for ${issue.key} (${row.id})`);
    this.#j.setJiraState(`via:${row.id}`, opts.via);
    // Asked in a Jira comment: the receipt and the answer reply in its thread.
    if (opts.thread) this.#j.setJiraState(`thread:${row.id}`, opts.thread);
    this.#j.setJiraState(`summary:${row.id}`, summary);
    this.#j.setJiraState(`status:${issue.key}`, issue.status);
    if (m === "test") {
      this.#cancelReminder(issue.key);
      await this.#retire(`testMsg:${issue.key}`, jiraLines.testStarted);
    }

    // The receipt and the start move tell people watching the ticket that it was picked up.
    const extra: string[] = [];
    try {
      const id = await this.#comment(issue.key, toAdf(jiraLines.receipt(m)), requester.name, null, [], opts.thread);
      // Deleted once the questions or the result are posted (see #dropReceipt).
      this.#j.setJiraState(`receipt:${row.id}`, id);
      extra.push(jiraLines.receiptPosted);
      // The first turn may have ended already (T3 couldn't start it): its end came before there was
      // a receipt to delete, so it goes now, or teammates would be told the ticket is taken.
      const after = this.#d.store.get(row.id);
      if (after && after.status !== "running" && after.status !== "queued") await this.#dropReceipt(after, issue.key);
    } catch (err) {
      extra.push(`couldn't comment on the ticket: ${errText(err)}`);
    }
    // The job exists now: a Slack hiccup past here mustn't fail the start, or the event that asked for
    // it runs again and hands the agent the same note a second time.
    try {
      await this.#d.slack.post(dm, headerTs, jiraLines.pickedUp(issue.key, url, extra));
      if (opts.origin) await this.#d.slack.post(opts.origin.channel, opts.origin.threadTs, jiraLines.startedElsewhere(issue.key, permalink));
      await this.#refresh(issue.key);
    } catch (err) {
      this.#d.log(`started ${row.id} for ${issue.key}, but couldn't say so in Slack`, err);
    }
    return row;
  }

  /**
   * Starts a job (see startJob) unless another teammate's agent already has a live job on the ticket
   * (its "Picked up" receipt or questions are there, with no result after them). Then nothing starts:
   * the owner is told whose agent has it, with a Start anyway button (or how to type it). `force`
   * skips the check, and so does a job of the owner's own on the ticket (they're already on it, say
   * after Start anyway, and now want its test job). Undefined when it didn't start. Run under #oneStart.
   */
  async #startUnlessTaken(opts: StartOpts & { force?: boolean }): Promise<RequestRow | undefined> {
    const { issue } = opts;
    if (!opts.force && !this.#j.findByJira(issue.key)) {
      const me = await this.#whoami();
      // Read now, not from the poll: a teammate's receipt may be seconds old. Can't read: start (a
      // second job is better than none, and the check is a courtesy, not a lock).
      const comments = await this.#d.jira.comments(issue.key).catch((err) => {
        this.#d.log(`couldn't check ${issue.key} for a teammate's job`, err);
        return [];
      });
      const other = otherLiveJob(comments, me.accountId, this.#d.now());
      if (other) {
        await this.#offerAnyway(opts, other.displayName || "someone");
        return undefined;
      }
    }
    await this.#retire(`anywayMsg:${issue.key}`);
    this.#j.setJiraState(`anyway:${issue.key}`, "");
    return this.startJob(opts);
  }

  /** "Already with <name>'s agent", with a Start anyway button that starts this same job. */
  async #offerAnyway(opts: StartOpts, name: string): Promise<void> {
    const key = opts.issue.key;
    const seq = (Number(parseJson<PendingStart>(this.#j.jiraState(`anyway:${key}`))?.seq) || 0) + 1;
    // Kept masked, as other Slack text kept here is; startJob masks again (it changes nothing).
    const pending: PendingStart = {
      seq,
      via: opts.via,
      instruction: this.#clean(opts.instruction),
      ...(opts.linked?.length ? { linked: opts.linked } : {}),
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
    };
    this.#j.setJiraState(`anyway:${key}`, JSON.stringify(pending));
    await this.#retire(`anywayMsg:${key}`);
    const where = opts.origin ?? { channel: await this.#d.slack.openDm(this.#d.ownerId()), threadTs: null };
    if (!where.channel) return;
    const widget: Widget = { buttons: [{ action: "jira_take", label: jiraLines.startAnyway, ref: `anyway:${key}:${seq}`, style: "primary" }] };
    await this.#postW(where.channel, where.threadTs, jiraLines.taken(key, this.#url(key), name, this.#w()), widget, `anywayMsg:${key}`);
  }

  /** True when this bridge offered the Start anyway on that button (`anyway:KEY:seq`). */
  ownsAnyway(ref: string): boolean {
    return !!this.#j.jiraState(`anyway:${ref.split(":")[1] ?? ""}`);
  }

  /** The Start anyway button: the job that was held back, unless it's out of date or a job has started since. */
  async #startAnyway(key: string, seq: number): Promise<void> {
    await this.#oneStart(key, async () => {
      const pending = parseJson<PendingStart>(this.#j.jiraState(`anyway:${key}`));
      const tell = async (line: string) => {
        const dm = await this.#d.slack.openDm(this.#d.ownerId());
        if (dm) await this.#d.slack.post(dm, null, line);
      };
      // A job of the kind held back has started since (by any other way): this offer is done with.
      const started = pending && (pending.mode ? this.#job(key, pending.mode) : this.#j.findByJira(key));
      if (!pending || pending.seq !== seq || started) {
        await tell(jiraLines.staleAnyway);
        return;
      }
      // Started first, then the offer is done with: if it can't start, the button stays to try again.
      try {
        this.#j.setJiraState(`unwatched:${key}`, "");
        const issue = await this.#d.jira.issue(key);
        await this.startJob({ issue, mode: pending.mode, instruction: pending.instruction, linked: pending.linked, via: pending.via, origin: pending.origin });
      } catch (err) {
        this.#d.log(`couldn't start ${key} anyway`, err);
        await tell(jiraLines.anywayFailed(key, errText(err)));
        return;
      }
      this.#j.setJiraState(`anyway:${key}`, "");
      await this.#retire(`anywayMsg:${key}`, jiraLines.startedAnyway);
    });
  }

  /**
   * `take BUG-123` / `test BUG-123` typed to the bot in Slack. True when it was one (handled,
   * including when it couldn't start); false for anything else. `text` is the owner's own words;
   * `linked` the messages they linked or forwarded with it (other people's words, credited and
   * quoted), which go to the agent in a section of their own and never on the ticket.
   */
  async startFromSlack(text: string, origin: { channel: string; threadTs: string }, linked: string[] = []): Promise<boolean> {
    const m = takeCommand(text);
    if (!m) return false;
    const key = m[2]!;
    const want: JobMode = m[1] === "test" ? "test" : "build";
    // `take BUG-123 anyway …`: start even though a teammate's agent has the ticket (no buttons to click).
    const anyway = ANYWAY.exec(m[3]!.trim());
    const note = (anyway ? anyway[1]! : m[3]!).trim();
    // One at a time per ticket (from any thread): a second `take` waits, then finds the first one's
    // job, so two can't both start one. Claimed before the project check, which may ask Jira.
    return this.#oneStart(key, async () => {
      // Not a watched project: an ordinary request ("take SHA-256 out of the hasher"), for the agent.
      if (!(await this.watches(key.split("-")[0]!))) return false;
      return this.#startFromSlack(key, want, note, origin, linked, !!anyway);
    });
  }

  /**
   * Runs `fn` once every earlier start on this ticket has finished, so it finds any job they started.
   * Claimed before the first await: call it before awaiting anything. A failed start doesn't hold up
   * the next.
   */
  async #oneStart<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#starts.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    this.#starts.set(key, run);
    try {
      return await run;
    } finally {
      if (this.#starts.get(key) === run) this.#starts.delete(key);
    }
  }

  async #startFromSlack(
    key: string,
    want: JobMode,
    note: string,
    origin: { channel: string; threadTs: string },
    linked: string[],
    force = false,
  ): Promise<boolean> {
    const { store } = this.#d;
    this.#j.setJiraState(`unwatched:${key}`, "");
    const existing = this.#job(key, want);
    if (existing) {
      const say = (line: string) => this.#d.slack.post(origin.channel, origin.threadTs, line);
      // `test BUG-123` again: the same re-test as everywhere else.
      if (want === "test") {
        const blocked = this.#testBlocked(key, existing);
        if (blocked) await say(blocked);
        else {
          await this.#retest(existing, note, linked);
          await say(jiraLines.retesting(key, existing.permalink ?? undefined));
        }
        return true;
      }
      await say(jiraLines.alreadyRunning(key, want, existing.permalink ?? undefined, note ? "note" : linked.length ? "linked" : undefined));
      // Only something forwarded or linked, no words of their own: to the agent, nothing on the ticket.
      if (!note && linked.length) {
        await this.#d.supervisor.submitFollowUp(
          existing,
          await this.#requester(),
          [],
          undefined,
          undefined,
          "jira",
          (ctx) => buildJiraLinked(key, ctx),
          undefined,
          linked,
        );
      }
      if (note) {
        // On the ticket too, so people there see what the reply answers.
        try {
          await this.#comment(key, toAdf(jiraLines.slackNote((await this.#requester()).name, this.#clean(note))), (await this.#requester()).name);
        } catch (err) {
          await say(jiraLines.postFailed(key, errText(err)));
        }
        store.update(existing.id, { jiraPost: 1 });
        this.#j.setJiraState(`thread:${existing.id}`, "");
        // What they linked goes to the agent with the note, but stays off the ticket.
        await this.#d.supervisor.submitFollowUp(
          existing,
          await this.#requester(),
          [note],
          undefined,
          undefined,
          "jira",
          (ctx) => buildJiraFollowUp(key, [{ text: this.#clean(note) }], ctx, { from: "Slack", answer: false }),
          undefined,
          linked.length ? linked : undefined,
        );
      }
      return true;
    }
    // A new test job waits too while the build job is still making its fix.
    const blocked = want === "test" ? this.#testBlocked(key) : null;
    if (blocked) {
      await this.#d.slack.post(origin.channel, origin.threadTs, blocked);
      return true;
    }
    let issue: JiraIssue;
    try {
      issue = await this.#d.jira.issue(key);
    } catch (err) {
      await this.#d.slack.post(origin.channel, origin.threadTs, jiraLines.notFound(key, errText(err)));
      return true;
    }
    await this.#startUnlessTaken({ issue, mode: want, instruction: note, linked, via: "Slack", origin, force });
    return true;
  }

  // ---- Slack replies in a job's thread -------------------------------------------------------

  /**
   * `approve`, `send back` or `test` in a job's thread. "done" when it worked (the worker reacts ✅),
   * "refused" when it was a command that couldn't run (the reason is posted in this thread), false
   * when it isn't a command here and goes to the agent as an ordinary message.
   *
   * - While a job waits on its questions, every reply goes to the agent, even "approve" (it stays in
   *   Slack: only the ✍️ Answer form copies an answer to the ticket).
   * - Sign-off (`approve`, `send back`) only in a test job's thread; in a build thread it points there.
   * - `test` in a build thread starts the test job, or re-tests in it; in an idle test thread it re-tests.
   */
  async slackCommand(row: RequestRow, text: string, linked: readonly string[] = []): Promise<"done" | "refused" | false> {
    if (!row.jiraKey || row.status === "needs_input") return false;
    const key = row.jiraKey;
    const t = text.trim();
    // With a link or forward, only `send back` is still one (its reason is the owner's own words;
    // what they linked stays in Slack). `approve` or `test` with one goes to the agent, as before.
    const signOff = (APPROVE.test(t) && !linked.length) || SEND_BACK.test(t);
    const test = TEST.test(t) && !linked.length;
    if (!signOff && !test) return false;
    const say = (line: string) => this.#d.slack.post(row.channel, row.threadTs, line);
    if (this.#unwatched(key)) {
      await say(jiraLines.unfollowed(key));
      return "refused";
    }
    if (signOff) {
      // Sign-off happens where the result is: in whichever job tested it.
      const testJob = known(row) === "build" ? this.#job(key, "test") : row;
      const tested = row.jiraQa ? row : (withResult(this.#j.jiraJobs(key)) ?? testJob);
      if (tested?.id !== row.id) {
        await say(jiraLines.signOffElsewhere(key, tested?.permalink ?? undefined));
        return "refused";
      }
      const reason = APPROVE.test(t) ? undefined : SEND_BACK.exec(t)![1]!.trim() || undefined;
      // What they linked with a `send back` goes with the report to the build job (never the ticket).
      return (await this.verdict(row, APPROVE.test(t), reason, undefined, linked)) ? "done" : "refused";
    }
    // One at a time per ticket with every other start (see #starts); looked up again once it's this
    // one's turn, so a `test BUG-1` typed elsewhere at the same time finds this test job, or this the other's.
    return this.#oneStart<"done" | "refused">(key, async () => {
      const cur = this.#d.store.get(row.id) ?? row;
      // `test` in a thread whose job isn't a build yet tests in that same job.
      const testJob = known(cur) === "build" ? this.#job(key, "test") : cur;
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
      await this.#startUnlessTaken({ issue, mode: "test", instruction: "", via: "Slack", origin: { channel: row.channel, threadTs: row.threadTs } });
      return "done";
    });
  }

  /**
   * Why a test can't start now, or null: a test is already running, or the build job is still making
   * its fix (a result would be against old code). The same check for every way a test is asked for.
   */
  #testBlocked(key: string, testJob?: RequestRow): string | null {
    const busy = (r?: RequestRow) => !!r && (r.status === "running" || r.status === "queued");
    if (busy(testJob)) return jiraLines.testRunning;
    // A sign-off on its way to the ticket: a re-test now would void the result it's about to move the ticket on.
    const signing = testJob ?? this.#j.findByJira(key, "test");
    if (signing && this.#signing.has(signing.id)) return jiraLines.signingOff;
    if (busy(this.#j.findByJira(key, "build"))) return jiraLines.buildRunning(key);
    return null;
  }

  /**
   * The test job tests again, against the build job's current PR. The old result is void. `linked`:
   * what the owner forwarded or linked with `test KEY`, for the agent only.
   */
  async #retest(testJob: RequestRow, note: string, linked: readonly string[] = []): Promise<void> {
    const key = testJob.jiraKey!;
    const requester = await this.#requester();
    const prUrl = this.#j.findByJira(key, "build")?.prUrl ?? undefined;
    this.#d.store.update(testJob.id, { jiraPost: 1, jiraQa: null, jiraSigned: 0 });
    this.#j.setJiraState(`thread:${testJob.id}`, "");
    await this.#retire(`signoff:${testJob.id}`, jiraLines.retestVoid);
    this.#cancelReminder(key);
    await this.#retire(`testMsg:${key}`, jiraLines.testStarted);
    await this.#d.supervisor.submitFollowUp(
      testJob,
      requester,
      [note || "Test it again"],
      undefined,
      undefined,
      "jira",
      (ctx) => buildRetest(key, this.#d.profile, prUrl, ctx, note && this.#clean(note)),
      undefined,
      linked.length ? [...linked] : undefined,
    );
    await this.#refresh(key);
  }

  /**
   * The owner's answer from the ✍️ Answer form (the only Slack answer that crosses over; a plain
   * reply in the thread stays in Slack). While the agent is waiting on its questions, it's copied to
   * the ticket, and the agent is told so. Returns the prompt to use, "held" when it couldn't be
   * copied, or undefined when the job isn't waiting on questions.
   */
  async fromSlack(row: RequestRow, requester: Requester, texts: string[]): Promise<((ctx: PromptContext) => string) | "held" | undefined> {
    if (!row.jiraKey || row.status !== "needs_input" || this.#unwatched(row.jiraKey)) return undefined;
    const text = texts.join("\n\n");
    // Saved once the answer is on the ticket: the same answer to the same round (the worker stopped
    // before handing it on, and the relay sent it again) isn't copied twice. Only a hash is kept.
    const copied = `answerCopied:${row.id}`;
    const mark = `${row.turnStartedAt ?? ""}:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
    if (this.#j.jiraState(copied) !== mark) {
      try {
        await this.#comment(row.jiraKey, toAdf(jiraLines.slackAnswer(requester.name, this.#clean(text))), requester.name);
      } catch (err) {
        // Not copied, so not sent either: both sides keep reading the same. The job keeps waiting.
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.answerHeld(row.jiraKey, errText(err)));
        return "held";
      }
      this.#j.setJiraState(copied, mark);
    }
    this.#d.store.update(row.id, { jiraPost: 1 });
    this.#j.setJiraState(`thread:${row.id}`, "");
    // The answer is on the ticket now, so it goes to the agent whatever Slack does: a failed line
    // here is only logged (otherwise the answer would be stuck, and sending it again would post it
    // on the ticket twice).
    const log = (err: unknown) => this.#d.log(`couldn't confirm the answer on ${row.jiraKey}`, err);
    await this.#d.slack.post(row.channel, row.threadTs, jiraLines.answerCopied(row.jiraKey, this.#url(row.jiraKey))).catch(log);
    await this.#closeAsk(row.id, jiraLines.answered);
    await this.#startMove(row).catch(log);
    return (ctx) => buildJiraFollowUp(row.jiraKey!, [{ text }], ctx, { from: "Slack", answer: true });
  }

  /** The owner's sign-off on a test job: comment it on the ticket and make the pass or fail move. */
  /**
   * True when it was signed off; false when it couldn't be (the reason is posted). `linked`: what the
   * owner forwarded or linked with a `send back`, which goes with the report to the build job only.
   */
  async verdict(row: RequestRow, pass: boolean, reason?: string, seq?: number, linked: readonly string[] = []): Promise<boolean> {
    // Buttons, typed replies and Jira comments can sign off at the same time: every check below runs
    // on the stored row, and the sign-off is claimed before the first await, so exactly one wins.
    row = this.#d.store.get(row.id) ?? row;
    const key = row.jiraKey!;
    // A button signs off the result it was shown under, never a newer one.
    if (seq !== undefined && seq !== Number(this.#j.jiraState(`qaSeq:${row.id}`))) {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.staleResult);
      return false;
    }
    if (this.#unwatched(key)) {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.unfollowed(key));
      return false;
    }
    // Only the latest finished result counts: not while a test runs (its old result is void).
    if (row.status === "running" || row.status === "queued") {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.testRunning);
      return false;
    }
    // Nor while it waits on its questions: the turn asked for (a re-test, say) hasn't ended yet.
    if (row.status === "needs_input") {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.testWaiting);
      return false;
    }
    if (!row.jiraQa || row.jiraQa === "blocked") {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.nothingToSignOff);
      return false;
    }
    // A verdict already on the ticket whose steps after it (the move, the send-back) didn't all happen,
    // because the worker stopped: signing off again (the relay resends a typed `approve`) finishes
    // them, without a second comment. Only for this result, and only while it counts as signed off.
    const qaSeq = this.#j.jiraState(`qaSeq:${row.id}`) ?? "";
    const left = row.jiraSigned ? unfinished(this.#j.jiraState(`verdict:${row.id}`), qaSeq) : undefined;
    if (this.#signing.has(row.id) || (row.jiraSigned && !left)) {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.alreadySigned);
      return false;
    }
    // Claimed now, in memory, until every step is done: given back if the comment can't be posted, so
    // it can be tried again. Saved as signed only once the verdict is on the ticket, so a restart
    // before then doesn't leave a result that says "already signed off" with no verdict anywhere.
    this.#signing.add(row.id);
    try {
      // The reason is kept masked, as other Slack text kept here is, until the sign-off is done.
      return await this.#signOff(row, left ?? { seq: qaSeq, pass, ...(reason ? { reason: this.#clean(reason) } : {}) }, !left, linked);
    } finally {
      this.#signing.delete(row.id);
    }
  }

  /**
   * The sign-off itself (see verdict): the comment unless it's on the ticket already, then each step
   * left. `linked` goes with the report to the build job (not kept for a sign-off finished later).
   */
  async #signOff(row: RequestRow, s: VerdictSteps, comment: boolean, linked: readonly string[] = []): Promise<boolean> {
    const key = row.jiraKey!;
    const { pass, reason } = s;
    const save = () => this.#j.setJiraState(`verdict:${row.id}`, JSON.stringify(s));
    const extra: string[] = [];
    let requester: Requester;
    try {
      requester = await this.#requester();
      if (comment) await this.#comment(key, toAdf(jiraLines.verdictComment(requester.name, pass, reason && this.#clean(reason))), requester.name);
    } catch (err) {
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.postFailed(key, errText(err)));
      return false;
    }
    if (comment) {
      save();
      this.#d.store.update(row.id, { jiraSigned: 1 });
    }
    const target = pass ? this.#d.config.moves.pass : this.#d.config.moves.fail;
    if (target && !s.moved) {
      try {
        extra.push(await this.#move(key, target));
      } catch (err) {
        extra.push(jiraLines.moveFailed(target, errText(err)));
      }
    }
    s.moved = true;
    save();
    // Sent back: the test report goes, word for word, to the build job as its next message.
    const build = pass ? undefined : this.#j.findByJira(key, "build");
    const report = this.#j.jiraState(`qaReport:${row.id}`);
    if (build && report) {
      if (!s.sentBack) {
        this.#d.store.update(build.id, { jiraPost: 1 });
        this.#j.setJiraState(`thread:${build.id}`, "");
        // When its fix is done, the PR move is made again (the ticket was moved back).
        this.#j.setJiraState(`sentBack:${build.id}`, "1");
        // Merged or closed: pushing to it ships nothing, so the fix needs a new PR.
        const merged = build.prState === "MERGED" || build.prState === "CLOSED";
        await this.#d.supervisor.submitFollowUp(
          build,
          requester,
          [report],
          undefined,
          undefined,
          "jira",
          (ctx) => buildSentBack(key, report, ctx, reason, merged ? (build.prUrl ?? undefined) : undefined),
          undefined,
          linked.length ? [...linked] : undefined,
        );
        s.sentBack = true;
        save();
      }
      await this.#d.slack.post(build.channel, build.threadTs, jiraLines.sentBackToBuild(key, row.permalink ?? undefined));
      extra.push(jiraLines.reportPassed);
    }
    this.#j.setJiraState(`verdict:${row.id}`, "");
    await this.#retire(`signoff:${row.id}`, jiraLines.signedOffBy(pass));
    await this.#d.slack.post(row.channel, row.threadTs, jiraLines.signedOff(key, pass, extra));
    await this.#refresh(key);
    return true;
  }

  // ---- After the agent replies, and PR events ------------------------------------------------

  async #afterReply(row: RequestRow, info: AfterReplyInfo): Promise<void> {
    const key = row.jiraKey;
    const status = info.result?.status;
    // The turn has ended, so any earlier round of questions is over; a new one opens below, if any.
    if (key) await this.#closeAsk(row.id);
    // Stopped or failed with nothing for the ticket: the receipt goes, so teammates aren't told for
    // a week that the ticket is still with this agent. (A retry starts a turn without one.)
    if (key && !info.result && !info.auto) await this.#dropReceipt(row, key);
    // Automatic turns (the GitHub integration's review and CI fixes) stay off the ticket.
    if (!key || !info.result || info.auto || this.#unwatched(key)) return;
    // What goes on the ticket: replies to turns Jira started (and the job's first turn), answers to
    // its questions, new questions, finished work, failures and test results. Ordinary Slack chat
    // in the thread ("answered", started in Slack) stays in Slack.
    const post = row.jiraPost === 1 || status !== "answered" || !!info.result.qa;
    if (row.jiraPost) this.#d.store.update(row.id, { jiraPost: 0 });
    // The thread of the Jira comment that asked for this turn, used once: a later turn asked from
    // Slack (or the label) answers on the ticket, not under an old comment.
    const thread = this.#j.jiraState(`thread:${row.id}`) || undefined;
    if (thread) this.#j.setJiraState(`thread:${row.id}`, "");
    // What this turn was, as the agent judged it; failing that, the job's own mode, or what the turn
    // did (a new PR is a build, a verdict a test). A job started without a mode takes the first one.
    const job = info.result.job ?? known(row) ?? (info.result.qa ? "test" : info.prOpened ? "build" : undefined);
    if (!row.jiraMode && job) {
      this.#d.store.update(row.id, { jiraMode: job });
      row = this.#d.store.get(row.id)!;
    }
    if (!post) return;
    const { config, jira } = this.#d;
    await this.#whoami();
    const extra: string[] = [];
    try {
      // The comment shows the owner's name and photo, and it's long: say up front that it's AI-written.
      let doc = withAdfNotice(toAdf(unfold(this.#clean(info.reply))), jiraLines.aiNoteLead, jiraLines.aiNote(row.requesterName));
      // Questions open with the reporter's mention, above the note: a teammate's worker tells a round
      // of questions (a live job) by its first line, and workers before 0.72.0 don't read past a note.
      if (status === "needs_input") {
        const reporter = (await jira.issue(key)).reporter;
        if (reporter) doc = { ...doc, content: [mentionParagraph(reporter.accountId, reporter.displayName, jiraLines.questionsIntro), ...doc.content] };
      }
      // The agent's files go up first, so the comment can show them inline (they're on the ticket's
      // attachments too: Jira keeps every file there). Never a file holding this machine's relay key:
      // whoever has it can connect as the owner.
      const media = info.media.filter((f) => !fileHoldsOwnSecret(f));
      if (media.length < info.media.length) extra.push(jiraLines.keyFileLeftOut(info.media.length - media.length));
      let inline: AdfNode[] = [];
      if (media.length) {
        const uploaded = await jira.upload(key, media).catch((err) => {
          extra.push(`couldn't attach the files: ${errText(err)}`);
          return null;
        });
        if (uploaded) {
          inline = mediaNodes(uploaded);
          const shown = uploaded.filter((f) => f.mediaId).length;
          extra.push(
            shown === media.length
              ? `${media.length} file${media.length === 1 ? "" : "s"} attached, shown in the comment`
              : `${media.length} file${media.length === 1 ? "" : "s"} attached${shown ? ` (${shown} shown in the comment)` : ""}`,
          );
        }
      }
      await this.#comment(key, doc, row.requesterName, row.prUrl, inline, thread);
      // Questions on the ticket wait for answers until the next reply (see #closeQuestions).
      this.#j.setJiraState(`questions:${row.id}`, status === "needs_input" ? "1" : "");
      // Where they were asked, for the line that closes them (see #closeQuestions).
      this.#j.setJiraState(`questionsThread:${row.id}`, status === "needs_input" ? (thread ?? "") : "");
      await this.#dropReceipt(row, key);
      // Work began (it didn't stop to ask first): the start move, then the PR move.
      if (status !== "needs_input") {
        const started = await this.#startMove(row, false, job);
        if (started) extra.push(started);
      }
      // After a send-back, the fix counts once it's on a PR that can still merge: a new one, or the open one.
      const fixedAfterSendBack =
        (status === "done" || status === "answered") &&
        this.#j.jiraState(`sentBack:${row.id}`) === "1" &&
        (info.prOpened || (!!row.prUrl && row.prState === "OPEN"));
      if (job === "build" && (info.prOpened || fixedAfterSendBack) && config.moves.pr) extra.push(await this.#move(key, config.moves.pr));
      if (fixedAfterSendBack) this.#j.setJiraState(`sentBack:${row.id}`, "");
      else if (status === "done" && this.#j.jiraState(`sentBack:${row.id}`) === "1") extra.push(jiraLines.fixNotOnOpenPr);
    } catch (err) {
      // The receipt is kept: Jira is likely down, so deleting it would fail too, and the next reply
      // that posts takes it.
      await this.#d.slack.post(row.channel, row.threadTs, jiraLines.postFailed(key, errText(err)));
      return;
    }
    let tail = "";
    let widget: Widget | undefined;
    let remember: string | undefined;
    const { store } = this.#d;
    if (info.result.qa) {
      store.update(row.id, { jiraQa: info.result.qa, jiraSigned: 0 });
      this.#j.setJiraState(`qaReport:${row.id}`, this.#clean(info.reply));
      // Each result gets a number; its buttons sign off that result only.
      const seq = (Number(this.#j.jiraState(`qaSeq:${row.id}`)) || 0) + 1;
      this.#j.setJiraState(`qaSeq:${row.id}`, String(seq));
      await this.#retire(`signoff:${row.id}`, jiraLines.replaced);
      const qa = info.result.qa;
      if (qa !== "blocked") {
        // Tested, however it was asked for: a snoozed offer would only re-test and void this result.
        // An offer still open is done with too, so its Remind me can't bring it back.
        this.#cancelReminder(key);
        await this.#retire(`testMsg:${key}`, jiraLines.tested);
        tail = `\n${this.#w() ? jiraLines.signOffButtons(qa) : jiraLines.signOff(qa, config.moves.pass, config.moves.fail)}`;
        widget = signOffWidget(`${row.id}:${seq}`, qa, config.moves, qa === "fail" ? failedChecks(this.#clean(info.reply)) : "");
        remember = `signoff:${row.id}`;
      }
    }
    if (status === "needs_input" && !info.result.secret) {
      // A new round of questions: one answer form for it (not for a private value: that has its own form).
      const seq = (Number(this.#j.jiraState(`askSeq:${row.id}`)) || 0) + 1;
      const questions = (info.result.questions ?? []).map((q) => this.#clean(q));
      const options = (info.result.options ?? []).map((o) => o.map((c) => this.#clean(c)));
      this.#j.setJiraState(`askSeq:${row.id}`, String(seq));
      this.#j.setJiraState(`askQs:${row.id}`, JSON.stringify({ questions, options }));
      widget = answerWidget("jira_answer", `${row.id}:${seq}`, jiraLines.answerIntro, questions, options);
      remember = `ask:${row.id}`;
    }
    await this.#postW(row.channel, row.threadTs, jiraLines.posted(key, this.#url(key), extra) + tail, widget, remember);
    // The turn has ended, though the supervisor marks it so only after this hook.
    await this.#refresh(key, { id: row.id, status: status === "needs_input" ? "needs_input" : status === "failed" ? "failed" : "done" });
  }

  async #prChanged(row: RequestRow, state: "MERGED" | "CLOSED"): Promise<void> {
    if (!row.jiraKey || known(row) === "test" || !row.prUrl || this.#unwatched(row.jiraKey)) return;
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
    if (state === "MERGED") await this.#offerTest(row, jiraLines.prMerged(row.jiraKey, extra, true));
    else await this.#d.slack.post(row.channel, row.threadTs, jiraLines.prMerged(row.jiraKey, extra, false));
    await this.#refresh(row.jiraKey);
  }

  /**
   * The start move (JIRA_ON_START), once per build job, when the agent actually starts work: an
   * answer to its questions arrived, or a turn ended without questions. Not at pickup, so a ticket the
   * agent is still asking about doesn't look like it's being worked on. `announce`: say so in Slack.
   */
  async #startMove(row: RequestRow, announce = true, job = known(row)): Promise<string | undefined> {
    const target = this.#d.config.moves.start;
    const key = row.jiraKey;
    if (!target || !key || job !== "build" || this.#j.jiraState(`started:${row.id}`) === "1" || this.#unwatched(key)) return undefined;
    this.#j.setJiraState(`started:${row.id}`, "1");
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

  // ---- Buttons, forms, the live card and the Home tab (docs/JIRA.md, "Buttons and forms") ------

  /** Posts a message with a widget (when widgets are on), remembering it under `remember` to retire later. */
  async #postW(channel: string, threadTs: string | null, text: string, widget?: Widget, remember?: string): Promise<string | undefined> {
    const on = this.#w() && !!widget;
    const ts = await this.#d.slack.post(channel, threadTs, text, on ? { widget } : undefined);
    if (on && ts && remember) this.#j.setJiraState(remember, JSON.stringify({ channel, ts, text }));
    return ts;
  }

  /** Takes the buttons off a remembered message (it stays, with `note` added). */
  async #retire(remember: string, note?: string): Promise<void> {
    const raw = this.#j.jiraState(remember);
    if (!raw) return;
    this.#j.setJiraState(remember, "");
    try {
      const m = JSON.parse(raw) as { channel: string; ts: string; text: string };
      await this.#d.slack.update(m.channel, m.ts, note ? `${m.text}\n${note}` : m.text);
    } catch (err) {
      this.#d.log(`couldn't retire ${remember}`, err);
    }
  }

  /**
   * Closes a job's round of questions (answered, or its turn ended): its Answer form comes off the
   * thread and the Home tab, and a click on it is refused. Only `#afterReply` opens a new round.
   */
  async #closeAsk(id: string, note?: string): Promise<void> {
    this.#j.setJiraState(`askQs:${id}`, "");
    await this.#retire(`ask:${id}`, note);
  }

  /** No more buttons for a ticket the owner stopped following (closed, label off, or Stop following). */
  async #retireAll(key: string): Promise<void> {
    await this.#retire(`testMsg:${key}`);
    for (const r of this.#j.jiraJobs(key)) {
      await this.#retire(`signoff:${r.id}`);
      // The round closes too, not just its form: a later follow mustn't bring back an old form.
      await this.#closeAsk(r.id);
    }
    this.#cancelReminder(key);
  }

  /** The test offer is done with (testing started, or the ticket unfollowed): no reminder brings it back. */
  #cancelReminder(key: string): void {
    const all = this.#reminders();
    if (all[key]) {
      delete all[key];
      this.#j.setJiraState("reminders", JSON.stringify(all));
    }
  }

  /** "Ready to test" with Test now / Remind me buttons. */
  async #offerTest(row: RequestRow, text: string): Promise<void> {
    const key = row.jiraKey!;
    await this.#retire(`testMsg:${key}`);
    await this.#postW(row.channel, row.threadTs, text, testWidget(row.id), `testMsg:${key}`);
  }

  /** Reminders that are due: the test offer again, in the ticket's latest thread. */
  async #dueReminders(now: number): Promise<void> {
    const due = Object.entries(this.#reminders()).filter(([, r]) => r.due <= now);
    for (const [key, r] of due) {
      const row = this.#watched(key);
      try {
        if (row) await this.#offerTest(row, jiraLines.reminder(key, this.#url(key)));
      } catch (err) {
        this.#d.log(`reminder for ${key} failed`, err);
        // Kept while Slack is unreachable (tried again next poll); dropped if Slack refuses it for good.
        if (retryable(err)) continue;
      }
      // Read again: it may have been cancelled, or snoozed anew, while the offer was being posted.
      const all = this.#reminders();
      if (all[key]?.due === r.due) {
        delete all[key];
        this.#j.setJiraState("reminders", JSON.stringify(all));
      }
    }
  }

  #reminders(): Record<string, { due: number }> {
    try {
      return JSON.parse(this.#j.jiraState("reminders") || "{}") as Record<string, { due: number }>;
    } catch {
      return {};
    }
  }

  /**
   * The owner used a button, menu or form (the relay checked it was them). Each one does what the
   * typed command does; anything that can't happen any more says why in the thread.
   */
  async onAction(ev: WidgetEvent): Promise<void> {
    // One at a time per ticket, so a double click can't sign off, send back or start a test twice.
    const lane = this.#laneOf(ev);
    const prev = this.#lanes.get(lane) ?? Promise.resolve();
    const run = prev.then(() => this.#runAction(ev));
    this.#lanes.set(lane, run);
    try {
      await run;
    } finally {
      if (this.#lanes.get(lane) === run) this.#lanes.delete(lane);
    }
  }

  #laneOf(ev: WidgetEvent): string {
    if (ev.action === "jira_take") return ev.ref.split(":")[1] ?? ev.ref;
    return this.#rowOf(ev.ref)?.jiraKey ?? ev.ref;
  }

  async #runAction(ev: WidgetEvent): Promise<void> {
    try {
      await this.#onAction(ev);
    } catch (err) {
      this.#d.log(`${ev.action} failed`, err);
      const row = this.#rowOf(ev.ref);
      if (row) await this.#d.slack.post(row.channel, row.threadTs, jiraLines.eventFailed(row.jiraKey!, errText(err))).catch(() => {});
    }
  }

  /** This profile's row a ref points at (`rowId`, `rowId:seq`, or a ticket key's latest job). */
  #rowOf(ref: string): RequestRow | undefined {
    const row = this.#d.store.get(ref.split(":")[0]!);
    if (row) return row.jiraProfile === this.#d.profile ? row : undefined;
    return /^[A-Z][A-Z0-9_]+-\d+$/.test(ref) ? this.#j.findByJira(ref) : undefined;
  }

  async #onAction(ev: WidgetEvent): Promise<void> {
    const { store } = this.#d;
    switch (ev.action) {
      case "jira_approve":
      case "jira_send_back": {
        const [id, seq] = ev.ref.split(":");
        const row = store.get(id!);
        if (!row?.jiraKey) return;
        const reason = ev.values?.reason?.trim();
        await this.verdict(row, ev.action === "jira_approve", reason ? this.#clean(reason) : undefined, Number(seq));
        return;
      }
      case "jira_test": {
        const row = store.get(ev.ref);
        if (row?.jiraKey) await this.slackCommand(row, "test");
        return;
      }
      case "jira_remind": {
        // The ref is a job (a ticket key on buttons from before v0.30).
        const key = this.#rowOf(ev.ref)?.jiraKey;
        const row = key ? this.#watched(key) : undefined;
        if (!key || !row) return;
        // Only while the offer is open: not one replaced or done with (tested). One already snoozed
        // (a double click, or the Home tab after the thread) needs nothing more said.
        if (!this.#j.jiraState(`testMsg:${key}`)) {
          if (!this.#reminders()[key]) await this.#d.slack.post(row.channel, row.threadTs, jiraLines.staleOffer);
          return;
        }
        const due = this.#d.now() + REMIND_MS;
        this.#j.setJiraState("reminders", JSON.stringify({ ...this.#reminders(), [key]: { due } }));
        await this.#retire(`testMsg:${key}`, jiraLines.remindAt(Math.round(due / 1000)));
        return;
      }
      case "jira_answer": {
        const [id, seq] = ev.ref.split(":");
        const row = store.get(id!);
        if (!row?.jiraKey) return;
        // Only the open round's form: not one already answered, replaced, or closed by a later turn.
        if (row.status !== "needs_input" || !this.#j.jiraState(`askQs:${row.id}`) || Number(seq) !== Number(this.#j.jiraState(`askSeq:${row.id}`))) {
          await this.#d.slack.post(row.channel, row.threadTs, jiraLines.staleAsk);
          return;
        }
        let asked: { questions: string[] } = { questions: [] };
        try {
          asked = JSON.parse(this.#j.jiraState(`askQs:${row.id}`) || "{}") as typeof asked;
        } catch {
          // no questions stored: the values are taken as they are
        }
        const text = this.#clean(answerText(asked.questions ?? [], ev.values ?? {}));
        if (!text) return;
        const requester = await this.#requester();
        // Shown in the thread too, so Slack reads the same as the ticket.
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.formAnswer(requester.name, text));
        const custom = await this.fromSlack(row, requester, [text]);
        if (custom === "held" || !custom) return;
        await this.#d.supervisor.submitFollowUp(store.get(row.id)!, requester, [text], undefined, undefined, "slack", custom);
        return;
      }
      case "jira_unfollow": {
        const key = this.#rowOf(ev.ref)?.jiraKey;
        if (!key) return;
        const row = this.#j.findByJira(key);
        await this.#closeQuestions(key);
        this.#j.setJiraState(`unwatched:${key}`, "1");
        await this.#stopAll(key);
        if (row) await this.#d.slack.post(row.channel, row.threadTs, jiraLines.unfollowedByYou(key));
        await this.#retireAll(key);
        await this.#refresh(key);
        return;
      }
      case "jira_move": {
        const key = this.#rowOf(ev.ref)?.jiraKey;
        const row = key ? this.#watched(key) : undefined;
        if (!key || !row || !ev.value) return;
        const line = await this.#move(key, ev.value);
        await this.#d.slack.post(row.channel, row.threadTs, jiraLines.movedByYou(key, line));
        await this.#refresh(key);
        return;
      }
      case "jira_take": {
        // Start anyway (`anyway:KEY:seq`), on the worker's own "already with <name>'s agent" message.
        if (ev.ref.startsWith("anyway:")) {
          const [, key, seq] = ev.ref.split(":");
          if (key) await this.#startAnyway(key, Number(seq));
          return;
        }
        // From a pasted-link prompt: `mode:KEY:channel:ts`, made by the relay from the owner's own message.
        const [m, key, channel, ts] = ev.ref.split(":");
        if (!key || !channel || !ts) return;
        await this.startFromSlack(`${m === "test" ? "test" : "take"} ${key}`, { channel, threadTs: ts });
        return;
      }
      default:
        return;
    }
  }

  /** Brings each of the ticket's job cards (the top of its threads) up to date, and the Home tab. */
  async #refresh(key: string, idle?: Settled): Promise<void> {
    if (!this.#w()) return;
    try {
      // A job the agent hasn't said the kind of yet gets the build card (a PR makes it one).
      const undecided = this.#j.jiraJobs(key).find((r) => !known(r));
      const build = this.#j.findByJira(key, "build") ?? undecided;
      const test = this.#j.findByJira(key, "test");
      const unwatched = this.#unwatched(key);
      let moves: string[] = [];
      const now = this.#j.jiraState(`status:${key}`);
      if (!unwatched)
        moves = (await this.#d.jira.transitions(key).catch(() => []))
          .map((o) => o.to)
          .filter((v, i, all) => all.indexOf(v) === i && v.toLowerCase() !== now?.toLowerCase());
      const settled = (r?: RequestRow) => (r ? settle(r, idle) : r);
      for (const row of [settled(build), settled(test)]) {
        if (!row) continue;
        const c = card({
          row,
          url: this.#url(key),
          summary: this.#summary(row),
          prLine: build ? this.#d.prLine(build.id) : undefined,
          via: this.#j.jiraState(`via:${row.id}`) || "Jira",
          status: this.#j.jiraState(`status:${key}`) || undefined,
          build: settled(build),
          test: settled(test),
          unwatched,
          moves,
        });
        const sig = JSON.stringify(c);
        if (this.#j.jiraState(`card:${row.id}`) === sig) continue;
        await this.#d.slack.update(row.channel, row.threadTs, c.text, c.widget);
        this.#j.setJiraState(`card:${row.id}`, sig);
      }
    } catch (err) {
      this.#d.log(`couldn't update the card for ${key}`, err);
    }
    if (this.#home.seen) await this.#home.publish(idle);
  }

  /** A job's ticket summary: saved when it started, else from its first message ("KEY: summary"). */
  #summary(row: RequestRow): string {
    return this.#j.jiraState(`summary:${row.id}`) || (row.requestText ?? "").replace(/^[A-Z][A-Z0-9_]+-\d+:\s*/, "").split("\n")[0] || row.jiraKey!;
  }

  /** The owner opened the Home tab. `publish: false` when src/jira/sites.ts publishes every profile's at once. */
  async homeOpened(publish = true): Promise<void> {
    if (!this.#w()) return;
    this.#home.seen = true;
    await this.#whoami().catch(() => null);
    if (publish) await this.#home.publish();
  }

  /** True when this profile has a job on this ticket key. */
  hasJob(key: string): boolean {
    return !!this.#j.findByJira(key);
  }

  /** This bridge's tickets alone on the Home tab (one profile; src/jira/sites.ts merges several). */
  async #publishHome(idle?: Settled): Promise<void> {
    const { waiting, running, recent } = this.homeItems(idle);
    const otherRunning = this.#d.store.listByStatus("running").filter((r) => !r.jiraKey).length;
    const other = this.#d.otherWork?.();
    await this.#d.slack
      .publishHome(homeSpec({ waiting, running, recent: recent.slice(0, 10), otherRunning, ...(other ? { other } : {}) }))
      .catch((err) => this.#d.log("couldn't publish the Home tab", err));
  }

  /** This profile's tickets for the Home tab: what waits on the owner, what's running, and recent work. */
  homeItems(idle?: Settled): { waiting: HomeItem[]; running: HomeItem[]; recent: HomeItem[] } {
    const rows = this.#j.jiraRequests().map((r) => settle(r, idle));
    const now = this.#d.now();
    const waiting: HomeItem[] = [];
    const running: HomeItem[] = [];
    const recent: HomeItem[] = [];
    const seen = new Set<string>();
    const reminders = this.#reminders();
    const item = (row: RequestRow, line: string, widget?: Widget): HomeItem => ({
      key: row.jiraKey!,
      url: this.#url(row.jiraKey!),
      summary: this.#summary(row),
      permalink: row.permalink ?? undefined,
      line,
      ...(widget ? { widget } : {}),
    });
    for (const row of rows) {
      const key = row.jiraKey!;
      if (this.#unwatched(key) || now - row.updatedAt > 7 * 24 * 3600_000) continue;
      if (row.status === "running" || row.status === "queued") {
        running.push(item(row, jiraLines.homeRunning(known(row))));
        seen.add(row.id);
        continue;
      }
      if (row.status === "needs_input") {
        let asked: { questions?: string[]; options?: string[][] } = {};
        const open = this.#j.jiraState(`askQs:${row.id}`);
        try {
          asked = JSON.parse(open || "{}") as typeof asked;
        } catch {
          // shown without the form
        }
        // The form only for an open round (a private-value ask, for one, has none).
        const seq = open ? this.#j.jiraState(`askSeq:${row.id}`) : undefined;
        waiting.push(
          item(
            row,
            jiraLines.homeWaitingAsk(asked.questions?.length || 1),
            seq ? answerWidget("jira_answer", `${row.id}:${seq}`, jiraLines.answerIntro, asked.questions ?? [], asked.options) : undefined,
          ),
        );
        seen.add(row.id);
        continue;
      }
      if ((row.jiraQa === "pass" || row.jiraQa === "fail") && !row.jiraSigned) {
        const seq = this.#j.jiraState(`qaSeq:${row.id}`);
        const report = this.#j.jiraState(`qaReport:${row.id}`) ?? "";
        waiting.push(
          item(
            row,
            jiraLines.homeWaitingSignOff(row.jiraQa),
            seq ? signOffWidget(`${row.id}:${seq}`, row.jiraQa, this.#d.config.moves, row.jiraQa === "fail" ? failedChecks(report) : "") : undefined,
          ),
        );
        seen.add(row.id);
      }
    }
    for (const row of rows) {
      const key = row.jiraKey!;
      if (seen.has(row.id) || now - row.updatedAt > 7 * 24 * 3600_000) continue;
      // Closed or unfollowed tickets stay under Recent, with no buttons.
      if (!this.#unwatched(key) && this.#j.jiraState(`testMsg:${key}`) && !reminders[key] && !waiting.some((w) => w.key === key)) {
        waiting.push(item(row, jiraLines.homeReadyForQa, testWidget(row.id)));
        continue;
      }
      if (!recent.some((r) => r.key === key) && !waiting.some((w) => w.key === key) && !running.some((r) => r.key === key)) {
        recent.push(item(row, jiraLines.homeStatus(this.#j.jiraState(`status:${key}`) || undefined)));
      }
    }
    return { waiting, running, recent };
  }

  /**
   * The owner stopped following a ticket while a job's questions are its last word there: says on
   * the ticket that nobody waits for answers now. Otherwise those questions would read as a live job,
   * and hold back a teammate's `take` for a week (see otherLiveJob). Best effort: a failure is logged.
   */
  async #closeQuestions(key: string): Promise<void> {
    // Its questions are still the job's last word on the ticket, answered or not (an answered job
    // that's stopped now posts nothing more).
    const waiting = this.#j.jiraJobs(key).find((r) => this.#j.jiraState(`questions:${r.id}`) === "1");
    if (!waiting || this.#unwatched(key)) return;
    try {
      await this.#comment(
        key,
        toAdf(jiraLines.questionsClosed),
        waiting.requesterName,
        null,
        [],
        this.#j.jiraState(`questionsThread:${waiting.id}`) || undefined,
      );
      this.#j.setJiraState(`questions:${waiting.id}`, "");
    } catch (err) {
      this.#d.log(`couldn't close the questions on ${key}`, err);
    }
  }

  /** Stops every running or queued job on a ticket. */
  async #stopAll(key: string): Promise<void> {
    for (const r of this.#j.jiraJobs(key)) if (r.status === "running" || r.status === "queued") await this.#d.supervisor.stop(r);
  }

  // ---- Jira writes -------------------------------------------------------------------------

  /**
   * Posts a comment with the footer (and `media`, attached files shown inline, before it), and
   * remembers it so it's never read back as an event. Returns its id. With `thread` (the first
   * comment of the thread that asked), it's a reply there, so the answer sits under the request.
   */
  async #comment(key: string, doc: AdfDoc, owner: string, prUrl?: string | null, media: AdfNode[] = [], thread?: string): Promise<string> {
    // The last line of defence: nothing is posted on a ticket the owner stopped following.
    if (this.#unwatched(key)) throw new Error("you stopped following this ticket");
    // Tokens and keys (this machine's relay key among them) are masked: everyone who can see the
    // ticket would read them. Masked, not refused, so a false match can't hold back a whole result.
    // Masked piece by piece, keeping the formatting; when a token or key spans pieces (a private key
    // block is a line per piece), the whole comment is masked as plain text instead.
    const text = adfToText(doc);
    const masked = mapAdfText(doc, (t) => maskSecrets(t));
    const safe = looksSecret(adfToText(masked)) || PRIVATE_KEY.test(text) ? toAdf(maskSecrets(text)) : masked;
    // Attached files shown inline go after the masking: they're references, with no text to mask.
    const id = await this.#d.jira.comment(key, withAdfFooter({ ...safe, content: [...safe.content, ...media] }, jiraLines.footer(owner, prUrl)), thread);
    this.#j.markJiraSeen(`comment:${id}`);
    return id;
  }

  /**
   * Deletes the job's "Picked up…" receipt once something more useful (questions or the result) is
   * on the ticket, or the job ends without one. Forgotten once it's deleted, or found already gone;
   * any other failure (Jira down) keeps it, for the next turn's end or reply to try again. Until
   * then teammates are told the ticket is still with this agent (see otherLiveJob).
   */
  async #dropReceipt(row: RequestRow, key: string): Promise<void> {
    const id = this.#j.jiraState(`receipt:${row.id}`);
    if (!id) return;
    try {
      await this.#d.jira.deleteComment(key, id);
    } catch (err) {
      this.#d.log(`couldn't delete the receipt on ${key}`, err);
      if (!GONE.test(errText(err))) return;
    }
    this.#j.setJiraState(`receipt:${row.id}`, "");
  }

  /** Makes a move by transition or status name. Returns a short line saying what happened (never throws for a refused move). */
  async #move(key: string, name: string): Promise<string> {
    if (this.#unwatched(key)) return jiraLines.moveFailed(name, "you stopped following this ticket");
    const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
    const options = await this.#d.jira.transitions(key);
    const t = options.find((o) => norm(o.name) === norm(name)) ?? options.find((o) => norm(o.to) === norm(name));
    if (!t)
      return jiraLines.moveUnavailable(
        name,
        options.map((o) => o.to),
      );
    const ours = `ourMove:${key}:${t.to.toLowerCase()}`;
    this.#j.setJiraState(ours, "1");
    try {
      await this.#d.jira.transition(key, t.id);
      this.#j.setJiraState(`status:${key}`, t.to);
    } catch (err) {
      // Not moved: a later move to this status by someone else must still be announced.
      this.#j.setJiraState(ours, "");
      return jiraLines.moveFailed(name, errText(err));
    }
    return jiraLines.movedTo(t.to);
  }
}

/**
 * `take BUG-123 …` / `test BUG-123 …` typed in Slack, as [whole, word, key, note]; null for anything
 * else. The command word may be capitalised ("Take BUG-1"); the key must be as Jira writes it.
 */
export function takeCommand(text: string): RegExpExecArray | null {
  const t = text.trim();
  return TAKE_WORD.test(t) ? TAKE.exec(t.replace(/^\S+/, (w) => w.toLowerCase())) : null;
}

/** The words that hand a ticket over: the trigger, and its short form as on GitHub while it's the default (brand.ts). */
function triggerWords(trigger: string): string[] {
  return trigger.toLowerCase() === DEFAULT_TRIGGER ? [DEFAULT_TRIGGER, SHORT_TRIGGER] : [trigger];
}

/** A sign-off in progress, saved once its comment is on the ticket: the verdict, and the steps done. */
type VerdictSteps = { seq: string; pass: boolean; reason?: string; moved?: boolean; sentBack?: boolean };

/** What starts a job (see startJob). `origin` is the Slack thread where `take` / `test` was typed. */
type StartOpts = {
  issue: JiraIssue;
  mode?: JobMode;
  instruction: string;
  /** Messages the owner linked or forwarded with `take` / `test` (for the agent, never the ticket). */
  linked?: string[];
  via: "Jira" | "Slack";
  origin?: { channel: string; threadTs: string };
  /** Asked in a Jira comment: the first comment of its thread, where the receipt and answer reply. */
  thread?: string;
};

/** A job held back because a teammate's agent has the ticket, kept until Start anyway (`seq`: its offer). */
type PendingStart = Omit<StartOpts, "issue"> & { seq: number };

/** JSON kept in the Jira state, or undefined when there's none or it doesn't parse. */
function parseJson<T>(raw: string | undefined): T | undefined {
  try {
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

/** The saved sign-off still to finish for this result (`seq`), if there is one. */
function unfinished(raw: string | undefined, seq: string): VerdictSteps | undefined {
  try {
    const s = JSON.parse(raw || "null") as VerdictSteps | null;
    return s && s.seq === seq ? s : undefined;
  } catch {
    return undefined;
  }
}

/** A job whose turn just ended, with how it ended (the supervisor records it only after the hooks). */
export type Settled = { id: string; status: RequestRow["status"] };

function settle(r: RequestRow, idle?: Settled): RequestRow {
  return idle && r.id === idle.id && (r.status === "running" || r.status === "queued") ? { ...r, status: idle.status } : r;
}

/** The job's mode, once it's known: asked for in so many words, or reported by the agent. */
function known(row: RequestRow): JobMode | undefined {
  return row.jiraMode === "test" || row.jiraMode === "build" ? row.jiraMode : undefined;
}

/** The ticket's latest job holding a test result (jobs come newest first). */
function withResult(rows: RequestRow[]): RequestRow | undefined {
  return rows.find((r) => !!r.jiraQa);
}

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/**
 * Why a poll failed, for the owner. The ticket search is a POST, so when the connection drops the
 * jira CLI calls it a lost write ("uncertain_outcome", "inspect Jira before retrying"); it only reads.
 */
function downReason(err: unknown): string {
  const text = errText(err);
  return text.includes("uncertain_outcome") ? "the connection to Jira keeps dropping" : text;
}
