// What a worker does with one request (a closed batch of its owner's messages), wherever it came
// from (the relay). It reads forwarded messages,
// pasted links and attachments, gathers the conversation, and hands the request to the supervisor.
import path from "node:path";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open as openSealed, sealAad, type Sealed, type SealKeys } from "../shared/seal.ts";
import type { MissedFile, SlackAdapter } from "../slack/adapter.ts";
import type { Supervisor } from "../runs/supervisor.ts";
import { anchorOf, isStatusQuestion, parseTurnRef, parseWaitRef } from "../runs/supervisor.ts";
import type { RequestRow, Store } from "../store/db.ts";
import type { JiraBridge } from "../jira/bridge.ts";
import type { SlackFileRef, SlackMessage, WorkerRequest } from "../shared/protocol.ts";
import type { WidgetEvent } from "../slack/widgets.ts";
import { stripMention } from "../shared/router.ts";
import { buildFollowUpPrompt, channelKindOf, oneLine, othersMissedLine, type PromptFile } from "../agent/prompt.ts";
import { extractForwarded, formatLinked, parseMessageLinks, type FileFrom } from "../slack/forwarded.ts";
import { lines, missedList, usageReport } from "../copy/lines.ts";
import { brand, workspaceData } from "../brand.ts";
import { SECRET_ID, fileInside, logSafe } from "../shared/safe-path.ts";

/** Private values are deleted from disk after a day. */
const SECRET_FILE_TTL_MS = 24 * 3600_000;
const RETRY = /^(retry|try again|again|please retry)\W*$/i;
const STOP = /^(please )?(stop|cancel)( it| this| now)?\W*$/i;
/** `usage` in a DM: the owner's own turn counts and tokens. */
const USAGE = /^(usage|my usage)\W*$/i;
/** A DM fresh start: the next top-level message begins a new agent conversation. */
const FRESH = /^(new|new chat|new conversation)\W*$/i;
/** Stands in for the request when someone only tagged the bot. Written as the person, like the rest of the prompt. */
export const BARE_TAG = "(I only tagged you, with no message: my own message just before the tag, in the conversation above, is the request.)";
/** Stands in for the request when someone only forwarded or linked messages, with no words of their own. */
export const LINKED_ONLY = "(No message of my own: have a look at the messages I linked or forwarded, above.)";

export interface WorkerDeps {
  slack: SlackAdapter;
  supervisor: Supervisor;
  store: Store;
  workspace: string;
  botName: string;
  /** The bot's Slack user ID (for stripping its @mention) and the owner's, once known. */
  identity: () => { botUserId: string; ownerId: string };
  /** A new top-level DM within this long of the last one continues the same agent thread. 0: never. */
  dmSessionMs?: number;
  /** The Jira integration, when it's turned on (docs/JIRA.md): src/jira/sites.ts, or one profile's bridge. */
  jira?: Pick<JiraBridge, "slackCommand" | "startFromSlack"> | null;
  /** A one-word GitHub command in a conversation with a PR (pause, resume, rerun, ready): the reply, or null. */
  command?: (row: RequestRow, text: string) => Promise<string | null>;
  /** `stop` was said in a conversation (GitHub support pauses its automatic fixes). */
  onStop?: (row: RequestRow) => void;
  now?: () => number;
  log?: (msg: string, extra?: unknown) => void;
}

/**
 * Runs `job` every `ms` (and once straight away with `now`), one run at a time: a tick while a run
 * is in progress is skipped. `stop` ends the timer and waits, up to `maxMs`, for the run in progress,
 * so shutdown doesn't close the database under a poll (src/index.ts uses it for every poll).
 */
export function repeat(job: () => unknown, ms: number, opts: { now?: boolean; onError?: (err: unknown) => void } = {}): { stop(maxMs: number): Promise<void> } {
  let running: Promise<void> | null = null;
  const run = () => {
    if (running) return;
    running = (async () => void (await job()))()
      .catch((err) => opts.onError?.(err))
      .finally(() => (running = null));
  };
  const timer = setInterval(run, ms);
  if (opts.now) run();
  return {
    async stop(maxMs) {
      clearInterval(timer);
      if (!running) return;
      let cap: NodeJS.Timeout | undefined;
      await Promise.race([running, new Promise((r) => (cap = setTimeout(r, maxMs)))]);
      clearTimeout(cap);
    },
  };
}

interface Expanded {
  msg: SlackMessage;
  /** The owner's own words (the @mention removed). */
  text: string;
  /** The owner's own files. */
  files: SlackFileRef[];
  /** Messages the owner forwarded or linked, each credited and quoted: other people's words. */
  linked: string[];
  /** Files from those messages, with who posted them. */
  linkedFiles: FileFrom[];
}

export class Worker {
  readonly #d: Required<WorkerDeps>;
  /** Requests being picked up right now; shutdown waits for these so none is dropped halfway. */
  readonly inFlight = new Set<Promise<void>>();
  /** The last request being picked up per thread (`channel:threadTs`); the next one waits for it. */
  readonly #threads = new Map<string, Promise<void>>();

  constructor(deps: WorkerDeps) {
    this.#d = {
      log: (msg, extra) => console.log(`${brand.tag} ${msg}`, extra ?? ""),
      dmSessionMs: 0,
      now: Date.now,
      jira: null,
      command: async () => null,
      onStop: () => {},
      ...deps,
    };
  }

  /**
   * Waits until no request is being picked up, including ones that start while it waits, for at
   * most `maxMs`. Shutdown uses it so none is dropped halfway.
   */
  async settle(maxMs: number): Promise<void> {
    const end = Date.now() + maxMs;
    while (this.inFlight.size && Date.now() < end) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled([...this.inFlight]), new Promise((r) => (timer = setTimeout(r, end - Date.now())))]);
      clearTimeout(timer);
    }
  }

  /**
   * Picks up a request without blocking the caller; failures are reported in Slack. Requests for the
   * same thread are picked up one at a time, so a second tag sent while the first is being picked
   * up finds the first one's request and joins it, instead of starting a second one there.
   * `saved` is called as soon as a new request is saved, before its agent turn starts (relay mode
   * acknowledges the request then, or when the returned promise settles).
   *
   * Relay requests (the ones with `saved`) are remembered by id once saved or handled, so one the
   * relay resends because its acknowledgement was lost (e.g. this process restarted) is only
   * acknowledged. A request handled without `saved` isn't remembered.
   *
   * `saved` gets the ID of the run the request started or joined (RunReport.id), for the relay's
   * admin page; none when it made none (a lone `stop` or `retry`, a command, a filtered message).
   */
  handle(req: WorkerRequest, saved?: (runId?: string) => void): Promise<void> {
    const { store } = this.#d;
    if (saved && store.relayRequestSeen(req.id)) {
      saved();
      return Promise.resolve();
    }
    let remembered = false;
    const remember = saved
      ? (runId?: string) => {
          if (remembered) return;
          remembered = true;
          try {
            store.markRelayRequest(req.id);
          } catch (err) {
            this.#d.log("couldn't record a handled request", err);
          }
          saved(runId);
        }
      : undefined;
    const run = () =>
      this.#handle(req, remember).then(
        (runId) => remember?.(runId),
        async (err) => {
          this.#d.log("picking up a request failed", err);
          const last = req.messages.at(-1);
          if (last) await this.#d.slack.post(last.channel, last.thread_ts ?? last.ts, lines.pickupFailed).catch(() => {});
        },
      );
    // A lone `stop` or `retry` acts now, not after the pickup in front of it (which may be a whole
    // side answer, or a T3 start that hangs).
    const key = this.#isControl(req) ? null : this.#threadKey(req);
    const before = key ? this.#threads.get(key) : undefined;
    // `run` never rejects, so the chain carries on after a failed request.
    const p = before ? before.then(run) : run();
    if (key) {
      this.#threads.set(key, p);
      void p.finally(() => this.#threads.get(key) === p && this.#threads.delete(key));
    }
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
    return p;
  }

  /**
   * The thread a request would be saved under (`channel:threadTs`, as #handle picks it): a reply's
   * thread, or a top-level batch's last message, which is where its thread hangs.
   */
  /**
   * A lone `stop` or `retry` with a request to act on: one already saved for its thread, or (at the
   * top level) whatever runs in the channel. In a thread whose first request is still being picked
   * up, it waits its turn instead, so it finds that request rather than becoming one.
   */
  #isControl(req: WorkerRequest): boolean {
    const { botUserId, ownerId } = this.#d.identity();
    const messages = req.messages.filter((m) => m.user === ownerId);
    const m = messages[0];
    if (messages.length !== 1 || !m || m.files?.length || m.attachments?.length) return false;
    const text = stripMention(m.text ?? "", botUserId).trim();
    if (!STOP.test(text) && !RETRY.test(text)) return false;
    const inThread = !!m.thread_ts && m.thread_ts !== m.ts;
    return !inThread || !!this.#d.store.findByThread(m.channel, m.thread_ts!);
  }

  #threadKey(req: WorkerRequest): string | null {
    const { ownerId } = this.#d.identity();
    const messages = req.messages.filter((m) => m.user === ownerId);
    const first = messages[0];
    if (!first) return null;
    const inThread = !!first.thread_ts && first.thread_ts !== first.ts;
    return `${first.channel}:${inThread ? first.thread_ts : messages.at(-1)!.ts}`;
  }

  /** Handles one request. Returns the ID of the run it joined with a follow-up, if any (a new run's goes to `saved` once it exists). */
  async #handle(req: WorkerRequest, saved?: (runId?: string) => void): Promise<string | undefined> {
    const { slack, store, supervisor } = this.#d;
    const { botUserId, ownerId } = this.#d.identity();
    // Only the owner's own messages are requests. The relay already guarantees this; checking
    // again keeps a relay bug from making it act for anyone else.
    const messages = req.messages.filter((m) => m.user === ownerId);
    if (!messages.length) return;
    const first = messages[0]!;
    const last = messages.at(-1)!;
    const inThread = !!first.thread_ts && first.thread_ts !== first.ts;
    const anchor = inThread ? first.thread_ts! : first.ts;

    const expanded = await Promise.all(messages.map((m) => this.#expand(m, botUserId)));
    const texts = expanded.map((e) => e.text).filter(Boolean);
    const linked = expanded.flatMap((e) => e.linked);
    // Just a tag, no words or files (people often write the message, then tag the bot on its own):
    // the request is their message right before it, which the transcript below includes. Only
    // forwarded or linked messages: those are what to look at.
    if (!texts.length && !expanded.some((e) => e.files.length)) texts.push(linked.length ? LINKED_ONLY : BARE_TAG);
    // One message of the owner's own and nothing linked: it may be a command (`stop`, `retry`,
    // `usage`, a Jira or GitHub word). Words in a linked message never are.
    const word = texts.length === 1 && !linked.length ? texts[0]! : null;
    // A Jira command that takes words after it (`take BUG-1 …`, `send back: …`) is still one with a
    // link or forward: it's read from the owner's own words only. What they linked is passed apart
    // (other people's words: never the note or the reason, never on the ticket). A one-word command
    // (`approve`, `test`) with something linked isn't one, as before (the bridge decides).
    const jiraWord = texts.length === 1 ? texts[0]! : null;
    const requester = { id: ownerId, name: await slack.userName(ownerId) };
    const inbox = (suffix = "") =>
      path.join(workspaceData(this.#d.workspace), "inbox", `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}${suffix}`);
    // The owner's own files: any that don't come through are named to them and to the agent, so an
    // answer without them isn't mistaken for one that looked at them. (Conversation files that don't
    // come through are told to the agent only: see contextFiles.)
    const missed: MissedFile[] = [];
    // Files from linked or forwarded messages keep who posted them, so the prompt lists them apart.
    const attachments = await slack.downloadFiles([...expanded.flatMap((e) => e.files), ...expanded.flatMap((e) => e.linkedFiles)], inbox(), missed);
    // Only the owner's own (no `from`): the prompt says these in the owner's voice ("files I
    // attached"), so a teammate's file name mustn't be among them. Said in the prompt
    // (PromptContext.missed), not added to the owner's words, which Jira and GitHub copy onward.
    const ownMissed = missed.filter((m) => !m.from);
    const missedText = ownMissed.length ? missedList(ownMissed) : undefined;
    // Files from forwarded or linked messages that didn't come through: said with those messages
    // (in their section of the prompt, never "For you" or a ticket), so the agent doesn't take
    // "[1 attached file]" with no file for "nothing there".
    const othersMissed = missed.filter((m) => m.from);
    if (othersMissed.length) linked.push(othersMissedLine(othersMissed));
    // The Slack note names only the owner's own: a teammate's file name is their text, not posted again.
    if (missedText) {
      await slack
        .post(first.channel, inThread ? anchor : last.ts, lines.filesMissed(missedText))
        .catch((err) => this.#d.log("couldn't post the missed-files note", err));
    }
    let existing = store.findByThread(first.channel, anchor);

    if (existing && word !== null && RETRY.test(word)) {
      await slack.react(last.channel, last.ts, "repeat");
      await supervisor.retry(existing);
      return;
    }

    // "stop" in a worker thread, or at the top level of a channel or DM where their request is
    // running (e.g. a DM conversation, whose replies come inline).
    if (word !== null && STOP.test(word)) {
      const target = existing ?? (!inThread ? store.runningFor(ownerId, first.channel) : undefined);
      if (target) {
        await slack.react(last.channel, last.ts, "octagonal_sign");
        this.#d.onStop(target);
        await supervisor.stop(target);
        return;
      }
    }

    // `approve`, `send back` or `test` in a Jira job's thread.
    if (existing?.jiraKey && this.#d.jira && jiraWord !== null) {
      const done = await this.#d.jira.slackCommand(existing, jiraWord, linked);
      if (done === "done") await slack.react(last.channel, last.ts, "white_check_mark");
      if (done) return;
    }

    // pause / resume / rerun / ready, said on its own in a conversation that has a PR.
    if (existing && word !== null && !attachments.length) {
      const reply = await this.#d.command(existing, word);
      if (reply) {
        await slack.post(first.channel, anchorOf(existing), reply);
        return;
      }
    }

    if (existing) {
      // Replying under an inline answer: carry on in that thread from now on.
      if (existing.threadTs !== anchor) existing = store.update(existing.id, { threadTs: anchor, aliasTs: null, chatTs: null, topLevel: 0 });
      // Any reply in a thread is answered in that thread (no longer a top-level DM conversation).
      else if (existing.chatTs || existing.topLevel) existing = store.update(existing.id, { chatTs: null, topLevel: 0 });
      // What others posted in the thread since the bot's last reply (e.g. a teammate's feedback with
      // screenshots) only reaches the agent this way: fold it in, files included.
      const convo = await slack.conversation(first.channel, first.ts, anchor, this.#me());
      const since = this.#sinceMyReply(first.channel, convo.chat, requester);
      const sinceTs = new Set(since.map((c) => c.ts));
      const sinceFiles = convo.files.filter((f) => sinceTs.has(f.msgTs)).slice(-10);
      attachments.push(...(await contextFiles(slack, sinceFiles, inbox("-thread"))));
      // A plain reply reaches the agent but stays in Slack, even while a Jira or GitHub job waits on
      // its questions: only the ✍️ Answer form copies an answer to the ticket, issue or PR.
      await supervisor.submitFollowUp(existing, requester, texts, attachments, since, "slack", undefined, missedText, linked);
      return existing.id;
    }

    // A new request's thread hangs off the last message of the batch when it came at the top
    // level: that's where the person stopped typing.
    const threadTs = inThread ? anchor : last.ts;

    // `take BUG-123` / `test BUG-123`: a Jira job, worked on in the owner's DM.
    if (this.#d.jira && jiraWord !== null && (await this.#d.jira.startFromSlack(jiraWord, { channel: first.channel, threadTs }, linked))) return;

    // "Are you on it?" at the top level while their work is running: answer with progress
    // instead of starting a new request.
    if (!inThread && !attachments.length && !linked.length && isStatusQuestion(texts)) {
      const running = store.runningFor(ownerId, first.channel);
      if (running) {
        await slack.post(first.channel, threadTs, await supervisor.progressFor(running));
        return;
      }
    }

    // `usage` on its own in a DM: this worker's own turn counts, time and tokens (local records only).
    if (!inThread && first.channel_type === "im" && word !== null && USAGE.test(word) && !attachments.length) {
      const now = this.#d.now();
      const day = 24 * 3600_000;
      await slack.post(
        first.channel,
        null,
        usageReport([
          { label: "Last 7 days", rows: store.usageSince(now - 7 * day) },
          { label: "Last 30 days", rows: store.usageSince(now - 30 * day) },
        ]),
      );
      return;
    }

    // `new` on its own, at the top level of a DM (or solo channel): the conversation in progress
    // ends here; the next message starts a new agent thread. Nothing is deleted.
    if (!inThread && (first.channel_type === "im" || req.solo) && word !== null && FRESH.test(word) && !attachments.length) {
      const recent = store.recentDm(ownerId, first.channel, 0);
      if (recent) store.update(recent.id, { sessionClosed: 1 });
      await slack.post(first.channel, null, recent ? lines.freshStart : lines.nothingToRefresh);
      return;
    }

    // In a 1:1 DM, or a channel where the owner is the only person, a new top-level message soon
    // after the last one is the same conversation: it continues that agent thread (with its memory)
    // and is answered like a new message. After a longer gap, a new thread starts.
    if (!inThread && (first.channel_type === "im" || req.solo) && this.#d.dmSessionMs > 0) {
      const recent = store.recentDm(ownerId, first.channel, this.#d.now() - this.#d.dmSessionMs);
      if (recent) {
        const row = store.update(recent.id, { chatTs: threadTs, topLevel: 1 });
        this.#d.log(`continuing DM conversation ${row.id}`);
        await supervisor.submitFollowUp(row, requester, texts, attachments, undefined, "slack", undefined, missedText, linked);
        return row.id;
      }
    }

    // The agent reads the conversation it was called into and decides what's relevant: the whole
    // thread when called in one, otherwise the channel's recent history, with files downloaded
    // (the newest 10, whatever their size).
    const kind = channelKindOf(first.channel_type);
    const convo = await slack.conversation(first.channel, first.ts, inThread ? anchor : null, this.#me());
    attachments.push(...(await contextFiles(slack, convo.files.slice(-10), inbox("-chat"))));
    await supervisor.submitNew({
      channel: first.channel,
      threadTs,
      requester,
      channelKind: kind,
      channelName: kind === "channel" || kind === "private_channel" ? await slack.channelName(first.channel) : undefined,
      permalink: await slack.permalink(first.channel, threadTs),
      messages: texts,
      linked,
      // Only forwarded or linked messages: listed by whose they are (T3's title, the Home tab), not
      // by the placeholder every such request shares.
      ...(texts.length === 1 && texts[0] === LINKED_ONLY && linked[0] ? { requestText: linked[0].split("\n")[0] } : {}),
      topLevel: !inThread,
      solo: !!req.solo,
      transcript: convo.chat,
      history: convo.history,
      attachments,
      missed: missedText,
      // Saved once the row exists: starting the agent's turn can take a while.
      onCreated: (row) => saved?.(row.id),
    });
  }

  /**
   * The owner pressed Stop on a status line, or Retry on a failure message: the same as replying
   * `stop` or `retry` in the thread, but only for the turn the button was made for. The relay
   * checked who pressed it; the request is checked again here (the owner's, in that channel).
   */
  async onTurnButton(ev: WidgetEvent): Promise<void> {
    const ref = parseTurnRef(ev.ref);
    const row = ref ? this.#d.store.get(ref.id) : undefined;
    const kind = ev.action === "run_retry" ? "retry" : "run";
    if (!ref || ref.kind !== kind || !row || row.requesterId !== this.#d.identity().ownerId || (ev.channel && ev.channel !== row.channel)) {
      this.#d.log(`ignored a ${kind} button (${ev.ref}): not one of this owner's requests`);
      return;
    }
    if (kind === "run" && (ref.turn === undefined || ref.turn === row.turns)) this.#d.onStop(row);
    await this.#d.supervisor.onTurnButton(row, kind, ref.turn ?? row.turns, {
      ...(ev.channel ? { channel: ev.channel } : {}),
      ...(ev.ts ? { ts: ev.ts } : {}),
      ...(ref.failure ? { failure: ref.failure } : {}),
    });
  }

  /**
   * The owner pressed ✍️ Answer or ✅ Done on a waiting request, or a follow-up's File an issue /
   * File a Jira ticket / Dismiss. The relay checked who pressed it; the request is checked again here
   * (the owner's, in that channel). Answer and Done act only while the request still waits on the
   * turn the button was made for. The button's message is rewritten to say what happened, which also
   * takes its buttons off, so it can't be pressed twice.
   */
  async onWaitButton(ev: WidgetEvent): Promise<void> {
    const ref = parseWaitRef(ev.ref);
    const row = ref ? this.#d.store.get(ref.id) : undefined;
    const { ownerId } = this.#d.identity();
    if (!ref || !row || row.requesterId !== ownerId || (ev.channel && ev.channel !== row.channel)) {
      this.#d.log(`ignored a ${ev.action} button (${ev.ref}): not one of this owner's requests`);
      return;
    }
    const say = (text: string) => (ev.channel && ev.ts ? this.#d.slack.update(ev.channel, ev.ts, text).catch(() => {}) : Promise.resolve());
    const tell = async (text: string, button = false) => {
      const requester = { id: ownerId, name: await this.#d.slack.userName(ownerId) };
      // A follow-up's ask isn't the owner answering anything: it skips the side questions path and
      // doesn't close a /cook turn's round of questions.
      if (button) return this.#d.supervisor.submitFollowUp(row, requester, [text], undefined, undefined, "button", (ctx) => buildFollowUpPrompt(ctx));
      await this.#d.supervisor.submitFollowUp(row, requester, [text]);
    };
    if (ref.kind === "followup") {
      const title = this.#d.supervisor.followUpTitle(row.id, ref.turn, ref.n) ?? "";
      if (ref.where === "dismiss") return void (await say(lines.followUpDismissed(ref.n, title)));
      // The title names it: numbers repeat from turn to turn, so "follow-up 2" alone could be another.
      if (!title) return void (await say(lines.followUpGone(ref.n)));
      // Filing now would start a turn over the open question (and, for a /cook, post its reply on
      // GitHub as the answer): it waits. The buttons stay, so it can be pressed again later.
      if (row.status === "needs_input") {
        await this.#d.slack.post(row.channel, anchorOf(row), lines.answerFirst).catch(() => {});
        return;
      }
      await say(lines.followUpFiling(ref.n, title, ref.where));
      await tell(lines.fileAsk(title, ref.where), true).catch(async (err) => {
        this.#d.log(`asking the agent to file follow-up ${ref.n} on ${row.id} failed`, err);
        await this.#d.slack.post(row.channel, anchorOf(row), lines.pickupFailed).catch(() => {});
      });
      return;
    }
    if (row.status !== "needs_input" || row.turns !== ref.turn) return void (await say(lines.waitStale));
    if (ref.kind === "done") {
      this.#d.store.update(row.id, { status: "done" });
      return void (await say(lines.closedByOwner));
    }
    const values = Object.entries(ev.values ?? {}).filter(([, v]) => v.trim());
    // Numbered when the form had questions (the agent knows them); unlabelled only for the single
    // free "Your answer" field, which the form has when the agent asked nothing (no "more" field).
    const numbered = !(values.length === 1 && values[0]![0] === "q0" && !("more" in (ev.values ?? {})));
    const answer = values
      .map(([k, v]) => (k === "more" || !numbered ? v.trim() : `${k.replace(/^q(\d+)$/, (_, i) => `Answer ${Number(i) + 1}`)}: ${v.trim()}`))
      .join("\n");
    if (!answer) return;
    await say(lines.answered);
    await tell(answer).catch(async (err) => {
      this.#d.log(`passing an answer for ${row.id} to the agent failed`, err);
      await this.#d.slack.post(row.channel, anchorOf(row), lines.pickupFailed).catch(() => {});
    });
  }

  /**
   * A private value the owner typed into the bot's form. Opened with this run's key, saved to a file
   * only this user can read, and the agent is told where it is (never what it is). Files are deleted
   * after a day. Returns false if it can't be opened or saved, so the owner is asked again.
   */
  async receiveSecret(msg: { id: string; requestId: string; label: string; sealed: Sealed }, keys: SealKeys): Promise<boolean> {
    const { ownerId } = this.#d.identity();
    // The id names the file below: only the relay's own format (a UUID) is taken, so `../` can't
    // put the value anywhere else on this machine.
    if (typeof msg.id !== "string" || !SECRET_ID.test(msg.id)) {
      this.#d.log(`refused a private value with an unexpected id ${logSafe(msg.id)}`);
      return false;
    }
    const row = this.#d.store.get(msg.requestId);
    if (!row || row.requesterId !== ownerId) return false;
    let value: string;
    try {
      value = openSealed(keys, msg.sealed, sealAad(ownerId, msg.requestId));
    } catch {
      this.#d.log(`a private value for ${msg.requestId} couldn't be opened`);
      return false;
    }
    const dir = path.join(workspaceData(this.#d.workspace), "secrets");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.sweepSecrets();
    const file = fileInside(dir, `${msg.id}.txt`);
    if (!file) return false;
    writeFileSync(file, value, { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // Windows has no Unix modes; the file sits in the user's own profile folder.
    }
    // Saved: confirm now. Telling the agent can take a while (it may start a turn), longer than the
    // relay waits for the confirmation, so it runs on its own and its failures are said in the thread.
    const note = `I entered "${msg.label}" in the private form. It's in this file: ${file}. Use it only inside commands, e.g. "$(cat '${file}')". Never print, log or post it. Carry on with the task.`;
    const tell = (async () => {
      const requester = { id: ownerId, name: await this.#d.slack.userName(ownerId) };
      await this.#d.supervisor.submitFollowUp(row, requester, [note], undefined, undefined, "secret");
    })().catch(async (err) => {
      this.#d.log(`passing a private value for ${msg.requestId} to the agent failed`, err);
      await this.#d.slack.post(row.channel, anchorOf(row), lines.pickupFailed).catch(() => {});
    });
    this.inFlight.add(tell);
    void tell.finally(() => this.inFlight.delete(tell));
    return true;
  }

  /**
   * Deletes private values saved more than a day ago. Runs when a value arrives and on a timer
   * (src/index.ts), so the last value an owner sends is deleted too.
   */
  sweepSecrets(): void {
    const dir = path.join(workspaceData(this.#d.workspace), "secrets");
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) {
      const p = path.join(dir, f);
      if (this.#d.now() - statSync(p).mtimeMs > SECRET_FILE_TTL_MS) rmSync(p, { force: true });
    }
  }

  /** This bot, as SlackAdapter.conversation tells its own posts from other apps'. */
  #me(): { botName: string; botUserId: string } {
    return { botName: this.#d.botName, botUserId: this.#d.identity().botUserId };
  }

  /**
   * What others posted in a thread since this worker's last reply. "My last reply" is found by the
   * posts this worker recorded itself (Store.recordOwnPost), never by a name a webhook could show.
   * A thread with none recorded (one answered before the worker kept that record) falls back to this
   * bot's own posts labelled for this owner. After it, this bot's posts unlabelled or labelled for
   * this owner (uploads, DM replies, the relay's own notes) are left out; another owner's worker's
   * replies are context like anyone else's.
   * The relay labels "for <real name> (<member ID>)", or "for <member ID>" when it has no name (older
   * relays "for <name>"), so a label is this owner's by its member ID, which the relay alone writes: the name in it may not be the
   * one this worker knows, and a teammate can have the same name.
   */
  #sinceMyReply<T extends { who: string; ts: string; ownBot: boolean }>(channel: string, chat: T[], owner: { id: string; name: string }): T[] {
    const { botName } = this.#d;
    const recorded = this.#d.store.ownPosts(
      channel,
      chat.map((c) => c.ts),
    );
    const oldLabel = `${botName} (for ${oneLine(owner.name)})`;
    // "for <ID>" alone: the relay had no name for them when it posted.
    const idLabel = `${botName} (for ${owner.id})`;
    const forMe = (who: string) => who === oldLabel || who === idLabel || (who.startsWith(`${botName} (for `) && who.endsWith(` (${owner.id}))`));
    const labelledMine = (c: T) => c.ownBot && (c.who === botName || forMe(c.who));
    const last = recorded.size ? chat.findLastIndex((c) => recorded.has(c.ts)) : chat.findLastIndex(labelledMine);
    return chat.slice(last + 1).filter((c) => !recorded.has(c.ts) && !labelledMine(c));
  }

  /**
   * One message's own words and files, and apart from them the messages it forwarded or linked to
   * (credited to their authors and quoted), with their files.
   */
  async #expand(m: SlackMessage, botUserId: string): Promise<Expanded> {
    const forwarded = extractForwarded(m.attachments);
    const own = stripMention(m.text ?? "", botUserId);
    const linked = [...forwarded.parts];
    const linkedFiles = [...forwarded.files];
    // Skip links Slack already unfurled (they came in as attachments).
    const unfurled = new Set((m.attachments ?? []).map((a) => (a as { ts?: string })?.ts).filter(Boolean));
    for (const link of parseMessageLinks(own)
      .filter((l) => !unfurled.has(l.ts))
      .slice(0, 10)) {
      const found = await this.#d.slack.linkedMessage(link);
      if (!found) {
        linked.push(`(A linked Slack message in <#${link.channel}> couldn't be read: you or the bot may not be a member of that channel.)`);
        continue;
      }
      linked.push(formatLinked(found.who, found.text, found.files.length));
      linkedFiles.push(...found.files);
      for (const reply of found.replies) {
        linked.push(formatLinked(reply.who, reply.text, reply.files.length, "Reply in that thread"));
        linkedFiles.push(...reply.files);
      }
    }
    return { msg: m, text: own, files: m.files ?? [], linked, linkedFiles };
  }
}

/**
 * Downloads files from the conversation (not the request itself), each with who posted it. One
 * that doesn't come through is still listed, with why, so the agent knows it exists and can say
 * so (the transcript names it either way). Not posted to Slack: the person didn't attach these.
 */
async function contextFiles(slack: SlackAdapter, files: Array<SlackFileRef & { from?: string }>, dir: string): Promise<PromptFile[]> {
  const missed: MissedFile[] = [];
  const saved = await slack.downloadFiles(files, dir, missed);
  return [...saved, ...missed.map((m) => ({ path: m.name, from: m.from ?? "someone", missed: m.reason }))];
}
