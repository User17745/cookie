import { brand } from "../brand.ts";

/** Every kind of failure, in one list: the type is made from it. */
export const FAILURE_KINDS = ["quota", "auth", "network", "timeout", "restart", "agent", "unknown"] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

// Checked in order; the first match wins. Network comes before timeout so ETIMEDOUT reads as network.
const RULES: Array<[RegExp, FailureKind]> = [
  [/rate.?limit|quota|usage limit|limit (reached|exceeded)|credit|billing|\b429\b|overloaded|out of (tokens|usage)/i, "quota"],
  [/unauthori[sz]ed|\b401\b|\b403\b|not logged in|log ?in required|authentication|invalid (api )?key|token (expired|revoked)/i, "auth"],
  [/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOENT|socket hang up|fetch failed|network|could not connect|server (is )?not running/i, "network"],
  [/timed? ?out|timeout/i, "timeout"],
];

export function classifyFailure(detail: string): FailureKind {
  for (const [re, kind] of RULES) if (re.test(detail)) return kind;
  return "unknown";
}

// The bot works for its owner only, so failures speak to them directly: what broke and what to do.
// A function, so the handle is read when the message is built (BOT_HANDLE may be set after import).
const MESSAGES = (tag: string): Record<FailureKind, string> => ({
  quota: `Your Claude usage limit was reached, so I stopped. Reply \`${tag} retry\` once it resets.`,
  auth: `T3 Code couldn't sign in to the agent. Open T3 Code to check your login, then reply \`${tag} retry\`.`,
  network: `I couldn't reach T3 Code. Check that it's running, then reply \`${tag} retry\`.`,
  timeout: `The agent timed out on T3's side. Reply \`${tag} retry\` to try again.`,
  restart: `I restarted before this got going. Reply \`${tag} retry\` to start it again.`,
  agent: `The agent couldn't finish this (details above). Reply \`${tag} retry\` or tell me what to change.`,
  unknown: `Something went wrong on my side. Reply \`${tag} retry\` to try again.`,
});

export function failureMessage(kind: FailureKind): string {
  return `⚠️ ${MESSAGES(`@${brand.handle}`)[kind]}`;
}
