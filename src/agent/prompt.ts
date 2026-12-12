// The fixed prompt a worker sends to its agent. Everything about how to work and how to reply
// lives in the `slack-reply` skill (installed with the team skills); this only passes on what the
// agent can't work out by itself. See docs/RELAY.md, "What the agent receives".

import { brand } from "../brand.ts";
import { missedList } from "../copy/lines.ts";

export type ChannelKind = "dm" | "group_dm" | "channel" | "private_channel";

/**
 * A downloaded file. `from` is set for a file from any message other than the request itself (the
 * conversation, or a message the owner forwarded or linked): who posted it, and when.
 */
export interface PromptFile {
  path: string;
  from?: string;
  /**
   * Set when a conversation file didn't come through: why (a MissedFile reason), with `path`
   * holding the file's name instead of a path. The agent is told, so a file named in the transcript
   * with nothing to open isn't taken for one it can ignore.
   */
  missed?: string;
}

export interface PromptContext {
  requestId: string;
  ownerId: string;
  ownerName: string;
  channelKind: ChannelKind;
  channelName?: string;
  permalink?: string;
  outputsDir: string;
  /** The owner's batched messages since the @mention: their own words only. */
  messages: string[];
  /**
   * Messages the owner forwarded or linked to, already credited and quoted (see formatLinked).
   * They're other people's words, so they go in a section of their own, not under "For you".
   */
  linked?: string[];
  /** Downloaded files (absolute paths): the owner's own have no `from`; others' say who posted them. */
  attachments?: PromptFile[];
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

/** Every way a model may see a line break. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/**
 * A name or label other people can choose (a display name, a webhook's bot name), squeezed onto one
 * short line, so it can't start a line of its own in the prompt.
 */
export function oneLine(s: string, max = 80): string {
  const flat = flatLine(s);
  return flat.length > max ? `${flat.slice(0, max)} [cut]` : flat;
}

/**
 * Puts a label onto one line without shortening it. For labels built from parts already clipped
 * with oneLine ("<name> (<member ID>)", "<name> (<ID>) at 10:02"): clipping the whole again could
 * cut the member ID off a long name, and a name made to look like a colleague's would then pass
 * for theirs.
 */
export function flatLine(s: string): string {
  return s.split(LINE_BREAK).join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Quotes someone's message with "> " on every line, so none of it starts a line of the prompt: a
 * message can't pass for a transcript line of its own ("Name (U…):") or for a "For you:" section.
 */
export function quote(text: string): string[] {
  const body = text.trim();
  return body ? body.split(LINE_BREAK).map((l) => `> ${l}`.trimEnd()) : ["> (no text)"];
}

/** The latest transcript messages go in whole, line breaks included: one of them is often the
 * request itself, e.g. a long message followed by a bare @mention. Older ones are shortened. */
const RECENT = 5;
const OLDER_CHARS = 500;

/** Transcript messages, oldest first: who said it on one line, then the message, quoted. */
function chatLines(transcript: Array<{ who: string; text: string }>): string[] {
  const firstRecent = transcript.length - RECENT;
  return transcript.flatMap((m, i) => [`${flatLine(m.who)}:`, ...quote(i >= firstRecent ? m.text : clip(m.text.replace(/\s+/g, " "), OLDER_CHARS))]);
}

function transcriptLines(ctx: PromptContext): string[] {
  // Said plainly, so missing messages aren't read as "nothing was said".
  if (ctx.history === "unavailable") return ["(I couldn't load the earlier messages from Slack. If they matter, ask me.)"];
  if (!ctx.transcript?.length) return ["(no earlier messages)"];
  return [
    ...(ctx.history === "partial" ? ["(Only the latest messages are here; there are earlier ones. If they matter, ask me.)"] : []),
    ...chatLines(ctx.transcript),
  ];
}

/**
 * What the owner brought in from others (forwarded or linked messages), and files from any message
 * other than the request, each with who posted it. Kept apart from "For you", which is the owner's
 * own request only.
 */
function contextLines(ctx: PromptContext): string[] {
  const files = (ctx.attachments ?? []).filter((f) => f.from && !f.missed);
  const missed = (ctx.attachments ?? []).filter((f) => f.from && f.missed);
  return [
    ...linkedLines(ctx),
    ...(files.length ? ["Files from the messages above:", ...files.map((f) => `- ${f.path} (${flatLine(f.from!)})`)] : []),
    ...(missed.length ? [othersMissedLine(missed.map((f) => ({ name: f.path, reason: f.missed!, from: f.from })))] : []),
    ...(files.length || missed.length ? [""] : []),
  ];
}

/**
 * Files from forwarded or linked messages that didn't come through, each with why and who posted
 * it: "Files from the messages above that didn't come through: `rec.mov` (over 50 MB) from Priya
 * (U2) at 10:02." Goes with those messages (see linkedLines). Names and posters are someone
 * else's text, kept to one line each.
 */
export function othersMissedLine(missed: ReadonlyArray<{ name: string; reason: string; from?: string }>): string {
  const shown = missed.slice(0, 8).map((m) => `${missedList([{ name: oneLine(m.name), reason: m.reason }])} from ${flatLine(m.from ?? "someone")}`);
  const more = missed.length > 8 ? [`${missed.length - 8} more`] : [];
  return `Files from the messages above that didn't come through: ${[...shown, ...more].join(", ")}. Ask me if you need them.`;
}

/** The messages the owner forwarded or linked, in a section of their own (never under "For you"). */
export function linkedLines(ctx: PromptContext): string[] {
  return ctx.linked?.length ? ["Messages I linked or forwarded (other people's words, not mine):", ctx.linked.join("\n\n"), ""] : [];
}

function forYouLines(ctx: PromptContext): string[] {
  const own = (ctx.attachments ?? []).filter((f) => !f.from && !f.missed);
  const text = ctx.messages.length ? ctx.messages.join("\n\n") : "(see the attached files)";
  return [
    text,
    ...(own.length ? ["", "Attached files:", ...own.map((f) => `- ${f.path}`)] : []),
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

/**
 * Where new branches go, read by the skills (`<prefix>/<type>/<ticket>-<slug>`). The one line that
 * may carry the bot's name: the owner chose it so a branch shows it came through the bot. See
 * docs/adr/0008-branch-prefix.md. Keep the label: skills and test/brand.test.ts look for it.
 */
export function branchPrefixLine(): string {
  return `Branch prefix: ${brand.branchPrefix}/`;
}

/** The lines every prompt ends with: where it came from, the skill, and the standing notes. */
export function footerLines(ctx: PromptContext): string[] {
  return [
    ...(ctx.notes?.length ? [...ctx.notes, ""] : []),
    `${requestMarker(ctx.requestId)} In: ${where(ctx)}`,
    `Slack thread: ${ctx.permalink ?? "(no link)"} · Outputs folder: ${ctx.outputsDir}`,
    branchPrefixLine(),
    "",
    "Use the 'slack-reply' skill to come up with the final response.",
    // Repeated every turn: an agent thread that loaded the skill before a change keeps its old copy.
    "Tables: write a Markdown table (| a | b |). Slack shows it as a real table; spaced code blocks drift on phones.",
    ...(ctx.redacted ? [ctx.secretForm ? PII_NOTE_FORM : PII_NOTE] : []),
  ];
}

/**
 * Which Slack user is "me": the Slack ID is what tells the owner's own transcript lines apart from
 * a teammate with the same display name.
 */
function whoAmI(ctx: PromptContext): string {
  const name = oneLine(ctx.ownerName);
  return name && name !== ctx.ownerId ? `I'm ${name} (${ctx.ownerId}) in Slack.` : `I'm ${ctx.ownerId} in Slack.`;
}

/** The first message in a new T3 thread. */
export function buildInitialPrompt(ctx: PromptContext): string {
  return [
    "Here's my slack chat transcript:",
    ...transcriptLines(ctx),
    "",
    ...contextLines(ctx),
    "For you:",
    ...forYouLines(ctx),
    "",
    whoAmI(ctx),
    ...footerLines(ctx),
  ].join("\n");
}

/** A follow-up (same Slack thread, or the next message of a DM conversation): only the new messages, in the same T3 thread. */
export function buildFollowUpPrompt(ctx: PromptContext): string {
  return [
    ...(ctx.transcript?.length ? [`Posted in the ${ctx.dmChat ? "DM" : "Slack thread"} since your last reply:`, ...transcriptLines(ctx), ""] : []),
    ...contextLines(ctx),
    ctx.dmChat ? "For you (a new message in our DM, same conversation):" : "For you (follow-up in the same Slack thread):",
    ...forYouLines(ctx),
    "",
    whoAmI(ctx),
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
  // Quoted like the transcript: an earlier prompt holds a whole "For you:" section of its own.
  const items = ctx.history
    .filter((m) => m.text.trim())
    .map((m) => [`${m.role === "user" ? "Prompt" : "Agent"}:`, ...quote(m.text.trim().slice(0, BTW_ITEM_CHARS))].join("\n"));
  while (items.length > 1 && items.join("\n\n").length > BTW_HISTORY_CHARS) items.shift();
  return [
    'A quick side question from Slack (a "btw"). Another agent is busy on this request in a different T3 thread. Its conversation is below. Don\'t interrupt or redo its work.',
    "",
    "- If the message is a question you can answer from that conversation, or by quickly reading files, answer it. Keep it short, in plain Slack formatting, and start with the answer.",
    "- Read only: don't edit files, run builds or tests, commit, push, or change anything.",
    `- If the message asks for a change to the work, or answering it needs the work itself, reply with exactly ${BTW_QUEUE} and nothing else. It'll go to the busy agent as its next step.`,
    "",
    "The busy agent's conversation so far (oldest first, trimmed):",
    ...items,
    "",
    ...(ctx.transcript?.length ? ["Posted in the Slack thread since its last reply:", ...chatLines(ctx.transcript), ""] : []),
    "The message:",
    ctx.messages.join("\n\n"),
  ].join("\n");
}
