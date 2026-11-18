// Every user-facing line Cookie says lives in src/copy/, so the personality is tuned in one place.

export type Rand = () => number;

/**
 * Placeholder reaction for Cookie's custom emoji (the winking cookie). The Slack adapter swaps it
 * for the configured COOKIE_EMOJI, or :cookie: when there isn't one. A plain "cookie" reaction is
 * randomly shown as either the custom emoji or :cookie:.
 */
export const SIGNATURE_REACTION = "cookie-signature";

export function pick<T>(items: readonly T[], rand: Rand = Math.random): T {
  return items[Math.floor(rand() * items.length) % items.length]!;
}

export interface Opening {
  /** Slack emoji name (no colons) added to the user's message. */
  reaction: string;
  /** First line of the status message, or null when no reply is needed. */
  reply: string | null;
  /** False for messages that need no agent run (e.g. "thanks!"). */
  run: boolean;
}

interface Rule {
  re: RegExp;
  reaction: string;
  replies: string[] | null;
  run: boolean;
}

// Checked in order; the first match wins.
const RULES: Rule[] = [
  {
    re: /^\W*(thanks?( you)?|thx|ty|cheers|great|awesome|perfect|nice)\b[\s\S]{0,24}$/i,
    reaction: SIGNATURE_REACTION,
    replies: null,
    run: false,
  },
  {
    re: /\b(urgent|asap|prod(uction)?|live site|on fire|right now)\b/i,
    reaction: "rotating_light",
    replies: ["Hot oven, top of the tray 🔥🍪", "Urgent batch, baking right away 🚨"],
    run: true,
  },
  {
    re: /\b(bug|broken|error|crash(es|ed)?|not working|doesn'?t work|fails?|failing)\b/i,
    reaction: "beetle",
    replies: ["Bug hunt started 🔍 (no crumbs left behind)", "Something's burnt? Checking the oven 🔍🍪"],
    run: true,
  },
  {
    re: /\b(colou?rs?|fonts?|tag ?line|copy|text|image|logo|banner|button|cta|spacing|style|design)\b/i,
    reaction: "art",
    replies: ["Grabbing the icing bag 🎨🍪", "Time to decorate 🎨", "Sprinkles incoming ✨🍪"],
    run: true,
  },
  {
    re: /\?\s*$/,
    reaction: "thinking_face",
    replies: ["Good question, digging through the cookie jar 🤔", "Let me check the recipe book 📖🍪"],
    run: true,
  },
];

const GENERIC: Opening[] = [
  { reaction: "eyes", reply: "Preheating the oven 🍪", run: true },
  { reaction: "cookie", reply: "Mixing the dough… 🥣", run: true },
  { reaction: "saluting_face", reply: "On it, a fresh batch takes a few minutes 🍪", run: true },
];

export function pickOpening(text: string, rand: Rand = Math.random): Opening {
  const trimmed = text.trim();
  for (const rule of RULES) {
    if (rule.re.test(trimmed)) {
      return { reaction: rule.reaction, reply: rule.replies ? pick(rule.replies, rand) : null, run: rule.run };
    }
  }
  return pick(GENERIC, rand);
}

export const lines = {
  batch: (n: number) => `Got your ${n} messages, baking them as one batch. Add more in this thread.`,
  queued: (position: number) =>
    position <= 1 ? "You're next in the oven ⏳🍪" : `The oven's full. You're #${position} in line ⏳🍪`,
  dequeued: "Out of the queue, into the oven 🍪",
  /** Live status line: the agent's own latest note. */
  progressNote: (note: string, minutes?: number) => `⏳ ${minutes ? `(${minutes} min) ` : ""}_${note}_`,
  stillWorking: (minutes: number) => `⏳ Still working (${minutes} min)`,
  heartbeat: (minutes: number, note?: string) =>
    note ? `Still baking (${minutes} min): _${note}_` : `Still baking… (${minutes} min) 🍪`,
  baked: (minutes: number) => `Baked in ${minutes} min 🍪 Answer below.`,
  escalated: "This one needs the big oven, warming it up…",
  interim: (note: string) => `Still baking… ${note}`,
  /** Reply to a check-in, in Cookie's own voice: the note is what it's doing right now. */
  progress: (minutes: number, latest: string) =>
    latest ? `Still on it, ${minutes} min in. ${latest}` : `Still on it, ${minutes} min in. Nothing to show yet, I'll post as soon as there is.`,
  stalled: "I stopped before finishing this one 🫠 Reply `continue` and I'll pick it up from where I left off.",
  draftFollowUp: (who: string, label: string | null) =>
    `${who} the draft change${label ? ` (${label})` : ""} is still waiting here. Want me to finalize it (full checks, then a PR), or keep iterating?`,
  prMerged: (who: string, prUrl: string) =>
    `${who} your change was merged 🎉 (<${prUrl}|pull request>). It'll show up on the dev site after the next deploy.`,
  prClosed: (who: string, prUrl: string) =>
    `${who} heads-up: the <${prUrl}|pull request> was closed without merging. Reply here if you'd like me to pick it up again.`,
  listenOn: "Listening here now: I'll pick up every message in this channel, no tag needed. Say `@cook stop listening` to switch back.",
  listenOff: "Okay, I'll only answer here when someone tags me or calls me by name.",
  addedToBatch: "Noted, I'll fold that in after the current step.",
  followUp: "Back in the oven with your notes 🍪",
  retrying: "Rolling a fresh batch 🔁🍪",
  waitingApproval: "Waiting for a human to approve a step in the kitchen ✋🍪",
  /** Posted once, when a request's PR is first opened (and sent to the channel). */
  prOpened: (who: string, prUrl: string) => `🍪 ${who}, your PR is ready for review: <${prUrl}|pull request>`,
  pickupFailed: "Something went wrong while I was picking that up, so I haven't started on it. Please send it again.",
  notAllowed: "Cookie is in a private pilot right now 🍪🔒 Ask Abhishek to pass your request along.",
  nothingToRetry: "Nothing to retry here, this batch isn't burnt 🍪",
} as const;
