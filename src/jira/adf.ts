// Jira stores comments and descriptions as ADF (Atlassian Document Format, JSON). The agent writes
// Slack-style text (the slack-reply skill), so replies are converted to ADF before they go on a
// ticket, and ticket text is turned back into plain text for the agent and for Slack.
//
// Only what agents and people actually write is handled: paragraphs, bullet and numbered lists,
// headings, code blocks, Markdown tables, bold, italic, inline code and links. Anything else stays as
// plain text, which is always readable.

export interface AdfNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  text?: string;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
}

export interface AdfDoc {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

type Mark = NonNullable<AdfNode["marks"]>[number];

// Inline: Slack links <url|label> and <url>, Markdown links [label](url), **bold**, *bold* (Slack),
// _italic_, `code`, ~strike~ and bare URLs. The first match wins at each position.
const INLINE =
  /<(https?:\/\/[^|>\s]+)(?:\|([^>]+))?>|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*\n]+)\*\*|(?<![\w*])\*([^*\n]+)\*(?![\w*])|(?<![\w_])_([^_\n]+)_(?![\w_])|`([^`\n]+)`|(?<![\w~])~([^~\n]+)~(?![\w~])|(https?:\/\/[^\s<>)]+)/g;

/** One line of Slack/Markdown text as ADF inline nodes. */
export function inline(text: string, marks: Mark[] = []): AdfNode[] {
  const out: AdfNode[] = [];
  const push = (t: string, m: Mark[]) => {
    if (!t) return;
    out.push(m.length ? { type: "text", text: t, marks: m } : { type: "text", text: t });
  };
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    push(text.slice(last, m.index), marks);
    last = m.index! + m[0].length;
    const [, slackUrl, slackLabel, mdLabel, mdUrl, bold2, bold1, italic, code, strike, bare] = m;
    if (slackUrl) push(slackLabel ?? slackUrl, [...marks, link(slackUrl)]);
    else if (mdUrl) push(mdLabel!, [...marks, link(mdUrl)]);
    else if (bold2 ?? bold1) out.push(...inline((bold2 ?? bold1)!, [...marks, { type: "strong" }]));
    else if (italic) out.push(...inline(italic, [...marks, { type: "em" }]));
    else if (code) push(code, [{ type: "code" }]);
    else if (strike) out.push(...inline(strike, [...marks, { type: "strike" }]));
    else if (bare) push(bare, [...marks, link(bare)]);
  }
  push(text.slice(last), marks);
  return out;
}

const link = (href: string): Mark => ({ type: "link", attrs: { href } });

const BULLET = /^\s*(?:[-*•◦▪])\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

type ListKind = "bulletList" | "orderedList";
const listKind = (line: string): ListKind | null => (BULLET.test(line) ? "bulletList" : NUMBERED.test(line) ? "orderedList" : null);
const indentOf = (line: string) => (/^[ \t]*/.exec(line)![0] ?? "").replace(/\t/g, "    ").length;

/**
 * The list that starts at `lines[start]`, up to the first line that isn't a list item. An item
 * indented further than the one before it starts a list inside that item, so "I left behind:" and
 * the things under it stay grouped. Returns the list and the index of the first line after it.
 */
function listAt(lines: string[], start: number): { node: AdfNode; end: number } {
  const kind = listKind(lines[start]!)!;
  const base = indentOf(lines[start]!);
  const items: AdfNode[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    const k = listKind(line);
    const indent = indentOf(line);
    if (!k || indent < base - 1) break;
    if (indent > base + 1 && items.length) {
      const sub = listAt(lines, i);
      items.at(-1)!.content!.push(sub.node);
      i = sub.end;
      continue;
    }
    if (k !== kind) break;
    const re = k === "bulletList" ? BULLET : NUMBERED;
    items.push({ type: "listItem", content: [{ type: "paragraph", content: inline(re.exec(line)![1]!) }] });
    i++;
  }
  return { node: { type: kind, content: items }, end: i };
}

/** Slack/Markdown text as an ADF document. */
export function toAdf(text: string): AdfDoc {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const content: AdfNode[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) {
      const nodes: AdfNode[] = [];
      para.forEach((l, i) => {
        if (i) nodes.push({ type: "hardBreak" });
        nodes.push(...inline(l));
      });
      content.push({ type: "paragraph", content: nodes });
    }
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flush();
      const lang = line.trim().slice(3).trim();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]!); i++) body.push(lines[i]!);
      content.push({
        type: "codeBlock",
        ...(lang && /^[\w+-]+$/.test(lang) ? { attrs: { language: lang } } : {}),
        content: body.length ? [{ type: "text", text: body.join("\n") }] : [],
      });
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[i + 1] ?? "")) {
      flush();
      const rows = [cells(line)];
      for (i += 2; i < lines.length && TABLE_ROW.test(lines[i]!); i++) rows.push(cells(lines[i]!));
      i--;
      content.push({
        type: "table",
        content: rows.map((r, ri) => ({
          type: "tableRow",
          content: r.map((c) => ({ type: ri === 0 ? "tableHeader" : "tableCell", content: [{ type: "paragraph", content: inline(c) }] })),
        })),
      });
      continue;
    }
    if (listKind(line)) {
      flush();
      const { node, end } = listAt(lines, i);
      content.push(node);
      i = end - 1;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      content.push({ type: "heading", attrs: { level: Math.min(h[1]!.length + 2, 6) }, content: inline(h[2]!) });
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  return { type: "doc", version: 1, content: content.length ? content : [{ type: "paragraph", content: [] }] };
}

/** The document with `fn` applied to every piece of text and every link target in it. */
export function mapAdfText<T extends AdfDoc | AdfNode>(node: T, fn: (text: string) => string): T {
  const n = node as AdfNode;
  return {
    ...node,
    ...(typeof n.text === "string" ? { text: fn(n.text) } : {}),
    ...(n.marks ? { marks: n.marks.map((m) => (typeof m.attrs?.href === "string" ? { ...m, attrs: { ...m.attrs, href: fn(m.attrs.href) } } : m)) } : {}),
    ...(n.content ? { content: n.content.map((c) => mapAdfText(c, fn)) } : {}),
  };
}

/**
 * Puts a blue info panel at the top: `lead` in bold, then `text`. For the line that says a comment
 * is AI-written, where it's read before the rest (the comment shows the owner's name and photo).
 */
export function withAdfNotice(doc: AdfDoc, lead: string, text: string): AdfDoc {
  const panel: AdfNode = {
    type: "panel",
    attrs: { panelType: "info" },
    content: [{ type: "paragraph", content: [...inline(lead, [{ type: "strong" }]), ...inline(` ${text}`)] }],
  };
  return { ...doc, content: [panel, ...doc.content] };
}

/**
 * Media nodes that show attached files inside a comment: each image on its own (as Jira shows a
 * pasted one), the other files together as one row of file cards. Files without a media id are left out.
 */
export function mediaNodes(files: Array<{ mimeType?: string; mediaId?: string }>): AdfNode[] {
  const media = (id: string): AdfNode => ({ type: "media", attrs: { type: "file", id, collection: "" } });
  const shown = files.filter((f): f is { mimeType?: string; mediaId: string } => !!f.mediaId);
  const images = shown.filter((f) => f.mimeType?.startsWith("image/"));
  const others = shown.filter((f) => !f.mimeType?.startsWith("image/"));
  return [
    ...images.map((f): AdfNode => ({ type: "mediaSingle", attrs: { layout: "center" }, content: [media(f.mediaId)] })),
    ...(others.length ? [{ type: "mediaGroup", content: others.map((f) => media(f.mediaId)) }] : []),
  ];
}

/** Adds a small italic footer line (who posted it, links) at the end. */
export function withAdfFooter(doc: AdfDoc, footer: string): AdfDoc {
  return { ...doc, content: [...doc.content, { type: "rule" }, { type: "paragraph", content: inline(footer, [{ type: "em" }]) }] };
}

/** A paragraph that @mentions a Jira user, then some text: "@Priya <text>". */
export function mentionParagraph(accountId: string, name: string, text: string): AdfNode {
  return {
    type: "paragraph",
    content: [
      { type: "mention", attrs: { id: accountId, text: `@${name}` } },
      { type: "text", text: ` ${text}` },
    ],
  };
}

/**
 * ADF (or a plain string, as older tickets may have) as readable plain text. With `blank`, quotes,
 * code (blocks and inline) and @-mentions come out blanked: every character but whitespace becomes
 * "x", so the text has the same length and shape and a place in one is the same place in the other.
 * For finding a trigger only where the writer typed it themselves (events.ts afterTrigger).
 */
export function adfToText(node: unknown, blank = false): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  const n = node as AdfNode;
  const hide = (s: string) => s.replace(/\S/g, "x");
  if (blank && (n.type === "blockquote" || n.type === "codeBlock" || n.type === "mention" || n.marks?.some((m) => m.type === "code")))
    return hide(adfToText(n));
  const kids = (sep = "") => (n.content ?? []).map((c) => adfToText(c, blank)).join(sep);
  switch (n.type) {
    case "text": {
      const href = n.marks?.find((m) => m.type === "link")?.attrs?.href as string | undefined;
      return href && href !== n.text ? `${n.text} (${href})` : (n.text ?? "");
    }
    case "hardBreak":
      return "\n";
    case "mention":
      return String(n.attrs?.text ?? "@someone");
    case "emoji":
      return String(n.attrs?.text ?? n.attrs?.shortName ?? "");
    case "inlineCard":
    case "blockCard":
      return String(n.attrs?.url ?? "");
    case "doc":
      return kids("\n\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    case "paragraph":
    case "heading":
      return kids();
    case "bulletList":
      return (n.content ?? []).map((c) => `- ${adfToText(c, blank)}`).join("\n");
    case "orderedList":
      return (n.content ?? []).map((c, i) => `${i + 1}. ${adfToText(c, blank)}`).join("\n");
    case "listItem":
      return kids("\n").replace(/\n/g, "\n  ");
    case "codeBlock":
      return "```\n" + kids() + "\n```";
    case "rule":
      return "---";
    case "table":
      return (n.content ?? []).map((r) => adfToText(r, blank)).join("\n");
    case "tableRow":
      return `| ${(n.content ?? []).map((c) => adfToText(c, blank).replace(/\n/g, " ")).join(" | ")} |`;
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return "(attachment)";
    default:
      return kids(n.type === "blockquote" || n.type === "panel" || n.type === "expand" ? "\n" : "");
  }
}
