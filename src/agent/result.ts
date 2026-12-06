// The reply contract: the agent ends its final message with a `reply-result` JSON block (the
// slack-reply skill defines it). The older name, `cookie-result`, is still read: an agent thread that
// loaded the skill before the rename keeps using it.

/** The block's tag, as the agent writes it after ```json. */
export const RESULT_TAG = "reply-result";

export type ResultStatus = "done" | "needs_input" | "failed" | "answered";

export interface AgentResult {
  status: ResultStatus;
  summary?: string;
  questions?: string[];
  /** Choices for each question (same order), shown as a pick list in the answer form. */
  options?: string[][];
  repo?: string;
  branch?: string;
  prUrl?: string;
  tests?: { passed?: number; failed?: number; command?: string };
  media?: Array<{ kind: string; path: string }>;
  /** A draft change (committed locally, no PR yet). */
  draft?: boolean;
  /** DMs only: reply inline (chat-like) or in a thread (longer, detailed answers). */
  delivery?: "inline" | "thread";
  /** A private value the agent needs; the bot asks the owner for it through a Slack form. */
  secret?: { label: string };
  /** Jira: which kind of job this turn was, as the agent judged it from the request. */
  job?: "build" | "test";
  /** Jira test jobs: the verdict ("blocked" when it couldn't be tested). */
  qa?: "pass" | "fail" | "blocked";
  /**
   * Things to do later that the agent noticed but didn't do (a bug elsewhere, a missing test): each
   * gets File an issue / File a Jira ticket / Dismiss buttons in the thread.
   */
  followUps?: Array<{ title: string }>;
  /** Automatic GitHub review turns: what happened to each AI finding. */
  findings?: Array<{ url: string; outcome: "fixed" | "pushed_back"; reason?: string; reply?: string }>;
}

const STATUSES = new Set<ResultStatus>(["done", "needs_input", "failed", "answered"]);
const BLOCK = /```json[ \t]+(?:reply|cookie)-result[^\n]*\n([\s\S]*?)```/g;

/**
 * Splits the agent's final message into the Slack-ready reply and the trailing result block.
 * A missing or malformed block yields `result: null`, and the whole text is the reply.
 */
export function parseAgentReply(text: string): { reply: string; result: AgentResult | null } {
  const last = [...text.matchAll(BLOCK)].at(-1);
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
  const result: AgentResult = {
    status: STATUSES.has(r.status as ResultStatus) ? (r.status as ResultStatus) : "answered",
    summary: str(r.summary),
    repo: str(r.repo),
    branch: str(r.branch),
    prUrl: str(r.prUrl),
  };
  if (r.delivery === "inline" || r.delivery === "thread") result.delivery = r.delivery;
  if (r.draft === true) result.draft = true;
  const secret = r.secret as Record<string, unknown> | undefined;
  if (secret && typeof secret === "object" && str(secret.label)) result.secret = { label: str(secret.label)!.slice(0, 140) };
  if (r.job === "build" || r.job === "test") result.job = r.job;
  if (r.qa === "pass" || r.qa === "fail" || r.qa === "blocked") result.qa = r.qa;
  if (Array.isArray(r.findings)) {
    result.findings = r.findings
      .filter((f): f is Record<string, unknown> => !!f && typeof f === "object" && !!str((f as Record<string, unknown>).url))
      .filter((f) => f.outcome === "fixed" || f.outcome === "pushed_back")
      .map((f) => ({
        url: str(f.url)!,
        outcome: f.outcome as "fixed" | "pushed_back",
        ...(str(f.reason) ? { reason: str(f.reason)!.slice(0, 120) } : {}),
        ...(str(f.reply) ? { reply: str(f.reply)!.slice(0, 2000) } : {}),
      }));
  }
  if (Array.isArray(r.followUps)) {
    const followUps = r.followUps
      .map((f) => (typeof f === "string" ? f : f && typeof f === "object" ? (f as Record<string, unknown>).title : undefined))
      .map((t) => str(t))
      .filter((t): t is string => !!t)
      .slice(0, 5)
      .map((title) => ({ title: title.slice(0, 200) }));
    if (followUps.length) result.followUps = followUps;
  }
  if (Array.isArray(r.questions)) result.questions = r.questions.filter((q): q is string => typeof q === "string");
  // Choices per question (Jira's answer form): one list per question, [] for an open question.
  if (Array.isArray(r.options) && result.questions?.length) {
    result.options = result.questions.map((_, i) => {
      const o = (r.options as unknown[])[i];
      return Array.isArray(o)
        ? o
            .filter((c): c is string => typeof c === "string" && !!c.trim())
            .map((c) => c.trim().slice(0, 75))
            .slice(0, 20)
        : [];
    });
  }
  if (r.tests && typeof r.tests === "object") result.tests = r.tests as AgentResult["tests"];
  if (Array.isArray(r.media)) {
    result.media = r.media.filter(
      (m): m is { kind: string; path: string } => !!m && typeof m === "object" && typeof (m as { path?: unknown }).path === "string",
    );
  }
  return { reply, result };
}
