import { brand, SLUG } from "../brand.ts";
// Every user-facing line the bot says lives in src/copy/, so the wording is tuned in one place.

export type Rand = () => number;

/**
 * Placeholder reaction for the bot's own emoji. The Slack layer swaps it for the configured
 * BOT_EMOJI, or :+1: when the workspace doesn't have it.
 */
export const SIGNATURE_REACTION = "bot-signature";

export function pick<T>(items: readonly T[], rand: Rand = Math.random): T {
  return items[Math.floor(rand() * items.length) % items.length]!;
}

export interface Opening {
  /** Slack emoji name (no colons) added to the person's message to show it was picked up. */
  reaction: string;
  /** False for messages that need no agent run (e.g. "thanks!"). */
  run: boolean;
}

const PRAISE =
  /\b(thanks?( you)?|thx|ty|cheers|great( job| work)?|awesome|perfect|nice( one| work)?|good job|well done|nailed it|love (it|this)|brilliant|amazing|excellent|fantastic|superb|lgtm|kudos)\b|🙌|🎉|❤️/i;

// Checked in order; the first match wins. Each rule picks one of its reactions at random, so
// The bot doesn't answer every message with the same emoji.
const RULES: Array<{ re: RegExp; reactions: readonly string[] }> = [
  { re: /\b(urgent|asap|prod(uction)? (is )?down|live site|on fire|right now|emergency)\b/i, reactions: ["rotating_light", "zap", "running"] },
  { re: /\b(bug|broken|error|crash(es|ed)?|not working|doesn'?t work|fails?|failing|regression)\b/i, reactions: ["beetle", "bug", "mag", "hammer_and_wrench"] },
  { re: /\b(lighthouse|perf(ormance)?|speed|slow|faster|load time|core web vitals|lcp)\b/i, reactions: ["zap", "racing_car", "stopwatch"] },
  { re: /\b(deploy|release|ship( it)?|merge|pr|pull request|publish|go live)\b/i, reactions: ["rocket", "ship", "package"] },
  { re: /\b(design|colou?r|css|ui|ux|layout|font|logo|banner|image|screenshot|mockup)\b/i, reactions: ["art", "framed_picture", "paintbrush"] },
  { re: /\b(tests?|e2e|qa|coverage|spec)\b/i, reactions: ["test_tube", "microscope", "white_check_mark"] },
  { re: /\b(data|report|numbers?|metrics?|analytics|scores?|dashboard|sql|query)\b/i, reactions: ["bar_chart", "chart_with_upwards_trend", "abacus"] },
  { re: /\b(docs?|readme|copy|wording|write|draft|blog|email|text)\b/i, reactions: ["memo", "pencil2", "writing_hand"] },
  { re: /\?\s*$/, reactions: ["thinking_face", "face_with_monocle", "mag"] },
];
/** "not great", "isn't perfect": a complaint, not praise. */
const NEGATED = /\b(not|isn'?t|wasn'?t|aren'?t|no longer|hardly)\s+(so\s+|very\s+|that\s+)?(great|good|nice|perfect|awesome|amazing|excellent)\b/i;
const DEFAULT_REACTIONS = ["eyes", "saluting_face", "ok_hand", "writing_hand", "handshake"] as const;

/**
 * The reaction for a message that opens a batch, and whether it needs an agent run at all.
 * Praise gets the bot's own emoji; a short thanks or "great job" needs no run.
 */
export function pickOpening(text: string, rand: Rand = Math.random): Opening {
  const trimmed = text.trim();
  if (PRAISE.test(trimmed) && !NEGATED.test(trimmed)) {
    const short = trimmed.length <= 40 && !/\?\s*$/.test(trimmed) && !/\b(can you|could you|please|now|also|but)\b/i.test(trimmed);
    return { reaction: SIGNATURE_REACTION, run: !short };
  }
  for (const rule of RULES) if (rule.re.test(trimmed)) return { reaction: pick(rule.reactions, rand), run: true };
  return { reaction: pick(DEFAULT_REACTIONS, rand), run: true };
}

/** How long the bot waits before reacting, so it doesn't feel instant: 1 to 2 s. */
export function reactionDelayMs(rand: Rand = Math.random): number {
  return 1000 + Math.floor(rand() * 1000);
}

/** How many steps the status timeline shows: the latest done ones plus the current one. */
const TIMELINE_SHOWN = 6;

/** The longest a progress step may be before it's shortened. */
export const STEP_CHARS = 300;

/**
 * Shortens a progress note for the timeline: at a word boundary and ending in "…", so a cut
 * reads as a cut rather than a sentence that stops mid-word.
 */
export function clipStep(note: string, max = STEP_CHARS): string {
  if (note.length <= max) return note;
  const head = note.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  // Fall back to a hard cut when there's no space in the last stretch (e.g. one long URL).
  const cut = space > max * 0.6 ? head.slice(0, space) : head;
  return `${cut.replace(/[\s,;:.–—-]+$/u, "")}…`;
}

/** Adds a progress note to a timeline, merging it into the last step when it's the same note reworded or extended. */
export function addStep(items: readonly string[], note: string): string[] {
  const key = (t: string) =>
    t
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const last = items.at(-1);
  if (last !== undefined) {
    const a = key(last);
    const b = key(note);
    if (a === b) return [...items];
    if (b.startsWith(a) || a.startsWith(b)) return [...items.slice(0, -1), note];
  }
  return [...items, note];
}

/** Heads the finished steps, so it's clear the list runs newest first. */
export const TIMELINE_DONE_LABEL = "_Done so far, latest first:_";

/**
 * The status message as a timeline, newest first: the current step on top with an hourglass and
 * the elapsed time, then the finished steps from latest to oldest. Slack folds long messages to
 * their first lines, so this keeps what's happening now in view. Long runs show only the latest
 * steps. `current` replaces the last step as the live line (e.g. while compacting), leaving every
 * step ticked.
 */
export function renderTimeline(items: readonly string[], minutes?: number, current?: string): string {
  const done = current ? items : items.slice(0, -1);
  const live = current ?? `⏳ _${items.at(-1)}_${minutes ? ` (${minutes} min)` : ""}`;
  const shown = done.slice(-(TIMELINE_SHOWN - 1));
  const hidden = done.length - shown.length;
  if (!shown.length) return live;
  return [
    live,
    TIMELINE_DONE_LABEL,
    ...shown.reverse().map((s) => `✅ ${s}`),
    ...(hidden ? [`_…${hidden} earlier ${hidden === 1 ? "step" : "steps"}_`] : []),
  ].join("\n");
}

export const lines = {
  queued: (position: number) => (position <= 1 ? "⏳ You're next in line." : `⏳ Busy with other requests. You're #${position} in line.`),
  dequeued: "⏳ Starting now.",
  stillWorking: (minutes: number) => `⏳ Still working (${minutes} min)`,
  compacting: "⏳ Tidying up my notes on this conversation so far (it got long). Back in a minute or two.",
  done: (minutes: number) => `Done in ${minutes} min. Answer below.`,
  /** Reply to a check-in: the note is what the agent is doing right now. */
  progress: (minutes: number, latest: string) => (latest ? `⏳ (${minutes} min) _${latest}_` : `⏳ Still on it, ${minutes} min in. Nothing to show yet.`),
  get stalled() {
    return `I stopped before finishing this one. Reply \`@${brand.handle} continue\` and I'll pick it up from where I left off.`;
  },
  draftFollowUp: (who: string, label: string | null) =>
    `${who} the draft change${label ? ` (${label})` : ""} is still waiting here. Want me to finalize it (full checks, then a PR), or keep iterating?`,
  /** The daily skills check found a newer release; the Install update button is under it (src/worker/skills-update.ts). */
  /** With the Install update button; the command too, since a button can expire and no second DM comes. */
  skillsAvailable: (from: string, to: string, repo: string, notes: string, command: string) =>
    `Team skills ${to} is out (you have ${from}), from ${repo}. Have a look at the <${notes}|release notes>, then press Install update if you want it. If the button has expired, run \`${command}\` on this machine.`,
  /** The same, when the relay can't show the button yet: the command that installs it. */
  skillsAvailableRun: (from: string, to: string, repo: string, notes: string, command: string) =>
    `Team skills ${to} is out (you have ${from}), from ${repo}. Have a look at the <${notes}|release notes>. To install it, run \`${command}\` on this machine.`,
  skillsInstallButton: "Install update",
  /** The owner pressed Install update and it went in. */
  skillsUpdated: (from: string, to: string, repo: string) =>
    `Updated your team skills to ${to} (was ${from}), from ${repo}. Agent threads already open keep the old copy; new ones get the update.`,
  skillsInstalling: (to: string) => `⏳ Installing team skills ${to}.`,
  skillsInstallFailed: (to: string) => `Couldn't install team skills ${to}. The worker's log says why. Press Install update to try again.`,
  skillsAlreadyInstalled: (have: string) => `You already have team skills ${have}. Nothing to install.`,
  skillsInstallBusy: "Already installing. I'll say here when it's done.",
  prMerged: (who: string, prUrl: string) => `${who} your change was merged 🎉 (<${prUrl}|pull request>).`,
  prClosed: (who: string, prUrl: string) =>
    `${who} heads-up: the <${prUrl}|pull request> was closed without merging. Reply here if you'd like me to pick it up again.`,
  addedToRun: "Got it. I'll do that next, once I've finished what I'm on.",
  addedToQueue: "Noted, I'll include that when I start.",
  followUp: "⏳ Back on it with your notes.",
  retrying: "⏳ Trying again.",
  /** T3 Code went out of reach mid-run; the run is still followed. */
  outOfReach: (kind: "auth" | "network" | "timeout" | string) =>
    kind === "auth"
      ? "⚠️ T3 Code stopped letting me in, so I can't see how this is going. The agent is probably still working. Open T3 Code to check your login, and I'll carry on from there."
      : "⚠️ I can't reach T3 Code right now, so I can't see how this is going. The agent is probably still working. I'll carry on once I can reach it.",
  stillOutOfReach: "⚠️ I still can't reach T3 Code, so I can't pick this back up yet. Reply `retry` once it's working again.",
  waitingApproval: (link?: string) =>
    `✋ I need something from you before I can carry on. ${link ? `<${link}|Open it in T3 Code>` : "Open T3 Code"} on your computer or phone to answer.`,
  secretAskFailed: "I couldn't open the private form in Slack. Reply here to carry on, or enter the value in T3 Code.",
  /** The agent asked for a private value with T3's request_secret card. The value never goes through Slack. */
  waitingSecret: (what: string, link?: string) =>
    `🔒 I need a private detail from you: *${what}*. To keep it safe it doesn't go through Slack: ${link ? `<${link}|enter it in T3 Code>` : "enter it in T3 Code"} on your computer or phone.`,
  /** Posted once, when a request's PR is first opened (and sent to the channel). */
  prOpened: (who: string, prUrl: string) => `${who}, your PR is ready for review: <${prUrl}|pull request>`,
  pickupFailed: "Something went wrong while I was picking that up, so I haven't started on it. Please send it again.",
  nothingToRetry: "Nothing to retry here: the last run didn't fail.",
  longRunning: (who: string, minutes: number) =>
    `${who} still on this after ${minutes} min. I'll keep going until it's done. If you'd like me to stop, reply \`@${brand.handle} stop\`.`,
  /** The bot can't interrupt a T3 run (T3 doesn't allow it for full-access threads), only stop following it. */
  stopped: (link?: string) =>
    `Stopped. I won't post any more on this. The agent may still finish the step it's on in T3 Code${link ? `; to cut it off now, press stop in <${link}|its T3 thread>` : ""}. Reply \`@${brand.handle} retry\` to pick it up again.`,
  nothingToStop: "Nothing to stop here: I'm not working on anything in this thread.",
  stopButton: "⏹️ Stop",
  stopConfirm: { title: "Stop this request?", text: "I'll stop following it and post nothing more. You can reply `retry` to pick it up again.", yes: "Stop" },
  openInT3: "Open in T3 ↗",
  retryButton: "🔁 Retry",
  /** What a failure message becomes once its Retry is pressed (its button goes). */
  retryPressed: (failure: string | null) => (failure ? `${failure}\n→ 🔁 Retry pressed.` : "🔁 Retry pressed."),
  /** What it becomes when the owner replies with something else instead of retrying. */
  retryPassed: (failure: string | null) => (failure ? `${failure}\n→ Carried on with your next message.` : "→ Carried on with your next message."),
  /** A request ended its turn with a question for its owner. */
  waitingForYou: (who: string) => `${who} waiting for your answer. Press ✍️ Answer, or reply in this thread. ✅ Done if there's nothing more to do.`,
  answerButton: "✍️ Answer",
  answerIntro: "Your answer goes to the agent, in this thread.",
  doneButton: "✅ Done",
  doneConfirm: { title: "Close this request?", text: "It stops waiting for you. Reply in the thread any time to pick it up again.", yes: "Close it" },
  /** What a used Answer / Done button's message becomes. */
  answered: "✍️ Answered. The agent is on it.",
  closedByOwner: "✅ Closed. Reply in the thread any time to pick it up again.",
  waitStale: "That button was for an earlier turn, so nothing happened. Use the latest one, or reply in the thread.",
  /** A follow-up the agent named (its title is the agent's, masked when posted). */
  followUpItem: (n: number, title: string) => `📌 Follow-up ${n}: ${title}`,
  fileIssueButton: "📝 File an issue",
  fileJiraButton: "🎫 File a Jira ticket",
  dismissButton: "Dismiss",
  followUpFiling: (n: number, title: string, where: "issue" | "jira") =>
    `📌 Follow-up ${n}${title ? `: ${title}` : ""}\n→ Asked the agent to file ${where === "issue" ? "an issue" : "a Jira ticket"}.`,
  followUpDismissed: (n: number, title: string) => `📌 Follow-up ${n}${title ? `: ${title}` : ""}\n→ Dismissed.`,
  /** The message a follow-up button sends the agent: its own follow-up, by its title (the agent's words). */
  fileAsk: (title: string, where: "issue" | "jira") =>
    where === "issue"
      ? `Please file a GitHub issue for this follow-up from your earlier reply in this thread, in the repo it's about: "${title}". Reply with its link.`
      : `Please file a Jira ticket for this follow-up from your earlier reply in this thread, in the project it belongs to: "${title}". Reply with its key.`,
  /** A follow-up pressed while the request waits on a question: the question goes first. */
  answerFirst: "This request is waiting on a question first. Answer it (or press ✅ Done), then file this.",
  /** A follow-up button whose title the worker no longer has (it restarted since). */
  followUpGone: (n: number) => `📌 Follow-up ${n}\n→ I no longer have this one's text. Reply in the thread and say what to file.`,
  staleStop: "That Stop button was for an earlier turn, so I didn't stop anything. Use the Stop on the latest status line, or reply `stop`.",
  staleRetry: "That Retry button was for an earlier turn, and there's been more since, so I didn't replay it. Reply `retry` if the latest one failed.",
  /** A DM fresh start: `new` on its own. */
  freshStart: "Fresh start: your next message here begins a new conversation. The last one stays in T3 Code.",
  nothingToRefresh: "Already fresh: your next message here begins a new conversation.",
  /** Some of the owner's own attachments didn't come through; the agent is told the same. */
  filesMissed: (list: string) =>
    `Heads-up: I couldn't get ${list}, so I'm going ahead without ${list.includes(",") ? "them" : "it"}. Re-send smaller files or a link if they matter.`,
  /** Files the agent made that couldn't be posted. */
  mediaMissed: (list: string) => `I couldn't attach ${list} here. ${list.includes(",") ? "They're" : "It's"} in the outputs folder on your machine.`,
} as const;

type UsageRow = { model: string; turns: number; durationMs: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; unmeasured: number };

const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const hours = (ms: number) => (ms >= 3600_000 ? `${(ms / 3600_000).toFixed(1)} h` : `${Math.round(ms / 60_000)} min`);

/**
 * `usage` in a DM: this worker's own turns, from its local metrics. Token counts are what the
 * agent's session logs reported; a subscription's tokens aren't a bill, and turns without figures
 * are counted as unknown rather than zero.
 */
export function usageReport(periods: Array<{ label: string; rows: UsageRow[] }>): string {
  const out: string[] = [];
  for (const { label, rows } of periods) {
    const turns = rows.reduce((n, r) => n + r.turns, 0);
    if (!turns) {
      out.push(`*${label}:* no turns yet.`);
      continue;
    }
    const time = rows.reduce((n, r) => n + r.durationMs, 0);
    out.push(`*${label}:* ${turns} ${turns === 1 ? "turn" : "turns"}, ${hours(time)} of agent time`);
    for (const r of rows) {
      const measured = r.turns - r.unmeasured;
      const tok = measured ? `${tokens(r.inputTokens + r.cacheReadTokens)} in · ${tokens(r.outputTokens)} out` : "tokens unknown";
      out.push(`• ${r.model}: ${r.turns} · ${tok}${measured && r.unmeasured ? ` (${r.unmeasured} without figures)` : ""}`);
    }
  }
  out.push("_From your own machine's records. Token counts are what the agent reported, not a bill._");
  return out.join("\n");
}

const MISSED_REASON = { too_large: "a text file over 50 MB", limit: "only 10 files per message", failed: "the download failed" } as const;

/** "`a.log` (a text file over 50 MB), `b.png` (the download failed)", at most 8 named. The relay masks it like any post. */
export function missedList(missed: ReadonlyArray<{ name: string; reason: keyof typeof MISSED_REASON | string }>): string {
  const shown = missed
    .slice(0, 8)
    .map((m) => `\`${m.name.replace(/`/g, "'").slice(0, 80)}\` (${MISSED_REASON[m.reason as keyof typeof MISSED_REASON] ?? m.reason})`);
  return [...shown, ...(missed.length > 8 ? [`${missed.length - 8} more`] : [])].join(", ");
}

/**
 * A time Slack shows in each reader's own time zone (e.g. "Today at 10:42"), with a UTC fallback
 * for clients that can't.
 */
export function slackTime(ms: number): string {
  const utc = `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `<!date^${Math.floor(ms / 1000)}^{date_short_pretty} at {time}|${utc}>`;
}

/** What the relay knows about a worker's machine, for the pairing and "replaced" messages. */
export interface MachineInfo {
  /** The address it connected from, or "unknown". */
  ip: string;
  version?: string;
}

/** What the relay says. These come from the shared Slack app, not from anyone's worker. */
export const relayLines = {
  /**
   * Whose worker posted a message: the person's real name and their Slack member ID, as plain text
   * (an ID can't be copied by renaming yourself, and plain text notifies nobody).
   */
  forOwner: (name: string, id: string) => (name && name !== id ? `for ${name} (${id})` : `for ${id}`),
  /** `until`: when a timed pause ends by itself (see `pnpm relay pause --for`). */
  paused: (reason?: string, until?: number) =>
    `New requests are paused here ${until ? `until ${slackTime(until)}` : "for now"}${reason ? ` (${reason})` : ""}, so I haven't passed this on. Work already running carries on, and \`stop\` still works. Try again later.`,
  external: `This channel is shared with another organisation, so I haven't passed this on. Ask me in one of this workspace's own channels, or in a DM.`,
  /** A sender whose Slack team isn't this workspace's (a guest from elsewhere, or on Enterprise Grid a sibling workspace). */
  externalSender: (admin: string) =>
    `You're in another Slack workspace or organisation, so I haven't passed this on. If you work here, ask <@${admin}> about it.`,
  /** A worker that stopped (not a machine asleep) and hasn't come back for a while (#110). `since`: when it stopped. */
  workerStopped: (since: number) =>
    `Your ${brand.name} worker stopped at ${slackTime(since)} and hasn't come back, so Slack requests can't reach it and Jira and GitHub ones wait until it's back. If you didn't stop it, run \`node ~/.${SLUG}/app/src/index.ts --doctor\`: it says how to start it again. I'll tell you when it's back.`,
  get workerBack() {
    return `Your ${brand.name} worker is back, and picks up the Jira and GitHub requests that came in meanwhile.`;
  },
  homeOffline: `Your agent's machine is offline, so there's nothing to show yet. This tab fills in once it's back.`,
  linkPrompt: (key: string) => `You linked *${key}*. Hand it to your agent?`,
  linkBuild: "Build it",
  linkTest: "Test it",
  linkDismiss: "Not now",
  notSetUp: (guide: string, relayUrl?: string) =>
    `${brand.name} isn't set up for you yet. See ${guide}${relayUrl ? `; this team's relay is ${relayUrl} (the installer's --relay)` : ""}`,
  get offline() {
    return `Your ${brand.name} is offline (your machine may be asleep). I'll pass this on if it reconnects in the next 2 minutes.`;
  },
  get dropped() {
    return `Your ${brand.name} didn't come back online in time, so this wasn't delivered. Send it again once it's running.`;
  },
  get droppedByAdmin() {
    return `This request was removed before it reached your ${brand.name}. Send it again if you still need it.`;
  },
  /** The admin removed this after it was sent, before the worker said it had it: it may have it, it may not. */
  get maybeDroppedByAdmin() {
    return `This request was removed while it was being passed to your ${brand.name}, so it may not have been delivered. If nothing happens with it, send it again.`;
  },
  /** The relay shut down while this was waiting for the person's worker to come back. */
  get droppedShutdown() {
    return `I had to restart before your ${brand.name} came back online, so this wasn't delivered. Send it again once it's running.`;
  },
  /** The relay shut down after sending this, before the worker said it had it: it may have it, it may not. */
  get maybeDroppedShutdown() {
    return `I had to restart while passing this to your ${brand.name}, so it may not have been delivered. If nothing happens with it, send it again.`;
  },
  /** Replaces a run's ⏳ line once its worker has been offline a while; the worker rewrites it when back. */
  get onHold() {
    return `⏸ Your ${brand.name} went offline (your machine may be asleep), so this is on hold. It carries on once it's back.`;
  },
  get paired() {
    return `Paired. Your ${brand.name} is connected: DM me or tag @${brand.handle} anywhere to use it. To try it now, DM me "what's in my workspace?"`;
  },
  get badCode() {
    return `That code didn't work. Codes work once and expire after 10 minutes; restart your ${brand.name} to get a new one.`;
  },
  /** The reply to `pair NNNN-NNNN`: which machine asked, and Confirm / Cancel. Nothing is paired yet. */
  pairAsk: (code: string, m: MachineInfo & { madeAt: number }, admin: string) =>
    [
      `A machine asked to pair with your account using code \`${code}\`:`,
      `• IP address: ${m.ip}`,
      `• ${brand.name} version: ${m.version ?? "not given"}`,
      `• Code made: ${slackTime(m.madeAt)}`,
      `Confirm only if that's the machine you just set up. If it isn't, press Cancel and tell <@${admin}>.`,
    ].join("\n"),
  pairConfirm: "Confirm",
  pairCancel: "Cancel",
  pairAskConfirmed: "Confirmed. Pairing that machine with you.",
  /** Two people DMed the same code: the other one confirmed it first. */
  pairAskTakenByOther: (admin: string) =>
    `Someone else confirmed this code first, so that machine is paired with them, not you. If it's your machine, tell <@${admin}>.`,
  pairAskCancelled: (admin: string) =>
    `Cancelled. That code won't work any more, and that machine isn't paired with you. If you didn't ask for it, tell <@${admin}>.`,
  get pairAskExpired() {
    return `That pairing request expired. Restart your ${brand.name} to get a new code.`;
  },
  /** A different machine was paired as the person (by code or invite), replacing the one they had. */
  machineReplaced: (m: MachineInfo & { at: number; via: "code" | "invite" }, admin: string) =>
    `A different machine was just paired with your account (by ${m.via}, from IP address ${m.ip}, ${slackTime(m.at)}). It replaced the one you had paired before, which is now disconnected. If this wasn't you, tell <@${admin}> and DM me \`unpair\`.`,
  /** Another connection with the same key took over from a different address. */
  connectionReplaced: (m: MachineInfo & { at: number; previousIp: string }, admin: string) =>
    `Another machine connected with your ${brand.name} key (from IP address ${m.ip}, ${slackTime(m.at)}), so the one on ${m.previousIp} was disconnected. If this wasn't you, tell <@${admin}> and DM me \`unpair\`.`,
  /** The relay refused a worker whose protocol revision is too old (close code 4004). */
  closedOutdated: (guide: string) =>
    `Your ${brand.name} was disconnected: its version is too old for this relay. To update it, run the install command from your invite again (or see ${guide}).`,
  /** The worker speaks an older protocol than the relay: it still works, for now (sent once per revision). */
  updateWorker: (guide: string) =>
    `Your ${brand.name} is older than its relay. It still works, but it's missing newer features and will stop connecting after a later relay update. To update it, run the install command from your invite again (or see ${guide}).`,
  /**
   * The worker's release is older than the relay's (same protocol, so it works): what's newer and
   * how to update, for each OS. At most once a week. `--yes` keeps the settings and the pairing.
   */
  newerVersion: (o: { current: string; latest: string; scriptBase: string; guide: string }) =>
    [
      `A newer ${brand.name} is out: you're on v${o.current}, and v${o.latest} is available. Yours still works, but it's missing the fixes since. To update, run this in a terminal on that machine. It keeps your settings and pairing.`,
      `*macOS / Linux:*\n\`\`\`curl -fsSL ${o.scriptBase}/install.sh | sh -s -- --yes\`\`\``,
      `*Windows (PowerShell):*\n\`\`\`$env:INSTALL_ARGS="--yes"; irm ${o.scriptBase}/install.ps1 | iex\`\`\``,
      `More in ${o.guide}. I'll remind you at most once a week while it's behind.`,
    ].join("\n\n"),
  /** The person was removed from the list while their worker was connected (4003). */
  closedRevoked: (admin: string) => `Your ${brand.name} was disconnected: you were removed from its list. Ask <@${admin}> if that's a mistake.`,
  /** The person was removed from the list while their worker was offline (a revoke from the admin page). */
  removedOffline: (admin: string) =>
    `You were removed from ${brand.name}'s list, so your machine won't get requests from here any more. Ask <@${admin}> if that's a mistake.`,
  /** The admin unpaired the person's machine while their worker was offline. */
  unpairedOffline: (admin: string) =>
    `Your machine's pairing with ${brand.name} was removed, so it won't get requests from here any more. If you didn't expect that, tell <@${admin}>. To pair again, ask them for a new invite.`,
  /** The person's pairing was removed from outside the running relay while connected (4003), or by the admin. */
  closedUnpaired: (admin: string) =>
    `Your ${brand.name} was disconnected: its pairing was removed. If you didn't do that, tell <@${admin}>. To pair again, ask them for a new invite.`,
  /**
   * The invite DM: the one-line install for each OS, carrying a one-use token that pairs the
   * machine as the person it was sent to, with this relay's address (there's no default relay) and
   * the team's skills repo when it has its own.
   */
  invite: (o: { token: string; scriptBase: string; relayUrl?: string; skills?: string; hours: number }) => {
    const args = `--invite ${o.token}${o.relayUrl ? ` --relay ${o.relayUrl}` : ""}${o.skills ? ` --skills ${o.skills}` : ""}`;
    return [
      `You're invited to ${brand.name}: it runs what you ask me on your own machine, with your own Claude seat. To set it up, run this in a terminal. It pairs that machine with you, works once, and expires in ${o.hours} hours.`,
      `*macOS / Linux:*\n\`\`\`curl -fsSL ${o.scriptBase}/install.sh | sh -s -- ${args}\`\`\``,
      `*Windows (PowerShell):*\n\`\`\`$env:INSTALL_ARGS="${args}"; irm ${o.scriptBase}/install.ps1 | iex\`\`\``,
      "Don't share this message: anyone who runs it gets paired as you.",
    ].join("\n\n");
  },
  notAllowed: (admin: string) => `You're not on the ${brand.name} list yet. Ask <@${admin}> to add you.`,
  get unpaired() {
    return `Unpaired. Your ${brand.name} is disconnected; run its setup again to pair a new machine.`;
  },
  get nothingToUnpair() {
    return `There's no ${brand.name} paired with your account.`;
  },
  /** The follow-up ask: an untagged reply soon after the bot answered in a thread. Only the sender sees it. */
  followUpAsk: (n: number) => `Just checking: ${n === 1 ? "was that message" : `were those ${n} messages`} for me? I won't do anything unless you say so.`,
  followUpYes: "Yes",
  followUpNo: "No",
  get followUpSent() {
    return `Got it, passed to your ${brand.name}.`;
  },
  followUpDropped: "Okay, I'll leave those alone.",
  followUpNotYours: "That question was for someone else.",
  secretAsk: (owner: string, label: string) => `<@${owner}> 🔒 I need a private detail from you: *${label}*`,
  secretButton: "Enter it privately",
  get secretFormNote() {
    return `Sent only to your own ${brand.name}, encrypted on the way. It isn't posted in Slack or kept by the relay.`;
  },
  secretSending: (label: string) => `🔒 *${label}*: sending it to your ${brand.name}…`,
  secretSaved: (label: string) => `🔒 *${label}*: received privately. Carrying on.`,
  get secretRetry() {
    return `That didn't reach your ${brand.name}. Please enter it again.`;
  },
  secretLapsed: (label: string) => `🔒 *${label}*: this request expired. Ask again if you still need it.`,
  secretExpired: "That request has expired or was already answered.",
  secretNotYours: "Only the person who asked for this can answer it.",
  secretEmpty: "Please enter a value.",
  secretBusy: "Still sending the last one. Please wait a moment.",
  secretOtherMachine: "This was asked for by a machine that isn't paired with you any more, so it wasn't sent. Ask again from the one you use now.",
  get secretOffline() {
    return `Your ${brand.name} isn't connected right now, so this wasn't sent. Try again once it's running.`;
  },
  get followUpExpired() {
    return `That question has expired or was already answered. Tag @${brand.handle} if you want me on it.`;
  },
  /** On /ready and the admin page while Slack reports more connections for the app than this relay's. */
  extraConnections: (n: number) =>
    `Slack reports ${n} connections for this app: another relay may be running with the same tokens, and each gets only some messages.`,
  /** DMed to the relay's admin, once per relay run, when that's first seen. */
  extraConnectionsDm: (n: number) =>
    `Heads up: Slack reports ${n} connections for this app, so another relay may be running with the same tokens. Slack gives each message to only one of them, so people will miss replies. Stop the other one (docs/RELAY.md, "Moving the relay to another host").`,
} as const;
