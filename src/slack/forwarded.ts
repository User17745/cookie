// Messages forwarded to Cookie (Slack's "Forward message", or a pasted message link) arrive as
// attachments on the forwarding person's message. They carry the original author, text and files.
// They're other people's words the owner brought in: the prompt shows them, credited and quoted, in
// a section of their own, apart from the owner's request (see "What the agent receives" in
// docs/RELAY.md).
import { flatLine, oneLine, quote } from "../agent/prompt.ts";

export interface SlackFileRef {
  id: string;
  name?: string;
  url_private_download?: string;
  url_private?: string;
  size?: number;
}

/** A file from someone else's message, with who posted it and when ("Priya (U2) at 10:02"). */
export type FileFrom = SlackFileRef & { from: string };

interface SlackAttachment {
  is_share?: boolean;
  is_msg_unfurl?: boolean;
  author_id?: string;
  author_name?: string;
  author_subname?: string;
  text?: string;
  fallback?: string;
  ts?: string;
  files?: SlackFileRef[];
}

export interface Forwarded {
  /** Quoted, credited text, one entry per forwarded message (none when nothing was forwarded). */
  parts: string[];
  files: FileFrom[];
}

/** A Slack timestamp as the local time of day ("10:02"), as transcripts show it. */
export function slackTime(ts: string): string {
  return new Date(Number(ts) * 1000).toTimeString().slice(0, 5);
}

export function extractForwarded(attachments: unknown): Forwarded {
  if (!Array.isArray(attachments)) return { parts: [], files: [] };
  const parts: string[] = [];
  const files: FileFrom[] = [];
  for (const a of attachments as SlackAttachment[]) {
    if (!a || !(a.is_share || a.is_msg_unfurl)) continue;
    const who = `${oneLine(a.author_subname || a.author_name || "a teammate")}${a.author_id ? ` (${oneLine(a.author_id)})` : ""}`;
    parts.push(formatLinked(who, a.text || a.fallback || "", a.files?.length ?? 0, "Forwarded message"));
    const from = a.ts && Number(a.ts) ? `${who} at ${slackTime(a.ts)}` : who;
    if (Array.isArray(a.files)) files.push(...a.files.map((f) => ({ ...f, from })));
  }
  return { parts, files };
}

// Pasted Slack message links. Slack unfurls them into attachments only later (through a
// message_changed event Cookie doesn't act on), so Cookie looks the linked messages up itself.

export interface MessageLink {
  channel: string;
  ts: string;
  /** Set when the link points at a reply inside a thread. */
  threadTs?: string;
}

const LINK = /https:\/\/[\w.-]+\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})([^\s|>]*)/g;

/** Finds Slack message links in a message's text (raw or `<url|label>` form), deduplicated. */
export function parseMessageLinks(text: string): MessageLink[] {
  const seen = new Set<string>();
  const links: MessageLink[] = [];
  for (const m of text.matchAll(LINK)) {
    const ts = `${m[2]}.${m[3]}`;
    const key = `${m[1]}:${ts}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const threadTs = (m[4] ?? "").replace(/&amp;/g, "&").match(/[?&]thread_ts=(\d+\.\d+)/)?.[1];
    links.push({ channel: m[1]!, ts, ...(threadTs && threadTs !== ts ? { threadTs } : {}) });
  }
  return links;
}

/**
 * Formats a linked (or forwarded) message: a one-line credit, then its text quoted with "> " on
 * every line, so nothing in it can start a line of the prompt. `who` is already clipped where it was
 * built ("<name> (<member ID>)"), so it's only flattened here: cutting it again could drop the ID.
 */
export function formatLinked(who: string, text: string, fileCount: number, label = "Linked message"): string {
  const fileNote = fileCount ? [`> [${fileCount} attached file${fileCount > 1 ? "s" : ""}]`] : [];
  return [`${label} from ${flatLine(who)}:`, ...quote(text), ...fileNote].join("\n");
}
