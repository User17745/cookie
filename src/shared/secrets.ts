// The last check before the agent's words go somewhere other people read them (Slack, a Jira ticket,
// a GitHub comment): tokens and keys are masked as [token], or (on GitHub) the comment isn't posted.
// Two kinds are caught: tokens with a known shape, and this machine's own secrets, such as its relay
// key, which have no shape to match and are found exactly.

import { readFileSync } from "node:fs";

/** What a masked token reads as. */
export const TOKEN_MASK = "[token]";

/**
 * Tokens and keys with a known shape: GitHub, Slack, Anthropic and OpenAI, AWS, and private key blocks.
 * An `sk-` key is caught by its known prefixes (`sk-ant-`, `sk-proj-`, …) or as one unbroken run, so
 * a branch name such as `sk-bug-722-fix-login-redirect` isn't one. A private key block goes whole, up
 * to its END line; cut off before one, the header and the base64 lines after it.
 */
const SECRET =
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|(?:\s*[A-Za-z0-9+/=]{16,})*)/g;

/** Secrets of this machine's own (its relay key), masked wherever they appear. */
const own = new Set<string>();
/** Shorter values aren't remembered: masking them could cut ordinary words. */
const MIN_OWN = 16;

/** Remembers one of this machine's secrets (its relay key), so it's masked wherever it appears. */
export function rememberSecret(value: string): void {
  const v = value.trim();
  if (v.length >= MIN_OWN) own.add(v);
}

/** Forgets the remembered secrets. For tests. */
export function forgetSecrets(): void {
  own.clear();
}

/** The text with tokens, keys and this machine's own secrets (and any in `also`) masked as [token]. */
export function maskSecrets(text: string, also: readonly string[] = []): string {
  let out = text.replace(SECRET, TOKEN_MASK);
  for (const v of [...own, ...also]) if (v.length >= MIN_OWN) out = out.split(v).join(TOKEN_MASK);
  return out;
}

/** True when the text holds a token, a key or one of this machine's own secrets. */
export function looksSecret(text: string): boolean {
  return maskSecrets(text) !== text;
}

/** True when a file's bytes hold one of this machine's own secrets (or one in `also`). */
export function holdsOwnSecret(body: Buffer, also: readonly string[] = []): boolean {
  return [...own, ...also].some((v) => v.length >= MIN_OWN && body.includes(v));
}

/** True when the file at `file` holds one of this machine's own secrets. False when it can't be read. */
export function fileHoldsOwnSecret(file: string): boolean {
  try {
    return holdsOwnSecret(readFileSync(file));
  } catch {
    return false;
  }
}
