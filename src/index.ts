import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bolt from "@slack/bolt";
import { loadConfig } from "./config.ts";
import { T3Cli } from "./agent/t3.ts";
import { Store } from "./store/db.ts";
import { Supervisor } from "./runs/supervisor.ts";
import { SlackAdapter } from "./slack/adapter.ts";
import { BurstCollector, quietWindowFor } from "./slack/burst.ts";
import { channelKindOf, route, type IncomingMessage } from "./slack/route.ts";
import { lines, pickOpening } from "./copy/lines.ts";
import { classifyTier } from "./agent/tiers.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));

const config = loadConfig();
const cookieMode = readFileSync(path.join(root, "prompts", "cookie-mode.md"), "utf8");
const store = new Store(config.dbPath);
const t3 = new T3Cli(config.t3Bin);

const app = new bolt.App({
  token: config.slackBotToken,
  appToken: config.slackAppToken,
  socketMode: true,
  logLevel: bolt.LogLevel.INFO,
});
const slack = new SlackAdapter(app.client, {
  username: config.displayName,
  iconUrl: config.iconUrl,
  signatureEmoji: config.signatureEmoji,
});
const supervisor = new Supervisor({ config, store, t3, slack, cookieMode });

interface Collected {
  msg: IncomingMessage;
  text: string;
  anchorTs: string;
  rowId?: string;
}

const bursts = new BurstCollector<Collected>(
  (item) => quietWindowFor(item.text, config.burstQuietMs),
  (_key, items) => void flush(items).catch((err) => console.error("[cookie] flush failed", err)),
);

async function flush(items: Collected[]): Promise<void> {
  const first = items[0]!;
  const { msg } = first;
  const requester = { id: msg.user!, name: await slack.userName(msg.user!) };
  const texts = items.map((i) => i.text);
  const tier = classifyTier(texts.join("\n"));
  let existing = first.rowId ? store.get(first.rowId) : store.findByThread(msg.channel, first.anchorTs);

  if (existing) {
    // Replying under an inline answer: carry on in that thread from now on.
    if (existing.threadTs !== first.anchorTs) {
      existing = store.update(existing.id, { threadTs: first.anchorTs, aliasTs: null, topLevel: 0 });
    }
    await supervisor.submitFollowUp(existing, requester, texts, tier);
    return;
  }
  // A new request's thread hangs off the last message of the batch: it's where the person
  // stopped typing, and it keeps the reply next to the most recent part of the request.
  const anchorTs = items.at(-1)!.anchorTs;
  const kind = channelKindOf(msg.channelType);
  await supervisor.submitNew({
    channel: msg.channel,
    threadTs: anchorTs,
    requester,
    channelKind: kind,
    channelName: kind === "channel" || kind === "private_channel" ? await slack.channelName(msg.channel) : undefined,
    permalink: await slack.permalink(msg.channel, anchorTs),
    messages: texts,
    opening: pickOpening(texts.join("\n")).reply ?? "Preheating the oven 🍪",
    tier,
    topLevel: !msg.threadTs || msg.threadTs === msg.ts,
    // What was said just before, so "the last message was for you" makes sense to the agent.
    recentChat: await slack.recentMessages(msg.channel, first.msg.ts, config.displayName),
  });
}

let botUserId = "";
const notAllowedNotified = new Set<string>();

// Who spoke last at the top level of each channel. If Cookie answered someone moments ago and
// nobody else has spoken since, their next message is for Cookie even without a tag.
const lastTopLevelSpeaker = new Map<string, string>();
function inConversation(channel: string, user: string): boolean {
  if (lastTopLevelSpeaker.get(channel) !== user) return false;
  const last = store.lastAnsweredAt(user, channel);
  return last !== undefined && Date.now() - last < config.conversationWindowMs;
}

app.event("message", async ({ event }) => {
  const e = event as unknown as Record<string, string | undefined>;
  const msg: IncomingMessage = {
    channel: e.channel!,
    channelType: e.channel_type,
    user: e.user,
    botId: e.bot_id,
    subtype: e.subtype,
    text: e.text ?? "",
    ts: e.ts!,
    threadTs: e.thread_ts,
  };

  const r = route(msg, {
    botUserId,
    isAllowed: (u) => !config.allowedUserIds || config.allowedUserIds.has(u),
    findThread: (c, ts) => store.findByThread(c, ts),
    hasOpenBurst: (k) => bursts.has(k),
    isNoRun: (t) => !pickOpening(t).run,
    inConversation,
    isListening: (c) => store.isListening(c),
  });
  const isHumanTopLevel = msg.user && !msg.botId && msg.user !== botUserId && (!msg.threadTs || msg.threadTs === msg.ts);
  if (isHumanTopLevel && !msg.subtype) lastTopLevelSpeaker.set(msg.channel, msg.user!);

  switch (r.kind) {
    case "ignore":
      return;
    case "react_only":
      await slack.react(msg.channel, msg.ts, r.reaction);
      return;
    case "not_allowed":
      if (!notAllowedNotified.has(msg.user!)) {
        notAllowedNotified.add(msg.user!);
        await slack.post(msg.channel, r.replyTs, lines.notAllowed);
      }
      return;
    case "retry":
      await slack.react(msg.channel, msg.ts, "repeat");
      await supervisor.retry(r.row);
      return;
    case "listen":
      store.setListening(msg.channel, r.on);
      await slack.react(msg.channel, msg.ts, r.on ? "ear" : "zipper_mouth_face");
      await slack.post(msg.channel, msg.ts, r.on ? lines.listenOn : lines.listenOff);
      return;
    case "collect": {
      const count = bursts.add(r.key, { msg, text: r.text, anchorTs: r.anchorTs, rowId: r.row?.id });
      await slack.react(msg.channel, msg.ts, count === 1 ? pickOpening(r.text).reaction : "eyes");
      return;
    }
  }
});

async function main(): Promise<void> {
  const auth = await app.client.auth.test();
  botUserId = auth.user_id ?? "";
  await app.start();
  await supervisor.recover();
  setInterval(() => void supervisor.tick(), config.pollIntervalMs);
  console.log(
    `[cookie] ${config.botName} is up as <@${botUserId}> · workspace ${config.workspace} · max ${config.maxConcurrentRuns} runs · access: ${config.allowedUserIds ? `${config.allowedUserIds.size} users` : "everyone"}`,
  );
}

async function shutdown(signal: string): Promise<void> {
  console.log(`[cookie] ${signal}: flushing pending messages and stopping`);
  bursts.flushAll();
  await new Promise((r) => setTimeout(r, 1500));
  await app.stop();
  store.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch((err) => {
  console.error("[cookie] failed to start", err);
  process.exit(1);
});
