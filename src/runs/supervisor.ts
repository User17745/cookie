import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Config } from "../config.ts";
import { buildFollowUpPrompt, buildInitialPrompt, type ChannelKind, type PromptContext } from "../agent/prompt.ts";
import { parseAgentReply, type CookieResult } from "../agent/result.ts";
import { DONE_STATUSES, FAILED_STATUSES, type T3Port, type ThreadView } from "../agent/t3.ts";
import { lines, type Rand } from "../copy/lines.ts";
import { classifyFailure, failureMessage, type FailureKind } from "../copy/failures.ts";
import type { RequestRow, Store } from "../store/db.ts";
import { classifyTierWithReason, tierRank, type Tier } from "../agent/tiers.ts";
import { latestTurnUsage, type TurnUsage } from "../agent/usage.ts";

export interface SlackPort {
  /** Posts in a thread (or top-level when threadTs is null) and returns the new message's ts.
   * `footer` is shown as small grey text. */
  post(
    channel: string,
    threadTs: string | null,
    text: string,
    opts?: { broadcast?: boolean; footer?: string },
  ): Promise<string | undefined>;
  update(channel: string, ts: string, text: string): Promise<void>;
  remove(channel: string, ts: string): Promise<void>;
  upload(channel: string, threadTs: string, files: Array<{ path: string; title: string }>): Promise<void>;
  dm(userId: string, text: string): Promise<void>;
}

export interface Requester {
  id: string;
  name: string;
}

export interface NewRequestInput {
  channel: string;
  threadTs: string;
  requester: Requester;
  channelKind: ChannelKind;
  channelName?: string;
  permalink?: string;
  messages: string[];
  /** First line of the status message (from the reactions table). */
  opening: string;
  /** Starting model tier (from the classifier). */
  tier: Tier;
  /** True when the request came as top-level messages rather than in a thread. */
  topLevel?: boolean;
  /** The channel's latest messages before the request, oldest first (for context). */
  recentChat?: Array<{ who: string; text: string }>;
  /** Why the classifier picked this tier (recorded with metrics). */
  tierReason?: string;
  /** Local paths of files attached to the message(s). */
  attachments?: string[];
}

/** Short answers to top-level messages in DMs go inline instead of into a thread. */
const INLINE_MAX_CHARS = 700;

export interface SupervisorDeps {
  config: Pick<
    Config,
    | "botName"
    | "allowedUserIds"
    | "adminSlackId"
    | "workspace"
    | "tierModels"
    | "maxConcurrentRuns"
    | "heartbeatMs"
    | "runTimeoutMs"
    | "statusDelayMs"
    | "draftFollowUpMs"
  >;
  store: Store;
  t3: T3Port;
  slack: SlackPort;
  cookieMode: string;
  /** The PR-writing skill, added to code-tier prompts. */
  prSkill?: string;
  /** Token usage for the latest turn (defaults to reading the agents' session logs). */
  usage?: (provider: string | undefined, requestId: string, sinceMs: number) => TurnUsage | null;
  /** A PR's state (OPEN, MERGED, CLOSED), for follow-ups. Null when unknown. */
  prState?: (prUrl: string) => Promise<string | null>;
  /** Pause between paced reply bubbles. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  rand?: Rand;
  log?: (msg: string, extra?: unknown) => void;
}

const MAX_POLL_FAILURES = 5;
/** How often to check open PRs for merges. */
const PR_CHECK_MS = 5 * 60_000;
const MAX_BUBBLES = 3;
/** An unfinished agentic/code turn: nudge it after this long idle, at most MAX_NUDGES times. */
const NUDGE_AFTER_MS = 2 * 60_000;
const MAX_NUDGES = 2;
/** A counted follow-up turn that never started after this long idle was folded into an earlier run. */
const ABSORBED_AFTER_MS = 90_000;
const NUDGE_PROMPT = [
  "Your last turn ended without the cookie-result block, so the request isn't finished yet.",
  "Check on anything still running (tests, builds, CI), wait for it in the foreground, finish the task,",
  "and end your final message with the cookie-result block.",
].join(" ");
const MAX_MEDIA = 10;

export class Supervisor {
  readonly #d: Required<Omit<SupervisorDeps, "config">> & { config: SupervisorDeps["config"] };
  #ticking = false;

  constructor(deps: SupervisorDeps) {
    this.#d = {
      now: Date.now,
      rand: Math.random,
      prSkill: "",
      usage: latestTurnUsage,
      prState: async () => null,
      sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      log: (msg, extra) => console.log(`[cookie] ${msg}`, extra ?? ""),
      ...deps,
    };
  }

  /** Only the owner can use Cookie: it's their personal assistant. */
  get #personal(): boolean {
    const allowed = this.#d.config.allowedUserIds;
    return !!allowed && allowed.size === 1 && allowed.has(this.#d.config.adminSlackId);
  }

  /** The admin mention for failure messages, or null when the admin isn't alerted (their own request). */
  #adminFor(row: RequestRow): string | null {
    return row.requesterId === this.#d.config.adminSlackId ? null : `<@${this.#d.config.adminSlackId}>`;
  }

  outputsDir(requestId: string): string {
    return path.join(this.#d.config.workspace, "runs", requestId);
  }

  /** Each person's own folder for code work: <workspace>/users/<SlackID>-<firstname>. */
  userDir(userId: string, name: string): string {
    const first = (name.trim().split(/\s+/)[0] ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    return path.join(this.#d.config.workspace, "users", first ? `${userId}-${first}` : userId);
  }

  #ctx(row: RequestRow, requester: Requester, messages: string[]): PromptContext {
    return {
      botName: this.#d.config.botName,
      requestId: row.id,
      requesterId: requester.id,
      requesterName: requester.name,
      adminSlackId: this.#d.config.adminSlackId,
      channelKind: row.channelKind,
      channelName: row.channelName ?? undefined,
      permalink: row.permalink ?? undefined,
      outputsDir: this.outputsDir(row.id),
      messages,
      tier: row.tier,
      memories: this.#d.store.memoriesFor(row.requesterId).map((m) => m.fact),
      workDir: row.tier === "code" ? this.#ensureDir(this.userDir(row.requesterId, row.requesterName)) : undefined,
      prSkill: row.tier === "code" ? this.#d.prSkill || undefined : undefined,
      personal: this.#personal,
    };
  }

  #ensureDir(dir: string): string {
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  #history(row: RequestRow) {
    return this.#d.store.recentConversations(row.requesterId, row.channel, row.id).map((h) => ({
      when: new Date(h.createdAt).toISOString().slice(0, 16).replace("T", " ") + " UTC",
      asked: h.requestText ?? "",
      answer: h.replySummary ?? undefined,
    }));
  }

  /**
   * Moves a conversation to a fresh T3 thread on a bigger tier. T3 threads keep their model for
   * life, so stepping up means starting over, with what happened so far passed in as context.
   */
  #handOff(row: RequestRow, tier: Tier, messages: string[], handoff: string, reason: string, attachments?: string[]): RequestRow {
    const requester = { id: row.requesterId, name: row.requesterName };
    const moved = { ...row, tier };
    const prompt = buildInitialPrompt(
      {
        ...this.#ctx(moved, requester, messages),
        history: this.#history(row),
        recentChat: parseChat(row.recentChat),
        handoff,
        attachments,
      },
      this.#d.cookieMode,
    );
    this.#d.log(`handing ${row.id} from ${row.tier} to ${tier}`);
    return this.#d.store.update(row.id, {
      tier,
      tierReason: reason,
      t3ThreadId: null,
      baselineRunId: null,
      status: "queued",
      pendingPrompt: prompt,
      lastPrompt: prompt,
      error: null,
    });
  }

  /**
   * A new conversation: creates the request and queues the run. The status message is only
   * posted if the run turns out to be slow (see statusDelayMs); quick answers arrive on their own.
   */
  async submitNew(input: NewRequestInput): Promise<RequestRow> {
    const { store } = this.#d;
    const id = `${this.#d.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    let row = store.create({
      id,
      channel: input.channel,
      threadTs: input.threadTs,
      requesterId: input.requester.id,
      requesterName: input.requester.name,
      channelKind: input.channelKind,
      channelName: input.channelName ?? null,
      permalink: input.permalink ?? null,
      tier: input.tier,
      tierReason: input.tierReason ?? null,
      topLevel: input.topLevel ? 1 : 0,
    });
    mkdirSync(this.outputsDir(id), { recursive: true });
    const prompt = buildInitialPrompt(
      {
        ...this.#ctx(row, input.requester, input.messages),
        history: this.#history(row),
        recentChat: input.recentChat,
        attachments: input.attachments,
      },
      this.#d.cookieMode,
    );
    const statusText = input.messages.length > 1 ? `${input.opening}\n${lines.batch(input.messages.length)}` : input.opening;
    row = store.update(id, {
      pendingPrompt: prompt,
      lastPrompt: prompt,
      pendingStatus: statusText,
      requestText: input.messages.join("\n"),
      recentChat: input.recentChat?.length ? JSON.stringify(input.recentChat) : null,
    });
    await this.#queueNotice(row);
    await this.pump();
    return store.get(id)!;
  }

  /**
   * More messages in an existing Cookie thread. `tier` is what the classifier thinks they need;
   * if that's above the thread's current tier (and nothing is running), the conversation moves
   * to a bigger model.
   */
  async submitFollowUp(
    row: RequestRow,
    requester: Requester,
    messages: string[],
    tier: Tier = row.tier,
    attachments?: string[],
  ): Promise<void> {
    const { store, slack, t3 } = this.#d;
    const prompt = buildFollowUpPrompt({ ...this.#ctx(row, requester, messages), attachments });

    if (row.status !== "running" && row.status !== "queued" && tierRank(tier) > tierRank(row.tier)) {
      const handoff = [
        `- They first asked: "${(row.requestText ?? "").replace(/\s+/g, " ").slice(0, 400)}"`,
        row.replySummary ? `- Your earlier answer, in short: ${row.replySummary}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      this.#handOff(row, tier, messages, handoff, `follow-up needs ${tier} (was ${row.tier})`, attachments);
      store.update(row.id, { pendingStatus: lines.followUp, statusMsgTs: null });
      await this.pump();
      return;
    }

    // Anything sent while the agent works gets an immediate reply with real progress (T3 would
    // otherwise queue it until the job ends). A pure check-in stops there; anything else is also
    // passed to the agent as its next turn.
    if (row.status === "running" && row.t3ThreadId) {
      // A fast model answers on Cookie's behalf, from the work's progress so far, and decides
      // whether the message is new instructions to pass on. Falls back to a plain progress line.
      const desk = await this.#frontDesk(row, requester, messages).catch((err) => {
        this.#d.log(`front desk failed for ${row.id}`, err);
        return null;
      });
      const forward = desk ? desk.forward : !isStatusQuestion(messages);
      const reply = desk?.reply || (await this.#progressLine(row)) + (forward ? `\n${lines.addedToBatch}` : "");
      if (forward) {
        try {
          await t3.send(row.t3ThreadId, prompt);
          store.update(row.id, { pendingTurns: row.pendingTurns + 1, lastPrompt: prompt });
        } catch (err) {
          await this.#fail(store.get(row.id)!, err);
          return;
        }
      }
      await slack.post(row.channel, row.threadTs, reply);
      return;
    }

    if (row.status === "queued") {
      // Not started yet: fold the follow-up into the waiting prompt.
      const merged = `${row.pendingPrompt ?? ""}\n\n${prompt}`;
      store.update(row.id, { pendingPrompt: merged, lastPrompt: merged });
      await slack.post(row.channel, row.threadTs, lines.addedToBatch);
      return;
    }

    const updated = store.update(row.id, {
      status: "queued",
      pendingPrompt: prompt,
      lastPrompt: prompt,
      statusMsgTs: null,
      pendingStatus: lines.followUp,
      error: null,
    });
    await this.#queueNotice(updated);
    await this.pump();
  }

  /** `retry` in a failed thread. */
  async retry(row: RequestRow): Promise<void> {
    const { store, slack } = this.#d;
    if (row.status !== "failed") {
      await slack.post(row.channel, row.threadTs, lines.nothingToRetry);
      return;
    }
    const prompt = row.t3ThreadId
      ? `The previous attempt failed (${row.error ?? "unknown error"}). Please retry the last request from where it stopped.`
      : row.lastPrompt;
    const updated = store.update(row.id, {
      status: "queued",
      pendingPrompt: prompt,
      statusMsgTs: null,
      pendingStatus: lines.retrying,
      error: null,
    });
    await this.#queueNotice(updated);
    await this.pump();
  }

  async #queueNotice(row: RequestRow): Promise<void> {
    const running = this.#d.store.countRunning();
    if (running < this.#d.config.maxConcurrentRuns) return;
    const queued = this.#d.store.listByStatus("queued");
    const position = queued.findIndex((r) => r.id === row.id) + 1;
    await this.#setStatus(row, lines.queued(position));
  }

  /** Starts queued requests while there are free slots. */
  async pump(): Promise<void> {
    const { store, config } = this.#d;
    while (store.countRunning() < config.maxConcurrentRuns) {
      const next = store.listByStatus("queued")[0];
      if (!next) return;
      await this.#startTurn(next);
    }
  }

  async #startTurn(row: RequestRow): Promise<void> {
    const { store, t3, config } = this.#d;
    const now = this.#d.now();
    const waitedInQueue = now - row.updatedAt > 5_000;
    row = store.update(row.id, {
      status: "running",
      turnStartedAt: now,
      lastHeartbeatAt: now,
      pollFailures: 0,
      waitingNotified: 0,
      pendingTurns: 1,
    });
    const prompt = row.pendingPrompt ?? row.lastPrompt ?? "";
    try {
      if (row.t3ThreadId) {
        const before = await t3.show(row.t3ThreadId, 1);
        store.update(row.id, { baselineRunId: before.latestRunId });
        await t3.send(row.t3ThreadId, prompt);
      } else {
        await t3.ensureProject(config.workspace);
        const firstLine = prompt.split("\n").find((l) => l.startsWith("> "))?.slice(2) ?? "Slack request";
        const { provider, model } = config.tierModels[row.tier];
        const { threadId } = await t3.start(config.workspace, prompt, {
          title: `🍪 [${row.tier}] ${row.requesterName}: ${firstLine}`.slice(0, 80),
          provider,
          model,
        });
        store.update(row.id, { t3ThreadId: threadId, baselineRunId: null });
      }
      row = store.update(row.id, { pendingPrompt: null });
      if (waitedInQueue) await this.#setStatus(row, lines.dequeued);
      this.#d.log(`started turn for ${row.id}`, { thread: row.t3ThreadId });
    } catch (err) {
      await this.#fail(store.get(row.id)!, err);
    }
  }

  /** Polls every running request once. Safe to call on an interval. */
  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      for (const row of this.#d.store.listByStatus("running")) {
        try {
          await this.#check(row);
        } catch (err) {
          this.#d.log(`check failed for ${row.id}`, err);
        }
      }
      await this.#checkPrs();
      await this.#checkDrafts();
      await this.pump();
    } finally {
      this.#ticking = false;
    }
  }

  async #check(row: RequestRow): Promise<void> {
    const { store, t3, config } = this.#d;
    const now = this.#d.now();
    // No thread yet means #startTurn is still waiting on `t3 thread start` (it takes a few
    // seconds). Leave it alone: #startTurn reports its own errors, and runs orphaned by a
    // restart are handled once, at startup, by recover().
    if (!row.t3ThreadId) return;

    let view: ThreadView;
    try {
      view = await t3.show(row.t3ThreadId, 30);
      if (row.pollFailures) row = store.update(row.id, { pollFailures: 0 });
    } catch (err) {
      const failures = row.pollFailures + 1;
      row = store.update(row.id, { pollFailures: failures });
      if (failures >= MAX_POLL_FAILURES) await this.#fail(row, err);
      return;
    }

    const isNewRun = !!view.latestRunId && view.latestRunId !== row.baselineRunId;
    if (isNewRun && (DONE_STATUSES.has(view.status) || FAILED_STATUSES.has(view.status))) {
      await this.#finishTurn(row, view);
      return;
    }

    // Follow-ups sent while the agent was busy can be folded into one run by T3, so fewer runs
    // arrive than were counted. Agent idle, nothing new for a while: nothing more is coming.
    if (
      !row.interimAt &&
      !isNewRun &&
      DONE_STATUSES.has(view.status) &&
      row.turns > 0 &&
      row.baselineRunId === view.latestRunId &&
      row.turnStartedAt &&
      now - row.turnStartedAt >= ABSORBED_AFTER_MS
    ) {
      store.update(row.id, { status: "done", pendingTurns: 0, pendingStatus: null, statusMsgTs: null });
      if (row.statusMsgTs) await this.#d.slack.remove(row.channel, row.statusMsgTs).catch(() => {});
      this.#d.log(`closed ${row.id}: queued follow-ups were answered in one run`);
      await this.pump();
      return;
    }

    // An unfinished turn sits idle: nudge it to finish, then hand back to the person.
    if (row.interimAt && !isNewRun && DONE_STATUSES.has(view.status) && now - row.interimAt >= NUDGE_AFTER_MS) {
      if (row.nudges < MAX_NUDGES) {
        store.update(row.id, { baselineRunId: view.latestRunId, interimAt: now, nudges: row.nudges + 1 });
        await this.#d.t3.send(row.t3ThreadId!, NUDGE_PROMPT).catch((err) => this.#d.log(`nudge failed for ${row.id}`, err));
        this.#d.log(`nudged ${row.id} (${row.nudges + 1}/${MAX_NUDGES})`);
      } else {
        store.update(row.id, { status: "needs_input", interimAt: null, nudges: 0, pendingTurns: 0, pendingStatus: null });
        await this.#setStatus(row, lines.stalled);
      }
      return;
    }

    if ((view.pendingRequestCount > 0 || view.status === "waiting") && !row.waitingNotified) {
      row = store.update(row.id, { waitingNotified: 1, pendingStatus: null });
      await this.#setStatus(row, lines.waitingApproval);
      if (row.requesterId !== config.adminSlackId) {
        await this.#d.slack.dm(
          config.adminSlackId,
          `Request \`${row.id}\` from <@${row.requesterId}> is waiting for approval in T3: ${view.link ?? row.t3ThreadId}`,
        );
      }
    }

    if (row.turnStartedAt && now - row.turnStartedAt > config.runTimeoutMs) {
      await this.#fail(row, "timeout", `No result after ${Math.round(config.runTimeoutMs / 60_000)} min (T3 status: ${view.status}).`, view);
      return;
    }

    await this.#progressStatus(row, view, now);
  }

  /**
   * The live status line. Nothing until the run has been going for statusDelayMs (the reaction is
   * the acknowledgement); then the agent's latest progress note, updated as it changes (at most
   * every 30 s), or a plain "still working" line at the heartbeat if the agent hasn't written one.
   */
  async #progressStatus(row: RequestRow, view: ThreadView, now: number): Promise<void> {
    const { config, store } = this.#d;
    if (!row.turnStartedAt) return;
    const elapsed = now - row.turnStartedAt;
    if (elapsed < config.statusDelayMs) return;
    const minutes = Math.max(1, Math.round(elapsed / 60_000));
    const note = latestNote(view, row.baselineRunId);
    const text = note
      ? lines.progressNote(note, elapsed >= 2 * 60_000 ? minutes : undefined)
      : elapsed >= config.heartbeatMs
        ? lines.stillWorking(minutes)
        : null;
    if (!text || text === row.lastStatusText) return;
    // Throttle edits; always allow the first one.
    if (row.statusMsgTs && row.lastHeartbeatAt && now - row.lastHeartbeatAt < 30_000) return;
    store.update(row.id, { lastStatusText: text, lastHeartbeatAt: now });
    await this.#setStatus(row, text);
  }

  async #finishTurn(row: RequestRow, view: ThreadView): Promise<void> {
    const { store, slack } = this.#d;
    const knownPr = row.prUrl;
    const runTexts = view.messages.filter((m) => m.role === "assistant" && m.runId === view.latestRunId).map((m) => m.text);
    // The reply is the run's last assistant message; the result block is usually there too,
    // but fall back to searching the whole run in case the agent wrote it earlier.
    const parsed = parseAgentReply(runTexts.at(-1) ?? "");
    if (!parsed.result && runTexts.length > 1) parsed.result = parseAgentReply(runTexts.join("\n\n")).result;

    // Runs that finished between two checks (e.g. queued follow-ups): their replies are delivered
    // too, in order, and their PR link and media carry over to this result.
    const earlier = this.#earlierRuns(row, view);
    const remaining = Math.max(0, row.pendingTurns - 1 - earlier.length);
    const t3Failed = FAILED_STATUSES.has(view.status);
    const result: CookieResult | null = parsed.result ? mergeEarlier(parsed.result, earlier) : null;
    this.#recordMetrics(row, view, result);
    this.#updateMemory(row, result);

    if (t3Failed && !parsed.reply) {
      store.update(row.id, { baselineRunId: view.latestRunId });
      await this.#fail(row, `T3 run ${view.status}`, undefined, view);
      return;
    }

    // An agentic/code turn that ends without a result block isn't finished (e.g. the agent stopped
    // to wait for background tests). Show its note as progress and keep watching; #check nudges it.
    if (!result && !t3Failed && (row.tier === "agentic" || row.tier === "code")) {
      const note = parsed.reply.replace(/\s+/g, " ").slice(0, 300);
      store.update(row.id, { baselineRunId: view.latestRunId, interimAt: this.#d.now() });
      if (note) await this.#setStatus(store.get(row.id)!, lines.interim(note));
      this.#d.log(`turn for ${row.id} ended unfinished; watching`);
      return;
    }
    if (row.interimAt) store.update(row.id, { interimAt: null, nudges: 0 });

    // The agent says this needs a bigger model: move the conversation up a tier and start over
    // there, quietly (the status line appears if the bigger model takes a while).
    if (result?.status === "escalate" && result.escalateTo && tierRank(result.escalateTo) > tierRank(row.tier)) {
      const asked = quotedLines(row.lastPrompt ?? "");
      const handoff = [
        `- A smaller model (${row.tier} tier) looked first and handed this to you.`,
        parsed.reply ? `- It said: ${parsed.reply.replace(/\s+/g, " ").slice(0, 400)}` : "",
        row.replySummary ? `- Earlier answer in this thread, in short: ${row.replySummary}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      const moved = this.#handOff(
        row,
        result.escalateTo,
        asked.length ? asked : [row.requestText ?? ""],
        handoff,
        `escalated by ${row.tier} agent`,
        attachmentPaths(row.lastPrompt ?? ""),
      );
      store.update(moved.id, { pendingStatus: moved.statusMsgTs ? null : lines.escalated, pendingTurns: 0 });
      await this.pump();
      return;
    }

    // In DMs, the model picks: "inline" (chat-like, maybe a few short bubbles) or "thread"
    // (one fuller reply). Without a choice, short answers to top-level messages go inline.
    // Anything with a PR or files always goes in the thread, as do channels.
    const replyText = parsed.reply || "_(The agent finished without a reply.)_";
    const inDm = row.channelKind === "dm" || row.channelKind === "group_dm";
    for (const e of earlier) if (e.reply) await slack.post(row.channel, row.threadTs, e.reply);
    const canInline =
      inDm &&
      !!row.topLevel &&
      row.turns === 0 &&
      remaining === 0 &&
      !earlier.length &&
      !result?.prUrl &&
      !result?.media?.length;
    const inline =
      canInline &&
      (result?.delivery === "inline" ||
        (!result?.delivery && (row.tier === "chat" || row.tier === "answer") && replyText.length <= INLINE_MAX_CHARS));

    // Post the answer as new message(s) (Slack doesn't notify on edits), then remove the status
    // message, which has done its job. If it can't be deleted, shrink it to a short "done" line.
    const bubbles = inline ? splitBubbles(replyText) : [replyText];
    let replyTs: string | undefined;
    for (const [i, text] of bubbles.entries()) {
      if (i > 0) await this.#d.sleep(Math.min(2500, 600 + text.length * 15));
      const last = i === bubbles.length - 1;
      const ts = await slack.post(row.channel, inline ? null : row.threadTs, text, last ? { footer: this.#footer(row, view) } : {});
      replyTs ??= ts;
    }
    if (inline && replyTs) store.update(row.id, { aliasTs: replyTs });
    if (row.statusMsgTs) {
      try {
        await slack.remove(row.channel, row.statusMsgTs);
      } catch {
        const minutes = Math.max(1, Math.round((this.#d.now() - (row.turnStartedAt ?? this.#d.now())) / 60_000));
        await this.#setStatus(row, lines.baked(minutes));
      }
    }
    row = store.update(row.id, {
      statusMsgTs: null,
      pendingStatus: null,
      lastStatusText: null,
      turns: row.turns + 1,
      replySummary: (result?.summary ?? parsed.reply).replace(/\s+/g, " ").slice(0, 300) || null,
      ...(result?.prUrl && result.prUrl !== row.prUrl ? { prUrl: result.prUrl, prState: "OPEN", prCheckedAt: this.#d.now() } : {}),
      // A shared draft (no PR yet) gets one follow-up later if nobody finalizes it.
      ...(result?.draft && !result.prUrl
        ? { draftAt: this.#d.now(), draftNudged: 0, draftLabel: [result.repo, result.branch].filter(Boolean).join(" · ") || null }
        : result?.prUrl
          ? { draftAt: null }
          : {}),
    });

    await this.#uploadMedia(row, result);

    // Announce a PR once, when it's first opened. Later turns on the same PR just reply.
    if (result?.prUrl && result.prUrl !== knownPr) {
      await slack.post(row.channel, row.threadTs, lines.prOpened(`<@${row.requesterId}>`, result.prUrl), {
        broadcast: row.channelKind !== "dm",
      });
    }

    if (remaining > 0) {
      // A follow-up was queued inside T3 while this turn ran; keep polling for it.
      store.update(row.id, {
        baselineRunId: view.latestRunId,
        pendingTurns: remaining,
        turnStartedAt: this.#d.now(),
        lastHeartbeatAt: this.#d.now(),
        pendingStatus: lines.followUp,
        waitingNotified: 0,
      });
      return;
    }

    const failed = t3Failed || result?.status === "failed";
    store.update(row.id, {
      status: failed ? "failed" : result?.status === "needs_input" ? "needs_input" : "done",
      baselineRunId: view.latestRunId,
      pendingTurns: 0,
      error: failed ? result?.summary ?? `T3 run ${view.status}` : null,
    });
    if (failed) {
      await slack.post(row.channel, row.threadTs, failureMessage("agent", this.#adminFor(row), this.#d.rand));
      await this.#alertAdmin(row, `agent reported failure: ${result?.summary ?? view.status}`, view);
    }
    await this.pump();
  }

  /** Assistant replies of runs after the baseline other than the latest, oldest first. */
  #earlierRuns(row: RequestRow, view: ThreadView): Array<{ reply: string; result: CookieResult | null }> {
    const base = runOrdinal(row.baselineRunId);
    const ids: string[] = [];
    for (const m of view.messages) {
      if (m.role !== "assistant" || !m.runId || m.runId === view.latestRunId) continue;
      if (!Number.isNaN(base) && !(runOrdinal(m.runId) > base)) continue;
      if (!ids.includes(m.runId)) ids.push(m.runId);
    }
    return ids
      .sort((a, b) => runOrdinal(a) - runOrdinal(b))
      .map((id) => {
        const texts = view.messages.filter((m) => m.role === "assistant" && m.runId === id).map((m) => m.text);
        const p = parseAgentReply(texts.at(-1) ?? "");
        if (!p.result && texts.length > 1) p.result = parseAgentReply(texts.join("\n\n")).result;
        return p;
      });
  }

  /**
   * Answers a message that arrives while the agent is busy, using a fast model (the chat tier)
   * with the request, the agent's progress notes, elapsed time and past turn durations. Returns
   * the reply and whether the message carries new instructions for the working agent.
   */
  async #frontDesk(row: RequestRow, requester: Requester, messages: string[]): Promise<{ reply: string; forward: boolean }> {
    const { t3, store, config } = this.#d;
    const view = await t3.show(row.t3ThreadId!, 40);
    const runId = view.activeRunId ?? view.latestRunId;
    const notes = view.messages
      .filter((m) => m.role === "assistant" && m.runId === runId)
      .map((m) => m.text.replace(/```json cookie-result[\s\S]*```/g, "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(-12);
    const minutes = Math.round((this.#d.now() - (row.turnStartedAt ?? row.createdAt)) / 60_000);
    const fmt = (ms: number) => `${Math.round(ms / 60_000)} min`;
    const mine = store.turnMetrics(row.id).filter((m) => m.durationMs).map((m) => `turn ${m.turn}: ${fmt(m.durationMs!)} (${m.status})`);
    const tierRuns = store
      .recentTurnDurations(row.tier)
      .map((m) => fmt(m.durationMs))
      .join(", ");
    const prompt = [
      `You are Cookie, ${requester.name}'s assistant in Slack, answering them while your main work on their request is still running.`,
      "Reply in first person as Cookie (\"I'm…\", \"I've…\"), briefly and plainly, for a business reader. Don't use tools or",
      "look at files: answer only from the information below. If they ask how long, estimate from the progress notes and past",
      "durations and say what it depends on. If you don't know, say so honestly. Use Slack formatting (*bold*, _italic_),",
      "never Markdown **bold** or headings; a couple of sentences at most.",
      "",
      "## The request",
      (row.requestText ?? "").slice(0, 800),
      `- Work tier: ${row.tier}; running for ${minutes} min in this turn.`,
      mine.length ? `- Earlier turns on this request: ${mine.join("; ")}` : "",
      tierRuns ? `- Recent ${row.tier}-tier turn durations (any request): ${tierRuns}` : "",
      "",
      "## What I've done so far in this turn (my own progress notes, oldest first)",
      ...(notes.length ? notes.map((n) => `- ${n.slice(0, 300)}`) : ["- (no notes yet)"]),
      "",
      `## ${requester.name}'s new message`,
      ...messages.map((m) => `> ${m}`),
      "",
      "Decide whether the message gives new instructions or changes for the work (pass it on) or is only a question or",
      "comment (answer it here). End with exactly one line: FORWARD: yes  or  FORWARD: no",
    ]
      .filter((l) => l !== "")
      .join("\n");
    const { provider, model } = config.tierModels.chat;
    const raw = await t3.ask(config.workspace, prompt, { title: `🍪 [desk] ${requester.name}: ${messages[0]?.slice(0, 40) ?? ""}`, provider, model });
    const m = /FORWARD:\s*(yes|no)\s*$/i.exec(raw.trim());
    const reply = raw.replace(/\n?\s*FORWARD:\s*(yes|no)\s*$/i, "").trim();
    return { reply, forward: m ? m[1]!.toLowerCase() === "yes" : !isStatusQuestion(messages) };
  }

  /**
   * For a message in Cookie's thread that tags someone else ("@Bhanu is this good?"): asks a fast
   * model whether it's meant for Cookie too. Defaults to yes if the check fails.
   */
  async isForMe(row: RequestRow, requester: Requester, messages: string[], names: Record<string, string>): Promise<boolean> {
    const { t3, config } = this.#d;
    const named = (t: string) => t.replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => `@${names[id] ?? id}`);
    const prompt = [
      `You decide whether a Slack message is meant for Cookie, an AI assistant working on ${requester.name}'s request in`,
      "this thread, or only for the other person it tags. Messages that ask the tagged person something (a review, an",
      "opinion, a decision) are for them, not Cookie. Messages that also ask for work, changes, checks or answers from",
      "the assistant are for Cookie. Use only the information below.",
      "",
      "## The request in this thread",
      (row.requestText ?? "").slice(0, 600),
      row.replySummary ? `\n## Cookie's latest reply (summary)\n${row.replySummary.slice(0, 600)}` : "",
      "",
      `## ${requester.name}'s new message`,
      ...messages.map((m) => `> ${named(m)}`),
      "",
      "Answer with exactly one line: FOR_COOKIE: yes  or  FOR_COOKIE: no",
    ]
      .filter((l) => l !== "")
      .join("\n");
    try {
      const { provider, model } = config.tierModels.chat;
      const raw = await t3.ask(config.workspace, prompt, { title: `🍪 [desk] for me? ${messages[0]?.slice(0, 40) ?? ""}`, provider, model });
      const m = /FOR_COOKIE:\s*(yes|no)/i.exec(raw);
      return m ? m[1]!.toLowerCase() === "yes" : true;
    } catch (err) {
      this.#d.log(`for-me check failed for ${row.id}`, err);
      return true;
    }
  }

  /** A progress report for a running request, for check-ins that arrive outside its thread. */
  progressFor(row: RequestRow): Promise<string> {
    return this.#progressLine(row);
  }

  /** A one-line progress report for a running request: elapsed time and the agent's latest note. */
  async #progressLine(row: RequestRow): Promise<string> {
    const minutes = Math.max(1, Math.round((this.#d.now() - (row.turnStartedAt ?? row.createdAt)) / 60_000));
    let latest = "";
    try {
      latest = latestNote(await this.#d.t3.show(row.t3ThreadId!, 20), row.baselineRunId) ?? "";
    } catch {
      // progress is best-effort
    }
    return lines.progress(minutes, latest);
  }

  /** One metrics row per finished turn: model, tier and why, tokens, duration, PR. */
  #recordMetrics(row: RequestRow, view: ThreadView, result: CookieResult | null): void {
    try {
      const usage = this.#d.usage(view.providerInstanceId, row.id, (row.turnStartedAt ?? row.createdAt) - 60_000);
      this.#d.store.recordTurn({
        requestId: row.id,
        turn: row.turns + 1,
        tier: row.tier,
        tierReason: row.tierReason,
        provider: view.providerInstanceId ?? null,
        model: view.model ?? null,
        t3ThreadId: row.t3ThreadId,
        t3RunId: view.latestRunId,
        status: result?.status ?? view.status,
        inputTokens: usage?.inputTokens ?? null,
        cacheReadTokens: usage?.cacheReadTokens ?? null,
        cacheWriteTokens: usage?.cacheWriteTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        reasoningTokens: usage?.reasoningTokens ?? null,
        usageSource: usage?.source ?? null,
        durationMs: row.turnStartedAt ? this.#d.now() - row.turnStartedAt : null,
        prUrl: result?.prUrl ?? null,
      });
    } catch (err) {
      this.#d.log(`metrics failed for ${row.id}`, err);
    }
  }

  /** Applies the agent's remember/forget notes about the requester (by Slack ID). */
  #updateMemory(row: RequestRow, result: CookieResult | null): void {
    for (const f of result?.forget ?? []) this.#d.store.forget(row.requesterId, f);
    for (const f of result?.remember ?? []) this.#d.store.remember(row.requesterId, row.requesterName, f.slice(0, 300));
  }

  /** One follow-up on a draft that's been sitting unfinalized, then Cookie leaves it be. */
  async #checkDrafts(): Promise<void> {
    for (const row of this.#d.store.draftsDue(this.#d.now() - this.#d.config.draftFollowUpMs)) {
      this.#d.store.update(row.id, { draftNudged: 1 });
      await this.#d.slack.post(row.channel, row.threadTs, lines.draftFollowUp(`<@${row.requesterId}>`, row.draftLabel));
    }
  }

  /** Checks open PRs now and then, and tells the requester when theirs is merged or closed. */
  async #checkPrs(): Promise<void> {
    const now = this.#d.now();
    for (const row of this.#d.store.openPrRequests()) {
      if (row.prCheckedAt && now - row.prCheckedAt < PR_CHECK_MS) continue;
      const state = await this.#d.prState(row.prUrl!).catch(() => null);
      this.#d.store.update(row.id, { prCheckedAt: now, ...(state ? { prState: state } : {}) });
      if (state === "MERGED") await this.#d.slack.post(row.channel, row.threadTs, lines.prMerged(`<@${row.requesterId}>`, row.prUrl!));
      if (state === "CLOSED") await this.#d.slack.post(row.channel, row.threadTs, lines.prClosed(`<@${row.requesterId}>`, row.prUrl!));
    }
  }

  /** Small grey line under each answer: model, requester (outside DMs) and the T3 thread. */
  #footer(row: RequestRow, view: ThreadView): string {
    const parts = [`${view.model ?? "unknown model"} (${row.tier})`];
    if (row.channelKind !== "dm") parts.push(`for <@${row.requesterId}>`);
    if (view.link) parts.push(`<${view.link}|T3 thread>`);
    return parts.join(" · ");
  }

  /** Uploads agent-produced files, but only ones inside this request's outputs folder. */
  async #uploadMedia(row: RequestRow, result: CookieResult | null): Promise<void> {
    if (!result?.media?.length) return;
    const root = this.outputsDir(row.id);
    if (!existsSync(root)) return;
    const realRoot = realpathSync(root);
    const files: Array<{ path: string; title: string }> = [];
    for (const m of result.media.slice(0, MAX_MEDIA)) {
      const abs = path.resolve(root, m.path);
      if (!existsSync(abs)) continue;
      const real = realpathSync(abs);
      if (!real.startsWith(realRoot + path.sep) || !statSync(real).isFile()) {
        this.#d.log(`skipping media outside outputs folder: ${m.path}`);
        continue;
      }
      files.push({ path: real, title: `${m.kind}: ${path.basename(real)}` });
    }
    if (!files.length) return;
    try {
      await this.#d.slack.upload(row.channel, row.threadTs, files);
    } catch (err) {
      this.#d.log(`media upload failed for ${row.id}`, err);
    }
  }

  async #setStatus(row: RequestRow, text: string): Promise<void> {
    const { slack } = this.#d;
    try {
      if (row.statusMsgTs) await slack.update(row.channel, row.statusMsgTs, text);
      else {
        const ts = await slack.post(row.channel, row.threadTs, text);
        this.#d.store.update(row.id, { statusMsgTs: ts ?? null });
      }
    } catch (err) {
      this.#d.log(`status update failed for ${row.id}`, err);
    }
  }

  async #fail(row: RequestRow, errOrKind: unknown, detail?: string, view?: ThreadView): Promise<void> {
    const isKind = typeof errOrKind === "string" && ["quota", "auth", "network", "timeout", "restart", "agent", "unknown"].includes(errOrKind);
    const raw = isKind ? detail ?? String(errOrKind) : errOrKind instanceof Error ? errOrKind.message : String(errOrKind);
    const kind: FailureKind = isKind ? (errOrKind as FailureKind) : classifyFailure(raw);
    this.#d.store.update(row.id, { status: "failed", error: raw.slice(0, 1000), pendingTurns: 0 });
    await this.#setStatus(row, failureMessage(kind, this.#adminFor(row), this.#d.rand));
    await this.#alertAdmin(row, `${kind}: ${raw}`, view);
    this.#d.log(`request ${row.id} failed (${kind})`, raw);
    await this.pump();
  }

  async #alertAdmin(row: RequestRow, detail: string, view?: ThreadView): Promise<void> {
    // The admin's own requests already show the failure in their thread; no separate DM.
    if (row.requesterId === this.#d.config.adminSlackId) return;
    const link = view?.link ?? row.t3ThreadId ?? "no T3 thread";
    const where = row.permalink ? `<${row.permalink}|Slack thread>` : `channel ${row.channel}`;
    try {
      await this.#d.slack.dm(
        this.#d.config.adminSlackId,
        `🍪💥 Request \`${row.id}\` from <@${row.requesterId}> failed.\n• ${detail.slice(0, 1500)}\n• ${where} · T3: ${link}`,
      );
    } catch (err) {
      this.#d.log("admin alert failed", err);
    }
  }

  /** After a restart: fails runs that never reached T3, keeps polling the rest, refills free slots. */
  async recover(): Promise<void> {
    for (const row of this.#d.store.listByStatus("running")) {
      if (!row.t3ThreadId) await this.#fail(row, "restart", "Bot restarted before the run reached T3.");
    }
    await this.pump();
  }
}

/** The quoted request lines ("> …") of a prompt, i.e. what the person actually wrote. */
function quotedLines(prompt: string): string[] {
  const lines = prompt
    .split("\n")
    .filter((l) => l.startsWith(">"))
    .map((l) => l.replace(/^>\s?/, ""));
  return lines.join("\n").split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
}

function parseChat(json: string | null): Array<{ who: string; text: string }> | undefined {
  if (!json) return undefined;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Splits an inline reply into at most MAX_BUBBLES chat-style messages at "---" lines. */
export function splitBubbles(text: string): string[] {
  const parts = text.split(/\n\s*-{3,}\s*\n/).map((t) => t.trim()).filter(Boolean);
  if (parts.length <= MAX_BUBBLES) return parts.length ? parts : [text];
  return [...parts.slice(0, MAX_BUBBLES - 1), parts.slice(MAX_BUBBLES - 1).join("\n\n")];
}

/** Attachment paths listed in a prompt's "Attached files" section. */
function attachmentPaths(prompt: string): string[] | undefined {
  const i = prompt.indexOf("## Attached files");
  if (i < 0) return undefined;
  const paths = prompt
    .slice(i)
    .split("\n")
    .filter((l) => l.startsWith("- /"))
    .map((l) => l.slice(2).trim());
  return paths.length ? paths : undefined;
}

const STATUS_WORDS =
  /\b(?:where(?:'re| are)? (?:we|you|things|it)(?: at)?|what'?s (?:the )?(?:status|update|eta|progress)|status|update|progress|eta|how (?:long|far|much longer|much time|much more|soon)|how(?:'s| is| are)? (?:it|we|things|this|that|you)(?: going| doing| looking| coming along| getting on)?|any (?:updates?|progress|news|luck)|(?:done|ready|finished) yet|still (?:working|there|on it|going|at it)|almost (?:there|done)|how'?s it going|wyd)\b/i;

/**
 * True when a short follow-up only checks on progress ("where we at?", "any update?"), as opposed
 * to asking for something ("update the footer", "how are signups doing this week?").
 */
export function isStatusQuestion(messages: string[]): boolean {
  const text = messages
    .join(" ")
    .replace(/<@[A-Z0-9]+>/g, " ")
    .replace(/\b(cookieo|cookio|cookie|cook)\b[,:]?/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length > 50 || text.split(" ").length > 8) return false;
  const shortQuestion = text.split(" ").length <= 5 && /\?\s*$/.test(text);
  if (!STATUS_WORDS.test(text) && !shortQuestion) return false;
  // "update the footer text…" is a change request, not a check-in.
  return classifyTierWithReason(text).tier !== "code";
}

/** The run number in a T3 run id ("…:ordinal:5" → 5), or NaN. */
function runOrdinal(runId: string | null | undefined): number {
  const m = /ordinal:(\d+)/.exec(runId ?? "");
  return m ? Number(m[1]) : Number.NaN;
}

/** Carries a PR link and media from earlier undelivered runs onto the latest result. */
function mergeEarlier(result: CookieResult, earlier: Array<{ result: CookieResult | null }>): CookieResult {
  const prUrl = result.prUrl ?? [...earlier].reverse().find((e) => e.result?.prUrl)?.result?.prUrl;
  const media = [...earlier.flatMap((e) => e.result?.media ?? []), ...(result.media ?? [])].filter(
    (m, i, all) => all.findIndex((x) => x.path === m.path) === i,
  );
  return { ...result, ...(prUrl ? { prUrl } : {}), ...(media.length ? { media } : {}) };
}

/** The agent's latest note in the run in progress (or the latest run), without the result block. */
function latestNote(view: ThreadView, baselineRunId: string | null): string | undefined {
  const runId = view.activeRunId ?? view.latestRunId;
  if (!runId || runId === baselineRunId) return undefined;
  const text = view.messages.filter((m) => m.role === "assistant" && m.runId === runId).at(-1)?.text;
  const note = text
    ?.replace(/```json cookie-result[\s\S]*```/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return note || undefined;
}
