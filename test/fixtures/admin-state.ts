// A stand-in relay for the admin page, and the states it's shown in: shared by the admin server's
// tests, the DOM tests and `pnpm admin:preview` (scripts/admin-preview.ts), so all three see the
// same data. Everything here is made up: placeholder member and channel IDs, placeholder names, an
// in-memory relay.db. Nothing reads the real relay's settings, database or log.
import type { AdminOptions } from "../../src/relay/admin.ts";
import { backupName, type BackupView } from "../../src/relay/backup.ts";
import { RelayDb } from "../../src/relay/db.ts";
import type { QuotaView } from "../../src/relay/quota.ts";
import type { InviteResult, Relay } from "../../src/relay/relay.ts";

export const ADMIN = "U0ADMIN01";
export const PERSON = "U0123ABCD";
export const OTHER = "U0SAM0001";
export const NEWCOMER = "U0ALEX001";
export const GONE = "U0GONE001";
export const CHANNEL = "C0123ABCD";
export const DESIGN = "C0DESIGN1";
/** Priya's DM with the bot. */
export const PRIYA_DM = "D0PRIYA01";
/** Placeholder names for the placeholder IDs. */
export const NAMES: Record<string, string> = { [ADMIN]: "Robin", [PERSON]: "Priya", [OTHER]: "Sam", [NEWCOMER]: "Alex" };
/** The fixtures' clock: 1 December 2026, 10:00 UTC. */
export const FIXTURE_NOW = Date.UTC(2026, 11, 1, 10);

const MIN = 60_000;
const HOUR = 60 * MIN;

type AdminView = ReturnType<Relay["adminView"]>;

/** What the fake relay was asked to do, with who asked (the `actor` the admin server passed). */
export interface RelayCall {
  method: "invite" | "revoke" | "unpair" | "dropHeld";
  user: string;
  actor: string;
}

/** The fake relay, its calls, and the live view it answers with (change it to change the page). */
export interface FakeRelay {
  relay: Relay;
  calls: RelayCall[];
  view: AdminView;
  quota: QuotaView;
  /** What `invite` answers; by default the DM went, as on a working relay. Swap it per test. */
  invite: (user: string, actor: string) => Promise<InviteResult>;
  /** Whether a revoke or unpair DM gets through (Slack took it); true by default. */
  dmWorks: boolean;
  /** Names the relay already knows without asking Slack (cachedName). */
  cached: Record<string, string>;
  /** DM channels the relay has seen, by channel: whose DM with the bot it is. */
  dms: Record<string, string>;
}

/** A quiet relay's live view: Slack and the database fine, nobody connected, nothing held. */
function quietView(adminId: string): AdminView {
  return {
    adminId,
    readiness: { ready: true, checks: { slack: true, db: true }, workersConnected: 0, version: "0.0.0" },
    slackConnections: "ok",
    connected: [],
    held: [],
    drops: {},
    delivering: 0,
    pairingWaiting: 0,
  };
}

const quietQuota = (): QuotaView => ({ methods: [], recentLimits: [], paused: [], topOwners: [], edits: { waiting: 0, saved: 0, delayed: 0 } });

/**
 * The parts of Relay the admin server uses. Changes go to the real `db` the way the relay makes
 * them (invite allows, makes an invite and audits it; drop audits), with the actor it was given,
 * so a test can check the server passed the right one.
 */
export function fakeRelay(db: RelayDb, adminId = ADMIN, names: Record<string, string> = {}): FakeRelay {
  const fake: FakeRelay = {
    calls: [],
    dmWorks: true,
    cached: {},
    dms: {},
    view: quietView(adminId),
    quota: quietQuota(),
    invite: async (user, actor) => {
      const alreadyAllowed = !db.allow(user, actor);
      db.createInvite(user, actor);
      db.audit("invite", user, actor);
      return { sent: true, alreadyAllowed, paired: db.hasKey(user) };
    },
    relay: {
      adminView: () => fake.view,
      quotaView: () => fake.quota,
      nameOf: async (user: string) => names[user] ?? user,
      invite: (user: string, actor: string) => {
        fake.calls.push({ method: "invite", user, actor });
        return fake.invite(user, actor);
      },
      // As the relay does: a DM only for someone with a machine paired or connected.
      revoke: async (user: string, actor: string) => {
        fake.calls.push({ method: "revoke", user, actor });
        const connected = fake.view.connected.some((c) => c.owner === user);
        const paired = db.hasKey(user);
        fake.view.connected = fake.view.connected.filter((c) => c.owner !== user);
        fake.view.held = fake.view.held.filter((h) => h.owner !== user);
        const removed = db.revoke(user, actor) || connected;
        return { removed, told: paired || connected ? fake.dmWorks : null };
      },
      unpair: async (user: string, actor: string) => {
        fake.calls.push({ method: "unpair", user, actor });
        const connected = fake.view.connected.some((c) => c.owner === user);
        fake.view.connected = fake.view.connected.filter((c) => c.owner !== user);
        fake.view.held = fake.view.held.filter((h) => h.owner !== user);
        const had = db.unpair(user);
        if (had) db.audit("unpair", user, actor);
        return had || connected ? { unpaired: true, told: fake.dmWorks } : { unpaired: false, told: null };
      },
      cachedName: (user: string) => fake.cached[user],
      dmUser: (channel: string) => fake.dms[channel],
      // As the relay does: a request waiting here, or one sent to a connected worker and not acknowledged.
      dropHeld: async (owner: string, id: string, actor: string) => {
        fake.calls.push({ method: "dropHeld", user: owner, actor });
        const before = fake.view.held.length;
        fake.view.held = fake.view.held.filter((h) => !(h.owner === owner && h.id === id));
        const conn = fake.view.connected.find((c) => c.owner === owner);
        const sent = conn?.unackedRequests.some((r) => r.id === id);
        if (conn && sent) {
          conn.unackedRequests = conn.unackedRequests.filter((r) => r.id !== id);
          conn.unacked = conn.unackedRequests.length;
          conn.oldestUnackedAt = conn.unackedRequests[0]?.sentAt ?? null;
        }
        if (fake.view.held.length === before && !sent) return { dropped: false, told: false };
        db.audit("drop", owner, actor, `request ${id}`);
        return { dropped: true, told: true };
      },
    } as unknown as Relay,
  };
  return fake;
}

/** The states the page can be previewed and tested in. */
export const SCENARIOS = ["empty", "healthy", "degraded"] as const;
export type Scenario = (typeof SCENARIOS)[number];

/** One scenario: the db, the fake relay, and the admin server's options (all but the password). */
export interface AdminFixture {
  db: RelayDb;
  fake: FakeRelay;
  options: Omit<AdminOptions, "password">;
}

/** Settings as the page lists them: placeholders only. */
const SETTINGS: AdminOptions["settings"] = [
  { key: ".env", value: "~/relay-example/.env" },
  { key: "SLACK_BOT_TOKEN", value: "set", source: "env" },
  { key: "SLACK_APP_TOKEN", value: "set", source: "env" },
  { key: "RELAY_ADMIN_SLACK_ID", value: ADMIN, source: "env" },
  { key: "RELAY_ADMIN_PASSWORD", value: "set", source: "env" },
  { key: "RELAY_ADMIN_HOSTS", value: "none", source: "default" },
  { key: "RELAY_PUBLIC_URL", value: "https://relay.example", source: "env" },
  { key: "RELAY_PORT", value: "8787", source: "default" },
  { key: "RELAY_ADMIN_PORT", value: "8788", source: "default" },
  { key: "RELAY_QUIET_MS", value: "1500", source: "env", problem: '"soon" isn\'t a number of milliseconds; using 1500' },
  { key: "RELAY_DB", value: "~/relay-example/relay.db", source: "default" },
];
/** How the preview's made-up relay says to restart (a checkout's). */
const RESTART = "pnpm relay start (after stopping the relay that's running)";

/**
 * The admin page's data for one scenario, on a fixed clock (`now`, FIXTURE_NOW by default):
 * - empty: a relay just set up; nobody allowed, nothing logged.
 * - healthy: three people (two online, one invited), requests running and done, a backup from today.
 * - degraded: everything that needs attention at once (Slack disconnected with extra connections,
 *   a request about to be dropped, one needing input, a revoked worker still connected, an offline
 *   worker with requests on hold, Slack throttling, failing backups, invites for this machine only).
 */
export function adminFixture(scenario: Scenario, now = FIXTURE_NOW): AdminFixture {
  let clock = now;
  const at = (ms: number) => (clock = ms);
  const db = new RelayDb(":memory:", () => clock);
  const fake = fakeRelay(db, ADMIN, NAMES);
  const log: string[] = [];
  const line = (ms: number, text: string) => log.push(`${new Date(ms).toISOString()} ${text}`);
  let backup: BackupView = { enabled: true, lastOkAt: null, lastError: null, lastErrorAt: null, kept: 0 };
  let invitesLocalOnly = false;
  let settingsWarnings: string[] = [];

  if (scenario !== "empty") {
    // Who's allowed, invited and paired.
    for (const [i, user] of [ADMIN, PERSON, OTHER].entries()) {
      at(now - (30 - i) * 24 * HOUR);
      db.allow(user, "admin");
      const { token } = db.createInvite(user, "admin");
      db.audit("invite", user, "admin");
      db.redeemInvite(token, `key-${user}`);
      db.audit("pair", user, user);
    }
    at(now - 2 * HOUR);
    db.allow(NEWCOMER, ADMIN);
    db.createInvite(NEWCOMER, "admin page");
    db.audit("invite", NEWCOMER, "admin page");
    at(now - 3 * HOUR);
    for (const user of [ADMIN, PERSON, OTHER]) db.workerConnected(user, { version: "0.47.0", protocol: 6 });
    fake.view.connected = [ADMIN, PERSON, OTHER].map((owner) => ({ owner, unacked: 0, oldestUnackedAt: null, unackedRequests: [] }));
    // What their workers report.
    at(now - MIN);
    db.replaceRuns(PERSON, [
      { id: "r-run-1", status: "running", source: "slack", channel: CHANNEL, startedAt: now - 4 * MIN, updatedAt: now - MIN, turns: 1 },
      { id: "r-done-1", status: "done", source: "slack", channel: CHANNEL, startedAt: now - 3 * HOUR, updatedAt: now - 2 * HOUR, turns: 2 },
    ]);
    db.replaceRuns(OTHER, [
      { id: "r-jira-1", status: "done", source: "jira", channel: DESIGN, startedAt: now - 5 * HOUR, updatedAt: now - 4 * HOUR, turns: 1 },
    ]);
    for (const [ms, user, id] of [
      [now - 5 * HOUR, OTHER, "r-jira-1"],
      [now - 3 * HOUR, PERSON, "r-done-1"],
      [now - 4 * MIN, PERSON, "r-run-1"],
    ] as const) {
      at(ms);
      db.recordEvent({ kind: "request", user, channel: CHANNEL, requestId: id, detail: "delivered" });
    }
    at(now - 20 * MIN);
    db.pause(DESIGN, "release freeze", ADMIN);
    backup = { enabled: true, lastOkAt: now - 6 * HOUR, lastError: null, lastErrorAt: null, kept: 7 };
    line(now - 3 * HOUR, `worker connected for ${PERSON} (v0.47.0, protocol 6)`);
    line(now - 4 * MIN, `request r-run-1 for ${PERSON}: delivered`);
    fake.view.readiness = { ...fake.view.readiness, workersConnected: 3 };
    fake.quota.methods = [
      { method: "chat.postMessage", client: "posts", lastMinute: 12, tier: 4, limit: 100 },
      { method: "conversations.history", client: "reads", lastMinute: 4, tier: 3, limit: 50 },
    ];
    fake.quota.topOwners = [{ owner: PERSON, calls: 14, refused: 0, refusedBy: {} }];
  }

  if (scenario === "degraded") {
    fake.view.readiness = { ...fake.view.readiness, ready: false, checks: { slack: false, db: true }, slackConnections: 2 };
    fake.view.slackConnections = "extra";
    // Sam's worker went offline with requests still going.
    at(now - 40 * MIN);
    db.replaceRuns(OTHER, [
      { id: "r-held-1", status: "running", source: "slack", channel: DESIGN, startedAt: now - 50 * MIN, updatedAt: now - 45 * MIN, turns: 0 },
      { id: "r-held-2", status: "queued", source: "slack", channel: DESIGN, updatedAt: now - 42 * MIN, turns: 0 },
      { id: "r-fail-1", status: "failed", source: "slack", channel: DESIGN, startedAt: now - 2 * HOUR, updatedAt: now - 50 * MIN, turns: 1 },
    ]);
    db.workerDisconnected(OTHER, "connection lost (code 1006)");
    fake.view.connected = [
      { owner: ADMIN, unacked: 0, oldestUnackedAt: null, unackedRequests: [] },
      {
        owner: PERSON,
        unacked: 2,
        oldestUnackedAt: now - 7 * MIN,
        unackedRequests: [
          { id: "s-1", sentAt: now - 7 * MIN },
          { id: "s-2", sentAt: now - MIN },
        ],
      },
      { owner: GONE, unacked: 0, oldestUnackedAt: null, unackedRequests: [] },
    ];
    fake.view.drops = { [OTHER]: { count24h: 4, recent: [{ at: now - 40 * MIN, reason: "connection lost (code 1006)" }] } };
    // The admin's own request waits for their reply (a teammate's would be a smaller thing on their lane).
    db.replaceRuns(ADMIN, [
      {
        id: "r-input-1",
        status: "needs_input",
        source: "slack",
        channel: CHANNEL,
        channelName: "launch-plan",
        link: `https://example.slack.com/archives/${CHANNEL}/p1700000000000100`,
        startedAt: now - 30 * MIN,
        updatedAt: now - 10 * MIN,
        turns: 1,
      },
    ]);
    db.replaceRuns(PERSON, [
      { id: "r-long-1", status: "running", source: "slack", channel: PRIYA_DM, startedAt: now - 2 * HOUR, updatedAt: now - 5 * MIN, turns: 3 },
    ]);
    // Two requests waiting for Sam's worker, one about to be dropped.
    fake.view.held = [
      { owner: OTHER, id: "q-1", at: now - 110_000, channel: DESIGN, trigger: "mention", messages: 1 },
      { owner: OTHER, id: "q-2", at: now - 20_000, channel: DESIGN, trigger: "dm", messages: 2 },
    ];
    at(now - 15 * MIN);
    db.recordEvent({ kind: "request", user: OTHER, channel: DESIGN, requestId: "q-0", detail: "expired" });
    db.recordEvent({ kind: "rate_limit", detail: "client=posts method=chat.postMessage retry_sec=30" });
    db.recordSecurityLine(`security revoked_key_used user=${GONE}`);
    // What the server side of the revamp adds: an accepted run, the relay's own events, and the
    // newer audit actions (invites cancelled, other sessions signed out, a timed pause that ran out).
    db.recordEvent({ kind: "request", user: ADMIN, channel: CHANNEL, requestId: "q-acc", detail: "delivered" });
    db.recordEvent({ kind: "request", user: ADMIN, channel: CHANNEL, requestId: "q-acc", detail: "accepted run=r-input-1" });
    db.recordEvent({ kind: "relay", detail: "started version=0.47.0" });
    db.recordEvent({ kind: "relay", detail: "slack_disconnected" });
    db.cancelInvites(NEWCOMER, "admin page");
    db.audit("logout_others", "admin page", "admin page", "1 signed out");
    db.pause(CHANNEL, "short freeze", ADMIN, clock + MIN);
    at(now - 13 * MIN);
    db.expirePauses();
    db.pause("*", "Slack incident", ADMIN);
    fake.view.pairingWaiting = 1;
    fake.dms = { [PRIYA_DM]: PERSON };
    // Priya paired a new machine in place of her old one (the note's address is masked on the page).
    db.audit("pair", PERSON, PERSON, "by invite; from 203.0.113.5; replaced the machine paired before");
    // Slack's reads close to their tier's limit.
    fake.quota.methods = [
      { method: "chat.postMessage", client: "posts", lastMinute: 12, tier: 4, limit: 100 },
      { method: "conversations.history", client: "reads", lastMinute: 45, tier: 3, limit: 50 },
    ];
    fake.quota.topOwners = [{ owner: PERSON, calls: 60, refused: 3, refusedBy: { read: 3 }, lowest: { family: "read", tokens: 2.5, capacity: 40 } }];
    settingsWarnings = ["RELAY_ADMIN_HOSTS lists relay.example, RELAY_PUBLIC_URL's own host: the admin page is wherever the public address reaches."];
    fake.quota.paused = [{ client: "posts", until: now + 30_000 }];
    fake.quota.recentLimits = [{ at: now - 15 * MIN, client: "posts", method: "chat.postMessage", retrySec: 30 }];
    backup = { enabled: true, lastOkAt: now - 30 * HOUR, lastError: "disk full", lastErrorAt: now - 6 * HOUR, kept: 3 };
    invitesLocalOnly = true;
    for (let i = 0; i < 150; i++) line(now - (150 - i) * MIN, `worker disconnected for ${OTHER}: connection lost (code 1006), try ${i + 1}`);
  }

  at(now);
  // Oldest first, as the relay's log is (the ISO times sort as text).
  log.sort();
  return {
    db,
    fake,
    options: {
      relay: fake.relay,
      db,
      settings: SETTINGS,
      settingsWarnings,
      restartCommand: scenario === "empty" ? undefined : RESTART,
      invitesLocalOnly,
      startedAt: now - 26 * HOUR,
      recentLog: () => log,
      backup: () => backup,
      // "Back up now" writes nothing: the backup line just shows a fresh backup.
      runBackup: () => {
        backup = { ...backup, lastOkAt: clock, lastError: null, lastErrorAt: null, kept: backup.kept + 1 };
        return { file: backupName(clock), kept: backup.kept };
      },
      now: () => clock,
    },
  };
}
