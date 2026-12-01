// Turns what changed on a ticket (its changelog and comments) into events the worker acts on. Pure:
// no Jira calls, no state, so the rules are easy to test. See docs/JIRA.md, "Starting a job".
import { adfToText } from "./adf.ts";
import type { JiraComment, JiraIssue, JiraUser } from "./cli.ts";

export type JobMode = "build" | "test";

export type JiraEvent =
  /** The owner handed the ticket over: the label, or a comment starting with the trigger word. */
  | { kind: "trigger"; key: string; id: string; at: number; by: JiraUser; via: "label" | "comment"; text: string; raw?: string }
  /** The owner took the label off: stop following the ticket. */
  | { kind: "untrigger"; key: string; id: string; at: number; by: JiraUser }
  /** The owner's verdict on a test job, from a comment ("cookie: approve" / "cookie: send back"). */
  | { kind: "verdict"; key: string; id: string; at: number; by: JiraUser; pass: boolean; reason?: string }
  /** Any other comment (by anyone, the owner included). */
  | { kind: "comment"; key: string; id: string; at: number; by: JiraUser; text: string; restricted?: boolean }
  /** Someone moved the ticket. */
  | { kind: "status"; key: string; id: string; at: number; by: JiraUser; from: string; to: string };

const UNKNOWN: JiraUser = { accountId: "", displayName: "someone" };

/**
 * What follows the trigger at the start of a comment, or null when it doesn't start with one. Only
 * `@cookie`, `/cookie` or `cookie:` count (a bare "cookie banner is broken" doesn't).
 */
export function afterTrigger(text: string, word: string | string[]): string | null {
  const esc = (Array.isArray(word) ? word : [word]).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const m = new RegExp(`^\\s*(?:[@/](?:${esc})\\b[\\s:,.!-]*|(?:${esc})\\s*:\\s*)([\\s\\S]*)$`, "i").exec(text);
  return m ? m[1]!.trim() : null;
}

/**
 * What the words after the trigger mean: a verdict (exactly `approve` / `send back`), or a note for
 * the agent. Whether a note asks for a build or a test is the agent's call, not a parser's.
 */
export function parseInstruction(rest: string): { verdict?: boolean; reason?: string; text: string } {
  if (/^approve\W*$/i.test(rest)) return { verdict: true, text: rest };
  const back = /^send\s+back\b(?:\s*[:,-]\s*|\s+(?:because\s+)?)?([\s\S]*)$/i.exec(rest);
  if (back) return { verdict: false, text: rest, ...(back[1]!.trim() ? { reason: back[1]!.trim() } : {}) };
  return { text: rest };
}

/**
 * The events on one ticket newer than `sinceMs` that haven't been handled yet (`seen` holds ids
 * already handled, including the worker's own comments). Oldest first.
 */
export function eventsFor(
  issue: JiraIssue,
  comments: JiraComment[],
  opts: {
    ownerId: string;
    /** The trigger word(s); the first is also the label. */
    trigger: string | string[];
    sinceMs: number;
    seen: (id: string) => boolean;
    /** True for a comment the worker posted (it carries the worker's footer). */
    isOwn?: (text: string) => boolean;
  },
): JiraEvent[] {
  const out: JiraEvent[] = [];
  const fresh = (id: string, created: string) => {
    const at = Date.parse(created);
    return !opts.seen(id) && Number.isFinite(at) && at >= opts.sinceMs ? at : null;
  };
  const label = (Array.isArray(opts.trigger) ? opts.trigger[0]! : opts.trigger).toLowerCase();

  for (const h of issue.histories) {
    const entry = `history:${h.id}`;
    // Each item of an entry is its own event (`history:<id>:<item>`), handled once on its own. An
    // entry handled under the old shared id (`history:<id>`) is skipped whole, so nothing runs twice.
    const at = fresh(entry, h.created);
    if (at === null) continue;
    const by = h.author ?? UNKNOWN;
    for (const [i, item] of h.items.entries()) {
      const id = `${entry}:${i}`;
      if (opts.seen(id)) continue;
      if (item.field === "labels" && by.accountId === opts.ownerId) {
        const before = words(item.from).includes(label);
        const after = words(item.to).includes(label);
        if (after && !before) out.push({ kind: "trigger", key: issue.key, id, at, by, via: "label", text: "" });
        if (before && !after) out.push({ kind: "untrigger", key: issue.key, id, at, by });
      }
      if (item.field === "status" && item.to) out.push({ kind: "status", key: issue.key, id, at, by, from: item.from ?? "", to: item.to });
    }
  }

  for (const c of comments) {
    const id = `comment:${c.id}`;
    const at = fresh(id, c.created);
    if (at === null) continue;
    const by = c.author ?? UNKNOWN;
    const text = adfToText(c.body).trim();
    if (opts.isOwn?.(text)) continue;
    // A restricted comment is never read as a command, whoever wrote it: only a link to it goes anywhere.
    const rest = by.accountId === opts.ownerId && !c.restricted ? afterTrigger(text, opts.trigger) : null;
    if (rest === null) {
      out.push({ kind: "comment", key: issue.key, id, at, by, text, ...(c.restricted ? { restricted: true } : {}) });
      continue;
    }
    const parsed = parseInstruction(rest);
    if (parsed.verdict !== undefined)
      out.push({ kind: "verdict", key: issue.key, id, at, by, pass: parsed.verdict, ...(parsed.reason ? { reason: parsed.reason } : {}) });
    else out.push({ kind: "trigger", key: issue.key, id, at, by, via: "comment", text: parsed.text, raw: text });
  }
  return out.sort((a, b) => a.at - b.at);
}

function words(s: string | null | undefined): string[] {
  return (s ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

/** True when a status name is one of the QA statuses (compared without case or extra spaces). */
export function isQaStatus(status: string, qaStatuses: string[]): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  return qaStatuses.some((q) => norm(q) === norm(status));
}
