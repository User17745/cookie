import { existsSync } from "node:fs";
import os from "node:os";
import { createInterface } from "node:readline/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bolt from "@slack/bolt";
import { EVENT_KINDS, type EventKind, INVITE_TTL_MS, RelayDb, ago, rosterLine } from "./db.ts";
import { relayLines } from "../copy/lines.ts";
import { DEFAULT_SCRIPT_BASE, FOLLOW_UP_ACTIONS, PING_MS, Relay, SECRET_ACTION, SECRET_VIEW } from "./relay.ts";
import { WIDGET_ACTION_ID, WIDGET_VIEW } from "../slack/widgets.ts";
import { logRateLimits } from "../slack/transport.ts";
import { loadSettings } from "../config.ts";
import { brand, relayHome } from "../brand.ts";
import { adminPasswordProblem, adminServer, isLoopbackUrl, normalizeSlackId, parseDuration, relayCli } from "./admin.ts";
import { splitCalls } from "./quota.ts";
import { BackupStatus, backupFromPage, backupNow, listBackups, scheduleBackups } from "./backup.ts";
import { SlackConnections, socketEvents } from "./connections.ts";
import { relaySettings, restartCommand } from "./settings.ts";
import { VERSION, gitCommit } from "../version.ts";
import { FILE_TRANSFER_MS } from "../shared/protocol.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// The relay's .env wins over the shell, so Slack tokens some other tool left there can't pick the app.
// RELAY_ENV_FILE names another one: the installer's (--own-relay) is <relay home>/.env.
const envFile = process.env.RELAY_ENV_FILE || path.join(root, ".env");
loadSettings(envFile, "");
/** How this relay's commands are typed, for the messages below. */
const CLI = relayCli({ envFile: process.env.RELAY_ENV_FILE, mainPath: fileURLToPath(import.meta.url), node: process.execPath, platform: process.platform });

const env = process.env;
const USER = /^[UW][A-Z0-9]{6,}$/;
/** Where the settings live, for settings.ts. */
const places = { envFile, home: os.homedir(), relayHome: relayHome() };
/** The settings as every command uses them (see settings.ts); bad values have fallen back to defaults. */
const settings = relaySettings(env, places);
// Kept out of the worker's home (brand.ts) so uninstalling a worker on the same machine keeps every pairing.
const dbPath = settings.values.dbPath;
const backups = settings.values.backups;

function need(key: string): string {
  const v = env[key]?.trim();
  if (!v) {
    console.error(`Missing ${key} in .env`);
    process.exit(1);
  }
  return v;
}

/** The relay's latest log lines, for the admin page. */
const recentLog: string[] = [];
const RECENT_LOG_LINES = 300;

/** Writes a relay log line, and keeps it for the admin page. */
function log(message: string, err?: unknown): void {
  const extra = err === undefined || err === "" ? "" : ` ${err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err)}`;
  recentLog.push(`${new Date().toISOString().slice(0, 19).replace("T", " ")}  ${message}${extra}`);
  if (recentLog.length > RECENT_LOG_LINES) recentLog.splice(0, recentLog.length - RECENT_LOG_LINES);
  console.log(`[relay] ${message}`, err ?? "");
}

/**
 * What invites need from the settings: where install.sh/.ps1 are served, this relay's address for
 * workers (RELAY_PUBLIC_URL, required: there's no default relay), and a skills repo to install
 * instead of the default one (RELAY_SKILLS, optional).
 */
function inviteSettings(): { scriptBase: string; relayUrl: string; skills?: string } {
  const relayUrl = need("RELAY_PUBLIC_URL").replace(/\/+$/, "");
  if (!/^(https?|wss?):\/\/[^\s/]+/.test(relayUrl)) {
    console.error(`RELAY_PUBLIC_URL must be this relay's address for workers, like https://relay.example.com (got "${relayUrl}")`);
    process.exit(1);
  }
  const skills = env.RELAY_SKILLS?.trim() || undefined;
  if (skills && !/^[\w.-]+\/[\w.-]+$/.test(skills)) {
    console.error(`RELAY_SKILLS must be a GitHub repo as owner/name (got "${skills}")`);
    process.exit(1);
  }
  return { scriptBase: settings.values.scriptBase || DEFAULT_SCRIPT_BASE, relayUrl, skills };
}

async function start(): Promise<void> {
  const startedAt = Date.now();
  // What's live, for the log, /ready and the admin page: read once, never per request.
  const commit = gitCommit(root);
  const adminId = need("RELAY_ADMIN_SLACK_ID");
  const invite = inviteSettings();
  const app = new bolt.App({ token: need("SLACK_BOT_TOKEN"), appToken: need("SLACK_APP_TOKEN"), socketMode: true, logLevel: bolt.LogLevel.INFO });
  // Two clients over the same token: Bolt's (posts, edits, reactions, uploads, forms) and one for
  // reads (src/relay/quota.ts). On a 429 a client pauses all its calls, so someone's agent paging a
  // long channel no longer holds up everyone's replies. Keep the log level at INFO or above.
  const clients = { posts: app.client, reads: new bolt.webApi.WebClient(need("SLACK_BOT_TOKEN"), { logLevel: bolt.LogLevel.INFO }) };
  // The relay is made below (it needs auth.test's answer); 429s before then are only logged.
  let relay: Relay | undefined;
  for (const scope of ["posts", "reads"] as const)
    logRateLimits(clients[scope], (m) => log(m), Date.now, { scope, onLimit: (method, sec) => relay?.rateLimited(scope, method, sec) });
  const auth = await app.client.auth.test();
  // Messages tell people to tag the bot by its real Slack handle (BOT_HANDLE overrides).
  const slackHandle = !env.BOT_HANDLE?.trim() && auth.user ? auth.user : undefined;
  if (auth.user && !env.BOT_HANDLE) env.BOT_HANDLE = auth.user;
  // A setting that was set wrong has fallen back to its default: say so once, at start.
  for (const row of settings.rows) if (row.problem) log(`setting ${row.key}: ${row.problem}`);
  for (const warning of settings.warnings) log(`warning: ${warning}`);
  const db = new RelayDb(dbPath, Date.now, (line) => log(line));
  /** Logs a line, and keeps it in relay.db's events when it's a security line (see recordSecurityLine). */
  const logAndKeep = (line: string) => {
    log(line);
    try {
      db.recordSecurityLine(line);
    } catch (err) {
      log("couldn't record a security line in relay.db", err);
    }
  };
  const token = need("SLACK_BOT_TOKEN");
  // The Socket Mode connection's state, for /ready. Bolt keeps the client on its receiver; if a
  // Bolt update moves it, /ready falls back to "connected once app.start() returned".
  let slackUp = false;
  const socket = (app as unknown as { receiver?: { client?: { on?: (e: string, f: (data?: unknown) => void) => void } } }).receiver?.client;
  // Drops and returns are kept in relay.db's events too, so "a restart or a Slack drop?" has an answer later.
  const socketChanged = socketEvents({
    record: (detail) => {
      try {
        db.recordEvent({ kind: "relay", detail });
      } catch (err) {
        log("couldn't record a Slack connection change in relay.db", err);
      }
    },
  });
  socket?.on?.("connected", () => {
    slackUp = true;
    socketChanged(true);
  });
  for (const e of ["disconnected", "reconnecting"])
    socket?.on?.(e, () => {
      slackUp = false;
      socketChanged(false);
    });
  // A second relay on the same Slack app: Slack's hello frame says how many connections the app
  // has. Listening before app.start(), so the first hello (the one that matters after a move) is seen.
  const connections = new SlackConnections({
    log: logAndKeep,
    warningText: relayLines.extraConnections,
    tellAdmin: (n) => app.client.chat.postMessage({ channel: adminId, text: relayLines.extraConnectionsDm(n) }),
  });
  socket?.on?.("ws_message", (data) => connections.onFrame(data));
  // A socket the client gave up on (a network drop) can stay in Slack's count for about 45 s.
  socket?.on?.("close", () => connections.onSocketClosed());
  if (!socket?.on) log("can't watch Slack's connection count with this Bolt version: a second relay on the app won't be spotted");
  relay = new Relay({
    log,
    slackConnected: () => slackUp,
    slackConnections: () => connections.status(),
    build: { version: VERSION, commit },
    db,
    botUserId: auth.user_id ?? "",
    botId: auth.bot_id ?? undefined,
    teamId: auth.team_id ?? undefined,
    allowExternal: settings.values.allowExternal,
    adminId,
    quietMs: settings.values.quietMs,
    guideUrl: settings.values.guideUrl,
    invite,
    displayName: settings.values.displayName,
    iconUrl: settings.values.iconUrl,
    signatureEmoji: settings.values.signatureEmoji,
    slack: {
      call: splitCalls(clients),
      upload: async ({ thread_ts, ...rest }) => {
        // Slack's types want thread_ts present only when posting into a thread.
        await app.client.files.uploadV2(thread_ts ? { ...rest, thread_ts } : rest);
      },
      // A big video can take a while: a long ceiling, and the relay stops it sooner if the worker hangs up.
      fetchFile: (url, signal) =>
        fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.any([AbortSignal.timeout(FILE_TRANSFER_MS), ...(signal ? [signal] : [])]),
        }),
    },
  });
  app.event("message", async ({ event, body }) => relay.onSlackMessage(event as unknown as Record<string, unknown>, (body as { event_id?: string }).event_id));
  // A join or leave changes whether a channel is solo (where untagged messages count as requests).
  app.event("member_joined_channel", async ({ event }) => relay.onMembershipChange(event.channel));
  app.event("member_left_channel", async ({ event }) => relay.onMembershipChange(event.channel));
  // Yes / No on a follow-up ask. Always acknowledged, so Slack never shows an error on the button.
  app.action(new RegExp(`^(${FOLLOW_UP_ACTIONS.yes}|${FOLLOW_UP_ACTIONS.no})$`), async ({ ack, action, body, respond }) => {
    await ack();
    const a = action as { action_id?: string; value?: string };
    const text = await relay.onFollowUpAnswer({ actionId: a.action_id ?? "", value: a.value ?? "", userId: body.user.id });
    await respond({ replace_original: true, text }).catch(() => {});
  });
  // "Enter it privately": open the form at once (the trigger_id lasts 3 seconds). The relay checks
  // the ask and the clicker. Keep Bolt's log level at INFO or above: DEBUG would log form values.
  app.action(SECRET_ACTION, async ({ ack, action, body }) => {
    await ack();
    const b = body as { user: { id: string }; trigger_id?: string; channel?: { id?: string }; message?: { thread_ts?: string; ts?: string } };
    await relay
      .onSecretOpen({
        id: (action as { value?: string }).value ?? "",
        userId: b.user.id,
        triggerId: b.trigger_id ?? "",
        channel: b.channel?.id,
        threadTs: b.message?.thread_ts ?? b.message?.ts,
      })
      .catch((err) => console.log("[relay] couldn't open the private form", err?.data?.error ?? err?.message));
  });
  // The form's submit: only the one field is read, and it's handed straight to the relay to seal.
  app.view(SECRET_VIEW, async ({ ack, view, body }) => {
    const value = (view.state.values as Record<string, Record<string, { value?: string | null }>>).secret?.value?.value ?? "";
    const error = relay.onSecretSubmit({ id: view.private_metadata, userId: body.user.id, value });
    await ack(error ? { response_action: "errors", errors: { secret: error } } : undefined);
  });

  // Widget buttons and menus on workers' messages (src/slack/widgets.ts). Always acknowledged first.
  app.action(WIDGET_ACTION_ID, async ({ ack, action, body, respond }) => {
    await ack();
    const a = action as { action_id?: string; value?: string; selected_option?: { value?: string } };
    const b = body as {
      user: { id: string };
      trigger_id?: string;
      channel?: { id?: string };
      message?: { ts?: string };
      container?: { is_ephemeral?: boolean };
    };
    const handled = await relay
      .onWidgetClick({
        actionId: a.action_id ?? "",
        value: a.value ?? a.selected_option?.value,
        userId: b.user.id,
        triggerId: b.trigger_id,
        channel: b.channel?.id,
        ts: b.container?.is_ephemeral ? undefined : b.message?.ts,
      })
      .catch((err) => {
        console.log("[relay] widget click failed", err?.data?.error ?? err?.message);
        return false;
      });
    // A private prompt (a pasted link) goes away once answered; it can only be edited through respond.
    // It stays when the click didn't get through (worker offline): it's shown only once a day.
    if (handled && b.container?.is_ephemeral) await respond({ delete_original: true }).catch(() => {});
  });
  app.view(WIDGET_VIEW, async ({ ack, view, body }) => {
    const errors = relay.onWidgetSubmit({ privateMetadata: view.private_metadata, userId: body.user.id, state: view.state.values as never });
    await ack(errors ? { response_action: "errors", errors } : undefined);
  });
  app.event("app_home_opened", async ({ event }) => {
    const e = event as { user?: string; tab?: string };
    if (e.tab === "home" && e.user) await relay.onHomeOpened(e.user).catch(() => {});
  });

  const port = settings.values.port;
  const server = createServer();
  relay.attach(server);
  await new Promise<void>((resolve) => {
    // A port some other program holds (8787 is also wrangler dev's default): say what to change, not a stack trace.
    server.once("error", (err: NodeJS.ErrnoException) => {
      console.error(
        err.code === "EADDRINUSE"
          ? `Port ${port} is already in use by another program. Set RELAY_PORT in .env to a free port (and point your tunnel at it), then start again.`
          : `The relay couldn't listen on 127.0.0.1:${port}: ${err.message}`,
      );
      process.exit(1);
    });
    server.listen(port, "127.0.0.1", resolve);
  });
  await app.start();
  if (!socket?.on) slackUp = true;
  try {
    db.recordEvent({ kind: "relay", detail: `started version=${VERSION}${commit ? ` commit=${commit}` : ""}` });
  } catch (err) {
    log("couldn't record the start in relay.db", err);
  }
  log(`v${VERSION}${commit ? ` (${commit})` : ""} up as <@${auth.user_id}> · listening on 127.0.0.1:${port} · db ${dbPath} · admin ${adminId}`);
  // A copy of relay.db once a day (RELAY_BACKUP=off turns it off; the backup command still works).
  const backupStatus = new BackupStatus({ enabled: backups.daily, dir: backups.dir });
  const stopBackups = backups.daily ? scheduleBackups({ db, dir: backups.dir, keep: backups.keep, log, status: backupStatus }) : () => {};
  if (!backups.daily) log("daily database backup is off (RELAY_BACKUP=off)");

  // The admin page, on its own port on this machine only (never behind the tunnel). A bad setting
  // turns the page off with a log line saying why; the relay itself carries on.
  // A bad RELAY_ADMIN_PORT was logged above (its row's problem); the page is off then.
  const adminPort = settings.values.adminPort ?? 0;
  const password = env.RELAY_ADMIN_PASSWORD ?? "";
  const passwordProblem = adminPasswordProblem(password, envFile);
  if (adminPort > 0 && passwordProblem) log(passwordProblem);
  const adminHosts = settings.values.adminHosts;
  const admin =
    adminPort > 0 && !passwordProblem
      ? adminServer({
          relay,
          db,
          startedAt,
          password,
          hosts: adminHosts,
          // It keeps sign-ins in relay.db itself; refused ones are only logged (anyone can send one).
          log,
          recentLog: () => recentLog,
          backup: () => backupStatus.view(),
          runBackup: () => backupFromPage({ db, dir: backups.dir, keep: backups.keep, status: backupStatus, log }),
          // Read again now that Slack has said the bot's handle.
          settings: relaySettings(env, { ...places, slackHandle }).rows,
          settingsWarnings: settings.warnings,
          restartCommand: restartCommand({ installed: Boolean(process.env.RELAY_ENV_FILE), platform: process.platform }),
          invitesLocalOnly: isLoopbackUrl(invite.relayUrl),
        })
      : null;
  if (admin) {
    admin.on("error", (err: NodeJS.ErrnoException) =>
      log(
        err.code === "EADDRINUSE"
          ? `the admin page couldn't start: port ${adminPort} is in use. Set RELAY_ADMIN_PORT in .env to a free port.`
          : `the admin page couldn't start on 127.0.0.1:${adminPort}`,
        err.code === "EADDRINUSE" ? undefined : err,
      ),
    );
    admin.listen(adminPort, "127.0.0.1", () => log(`admin page on http://127.0.0.1:${adminPort}${adminHosts.map((h) => ` and https://${h}`).join("")}`));
  }

  const stop = async (signal: string) => {
    console.log(`[relay] ${signal}: stopping`);
    // Sends batches still being collected, and tells the senders of requests still waiting for a
    // worker they're lost, before anything closes (both need Slack and the db).
    stopBackups();
    await relay.stop();
    server.close();
    admin?.close();
    await app.stop();
    // Workers' close events may not arrive before exit: the roster mustn't keep showing them online.
    db.allWorkersOffline("the relay stopped");
    db.close();
    process.exit(0);
  };
  // A promise nobody awaited failing (one worker's odd message, one Slack call) is logged, not
  // allowed to stop the relay: Node would exit on it, taking every worker down at once.
  process.on("unhandledRejection", (err) => console.log("[relay] unhandled rejection", err));
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

/**
 * `pnpm relay backup`: one copy of relay.db into the backup folder now, safe while the relay runs.
 * Refuses when there's no database yet, rather than creating an empty one to back up.
 */
function backup(): void {
  if (!existsSync(dbPath)) {
    console.error(`There's no relay database at ${dbPath} to back up. Set RELAY_DB (or RELAY_ENV_FILE) to the relay's own.`);
    process.exitCode = 1;
    return;
  }
  const db = new RelayDb(dbPath);
  try {
    const { file, removed } = backupNow({ db, dir: backups.dir, keep: backups.keep, now: Date.now() });
    console.log(`Backed up ${dbPath} to ${file}`);
    console.log(
      `${listBackups(backups.dir).length} kept in ${backups.dir} (the newest ${backups.keep})${removed.length ? `; removed ${removed.length} older` : ""}.`,
    );
  } catch (err) {
    console.error(`Couldn't back up ${dbPath} to ${backups.dir}: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

// ---- `pnpm relay <command>` ------------------------------------------------------------------------

/** The commands, in the order help lists them: what each takes and does. */
const COMMANDS: Record<string, { args: string; about: string }> = {
  start: { args: "", about: "run the relay" },
  status: { args: "[--json]", about: "whether the relay on this machine is up (asks 127.0.0.1:RELAY_PORT)" },
  allow: { args: "<U…>", about: "let someone pair a worker with a code" },
  invite: { args: "<U…>", about: "allow someone and print an invite to DM them (pairs with no code)" },
  revoke: { args: "<U…> [--yes]", about: "remove someone and their paired machine" },
  unpair: { args: "<U…> [--yes]", about: "unpair someone's machine and cancel their open invites, keeping them on the list (a new invite pairs them again)" },
  uninvite: { args: "<U…>", about: "cancel someone's open invites, keeping them on the list" },
  list: { args: "[--json]", about: "who's allowed, paired and online, and what's paused" },
  audit: { args: "[n] [--json]", about: "the latest n admin changes (default 50, at most 1000)" },
  events: {
    args: "[n] [--kind request|security|rate_limit|relay] [--request <id>] [--json]",
    about: "the latest n events (default 50, at most 1000): request outcomes, security lines, Slack 429s, relay starts and Slack socket drops",
  },
  pause: { args: "<C…|all> [reason] [--for 30m|1h|2d] [--yes]", about: "refuse new Slack requests in a channel, or everywhere (--for: until then)" },
  resume: { args: "<C…|all>", about: "let new requests through again" },
  backup: { args: "", about: "copy relay.db into the backup folder now" },
  help: { args: "", about: "this list" },
};
/** The commands that read or change relay.db, and the flags each takes. */
const ADMIN_FLAGS: Record<string, string[]> = {
  allow: [],
  invite: [],
  revoke: ["--yes"],
  unpair: ["--yes"],
  uninvite: [],
  list: ["--json"],
  audit: ["--json"],
  events: ["--json", "--kind", "--request"],
  pause: ["--yes", "--for"],
  resume: [],
};
/** Flags that take a value (`--for 1h` or `--for=1h`). */
const VALUE_FLAGS = new Set(["--for", "--kind", "--request"]);
/** The ones that change it. */
const WRITES = new Set(["allow", "invite", "revoke", "unpair", "uninvite", "pause", "resume"]);
/** A request ID as `events --request` takes it. */
const REQUEST_ID = /^[\w.:-]{1,100}$/;
const CHANNEL = /^[CGD][A-Z0-9]{6,}$/;
const MAX_AUDIT_ROWS = 1000;

/** `pnpm relay help`: one line per command, and which database the commands use. */
function help(): void {
  const width = Math.max(...Object.entries(COMMANDS).map(([name, c]) => `${name} ${c.args}`.length));
  console.log(`Usage: ${CLI} <command>\n`);
  for (const [name, c] of Object.entries(COMMANDS)) console.log(`  ${`${name} ${c.args}`.padEnd(width)}  ${c.about}`);
  console.log(`\nMember IDs (U…) and channel IDs (C…) can be pasted as mentions or Slack links.`);
  console.log(`revoke, unpair and pause all ask first in a terminal; --yes skips that. Without a terminal (a script) they go ahead.`);
  console.log(`Database: ${dbPath} (RELAY_DB)`);
}

/** Edit distance between two short words, for "did you mean". */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/**
 * The command someone probably meant, or undefined. A word that starts exactly one command other
 * than `start` means that one (`stat` is `status`, never `start`, which would connect to Slack);
 * otherwise the closest command within 2 edits (`lsit` is `list`), any other before `start` when
 * they're as close (`stauts` is `status`).
 */
function didYouMean(cmd: string): string | undefined {
  const typed = cmd.toLowerCase();
  const names = Object.keys(COMMANDS);
  const starts = names.filter((name) => name !== "start" && name.startsWith(typed));
  if (starts.length === 1) return starts[0];
  const near = names.map((name) => ({ name, d: distance(typed, name) })).filter((n) => n.d <= 2);
  return near.sort((a, b) => a.d - b.d || Number(a.name === "start") - Number(b.name === "start"))[0]?.name;
}

function unknownCommand(cmd: string): void {
  const near = didYouMean(cmd);
  console.error(`unknown command '${cmd}'${near ? `. Did you mean '${near}'?` : ""} See: ${CLI} help`);
  process.exitCode = 1;
}

/** Prints the problem to stderr and sets exit code 1. */
function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

/** A time as "2026-12-05 09:30 UTC". */
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Asks a yes/no question in a terminal; true for y or yes. */
async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

/**
 * The commands that read or change relay.db. Arguments are checked before the database is opened,
 * and a missing database is refused rather than created. Changes are logged as security lines (to
 * stderr) and recorded in the audit log as "admin".
 */
async function admin(cmd: string, args: string[]): Promise<void> {
  const usage = `Usage: ${CLI} ${cmd} ${COMMANDS[cmd]!.args}`.trimEnd();
  // Flags first, with their values (`--for 1h`, `--for=1h`), so a value never reads as a word.
  const flags: string[] = [];
  const values: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      words.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    flags.push(name);
    if (!VALUE_FLAGS.has(name)) continue;
    const value = eq > 0 ? a.slice(eq + 1) : args[++i];
    if (value === undefined || value === "" || value.startsWith("--")) return fail(`${usage}\n${name} needs a value.`);
    values[name] = value;
  }
  const allowed = ADMIN_FLAGS[cmd]!;
  const badFlag = flags.find((f) => !allowed.includes(f));
  if (badFlag) return fail(`${CLI} ${cmd} doesn't take ${badFlag}${allowed.length ? ` (it takes ${allowed.join(", ")})` : ""}.`);
  const asJson = flags.includes("--json");
  const yes = flags.includes("--yes");

  // Arguments first: nothing is opened for a typo.
  let user = "";
  let scope = "";
  let count = 50;
  let pauseMs: number | undefined;
  let kind: EventKind | undefined;
  if (cmd === "allow" || cmd === "invite" || cmd === "revoke" || cmd === "unpair" || cmd === "uninvite") {
    if (words.length !== 1) return fail(`${usage}\n${words.length ? "One member ID at a time." : "Which member? e.g. U0123ABCD"}`);
    user = normalizeSlackId(words[0]!);
    if (!USER.test(user)) return fail(`${usage}\n"${words[0]}" isn't a Slack member ID (they look like U0123ABCD).`);
  } else if (cmd === "pause" || cmd === "resume") {
    if (!words.length || (cmd === "resume" && words.length > 1)) return fail(`${usage}\ne.g. C0123ABCD, or "all"`);
    const given = normalizeSlackId(words[0]!);
    if (given !== "all" && !CHANNEL.test(given)) return fail(`${usage}\n"${words[0]}" isn't a channel ID (they look like C0123ABCD) or "all".`);
    scope = given === "all" ? "*" : given;
    if (values["--for"] !== undefined) {
      pauseMs = parseDuration(values["--for"]);
      if (pauseMs === undefined) return fail(`${usage}\n--for takes a length like 30m, 1h or 2d (1 minute to 7 days); "${values["--for"]}" isn't one.`);
    }
  } else if (cmd === "list") {
    if (words.length) return fail(`${usage}\nlist takes no arguments.`);
  } else if (cmd === "audit" || cmd === "events") {
    if (words.length > 1) return fail(`${usage}\n${cmd} takes one number at most.`);
    if (words.length) {
      count = Number(words[0]);
      if (!/^\d+$/.test(words[0]!) || count < 1 || count > MAX_AUDIT_ROWS) return fail(`${usage}\nn is a whole number from 1 to ${MAX_AUDIT_ROWS}.`);
    }
    if (values["--kind"] !== undefined) {
      if (!EVENT_KINDS.includes(values["--kind"] as EventKind)) return fail(`${usage}\n--kind is one of ${EVENT_KINDS.join(", ")}.`);
      kind = values["--kind"] as EventKind;
    }
    if (values["--request"] !== undefined && !REQUEST_ID.test(values["--request"])) return fail(`${usage}\n"${values["--request"]}" isn't a request ID.`);
  }
  if (cmd === "revoke" && user === normalizeSlackId(env.RELAY_ADMIN_SLACK_ID ?? "")) {
    return fail(`${user} is the relay's admin (RELAY_ADMIN_SLACK_ID); change that setting instead.`);
  }
  if (!existsSync(dbPath)) return fail(`No relay database at ${dbPath}. Start the relay once, or set RELAY_DB.`);
  // Checked before anything is written: a bad RELAY_PUBLIC_URL stops here.
  const invite = cmd === "invite" ? inviteSettings() : undefined;
  if (process.stdin.isTTY && !yes) {
    const question =
      cmd === "revoke"
        ? `Revoke ${user} and unpair their machine?`
        : cmd === "unpair"
          ? `Unpair ${user}'s machine? They stay on the list.`
          : cmd === "pause" && scope === "*"
            ? "Pause new Slack requests everywhere? They are refused (the sender is told to try again later), not queued; work already running, stop, buttons and Jira/GitHub jobs carry on."
            : "";
    if (question && !(await confirm(question))) return fail("Nothing changed.");
  }
  if (WRITES.has(cmd)) console.error(`Using ${dbPath}`);
  // Changes from the command line are logged as security lines too (to stderr).
  const db = new RelayDb(dbPath, Date.now, (line) => console.error(`[relay] ${line}`));
  try {
    if (cmd === "list") return list(db, asJson);
    if (cmd === "audit") return audit(db, count, asJson);
    if (cmd === "events") return events(db, count, { kind, requestId: values["--request"] }, asJson);
    if (cmd === "pause") {
      const where = scope === "*" ? "everywhere" : `in ${scope}`;
      const until = pauseMs === undefined ? undefined : Date.now() + pauseMs;
      const replaced = db.pause(scope, words.slice(1).join(" ").trim() || undefined, "admin", until);
      console.log(
        `New Slack requests ${where} are refused now${until ? `, until ${utc(until)}` : ""}${replaced ? " (it was paused already; the reason and end are updated)" : ""}; the sender is told to try again later. Work already running, stop, buttons and Jira/GitHub jobs carry on. Undo: ${CLI} resume ${scope === "*" ? "all" : scope}`,
      );
      return;
    }
    if (cmd === "unpair") {
      if (!db.unpair(user)) return fail(`${user} has no machine paired.`);
      db.audit("unpair", user, "admin");
      console.log(`${user}'s machine is unpaired; they're still on the list. A running relay disconnects their worker within ${PING_MS / 1000} seconds.`);
      // Only the database changes here: the relay tells them when it closes a connected worker.
      console.log(`If their worker is offline, they aren't told (Unpair on the admin page DMs them).`);
      console.log(`To pair them again, send a new invite: ${CLI} invite ${user}`);
      return;
    }
    if (cmd === "uninvite") {
      const cancelled = db.cancelInvites(user, "admin");
      if (!cancelled) return fail(`${user} has no open invite.`);
      console.log(`Cancelled ${cancelled} open invite${cancelled === 1 ? "" : "s"} for ${user}; they're still on the list.`);
      return;
    }
    if (cmd === "resume") return resume(db, scope);
    if (cmd === "allow") {
      db.allow(user, "admin");
      console.log(`${user} can now pair a worker. They run the installer, DM @${brand.handle} the code it shows, then press Confirm on the bot's reply.`);
      console.log(`To skip the code, send them an invite instead: ${CLI} invite ${user} (or Allow on the admin page, which DMs it).`);
      return;
    }
    if (cmd === "invite") {
      // The command line can't DM (the running relay holds the Slack connection): print the message to send.
      const { token } = db.transaction(() => {
        db.allow(user, "admin");
        const created = db.createInvite(user, "admin");
        db.audit("invite", user, "admin");
        return created;
      });
      const hours = Math.round(INVITE_TTL_MS / 3_600_000);
      console.log(`${user} is allowed. Send them this in a DM (it works once, for ${hours} hours):\n`);
      console.log(relayLines.invite({ token, ...invite!, hours }));
      return;
    }
    // revoke
    if (!db.revoke(user, "admin")) return fail(`${user} wasn't allowed, paired or invited.`);
    console.log(`${user} removed. A running relay disconnects their worker within ${PING_MS / 1000} seconds.`);
  } finally {
    db.close();
  }
}

/** `pnpm relay list`: the roster and the pauses. A worker shown online the relay hasn't heard from lately is flagged. */
function list(db: RelayDb, asJson: boolean): void {
  const now = Date.now();
  // The relay pings each worker every PING_MS and records the answer; two missed means it's in doubt.
  const staleAfter = 2 * PING_MS;
  const rows = db.roster();
  const pauses = db.pauses();
  if (asJson) {
    const people = rows.map((r) => ({
      ...r,
      addedAt: iso(r.addedAt),
      pairedAt: iso(r.pairedAt),
      since: iso(r.since),
      lastSeen: iso(r.lastSeen),
      stale: r.online && r.lastSeen !== null && now - r.lastSeen > staleAfter,
    }));
    console.log(JSON.stringify({ people, pauses: pauses.map((p) => ({ ...p, at: iso(p.at), until: iso(p.until) })) }, null, 2));
    return;
  }
  if (!rows.length) console.log("Nobody is allowed yet.");
  for (const r of rows) console.log(rosterLine(r, now, staleAfter));
  for (const p of pauses)
    console.log(
      `paused: ${p.scope === "*" ? "everywhere" : p.scope}${p.reason ? ` (${p.reason})` : ""} since ${ago(p.at, now)}${p.until ? `, until ${utc(p.until)}` : ""}`,
    );
}

/** `pnpm relay audit [n]`: the latest admin changes, newest first, times in UTC. */
function audit(db: RelayDb, count: number, asJson: boolean): void {
  const rows = db.auditLog(count);
  if (asJson)
    return void console.log(
      JSON.stringify(
        rows.map((r) => ({ ...r, at: iso(r.at) })),
        null,
        2,
      ),
    );
  if (!rows.length) console.log("No admin changes recorded yet.");
  const width = Math.max(0, ...rows.map((r) => r.action.length));
  for (const r of rows) console.log(`${utc(r.at)}  ${r.action.padEnd(width)}  ${r.target}  by ${r.actor}${r.detail ? `  (${r.detail})` : ""}`);
}

/**
 * `pnpm relay events [n]`: the latest events (filtered by kind and request first), newest first,
 * times in UTC. IDs, outcomes and codes only: the events table keeps no message text or addresses.
 */
function events(db: RelayDb, count: number, filter: { kind?: EventKind; requestId?: string }, asJson: boolean): void {
  const rows = db.eventsWhere(filter, count);
  if (asJson)
    return void console.log(
      JSON.stringify(
        rows.map((r) => ({ ...r, at: iso(r.at) })),
        null,
        2,
      ),
    );
  if (!rows.length) console.log(filter.kind || filter.requestId ? "No events match." : "No events recorded yet.");
  const width = Math.max(0, ...rows.map((r) => r.kind.length));
  for (const r of rows)
    console.log([utc(r.at), r.kind.padEnd(width), r.user, r.channel, r.requestId ? `request ${r.requestId}` : null, r.detail].filter(Boolean).join("  "));
}

/** `pnpm relay resume`: says too when a pause on everything (or on channels) still holds requests back. */
function resume(db: RelayDb, scope: string): void {
  const where = scope === "*" ? "everywhere" : `in ${scope}`;
  if (!db.resume(scope, "admin")) return void console.log(`New requests ${where} weren't paused.`);
  const left = db.pauses();
  if (scope !== "*") {
    const everywhere = left.some((p) => p.scope === "*");
    console.log(`New requests in ${scope} aren't paused any more${everywhere ? `, but everything is still paused (${CLI} resume all).` : "."}`);
    return;
  }
  console.log("New requests everywhere go through again.");
  if (left.length)
    console.log(`Still paused: ${left.map((p) => `${p.scope}${p.reason ? ` (${p.reason})` : ""}`).join(", ")}. Resume each with: ${CLI} resume <channel>`);
}

/**
 * `pnpm relay status [--json]`: asks the relay on this machine for /ready. Exit 1 only when nothing
 * answers like a relay. With --json, prints { up, ready, version, commit?, checks?, error? } to
 * stdout instead (`error`: why it's down).
 */
async function status(args: string[]): Promise<void> {
  const bad = args.find((a) => a !== "--json");
  if (bad) return fail(`${CLI} status takes only --json, not ${bad}.`);
  const asJson = args.includes("--json");
  const port = settings.values.port;
  const where = `127.0.0.1:${port}`;
  /** Down: the message on stderr, or the JSON on stdout; exit 1 either way. */
  const down = (error: string) => {
    if (asJson) console.log(JSON.stringify({ up: false, ready: false, version: null, error }));
    else console.error(`down: ${error}`);
    process.exitCode = 1;
  };
  let res: Response;
  try {
    res = await fetch(`http://${where}/ready`, { signal: AbortSignal.timeout(3000) });
  } catch (err) {
    const why = (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message;
    return down(`nothing answered on ${where} (${why}). Start it with: ${CLI} start`);
  }
  const r = (await res.json().catch(() => null)) as {
    ready?: boolean;
    version?: string;
    commit?: string;
    checks?: Record<string, boolean>;
    warning?: string;
  } | null;
  if (!r || typeof r.ready !== "boolean") return down(`something answered on ${where}, but not a relay (HTTP ${res.status}). Check RELAY_PORT.`);
  if (asJson) {
    const { ready, version = null, commit, checks } = r;
    return void console.log(JSON.stringify({ up: true, ready, version, ...(commit ? { commit } : {}), ...(checks ? { checks } : {}) }));
  }
  const version = r.version ? ` · v${r.version}${r.commit ? ` (${r.commit})` : ""}` : "";
  const failing = Object.entries(r.checks ?? {})
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  console.log(`up on ${where}${version} · ${r.ready ? "ready" : `not ready (${failing.join(", ") || "unknown"} not working)`}`);
  if (r.warning) console.log(`warning: ${r.warning}`);
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
  help();
} else if (cmd === "start") {
  start().catch((err) => {
    console.error("[relay] failed to start", err);
    process.exit(1);
  });
} else if (cmd === "backup") {
  backup();
} else if (cmd === "status") {
  void status(args);
} else if (Object.hasOwn(ADMIN_FLAGS, cmd)) {
  admin(cmd, args).catch((err) => fail(`${CLI} ${cmd} failed: ${(err as Error).message}`));
} else {
  unknownCommand(cmd);
}
