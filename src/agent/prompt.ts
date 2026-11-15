import { TIERS, TIER_DESCRIPTIONS, tierRank, type Tier } from "./tiers.ts";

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
  /** The tier (and so the model size) this thread runs at. */
  tier: Tier;
  /** Earlier conversations with this person in the same channel or DM, oldest first. */
  history?: Array<{ when: string; asked: string; answer?: string }>;
  /** What already happened in this Slack thread, when the work moved here from a smaller tier. */
  handoff?: string;
  /** The channel's latest messages before this request, oldest first. */
  recentChat?: Array<{ who: string; text: string }>;
}

function recentChatSection(ctx: PromptContext): string[] {
  if (!ctx.recentChat?.length) return [];
  return [
    "",
    "## Recent messages in this conversation, before the request (oldest first)",
    ...ctx.recentChat.map((m) => `- ${m.who}: ${clip(m.text.replace(/\s+/g, " "), 300)}`),
    "Use these for context, e.g. when the request refers to \"the last message\" or \"that\".",
  ];
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function historySection(ctx: PromptContext): string[] {
  if (!ctx.history?.length) return [];
  return [
    "",
    `## Earlier conversations with ${ctx.requesterName} here (oldest first)`,
    ...ctx.history.map(
      (h) => `- ${h.when}: asked "${clip(h.asked.replace(/\s+/g, " "), 200)}"${h.answer ? ` → ${clip(h.answer, 240)}` : ""}`,
    ),
    "You've talked before, so don't introduce yourself or list what you can do again unless asked.",
  ];
}

function tierSection(tier: Tier): string[] {
  const higher = TIERS.filter((t) => tierRank(t) > tierRank(tier));
  return [
    "",
    "## Your tier",
    `You are running as the *${tier}* tier: ${TIER_DESCRIPTIONS[tier]}.`,
    ...(higher.length
      ? [
          "If the request needs more than that, don't attempt it. Reply with one short line saying you're on it",
          `and set "status": "escalate" with "escalateTo" set to the tier it needs: ${higher
            .map((t) => `"${t}" (${TIER_DESCRIPTIONS[t]})`)
            .join("; ")}.`,
          "The work then continues on a bigger model with this conversation as context.",
        ]
      : []),
  ];
}

function handoffSection(ctx: PromptContext): string[] {
  if (!ctx.handoff) return [];
  return ["", "## Earlier in this Slack thread", ctx.handoff, "Continue from here; don't repeat what was already said."];
}

const RESULT_FORMAT = [
  "End your final message with this block (no text after it):",
  "```json cookie-result",
  '{ "status": "done | needs_input | failed | answered | escalate", "escalateTo": "", "summary": "", "questions": [],',
  '  "repo": "", "branch": "", "prUrl": "", "tests": { "passed": 0, "failed": 0, "command": "" },',
  '  "media": [{ "kind": "before | after | video | file", "path": "<absolute path inside the outputs folder>" }] }',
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
    ...tierSection(ctx.tier),
    "",
    "## This request",
    `- Request ID: ${ctx.requestId}`,
    `- From: ${ctx.requesterName} (Slack ID ${ctx.requesterId}) in ${where(ctx)}`,
    ctx.permalink ? `- Slack thread: ${ctx.permalink}` : "",
    `- Bot owner (Slack ID ${ctx.adminSlackId}) is ${ctx.requesterId === ctx.adminSlackId ? "the requester" : "NOT the requester"}.`,
    `- Outputs folder for screenshots, videos and other files: ${ctx.outputsDir}`,
    ...historySection(ctx),
    ...recentChatSection(ctx),
    ...handoffSection(ctx),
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
    `Keep following the ${ctx.botName} mode and tier instructions from the first message. Outputs folder: ${ctx.outputsDir}`,
    "",
    quoted(ctx.messages),
    "",
    RESULT_FORMAT,
  ].join("\n");
}
