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
    parts.push(`Forwarded message from ${who}${id}:\n${body ? body.split("\n").map((l) => `> ${l}`).join("\n") : "> (no text)"}${fileNote}`);
    if (Array.isArray(a.files)) files.push(...a.files);
  }
  return { text: parts.join("\n\n"), files };
}
