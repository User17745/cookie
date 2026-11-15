import { isTier, type Tier } from "./tiers.ts";

export type CookieStatus = "done" | "needs_input" | "failed" | "answered" | "escalate";

export interface CookieResult {
  status: CookieStatus;
  /** With status "escalate": the tier the work needs. */
  escalateTo?: Tier;
  summary?: string;
  questions?: string[];
  repo?: string;
  branch?: string;
  prUrl?: string;
  tests?: { passed?: number; failed?: number; command?: string };
  media?: Array<{ kind: string; path: string }>;
  /** A draft change (committed locally, no PR yet). */
  draft?: boolean;
  /** DMs only: reply inline (chat-like) or in a thread (longer, detailed answers). */
  delivery?: "inline" | "thread";
  /** Lasting facts to remember about the requester / to drop. */
  remember?: string[];
  forget?: string[];
}

const STATUSES = new Set<CookieStatus>(["done", "needs_input", "failed", "answered", "escalate"]);
const BLOCK = /```json[ \t]+cookie-result[^\n]*\n([\s\S]*?)```/g;

/**
 * Splits the agent's final message into the Slack-ready reply and the trailing
 * `cookie-result` JSON block. A missing or malformed block yields `result: null`,
 * and the whole text is used as the reply.
 */
export function parseAgentReply(text: string): { reply: string; result: CookieResult | null } {
  const matches = [...text.matchAll(BLOCK)];
  const last = matches.at(-1);
  if (!last) return { reply: text.trim(), result: null };

  const reply = (text.slice(0, last.index) + text.slice(last.index + last[0].length)).trim();
  let raw: unknown;
  try {
    raw = JSON.parse(last[1]!);
  } catch {
    return { reply, result: null };
  }
  if (!raw || typeof raw !== "object") return { reply, result: null };

  const r = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const result: CookieResult = {
    status: STATUSES.has(r.status as CookieStatus) ? (r.status as CookieStatus) : "answered",
    summary: str(r.summary),
    repo: str(r.repo),
    branch: str(r.branch),
    prUrl: str(r.prUrl),
  };
  if (isTier(r.escalateTo)) result.escalateTo = r.escalateTo;
  if (r.delivery === "inline" || r.delivery === "thread") result.delivery = r.delivery;
  if (r.draft === true) result.draft = true;
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim()).slice(0, 10) : undefined;
  result.remember = strings(r.remember);
  result.forget = strings(r.forget);
  if (result.status === "escalate" && !result.escalateTo) result.status = "answered";
  if (Array.isArray(r.questions)) result.questions = r.questions.filter((q): q is string => typeof q === "string");
  if (r.tests && typeof r.tests === "object") result.tests = r.tests as CookieResult["tests"];
  if (Array.isArray(r.media)) {
    result.media = r.media.filter(
      (m): m is { kind: string; path: string } =>
        !!m && typeof m === "object" && typeof (m as { path?: unknown }).path === "string",
    );
  }
  return { reply, result };
}
