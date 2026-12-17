// Turns what changed on a ticket (its changelog and comments) into events the worker acts on. Pure:
// no Jira calls, no state, so the rules are easy to test. See docs/JIRA.md, "Starting a job".
import { findTrigger, withoutTrigger } from "../shared/trigger.ts";
import { AI_NOTE_LEAD, footerMark, jiraLines } from "../copy/jira.ts";
import { adfToText } from "./adf.ts";
import type { JiraComment, JiraIssue, JiraUser } from "./cli.ts";

export type JobMode = "build" | "test";

export type JiraEvent =
  /** The owner handed the ticket over: the label, or a comment with the trigger in it. */
  /**
   * `thread`, for a comment: the first comment of its thread (the comment itself, unless it's a reply),
   * where the worker's answer goes as a reply, so it sits right under what asked for it.
   */
  | { kind: "trigger"; key: string; id: string; at: number; by: JiraUser; via: "label" | "comment"; text: string; raw?: string; thread?: string }
  /** The owner took the label off: stop following the ticket. */
  | { kind: "untrigger"; key: string; id: string; at: number; by: JiraUser }
  /** The owner's verdict on a test job, from a comment ("cookie: approve" / "cookie: send back"). */
  | { kind: "verdict"; key: string; id: string; at: number; by: JiraUser; pass: boolean; reason?: string }
  /**
   * Any other comment (by anyone, the owner included). `addressed`: it calls the bot (the trigger in it),
   * so it's a request for someone's own agent, never an answer. `editedBy`: someone other than its
   * author and the owner edited it (or Jira won't say who), so it's never a command or an answer.
   */
  | {
      kind: "comment";
      key: string;
      id: string;
      at: number;
      by: JiraUser;
      text: string;
      restricted?: boolean;
      addressed?: boolean;
      editedBy?: JiraUser;
      /** The first comment of its thread (see the trigger's). */
      thread: string;
    }
  /** Someone moved the ticket. */
  | { kind: "status"; key: string; id: string; at: number; by: JiraUser; from: string; to: string };

const UNKNOWN: JiraUser = { accountId: "", displayName: "someone" };

/**
 * The owner's words in a comment that calls the bot, without the trigger, or null when it doesn't
 * call it. `@cookie` or `/cookie` counts anywhere in the comment ("Priya, can you check? @cook you
 * too"), as a word of its own; `cookie:` only at the start (mid-sentence it's ordinary text, as in
 * "the cookie: it's broken"). A bare "cookie banner is broken" never counts.
 */
export function afterTrigger(text: string, word: string | string[], blanked = text): string | null {
  const words = Array.isArray(word) ? word : [word];
  // Looked for in `blanked` (quotes, code and mentions hidden, adfToText); cut from `text`. If the
  // two don't line up, the blanked text is used for both: the note loses the quotes, never the guard.
  const from = blanked.length === text.length ? text : blanked;
  const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const colon = new RegExp(`^(\\s*(?:${esc})\\s*:\\s*)`, "i").exec(blanked);
  if (colon) return from.slice(colon[1]!.length).trim();
  const span = findTrigger(blanked, words);
  return span ? withoutTrigger(from, span) : null;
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
    // A trigger counts only where the writer typed it: not in a quote, code or a mention.
    const blanked = adfToText(c.body, true).trim();
    const addressed = afterTrigger(text, opts.trigger, blanked) !== null;
    const editedBy = editedByOther(c, opts.ownerId);
    const thread = c.parentId ?? c.id;
    // A restricted comment is never read as a command, whoever wrote it: only a link to it goes
    // anywhere. Nor is one someone else edited: the words may not be the owner's.
    const rest = by.accountId === opts.ownerId && !c.restricted && !editedBy ? afterTrigger(text, opts.trigger, blanked) : null;
    if (rest === null) {
      out.push({
        kind: "comment",
        key: issue.key,
        id,
        at,
        by,
        text,
        thread,
        ...(c.restricted ? { restricted: true } : {}),
        ...(addressed ? { addressed: true } : {}),
        ...(editedBy ? { editedBy } : {}),
      });
      continue;
    }
    const parsed = parseInstruction(rest);
    if (parsed.verdict !== undefined)
      out.push({ kind: "verdict", key: issue.key, id, at, by, pass: parsed.verdict, ...(parsed.reason ? { reason: parsed.reason } : {}) });
    else out.push({ kind: "trigger", key: issue.key, id, at, by, via: "comment", text: parsed.text, raw: text, thread });
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * Who changed a comment after it was written, when that's someone other than its author and the
 * owner: then its words can't be taken as the author's. A comment Jira says was edited without saying
 * by whom counts too ("someone"). Undefined for one never edited, or edited by its author or the owner.
 * The same rule as GitHub's (docs/GITHUB.md).
 */
export function editedByOther(c: JiraComment, ownerId: string): JiraUser | undefined {
  const editor = c.updateAuthor;
  if (editor) return editor.accountId === c.author?.accountId || editor.accountId === ownerId ? undefined : editor;
  const edited = c.updated !== undefined && Date.parse(c.updated) !== Date.parse(c.created);
  return edited ? UNKNOWN : undefined;
}

function words(s: string | null | undefined): string[] {
  return (s ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

/** Stands in for a line's argument, to split a line into the words around it. */
const SLOT = "\u0000";

/** A test for a first line shaped like `line`'s first line, whatever its argument (a name, a URL). */
function shaped(line: string): (first: string) => boolean {
  const [pre = "", post = ""] = line.split("\n")[0]!.split(SLOT);
  return (first) => first.length > pre.length + post.length && first.startsWith(pre) && first.endsWith(post);
}

/** Worker comments that change nothing about where a job is: a Slack note or answer copied over, a PR or sign-off note. */
const NOTES = [
  shaped(jiraLines.slackAnswer(SLOT, "")),
  shaped(jiraLines.slackNote(SLOT, "")),
  shaped(jiraLines.prComment("MERGED", SLOT)),
  shaped(jiraLines.prComment("CLOSED", SLOT)),
  shaped(jiraLines.verdictComment(SLOT, true)),
  shaped(jiraLines.verdictComment(SLOT, false)),
];

/** A receipt or questions older than this no longer count as a live job (its worker may have stopped for good). */
const LIVE_FOR_MS = 7 * 24 * 3600_000;

/**
 * What a worker's comment (one with the footer) says about its job: "open" for a "Picked up" receipt
 * or a round of questions, "note" for one that changes nothing, and "report" for the agent's reply
 * (its turn ended with a result). Questions are told apart by their first line, which @mentions the
 * reporter.
 */
export function jobComment(raw: string): "open" | "note" | "report" {
  // An agent's reply opens with the AI note; what it is starts on the line after.
  const text = raw.startsWith(AI_NOTE_LEAD) ? raw.slice(raw.indexOf("\n") + 1).trimStart() : raw;
  const first = text.split("\n")[0]!.trim();
  if (text.startsWith(jiraLines.receipt("build")) || text.startsWith(jiraLines.receipt("test"))) return "open";
  if (first.endsWith(jiraLines.questionsIntro)) return "open";
  return NOTES.some((is) => is(first)) ? "note" : "report";
}

/**
 * Another teammate's live job on the ticket, from its comments (oldest first), as whose it is:
 * someone other than the owner whose worker posted a "Picked up" receipt or questions there in the
 * last 7 days, not followed by that job's report. Undefined when there's none. A worker posts as its
 * owner, with the footer, so the comment's author is whose job it is.
 */
export function otherLiveJob(comments: JiraComment[], ownerId: string, now: number): JiraUser | undefined {
  const open = new Map<string, { by: JiraUser; at: number }>();
  for (const c of comments) {
    const by = c.author;
    if (!by?.accountId || by.accountId === ownerId || c.restricted) continue;
    const text = adfToText(c.body).trim();
    if (!text.includes(footerMark())) continue;
    const kind = jobComment(text);
    // Deleted first, so the map keeps them in the order they opened: the latest is last.
    if (kind !== "note") open.delete(by.accountId);
    if (kind === "open") open.set(by.accountId, { by, at: Date.parse(c.created) });
  }
  return [...open.values()].filter((o) => now - o.at < LIVE_FOR_MS).at(-1)?.by;
}

/** True when a status name is one of the QA statuses (compared without case or extra spaces). */
export function isQaStatus(status: string, qaStatuses: string[]): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  return qaStatuses.some((q) => norm(q) === norm(status));
}
