// Load and stress test for one relay carrying a whole team. Nothing here touches a real relay, Slack
// or agent: it starts a fake Slack (scripts/load/fake-slack.ts), the relay in a child process
// (scripts/load/relay.ts) on a temp relay.db, and N real worker stacks (RelayClient + Worker +
// Supervisor + SlackAdapter, as src/index.ts builds them) whose agent is a stub that writes progress
// notes for a while and then answers. People send requests (DMs and @mentions, some in long threads,
// some with files, some following up), chatter, and get Jira/GitHub-style card updates. Every
// request carries a token (LT-n), so it can be followed from the Slack event to the worker, to the
// agent's prompt and to the reply posted back. Each scenario ends PASS or FAIL against LIMITS. Their
// values were set before the first run and haven't moved; corrections to what some checks measure,
// made when early runs showed the harness was wrong, are listed in docs/LOAD-TEST.md.
//
//   node scripts/load/run.ts --scenario steady --workers 50 --minutes 15
//   node scripts/load/run.ts --scenario all            # every scenario (docs/LOAD-TEST.md)
//
// See docs/LOAD-TEST.md for what each scenario does, what it can't prove, and the last results.
import { fork, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, createWriteStream } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { FakeSlack, textBody, type Posted } from "./fake-slack.ts";
import type { ChildMessage, RelayChildConfig } from "./relay.ts";
import { RelayClient } from "../../src/worker/relay-client.ts";
import { Worker } from "../../src/worker/worker.ts";
import { Supervisor } from "../../src/runs/supervisor.ts";
import { SlackAdapter } from "../../src/slack/adapter.ts";
import { Store } from "../../src/store/db.ts";
import type { T3Port, ThreadView } from "../../src/agent/t3.ts";
import { ADMIN_HEADER } from "../../src/relay/admin.ts";
import { DEFAULT_QUIET_MS } from "../../src/relay/settings.ts";
import { QUEUE_TTL_MS } from "../../src/relay/relay.ts";
import { quietWindowFor } from "../../src/slack/burst.ts";
import { reactionDelayMs } from "../../src/copy/lines.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Pass/fail limits, the same for every scenario (a scenario may name ones that don't apply to it).
 * Set before the first run from what a person would notice, not from what the relay happened to do.
 */
export const LIMITS = {
  /** Requests that never reached an agent, or never got a reply. */
  lost: 0,
  /** The same request answered twice, or answered outside its own conversation and thread. */
  duplicateReplies: 0,
  misplacedReplies: 0,
  /** The relay's event loop: the worst 5-second window's 99th percentile, and the single worst stall. */
  eldP99Ms: 50,
  eldMaxMs: 250,
  /** Slack event → the worker has the request, beyond the quiet window the relay waits for more messages. */
  pickupOverheadP95Ms: 10_000,
  /** The agent finished → the reply is in Slack. Includes the worker's 10 s poll. */
  replyP95Ms: 15_000,
  /** The admin page's /api/state and the relay's /ready, while all this runs (no successful answer at all fails). */
  adminP95Ms: 500,
  readyP95Ms: 200,
  /** Polls of either that failed or timed out, outside a planned relay restart. */
  probeFailures: 0,
  /**
   * 429s from Slack for going over a limit (not the ones a scenario forces). Any one pauses a whole
   * Slack client (reads or posts) for everyone, so the relay should never draw one.
   */
  slack429: 0,
  /** Calls the relay refused for being over a person's budget (normal people only, not a runaway). */
  budgetRefusals: 0,
  /** Relay and worker log lines that look like errors (rate-limit lines and a runaway's own aside). */
  troubleLines: 0,
  /** Memory growth over the second half of the run (a leak shows as steady growth). */
  rssGrowthMb: 60,
  /** After a relay restart: every worker back. */
  reconnectMs: 60_000,
  /**
   * Calls the relay let through from a runaway, a minute. Its budgets allow about 60 posts and 42
   * edits or reactions a minute, plus bursts of 30 each (budget.ts), so about 110 a minute over a few minutes.
   */
  runawayAcceptedPerMin: 130,
  /** The load generator's own event loop; above this the run measured the generator, not the relay. */
  generatorEldP99Ms: 100,
  /** The generator's single worst stall: longer means the whole machine paused (asleep, say), so the run proves nothing. */
  generatorEldMaxMs: 2000,
};
type LimitName = keyof typeof LIMITS;

type ScenarioName = "steady" | "burst" | "restart" | "churn" | "runaway" | "reads-paused" | "ramp" | "control";
const ALL: ScenarioName[] = ["control", "steady", "burst", "restart", "churn", "runaway", "reads-paused", "ramp"];

interface Plan {
  name: string;
  workers: number;
  minutes: number;
  /** Requests per person per hour. */
  rate: number;
  /** Non-request channel messages per person per hour (the relay sees every message in its channels). */
  chatter: number;
  /** Jira/GitHub-style cards per person per hour, each edited a few times. */
  cards: number;
  limitScale: number;
  /** Everyone sends a request at this second. */
  burstAt?: number;
  /** Restart the relay at this minute (fractions allowed). */
  restartAt?: number;
  /** Workers drop off and come back now and then, all run long. */
  churn?: boolean;
  /** Slack refuses reads (conversations.history/replies) for a minute, from this minute (fractions allowed). */
  readsPausedAt?: number;
  /** One extra person whose worker calls Slack in a tight loop. */
  runaway?: boolean;
  sabotage?: RelayChildConfig["sabotage"];
  /** Limits this scenario doesn't hold itself to, and why. */
  exempt: Partial<Record<LimitName, string>>;
  /** A negative control: the run must FAIL, on at least one of these checks. */
  expectFailOn?: LimitName[];
}

// ---- Command line -----------------------------------------------------------------------------------
const { values: argv } = parseArgs({
  options: {
    scenario: { type: "string", default: "steady" },
    workers: { type: "string", default: "50" },
    minutes: { type: "string", default: "15" },
    rate: { type: "string", default: "10" },
    chatter: { type: "string", default: "30" },
    cards: { type: "string", default: "4" },
    limits: { type: "string", default: "1" },
    "max-think": { type: "string", default: "600" },
    "thread-length": { type: "string", default: "120" },
    /** Comma-separated Slack methods the fake Slack doesn't limit (to see demand past a known bottleneck). */
    lift: { type: "string", default: "" },
    /** chat.postMessage's per-channel burst at the fake Slack. */
    "post-burst": { type: "string", default: "5" },
    seed: { type: "string", default: "1" },
    out: { type: "string", default: "data/load-test" },
  },
});
const WORKERS = Number(argv.workers);
const MINUTES = Number(argv.minutes);
const MAX_THINK_MS = Number(argv["max-think"]) * 1000;
const THREAD_LENGTH = Number(argv["thread-length"]);
const OUT = path.resolve(argv.out!);

function plansFor(name: ScenarioName): Plan[] {
  const base = {
    workers: WORKERS,
    minutes: MINUTES,
    rate: Number(argv.rate),
    chatter: Number(argv.chatter),
    cards: Number(argv.cards),
    limitScale: Number(argv.limits),
    exempt: {},
  };
  const short = Math.min(MINUTES, 6);
  switch (name) {
    case "steady":
      return [{ ...base, name: "steady" }];
    case "burst":
      return [{ ...base, name: "burst", minutes: short, burstAt: 10 }];
    case "restart":
      return [{ ...base, name: "restart", minutes: Math.min(MINUTES, 8), restartAt: Math.min(MINUTES, 8) * 0.4 }];
    case "churn":
      return [{ ...base, name: "churn", minutes: Math.min(MINUTES, 8), churn: true }];
    case "runaway":
      return [
        { ...base, name: "runaway", minutes: short, runaway: true },
        // Without the per-person budgets the same runaway must hurt everyone, or the check proves nothing.
        {
          ...base,
          name: "control-nobudget",
          minutes: Math.min(short, 3),
          runaway: true,
          sabotage: "nobudget",
          expectFailOn: ["runawayAcceptedPerMin"],
        },
      ];
    case "reads-paused":
      return [{ ...base, name: "reads-paused", minutes: short, readsPausedAt: short * 0.3, exempt: { pickupOverheadP95Ms: "pickups wait out Slack's pause" } }];
    case "ramp":
      return [50, 100, 200].map((n) => ({ ...base, name: `ramp-${n}`, workers: n, minutes: short }));
    case "control":
      return [{ ...base, name: "control-stall", minutes: 2, sabotage: "block", expectFailOn: ["eldMaxMs", "eldP99Ms"] }];
  }
}

// ---- Small helpers --------------------------------------------------------------------------------
/** A seeded random number generator (mulberry32), so a run's traffic can be repeated. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(Number(argv.seed));
const between = (lo: number, hi: number) => lo + rand() * (hi - lo);
/** An exponential wait with this mean (the gap between a person's requests). */
const expWait = (meanMs: number) => -Math.log(1 - rand()) * meanMs;
/** How long the stub agent works on a turn: mostly a few minutes, sometimes much longer (log-normal, median 3 min). */
const thinkMs = () => Math.min(MAX_THINK_MS, Math.max(20_000, Math.exp(Math.log(180_000) + 0.8 * normal())));
function normal(): number {
  return Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function pct(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}
const spread = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99), max: Math.max(0, ...xs) });
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

// ---- The team ---------------------------------------------------------------------------------------
const BOT = "U0LOADBOT";
const BOT_ID = "B0LOADBOT";
const TEAM = "T0LOADTEAM";

interface Person {
  id: string;
  name: string;
  key: string;
  dm: string;
  team: string;
}

/** N people (plus a runaway), a team channel per 8 of them, one all-hands channel, a DM each. */
function makeTeam(n: number, runaway: boolean) {
  const people: Person[] = Array.from({ length: n + (runaway ? 1 : 0) }, (_, i) => ({
    id: `U0LT${String(i + 1).padStart(5, "0")}`,
    name: `Person ${i + 1}`,
    key: randomBytes(32).toString("base64url"),
    dm: `D0LT${String(i + 1).padStart(5, "0")}`,
    team: `C0TEAM${String(Math.floor(i / 8) + 1).padStart(3, "0")}`,
  }));
  const members: Record<string, string[]> = { C0ALLHANDS: [BOT, ...people.map((p) => p.id)] };
  for (const p of people) (members[p.team] ??= [BOT]).push(p.id);
  return { people, members, dmOf: Object.fromEntries(people.map((p) => [p.id, p.dm])), names: Object.fromEntries(people.map((p) => [p.id, p.name])) };
}

// ---- Following each request ---------------------------------------------------------------------------
interface Tracked {
  token: string;
  owner: string;
  channel: string;
  /** The message's own ts. */
  ts: string;
  /** The thread the reply belongs in: the thread it was asked in, or the message's own ts. */
  thread: string;
  /** How long the relay waits for more messages after this one (quietWindowFor). */
  quietMs: number;
  injectedAt: number;
  /** The worker got it from the relay. */
  workerAt?: number;
  /** The thread the relay's batch ended in: where an answer to the whole batch goes. */
  batchThread?: string;
  /** workerAt minus when its batch could close at the earliest: the last message's arrival plus that message's quiet window. */
  pickupOverhead?: number;
  /** The agent got it in a prompt. */
  deliveredAt?: number;
  doneAt?: number;
  repliedAt?: number;
  replies: number;
  misplaced: number;
  /** Every answer post naming it (for duplicates and misplaced ones): when, where, how it starts. */
  posts: Array<{ at: number; channel: string; threadTs?: string; text: string }>;
  /** Another message joined the same agent thread while this turn ran, so its answer waited for that turn too. */
  followed?: boolean;
  /** Its owner's worker was away from injection until after the relay stopped holding it. */
  ownerAway?: boolean;
  /** Its owner's worker was away when the request was ready to go (it waited for the worker, not the relay). */
  ownerAwayAtPickup?: boolean;
  /** Its owner's worker was away between the agent finishing and the answer (it waited for the worker). */
  ownerAwayAtReply?: boolean;
}

class Ledger {
  readonly byToken = new Map<string, Tracked>();
  /** Answers posted under the last message of their batch rather than their own thread (messages batched together). */
  underLater = 0;
  seq = 0;
  /** Prompts the stub agent got that named a token it had already seen. */
  seenAgain = 0;
  /** Called once per token, when its first answer is posted. */
  onAnswered: (t: Tracked) => void = () => {};
  next(owner: string, channel: string, ts: string, thread: string, text: string): Tracked {
    const t: Tracked = {
      token: `LT-${++this.seq}`,
      owner,
      channel,
      ts,
      thread,
      quietMs: quietWindowFor(text, DEFAULT_QUIET_MS),
      injectedAt: Date.now(),
      replies: 0,
      misplaced: 0,
      posts: [],
    };
    this.byToken.set(t.token, t);
    return t;
  }
  tokensIn(text: string): Tracked[] {
    return [...new Set(text.match(/LT-\d+/g) ?? [])].map((k) => this.byToken.get(k)).filter((t): t is Tracked => !!t);
  }
  /** A post: an answer names its tokens after "Answer for" (status lines and notices don't). */
  onPost(p: Posted): void {
    if (!p.text.includes("Answer for")) return;
    for (const t of this.tokensIn(p.text)) {
      t.replies++;
      t.posts.push({ at: p.at, channel: p.channel, threadTs: p.threadTs, text: p.text.slice(0, 80) });
      // In a channel the answer belongs in the request's thread, or under the last message of the batch
      // the relay sent it in (messages sent close together are answered together). In a DM, anywhere in that DM.
      const inThread = p.channel === t.channel && p.threadTs === t.thread;
      const underLater = !inThread && p.channel === t.channel && !!t.batchThread && p.threadTs === t.batchThread;
      if (underLater) this.underLater++;
      const right = t.channel.startsWith("D") ? p.channel === t.channel : inThread || underLater;
      if (!right) t.misplaced++;
      if (!t.repliedAt) {
        t.repliedAt = p.at;
        this.onAnswered(t);
      }
    }
  }
}

// ---- The stub agent (T3) ------------------------------------------------------------------------------
interface StubRun {
  id: string;
  startsAt: number;
  doneAt: number;
  tokens: Tracked[];
  /** When each progress note appears (the agent's interim messages, which become the status line). */
  notesAt: number[];
  /** A report file the answer attaches (in the request's outputs folder), if any. */
  media?: string;
  /** One answer in five is long enough to be split into several posts (decided once: T3's text doesn't change between polls). */
  long: boolean;
}

/**
 * One person's agent, kept across worker restarts as T3 is. Each turn writes a progress note every
 * 10 to 60 s, then answers naming the tokens it was given; one answer in ten attaches a report file.
 */
function stubT3(ledger: Ledger): T3Port {
  const threads = new Map<string, { runs: StubRun[]; outputs?: string }>();
  let n = 0;
  const addRun = (thread: { runs: StubRun[]; outputs?: string }, prompt: string) => {
    const now = Date.now();
    thread.outputs = prompt.match(/Outputs folder: (\S+)/)?.[1] ?? thread.outputs;
    const tokens = ledger.tokensIn(prompt);
    for (const t of tokens) {
      if (t.deliveredAt) ledger.seenAgain++;
      t.deliveredAt ??= now;
    }
    // A message sent while a turn is going runs after it, as in T3.
    const going = thread.runs.at(-1);
    if (going && going.doneAt > now) for (const t of going.tokens) t.followed = true;
    const startsAt = Math.max(now, going?.doneAt ?? 0);
    const doneAt = startsAt + thinkMs();
    const notesAt: number[] = [];
    for (let at = startsAt + between(10_000, 60_000); at < doneAt; at += between(10_000, 60_000)) notesAt.push(at);
    // Run IDs carry "ordinal:N" (the turn's number in its thread), as T3's do: the supervisor orders turns by it.
    const run: StubRun = { id: `run-${++n}:ordinal:${thread.runs.length + 1}`, startsAt, doneAt, tokens, notesAt, long: rand() < 0.2 };
    if (thread.outputs && rand() < 0.1) {
      run.media = `report-${n}.log`;
      writeFileSync(path.join(thread.outputs, run.media), textBody(Math.floor(between(500_000, 5_000_000))));
    }
    for (const t of tokens) t.doneAt = doneAt;
    thread.runs.push(run);
  };
  const answer = (r: StubRun) => {
    const names = r.tokens.map((t) => t.token).join(" ");
    const body = r.long ? `\n\n${"A longer explanation with the details that were asked for. ".repeat(120)}` : "";
    const result = { status: "answered", delivery: "inline", ...(r.media ? { media: [{ kind: "file", path: r.media }] } : {}) };
    return `Answer for ${names || "a follow-up"}: done, here's what I found.${body}\n\n\`\`\`json reply-result\n${JSON.stringify(result)}\n\`\`\``;
  };
  return {
    ensureProject: async () => {},
    start: async (_dir, prompt) => {
      const id = `thread-${++n}`;
      const thread = { runs: [] as StubRun[] };
      threads.set(id, thread);
      addRun(thread, prompt);
      return { threadId: id };
    },
    send: async (id, prompt) => {
      const thread = threads.get(id);
      if (thread) addRun(thread, prompt);
    },
    show: async (id) => {
      const now = Date.now();
      const thread = threads.get(id);
      const started = (thread?.runs ?? []).filter((r) => r.startsAt <= now);
      const active = started.find((r) => r.doneAt > now);
      const messages: ThreadView["messages"] = [];
      for (const r of started) {
        if (r.doneAt <= now) messages.push({ role: "assistant", runId: r.id, text: answer(r) } as ThreadView["messages"][number]);
        else
          r.notesAt
            .filter((at) => at <= now)
            .forEach((_, k) =>
              messages.push({
                role: "assistant",
                runId: r.id,
                text: `Step ${k + 1}: checking the logs and the recent changes`,
              } as ThreadView["messages"][number]),
            );
      }
      return {
        threadId: id,
        status: active ? "running" : "completed",
        latestRunId: started.at(-1)?.id ?? null,
        activeRunId: active?.id ?? null,
        model: "stub-model",
        pendingRequestCount: 0,
        messages,
      };
    },
    ask: async () => "",
  };
}

/** Slack calls the workers asked for in the current run, by method (reset by runPlan). */
let workerCalls: Record<string, number> = {};

// ---- One worker stack -------------------------------------------------------------------------------
interface WorkerStack {
  person: Person;
  /** Posts a Jira/GitHub-style card in the owner's DM and edits it a few times (not merged by the relay). */
  card(): void;
  stop(): void;
}

/** A worker as src/index.ts builds it (buildWorker and the hello handler), minus Jira, GitHub and T3's activity log. */
function startWorker(p: Person, url: string, dir: string, ledger: Ledger, t3: T3Port, onLog: (line: string) => void): WorkerStack {
  const store = new Store(path.join(dir, "workers", `${p.id}.db`));
  const workspace = path.join(dir, "workspaces", p.id);
  mkdirSync(workspace, { recursive: true });
  let identity = { botUserId: "", ownerId: "" };
  let parts: { worker: Worker; supervisor: Supervisor; slack: SlackAdapter } | null = null;
  const timers: NodeJS.Timeout[] = [];
  let stopped = false;
  let reported = "";
  const reportRuns = () => {
    const runs = store.runReports(Date.now() - 24 * 3600_000);
    const json = JSON.stringify(runs);
    if (json !== reported && client.report(runs)) reported = json;
  };
  const log = (m: string, err?: unknown) => {
    if (/fail|error|couldn't/i.test(m)) onLog(`${p.id}: ${m}${err ? ` ${(err as Error)?.message ?? err}` : ""}`);
  };
  const client: RelayClient = new RelayClient({
    url,
    key: p.key,
    onPairCode: () => onLog(`${p.id}: was asked to pair again`),
    onHello: async (h) => {
      identity = { botUserId: h.botUserId, ownerId: h.owner.id };
      reported = "";
      if (parts) {
        store.forgetStatusText();
        return reportRuns();
      }
      const features = h.features ?? {};
      // Counted per method, to tell the workers' own Slack calls from the ones the relay makes itself.
      const counting = new Proxy(client, {
        get: (target, prop) => {
          if (prop === "call")
            return (method: string, args: Record<string, unknown>) => {
              workerCalls[method] = (workerCalls[method] ?? 0) + 1;
              return target.call(method, args);
            };
          // Bound to the client itself: its methods use private fields, which a proxy as `this` can't reach.
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const slack = new SlackAdapter(counting, { reactionDelayMs: () => reactionDelayMs(), onPosted: (channel, ts) => store.recordOwnPost(channel, ts) });
      slack.knowOwnBot(h.botId);
      const supervisor = new Supervisor({
        config: {
          botName: "Bot",
          workspace,
          agent: { provider: "claudeAgent", model: "stub-model" },
          maxConcurrentRuns: 3,
          heartbeatMs: 180_000,
          longRunNoticeMs: 45 * 60_000,
          statusDelayMs: 20_000,
          draftFollowUpMs: 4 * 3600_000,
        } as never,
        store,
        t3,
        slack,
        usage: () => null,
        log,
        // As buildWorker sets them from the relay's hello.
        secretForm: () => !!features.secretForm,
        widgets: () => !!features.widgets,
        retryButton: () => true,
        waitButtons: () => (h.protocol ?? 1) >= 7,
      });
      const worker = new Worker({ slack, supervisor, store, workspace, botName: "Bot", identity: () => identity, log });
      parts = { worker, supervisor, slack };
      await supervisor.recover().catch((err) => log("recover failed", err));
      // Real workers start at different moments, so their 10 s polls aren't in step.
      timers.push(
        setTimeout(
          () => {
            if (stopped) return;
            timers.push(setInterval(() => void supervisor.tick().catch((err) => log("tick failed", err)), 10_000));
            timers.push(setInterval(reportRuns, 10_000));
            reportRuns();
          },
          Math.floor(rand() * 10_000),
        ),
      );
    },
    onRequest: (req, saved) => {
      const now = Date.now();
      const batch = req.messages.flatMap((m) => ledger.tokensIn(m.text ?? "")).filter((t) => !t.workerAt);
      // A batch closes a quiet window after its last message (each message restarts the wait), so every
      // message in it is measured from there; its answer goes in that last message's thread.
      const last = batch.reduce<Tracked | undefined>((a, t) => (!a || t.injectedAt > a.injectedAt ? t : a), undefined);
      const lastMsg = req.messages.at(-1);
      for (const t of batch) {
        t.workerAt = now;
        t.pickupOverhead = now - (last!.injectedAt + last!.quietMs);
        t.batchThread = lastMsg?.thread_ts ?? lastMsg?.ts;
      }
      return parts ? parts.worker.handle(req, saved) : onLog(`${p.id}: request before hello`);
    },
    onFatal: (why) => onLog(`${p.id}: fatal: ${why}`),
    log: (m) => log(m),
  });
  client.start();
  return {
    person: p,
    card: () => {
      const slack = parts?.slack;
      if (!slack || stopped) return;
      const key = `BUG-${Math.floor(rand() * 9000) + 1000}`;
      void (async () => {
        /** Like a worker's own callers: "ratelimited" means try again shortly; give up (and log) after 8 tries (about 3 minutes). */
        const tryHard = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
          for (let i = 0; ; i++)
            try {
              return await fn();
            } catch (err) {
              if (i >= 7 || !/ratelimited/.test(String((err as Error)?.message ?? err))) return void log(`${what} failed`, err);
              await sleep(5000 * (i + 1));
            }
        };
        const ts = await tryHard("card post", () => slack.post(p.dm, null, `${key}: picked up, building`));
        if (typeof ts !== "string") return;
        for (const state of ["in review", "testing", "done"]) {
          await sleep(between(60_000, 180_000));
          if (stopped) return;
          await tryHard("card update", () => slack.update(p.dm, ts, `${key}: ${state}`));
        }
      })();
    },
    stop: () => {
      stopped = true;
      for (const t of timers) clearTimeout(t), clearInterval(t);
      client.stop();
    },
  };
}

/** Calls the runaway made in the current run (reset by runPlan). */
let runawayCalls = 0;

/**
 * A worker gone wrong: as fast as the answers come back, it posts in its owner's DM, edits that post
 * and reacts to it. Edits and reactions share app-wide limits (Tier 3, about 50 a minute) with
 * everyone's status lines, which is where one person could starve the rest.
 */
function startRunaway(p: Person, url: string): WorkerStack {
  let running = true;
  const client: RelayClient = new RelayClient({
    url,
    key: p.key,
    onPairCode: () => {},
    onHello: () => {
      void (async () => {
        let i = 0;
        let ts = "";
        while (running) {
          const step = i++ % 3;
          runawayCalls++;
          if (step === 0 || !ts) ts = String((await client.call("chat.postMessage", { channel: p.dm, text: `spam ${i}` }).catch(() => null))?.ts ?? ts);
          else if (step === 1) await client.call("chat.update", { channel: p.dm, ts, text: `spam ${i} (edited)` }).catch(() => {});
          else await client.call("reactions.add", { channel: p.dm, timestamp: ts, name: `eyes` }).catch(() => {});
          await new Promise((r) => setImmediate(r));
        }
      })();
    },
    onRequest: () => {},
    onFatal: () => {},
    log: () => {},
  });
  client.start();
  return {
    person: p,
    card: () => {},
    stop: () => {
      running = false;
      client.stop();
    },
  };
}

// ---- The relay child ------------------------------------------------------------------------------------
type Metrics = Extract<ChildMessage, { type: "metrics" }>;
interface ChildHandle {
  proc: ChildProcess;
  adminPort: number;
  readyAt: number;
}

async function startRelay(cfg: RelayChildConfig, logFile: string, metrics: Metrics[]): Promise<ChildHandle> {
  const proc = fork(path.join(HERE, "relay.ts"), [JSON.stringify(cfg)], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const out = createWriteStream(logFile, { flags: "a" });
  proc.stdout!.pipe(out);
  proc.stderr!.pipe(out);
  proc.on("message", (m: ChildMessage) => {
    if (m.type === "metrics") metrics.push(m);
  });
  const adminPort = await new Promise<number>((resolve, reject) => {
    proc.on("message", (m: ChildMessage) => m.type === "ready" && resolve(m.adminPort));
    proc.once("exit", (code) => reject(new Error(`the relay exited (${code}) before it was ready; see ${logFile}`)));
  });
  return { proc, adminPort, readyAt: Date.now() };
}

async function stopRelay(c: ChildHandle): Promise<void> {
  // Gone already: exited, or killed by a signal (then exitCode stays null and signalCode is set).
  if (c.proc.exitCode !== null || c.proc.signalCode !== null) return;
  const exited = new Promise((r) => c.proc.once("exit", r));
  try {
    c.proc.send({ type: "stop" }, (err) => err && c.proc.kill("SIGKILL"));
  } catch {
    c.proc.kill("SIGKILL");
  }
  await Promise.race([exited, sleep(30_000).then(() => c.proc.kill("SIGKILL"))]);
}

/** Each relay process's last report (its final one when it stopped cleanly): counters restart with a process. */
function lastPerProcess(metrics: Metrics[]): Metrics[] {
  const last = new Map<number, Metrics>();
  for (const m of metrics) if (!last.get(m.pid)?.final) last.set(m.pid, m);
  return [...last.values()];
}

/** Relay log lines that look like trouble: not the rate-limit lines (counted on their own) or a runaway's refusals. */
function troubleIn(logFile: string, ignore: string[]): string[] {
  return readFileSync(logFile, "utf8")
    .split("\n")
    .filter((l) => /fail|error|unhandled|crash|couldn't|Error:/i.test(l))
    .filter((l) => !/rate-limited|going through again/.test(l))
    .filter((l) => !ignore.some((id) => id && l.includes(id)));
}

// ---- One scenario --------------------------------------------------------------------------------------
interface Check {
  name: LimitName;
  value: number;
  limit: number;
  pass: boolean;
  exempt?: string;
}

type Verdict = "PASS" | "FAIL" | "INVALID";

async function runPlan(plan: Plan): Promise<{ plan: Plan; verdict: Verdict; ok: boolean; checks: Check[]; facts: Record<string, unknown> }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "relay-load-"));
  const outDir = path.join(OUT, plan.name);
  mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, "relay.log");
  writeFileSync(logFile, "");
  const workerTrouble: string[] = [];
  workerCalls = {};
  runawayCalls = 0;
  const say = (m: string) => console.log(`[${plan.name}] ${m}`);

  const team = makeTeam(plan.workers, !!plan.runaway);
  const normal = plan.runaway ? team.people.slice(0, -1) : team.people;
  const runawayId = plan.runaway ? team.people.at(-1)!.id : "";
  const ledger = new Ledger();
  let child: ChildHandle | null = null;
  /** What to undo when the scenario ends, however it ends: each added as it starts, undone last-first. */
  const cleanups: Array<() => unknown> = [() => rmSync(dir, { recursive: true, force: true })];
  let tornDown = false;
  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;
    for (const undo of cleanups.reverse())
      await Promise.resolve()
        .then(undo)
        .catch(() => {});
  };
  const slack = new FakeSlack({
    botUserId: BOT,
    botId: BOT_ID,
    teamId: TEAM,
    members: team.members,
    dmOf: team.dmOf,
    names: team.names,
    threadLength: THREAD_LENGTH,
    limitScale: plan.limitScale,
    lifted: argv.lift ? argv.lift.split(",") : [],
    postBurst: Number(argv["post-burst"]),
    latencyMs: () => 50 + Math.floor(rand() * 150),
    onPost: (p) => {
      ledger.onPost(p);
      // Slack sends the bot's own posts back as message events; the relay sees them too.
      if (child?.proc.connected)
        child.proc.send({
          type: "slack",
          event: {
            type: "message",
            channel: p.channel,
            channel_type: p.channel.startsWith("D") ? "im" : "channel",
            user: BOT,
            bot_id: BOT_ID,
            text: p.text,
            ts: p.ts,
            ...(p.threadTs ? { thread_ts: p.threadTs } : {}),
          },
          eventId: `Ev${p.ts}`,
        });
    },
  });
  const slackUrl = await slack.start();
  cleanups.push(() => slack.stop());
  try {
    const port = await freePort();
    const metrics: Metrics[] = [];
    const cfg: RelayChildConfig = {
      slackUrl,
      dbPath: path.join(dir, "relay.db"),
      port,
      adminPassword: "load-test-admin-password-1",
      botUserId: BOT,
      botId: BOT_ID,
      teamId: TEAM,
      adminId: team.people[0]!.id,
      people: team.people.map((p) => ({ id: p.id, key: p.key })),
      prefill: { events: 50_000 },
      sabotage: plan.sabotage,
    };
    say(`starting: ${plan.workers} workers, ${plan.minutes} min, ${plan.rate} requests/person/hour, limits ×${plan.limitScale}`);
    child = await startRelay(cfg, logFile, metrics);
    cleanups.push(() => child && stopRelay(child));
    const firstPid = child.proc.pid;
    const url = `http://127.0.0.1:${port}`;

    // The generator's own event loop: if it's swamped, the numbers describe it, not the relay.
    const genEld = monitorEventLoopDelay({ resolution: 10 });
    genEld.enable();
    const genP99: number[] = [];
    const genMax: number[] = [];
    const genTimer = setInterval(() => {
      genP99.push(genEld.percentile(99) / 1e6);
      genMax.push(genEld.max / 1e6);
      genEld.reset();
    }, 5000);
    cleanups.push(() => clearInterval(genTimer));

    const agents = new Map(normal.map((p) => [p.id, stubT3(ledger)]));
    const stacks = new Map<string, WorkerStack>(normal.map((p) => [p.id, startWorker(p, url, dir, ledger, agents.get(p.id)!, (l) => workerTrouble.push(l))]));
    if (plan.runaway) stacks.set(runawayId, startRunaway(team.people.at(-1)!, url));
    cleanups.push(() => {
      for (const w of stacks.values()) w.stop();
    });

    // /ready and the admin page, polled the whole time as a watcher and the page itself would.
    const readyMs: number[] = [];
    const adminMs: number[] = [];
    /** Failed or timed-out polls, with when (a planned restart's window is let off later). */
    const probeFails: number[] = [];
    const connectedSeries: Array<{ at: number; n: number }> = [];
    const readyTimer = setInterval(async () => {
      const t = Date.now();
      try {
        const r = await fetch(`${url}/ready`, { signal: AbortSignal.timeout(5000) });
        const body = (await r.json()) as { workersConnected?: number };
        connectedSeries.push({ at: Date.now(), n: body.workersConnected ?? 0 });
        if (r.ok) readyMs.push(Date.now() - t);
        else probeFails.push(t);
      } catch {
        probeFails.push(t);
      }
    }, 2000);
    cleanups.push(() => clearInterval(readyTimer));
    let cookie = "";
    const adminTimer = setInterval(async () => {
      try {
        const base = `http://127.0.0.1:${child!.adminPort}`;
        if (!cookie) {
          const r = await fetch(`${base}/login`, {
            method: "POST",
            headers: { "content-type": "application/json", [ADMIN_HEADER]: "1" },
            body: JSON.stringify({ password: cfg.adminPassword }),
          });
          cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
        }
        const t = Date.now();
        const r = await fetch(`${base}/api/state`, { headers: { cookie }, signal: AbortSignal.timeout(10_000) });
        await r.arrayBuffer();
        if (r.ok) adminMs.push(Date.now() - t);
        else {
          cookie = "";
          probeFails.push(t);
        }
      } catch {
        cookie = "";
        probeFails.push(Date.now());
      }
    }, 5000);
    cleanups.push(() => clearInterval(adminTimer));

    // Wait for everyone to connect before the clock starts.
    const connectStart = Date.now();
    while ((connectedSeries.at(-1)?.n ?? 0) < stacks.size) {
      if (Date.now() - connectStart > 120_000) throw new Error(`only ${connectedSeries.at(-1)?.n ?? 0} workers connected after 2 minutes`);
      await sleep(500);
    }
    say(`all ${stacks.size} workers connected in ${Date.now() - connectStart} ms`);

    // ---- Traffic ----
    let tsN = 0;
    const ts = () => `${Math.floor(Date.now() / 1000)}.${String(++tsN % 1_000_000).padStart(6, "0")}`;
    const longThreads = Object.keys(team.members).map((c, i) => ({ channel: c, ts: `${1_700_000_000 + i}.000100` }));
    let fileN = 0;
    /** Churned workers' comebacks still to come: cancelled at teardown (they run during the drain). */
    const churnTimers = new Set<NodeJS.Timeout>();
    cleanups.push(() => {
      for (const t of churnTimers) clearTimeout(t);
    });
    /** Away periods per person (churn): from, until (Infinity while still away). */
    const away = new Map<string, Array<{ from: number; until: number }>>();
    let paused = false;
    const sendEvent = (event: Record<string, unknown>) => {
      if (paused || !child?.proc.connected) return;
      child.proc.send({ type: "slack", event: { type: "message", ...event }, eventId: `Ev${event.ts}` });
    };
    /** Sometimes a file comes with the message: a log (masked by the relay) or a screenshot. */
    const maybeFile = (channel: string) => {
      if (rand() >= 0.2) return {};
      const id = `F0LT${String(++fileN).padStart(6, "0")}`;
      const text = rand() < 0.6;
      const size = Math.floor(text ? between(100_000, 5_000_000) : between(200_000, 2_000_000));
      slack.addFile(id, channel, size, text);
      return { files: [{ id, name: text ? `${id}.log` : `${id}.png`, size, url_private_download: `https://files.slack.com/files-pri/${id}/download` }] };
    };
    /** How messages end changes the quiet window: "?" halves it, ":" doubles it, nothing leaves it. */
    const ending = () => ["?", "", ":"][Math.floor(rand() * 3)]!;
    /** One request from a person: a DM, or a mention in their team channel or all-hands, sometimes in a long thread. */
    const request = (p: Person, thread?: { channel: string; ts: string }) => {
      if (paused) return;
      const at = ts();
      if (!thread && rand() < 0.45) {
        const text = `can you look at the failing build for me${ending()}`;
        const t = ledger.next(p.id, p.dm, at, at, text);
        sendEvent({ channel: p.dm, channel_type: "im", user: p.id, text: `${t.token} ${text}`, ts: at, ...maybeFile(p.dm) });
        return;
      }
      const channel = thread?.channel ?? (rand() < 0.75 ? p.team : "C0ALLHANDS");
      const inThread = thread ?? (rand() < 0.5 ? longThreads.find((l) => l.channel === channel) : undefined);
      const text = `what do you make of this${ending()}`;
      const t = ledger.next(p.id, channel, at, inThread?.ts ?? at, text);
      sendEvent({
        channel,
        channel_type: "channel",
        user: p.id,
        text: `<@${BOT}> ${t.token} ${text}`,
        ts: at,
        ...(inThread ? { thread_ts: inThread.ts } : {}),
        ...maybeFile(channel),
      });
    };
    const chatter = (p: Person) => {
      const channel = rand() < 0.7 ? p.team : "C0ALLHANDS";
      const inThread = rand() < 0.3 ? longThreads.find((l) => l.channel === channel) : undefined;
      sendEvent({
        channel,
        channel_type: "channel",
        user: p.id,
        text: "just some chatter about lunch and the release",
        ts: ts(),
        ...(inThread ? { thread_ts: inThread.ts } : {}),
      });
    };

    const startedAt = Date.now();
    const endAt = startedAt + plan.minutes * 60_000;
    const running = () => Date.now() < endAt;
    // A third of channel answers get a tagged follow-up in the same thread, a few minutes later.
    ledger.onAnswered = (t) => {
      if (t.channel.startsWith("D") || rand() >= 0.3) return;
      const owner = team.people.find((p) => p.id === t.owner)!;
      setTimeout(() => running() && request(owner, { channel: t.channel, ts: t.thread }), between(30_000, 240_000));
    };
    const loops: Array<Promise<void>> = [];
    /** Calls `fn` at random (exponential) gaps averaging `perHour` an hour, until the traffic stops. */
    const every = (perHour: number, fn: () => void) =>
      perHour > 0 &&
      loops.push(
        (async () => {
          await sleep(rand() * 5000);
          while (running()) {
            await sleep(Math.min(expWait(3_600_000 / perHour), endAt - Date.now() + 1));
            if (running()) fn();
          }
        })(),
      );
    for (const p of normal) {
      every(plan.rate, () => request(p));
      every(plan.chatter, () => chatter(p));
      every(plan.cards, () => stacks.get(p.id)?.card());
    }
    if (plan.burstAt !== undefined)
      loops.push(
        (async () => {
          await sleep(plan.burstAt! * 1000);
          say("burst: everyone asks at once");
          for (const p of normal) request(p);
        })(),
      );
    if (plan.readsPausedAt !== undefined)
      loops.push(
        (async () => {
          await sleep(plan.readsPausedAt! * 60_000);
          say("Slack refuses reads for 60 s");
          slack.pause(["conversations.history", "conversations.replies"], 60_000);
        })(),
      );
    let reconnectMs: number | undefined;
    let restartedAt = Infinity;
    /** While the relay is down for a planned restart (and 30 s after): polls may fail then. */
    let restartWindow = { from: Infinity, until: Infinity };
    if (plan.restartAt !== undefined)
      loops.push(
        (async () => {
          await sleep(plan.restartAt! * 60_000);
          say("restarting the relay");
          paused = true; // Slack holds events while the app is disconnected (not replayed here)
          const downAt = Date.now();
          restartWindow = { from: downAt, until: Infinity };
          await stopRelay(child!);
          child = await startRelay(cfg, logFile, metrics);
          restartedAt = child.readyAt;
          restartWindow.until = child.readyAt + 30_000;
          paused = false;
          while ((connectedSeries.at(-1)?.at ?? 0) < child.readyAt || (connectedSeries.at(-1)?.n ?? 0) < normal.length) {
            if (Date.now() - downAt > 180_000) break;
            await sleep(250);
          }
          reconnectMs = Date.now() - downAt;
          say(`all workers back ${reconnectMs} ms after the relay started stopping`);
        })(),
      );
    if (plan.churn)
      loops.push(
        (async () => {
          // About one drop every 10 s: a laptop sleeping, changing networks or restarting its worker.
          while (running()) {
            await sleep(expWait(10_000));
            const p = normal[Math.floor(rand() * normal.length)]!;
            const periods = away.get(p.id) ?? [];
            if (periods.some((a) => a.until === Infinity)) continue;
            const period = { from: Date.now(), until: Infinity };
            away.set(p.id, [...periods, period]);
            stacks.get(p.id)!.stop();
            // Mostly back within the relay's 2-minute hold, sometimes much later.
            const gone = rand() < 0.8 ? between(5_000, 100_000) : between(150_000, 300_000);
            churnTimers.add(
              setTimeout(() => {
                stacks.set(
                  p.id,
                  startWorker(p, url, dir, ledger, agents.get(p.id)!, (l) => workerTrouble.push(l)),
                );
                period.until = Date.now();
              }, gone),
            );
          }
        })(),
      );
    const progress = setInterval(() => {
      const all = [...ledger.byToken.values()];
      say(
        `${Math.round((Date.now() - startedAt) / 1000)} s: ${all.length} asked, ${all.filter((t) => t.deliveredAt).length} with the agent, ${all.filter((t) => t.repliedAt).length} answered; relay p99 ${metrics.at(-1)?.eld.p99 ?? "?"} ms`,
      );
    }, 30_000);
    cleanups.push(() => clearInterval(progress));
    await Promise.all(loops);

    // ---- Drain: wait until every request is answered or overdue ----
    say("traffic stopped; waiting for the last answers");
    const hardEnd = Date.now() + 3 * MAX_THINK_MS + 180_000;
    // A token is overdue once its agent turn ended over 2 minutes ago, or it reached no agent long after it could have.
    // With churn, the clock starts again when the owner's worker comes back (still away: not overdue).
    const backBy = (owner: string, after: number) => {
      const periods = (away.get(owner) ?? []).filter((a) => a.until > after);
      return periods.some((a) => a.until === Infinity) ? Infinity : Math.max(after, ...periods.map((a) => a.until));
    };
    const overdue = (t: Tracked, now: number) =>
      t.doneAt ? now > backBy(t.owner, t.doneAt) + 120_000 : now > backBy(t.owner, t.injectedAt) + 2 * MAX_THINK_MS + 180_000;
    while (Date.now() < hardEnd && [...ledger.byToken.values()].some((t) => !t.repliedAt && !overdue(t, Date.now()))) await sleep(1000);
    // Churned workers still away come back for the drain; wait for late duplicates too.
    await sleep(10_000);
    const slackCounts = structuredClone(slack.counts);
    await teardown();

    // ---- Verdict ----
    const all = [...ledger.byToken.values()];
    // A request the relay queued for a worker that stayed away the whole time it holds requests
    // (QUEUE_TTL_MS from when it queued it, per its log) isn't the relay's to deliver.
    const queuedAt = new Map<string, number[]>();
    for (const line of readFileSync(logFile, "utf8").split("\n")) {
      const m = /^(\S+) request outcome=queued user=(\S+) channel=(\S+)/.exec(line);
      if (m) queuedAt.set(`${m[2]}:${m[3]}`, [...(queuedAt.get(`${m[2]}:${m[3]}`) ?? []), Date.parse(m[1]!)]);
    }
    for (const t of all) {
      const q = (queuedAt.get(`${t.owner}:${t.channel}`) ?? []).find((at) => at >= t.injectedAt && at <= t.injectedAt + t.quietMs + 60_000);
      t.ownerAway = q !== undefined && (away.get(t.owner) ?? []).some((a) => a.from <= q && a.until >= q + QUEUE_TTL_MS);
    }
    const awayBetween = (owner: string, from: number, to: number) => (away.get(owner) ?? []).some((a) => a.from < to && a.until > from);
    for (const t of all) {
      t.ownerAwayAtPickup = awayBetween(t.owner, t.injectedAt, t.workerAt ?? Infinity);
      t.ownerAwayAtReply = !!t.doneAt && awayBetween(t.owner, t.doneAt, t.repliedAt ?? Infinity);
    }
    const counted = all.filter((t) => !t.ownerAway);
    const lost = counted.filter((t) => !t.deliveredAt || !t.repliedAt);
    const pickups = counted.filter((t) => t.pickupOverhead !== undefined && !t.ownerAwayAtPickup).map((t) => t.pickupOverhead!);
    // Reply latency is the relay's and worker's posting time: turns another message queued behind are left out (counted in facts).
    const replies = counted.filter((t) => t.repliedAt && t.doneAt && !t.followed && !t.ownerAwayAtReply).map((t) => t.repliedAt! - t.doneAt!);
    const half = metrics.filter((m) => m.at >= startedAt + (endAt - startedAt) / 2 && m.pid === child!.proc.pid);
    const rssGrowthMb = half.length > 1 ? (half.at(-1)!.rss - Math.min(...half.map((m) => m.rss))) / 1e6 : 0;
    // A restarted relay's first 30 s are start-up; every other window counts.
    const eldWindows = metrics.filter((m) => m.pid === firstPid || m.at > restartedAt + 30_000);
    const finals = lastPerProcess(metrics);
    const refusedNormal = finals.flatMap((m) => Object.entries(m.refused)).reduce((s, [o, n]) => s + (o === runawayId ? 0 : n), 0);
    // While the relay restarts, workers' calls fail with relay_disconnected and are tried again: expected then, nowhere else.
    const trouble = [...troubleIn(logFile, [runawayId]), ...workerTrouble.filter((l) => !(plan.restartAt !== undefined && /relay_disconnected/.test(l)))];
    const limited = Object.values(slackCounts.limited).reduce((s, n) => s + n, 0);
    const minutesRun = (Date.now() - startedAt) / 60_000;
    const runawayDm = plan.runaway ? team.people.at(-1)!.dm : "";
    const forwardedBefore = metrics.filter((m) => m.pid === firstPid && m.at <= startedAt).at(-1)?.callsByChannel[runawayDm] ?? 0;
    const runawayForwarded = finals.reduce((s, m) => s + (m.callsByChannel[runawayDm] ?? 0), 0) - forwardedBefore;
    const value: Partial<Record<LimitName, number>> = {
      lost: lost.length,
      duplicateReplies: counted.filter((t) => t.replies > 1).length,
      misplacedReplies: counted.filter((t) => t.misplaced > 0).length,
      eldP99Ms: Math.max(0, ...eldWindows.map((m) => m.eld.p99)),
      eldMaxMs: Math.max(0, ...eldWindows.map((m) => m.eld.max)),
      pickupOverheadP95Ms: pct(pickups, 95),
      replyP95Ms: pct(replies, 95),
      // No successful answer at all is a failure, not a 0 ms p95.
      adminP95Ms: adminMs.length ? pct(adminMs, 95) : Number.POSITIVE_INFINITY,
      readyP95Ms: readyMs.length ? pct(readyMs, 95) : Number.POSITIVE_INFINITY,
      probeFailures: probeFails.filter((at) => !(at >= restartWindow.from && at <= restartWindow.until)).length,
      slack429: limited,
      budgetRefusals: refusedNormal,
      troubleLines: trouble.length,
      rssGrowthMb: Math.round(rssGrowthMb),
      generatorEldP99Ms: Math.round(Math.max(0, ...genP99)),
      generatorEldMaxMs: Math.round(Math.max(0, ...genMax)),
      ...(reconnectMs !== undefined ? { reconnectMs } : {}),
      // Counted where the relay sends calls to Slack, in the runaway's DM, from when traffic started to the end.
      ...(plan.runaway ? { runawayAcceptedPerMin: Math.round(runawayForwarded / minutesRun) } : {}),
    };
    const checks: Check[] = (Object.keys(value) as LimitName[]).map((name) => ({
      name,
      value: value[name]!,
      limit: LIMITS[name],
      pass: value[name]! <= LIMITS[name],
      ...(plan.exempt[name] ? { exempt: plan.exempt[name] } : {}),
    }));
    const generatorChecks: LimitName[] = ["generatorEldP99Ms", "generatorEldMaxMs"];
    const invalid = checks.find((c) => generatorChecks.includes(c.name) && !c.pass);
    const failed = checks.filter((c) => !c.pass && !c.exempt && !generatorChecks.includes(c.name));
    const verdict: Verdict = invalid ? "INVALID" : failed.length ? "FAIL" : "PASS";
    // A control is right only when it fails for the reason it was built to.
    const ok = plan.expectFailOn ? verdict === "FAIL" && failed.some((c) => plan.expectFailOn!.includes(c.name)) : verdict === "PASS";
    const edits = finals.reduce((s, m) => ({ saved: s.saved + m.edits.saved, delayed: s.delayed + m.edits.delayed }), { saved: 0, delayed: 0 });
    const kind = (t: Tracked) => (t.channel.startsWith("D") ? "dm" : t.thread === t.ts ? "channel" : "thread");
    const facts = {
      requests: all.length,
      requestsExcusedOwnerAway: all.length - counted.length,
      lostTokens: lost
        .slice(0, 20)
        .map((t) => `${t.token} ${kind(t)} (${!t.workerAt ? "never reached the worker" : !t.deliveredAt ? "never reached the agent" : "no reply"})`),
      tokensSeenAgain: ledger.seenAgain,
      answeredUnderLaterMessage: ledger.underLater,
      /** Requests answered twice or in the wrong place, with every answer post. */
      badReplies: counted
        .filter((t) => t.replies > 1 || t.misplaced > 0)
        .slice(0, 10)
        .map((t) => ({ token: t.token, where: kind(t), channel: t.channel, thread: t.thread, injected: t.injectedAt, posts: t.posts })),
      followedTurns: counted.filter((t) => t.followed).length,
      pickupOverheadMs: spread(pickups),
      agentStartMs: spread(counted.filter((t) => t.deliveredAt).map((t) => t.deliveredAt! - t.injectedAt)),
      replyMs: spread(replies),
      slowestReplies: counted
        .filter((t) => t.repliedAt && t.doneAt && !t.followed)
        .sort((a, b) => b.repliedAt! - b.doneAt! - (a.repliedAt! - a.doneAt!))
        .slice(0, 5)
        .map((t) => ({
          token: t.token,
          where: kind(t),
          workerAt: (t.workerAt ?? 0) - t.injectedAt,
          done: t.doneAt! - t.injectedAt,
          replied: t.repliedAt! - t.injectedAt,
        })),
      relayRssMb: { start: Math.round((metrics[0]?.rss ?? 0) / 1e6), end: Math.round((metrics.at(-1)?.rss ?? 0) / 1e6) },
      relayDbMb: Math.round((metrics.at(-1)?.dbBytes ?? 0) / 1e5) / 10,
      relayProcesses: finals.length,
      // The relay's worst 5-second windows: when (s into the scenario), and whether it was the one that stopped the relay.
      worstLoopWindows: [...eldWindows]
        .sort((a, b) => b.eld.max - a.eld.max)
        .slice(0, 3)
        .map((m) => ({ atS: Math.round((m.at - startedAt) / 1000), maxMs: m.eld.max, p99Ms: m.eld.p99, ...(m.final ? { final: true } : {}) })),
      statusEdits: edits,
      slackCallsPerMinute: Object.fromEntries(Object.entries(slackCounts.calls).map(([m, n]) => [m, Math.round((n / minutesRun) * 10) / 10])),
      slackPeakPerMinute: Object.fromEntries(
        Object.entries(slackCounts.peakPerMinute).map(([m, n]) => [m, `${n}${slack.limitFor(m) ? ` of ${slack.limitFor(m)}` : ""}`]),
      ),
      slack429ByMethod: slackCounts.limited,
      slack429PostsByChannel: slackCounts.limitedPostsByChannel,
      slackPausedOnPurpose: slackCounts.paused,
      files: { uploads: slackCounts.uploads, downloads: slackCounts.downloads },
      /** Slack calls the workers asked the relay for, by method; the fake's count minus these is roughly the relay's own. */
      workerCalls,
      /** Calls the runaway tried (refused ones included), next to the ones the relay forwarded. */
      ...(plan.runaway ? { runawayAttempts: runawayCalls, runawayForwarded } : {}),
      liftedMethods: argv.lift || "none",
      postBurst: Number(argv["post-burst"]),
      relayRateLimitLines: finals.reduce((s, m) => s + m.rateLimitLines, 0),
      refusedByPerson: Object.fromEntries(finals.flatMap((m) => Object.entries(m.refused))),
      troubleSamples: trouble.slice(0, 20).map((l) => l.slice(0, 300)),
      workersConnectedAtEnd: connectedSeries.at(-1)?.n,
    };
    const result = { plan, verdict, ok, checks, facts };
    writeFileSync(path.join(outDir, "result.json"), JSON.stringify(result, null, 2));
    say(`${verdict}${plan.expectFailOn ? ` (a control: it should FAIL on ${plan.expectFailOn.join(" or ")}; ${ok ? "it did" : "it did NOT"})` : ""}`);
    for (const c of checks)
      say(`  ${c.pass ? "ok  " : c.exempt ? "skip" : "FAIL"} ${c.name}: ${c.value} (limit ${c.limit})${c.exempt && !c.pass ? ` — ${c.exempt}` : ""}`);
    return result;
  } finally {
    // Whatever happened, nothing from this scenario keeps running into the next one.
    await teardown();
  }
}

// ---- Main ---------------------------------------------------------------------------------------------
const names = argv.scenario === "all" ? ALL : (argv.scenario!.split(",") as ScenarioName[]);
for (const n of names) if (!ALL.includes(n)) throw new Error(`unknown scenario "${n}" (one of ${ALL.join(", ")}, or all)`);
mkdirSync(OUT, { recursive: true });
const results = [];
for (const n of names)
  for (const plan of plansFor(n)) {
    try {
      results.push(await runPlan(plan));
    } catch (err) {
      console.error(`[${plan.name}] the run itself broke:`, err);
      results.push({ plan, verdict: "INVALID" as Verdict, ok: false, checks: [], facts: { error: String(err) } });
    }
  }
const lines = [
  `# Relay load test`,
  ``,
  `Seed ${argv.seed}, limits ×${argv.limits}, ${os.cpus().length} CPUs, Node ${process.version}.`,
  ``,
  `| Scenario | Workers | Minutes | Requests | Verdict | As expected | Failed checks |`,
  `|---|---|---|---|---|---|---|`,
  ...results.map(
    (r) =>
      `| ${r.plan.name} | ${r.plan.workers} | ${r.plan.minutes} | ${(r.facts as { requests?: number }).requests ?? "-"} | ${r.verdict} | ${r.ok ? "yes" : "NO"} | ${
        r.checks
          .filter((c) => !c.pass && !c.exempt)
          .map((c) => `${c.name} ${c.value} > ${c.limit}`)
          .join(", ") || "none"
      } |`,
  ),
];
writeFileSync(path.join(OUT, "summary.md"), `${lines.join("\n")}\n`);
console.log(`\n${lines.join("\n")}\n\nResults in ${OUT}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
