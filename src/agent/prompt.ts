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
  /** The conversation before the request (or, for a follow-up, what others posted since the last reply). */
  transcript?: Array<{ who: string; text: string }>;
  /** A follow-up that's a new top-level DM continuing the conversation, not a reply in a thread. */
  dmChat?: boolean;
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

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function transcriptLines(ctx: PromptContext): string[] {
  if (!ctx.transcript?.length) return ["(no earlier messages)"];
  return ctx.transcript.map((m) => `${m.who}: ${clip(m.text.replace(/\s+/g, " "), 500)}`);
}

function forYouLines(ctx: PromptContext): string[] {
  const text = ctx.messages.length ? ctx.messages.join("\n\n") : "(see the attached files)";
  return [text, ...(ctx.attachments?.length ? ["", "Attached files:", ...ctx.attachments.map((p) => `- ${p}`)] : [])];
}

/**
 * Marks which request a prompt belongs to. Usage tracking finds the agent's session log by it
 * (see usage.ts), so keep the two in step through this function.
 */
export function requestMarker(requestId: string): string {
  return `Request: ${requestId} ·`;
}

function footerLines(ctx: PromptContext): string[] {
  return [
    `${requestMarker(ctx.requestId)} From: ${ctx.ownerName} (${ctx.ownerId}) in ${where(ctx)}`,
    `Slack thread: ${ctx.permalink ?? "(no link)"} · Outputs folder: ${ctx.outputsDir}`,
    "",
    "Use the 'slack-reply' skill to come up with the final response.",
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
