import { existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bolt from "@slack/bolt";
import { INVITE_TTL_MS, RelayDb, ago, rosterLine } from "./db.ts";
import { relayLines } from "../copy/lines.ts";
import { DEFAULT_SCRIPT_BASE, FOLLOW_UP_ACTIONS, Relay, SECRET_ACTION, SECRET_VIEW } from "./relay.ts";
import { WIDGET_ACTION_ID, WIDGET_VIEW } from "../slack/widgets.ts";
import { logRateLimits } from "../slack/transport.ts";
import { expandHome, loadSettings } from "../config.ts";
import { brand, relayHome } from "../brand.ts";
import { adminServer } from "./admin.ts";
import { splitCalls } from "./quota.ts";
import { backupNow, backupSettings, listBackups, scheduleBackups } from "./backup.ts";
import { SlackConnections } from "./connections.ts";
import { VERSION, gitCommit } from "../version.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// The relay's .env wins over the shell, so Slack tokens some other tool left there can't pick the app.
// RELAY_ENV_FILE names another one: the installer's (--own-relay) is <relay home>/.env.
loadSettings(process.env.RELAY_ENV_FILE || path.join(root, ".env"), "");

const env = process.env;
const USER = /^[UW][A-Z0-9]{6,}$/;
// Kept out of the worker's home (brand.ts) so uninstalling a worker on the same machine keeps every pairing.
const dbPath = path.resolve(expandHome(env.RELAY_DB?.trim() || path.join(relayHome(), "relay.db")));
const backups = backupSettings(env, relayHome());

function need(key: string): string {
  const v = env[key]?.trim();
  if (!v) {
    console.error(`Missing ${key} in .env`);
    process.exit(1);
  }
  return v;
}

/** The shortest admin page password accepted. */
const MIN_ADMIN_PASSWORD = 12;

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
  return { scriptBase: env.RELAY_SCRIPT_BASE?.trim() || DEFAULT_SCRIPT_BASE, relayUrl, skills };
}

/** RELAY_ALLOW_EXTERNAL=on: take requests in channels shared with other organisations (off by default). */
function allowExternal(): boolean {
  return /^(on|true|1|yes)$/i.test(env.RELAY_ALLOW_EXTERNAL?.trim() ?? "");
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
  if (auth.user && !env.BOT_HANDLE) env.BOT_HANDLE = auth.user;
  const db = new RelayDb(dbPath, Date.now, (line) => log(line));
  const token = need("SLACK_BOT_TOKEN");
  // The Socket Mode connection's state, for /ready. Bolt keeps the client on its receiver; if a
  // Bolt update moves it, /ready falls back to "connected once app.start() returned".
  let slackUp = false;
  const socket = (app as unknown as { receiver?: { client?: { on?: (e: string, f: (data?: unknown) => void) => void } } }).receiver?.client;
  socket?.on?.("connected", () => (slackUp = true));
  for (const e of ["disconnected", "reconnecting"]) socket?.on?.(e, () => (slackUp = false));
  // A second relay on the same Slack app: Slack's hello frame says how many connections the app
  // has. Listening before app.start(), so the first hello (the one that matters after a move) is seen.
  const connections = new SlackConnections({
    log,
    warningText: relayLines.extraConnections,
    tellAdmin: (n) => app.client.chat.postMessage({ channel: adminId, text: relayLines.extraConnectionsDm(n) }),
  });
  socket?.on?.("ws_message", (data) => connections.onFrame(data));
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
    allowExternal: allowExternal(),
    adminId,
    quietMs: Number(env.BURST_QUIET_MS) || 15_000,
    guideUrl: env.RELAY_GUIDE_URL?.trim() || "https://github.com/User17745/cookie/blob/main/docs/INSTALL.md",
    invite,
    displayName: env.BOT_DISPLAY_NAME?.trim() || brand.name,
    iconUrl: env.BOT_ICON_URL?.trim() || undefined,
    signatureEmoji: env.BOT_EMOJI?.trim().replace(/^:|:$/g, "") || "cookie",
    slack: {
      call: splitCalls(clients),
      upload: async ({ thread_ts, ...rest }) => {
        // Slack's types want thread_ts present only when posting into a thread.
        await app.client.files.uploadV2(thread_ts ? { ...rest, thread_ts } : rest);
      },
      fetchFile: (url) => fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }),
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

  const port = Number(env.RELAY_PORT) || 8787;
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
  log(`v${VERSION}${commit ? ` (${commit})` : ""} up as <@${auth.user_id}> · listening on 127.0.0.1:${port} · db ${dbPath} · admin ${adminId}`);
  // A copy of relay.db once a day (RELAY_BACKUP=off turns it off; `pnpm relay backup` still works).
  const stopBackups = backups.daily ? scheduleBackups({ db, dir: backups.dir, keep: backups.keep, log }) : () => {};
  if (!backups.daily) log("daily database backup is off (RELAY_BACKUP=off)");

  // The admin page, on its own port on this machine only (never behind the tunnel).
  const adminPort = env.RELAY_ADMIN_PORT?.trim() ? Number(env.RELAY_ADMIN_PORT) : 8788;
  const password = env.RELAY_ADMIN_PASSWORD ?? "";
  const passwordOk = password.length >= MIN_ADMIN_PASSWORD;
  if (adminPort > 0 && !passwordOk) log(`admin page is off: set RELAY_ADMIN_PASSWORD (${MIN_ADMIN_PASSWORD}+ characters) in .env and restart`);
  const adminHosts = (env.RELAY_ADMIN_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const admin =
    adminPort > 0 && passwordOk
      ? adminServer({
          relay,
          db,
          startedAt,
          password,
          hosts: adminHosts,
          log: (line) => log(line),
          recentLog: () => recentLog,
          settings: settings(port, adminPort, adminId),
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
    // Sends batches still being collected before anything closes (sending needs Slack and the db).
    stopBackups();
    await relay.stop();
    server.close();
    admin?.close();
    await app.stop();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

/** The settings the admin page shows. Tokens show only whether they're set. */
function settings(port: number, adminPort: number, adminId: string): Array<{ key: string; value: string }> {
  const set = (k: string) => (env[k]?.trim() ? "set" : "missing");
  const opt = (k: string, fallback: string) => env[k]?.trim() || `${fallback} (default)`;
  return [
    { key: "SLACK_BOT_TOKEN", value: set("SLACK_BOT_TOKEN") },
    { key: "SLACK_APP_TOKEN", value: set("SLACK_APP_TOKEN") },
    { key: "RELAY_ADMIN_SLACK_ID", value: adminId },
    { key: "RELAY_ADMIN_PASSWORD", value: set("RELAY_ADMIN_PASSWORD") },
    { key: "RELAY_ADMIN_HOSTS", value: env.RELAY_ADMIN_HOSTS?.trim() || "none" },
    { key: "RELAY_PORT", value: String(port) },
    { key: "RELAY_ADMIN_PORT", value: String(adminPort) },
    { key: "RELAY_DB", value: dbPath },
    { key: "RELAY_GUIDE_URL", value: opt("RELAY_GUIDE_URL", "the install guide on GitHub") },
    { key: "BOT_HANDLE", value: env.BOT_HANDLE?.trim() || "" },
    { key: "BOT_DISPLAY_NAME", value: opt("BOT_DISPLAY_NAME", brand.name) },
    { key: "BOT_ICON_URL", value: opt("BOT_ICON_URL", "none") },
    { key: "BOT_EMOJI", value: opt("BOT_EMOJI", "cookie") },
    { key: "BURST_QUIET_MS", value: opt("BURST_QUIET_MS", "15000") },
    { key: "RELAY_ALLOW_EXTERNAL", value: allowExternal() ? "on" : "off (default)" },
    { key: "RELAY_BACKUP", value: backups.daily ? "daily" : "off" },
    { key: "RELAY_BACKUP_DIR", value: backups.dir },
    { key: "RELAY_BACKUP_KEEP", value: String(backups.keep) },
    { key: "Follow-up ask, private-value form, buttons", value: "on (set in relay.ts)" },
  ];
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

function admin(cmd: string, args: string[]): void {
  // Changes from the command line are logged as security lines too (to this terminal).
  const db = new RelayDb(dbPath, Date.now, (line) => console.log(`[relay] ${line}`));
  const [user, ...rest] = args;
  try {
    if (cmd === "list") {
      const rows = db.roster();
      if (!rows.length) console.log("Nobody is allowed yet.");
      for (const r of rows) console.log(rosterLine(r));
      for (const p of db.pauses()) console.log(`paused: ${p.scope === "*" ? "everywhere" : p.scope}${p.reason ? ` (${p.reason})` : ""} since ${ago(p.at)}`);
      return;
    }
    if (cmd === "audit") {
      const n = Number(user) || 50;
      const rows = db.auditLog(n);
      if (!rows.length) console.log("No admin changes recorded yet.");
      for (const r of rows)
        console.log(
          `${new Date(r.at).toISOString().slice(0, 16).replace("T", " ")}  ${r.action.padEnd(7)} ${r.target}  by ${r.actor}${r.detail ? `  (${r.detail})` : ""}`,
        );
      return;
    }
    if (cmd === "pause" || cmd === "resume") {
      const scope = user === "all" ? "*" : user;
      if (!scope || (scope !== "*" && !/^[CGD][A-Z0-9]{6,}$/.test(scope))) {
        console.error(`Usage: pnpm relay ${cmd} <channel ID, e.g. C0123ABCD, or "all">${cmd === "pause" ? " [reason]" : ""}`);
        process.exitCode = 1;
        return;
      }
      const where = scope === "*" ? "everywhere" : `in ${scope}`;
      if (cmd === "pause") {
        db.pause(scope, rest.join(" ").trim() || undefined, "admin");
        console.log(`New requests ${where} are held back now (runs already going carry on). Undo: pnpm relay resume ${user}`);
      } else console.log(db.resume(scope, "admin") ? `New requests ${where} go through again.` : `New requests ${where} weren't paused.`);
      return;
    }
    if (!user || !USER.test(user)) {
      console.error(`Usage: pnpm relay ${cmd} <Slack member ID, e.g. U0123ABCD>`);
      process.exitCode = 1;
      return;
    }
    if (cmd === "allow") {
      db.allow(user, "admin");
      console.log(`${user} can now pair a worker. They run the installer, DM @${brand.handle} the code it shows, then press Confirm on the bot's reply.`);
      console.log(`To skip the code, send them an invite instead: pnpm relay invite ${user} (or Allow on the admin page, which DMs it).`);
    } else if (cmd === "invite") {
      // The command line can't DM (the running relay holds the Slack connection): print the message to send.
      db.allow(user, "admin");
      const { token } = db.createInvite(user, "admin");
      db.audit("invite", user, "admin");
      const hours = Math.round(INVITE_TTL_MS / 3_600_000);
      console.log(`${user} is allowed. Send them this in a DM (it works once, for ${hours} hours):\n`);
      console.log(relayLines.invite({ token, ...inviteSettings(), hours }));
    } else {
      db.revoke(user, "admin");
      console.log(`${user} removed. A running relay disconnects their worker on its next message.`);
    }
  } finally {
    db.close();
  }
}

const [cmd] = process.argv.slice(2);
if (cmd === "start") {
  start().catch((err) => {
    console.error("[relay] failed to start", err);
    process.exit(1);
  });
} else if (cmd === "backup") {
  backup();
} else if (["allow", "invite", "revoke", "list", "audit", "pause", "resume"].includes(cmd ?? "")) {
  admin(cmd!, process.argv.slice(3));
} else {
  console.log("Usage: pnpm relay start | allow <U…> | invite <U…> | revoke <U…> | list | audit [n] | pause <C…|all> [reason] | resume <C…|all> | backup");
  process.exitCode = cmd ? 1 : 0;
}
