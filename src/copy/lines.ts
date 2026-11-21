// Every user-facing line Slacko says lives in src/copy/, so the wording is tuned in one place.

export type Rand = () => number;

/**
 * Placeholder reaction for Slacko's own emoji. The Slack layer swaps it for the configured
 * SLACKO_EMOJI (the animated :slacko:), or :+1: when the workspace doesn't have it.
 */
export const SIGNATURE_REACTION = "slacko-signature";

export function pick<T>(items: readonly T[], rand: Rand = Math.random): T {
  return items[Math.floor(rand() * items.length) % items.length]!;
}

export interface Opening {
  /** Slack emoji name (no colons) added to the person's message to show it was picked up. */
  reaction: string;
  /** False for messages that need no agent run (e.g. "thanks!"). */
  run: boolean;
}

// Checked in order; the first match wins.
const RULES: Array<{ re: RegExp } & Opening> = [
  { re: /^\W*(thanks?( you)?|thx|ty|cheers|great|awesome|perfect|nice)\b[\s\S]{0,24}$/i, reaction: SIGNATURE_REACTION, run: false },
  { re: /\b(urgent|asap|prod(uction)?|live site|on fire|right now)\b/i, reaction: "rotating_light", run: true },
  { re: /\b(bug|broken|error|crash(es|ed)?|not working|doesn'?t work|fails?|failing)\b/i, reaction: "beetle", run: true },
  { re: /\?\s*$/, reaction: "thinking_face", run: true },
];

/** The reaction for a message that opens a batch, and whether it needs an agent run at all. */
export function pickOpening(text: string): Opening {
  const trimmed = text.trim();
  for (const rule of RULES) if (rule.re.test(trimmed)) return { reaction: rule.reaction, run: rule.run };
  return { reaction: "eyes", run: true };
}

export const lines = {
  queued: (position: number) => (position <= 1 ? "⏳ You're next in line." : `⏳ Busy with other requests. You're #${position} in line.`),
  dequeued: "⏳ Starting now.",
  /** Live status line: the agent's own latest note. */
  progressNote: (note: string, minutes?: number) => `⏳ ${minutes ? `(${minutes} min) ` : ""}_${note}_`,
  stillWorking: (minutes: number) => `⏳ Still working (${minutes} min)`,
  compacting: "⏳ Tidying up my notes on this conversation so far (it got long). Back in a minute or two.",
  done: (minutes: number) => `Done in ${minutes} min. Answer below.`,
  interim: (note: string) => `⏳ Still working… ${note}`,
  /** Reply to a check-in: the note is what the agent is doing right now. */
  progress: (minutes: number, latest: string) =>
    latest ? `⏳ (${minutes} min) _${latest}_` : `⏳ Still on it, ${minutes} min in. Nothing to show yet.`,
  stalled: "I stopped before finishing this one. Reply `@slacko continue` and I'll pick it up from where I left off.",
  draftFollowUp: (who: string, label: string | null) =>
    `${who} the draft change${label ? ` (${label})` : ""} is still waiting here. Want me to finalize it (full checks, then a PR), or keep iterating?`,
  prMerged: (who: string, prUrl: string) => `${who} your change was merged 🎉 (<${prUrl}|pull request>).`,
  prClosed: (who: string, prUrl: string) =>
    `${who} heads-up: the <${prUrl}|pull request> was closed without merging. Reply here if you'd like me to pick it up again.`,
  addedToRun: "Got it. I'll do that next, once I've finished what I'm on.",
  addedToQueue: "Noted, I'll include that when I start.",
  followUp: "⏳ Back on it with your notes.",
  retrying: "⏳ Trying again.",
  waitingApproval: "✋ Waiting for you to approve a step in T3 Code.",
  /** Posted once, when a request's PR is first opened (and sent to the channel). */
  prOpened: (who: string, prUrl: string) => `${who}, your PR is ready for review: <${prUrl}|pull request>`,
  pickupFailed: "Something went wrong while I was picking that up, so I haven't started on it. Please send it again.",
  nothingToRetry: "Nothing to retry here: the last run didn't fail.",
  longRunning: (who: string, minutes: number) =>
    `${who} still on this after ${minutes} min. I'll keep going until it's done. If you'd like me to stop, reply \`@slacko stop\`.`,
  /** Slacko can't interrupt a T3 run (T3 doesn't allow it for full-access threads), only stop following it. */
  stopped: (link?: string) =>
    `Stopped. I won't post any more on this. The agent may still finish the step it's on in T3 Code${link ? `; to cut it off now, press stop in <${link}|its T3 thread>` : ""}. Reply \`@slacko retry\` to pick it up again.`,
  nothingToStop: "Nothing to stop here: I'm not working on anything in this thread.",
} as const;

/** What the relay says. These come from the shared @slacko app, not from anyone's worker. */
export const relayLines = {
  notSetUp: (guide: string) => `Slacko isn't set up for you yet. See ${guide}`,
  offline: "Your Slacko is offline (your machine may be asleep). I'll pass this on if it reconnects in the next 2 minutes.",
  dropped: "Your Slacko didn't come back online in time, so this wasn't delivered. Send it again once it's running.",
  paired: "Paired. Your Slacko is connected: DM me or tag @slacko anywhere to use it.",
  badCode: "That code didn't work. Codes work once and expire after 10 minutes; restart your Slacko to get a new one.",
  notAllowed: (admin: string) => `You're not on the Slacko list yet. Ask <@${admin}> to add you.`,
  unpaired: "Unpaired. Your Slacko is disconnected; run its setup again to pair a new machine.",
  nothingToUnpair: "There's no Slacko paired with your account.",
} as const;
