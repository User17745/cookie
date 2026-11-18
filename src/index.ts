import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bolt from "@slack/bolt";
import { loadConfig } from "./config.ts";
import { T3Cli } from "./agent/t3.ts";
import { Store } from "./store/db.ts";
import { Supervisor, isStatusQuestion } from "./runs/supervisor.ts";
import { SlackAdapter } from "./slack/adapter.ts";
import { BurstCollector, quietWindowFor } from "./slack/burst.ts";
import { channelKindOf, route, stripMention, type IncomingMessage } from "./slack/route.ts";
import { lines, pickOpening } from "./copy/lines.ts";
import { classifyTierWithReason, higherTier } from "./agent/tiers.ts";
import { extractForwarded, formatLinked, parseMessageLinks } from "./slack/forwarded.ts";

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
const prSkillPath = path.join(root, "skills", "cookie-pr", "SKILL.md");
const prSkill = existsSync(prSkillPath) ? readFileSync(prSkillPath, "utf8") : "";

// gh lives in ~/.local/bin on this machine, which isn't on the service's PATH.
const ghBin = process.env.GH_BIN || [path.join(os.homedir(), ".local/bin/gh"), "/opt/homebrew/bin/gh", "/usr/local/bin/gh"].find((p) => existsSync(p)) || "gh";
const prState = (prUrl: string) =>
  new Promise<string | null>((resolve) =>
    execFile(ghBin, ["pr", "view", prUrl, "--json", "state", "-q", ".state"], { timeout: 30_000 }, (err, out) =>
      resolve(err ? null : out.trim() || null),
    ),
  );

const supervisor = new Supervisor({ config, store, t3, slack, cookieMode, prSkill, prState });

interface SlackFile {
  id: string;
  name?: string;
  url_private_download?: string;
  url_private?: string;
  size?: number;
}

interface Collected {
  msg: IncomingMessage;
  text: string;
  anchorTs: string;
  rowId?: string;
  files: SlackFile[];
  /** Tags someone else in Cookie's thread without naming Cookie (see route). */
  toOthers?: boolean;
}

const bursts = new BurstCollector<Collected>(
  (item) => quietWindowFor(item.text, config.burstQuietMs),
  (_key, items) => void track(flush(items).catch((err) => flushFailed(items, err))),
);

// Messages being picked up right now (downloading files, reading the thread, starting the
// agent). Shutdown waits for these so a restart doesn't drop a message halfway.
const inFlight = new Set<Promise<void>>();
function track(p: Promise<void>): void {
  inFlight.add(p);
  void p.finally(() => inFlight.delete(p));
}

/** Picking up a message failed: say so in Slack rather than leave only a reaction. */
async function flushFailed(items: Collected[], err: unknown): Promise<void> {
  console.error("[cookie] flush failed", err);
  const last = items.at(-1)!;
  await slack.post(last.msg.channel, last.anchorTs, lines.pickupFailed).catch((e) => console.error("[cookie] couldn't report flush failure", e));
}

async function flush(items: Collected[]): Promise<void> {
  const first = items[0]!;
  const { msg } = first;
  const requester = { id: msg.user!, name: await slack.userName(msg.user!) };
  const texts = items.map((i) => i.text).filter(Boolean);
  if (!texts.length) texts.push("(see the attached files)");
  // Attachments are downloaded into an inbox folder the agent can read.
  const files = items.flatMap((i) => i.files);
  const attachments = files.length
    ? await slack.downloadFiles(files, path.join(config.workspace, "inbox", `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`))
    : [];
  const hasThreadFiles = !!msg.threadTs && msg.threadTs !== msg.ts && !first.rowId;
  const { tier, reason: tierReason } = classifyTierWithReason(texts.join("\n"), attachments.length > 0 || hasThreadFiles);
  let existing = first.rowId ? store.get(first.rowId) : store.findByThread(msg.channel, first.anchorTs);

  // "@Bhanu is this good?" in Cookie's thread is probably for Bhanu: a fast model checks, and
  // Cookie stays quiet unless the message is for it too.
  if (existing && items.every((i) => i.toOthers)) {
    const ids = [...new Set([...texts.join(" ").matchAll(/<@([A-Z0-9]+)/g)].map((m) => m[1]!))];
    const names = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await slack.userName(id)] as const)));
    if (!(await supervisor.isForMe(existing, requester, texts, names))) {
      console.log(`[cookie] ${existing.id}: message tags someone else, not for me`);
      return;
    }
    await slack.react(msg.channel, msg.ts, "eyes");
  }

  if (existing) {
    // Replying under an inline answer: carry on in that thread from now on.
    if (existing.threadTs !== first.anchorTs) {
      existing = store.update(existing.id, { threadTs: first.anchorTs, aliasTs: null, topLevel: 0 });
    }
    // Messages others posted in the thread since Cookie's last reply (e.g. a teammate's feedback
    // with screenshots) only reach Cookie this way: fold them in, files included.
    const convo = await slack.conversation(msg.channel, first.msg.ts, first.anchorTs, config.displayName);
    const lastReply = convo.chat.findLastIndex((c) => c.isBot);
    const since = convo.chat.slice(lastReply + 1).filter((c) => !c.isBot);
    if (since.length) {
      const sinceTs = new Set(since.map((c) => c.ts));
      const sinceFiles = convo.files.filter((f) => sinceTs.has(f.msgTs) && (f.size ?? 0) <= 20 * 1024 * 1024).slice(-10);
      if (sinceFiles.length) {
        attachments.push(
          ...(await slack.downloadFiles(sinceFiles, path.join(config.workspace, "inbox", `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-thread`))),
        );
      }
      texts.unshift(["Posted in this thread since your last reply (context):", ...since.map((c) => `- ${c.who}: ${c.text}`)].join("\n"));
    }
    await supervisor.submitFollowUp(existing, requester, texts, higherTier(tier, existing.tier), attachments);
    return;
  }
  // A new request's thread hangs off the last message of the batch: it's where the person
  // stopped typing, and it keeps the reply next to the most recent part of the request.
  const anchorTs = items.at(-1)!.anchorTs;

  // "Are you on it?" posted at the top level while their work is running: answer with progress
  // instead of starting a new request.
  if (!attachments.length && isStatusQuestion(texts)) {
    const running = store.runningFor(requester.id, msg.channel);
    if (running) {
      await slack.post(msg.channel, anchorTs, await supervisor.progressFor(running));
      return;
    }
  }

  // The agent reads the conversation it was called into and decides what's relevant: the whole
  // thread when called in one, otherwise the channel's recent history, with files downloaded
  // (newest first, up to 10, skipping anything over 20 MB).
  const kind = channelKindOf(msg.channelType);
  const inThread = !!msg.threadTs && msg.threadTs !== msg.ts;
  const convo = await slack.conversation(msg.channel, first.msg.ts, inThread ? msg.threadTs! : null, config.displayName);
  const recentFiles = convo.files.filter((f) => (f.size ?? 0) <= 20 * 1024 * 1024).slice(-10);
  if (recentFiles.length) {
    attachments.push(
      ...(await slack.downloadFiles(recentFiles, path.join(config.workspace, "inbox", `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-chat`))),
    );
  }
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
    tierReason,
    attachments,
    topLevel: !msg.threadTs || msg.threadTs === msg.ts,
    recentChat: convo.chat,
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

// Channels where the operator is the only human: every message there is for Cookie.
const singleHuman = new Map<string, { value: boolean; at: number }>();
async function refreshSingleHuman(channel: string, channelType?: string): Promise<void> {
  if (channelType === "im") return;
  const cached = singleHuman.get(channel);
  if (cached && Date.now() - cached.at < 10 * 60_000) return;
  const humans = await slack.humanMemberCount(channel);
  singleHuman.set(channel, { value: humans === 1, at: Date.now() });
}

app.event("message", async ({ event }) => {
  const e = event as unknown as Record<string, any>;
  // Forwarded messages (and pasted message links) come as attachments: fold their text and
  // files into the request, credited to their author.
  const forwarded = extractForwarded(e.attachments);
  const files: SlackFile[] = [...(Array.isArray(e.files) ? e.files : []), ...forwarded.files];
  const ownText: string = e.text ?? "";
  // Pasted message links (from people allowed to use Cookie): look the messages up and fold
  // them in like forwarded ones, skipping any Slack already unfurled.
  if (e.user && (!config.allowedUserIds || config.allowedUserIds.has(e.user))) {
    const unfurled = new Set(
      (Array.isArray(e.attachments) ? e.attachments : []).map((a: { ts?: string }) => a?.ts).filter(Boolean),
    );
    const linkedParts: string[] = [];
    for (const link of parseMessageLinks(ownText).filter((l) => !unfurled.has(l.ts)).slice(0, 10)) {
      const linked = await slack.linkedMessage(link);
      if (!linked) {
        linkedParts.push(`(A linked Slack message in <#${link.channel}> couldn't be read: Cookie may not be a member of that channel.)`);
        continue;
      }
      linkedParts.push(formatLinked(linked.who, linked.text, linked.files.length));
      files.push(...linked.files);
      for (const reply of linked.replies) {
        linkedParts.push(formatLinked(reply.who, reply.text, reply.files.length, "Reply in that thread"));
        files.push(...reply.files);
      }
    }
    if (linkedParts.length) forwarded.text = [forwarded.text, ...linkedParts].filter(Boolean).join("\n\n");
  }
  const msg: IncomingMessage = {
    channel: e.channel!,
    channelType: e.channel_type,
    user: e.user,
    botId: e.bot_id,
    subtype: e.subtype,
    text: forwarded.text ? `${ownText}\n\n${forwarded.text}`.trim() : ownText,
    ts: e.ts!,
    threadTs: e.thread_ts,
    hasFiles: files.length > 0,
  };

  await refreshSingleHuman(msg.channel, msg.channelType);
  const r = route(msg, {
    botUserId,
    isAllowed: (u) => !config.allowedUserIds || config.allowedUserIds.has(u),
    findThread: (c, ts) => store.findByThread(c, ts),
    hasOpenBurst: (k) => bursts.has(k),
    isNoRun: (t) => !pickOpening(t).run,
    inConversation,
    isListening: (c) => store.isListening(c) || singleHuman.get(c)?.value === true,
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
      if (r.row.status === "failed") {
        await slack.react(msg.channel, msg.ts, "repeat");
        await supervisor.retry(r.row);
        return;
      }
      // "try again" on something that didn't fail: treat it as a follow-up.
      bursts.add(`${msg.channel}:${r.row.threadTs}:${msg.user}`, {
        msg,
        text: stripMention(msg.text, botUserId),
        anchorTs: r.row.threadTs,
        rowId: r.row.id,
        files,
      });
      await slack.react(msg.channel, msg.ts, "eyes");
      return;
    case "listen":
      store.setListening(msg.channel, r.on);
      await slack.react(msg.channel, msg.ts, r.on ? "ear" : "zipper_mouth_face");
      await slack.post(msg.channel, msg.ts, r.on ? lines.listenOn : lines.listenOff);
      return;
    case "collect": {
      const count = bursts.add(r.key, { msg, text: r.text, anchorTs: r.anchorTs, rowId: r.row?.id, files, toOthers: r.toOthers });
      // A message that may be for someone else gets no reaction until Cookie knows it's for it.
      if (!r.toOthers) await slack.react(msg.channel, msg.ts, count === 1 ? pickOpening(r.text).reaction : "eyes");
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
  // Let messages being picked up finish (launchd allows 90 s; see scripts/cookie.sh).
  if (inFlight.size) {
    console.log(`[cookie] waiting for ${inFlight.size} message(s) being picked up`);
    await Promise.race([Promise.allSettled([...inFlight]), new Promise((r) => setTimeout(r, 75_000))]);
  }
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
