// Runs each request as a T3 Code thread and reports back in Slack: starts turns (queueing when
// busy), polls running threads, shows the agent's latest note as a ⏳ line, posts the reply and its
// media, and watches PRs and drafts afterwards. One Slack thread = one request = one T3 thread.
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Config } from "../config.ts";
import { BTW_QUEUE, buildBtwPrompt, buildFollowUpPrompt, buildInitialPrompt, type ChannelKind, type PromptContext, type PromptFile } from "../agent/prompt.ts";
import { RESULT_TAG, parseAgentReply, unfold, withVerdict, type AgentResult } from "../agent/result.ts";
import { DONE_STATUSES, FAILED_STATUSES, type T3Port, type ThreadView } from "../agent/t3.ts";
import { SIGNATURE_REACTION, addStep, clipStep, lines, missedList, renderTimeline } from "../copy/lines.ts";
import { FAILURE_KINDS, classifyFailure, failureMessage, type FailureKind } from "../copy/failures.ts";
import type { RequestRow, Store } from "../store/db.ts";
import { latestTurnUsage, type TurnUsage } from "../agent/usage.ts";
import { chunkText, footerOf } from "../slack/blocks.ts";
import { brand, workspaceData } from "../brand.ts";
import { answerWidget, type Widget } from "../slack/widgets.ts";
import { retryable, slackErrorCode } from "../slack/transport.ts";

export interface SlackPort {
  /** Posts in a thread (or top-level when threadTs is null) and returns the new message's ts.
   * `footer` is shown as small grey text. */
  post(channel: string, threadTs: string | null, text: string, opts?: { broadcast?: boolean; footer?: string; widget?: Widget }): Promise<string | undefined>;
  /** Without `widget`, buttons on the message are removed. */
  update(channel: string, ts: string, text: string, widget?: Widget): Promise<void>;
  remove(channel: string, ts: string): Promise<void>;
  upload(channel: string, threadTs: string, files: Array<{ path: string; title: string }>): Promise<void>;
  /** Adds an emoji reaction (SIGNATURE_REACTION for the bot's own). */
  react?(channel: string, ts: string, name: string): Promise<void>;
  /** Asks the owner for a private value through the relay's Slack form (relay mode only). */
  askSecret?(channel: string, threadTs: string, label: string, requestId: string): Promise<void>;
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
  /** Messages the owner forwarded or linked, credited and quoted (see PromptContext.linked). */
  linked?: string[];
  /** What the request is listed as (its T3 thread's title, the Home tab); its messages by default. */
  requestText?: string;
  /** True when the request came as top-level messages rather than in a thread. */
  topLevel?: boolean;
  /** The requester was the only person in the channel (bots aside): replies follow the DM rules. */
  solo?: boolean;
  /** The conversation before the request, oldest first. */
  transcript?: Array<{ who: string; text: string }>;
  /** The transcript is cut short or couldn't be read (see PromptContext). */
  history?: "partial" | "unavailable";
  /** Downloaded files: the owner's own, and others' with who posted them (see PromptFile). */
  attachments?: PromptFile[];
  /** A ready-made first prompt (Jira jobs), built once the request id and outputs folder exist. */
  prompt?: (ctx: PromptContext) => string;
  /** Jira jobs: the ticket, the kind of job, and the `jira` CLI profile (site) it's on. */
  jiraKey?: string;
  jiraMode?: string;
  jiraProfile?: string;
  /** The owner's attachments that didn't come through, already listed ("`a.pdf` (over 50 MB)"). */
  missed?: string;
  /** Called as soon as the request exists, before its turn starts (GitHub ties its origin to it). */
  onCreated?: (row: RequestRow) => void;
}

/**
 * What afterReply gets. `media` are the uploaded files. `auto`: a turn nobody typed (GitHub fixing
 * review comments or CI). `quiet`: an automatic turn whose reply wasn't posted (it goes on the PR
 * card instead); one that failed or needs the owner is posted. `runId`: the T3 run whose end this
 * is (none when the turn was stopped or failed without one). If the worker stops before the turn's
 * end is saved, the same run is handed over again after a restart.
 */
export interface AfterReplyInfo {
  reply: string;
  result: AgentResult | null;
  media: string[];
  prOpened: boolean;
  quiet: boolean;
  auto: boolean;
  runId?: string | null;
}

/**
 * Optional extras run around each conversation (GitHub support and Jira use them; see
 * docs/GITHUB.md and docs/JIRA.md). A hook that throws is logged and never stops the Slack reply.
 */
export interface SupervisorHooks {
  /** Standing lines added to every prompt of this conversation (Jira's ticket rules). */
  notes?(row: RequestRow): string[] | undefined;
  /** After a turn's reply was posted in Slack (or held back, when `quiet`). */
  afterReply?(row: RequestRow, info: AfterReplyInfo): Promise<void>;
  /** A conversation's PR was merged or closed. */
  prChanged?(row: RequestRow, state: "MERGED" | "CLOSED"): Promise<void>;
  /**
   * True while an automatic turn runs (GitHub fixing AI review comments or CI): no status line, and
   * its reply isn't posted unless it failed or needs the owner.
   */
  isQuiet?(requestId: string): boolean;
  /**
   * The owner wrote in the thread: whatever runs next answers them, so it isn't quiet any more.
   * `said` is their Slack message, when it may be copied elsewhere (not a private-form value).
   */
  ownerJoined?(requestId: string, said?: string[]): void;
  /**
   * True when the integration posted its own answer form for this turn's questions (GitHub's
   * ✍️ Answer, which copies the answer to the PR), so the plain waiting notice isn't posted too.
   */
  asksOwn?(row: RequestRow): boolean;
  /** The agent opened a PR. True when the hook announced it (the PR card), so the plain message isn't needed. */
  announcePr?(row: RequestRow, prUrl: string): Promise<boolean>;
  /** True while a turn nobody typed runs (GitHub fixing review comments or CI): afterReply's `auto`. */
  isAuto?(requestId: string): boolean;
  /**
   * A quiet turn that failed or needs the owner is posted. This can replace what's posted (a link
   * instead of text from a private repo, in a channel); undefined keeps the reply.
   */
  slackReplacement?(requestId: string, failed: boolean): string | undefined;
  /**
   * The turn's progress steps so far (maybe none yet; quiet turns too), on every poll: GitHub shows
   * them in its "working on it" comment, throttling as it likes.
   */
  progress?(row: RequestRow, info: { steps: readonly string[]; elapsedMs: number }): Promise<void>;
  /** The turn ended without a reply: the owner stopped it, or it failed (any turn, not just quiet ones). */
  ended?(row: RequestRow, how: "stopped" | "failed"): Promise<void>;
}

/**
 * Several integrations' hooks as one (GitHub and Jira): every notes, afterReply, prChanged and
 * ownerJoined runs; a turn is quiet if any says so; the first integration that announces a PR wins.
 */
export function combineHooks(...all: SupervisorHooks[]): SupervisorHooks {
  return {
    notes: (row) => {
      const out = all.flatMap((h) => h.notes?.(row) ?? []);
      return out.length ? out : undefined;
    },
    prChanged: async (row, state) => {
      for (const h of all) await h.prChanged?.(row, state);
    },
    afterReply: async (row, info) => {
      for (const h of all) await h.afterReply?.(row, info);
    },
    progress: async (row, info) => {
      for (const h of all) await h.progress?.(row, info);
    },
    ended: async (row, how) => {
      for (const h of all) await h.ended?.(row, how);
    },
    isQuiet: (id) => all.some((h) => h.isQuiet?.(id) ?? false),
    isAuto: (id) => all.some((h) => h.isAuto?.(id) ?? false),
    asksOwn: (row) => all.some((h) => h.asksOwn?.(row) ?? false),
    slackReplacement: (id, failed) => {
      for (const h of all) {
        const r = h.slackReplacement?.(id, failed);
        if (r !== undefined) return r;
      }
      return undefined;
    },
    ownerJoined: (id, said) => all.forEach((h) => h.ownerJoined?.(id, said)),
    announcePr: async (row, url) => {
      for (const h of all) if (await h.announcePr?.(row, url)) return true;
      return false;
    },
  };
}

/** Short answers to top-level messages in DMs go inline instead of into a thread. */
const INLINE_MAX_CHARS = 700;

export interface SupervisorDeps {
  config: Pick<
    Config,
    "botName" | "workspace" | "agent" | "maxConcurrentRuns" | "heartbeatMs" | "longRunNoticeMs" | "statusDelayMs" | "draftFollowUpMs" | "relayUrl"
  >;
  store: Store;
  t3: T3Port;
  slack: SlackPort;
  /** Token usage for the latest turn (defaults to reading the agents' session logs). */
  usage?: (provider: string | undefined, requestId: string, sinceMs: number) => TurnUsage | null;
  /** A PR's state (OPEN, MERGED, CLOSED), for follow-ups. Null when unknown. */
  prState?: (prUrl: string) => Promise<string | null>;
  /** Pause between paced reply bubbles. */
  sleep?: (ms: number) => Promise<void>;
  /** True while the agent is compacting its context (see T3Activity). */
  compacting?: (threadId: string) => Promise<boolean>;
  /** The label of a private-detail card (T3 request_secret) the agent is waiting on, or null. */
  waitingSecret?: (threadId: string) => Promise<string | null>;
  /** True when the relay offers the private-value form (told in its hello). */
  secretForm?: () => boolean;
  /** True when the relay renders buttons (src/slack/widgets.ts): the status line gets Stop and Open in T3. */
  widgets?: () => boolean;
  /** True when the relay knows the Retry button (protocol 2+); an older one would refuse the post. */
  retryButton?: () => boolean;
  /** True when the relay knows ✍️ Answer, ✅ Done and the follow-up buttons (protocol 7+). */
  waitButtons?: () => boolean;
  /** The integrations' part in turns (GitHub, Jira; none when they're off). */
  hooks?: SupervisorHooks;
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}

const MAX_POLL_FAILURES = 5;
/**
 * T3 Code out of reach (signed out, restarting, the network) doesn't mean the agent stopped: its
 * run usually carries on. Such a request keeps being followed this many polls (~30 min at the
 * default 10 s) before it fails; the owner is told after MAX_POLL_FAILURES.
 */
const MAX_POLL_FAILURES_OUT_OF_REACH = 180;
/** Poll errors that mean T3 Code is out of reach for now, not that the run went wrong. */
const OUT_OF_REACH: ReadonlySet<FailureKind> = new Set(["auth", "network", "timeout"]);
/** How often to check open PRs for merges. */
const PR_CHECK_MS = 5 * 60_000;
const MAX_BUBBLES = 3;
/** A turn that ended without the result block: nudge it after this long idle, at most MAX_NUDGES times. */
const NUDGE_AFTER_MS = 2 * 60_000;
const MAX_NUDGES = 2;
/** A counted follow-up turn that never started after this long idle was folded into an earlier run. */
const ABSORBED_AFTER_MS = 90_000;
const NUDGE_PROMPT = [
  `Your last turn ended without the ${RESULT_TAG} block, so the request isn't finished yet.`,
  "Check on anything still running (tests, builds, CI), wait for it in the foreground, finish the task,",
  `and end your final message with the ${RESULT_TAG} block.`,
].join(" ");
const MAX_MEDIA = 10;
/**
 * A reply longer than this is posted as several messages, broken at paragraphs or lines. 12,000
 * characters is comfortably under every limit a message meets on the way: the relay refuses text
 * over 39,000 (src/relay/policy.ts), Slack over 40,000 (`msg_too_long`), and a message shows at
 * most 49 section blocks of up to ~2,900 characters each (withFooter in src/slack/blocks.ts), so
 * text past roughly 70,000 can be dropped silently; a 12,000-character part needs only 5 to 10 of
 * them, even when breaks fall early. It also leaves room for masking to lengthen the text.
 */
const REPLY_PART_CHARS = 12_000;

/** A finished run's end of turn, so far: what an earlier try already did (see Supervisor.#replied). */
interface TurnEnd {
  runId: string | null;
  /** How many reply messages are posted. */
  posted: number;
  /** The first one's ts (an inline answer's replies continue the conversation under it). */
  firstTs?: string;
  /** The request's turn count and PR before the first try, so a retry counts the turn once and still sees a PR it opened as new. */
  turns: number;
  prUrl: string | null;
  /** Steps after the reply that are done, so a retry doesn't repeat them. */
  done: Set<"metrics" | "media" | "secret" | "pr">;
  /** The uploaded files, for afterReply on a retry. */
  media: string[];
  /** What announcePr answered (the hook runs once: a second call would post a second PR card). */
  card?: boolean;
}

export class Supervisor {
  readonly #d: Required<Omit<SupervisorDeps, "config">> & { config: SupervisorDeps["config"] };
  /** Follow-up titles by `<request>:<turn>:<n>` (see followUpTitle). */
  readonly #followUps = new Map<string, string>();
  /** The poll in progress, if any. */
  #ticking: Promise<void> | null = null;
  /** Each running request's T3 thread link, for the status line's "Open in T3" (seen on each poll). */
  readonly #links = new Map<string, string>();
  /** Requests whose turn is being handed to T3 right now (start or send), settled once it's done. */
  readonly #starting = new Map<string, Promise<void>>();
  /**
   * Requests marked failed or stopped whose end is still being handled (the notice posted, then the
   * hooks run). No automatic turn starts meanwhile: GitHub's afterReply would take it for this one.
   */
  readonly #ending = new Set<string>();
  /**
   * How far a finished run's end of turn got, per request: reply messages posted, and the steps
   * after them (metrics, files, private-value ask, PR notice). A poll that fails part-way (Slack
   * unreachable) finishes the turn again next time and skips what's done, so nothing is posted,
   * uploaded or counted twice. In memory only: after a restart, the end of the turn runs again whole.
   */
  readonly #replied = new Map<string, TurnEnd>();
  /**
   * Requests whose turn is ending right now (#finishTurn), settled once it's done. A stop waits for
   * it, so a turn that ends meanwhile isn't also stopped: the owner gets one or the other.
   */
  readonly #finishing = new Map<string, Promise<void>>();
  /**
   * The prompt an automatic turn (GitHub review or CI) left unsent when it failed, by request. Noted
   * in #fail, the last moment it's known whose turn failed (GitHub forgets the origin of a failed CI
   * turn). Compared by text, so an owner's message folded in since makes it theirs again. In memory
   * only: after a restart such a prompt holds automatic turns until `retry` or the owner writes.
   */
  readonly #autoUnsent = new Map<string, string>();

  constructor(deps: SupervisorDeps) {
    this.#d = {
      compacting: async () => false,
      waitingSecret: async () => null,
      secretForm: () => false,
      widgets: () => false,
      retryButton: () => true,
      waitButtons: () => false,
      hooks: {},
      now: Date.now,
      usage: latestTurnUsage,
      prState: async () => null,
      sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      log: (msg, extra) => console.log(`${brand.tag} ${msg}`, extra ?? ""),
      ...deps,
    };
  }

  outputsDir(requestId: string): string {
    return path.join(workspaceData(this.#d.config.workspace), "runs", requestId);
  }

  #ctx(row: RequestRow, requester: Requester, messages: string[], extra: Partial<PromptContext> = {}): PromptContext {
    return {
      requestId: row.id,
      ownerId: requester.id,
      ownerName: requester.name,
      channelKind: row.channelKind,
      channelName: row.channelName ?? undefined,
      permalink: row.permalink ?? undefined,
      outputsDir: this.outputsDir(row.id),
      messages,
      redacted: !!this.#d.config.relayUrl,
      secretForm: this.#d.secretForm(),
      notes: this.#hookNotes(row),
      ...extra,
    };
  }

  #hookNotes(row: RequestRow): string[] | undefined {
    try {
      return this.#d.hooks.notes?.(row);
    } catch (err) {
      this.#d.log(`notes hook failed for ${row.id}`, err);
      return undefined;
    }
  }

  async #hook(name: string, row: RequestRow, run: () => Promise<void> | undefined): Promise<void> {
    try {
      await run();
    } catch (err) {
      this.#d.log(`${name} hook failed for ${row.id}`, err);
    }
  }

  /**
   * A new conversation: creates the request and queues the run. A status line is only posted if
   * the run turns out to be slow (see statusDelayMs); quick answers arrive on their own.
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
      topLevel: input.topLevel ? 1 : 0,
      solo: input.solo ? 1 : 0,
      jiraKey: input.jiraKey ?? null,
      jiraMode: input.jiraMode ?? null,
      jiraProfile: input.jiraProfile ?? null,
      jiraPost: input.jiraKey ? 1 : 0,
    });
    input.onCreated?.(row);
    mkdirSync(this.outputsDir(id), { recursive: true });
    const ctx = this.#ctx(row, input.requester, input.messages, {
      transcript: input.transcript,
      history: input.history,
      attachments: input.attachments,
      missed: input.missed,
      linked: input.linked,
    });
    const prompt = input.prompt ? input.prompt(ctx) : buildInitialPrompt(ctx);
    row = store.update(id, { pendingPrompt: prompt, lastPrompt: prompt, requestText: input.requestText ?? input.messages.join("\n") });
    await this.#queueNotice(row);
    await this.pump();
    return store.get(id)!;
  }

  /**
   * More messages in an existing request's thread. While the agent works they get a progress line
   * back and go to the agent as its next turn; before it starts they join the waiting prompt.
   * `since` is what others posted in the thread since the bot's last reply.
   */
  async submitFollowUp(
    row: RequestRow,
    requester: Requester,
    messages: string[],
    attachments?: PromptFile[],
    since?: Array<{ who: string; text: string }>,
    /**
     * "github": a /cook comment; "jira": a Jira message (the owner, so it still joins the turn);
     * "secret": a value from the private form (joins too, but is never copied anywhere).
     * "button": a follow-up button's ask to file something: not the owner answering anything.
     */
    source: "slack" | "github" | "jira" | "secret" | "button" = "slack",
    /** A ready-made prompt (Jira messages); also skips the status-question and btw shortcuts. */
    custom?: (ctx: PromptContext) => string,
    /** The owner's attachments that didn't come through, already listed. */
    missed?: string,
    /** Messages the owner forwarded or linked, credited and quoted (see PromptContext.linked). */
    linked?: string[],
  ): Promise<void> {
    const { store, slack, t3 } = this.#d;
    // The turn is still being handed to T3 (e.g. its thread is being created): wait, so this
    // message goes to that same thread instead of starting a second one.
    const starting = this.#starting.get(row.id);
    if (starting) {
      await starting;
      return this.submitFollowUp(store.get(row.id)!, requester, messages, attachments, since, source, custom, missed, linked);
    }
    // The caller's copy may be stale: it read the row, then awaited (e.g. downloading the thread's
    // files) while the request started, stopped or ended. Branch on the row as it is now.
    row = store.get(row.id) ?? row;
    // Only a message that reaches the agent's turn counts as the owner joining it (not a check-in
    // or a side question answered on its own).
    const joined = () => {
      if (source !== "github" && source !== "button") this.#d.hooks.ownerJoined?.(row.id, source === "slack" ? messages : undefined);
    };
    const ctx = this.#ctx(row, requester, messages, { attachments, transcript: since, dmChat: !!row.chatTs, missed, linked });
    const prompt = custom ? custom(ctx) : buildFollowUpPrompt(ctx);
    // Just the owner's own words: no files, nothing missing, no forwarded or linked messages.
    const wordsOnly = !custom && !attachments?.length && !missed && !linked?.length;

    if (row.status === "running" && row.t3ThreadId) {
      // A pure check-in ("how's it going?") gets the progress line and goes no further.
      if (wordsOnly && isStatusQuestion(messages)) {
        await slack.post(row.channel, anchorOf(row), await this.#progressLine(row));
        return;
      }
      // A question while the agent is busy gets a quick answer from a side agent ("btw"); anything
      // that changes the work, or comes with files or linked messages, waits for the busy agent.
      if (wordsOnly && (await this.#btw(row, messages, since))) return;
      const current = store.get(row.id)!;
      if (current.status !== "running") return this.submitFollowUp(current, requester, messages, attachments, since, source, custom, missed, linked);
      joined();
      // Counted before the send, so a poll that ends the current turn meanwhile keeps following it.
      store.update(row.id, { pendingTurns: current.pendingTurns + 1, lastPrompt: prompt, followUpAt: this.#d.now() });
      try {
        await t3.send(row.t3ThreadId, prompt);
      } catch (err) {
        // Kept as the prompt that never reached T3, so `retry` (or the owner's next message) sends it.
        // Not if the owner stopped the request meanwhile: words from before their stop aren't kept for `retry`.
        if (store.get(row.id)?.status !== "running") return;
        store.update(row.id, { pendingPrompt: prompt });
        await this.#fail(store.get(row.id)!, err);
        return;
      }
      await slack.post(row.channel, anchorOf(row), lines.addedToRun);
      return;
    }

    // A prompt that never reached T3 (its turn failed to start) is still the owner's request: it goes
    // along with this message rather than being lost. Not an automatic turn's prompt (GitHub review
    // or CI): its findings come back on their own. Read before joined(), which ends that turn's origin.
    const unsent = row.status === "failed" && row.pendingPrompt && !this.#isAuto(row.id) ? row.pendingPrompt : null;
    joined();
    if (row.status === "queued") {
      // Not started yet: fold the follow-up into the waiting prompt.
      const merged = `${row.pendingPrompt ?? ""}\n\n${prompt}`;
      store.update(row.id, { pendingPrompt: merged, lastPrompt: merged });
      await slack.post(row.channel, anchorOf(row), lines.addedToQueue);
      return;
    }

    // A message instead of a retry after a failure: that failure's Retry goes, so it can't later
    // replay a turn that's long past.
    if (row.failureTs) await this.#retryPressed(row, undefined, undefined, "followUp");
    const next = unsent ? `${unsent}\n\n${prompt}` : prompt;
    const updated = store.update(row.id, {
      status: "queued",
      pendingPrompt: next,
      lastPrompt: next,
      statusMsgTs: null,
      pendingStatus: lines.followUp,
      error: null,
    });
    await this.#queueNotice(updated);
    await this.pump();
  }

  /**
   * Answers a message sent while the agent is busy, from a second agent in its own short T3
   * thread that reads the busy one's conversation. True when it answered; false when the message
   * is for the busy agent (the side agent said QUEUE) or the side agent couldn't run.
   */
  async #btw(row: RequestRow, messages: string[], since?: Array<{ who: string; text: string }>): Promise<boolean> {
    const { t3, slack, config } = this.#d;
    try {
      const main = await t3.show(row.t3ThreadId!, 40);
      const prompt = buildBtwPrompt({ history: main.messages, messages, transcript: since });
      const first = (messages[0] ?? "").replace(/\s+/g, " ").trim();
      const reply = (
        await t3.ask(config.workspace, prompt, {
          title: `${config.botName} btw: ${first}`.slice(0, 80),
          provider: config.agent.provider,
          model: config.agent.model,
        })
      ).trim();
      if (!reply || reply === BTW_QUEUE || reply.startsWith(`${BTW_QUEUE}\n`)) return false;
      await slack.post(row.channel, anchorOf(row), reply, { footer: footerOf(main.model ?? config.agent.model, "quick answer while I keep working") });
      this.#d.log(`btw answered for ${row.id}`);
      return true;
    } catch (err) {
      this.#d.log(`btw failed for ${row.id}; queueing it instead`, err);
      return false;
    }
  }

  /**
   * A turn nobody typed: GitHub support asks the agent to handle review comments or red CI. Only
   * when the conversation is idle (false otherwise; the caller tries again later). No queue notice
   * or status line: the PR card shows it.
   */
  async submitAuto(row: RequestRow, prompt: string): Promise<boolean> {
    const current = this.#d.store.get(row.id);
    // Not while the agent waits on the owner: an automatic turn would replace that question.
    if (!current || current.status === "running" || current.status === "queued" || current.status === "needs_input") return false;
    // Nor while the last turn's end is still being handled (see #ending).
    if (this.#ending.has(row.id)) return false;
    // Nor over the owner's prompt that never reached T3: it would be lost.
    if (this.holdsPrompt(current)) return false;
    this.#d.store.update(row.id, {
      status: "queued",
      pendingPrompt: prompt,
      lastPrompt: prompt,
      statusMsgTs: null,
      pendingStatus: null,
      error: null,
      interimAt: null,
      nudges: 0,
    });
    await this.pump();
    return true;
  }

  /**
   * True when a failed request holds a prompt of the owner's that never reached T3 (a follow-up that
   * couldn't be sent, or a turn that never started): it waits for `retry` or their next message, so
   * no automatic turn may replace it. One an automatic turn left behind doesn't hold: the next
   * automatic turn replaces it. Not asked of isAuto now: GitHub marks its own turn as automatic
   * before asking, so that would always say the prompt is automatic.
   */
  holdsPrompt(row: RequestRow): boolean {
    return row.status === "failed" && !!row.pendingPrompt && row.pendingPrompt !== this.#autoUnsent.get(row.id);
  }

  /** `retry` in a failed thread. */
  async retry(given: RequestRow): Promise<void> {
    const { store, slack } = this.#d;
    let row = store.get(given.id) ?? given;
    if (row.status !== "failed") {
      await slack.post(row.channel, anchorOf(row), lines.nothingToRetry);
      return;
    }
    // A typed `retry` or the Home tab's Retry: the failure message's own button goes too.
    if (row.failureTs) {
      await this.#retryPressed(row);
      row = store.get(row.id) ?? row;
    }
    if (await this.#pickUp(row)) return;
    // A prompt that never reached T3 (it couldn't be sent, or the worker restarted first) is sent
    // as it was; otherwise the agent is asked to pick up where it stopped.
    const prompt =
      row.pendingPrompt ??
      (row.t3ThreadId ? `The previous attempt failed (${row.error ?? "unknown error"}). Please retry the last request from where it stopped.` : row.lastPrompt);
    // An automatic turn (GitHub) is retried quietly too: no queue notice or status line.
    const quiet = this.#isQuiet(row.id);
    const updated = store.update(row.id, {
      status: "queued",
      pendingPrompt: prompt,
      statusMsgTs: null,
      pendingStatus: quiet ? null : lines.retrying,
      error: null,
    });
    if (!quiet) await this.#queueNotice(updated);
    await this.pump();
  }

  /**
   * Retry on a request whose T3 run is still going, or finished with an answer, since its turn
   * began (the bot lost sight of it, e.g. T3 Code was out of reach): follows that run again, with
   * the status line, and sends nothing, so pressing Retry at any time is safe. A message sent
   * now would only queue behind the run, or repeat work that's already done. Also true when T3
   * Code still can't be read (the owner is told; nothing is queued). False when there's nothing
   * to pick up: the caller asks the agent to try again.
   */
  async #pickUp(row: RequestRow): Promise<boolean> {
    const { store, t3 } = this.#d;
    // A prompt that never reached T3 still has to be sent.
    if (!row.t3ThreadId || row.pendingPrompt) return false;
    let view: ThreadView;
    try {
      view = await t3.show(row.t3ThreadId, 30);
    } catch (err) {
      // Still out of reach: say so and queue nothing. A prompt queued now would be sent later on
      // top of a run that may still be going.
      await this.#d.slack.post(row.channel, anchorOf(row), lines.stillOutOfReach).catch(() => {});
      this.#d.log(`retry for ${row.id}: T3 Code still out of reach`, err);
      return true;
    }
    const going = !!view.activeRunId || !(DONE_STATUSES.has(view.status) || FAILED_STATUSES.has(view.status));
    // A null baseline (the turn that made the thread) counts every run as this turn's.
    const isNewRun = !!view.latestRunId && view.latestRunId !== row.baselineRunId;
    const last = view.messages.filter((m) => m.role === "assistant" && m.runId === view.latestRunId).at(-1)?.text ?? "";
    const answered = isNewRun && !!parseAgentReply(last).result;
    if (!going && !answered) return false;
    const now = this.#d.now();
    // A turn under way again: as #startTurn sets one up, but nothing is sent and the turn keeps its
    // start time, so the status line (and its minutes) shows on the next poll.
    store.update(row.id, {
      status: "running",
      error: null,
      pendingTurns: 1,
      pendingPrompt: null,
      pendingStatus: null,
      statusMsgTs: null,
      lastStatusText: null,
      turnStartedAt: row.turnStartedAt ?? now,
      lastHeartbeatAt: now,
      pollFailures: 0,
      waitingNotified: 0,
      interimAt: null,
      nudges: 0,
    });
    this.#d.log(`picked ${row.id} back up: its T3 run ${going ? "is still going" : "finished"}`);
    await this.tick();
    return true;
  }

  /**
   * The owner asked to stop. The bot stops following the request (frees its slot, posts nothing
   * more) and marks it failed so `retry` can pick it up again. It can't interrupt the T3 run
   * itself, so the reply links to the thread where the owner can. `turn`: the turn a Stop button was
   * made for (see onTurnButton); a typed `stop` stops whatever is running.
   */
  async stop(row: RequestRow, turn?: number): Promise<void> {
    const { store, slack } = this.#d;
    // The turn may be ending right now (its reply being posted): wait for that, then act on the row
    // as it is. A turn that just ended has nothing to stop; stopping it too would post "Stopped"
    // after the reply and end it a second time (GitHub would book its review twice).
    // Only then: without one, nothing is awaited before the row is marked below, so a poll can't
    // begin ending the turn in between.
    const finishing = this.#finishing.get(row.id);
    if (finishing) await finishing.catch(() => {});
    row = store.get(row.id) ?? row;
    if (row.status !== "running" && row.status !== "queued") {
      await slack.post(row.channel, anchorOf(row), lines.nothingToStop);
      return;
    }
    // The button's turn ended while this waited, and a follow-up queued behind it runs now: that
    // newer work isn't what the button was for.
    if (turn !== undefined && row.turns !== turn) {
      await slack.post(row.channel, anchorOf(row), lines.staleStop);
      return;
    }
    store.update(row.id, { status: "failed", error: "Stopped by you.", pendingTurns: 0, pendingPrompt: null, pendingStatus: null, statusMsgTs: null });
    this.#ending.add(row.id);
    try {
      await this.#stopped(row);
    } finally {
      this.#ending.delete(row.id);
    }
    await this.pump();
  }

  /** The rest of a stop, once the request is marked stopped (see stop). */
  async #stopped(row: RequestRow): Promise<void> {
    const { store, slack, t3 } = this.#d;
    if (row.statusMsgTs) await slack.remove(row.channel, row.statusMsgTs).catch(() => {});
    const link = row.t3ThreadId ? (await t3.show(row.t3ThreadId, 1).catch(() => null))?.link : undefined;
    // The stop is recorded either way: a notice that can't be posted mustn't skip the hooks below.
    await slack.post(row.channel, anchorOf(row), lines.stopped(link ?? undefined)).catch((err) => this.#d.log(`stop notice failed for ${row.id}`, err));
    this.#d.log(`stopped ${row.id} at the owner's request`);
    await this.#hook("ended", row, () => this.#d.hooks.ended?.(store.get(row.id)!, "stopped"));
    // A turn stopped by the owner ends without a reply: GitHub support undoes what an automatic turn
    // booked, even one the owner joined (no longer quiet). Jira ignores a turn without a result.
    await this.#hook("afterReply", row, () =>
      this.#d.hooks.afterReply?.(store.get(row.id)!, {
        reply: "Stopped by you.",
        result: null,
        media: [],
        prOpened: false,
        quiet: false,
        auto: this.#isAuto(row.id),
      }),
    );
  }

  async #queueNotice(row: RequestRow): Promise<void> {
    if (this.#d.store.countRunning() < this.#d.config.maxConcurrentRuns) return;
    const position = this.#d.store.listByStatus("queued").findIndex((r) => r.id === row.id) + 1;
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
    // A fresh turn: nothing carries over from the last one (nudges, the unfinished mark, the status text).
    row = store.update(row.id, {
      status: "running",
      turnStartedAt: now,
      lastHeartbeatAt: now,
      pollFailures: 0,
      waitingNotified: 0,
      pendingTurns: 1,
      interimAt: null,
      nudges: 0,
      lastStatusText: null,
    });
    const prompt = row.pendingPrompt ?? row.lastPrompt ?? "";
    // The outputs folder may have been cleared since the last turn (`--cleanup`): the prompt names it.
    mkdirSync(this.outputsDir(row.id), { recursive: true });
    let handedOver!: () => void;
    const handover = new Promise<void>((r) => (handedOver = r));
    this.#starting.set(row.id, handover);
    // False once a retry after a stop has started another turn for this request: that one owns the
    // row now, so this (stopped) start must not change it when it comes back late.
    const current = () => this.#starting.get(row.id) === handover;
    const settle = () => {
      if (current()) this.#starting.delete(row.id);
      handedOver();
    };
    try {
      if (row.t3ThreadId) {
        const before = await t3.show(row.t3ThreadId, 1);
        store.update(row.id, { baselineRunId: before.latestRunId });
        await t3.send(row.t3ThreadId, prompt);
      } else {
        await t3.ensureProject(config.workspace);
        const firstLine = (row.requestText ?? "Slack request").split("\n")[0]!;
        const { threadId } = await t3.start(config.workspace, prompt, {
          title: `${config.botName}: ${firstLine}`.slice(0, 80),
          provider: config.agent.provider,
          model: config.agent.model,
        });
        if (current()) store.update(row.id, { t3ThreadId: threadId, baselineRunId: null });
      }
      if (!current()) return settle();
      row = store.update(row.id, { pendingPrompt: null });
      settle();
      // Not if it was stopped (or ended) while T3 started the turn: that end already said so.
      if (waitedInQueue && this.#stillRunning(row.id)) await this.#setStatus(row, lines.dequeued);
      this.#d.log(`started turn for ${row.id}`, { thread: row.t3ThreadId });
    } catch (err) {
      // A stopped start failing after its retry began: the retry's turn isn't this one's to fail.
      if (!current()) return settle();
      // Failed first, then let waiting follow-ups through: they see a failed row, not a running one.
      try {
        await this.#fail(store.get(row.id)!, err);
      } finally {
        settle();
      }
    }
  }

  /** Polls every running request once. Safe to call on an interval. */
  async tick(): Promise<void> {
    if (this.#ticking) return;
    // Never rejects: callers run it as `void supervisor.tick()` on a timer.
    this.#ticking = this.#poll()
      .catch((err) => this.#d.log("poll failed", err))
      .finally(() => {
        this.#ticking = null;
      });
    return this.#ticking;
  }

  /** Resolves once the poll in progress, if any, has finished (for a clean shutdown). */
  async idle(): Promise<void> {
    await this.#ticking;
  }

  async #poll(): Promise<void> {
    for (const row of this.#d.store.listByStatus("running")) {
      try {
        await this.#check(row);
      } catch (err) {
        this.#d.log(`check failed for ${row.id}`, err);
      }
    }
    // Each step on its own: one that fails (e.g. Slack unreachable) is logged and doesn't skip the rest.
    for (const [name, step] of [
      ["cleanup", () => this.#forgetEnded()],
      ["PR check", () => this.#checkPrs()],
      ["draft check", () => this.#checkDrafts()],
      ["queue", () => this.pump()],
    ] as const) {
      try {
        await step();
      } catch (err) {
        this.#d.log(`${name} failed`, err);
      }
    }
  }

  /** Drops what's kept in memory for requests that are no longer queued or running, so it doesn't pile up until a restart. */
  #forgetEnded(): void {
    for (const map of [this.#links, this.#replied]) {
      for (const id of map.keys()) {
        const status = this.#d.store.get(id)?.status;
        if (status !== "running" && status !== "queued") map.delete(id);
      }
    }
    // An automatic turn's unsent prompt matters while its failed request still holds that text (see
    // holdsPrompt); once the request has moved on (sent, replaced, deleted), the mark goes.
    for (const [id, prompt] of this.#autoUnsent) if (this.#d.store.get(id)?.pendingPrompt !== prompt) this.#autoUnsent.delete(id);
  }

  async #check(row: RequestRow): Promise<void> {
    const { store, t3, config } = this.#d;
    const now = this.#d.now();
    // No thread yet means #startTurn is still waiting on `t3 thread start`. Runs orphaned by a
    // restart are handled once, at startup, by recover().
    if (!row.t3ThreadId) return;

    let view: ThreadView;
    try {
      view = await t3.show(row.t3ThreadId, 30);
      if (row.pollFailures) row = store.update(row.id, { pollFailures: 0 });
    } catch (err) {
      const failures = row.pollFailures + 1;
      row = store.update(row.id, { pollFailures: failures });
      const kind = classifyFailure(err instanceof Error ? err.message : String(err));
      if (!OUT_OF_REACH.has(kind)) {
        if (failures >= MAX_POLL_FAILURES) await this.#fail(row, err);
        return;
      }
      // Out of reach: the run is likely still going, so keep following it. Tell the owner once
      // (they may need to act, e.g. sign T3 Code back in); the status line picks up again on the
      // first poll that works.
      if (failures === MAX_POLL_FAILURES) {
        await this.#d.slack
          .post(row.channel, anchorOf(row), `<@${row.requesterId}> ${lines.outOfReach(kind)}`)
          .catch((e) => this.#d.log(`out-of-reach notice failed for ${row.id}`, e));
        this.#d.log(`lost sight of ${row.id} (${kind}); still following it`);
      }
      if (failures >= MAX_POLL_FAILURES_OUT_OF_REACH) await this.#fail(row, err);
      return;
    }
    // A follow-up sent (or a stop) during the show: this view may predate it, so judge it next poll.
    const fresh = store.get(row.id);
    if (fresh?.status !== "running" || fresh.pendingTurns !== row.pendingTurns) return;

    const isNewRun = !!view.latestRunId && view.latestRunId !== row.baselineRunId;
    // A message queued behind the run, then cancelled, can mark the thread cancelled while the run
    // itself is still going: that isn't the end of the turn.
    const otherRunGoing = !!view.activeRunId && view.activeRunId !== view.latestRunId;
    if (isNewRun && !otherRunGoing && (DONE_STATUSES.has(view.status) || FAILED_STATUSES.has(view.status))) {
      const finishing = this.#finishTurn(row, view);
      this.#finishing.set(row.id, finishing);
      try {
        await finishing;
      } finally {
        this.#finishing.delete(row.id);
      }
      // Freed slots are filled only now: a stop waiting on this turn's end mustn't also wait for
      // other requests' starts (each can take minutes).
      await this.pump();
      return;
    }

    // Follow-ups sent while the agent was busy can be folded into one run by T3, so fewer runs
    // arrive than were counted. Agent idle, nothing new for a while: nothing more is coming.
    // The run that took them may have ended with a question or a failure: the request ends that way.
    if (
      !row.interimAt &&
      !isNewRun &&
      !view.activeRunId &&
      (DONE_STATUSES.has(view.status) || FAILED_STATUSES.has(view.status)) &&
      row.turns > 0 &&
      row.baselineRunId === view.latestRunId &&
      row.turnStartedAt &&
      // Counted from the latest follow-up too: T3 may not have registered one sent moments ago.
      now - Math.max(row.turnStartedAt, row.followUpAt ?? 0) >= ABSORBED_AFTER_MS
    ) {
      store.update(row.id, { pendingStatus: null, statusMsgTs: null });
      if (row.statusMsgTs) await this.#d.slack.remove(row.channel, row.statusMsgTs).catch(() => {});
      const textsOf = (runId: string | null | undefined) => view.messages.filter((m) => m.role === "assistant" && m.runId === runId).map((m) => m.text);
      // An empty cancelled run last is a queued message cancelled in T3: the answer came in a run
      // before it (already delivered), so the request ends as that run did, not as a failure (as in
      // #finishTurn).
      const cancelledQueued = !textsOf(view.latestRunId).length && view.status === "cancelled";
      const answerRun = cancelledQueued ? view.messages.filter((m) => m.role === "assistant").at(-1)?.runId : view.latestRunId;
      const texts = textsOf(answerRun);
      const parsed = parseAgentReply(texts.at(-1) ?? "");
      if (!parsed.result && texts.length > 1) {
        // The block was in an earlier message: the reply still opens with its verdict lines.
        parsed.result = parseAgentReply(texts.join("\n\n")).result;
        parsed.reply = withVerdict(parsed.reply, parsed.result);
      }
      await this.#endTurn(
        store.get(row.id)!,
        view,
        FAILED_STATUSES.has(view.status) && !parsed.result && !cancelledQueued,
        parsed.result,
        parsed.reply,
        this.#isQuiet(row.id) && parsed.result?.status !== "needs_input",
      );
      this.#d.log(`closed ${row.id}: queued follow-ups were answered in one run`);
      await this.pump();
      return;
    }

    // An unfinished turn sits idle: nudge it to finish, then hand back to the owner.
    if (row.interimAt && !isNewRun && DONE_STATUSES.has(view.status) && now - row.interimAt >= NUDGE_AFTER_MS) {
      if (row.nudges < MAX_NUDGES) {
        store.update(row.id, { baselineRunId: view.latestRunId, interimAt: now, nudges: row.nudges + 1 });
        await t3.send(row.t3ThreadId!, NUDGE_PROMPT).catch((err) => this.#d.log(`nudge failed for ${row.id}`, err));
        this.#d.log(`nudged ${row.id} (${row.nudges + 1}/${MAX_NUDGES})`);
      } else {
        store.update(row.id, { status: "needs_input", interimAt: null, nudges: 0, pendingTurns: 0, pendingStatus: null });
        await this.#setStatus(row, lines.stalled);
      }
      return;
    }

    if (!row.waitingNotified) {
      // Only a pending approval or question (pendingRequestCount) or a private-detail card needs the
      // person. A thread status of "waiting" doesn't: T3 reports it when a turn has ended but awaited
      // background work (e.g. sub-agents) is still running (threadStatus in T3's
      // OrchestratorMcpService.ts). A private-detail card isn't counted as a pending request by T3,
      // so it's checked separately.
      const secret = view.pendingRequestCount > 0 ? null : await this.#d.waitingSecret(row.t3ThreadId!);
      if (!this.#stillRunning(row.id)) return;
      if (view.pendingRequestCount > 0 || secret) {
        row = store.update(row.id, { waitingNotified: 1, pendingStatus: null });
        // A new message, not a status-line edit: edits don't notify, and the person has to act.
        const who = `<@${row.requesterId}>`;
        const text = secret ? lines.waitingSecret(secret, view.link) : lines.waitingApproval(view.link);
        await this.#d.slack.post(row.channel, anchorOf(row), `${who} ${text}`).catch((err) => {
          this.#d.log(`waiting notice failed for ${row.id}`, err);
          // Slack unreachable for now: tried again next poll. One Slack refuses for good isn't.
          if (!refusedForGood(err)) store.update(row.id, { waitingNotified: 0 });
        });
      }
    }

    // Runs are never stopped automatically: some take hours. Once per turn, after a while, a new
    // message (so it notifies) says it's still going and how to stop it.
    const started = row.turnStartedAt;
    if (started && !this.#isQuiet(row.id) && now - started >= config.longRunNoticeMs && (row.longNoticeAt ?? 0) < started) {
      const before = row.longNoticeAt;
      row = store.update(row.id, { longNoticeAt: now });
      const minutes = Math.round((now - started) / 60_000);
      await this.#d.slack.post(row.channel, anchorOf(row), lines.longRunning(`<@${row.requesterId}>`, minutes)).catch((err) => {
        this.#d.log(`long-run notice failed for ${row.id}`, err);
        // Slack unreachable for now: tried again next poll. One Slack refuses for good isn't.
        if (!refusedForGood(err)) store.update(row.id, { longNoticeAt: before });
      });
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
    if (view.link) this.#links.set(row.id, view.link);
    if (!row.turnStartedAt) return;
    const elapsed = now - row.turnStartedAt;
    // Every new note becomes a step, even when the edit below is throttled, so none are missed.
    const note = latestNote(view, row.baselineRunId);
    const items = note ? this.#recordStep(row, note) : this.#steps(row);
    // GitHub's "working on it" comment, for quiet turns too (a /cook answered in a channel).
    await this.#hook("progress", row, () => this.#d.hooks.progress?.(row, { steps: items, elapsedMs: elapsed }));
    if (this.#isQuiet(row.id)) return;
    // Compacting a long conversation can take a minute or two: say so straight away.
    const compacting = !!row.t3ThreadId && (await this.#d.compacting(row.t3ThreadId));
    // Stopped (or ended) during the awaits above: a status line posted now would never be removed.
    if (!this.#stillRunning(row.id)) return;
    if (compacting) {
      const text = items.length ? renderTimeline(items, undefined, lines.compacting) : lines.compacting;
      if (row.lastStatusText === text) return;
      store.update(row.id, { lastStatusText: text, lastHeartbeatAt: now });
      await this.#setStatus(row, text);
      return;
    }
    if (elapsed < config.statusDelayMs) return;
    const minutes = Math.max(1, Math.round(elapsed / 60_000));
    const text = items.length
      ? renderTimeline(items, elapsed >= 2 * 60_000 ? minutes : undefined)
      : elapsed >= config.heartbeatMs
        ? lines.stillWorking(minutes)
        : (row.pendingStatus ?? null);
    if (!text || text === row.lastStatusText) return;
    // Throttle edits; always allow the first one.
    if (row.statusMsgTs && row.lastHeartbeatAt && now - row.lastHeartbeatAt < 30_000) return;
    store.update(row.id, { lastStatusText: text, lastHeartbeatAt: now });
    await this.#setStatus(row, text);
  }

  async #finishTurn(row: RequestRow, view: ThreadView): Promise<void> {
    const { store, slack, hooks } = this.#d;
    const quietTurn = this.#isQuiet(row.id);
    const autoTurn = this.#isAuto(row.id);
    const runTexts = view.messages.filter((m) => m.role === "assistant" && m.runId === view.latestRunId).map((m) => m.text);
    // The reply is the run's last assistant message; the result block is usually there too,
    // but fall back to searching the whole run in case the agent wrote it earlier.
    let parsed = parseAgentReply(runTexts.at(-1) ?? "");
    // The agent finished when its last message carries the result block, whatever T3 then says
    // about the run (a message queued behind it and then cancelled marks it cancelled).
    let answered = !!parsed.result;
    if (!parsed.result && runTexts.length > 1) {
      parsed.result = parseAgentReply(runTexts.join("\n\n")).result;
      parsed.reply = withVerdict(parsed.reply, parsed.result);
    }

    // Runs that finished between two checks (e.g. queued follow-ups): their replies are delivered
    // too, in order, and their PR link and media carry over to this result.
    let earlier = this.#earlierRuns(row, view);
    // Counted before an empty cancelled run hands its place to the answer before it (below).
    const finishedRuns = earlier.length + 1;
    let remaining = Math.max(0, row.pendingTurns - finishedRuns);
    // A queued message cancelled before it ran leaves an empty cancelled run last: the answer is the
    // run before it.
    if (!runTexts.length && view.status === "cancelled") {
      const i = earlier.findLastIndex((e) => !!e.result);
      if (i >= 0) {
        parsed = earlier[i]!;
        answered = true;
        earlier = earlier.slice(0, i);
      }
    }
    const t3Failed = FAILED_STATUSES.has(view.status) && !answered;
    const result: AgentResult | null = parsed.result ? mergeEarlier(parsed.result, earlier) : null;
    // A Jira test turn tests someone's PR; it never opens one. A PR it names isn't announced or watched.
    // A test turn is a test job's, or one the agent reports as a test (or, saying nothing, gives a verdict).
    if (result && (row.jiraMode === "test" || result.job === "test" || (!result.job && !!result.qa))) delete result.prUrl;
    // What an earlier try at this run's end already did (none for a run seen for the first time).
    const prev = this.#replied.get(row.id);
    const replied: TurnEnd =
      prev?.runId === view.latestRunId ? prev : { runId: view.latestRunId, posted: 0, turns: row.turns, prUrl: row.prUrl, done: new Set(), media: [] };
    this.#replied.set(row.id, replied);
    if (!replied.done.has("metrics")) {
      this.#recordMetrics(row, view, result);
      replied.done.add("metrics");
    }

    if (t3Failed && !parsed.reply) {
      store.update(row.id, { baselineRunId: view.latestRunId });
      await this.#fail(row, `T3 run ${view.status}`);
      return;
    }

    // A turn that ends without a result block isn't finished (e.g. the agent stopped to wait for
    // background tests). Show its note as progress and keep watching; #check nudges it.
    if (!result && !t3Failed) {
      const note = clipStep(parsed.reply.replace(/\s+/g, " ").trim());
      store.update(row.id, { baselineRunId: view.latestRunId, interimAt: this.#d.now() });
      if (note && !quietTurn) await this.#setStatus(store.get(row.id)!, renderTimeline(this.#recordStep(store.get(row.id)!, note)));
      this.#d.log(`turn for ${row.id} ended unfinished; watching`);
      return;
    }
    if (row.interimAt) store.update(row.id, { interimAt: null, nudges: 0 });
    // An automatic turn stays quiet unless it failed or needs the owner: then its reply is posted, tagging them.
    const needsOwner = t3Failed || result?.status === "failed" || result?.status === "needs_input";
    const quiet = quietTurn && !needsOwner;
    this.#d.log(`turn for ${row.id} finished: ${result?.status ?? `T3 run ${view.status}`}${result?.delivery ? ` · ${result.delivery}` : ""}`);

    // In DMs the agent picks "inline" (chat-like, maybe a few short bubbles) or "thread" (one fuller
    // reply). Without a choice, short answers to top-level messages go inline. Anything with a PR or
    // files always goes in the thread, as do channels with other people in them.
    const replacement = quietTurn && needsOwner ? hooks.slackReplacement?.(row.id, t3Failed || result?.status === "failed") : undefined;
    const replyText = `${quietTurn && needsOwner ? `<@${row.requesterId}> ` : ""}${replacement ?? (unfold(parsed.reply) || "_(The agent finished without a reply.)_")}`;
    const inDm = row.channelKind === "dm" || row.channelKind === "group_dm" || !!row.solo;
    let step = 0;
    // Posts one reply message, unless an earlier try at this turn already did. A post that may work
    // later (Slack unreachable) throws, so the next poll tries again. One Slack refuses for good is
    // skipped, so the turn still ends and its hooks run. That refusal isn't about length (long
    // replies are split up-front, see REPLY_PART_CHARS) but e.g. an archived channel, where a
    // shorter copy would be refused too.
    const say = async (threadTs: string | null, text: string, opts: { footer?: string } = {}): Promise<string | undefined> => {
      if (step++ < replied.posted) return undefined;
      let ts: string | undefined;
      try {
        ts = await slack.post(row.channel, threadTs, text, opts);
      } catch (err) {
        if (!refusedForGood(err)) throw err;
        this.#d.log(`reply refused for ${row.id}; skipping it`, err);
      }
      replied.posted = step;
      return ts;
    };
    // Only earlier runs that answered (they have a result block). A run without one ended
    // unfinished, e.g. to wait for background tests: its text was a progress note, not a reply.
    if (!quiet) for (const e of earlier) if (e.reply && e.result) for (const part of splitLong(unfold(e.reply))) await say(anchorOf(row), part);
    // A DM conversation answers each top-level message like a new one; otherwise only the first turn
    // of a top-level request can go inline (later turns are thread replies). The turn count from
    // before this run's first try, so a retry posts to the same place.
    const firstOrChat = row.chatTs ? true : replied.turns === 0 && remaining === 0 && !earlier.length;
    const canInline = inDm && !!row.topLevel && firstOrChat && !result?.prUrl && !result?.media?.length;
    const inline = canInline && (result?.delivery === "inline" || (!result?.delivery && replyText.length <= INLINE_MAX_CHARS));

    // Post the answer as new message(s) (Slack doesn't notify on edits), then remove the status
    // message, which has done its job. If it can't be deleted, shrink it to a short "done" line.
    // A long answer (or bubble: the agent may pick inline for a long one) goes as several messages.
    const bubbles = quiet ? [] : (inline ? splitBubbles(replyText) : [replyText]).flatMap(splitLong);
    for (const [i, text] of bubbles.entries()) {
      // Inline bubbles are paced like someone typing; the parts of a thread reply follow at once.
      if (i > 0 && inline) await this.#d.sleep(Math.min(2500, 600 + text.length * 15));
      const last = i === bubbles.length - 1;
      const ts = await say(inline ? null : anchorOf(row), text, last ? { footer: this.#footer(view) } : {});
      // Kept with the record, so it survives a retry that skips the bubbles already posted.
      replied.firstTs ??= ts;
    }
    if (inline && replied.firstTs) store.update(row.id, { aliasTs: replied.firstTs });
    if (row.statusMsgTs) {
      try {
        await slack.remove(row.channel, row.statusMsgTs);
      } catch {
        const minutes = Math.max(1, Math.round((this.#d.now() - (row.turnStartedAt ?? this.#d.now())) / 60_000));
        await this.#setStatus(row, lines.done(minutes), { ended: true });
      }
    }
    row = store.update(row.id, {
      statusMsgTs: null,
      pendingStatus: null,
      lastStatusText: null,
      turns: replied.turns + 1,
      replySummary: (result?.summary ?? parsed.reply).replace(/\s+/g, " ").slice(0, 300) || null,
      ...(result?.prUrl && result.prUrl !== row.prUrl ? { prUrl: result.prUrl, prState: "OPEN", prCheckedAt: this.#d.now() } : {}),
      // A shared draft (no PR yet) gets one follow-up later if nobody finalizes it. The wait counts
      // from the latest reply in the thread, so a conversation that moved on isn't nudged mid-way.
      ...(result?.draft && !result.prUrl
        ? { draftAt: this.#d.now(), draftNudged: 0, draftLabel: [result.repo, result.branch].filter(Boolean).join(" · ") || null }
        : result?.prUrl
          ? { draftAt: null }
          : row.draftAt
            ? { draftAt: this.#d.now() }
            : {}),
    });

    // The steps below run once per run: a later one that throws makes the next poll finish the turn
    // again, and what's in `replied.done` is skipped then.
    if (!replied.done.has("media")) {
      replied.media = quiet ? [] : await this.#uploadMedia(row, result);
      replied.done.add("media");
    }
    const media = replied.media;
    // A message after the reply. One that may work later (Slack unreachable) throws, so the next
    // poll tries again; one Slack refuses for good (an archived channel) is skipped, so the turn ends.
    const notice = async (text: string, opts: { broadcast?: boolean } = {}): Promise<void> => {
      try {
        await slack.post(row.channel, anchorOf(row), text, opts);
      } catch (err) {
        if (!refusedForGood(err)) throw err;
        this.#d.log(`notice refused for ${row.id}; skipping it`, err);
      }
    };

    // The agent needs a private value: the relay posts a button that opens a private form.
    if (result?.secret && this.#d.secretForm() && slack.askSecret && !replied.done.has("secret")) {
      await slack.askSecret(row.channel, anchorOf(row), result.secret.label, row.id).catch(async (err) => {
        this.#d.log(`private-value ask failed for ${row.id}`, err);
        await notice(lines.secretAskFailed);
      });
      replied.done.add("secret");
    }

    // Announce a PR once, when it's first opened. Later turns on the same PR just reply. Compared
    // with the PR from before this run's first try: the row already has it if a try got past saving it.
    const prOpened = !!result?.prUrl && result.prUrl !== replied.prUrl;
    if (prOpened && !replied.done.has("pr")) {
      // Asked once (GitHub posts a PR card): if only the plain message below failed, a retry posts just that.
      replied.card ??= (await hooks.announcePr?.(store.get(row.id)!, result!.prUrl!).catch(() => false)) ?? false;
      if (!replied.card) await notice(lines.prOpened(`<@${row.requesterId}>`, result!.prUrl!), { broadcast: row.channelKind !== "dm" });
      replied.done.add("pr");
    }

    // The turn already ended another way while this reply was being posted: a follow-up that couldn't
    // be sent failed the request (and ran the hooks). That end stands: no second one over it.
    if (store.get(row.id)!.status !== "running") return;
    await this.#hook("afterReply", row, () =>
      hooks.afterReply?.(store.get(row.id)!, { reply: parsed.reply, result, media, prOpened, quiet, auto: autoTurn, runId: view.latestRunId }),
    );

    // Re-read: a follow-up may have been sent to T3 while this reply was being posted, or failed to
    // send during the hook above (as just before it).
    const latest = store.get(row.id)!;
    if (latest.status !== "running") return;
    remaining = Math.max(0, latest.pendingTurns - finishedRuns);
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

    await this.#endTurn(row, view, t3Failed, result, parsed.reply, quiet);
  }

  /**
   * The turn is over: the request ends as its last run did (failed, waiting on the owner, or done).
   * Also used when T3 folded queued follow-ups into that run, so fewer runs came than were counted.
   */
  async #endTurn(row: RequestRow, view: ThreadView, t3Failed: boolean, result: AgentResult | null, reply: string, quiet: boolean): Promise<void> {
    const failed = t3Failed || result?.status === "failed";
    this.#d.store.update(row.id, {
      status: failed ? "failed" : result?.status === "needs_input" ? "needs_input" : "done",
      baselineRunId: view.latestRunId,
      pendingTurns: 0,
      error: failed ? (result?.summary ?? `T3 run ${view.status}`) : null,
    });
    // Tags the owner: a failure needs them to act, and Slack only notifies on a mention.
    if (failed) await this.#postFailure(row, t3Failed ? turnFailureKind(reply) : "agent");
    else await this.#afterTurn(this.#d.store.get(row.id)!, result, quiet);
  }

  /**
   * A follow-up's title, as posted, so its message can still say it once a button is pressed. Kept
   * in memory (the newest 500): after a worker restart a pressed follow-up shows its number only.
   */
  followUpTitle(id: string, turn: number, n: number): string | undefined {
    return this.#followUps.get(`${id}:${turn}:${n}`);
  }

  /**
   * After a turn that didn't fail: when it ends waiting for the owner, a notice that tags them, with
   * ✍️ Answer (the agent's questions as a form) and ✅ Done; and one message per follow-up the agent
   * named, with File an issue / File a Jira ticket / Dismiss. Buttons only where the relay knows
   * them (protocol 7). Jira posts its own answer form, and GitHub does for a /cook turn's questions.
   * A post that fails is logged and left: the reply itself is already in the thread.
   */
  async #afterTurn(row: RequestRow, result: AgentResult | null, quiet: boolean): Promise<void> {
    if (quiet || !this.#d.widgets() || !this.#d.waitButtons()) return;
    const { slack, hooks } = this.#d;
    const post = (text: string, widget: Widget) =>
      slack.post(row.channel, anchorOf(row), text, { widget }).catch((err) => this.#d.log(`couldn't post buttons on ${row.id}`, err));
    // Jira posts its own answer form; a /cook turn's questions get GitHub's.
    if (row.status === "needs_input" && !row.jiraKey && !hooks.asksOwn?.(row)) {
      const answer = answerWidget("run_answer", waitRef("answer", row), lines.answerIntro, result?.questions ?? [], result?.options ?? []);
      answer.buttons![0]!.label = lines.answerButton;
      answer.buttons!.push({ action: "run_done", label: lines.doneButton, ref: waitRef("done", row), confirm: lines.doneConfirm });
      await post(lines.waitingForYou(`<@${row.requesterId}>`), answer);
    }
    for (const [i, f] of (result?.followUps ?? []).slice(0, 5).entries()) {
      const ref = (where: string) => `fu:${row.id}:${row.turns}:${i + 1}:${where}`;
      this.#followUps.set(`${row.id}:${row.turns}:${i + 1}`, f.title);
      if (this.#followUps.size > 500) this.#followUps.delete(this.#followUps.keys().next().value!);
      await post(lines.followUpItem(i + 1, f.title), {
        buttons: [
          { action: "run_followup", label: lines.fileIssueButton, ref: ref("issue") },
          { action: "run_followup", label: lines.fileJiraButton, ref: ref("jira") },
          { action: "run_followup", label: lines.dismissButton, ref: ref("dismiss") },
        ],
      });
    }
  }

  /** Assistant replies of runs after the baseline other than the latest, oldest first. */
  #earlierRuns(row: RequestRow, view: ThreadView): Array<{ reply: string; result: AgentResult | null }> {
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
        if (!p.result && texts.length > 1) {
          p.result = parseAgentReply(texts.join("\n\n")).result;
          p.reply = withVerdict(p.reply, p.result);
        }
        return p;
      });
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
      if (row.t3ThreadId) latest = latestNote(await this.#d.t3.show(row.t3ThreadId, 20), row.baselineRunId) ?? "";
    } catch {
      // progress is best-effort
    }
    return lines.progress(minutes, latest);
  }

  /** One metrics row per finished turn: model, tokens, duration, PR. */
  #recordMetrics(row: RequestRow, view: ThreadView, result: AgentResult | null): void {
    try {
      const usage = this.#d.usage(view.providerInstanceId, row.id, (row.turnStartedAt ?? row.createdAt) - 60_000);
      this.#d.store.recordTurn({
        requestId: row.id,
        turn: row.turns + 1,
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

  /** One follow-up on a draft that's been sitting unfinalized, then the bot leaves it be. */
  async #checkDrafts(): Promise<void> {
    for (const row of this.#d.store.draftsDue(this.#d.now() - this.#d.config.draftFollowUpMs)) {
      // Marked once it's posted, so a post that fails for now (the relay is offline) is tried again
      // on the next poll. One Slack refuses for good (an archived channel) isn't tried again.
      try {
        await this.#d.slack.post(row.channel, anchorOf(row), lines.draftFollowUp(`<@${row.requesterId}>`, row.draftLabel));
        this.#d.store.update(row.id, { draftNudged: 1 });
      } catch (err) {
        this.#d.log(`draft follow-up failed for ${row.id}`, err);
        if (!retryable(err)) this.#d.store.update(row.id, { draftNudged: 1 });
      }
    }
  }

  /** Checks open PRs now and then, and tells the owner when theirs is merged or closed. */
  async #checkPrs(): Promise<void> {
    const now = this.#d.now();
    for (const row of this.#d.store.openPrRequests()) {
      if (row.prCheckedAt && now - row.prCheckedAt < PR_CHECK_MS) continue;
      const state = await this.#d.prState(row.prUrl!).catch(() => null);
      const ended = state === "MERGED" || state === "CLOSED";
      // A merge or close is recorded once the owner has been told, so a post that fails for now (the
      // relay is offline) is tried again. One Slack refuses for good doesn't hold up the record (or
      // Jira's merge move, which hangs off it).
      this.#d.store.update(row.id, { prCheckedAt: now, ...(state && !ended ? { prState: state } : {}) });
      if (!ended) continue;
      try {
        const text = state === "MERGED" ? lines.prMerged(`<@${row.requesterId}>`, row.prUrl!) : lines.prClosed(`<@${row.requesterId}>`, row.prUrl!);
        await this.#d.slack.post(row.channel, anchorOf(row), text);
      } catch (err) {
        this.#d.log(`PR ${state.toLowerCase()} notice failed for ${row.id}`, err);
        if (retryable(err)) continue;
      }
      this.#d.store.update(row.id, { prState: state });
      // A good moment: the bot's own emoji on the message that started it all.
      if (state === "MERGED") await this.#d.slack.react?.(row.channel, row.threadTs, SIGNATURE_REACTION).catch(() => {});
      await this.#hook("prChanged", row, () => this.#d.hooks.prChanged?.(this.#d.store.get(row.id)!, state));
    }
  }

  /** Small grey line under each answer: the model and the T3 thread. (The relay adds whose worker it is.) */
  #footer(view: ThreadView): string {
    return footerOf(view.model ?? "unknown model", view.link ? `<${view.link}|T3 thread>` : undefined);
  }

  /** Uploads agent-produced files, but only ones inside this request's outputs folder. */
  async #uploadMedia(row: RequestRow, result: AgentResult | null): Promise<string[]> {
    if (!result?.media?.length) return [];
    const root = this.outputsDir(row.id);
    if (!existsSync(root)) return [];
    const realRoot = realpathSync(root);
    const files: Array<{ path: string; title: string }> = [];
    // Files the agent named that won't be posted, with why: the owner is told, rather than left
    // wondering why the reply mentions a screenshot that isn't there.
    const missed: Array<{ name: string; reason: string }> = [];
    for (const [i, m] of result.media.entries()) {
      const name = path.basename(m.path);
      if (i >= MAX_MEDIA) {
        missed.push({ name, reason: `only ${MAX_MEDIA} files per reply` });
        continue;
      }
      const abs = path.resolve(root, m.path);
      if (!existsSync(abs)) {
        missed.push({ name, reason: "not found" });
        continue;
      }
      const real = realpathSync(abs);
      if (!real.startsWith(realRoot + path.sep) || !statSync(real).isFile()) {
        this.#d.log(`skipping media outside outputs folder: ${m.path}`);
        missed.push({ name, reason: "outside the outputs folder" });
        continue;
      }
      files.push({ path: real, title: `${m.kind}: ${path.basename(real)}` });
    }
    if (files.length) {
      try {
        await this.#d.slack.upload(row.channel, anchorOf(row), files);
      } catch (err) {
        this.#d.log(`media upload failed for ${row.id}`, err);
        // Still returned below: Jira attaches them to the ticket on its own.
        missed.push(...files.map((f) => ({ name: path.basename(f.path), reason: "the upload failed" })));
      }
    }
    if (missed.length) {
      await this.#d.slack
        .post(row.channel, anchorOf(row), lines.mediaMissed(missedList(missed)))
        .catch((err) => this.#d.log(`missed-media note failed for ${row.id}`, err));
    }
    return files.map((f) => f.path);
  }

  #isAuto(requestId: string): boolean {
    try {
      return this.#d.hooks.isAuto?.(requestId) ?? false;
    } catch {
      return false;
    }
  }

  #isQuiet(requestId: string): boolean {
    try {
      return this.#d.hooks.isQuiet?.(requestId) ?? false;
    } catch {
      return false;
    }
  }

  /** This turn's progress steps (empty when the turn has none yet, or they're from an earlier turn). */
  #steps(row: RequestRow): string[] {
    try {
      const saved = row.steps ? (JSON.parse(row.steps) as { turn?: number; items?: string[] }) : null;
      return saved && saved.turn === row.turnStartedAt && Array.isArray(saved.items) ? saved.items : [];
    } catch {
      return [];
    }
  }

  /** Adds a note to this turn's timeline (merging rewordings) and returns the steps. */
  #recordStep(row: RequestRow, note: string): string[] {
    const before = this.#steps(row);
    const items = addStep(before, note);
    if (items.length !== before.length || items.at(-1) !== before.at(-1)) {
      this.#d.store.update(row.id, { steps: JSON.stringify({ turn: row.turnStartedAt, items }) });
    }
    return items;
  }

  /** `ended`: the turn is over (the row may still say running), so the line loses its buttons. */
  /** Still running now (re-read): checked after an await, before posting about the run. */
  #stillRunning(id: string): boolean {
    return this.#d.store.get(id)?.status === "running";
  }

  async #setStatus(row: RequestRow, text: string, opts: { ended?: boolean } = {}): Promise<void> {
    const { slack } = this.#d;
    if (opts.ended) this.#links.delete(row.id);
    const widget = opts.ended ? undefined : this.#statusWidget(row);
    try {
      if (row.statusMsgTs) await slack.update(row.channel, row.statusMsgTs, text, widget);
      else {
        const ts = await slack.post(row.channel, anchorOf(row), text, widget ? { widget } : {});
        this.#d.store.update(row.id, { statusMsgTs: ts ?? null });
      }
    } catch (err) {
      this.#d.log(`status update failed for ${row.id}`, err);
    }
  }

  /**
   * Stop (asks first), and the T3 thread to watch or steer the run, while the request is queued or
   * running. None once it has ended (the line then says so), or when the relay has no buttons.
   */
  #statusWidget(row: RequestRow): Widget | undefined {
    const status = this.#d.store.get(row.id)?.status ?? row.status;
    if (!this.#d.widgets() || (status !== "running" && status !== "queued")) {
      if (status !== "running" && status !== "queued") this.#links.delete(row.id);
      return undefined;
    }
    const link = this.#links.get(row.id);
    return {
      // Bound to this turn (finished turns so far): a Stop left on screen from an earlier turn, or
      // its confirm dialog left open, can't stop newer work in the same conversation.
      buttons: [{ action: "run_stop", label: lines.stopButton, ref: turnRef("run", row), confirm: lines.stopConfirm }],
      ...(link && /^https:\/\//.test(link) ? { links: [{ label: lines.openInT3, url: link }] } : {}),
    };
  }

  /** A Retry button on a failure message, bound to the turn that failed (none without buttons). */
  #retryWidget(row: RequestRow, kind: FailureKind): { widget: Widget } | {} {
    if (!this.#d.widgets() || !this.#d.retryButton()) return {};
    return { widget: { buttons: [{ action: "run_retry", label: lines.retryButton, ref: turnRef("retry", row, kind) }] } };
  }

  /**
   * Posts a failure with its Retry, tagging the owner (an edit wouldn't notify them), and notes the
   * message so a retry from anywhere can take its button off (#retryPressed).
   */
  async #postFailure(row: RequestRow, kind: FailureKind): Promise<void> {
    const ts = await this.#d.slack.post(
      row.channel,
      anchorOf(row),
      `<@${row.requesterId}> ${failureMessage(kind)}`,
      this.#retryWidget(this.#d.store.get(row.id)!, kind),
    );
    if (ts) this.#d.store.update(row.id, { failureTs: ts, failureKind: kind });
  }

  /**
   * A retry is under way (or, `why: "followUp"`, the owner wrote instead): the failure message loses
   * its Retry button, keeping the reason, so it shows at once and can't be pressed again. `ts`: the message to rewrite (a pressed button's
   * own), else the one noted when the failure was posted.
   */
  async #retryPressed(row: RequestRow, ts?: string, failure?: string | null, why: "retry" | "followUp" = "retry"): Promise<void> {
    const target = ts ?? row.failureTs;
    if (!target) return;
    if (target === row.failureTs) this.#d.store.update(row.id, { failureTs: null, failureKind: null });
    const kind = failure ?? (target === row.failureTs ? row.failureKind : null);
    const reason = kind && (FAILURE_KINDS as readonly string[]).includes(kind) ? failureMessage(kind as FailureKind) : null;
    await this.#d.slack
      .update(row.channel, target, why === "retry" ? lines.retryPressed(reason) : lines.retryPassed(reason))
      .catch((err) => this.#d.log(`couldn't mark the Retry on ${row.id} as pressed`, err));
  }

  /**
   * A Stop or Retry button was pressed. It acts only if the conversation is still on the turn the
   * button was made for; otherwise it says so, rather than stopping or replaying newer work.
   * `pressed`: the message a Retry sits on, and the failure it reported. That message is rewritten
   * first, which takes the button off at once: the press shows, and it can't be pressed twice.
   */
  async onTurnButton(row: RequestRow, kind: "run" | "retry", turn: number, pressed?: { channel?: string; ts?: string; failure?: FailureKind }): Promise<void> {
    if (kind === "retry" && pressed?.channel && pressed.ts) await this.#retryPressed(this.#d.store.get(row.id) ?? row, pressed.ts, pressed.failure);
    const current = this.#d.store.get(row.id) ?? row;
    if (current.turns !== turn) {
      await this.#d.slack.post(current.channel, anchorOf(current), kind === "run" ? lines.staleStop : lines.staleRetry);
      return;
    }
    if (kind === "run") return this.stop(current, turn);
    return this.retry(current);
  }

  async #fail(row: RequestRow, errOrKind: unknown, detail?: string): Promise<void> {
    const isKind = typeof errOrKind === "string" && (FAILURE_KINDS as readonly string[]).includes(errOrKind);
    const raw = isKind ? (detail ?? String(errOrKind)) : errOrKind instanceof Error ? errOrKind.message : String(errOrKind);
    const kind: FailureKind = isKind ? (errOrKind as FailureKind) : classifyFailure(raw);
    // The turn already ended another way while this failure was on its way (the owner stopped it
    // during a poll or a start): that end stands, so no second one over it.
    const current = this.#d.store.get(row.id);
    if (current?.status !== "running") return;
    // Whose prompt is left unsent, while that's still known: GitHub's hooks below forget a CI turn.
    // Not forgotten when a `retry` of it fails again (no longer automatic by then): it's the same text.
    if (current.pendingPrompt && this.#isAuto(row.id)) this.#autoUnsent.set(row.id, current.pendingPrompt);
    this.#d.store.update(row.id, { status: "failed", error: raw.slice(0, 1000), pendingTurns: 0, statusMsgTs: null });
    this.#ending.add(row.id);
    try {
      // A new message that tags the owner, not an edit of the status line: edits don't notify, and
      // a failure needs them to act. The status line has done its job, so it goes.
      if (row.statusMsgTs) await this.#d.slack.remove(row.channel, row.statusMsgTs).catch(() => {});
      await this.#postFailure(row, kind).catch((err) => this.#d.log(`failure notice failed for ${row.id}`, err));
      this.#d.log(`request ${row.id} failed (${kind})`, raw);
      await this.#hook("ended", row, () => this.#d.hooks.ended?.(this.#d.store.get(row.id)!, "failed"));
      // A turn that failed before it produced a reply (it couldn't start, or the worker restarted):
      // GitHub support still needs to hear it ended, to undo what an automatic turn booked, even one the
      // owner joined (no longer quiet). Jira ignores a turn without a result.
      await this.#hook("afterReply", row, () =>
        this.#d.hooks.afterReply?.(this.#d.store.get(row.id)!, {
          reply: raw,
          result: null,
          media: [],
          prOpened: false,
          quiet: false,
          auto: this.#isAuto(row.id),
        }),
      );
    } finally {
      this.#ending.delete(row.id);
    }
    await this.pump();
  }

  /** After a restart: fails runs that never reached T3, keeps polling the rest, refills free slots. */
  async recover(): Promise<void> {
    for (const row of this.#d.store.listByStatus("running")) {
      // #startTurn clears pendingPrompt as soon as T3 has it: still set means it was never sent.
      if (!row.t3ThreadId || row.pendingPrompt) await this.#fail(row, "restart", "The worker restarted before the run reached T3.");
    }
    await this.pump();
  }
}

/**
 * A button's ref, bound to a request's current turn: `run:<id>:<finished turns>`. A failure's Retry
 * also names the failure (`retry:<id>:<turns>:<kind>`), so its message can be rewritten when pressed.
 */
export function turnRef(kind: "run" | "retry", row: Pick<RequestRow, "id" | "turns">, failure?: FailureKind): string {
  return `${kind}:${row.id}:${row.turns}${failure ? `:${failure}` : ""}`;
}

/** A waiting request's Answer or Done button: `answer:<id>:<turn>` / `done:<id>:<turn>`. */
export function waitRef(kind: "answer" | "done", row: Pick<RequestRow, "id" | "turns">): string {
  return `${kind}:${row.id}:${row.turns}`;
}

/**
 * Reads a waiting request's button ref (waitRef) or a follow-up's (`fu:<id>:<turn>:<n>:<where>`).
 * Null for anything else.
 */
export function parseWaitRef(
  ref: string,
):
  | { kind: "answer" | "done"; id: string; turn: number }
  | { kind: "followup"; id: string; turn: number; n: number; where: "issue" | "jira" | "dismiss" }
  | null {
  const w = /^(answer|done):([\w-]{1,64}):(\d{1,6})$/.exec(ref);
  if (w) return { kind: w[1] as "answer" | "done", id: w[2]!, turn: Number(w[3]) };
  const f = /^fu:([\w-]{1,64}):(\d{1,6}):([1-5]):(issue|jira|dismiss)$/.exec(ref);
  if (f) return { kind: "followup", id: f[1]!, turn: Number(f[2]), n: Number(f[3]), where: f[4] as "issue" | "jira" | "dismiss" };
  return null;
}

/** Reads a ref made by turnRef. Older buttons (`run:<id>`, no turn) count as the current turn. */
export function parseTurnRef(ref: string): { kind: "run" | "retry"; id: string; turn?: number; failure?: FailureKind } | null {
  const m = /^(run|retry):([\w-]{1,64})(?::(\d{1,6})(?::([a-z]{1,16}))?)?$/.exec(ref);
  if (!m || (m[4] !== undefined && (m[1] !== "retry" || !(FAILURE_KINDS as readonly string[]).includes(m[4])))) return null;
  return {
    kind: m[1] as "run" | "retry",
    id: m[2]!,
    ...(m[3] !== undefined ? { turn: Number(m[3]) } : {}),
    ...(m[4] !== undefined ? { failure: m[4] as FailureKind } : {}),
  };
}

/**
 * Slack answered with an error that trying again won't change (an archived channel, a deleted
 * thread). A dropped connection, which has no Slack error code, may still work later.
 */
function refusedForGood(err: unknown): boolean {
  return !!slackErrorCode(err) && !retryable(err);
}

/** Where this request's messages go now: the latest DM message that joined it, else its thread. */
export function anchorOf(row: Pick<RequestRow, "threadTs" | "chatTs">): string {
  return row.chatTs ?? row.threadTs;
}

/** A reply as one message, or several when it's longer than REPLY_PART_CHARS (broken at paragraphs, then lines). */
function splitLong(text: string): string[] {
  if (text.length <= REPLY_PART_CHARS) return [text];
  const parts = chunkText(text, REPLY_PART_CHARS);
  return parts.length ? parts : [text];
}

/** Splits an inline reply into at most MAX_BUBBLES chat-style messages at "---" lines. */
export function splitBubbles(text: string): string[] {
  const parts = text
    .split(/\n\s*-{3,}\s*\n/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (parts.length <= MAX_BUBBLES) return parts.length ? parts : [text];
  return [...parts.slice(0, MAX_BUBBLES - 1), parts.slice(MAX_BUBBLES - 1).join("\n\n")];
}

const STATUS_WORDS =
  /\b(?:where(?:'re| are)? (?:we|you|things|it)(?: at)?|what'?s (?:the )?(?:status|update|eta|progress)|status|update|progress|eta|how (?:long|far|much longer|much time|much more|soon)|how(?:'s| is| are)? (?:it|we|things|this|that|you)(?: going| doing| looking| coming along| getting on)?|any (?:updates?|progress|news|luck)|(?:done|ready|finished) yet|still (?:working|there|on it|going|at it)|almost (?:there|done)|how'?s it going|wyd)\b/i;
const CHANGE_REQUEST = /\b(change|update|replace|fix|add|remove|delete|rename|implement|make|move)\s+(the|a|an|this|that|my|our)\b/i;

/**
 * True when a short message only checks on progress ("where we at?", "any update?"), as opposed
 * to asking for something ("update the footer", "how are signups doing this week?").
 */
export function isStatusQuestion(messages: string[]): boolean {
  const text = messages
    .join(" ")
    .replace(/<@[A-Z0-9]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length > 50 || text.split(" ").length > 8) return false;
  if (CHANGE_REQUEST.test(text)) return false;
  const shortQuestion = text.split(" ").length <= 5 && /\?\s*$/.test(text);
  return STATUS_WORDS.test(text) || shortQuestion;
}

/** The run number in a T3 run id ("…:ordinal:5" → 5), or NaN. */
function runOrdinal(runId: string | null | undefined): number {
  const m = /ordinal:(\d+)/.exec(runId ?? "");
  return m ? Number(m[1]) : Number.NaN;
}

/** Carries a PR link and media from earlier undelivered runs onto the latest result. */
function mergeEarlier(result: AgentResult, earlier: Array<{ result: AgentResult | null }>): AgentResult {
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
    ?.replace(/```json (?:reply|cookie)-result[\s\S]*```/g, "")
    .replace(/\s+/g, " ")
    .trim()
    // Status lines already start with ⏳; don't double it when the agent's note does too.
    .replace(/^(?:[⏳⌛]\uFE0F?\s*)+/u, "");
  return note ? clipStep(note) : undefined;
}

/**
 * Why a T3 run failed, from the error text T3 left as its reply (e.g. "API Error: … rate limit
 * … 429"). Usage limits, sign-in and connection problems get their own plain note; anything else
 * is the agent's own failure.
 */
function turnFailureKind(reply: string): FailureKind {
  // A long reply is the agent's own write-up, not an error line; don't read keywords into it.
  const kind = reply.length <= 500 ? classifyFailure(reply) : "unknown";
  return kind === "unknown" ? "agent" : kind;
}
