// The relay under test, in a process of its own so its event-loop delay is its own (the load test's
// 50 workers run in the parent). Wired like src/relay/main.ts: two real Slack WebClients (reads and
// posts) pointed at the fake Slack, the same rate-limit logging, a file-backed relay.db, production
// settings, the HTTP server workers connect to and the admin page. Only Socket Mode is missing:
// the parent hands Slack events over IPC to relay.onSlackMessage, as Bolt would.
// Started by scripts/load/run.ts, never by hand; it writes only under the temp dir it's given.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { statSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import bolt from "@slack/bolt";
import { Relay } from "../../src/relay/relay.ts";
import { RelayDb, hashKey } from "../../src/relay/db.ts";
import { DEFAULT_QUIET_MS } from "../../src/relay/settings.ts";
import { splitCalls } from "../../src/relay/quota.ts";
import { DEFAULT_BUDGETS } from "../../src/relay/budget.ts";
import { adminServer } from "../../src/relay/admin.ts";
import { logRateLimits } from "../../src/slack/transport.ts";

/** What the parent passes as the one argument (JSON). */
export interface RelayChildConfig {
  slackUrl: string;
  dbPath: string;
  port: number;
  adminPassword: string;
  botUserId: string;
  botId: string;
  teamId: string;
  adminId: string;
  /** Every person: their Slack ID and worker key. Allowed and paired before the relay starts. */
  people: Array<{ id: string; key: string }>;
  /**
   * Fill relay.db's events table to its cap, as a busy relay's is. Runs aren't seeded: each worker
   * replaces its owner's runs with its own report as soon as it connects (as in production).
   */
  prefill: { events: number };
  /** Deliberate faults, to show the harness can fail: "block" stalls the event loop; "nobudget" lifts the per-person budgets. */
  sabotage?: "block" | "nobudget";
}

/** What the child reports to the parent. */
export type ChildMessage =
  | { type: "ready"; port: number; adminPort: number }
  | { type: "bye" }
  | {
      type: "metrics";
      /** Which relay process: a restart starts a new one, whose counters start again from 0. */
      pid: number;
      at: number;
      /** Event-loop delay over the last interval, in ms. */
      eld: { p50: number; p99: number; max: number; mean: number };
      rss: number;
      heapUsed: number;
      dbBytes: number;
      /** Calls the relay refused for going over a person's budget, in the last hour, by person. */
      refused: Record<string, number>;
      /** Log lines that look like trouble (errors, unhandled rejections), counted since the start. */
      troubleLines: number;
      troubleSamples: string[];
      rateLimitLines: number;
      /** Status-line edits merging (StatusEdits): waiting now, Slack calls saved, edits sent late. */
      edits: { waiting: number; saved: number; delayed: number };
      /** Calls the relay sent to Slack, by conversation (each counted once, before Slack's client retries it). */
      callsByChannel: Record<string, number>;
      /** This is the process's last report, sent as it stops. */
      final?: boolean;
    };

const cfg = JSON.parse(process.argv[2] ?? "{}") as RelayChildConfig;
const send = (m: ChildMessage) => process.send?.(m);

let troubleLines = 0;
let rateLimitLines = 0;
const troubleSamples: string[] = [];
/** The relay's log: to stdout (the parent saves it), with trouble counted. */
function log(message: string, err?: unknown): void {
  const extra = err === undefined || err === "" ? "" : ` ${err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err)}`;
  const line = `${new Date().toISOString()} ${message}${extra}`;
  console.log(line);
  if (/rate-limited|going through again/.test(message)) rateLimitLines++;
  else if (/fail|error|unhandled|crash|couldn't/i.test(line)) {
    troubleLines++;
    if (troubleSamples.length < 20) troubleSamples.push(line.slice(0, 300));
  }
}

process.on("unhandledRejection", (err) => log("unhandled rejection", err));

// ---- relay.db, as a busy relay's would be ---------------------------------------------------------
const db = new RelayDb(cfg.dbPath, Date.now, (line) => log(line));
for (const p of cfg.people) {
  if (db.hasKey(p.id)) continue; // a restart reuses the database
  db.allow(p.id, "admin");
  const { code } = db.createCode(hashKey(p.key));
  const paired = db.redeem(code, p.id);
  if (!paired.ok) throw new Error(`couldn't pair ${p.id}: ${paired.reason}`);
}
if (cfg.prefill.events > 0 && db.events(1).length === 0) {
  db.transaction(() => {
    for (let i = 0; i < cfg.prefill.events; i++) {
      const p = cfg.people[i % cfg.people.length]!;
      db.recordEvent({ kind: "request", user: p.id, channel: "C_OLD", requestId: `old-${i}`, detail: "delivered" });
    }
  });
}

// ---- Slack: two real WebClients, as main.ts makes them --------------------------------------------
const callsByChannel: Record<string, number> = {};
// Bolt's WebClient with its default retries, as main.ts gets it (app.client and bolt.webApi.WebClient).
const clientOpts = { slackApiUrl: cfg.slackUrl, logLevel: bolt.LogLevel.ERROR };
const clients = { posts: new bolt.webApi.WebClient("xoxb-load-test", clientOpts), reads: new bolt.webApi.WebClient("xoxb-load-test", clientOpts) };
const forward = splitCalls(clients);
let relay: Relay | undefined;
for (const scope of ["posts", "reads"] as const)
  logRateLimits(clients[scope], (m) => log(m), Date.now, { scope, onLimit: (method, sec) => relay?.rateLimited(scope, method, sec) });

/** The fake Slack's base URL, standing in for files.slack.com and the upload URL. */
const fileHost = cfg.slackUrl.replace(/api\/$/, "");
const lots = { capacity: 1e9, perSecond: 1e9 };
relay = new Relay({
  db,
  log,
  botUserId: cfg.botUserId,
  botId: cfg.botId,
  teamId: cfg.teamId,
  adminId: cfg.adminId,
  quietMs: DEFAULT_QUIET_MS,
  guideUrl: "https://example.invalid/guide",
  invite: { scriptBase: "https://example.invalid", relayUrl: `http://127.0.0.1:${cfg.port}` },
  secretForm: true,
  widgets: true,
  build: { version: "load-test" },
  ...(cfg.sabotage === "nobudget" ? { budgets: { post: lots, edit: lots, read: lots, other: lots, lookup: lots } } : { budgets: DEFAULT_BUDGETS }),
  slack: {
    // Counted on the way out, once per call the relay forwards (the client's own retries come after).
    call: (method, args) => {
      const channel = String(args.channel ?? "");
      if (channel) callsByChannel[channel] = (callsByChannel[channel] ?? 0) + 1;
      return forward(method, args);
    },
    // files.uploadV2 is three Slack calls and the bytes; the fake takes the bytes and answers after
    // a delay that grows with size, so the relay holds each upload as long as it would in production.
    upload: async ({ file }) => {
      const r = await fetch(`${fileHost}upload`, { method: "POST", body: new Uint8Array(file) });
      if (!r.ok) throw new Error(`upload failed: ${r.status}`);
    },
    // Slack's file host, served by the fake Slack.
    fetchFile: (url) => fetch(url.replace("https://files.slack.com/", fileHost), { signal: AbortSignal.timeout(60_000) }),
  },
});

const server = createServer();
relay.attach(server);
await new Promise<void>((r) => server.listen(cfg.port, "127.0.0.1", r));
const admin = adminServer({
  relay,
  db,
  startedAt: Date.now(),
  password: cfg.adminPassword,
  hosts: [],
  log,
  recentLog: () => [],
  settings: [],
  settingsWarnings: [],
  restartCommand: "",
  invitesLocalOnly: true,
});
await new Promise<void>((r) => admin.listen(0, "127.0.0.1", r));

// ---- Measuring ------------------------------------------------------------------------------------
const eld = monitorEventLoopDelay({ resolution: 10 });
eld.enable();
const ms = (ns: number) => Math.round((ns / 1e6) * 10) / 10;
/** Sends the parent this process's numbers (and starts a new event-loop window). */
function report(final = false): void {
  let dbBytes = 0;
  for (const f of [cfg.dbPath, `${cfg.dbPath}-wal`])
    try {
      dbBytes += statSync(f).size;
    } catch {
      // no WAL yet
    }
  const refused: Record<string, number> = {};
  const quota = relay!.quotaView();
  for (const o of quota.topOwners) if (o.refused) refused[o.owner] = o.refused;
  const mem = process.memoryUsage();
  send({
    type: "metrics",
    pid: process.pid,
    at: Date.now(),
    eld: { p50: ms(eld.percentile(50)), p99: ms(eld.percentile(99)), max: ms(eld.max), mean: ms(eld.mean) },
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    dbBytes,
    refused,
    troubleLines,
    troubleSamples,
    rateLimitLines,
    edits: { waiting: quota.edits.waiting, saved: quota.edits.saved, delayed: quota.edits.delayed },
    callsByChannel: { ...callsByChannel },
    ...(final ? { final: true } : {}),
  });
  eld.reset();
}
const metrics = setInterval(report, 5000);

// The negative control: a relay whose event loop stalls 300 ms every 2 s must fail the run.
if (cfg.sabotage === "block")
  setInterval(() => {
    const end = Date.now() + 300;
    while (Date.now() < end) {
      // busy on purpose
    }
  }, 2000);

process.on("message", (m: { type: string; event?: Record<string, unknown>; eventId?: string }) => {
  if (m.type === "slack" && m.event) void relay!.onSlackMessage(m.event, m.eventId).catch((err) => log("onSlackMessage failed", err));
  if (m.type === "stop") void shutdown();
});

/** Like main.ts on SIGTERM: stop the relay (it waits for work in hand), then the servers. */
async function shutdown(): Promise<void> {
  clearInterval(metrics);
  await relay!.stop();
  // Last numbers, including anything stopping logged.
  report(true);
  server.closeAllConnections();
  admin.closeAllConnections();
  await new Promise((r) => server.close(r));
  await new Promise((r) => admin.close(r));
  db.close();
  // Exit once the final report has gone (IPC messages are sent in order; the callback fires when sent).
  if (process.send) process.send({ type: "bye" }, () => process.exit(0));
  else process.exit(0);
}

send({ type: "ready", port: cfg.port, adminPort: (admin.address() as AddressInfo).port });
