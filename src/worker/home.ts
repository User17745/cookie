// The Home tab's view of the owner's conversations that aren't Jira jobs (Slack requests, `/cook`
// on GitHub): what's waiting on them, what's running, and what finished lately. Jira's own rows
// come from src/jira/bridge.ts; both land under the same three headings.
import type { RequestRow, Store } from "../store/db.ts";
import type { HomeSpec, Widget } from "../slack/widgets.ts";
import { turnRef } from "../runs/supervisor.ts";
import { lines } from "../copy/lines.ts";
import { brand } from "../brand.ts";

export interface HomeLine {
  text: string;
  widget?: Widget;
}

export interface OtherWork {
  waiting: HomeLine[];
  running: HomeLine[];
  recent: HomeLine[];
}

const WEEK = 7 * 24 * 3600_000;
const MAX_RECENT = 10;

function where(row: RequestRow): string {
  if (row.channelKind === "dm") return "DM";
  if (row.channelKind === "group_dm") return "group DM";
  return row.channelName ? `#${row.channelName}` : "a channel";
}

/** The request's first line, as a link to its thread: "*<link|Fix the footer>* · #web". */
function title(row: RequestRow): string {
  const first = (row.requestText ?? "").split("\n")[0]!.replace(/[<>|*_~`]/g, "").trim().slice(0, 80) || "(no text)";
  const head = row.permalink ? `*<${row.permalink}|${first}>*` : `*${first}*`;
  return `${head} · ${where(row)}${row.prUrl ? ` · <${row.prUrl}|PR>` : ""}`;
}

function minutesAgo(ms: number, now: number): string {
  const m = Math.max(0, Math.round((now - ms) / 60_000));
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}

/** The owner's non-Jira conversations from the last week, sorted into the three Home sections. */
export function otherWork(store: Pick<Store, "listByStatus">, now: number, widgets: boolean): OtherWork {
  const rows = store.listByStatus("running", "queued", "needs_input", "failed", "done").filter((r) => !r.jiraKey && now - r.updatedAt <= WEEK);
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  const out: OtherWork = { waiting: [], running: [], recent: [] };
  for (const row of rows) {
    const head = title(row);
    if (row.status === "running" || row.status === "queued") {
      const started = row.turnStartedAt ? `, ${minutesAgo(row.turnStartedAt, now).replace(" ago", "")} in` : "";
      out.running.push({
        text: `${head}\n${row.status === "queued" ? "Waiting for a free slot." : `Working${started}.`}`,
        ...(widgets ? { widget: { buttons: [{ action: "run_stop", label: lines.stopButton, ref: turnRef("run", row), confirm: lines.stopConfirm }] } } : {}),
      });
    } else if (row.status === "needs_input") {
      out.waiting.push({ text: `${head}\nThe agent asked you something. Reply in the thread.` });
    } else if (row.status === "failed" && row.error !== "Stopped by you.") {
      out.waiting.push({
        text: `${head}\nFailed ${minutesAgo(row.updatedAt, now)}.`,
        ...(widgets ? { widget: { buttons: [{ action: "run_retry", label: lines.retryButton, ref: turnRef("retry", row) }] } } : {}),
      });
    } else if (out.recent.length < MAX_RECENT) {
      out.recent.push({ text: `${head}\n${row.status === "failed" ? "Stopped" : "Answered"} ${minutesAgo(row.updatedAt, now)}.` });
    }
  }
  return out;
}

/** The Home tab without Jira: just the owner's conversations. */
export function plainHome(work: OtherWork): HomeSpec {
  return {
    title: "Your work",
    sections: [
      { title: "⏳ Waiting on you", empty: "Nothing waiting on you.", items: work.waiting },
      { title: "⚙️ Running", empty: "Nothing running.", items: work.running },
      { title: "🗂️ Recent", empty: "Nothing in the last 7 days.", items: work.recent },
    ],
    note: `Tickets show here too once Jira is turned on for your ${brand.name} (docs/JIRA.md). Buttons do the same as in the threads.`,
  };
}
