// How a reply becomes Slack message blocks. Shared by the standalone worker and the relay, so a
// message looks the same either way.

const SECTION_LIMIT = 2900; // Slack allows 3000 characters per section block.

/** Splits text into chunks under the section limit, preferring paragraph, then line, breaks. */
export function chunkText(text: string, limit = SECTION_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit / 2) cut = window.lastIndexOf("\n");
    if (cut < limit / 2) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Message blocks: the text as section(s), then the footer (if any) as small grey context text. */
export function withFooter(text: string, footer: string): unknown[] {
  return [
    ...chunkText(text).slice(0, 49).map((t) => ({ type: "section", text: { type: "mrkdwn", text: t } })),
    ...(footer ? [{ type: "context", elements: [{ type: "mrkdwn", text: footer }] }] : []),
  ];
}

/** Joins footer parts with " · ", skipping empty ones. */
export function footerOf(...parts: Array<string | undefined>): string {
  return parts.filter((p) => p && p.trim()).join(" · ");
}
