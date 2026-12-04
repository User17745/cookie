// The last check before the worker posts the agent's words somewhere other people read them (a
// GitHub comment, a Jira ticket): text that looks like it holds a token or key isn't posted.

/** Tokens and keys that must never be posted: GitHub, Slack, OpenAI/Anthropic-style, AWS, private keys. */
const SECRET =
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** True when the text looks like it holds a token or key. */
export function looksSecret(text: string): boolean {
  return SECRET.test(text);
}
