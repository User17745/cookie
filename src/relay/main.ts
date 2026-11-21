// The relay's command line.
//
//   pnpm relay start              run the relay (Slack Socket Mode + the worker endpoint)
//   pnpm relay allow U0123ABCD    let someone pair a Slacko (their Slack member ID)
//   pnpm relay revoke U0123ABCD   remove them and disconnect their Slacko
//   pnpm relay list               who's allowed, and who's paired
//
// Settings come from the repo's .env: SLACK_BOT_TOKEN, SLACK_APP_TOKEN, RELAY_ADMIN_SLACK_ID,
// and optionally RELAY_PORT (8787), RELAY_DB, RELAY_GUIDE_URL, BOT_DISPLAY_NAME, BOT_ICON_URL,
// SLACKO_EMOJI, BURST_QUIET_MS.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bolt from "@slack/bolt";
import { RelayDb } from "./db.ts";
import { Relay } from "./relay.ts";
import { expandHome } from "../config.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));

const env = process.env;
const USER = /^[UW][A-Z0-9]{6,}$/;
// Kept out of ~/.slacko so uninstalling a worker on the same machine (rm -rf ~/.slacko) keeps every pairing.
const dbPath = path.resolve(expandHome(env.RELAY_DB?.trim() || "~/.slacko-relay/relay.db"));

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
  const auth = await app.client.auth.test();
  const db = new RelayDb(dbPath);
  const token = need("SLACK_BOT_TOKEN");
  const relay = new Relay({
    db,
    botUserId: auth.user_id ?? "",
    adminId,
    quietMs: Number(env.BURST_QUIET_MS) || 15_000,
    guideUrl: env.RELAY_GUIDE_URL?.trim() || "https://github.com/User17745/slacko/blob/main/docs/INSTALL.md",
    displayName: env.BOT_DISPLAY_NAME?.trim() || "Slacko",
    iconUrl: env.BOT_ICON_URL?.trim() || undefined,
    signatureEmoji: env.SLACKO_EMOJI?.trim().replace(/^:|:$/g, "") || "slacko",
    slack: {
      call: (method, args) => app.client.apiCall(method, args),
      upload: async ({ thread_ts, ...rest }) => {
        // Slack's types want thread_ts present only when posting into a thread.
        await app.client.files.uploadV2(thread_ts ? { ...rest, thread_ts } : rest);
      },
      fetchFile: (url) => fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }),
    },
  });
  app.event("message", async ({ event }) => relay.onSlackMessage(event as unknown as Record<string, unknown>));

  const port = Number(env.RELAY_PORT) || 8787;
  const server = createServer();
  relay.attach(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  await app.start();
  console.log(`[relay] up as <@${auth.user_id}> · listening on 127.0.0.1:${port} · db ${dbPath} · admin ${adminId}`);

  const stop = async (signal: string) => {
    console.log(`[relay] ${signal}: stopping`);
    relay.stop();
    server.close();
    await app.stop();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

function admin(cmd: string, user?: string): void {
  const db = new RelayDb(dbPath);
  try {
    if (cmd === "list") {
      const rows = db.listAllowed();
      if (!rows.length) console.log("Nobody is allowed yet.");
      for (const r of rows) console.log(`${r.user}  ${r.paired ? "paired" : "not paired"}`);
      return;
    }
    if (!user || !USER.test(user)) {
      console.error(`Usage: pnpm relay ${cmd} <Slack member ID, e.g. U0123ABCD>`);
      process.exitCode = 1;
      return;
    }
    if (cmd === "allow") {
      db.allow(user);
      console.log(`${user} can now pair a Slacko. They run the installer, then DM @slacko the code it shows.`);
    } else {
      db.revoke(user);
      console.log(`${user} removed. A running relay disconnects their Slacko on its next message.`);
    }
  } finally {
    db.close();
  }
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "start") {
  start().catch((err) => {
    console.error("[relay] failed to start", err);
    process.exit(1);
  });
} else if (cmd === "allow" || cmd === "revoke" || cmd === "list") {
  admin(cmd, arg);
} else {
  console.log("Usage: pnpm relay start | allow <U…> | revoke <U…> | list");
  process.exitCode = cmd ? 1 : 0;
}
