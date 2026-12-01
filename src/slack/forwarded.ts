// Messages forwarded to Cookie (Slack's "Forward message", or a pasted message link) arrive as
// attachments on the forwarding person's message. They carry the original author, text and files.
// Cookie treats them as part of the request, credited to their author, so the operator can pass a
// teammate's feedback along without retyping it.

export interface SlackFileRef {
  id: string;
  name?: string;
  url_private_download?: string;
  url_private?: string;
  size?: number;
}

interface SlackAttachment {
  is_share?: boolean;
  is_msg_unfurl?: boolean;
  author_id?: string;
  author_name?: string;
  author_subname?: string;
  text?: string;
  fallback?: string;
  files?: SlackFileRef[];
}

export interface Forwarded {
  /** Quoted, credited text to append to the request ("" when nothing was forwarded). */
  text: string;
  files: SlackFileRef[];
}

export function extractForwarded(attachments: unknown): Forwarded {
  if (!Array.isArray(attachments)) return { text: "", files: [] };
  const parts: string[] = [];
  const files: SlackFileRef[] = [];
  for (const a of attachments as SlackAttachment[]) {
    if (!a || !(a.is_share || a.is_msg_unfurl)) continue;
    const who = a.author_subname || a.author_name || "a teammate";
    const id = a.author_id ? ` (${a.author_id})` : "";
    const body = (a.text || a.fallback || "").trim();
    const fileNote = a.files?.length ? `\n> [${a.files.length} attached file${a.files.length > 1 ? "s" : ""}]` : "";
    parts.push(
      `Forwarded message from ${who}${id}:\n${
        body
          ? body
              .split("\n")
              .map((l) => `> ${l}`)
              .join("\n")
          : "> (no text)"
      }${fileNote}`,
    );
    if (Array.isArray(a.files)) files.push(...a.files);
  }
  return { text: parts.join("\n\n"), files };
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

/** Formats a linked message like a forwarded one, credited to its author. */
export function formatLinked(who: string, text: string, fileCount: number, label = "Linked message"): string {
  const body = text.trim();
  const fileNote = fileCount ? `\n> [${fileCount} attached file${fileCount > 1 ? "s" : ""}]` : "";
  return `${label} from ${who}:\n${
    body
      ? body
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n")
      : "> (no text)"
  }${fileNote}`;
}
