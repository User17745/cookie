export type ChannelKind = "dm" | "group_dm" | "channel" | "private_channel";

export interface PromptContext {
  botName: string;
  requestId: string;
  requesterId: string;
  requesterName: string;
  adminSlackId: string;
  channelKind: ChannelKind;
  channelName?: string;
  permalink?: string;
  outputsDir: string;
  messages: string[];
  /** Earlier conversations with this person in the same channel or DM, oldest first. */
  history?: Array<{ when: string; asked: string; answer?: string }>;
}

function historySection(ctx: PromptContext): string[] {
  if (!ctx.history?.length) return [];
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  return [
    "",
    `## Earlier conversations with ${ctx.requesterName} here (oldest first)`,
    ...ctx.history.map(
      (h) => `- ${h.when}: asked "${clip(h.asked.replace(/\s+/g, " "), 200)}"${h.answer ? ` → ${clip(h.answer, 240)}` : ""}`,
    ),
    "You've talked before, so don't introduce yourself or list what you can do again unless asked.",
  ];
}

const RESULT_FORMAT = [
  "End your final message with this block (no text after it):",
  "```json cookie-result",
  '{ "status": "done | needs_input | failed | answered", "summary": "", "questions": [],',
  '  "repo": "", "branch": "", "prUrl": "", "tests": { "passed": 0, "failed": 0, "command": "" },',
  '  "media": [{ "kind": "before | after | video", "path": "<absolute path inside the outputs folder>" }] }',
  "```",
].join("\n");

function where(ctx: PromptContext): string {
  switch (ctx.channelKind) {
    case "dm":
      return "a direct message";
    case "group_dm":
      return "a group DM";
    default:
      return ctx.channelName ? `#${ctx.channelName}` : "a channel";
  }
}

function quoted(messages: string[]): string {
  return messages.map((m) => m.trim().split("\n").map((l) => `> ${l}`).join("\n")).join("\n>\n");
}

export function buildInitialPrompt(ctx: PromptContext, cookieMode: string): string {
  return [
    cookieMode.trim(),
    "",
    "## This request",
    `- Request ID: ${ctx.requestId}`,
    `- From: ${ctx.requesterName} (Slack ID ${ctx.requesterId}) in ${where(ctx)}`,
    ctx.permalink ? `- Slack thread: ${ctx.permalink}` : "",
    `- Bot owner (Slack ID ${ctx.adminSlackId}) is ${ctx.requesterId === ctx.adminSlackId ? "the requester" : "NOT the requester"}.`,
    `- Outputs folder for screenshots, videos and other files: ${ctx.outputsDir}`,
    ...historySection(ctx),
    "",
    "Message(s):",
    quoted(ctx.messages),
    "",
    RESULT_FORMAT,
  ]
    .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
    .join("\n");
}

export function buildFollowUpPrompt(ctx: PromptContext): string {
  return [
    `Follow-up from ${ctx.requesterName} (Slack ID ${ctx.requesterId}) in the same Slack thread.`,
    `Keep following the ${ctx.botName} mode instructions from the first message. Outputs folder: ${ctx.outputsDir}`,
    "",
    quoted(ctx.messages),
    "",
    RESULT_FORMAT,
  ].join("\n");
}
