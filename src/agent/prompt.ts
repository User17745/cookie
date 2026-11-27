// The fixed prompt a worker sends to its agent. Everything about how to work and how to reply
// lives in the `slack-reply` skill (installed with the team skills); this only passes on what the
// agent can't work out by itself. See docs/RELAY.md, "What the agent receives".

export type ChannelKind = "dm" | "group_dm" | "channel" | "private_channel";

export interface PromptContext {
  requestId: string;
  ownerId: string;
  ownerName: string;
  channelKind: ChannelKind;
  channelName?: string;
  permalink?: string;
  outputsDir: string;
  /** The owner's batched messages since the @mention. */
  messages: string[];
  /** Files attached to those messages, downloaded locally (absolute paths). */
  attachments?: string[];
  /** Files the owner attached that didn't come through, already listed with why. */
  missed?: string;
  /** The conversation before the request (or, for a follow-up, what others posted since the last reply). */
  transcript?: Array<{ who: string; text: string }>;
  /** The transcript isn't everything: "partial" (more messages than were read) or "unavailable" (Slack couldn't be read). */
  history?: "partial" | "unavailable";
  /** A follow-up that's a new top-level DM continuing the conversation, not a reply in a thread. */
  dmChat?: boolean;
  /** Relay mode: personal details in Slack text arrive masked, and the agent is told how to get a real one. */
  redacted?: boolean;
  /** The relay offers the private-value form in Slack. */
  secretForm?: boolean;
  /** Extra lines for this conversation, repeated every turn (e.g. the rules of a Jira job). */
  notes?: string[];
}

export function channelKindOf(channelType: string | undefined): ChannelKind {
  switch (channelType) {
    case "im":
      return "dm";
    case "mpim":
      return "group_dm";
    case "group":
      return "private_channel";
    default:
      return "channel";
  }
}

function where(ctx: PromptContext): string {
  switch (ctx.channelKind) {
    case "dm":
      return "DM";
    case "group_dm":
      return "group DM";
    default:
      return ctx.channelName ? `#${ctx.channelName}` : "a channel";
  }
}

/** Shortens an older message, saying so in words: a plain "…" would read like the person's own
 * trailing dots. */
function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)} [cut here: ${s.length - n} more characters not shown]` : s;
}

/** The latest transcript messages go in whole, line breaks included: one of them is often the
 * request itself, e.g. a long message followed by a bare @mention. Older ones are shortened. */
const RECENT = 5;
const OLDER_CHARS = 500;

function transcriptLines(ctx: PromptContext): string[] {
  // Said plainly, so missing messages aren't read as "nothing was said".
  if (ctx.history === "unavailable") return ["(I couldn't load the earlier messages from Slack. If they matter, ask me.)"];
  if (!ctx.transcript?.length) return ["(no earlier messages)"];
  const firstRecent = ctx.transcript.length - RECENT;
  return [
    ...(ctx.history === "partial" ? ["(Only the latest messages are here; there are earlier ones. If they matter, ask me.)"] : []),
    ...ctx.transcript.map((m, i) =>
      i >= firstRecent ? `${m.who}: ${m.text.trim()}` : `${m.who}: ${clip(m.text.replace(/\s+/g, " "), OLDER_CHARS)}`,
    ),
  ];
}

function forYouLines(ctx: PromptContext): string[] {
  const text = ctx.messages.length ? ctx.messages.join("\n\n") : "(see the attached files)";
  return [
    text,
    ...(ctx.attachments?.length ? ["", "Attached files:", ...ctx.attachments.map((p) => `- ${p}`)] : []),
    // Said as the person would: so an answer without these isn't taken as one that looked at them.
    ...(ctx.missed ? ["", `These files I attached didn't come through: ${ctx.missed}. Ask me if you need them.`] : []),
  ];
}

/**
 * Marks which request a prompt belongs to. Usage tracking finds the agent's session log by it
 * (see usage.ts), so keep the two in step through this function.
 */
export function requestMarker(requestId: string): string {
  return `Request: ${requestId} ·`;
}

/** Tells the agent that Slack text is masked, and how to ask for a real value through the bot's private form. */
export const PII_NOTE_FORM =
  'Personal details in Slack text (email addresses, phone numbers, card, Aadhaar and PAN numbers) are masked, e.g. [email], before they reach you, and masked again in anything you post. If the task needs a real value or a credential, end your turn with status "needs_input" and "secret": {"label": "<what you need, in a few plain words>"} in the reply-result block: I get a private form in Slack, and my answer comes back as your next message with the path of a file holding it. Use it only inside commands (e.g. "$(cat <file>)"); never print, log or post it. For values over 3000 characters, use the request_secret tool instead. Never ask for a value in a normal Slack message.';

/** Tells the agent that Slack text is masked, and how to get a real value without Slack. */
export const PII_NOTE =
  "Personal details in Slack text (email addresses, phone numbers, card, Aadhaar and PAN numbers) are masked, e.g. [email], before they reach you, and masked again in anything you post. If the task truly needs a real value, ask me for it with the request_secret tool (a private card in T3 Code). Never ask for it in Slack, and never post it there.";

/** The lines every prompt ends with: where it came from, the skill, and the standing notes. */
export function footerLines(ctx: PromptContext): string[] {
  return [
    ...(ctx.notes?.length ? [...ctx.notes, ""] : []),
    `${requestMarker(ctx.requestId)} In: ${where(ctx)}`,
    `Slack thread: ${ctx.permalink ?? "(no link)"} · Outputs folder: ${ctx.outputsDir}`,
    "",
    "Use the 'slack-reply' skill to come up with the final response.",
    // Repeated every turn: an agent thread that loaded the skill before a change keeps its old copy.
    "Tables: write a Markdown table (| a | b |). Slack shows it as a real table; spaced code blocks drift on phones.",
    ...(ctx.redacted ? [ctx.secretForm ? PII_NOTE_FORM : PII_NOTE] : []),
  ];
}

/** The first message in a new T3 thread. */
export function buildInitialPrompt(ctx: PromptContext): string {
  return [
    "Here's my slack chat transcript:",
    ...transcriptLines(ctx),
    "",
    "For you:",
    ...forYouLines(ctx),
    "",
    ...footerLines(ctx),
  ].join("\n");
}

/** A follow-up (same Slack thread, or the next message of a DM conversation): only the new messages, in the same T3 thread. */
export function buildFollowUpPrompt(ctx: PromptContext): string {
  return [
    ...(ctx.transcript?.length ? [`Posted in the ${ctx.dmChat ? "DM" : "Slack thread"} since your last reply:`, ...transcriptLines(ctx), ""] : []),
    ctx.dmChat ? "For you (a new message in our DM, same conversation):" : "For you (follow-up in the same Slack thread):",
    ...forYouLines(ctx),
    "",
    ...footerLines(ctx),
  ].join("\n");
}

/** What a quick side agent needs to answer a message sent while the main agent is busy. */
export interface BtwContext {
  /** The busy agent's conversation, oldest first: the prompts it got and what it said. */
  history: Array<{ role: string; text: string }>;
  /** The person's new message(s). */
  messages: string[];
  /** What others posted in the Slack thread since the busy agent's last reply. */
  transcript?: Array<{ who: string; text: string }>;
}

/** Each history entry is clipped, then the oldest entries go until the whole fits. */
const BTW_ITEM_CHARS = 2_000;
const BTW_HISTORY_CHARS = 24_000;
/** The side agent's whole reply when the message is for the busy agent instead. */
export const BTW_QUEUE = "QUEUE";

/**
 * A "btw": the person asked something while their agent is busy. A second agent answers questions
 * right away from the busy agent's conversation; anything that changes the work is handed back
 * (reply QUEUE) and goes to the busy agent as its next turn.
 */
export function buildBtwPrompt(ctx: BtwContext): string {
  const items = ctx.history
    .filter((m) => m.text.trim())
    .map((m) => `${m.role === "user" ? "Prompt" : "Agent"}: ${m.text.trim().slice(0, BTW_ITEM_CHARS)}`);
  while (items.length > 1 && items.join("\n\n").length > BTW_HISTORY_CHARS) items.shift();
  return [
    "A quick side question from Slack (a \"btw\"). Another agent is busy on this request in a different T3 thread. Its conversation is below. Don't interrupt or redo its work.",
    "",
    "- If the message is a question you can answer from that conversation, or by quickly reading files, answer it. Keep it short, in plain Slack formatting, and start with the answer.",
    "- Read only: don't edit files, run builds or tests, commit, push, or change anything.",
    `- If the message asks for a change to the work, or answering it needs the work itself, reply with exactly ${BTW_QUEUE} and nothing else. It'll go to the busy agent as its next step.`,
    "",
    "The busy agent's conversation so far (oldest first, trimmed):",
    ...items,
    "",
    ...(ctx.transcript?.length ? ["Posted in the Slack thread since its last reply:", ...ctx.transcript.map((c) => `${c.who}: ${c.text}`), ""] : []),
    "The message:",
    ctx.messages.join("\n\n"),
  ].join("\n");
}
