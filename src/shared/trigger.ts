// Finds the trigger in a comment on Jira or GitHub: `@cookie` / `/cookie` (or the short form) anywhere
// in the text, as in Slack, where @-mentioning the bot anywhere in a message counts. A trigger word
// only counts as a word of its own: not inside another word ("@cookies"), a URL (".../cookie"), an
// email address ("a@cookie.com") or a path ("/cookie/x").

/** Where a trigger sits in a text: [start, end) of the trigger and the punctuation right after it (not the spaces). */
export interface TriggerSpan {
  start: number;
  end: number;
}

const escapeRe = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The first trigger in `text`, or null. `sigils` are the characters that may come before the word
 * (`@` and `/` on Jira; only `/` on GitHub, where `@cook` would notify a real GitHub user).
 */
export function findTrigger(text: string, words: string | string[], sigils = "@/"): TriggerSpan | null {
  const alts = (Array.isArray(words) ? words : [words])
    .slice()
    .sort((a, b) => b.length - a.length)
    .map(escapeRe)
    .join("|");
  const sig = sigils.split("").map(escapeRe).join("");
  // Before: the start, or a space, "(" or a quote mark (not "[": "[/cook docs](…)" is a link label). After: not a word character
  // or a slash ("/path", "/.config"), and not a dot, hyphen or @ that carries on into a word (".com", "-off", "@host").
  // Spaces after it aren't part of the span: withoutTrigger trims them from the original text.
  const re = new RegExp(`(^|[\\s("'])[${sig}](?:${alts})(?![\\w/])(?![.@-]\\w)[:,.!]?`, "i");
  const m = re.exec(text);
  if (!m) return null;
  return { start: m.index + m[1]!.length, end: m.index + m[0].length };
}

/** `text` without the trigger at `span`: what the owner asked, the rest of their words kept as written. */
export function withoutTrigger(text: string, span: TriggerSpan): string {
  const before = text.slice(0, span.start).replace(/[ \t]+$/, "");
  const after = text.slice(span.end).replace(/^[ \t]+/, "");
  // Mid-sentence ("can @cook check this"), one space joins the words either side.
  const joiner = /[^\s([{"']$/.test(before) && /^\S/.test(after) ? " " : "";
  return (before + joiner + after).trim();
}
