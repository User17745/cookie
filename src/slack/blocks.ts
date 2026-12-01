// How a reply becomes Slack message blocks. Shared by the standalone worker and the relay, so a
// message looks the same either way.

const SECTION_LIMIT = 2900; // Slack allows 3000 characters per section block.

const FENCE = /^\s*```/;
const CLOSE_FENCE = "\n```";

/** The opening line of the code block `text` ends inside, or "" when every code block is closed. */
function openFence(text: string): string {
  let opener = "";
  for (const line of text.split("\n")) if (FENCE.test(line)) opener = opener ? "" : line.trim();
  return opener;
}

/**
 * Splits text into chunks under the section limit, preferring paragraph, then line, breaks.
 * A split inside a code block closes the block at the end of one chunk and reopens it (same
 * opening line) at the start of the next, and keeps the code's indentation; otherwise everything
 * after the split renders as broken text.
 */
export function chunkText(text: string, limit = SECTION_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const room = limit - CLOSE_FENCE.length; // space for closing a code block cut in two
    const window = rest.slice(0, room);
    let cut = window.lastIndexOf("\n\n");
    if (cut < room / 2) cut = window.lastIndexOf("\n");
    if (cut < room / 2) cut = window.lastIndexOf(" ");
    // No break in the second half (one very long word or line): cut at the limit.
    if (cut < room / 2) cut = room;
    // Never inside a fence line (e.g. the space in "``` ts"): before it if possible, else at the limit.
    const lineStart = rest.lastIndexOf("\n", cut - 1) + 1;
    const lineEnd = rest.indexOf("\n", cut);
    if (cut > lineStart && FENCE.test(rest.slice(lineStart, lineEnd < 0 ? undefined : lineEnd))) cut = lineStart > 0 ? lineStart : room;
    // Reopening must leave less to split, or the loop would never end (a cut just after the
    // reopened opener line, in code with one long unbroken line): then cut at the limit instead.
    const split = (at: number) => {
      const head = rest.slice(0, at);
      const opener = openFence(head);
      const next = opener ? `${opener}\n${rest.slice(at).replace(/^\n+/, "")}` : rest.slice(at).trim();
      return { head: opener ? head.trim() + CLOSE_FENCE : head.trim(), next };
    };
    let part = split(cut);
    if (part.next.length >= rest.length) part = split(room);
    // Still no shorter (an opener line nearly as long as a section): split without reopening.
    if (part.next.length >= rest.length) part = { head: rest.slice(0, room), next: rest.slice(room) };
    chunks.push(part.head);
    rest = part.next;
  }
  if (rest) chunks.push(rest);
  return chunks;
}

const WORD_JOINER = "⁠";

/**
 * Stops a posted message from notifying a whole channel, the workspace or a user group. Slack turns
 * a typed @here, @channel or @everyone in a block's text into a real broadcast, even inside code
 * (checked against Slack on 2026-11-30), so an invisible word joiner goes after the @. The
 * `<!here>`-style tokens become the same plain text. A reply can still say "@here"; it just
 * doesn't ping anyone.
 */
export function defuseBroadcasts(text: string): string {
  return (
    text
      .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/gi, (_m, word: string) => `@${WORD_JOINER}${word.toLowerCase()}`)
      .replace(/<!subteam\^[A-Z0-9]+(?:\|@?([^>]*))?>/gi, (_m, name?: string) => `@${WORD_JOINER}${name || "group"}`)
      // Slack leaves an @ straight after a letter, digit or underscore alone (x@here, _@here_), and
      // converts it after anything else, a dot or a bracket included (checked 2026-11-30).
      .replace(/(?<!\w)@(here|channel|everyone)\b/gi, `@${WORD_JOINER}$1`)
  );
}

/** Slack's table block limits (docs.slack.dev, "Table block"). */
const TABLE_MAX_ROWS = 100;
const TABLE_MAX_COLUMNS = 20;
const TABLE_MAX_CHARS = 10_000;
const SEPARATOR = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;

type Segment = { kind: "text"; text: string } | { kind: "table"; rows: string[][]; align: Array<"left" | "center" | "right"> };

/** One Markdown table row's cells, with leading/trailing pipes dropped and `\|` kept as a pipe. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}

/** Plain text for a table cell (table cells use raw_text, which shows Markdown markers literally). */
function plainCell(c: string): string {
  return c
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|\W)[*_](\S(?:.*?\S)?)[*_](?=\W|$)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/<([^|>]+)\|([^>]+)>/g, "$2")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
}

/**
 * Splits a reply into text and the first Markdown table outside code blocks (Slack shows one
 * table block per message). Tables over Slack's limits stay as text.
 */
export function splitTables(text: string): Segment[] {
  const lines = text.split("\n");
  const out: Segment[] = [];
  let buf: string[] = [];
  let inCode = false;
  let tabled = false;
  const flush = () => {
    const t = buf.join("\n").trim();
    if (t) out.push({ kind: "text", text: t });
    buf = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) inCode = !inCode;
    const next = lines[i + 1] ?? "";
    if (!inCode && !tabled && line.trim().startsWith("|") && SEPARATOR.test(next.trim())) {
      let j = i + 2;
      while (j < lines.length && lines[j]!.trim().startsWith("|")) j++;
      const header = cells(line);
      const align = cells(next).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left")) as Array<
        "left" | "center" | "right"
      >;
      const body = lines.slice(i + 2, j).map(cells);
      const width = header.length;
      const rows = [header, ...body].map((r) => Array.from({ length: width }, (_, k) => plainCell(r[k] ?? "")));
      const chars = rows.flat().reduce((n, c) => n + c.length, 0);
      if (rows.length <= TABLE_MAX_ROWS && width <= TABLE_MAX_COLUMNS && chars <= TABLE_MAX_CHARS) {
        flush();
        out.push({ kind: "table", rows, align: align.slice(0, width) });
        tabled = true;
        i = j - 1;
        continue;
      }
    }
    buf.push(line);
  }
  flush();
  return out;
}

/** A Slack table block. Empty cells get a space: Slack rejects empty raw_text. */
function tableBlock(rows: string[][], align: Array<"left" | "center" | "right">): unknown {
  return {
    type: "table",
    column_settings: align.map((a) => ({ align: a, is_wrapped: true })),
    rows: rows.map((r) => r.map((c) => ({ type: "raw_text", text: c || " " }))),
  };
}

/**
 * Message blocks: the text as section(s), the first Markdown table as a real Slack table, then the
 * footer (if any) as small grey context text.
 */
export function withFooter(text: string, footer: string, opts: { tables?: boolean } = {}): unknown[] {
  const segments: Segment[] = opts.tables === false ? [{ kind: "text", text }] : splitTables(text);
  const body = segments.flatMap((seg) =>
    seg.kind === "table" ? [tableBlock(seg.rows, seg.align)] : chunkText(seg.text).map((t) => ({ type: "section", text: { type: "mrkdwn", text: t } })),
  );
  return [...body.slice(0, 49), ...(footer ? [{ type: "context", elements: [{ type: "mrkdwn", text: footer }] }] : [])];
}

/** Puts widget blocks (buttons, menus) after the message text and before its footer. */
export function withWidget(blocks: unknown[], widget: unknown[]): unknown[] {
  if (!widget.length) return blocks;
  const last = blocks.at(-1) as { type?: string } | undefined;
  return last?.type === "context" ? [...blocks.slice(0, -1), ...widget, last] : [...blocks, ...widget];
}

/** Joins footer parts with " · ", skipping empty ones. */
export function footerOf(...parts: Array<string | undefined>): string {
  return parts.filter((p) => p?.trim()).join(" · ");
}
