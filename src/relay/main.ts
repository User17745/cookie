// The relay's command line.
//
//   pnpm relay start              run the relay (Slack Socket Mode + the worker endpoint)
//   pnpm relay allow U0123ABCD    let someone pair a worker (their Slack member ID)
//   pnpm relay revoke U0123ABCD   remove them and disconnect their worker
//   pnpm relay list               who's allowed, paired and online (last seen, why it went, version)
//   pnpm relay audit [n]          the latest admin changes (allow, revoke, pair, unpair, pause)
//   pnpm relay pause <C…|all> [why]   hold back new requests in a channel (or everywhere)
//   pnpm relay resume <C…|all>    let them through again
//
// Settings come from the repo's .env: SLACK_BOT_TOKEN, SLACK_APP_TOKEN, RELAY_ADMIN_SLACK_ID,
// and optionally RELAY_PORT (8787), RELAY_DB, RELAY_GUIDE_URL, BOT_DISPLAY_NAME, BOT_ICON_URL,
// BOT_EMOJI, BURST_QUIET_MS. The follow-up ask and the private-value form are always on (see
// relay.ts to change that); both need the Slack app's interactivity on, see slack-manifest.yaml.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bolt from "@slack/bolt";
import { RelayDb, ago, rosterLine } from "./db.ts";
import { FOLLOW_UP_ACTIONS, Relay, SECRET_ACTION, SECRET_VIEW } from "./relay.ts";
import { WIDGET_ACTION_ID, WIDGET_VIEW } from "../slack/widgets.ts";
import { logRateLimits } from "../slack/transport.ts";
import { expandHome } from "../config.ts";
import { OLD_SLUG, brand, relayHome } from "../brand.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));

const env = process.env;
const USER = /^[UW][A-Z0-9]{6,}$/;
// Kept out of the worker's home (brand.ts) so uninstalling a worker on the same machine keeps every pairing.
// Falls back to the home it had before the rename until the installer moves it.
const oldDb = path.join(os.homedir(), `.${OLD_SLUG}-relay`, "relay.db");
const newDb = path.join(relayHome(), "relay.db");
const dbPath = path.resolve(expandHome(env.RELAY_DB?.trim() || (!existsSync(newDb) && existsSync(oldDb) ? oldDb : newDb)));

function need(key: string): string {
  const v = env[key]?.trim();
  if (!v) {
    console.error(`Missing ${key} in .env`);
    process.exit(1);
  }
  return v;
}

async function start(): Promise<void> {
  const adminId = need("RELAY_ADMIN_SLACK_ID");
  const app = new bolt.App({ token: need("SLACK_BOT_TOKEN"), appToken: need("SLACK_APP_TOKEN"), socketMode: true, logLevel: bolt.LogLevel.INFO });
  logRateLimits(app.client, (m) => console.log(`[relay] ${m}`));
  const auth = await app.client.auth.test();
  // Messages tell people to tag the bot by its real Slack handle (BOT_HANDLE overrides).
  if (auth.user && !env.BOT_HANDLE) env.BOT_HANDLE = auth.user;
  const db = new RelayDb(dbPath);
  const token = need("SLACK_BOT_TOKEN");
  // The Socket Mode connection's state, for /ready. Bolt keeps the client on its receiver; if a
  // Bolt update moves it, /ready falls back to "connected once app.start() returned".
  let slackUp = false;
  const socket = (app as unknown as { receiver?: { client?: { on?: (e: string, f: () => void) => void } } }).receiver?.client;
  socket?.on?.("connected", () => (slackUp = true));
  for (const e of ["disconnected", "reconnecting"]) socket?.on?.(e, () => (slackUp = false));
  const relay = new Relay({
    slackConnected: () => slackUp,
    db,
    botUserId: auth.user_id ?? "",
    adminId,
    quietMs: Number(env.BURST_QUIET_MS) || 15_000,
    guideUrl: env.RELAY_GUIDE_URL?.trim() || "https://github.com/User17745/cookie/blob/main/docs/INSTALL.md",
    displayName: env.BOT_DISPLAY_NAME?.trim() || brand.name,
    iconUrl: env.BOT_ICON_URL?.trim() || undefined,
    signatureEmoji: (env.BOT_EMOJI || env.SLACKO_EMOJI)?.trim().replace(/^:|:$/g, "") || "cookie",
    slack: {
      call: (method, args) => app.client.apiCall(method, args),
      upload: async ({ thread_ts, ...rest }) => {
        // Slack's types want thread_ts present only when posting into a thread.
        await app.client.files.uploadV2(thread_ts ? { ...rest, thread_ts } : rest);
      },
      fetchFile: (url) => fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }),
    },
  });
  app.event("message", async ({ event, body }) => relay.onSlackMessage(event as unknown as Record<string, unknown>, (body as { event_id?: string }).event_id));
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
    const b = body as { user: { id: string }; trigger_id?: string; channel?: { id?: string }; message?: { ts?: string }; container?: { is_ephemeral?: boolean } };
    const handled = await relay
      .onWidgetClick({ actionId: a.action_id ?? "", value: a.value ?? a.selected_option?.value, userId: b.user.id, triggerId: b.trigger_id, channel: b.channel?.id, ts: b.container?.is_ephemeral ? undefined : b.message?.ts })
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
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  await app.start();
  if (!socket?.on) slackUp = true;
  console.log(`[relay] up as <@${auth.user_id}> · listening on 127.0.0.1:${port} · db ${dbPath} · admin ${adminId}`);

  const stop = async (signal: string) => {
    console.log(`[relay] ${signal}: stopping`);
    // Sends batches still being collected before anything closes (sending needs Slack and the db).
    await relay.stop();
    server.close();
    await app.stop();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

function admin(cmd: string, args: string[]): void {
  const db = new RelayDb(dbPath);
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
      for (const r of rows) console.log(`${new Date(r.at).toISOString().slice(0, 16).replace("T", " ")}  ${r.action.padEnd(7)} ${r.target}  by ${r.actor}${r.detail ? `  (${r.detail})` : ""}`);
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
      console.log(`${user} can now pair a worker. They run the installer, then DM @${brand.handle} the code it shows.`);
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
} else if (["allow", "revoke", "list", "audit", "pause", "resume"].includes(cmd ?? "")) {
  admin(cmd!, process.argv.slice(3));
} else {
  console.log("Usage: pnpm relay start | allow <U…> | revoke <U…> | list | audit [n] | pause <C…|all> [reason] | resume <C…|all>");
  process.exitCode = cmd ? 1 : 0;
}
