// The Jira job's buttons, forms, live card and Home tab, as widget descriptions (src/slack/widgets.ts).
// Pure functions: the bridge decides when to show them and handles the clicks. See docs/JIRA.md,
// "Buttons and forms".
import type { RequestRow } from "../store/db.ts";
import type { HomeSpec, Widget } from "../slack/widgets.ts";
import { jiraLines } from "../copy/jira.ts";

/** Sign-off on one test result. `ref` binds the buttons to that result (`rowId:seq`). */
export function signOffWidget(ref: string, verdict: "pass" | "fail", moves: { pass?: string; fail?: string }, failed: string): Widget {
  return {
    buttons: [
      {
        action: "jira_approve",
        label: verdict === "pass" ? `✅ Approve${moves.pass ? ` → ${moves.pass}` : ""}` : "✅ Approve anyway",
        ref,
        ...(verdict === "pass" ? { style: "primary" as const } : {}),
      },
      {
        action: "jira_send_back",
        label: `↩️ Send back…`,
        ref,
        ...(verdict === "fail" ? { style: "primary" as const } : {}),
        form: {
          title: "Send back",
          submit: "Send back",
          intro: jiraLines.sendBackIntro(moves.fail),
          fields: [{ id: "reason", label: "Reason (goes on the ticket too)", optional: true, ...(failed ? { initial: failed } : {}) }],
        },
      },
    ],
  };
}

/** The failed checks in a test report, one per line, to start the send-back reason with. */
export function failedChecks(report: string): string {
  return report
    .split("\n")
    .filter((l) => /\bfail(s|ed|ing)?\b/i.test(l) && !/^\s*\|?\s*[-:| ]+\|?\s*$/.test(l))
    .map((l) =>
      l
        .replace(/^\s*[-*•]\s*/, "")
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean)
        .join(" · "),
    )
    .filter((l) => l.length > 0)
    .slice(0, 10)
    .join("\n")
    .slice(0, 2000);
}

/** "Test now" and "Remind me in 1h" for a ticket that's ready for QA. */
export function testWidget(rowId: string, key: string): Widget {
  return {
    buttons: [
      { action: "jira_test", label: "🧪 Test now", ref: rowId, style: "primary" },
      { action: "jira_remind", label: "⏰ Remind me in 1h", ref: key },
    ],
  };
}

/** One answer form for a round of questions (`ref` = `rowId:seq`). */
export function answerWidget(ref: string, questions: string[], options: string[][] = []): Widget {
  const qs = questions.length ? questions.slice(0, 9) : ["Your answer"];
  return {
    buttons: [
      {
        action: "jira_answer",
        label: "✍️ Answer",
        ref,
        style: "primary",
        form: {
          title: "Answer",
          submit: "Send answer",
          intro: jiraLines.answerIntro,
          fields: [
            ...qs.map((q, i) => ({ id: `q${i}`, label: q, ...(options[i]?.length ? { choices: options[i] } : {}) })),
            ...(questions.length ? [{ id: "more", label: "Anything else (optional)", optional: true }] : []),
          ],
        },
      },
    ],
  };
}

/** The form's values as one answer, question by question, the way it's posted on the ticket. */
export function answerText(questions: string[], values: Record<string, string>): string {
  const parts = (questions.length ? questions.slice(0, 9) : [""]).map((q, i) => {
    const a = values[`q${i}`]?.trim();
    if (!a) return null;
    return q ? `${q}\n→ ${a}` : a;
  });
  const more = values.more?.trim();
  return [...parts.filter((p): p is string => !!p), ...(more ? [more] : [])].join("\n\n");
}

export interface CardInput {
  row: RequestRow;
  url: string;
  summary: string;
  via: string;
  status?: string;
  /** The build job of this ticket (for the PR and merge), and its test job (for the result). */
  build?: RequestRow;
  test?: RequestRow;
  unwatched: boolean;
  /** Statuses the ticket can move to now. */
  moves: string[];
  /** CI and reviews on the PR, from the GitHub card. */
  prLine?: string;
}

/** The top of a job's thread, kept up to date: status, progress, the PR, and what can be done. */
export function card(c: CardInput): { text: string; widget: Widget } {
  const { row, build, test } = c;
  const key = row.jiraKey!;
  const isTest = row.jiraMode === "test";
  const pr = build?.prUrl ? { url: build.prUrl, state: build.prState } : undefined;
  const steps: Array<[string, boolean]> = isTest
    ? [
        ["Picked up", true],
        ["Tested", !!row.jiraQa && row.status !== "running" && row.status !== "queued"],
        ["Signed off", !!row.jiraSigned],
      ]
    : [
        ["Picked up", true],
        ["PR", !!build?.prUrl],
        ["Merged", build?.prState === "MERGED"],
        ["Tested", !!test?.jiraQa],
        ["Signed off", !!test?.jiraSigned],
      ];
  const text = jiraLines.card({ key, url: c.url, summary: c.summary, mode: row.jiraMode ?? "", via: c.via, status: c.status, pr, prLine: build?.prState === "OPEN" || !build?.prState ? c.prLine : undefined, steps, unwatched: c.unwatched });
  if (c.unwatched) return { text, widget: { links: [{ label: "Open in Jira", url: c.url }] } };
  const busy = row.status === "running" || row.status === "queued";
  return {
    text,
    widget: {
      buttons: [
        ...(busy ? [] : [{ action: "jira_test" as const, label: isTest ? "🧪 Test again" : "🧪 Test", ref: row.id }]),
        {
          action: "jira_unfollow",
          label: "Stop following",
          ref: key,
          confirm: { title: `Stop following ${key}?`, text: "Running work stops, and nothing more goes on the ticket. Put the label back to follow it again.", yes: "Stop following" },
        },
      ],
      links: [{ label: "Open in Jira", url: c.url }],
      ...(c.moves.length
        ? {
            menu: {
              action: "jira_move" as const,
              placeholder: "Move to…",
              ref: key,
              options: c.moves.map((m) => ({ label: m, value: m })),
              confirm: { title: `Move ${key}?`, text: "The ticket moves now, in Jira.", yes: "Move it" },
            },
          }
        : {}),
    },
  };
}

/** A Home line for a conversation that isn't a ticket (src/worker/home.ts). */
export interface HomeLine {
  text: string;
  widget?: Widget;
}

export interface HomeItem {
  key: string;
  url: string;
  summary: string;
  permalink?: string;
  line: string;
  widget?: Widget;
}

/**
 * The Home tab: what's waiting on the owner, what's running, and recent work. Tickets first, then
 * the owner's other conversations (`other`, from src/worker/home.ts) under the same headings.
 */
export function homeSpec(h: { waiting: HomeItem[]; running: HomeItem[]; recent: HomeItem[]; otherRunning: number; other?: { waiting: HomeLine[]; running: HomeLine[]; recent: HomeLine[] } }): HomeSpec {
  const item = (i: HomeItem) => ({
    text: `*<${i.url}|${i.key}>* · ${i.summary}${i.permalink ? ` · <${i.permalink}|thread>` : ""}\n${i.line}`,
    ...(i.widget ? { widget: i.widget } : {}),
  });
  const o = h.other;
  return {
    title: o ? "Your work" : "Your tickets",
    sections: [
      { title: "⏳ Waiting on you", empty: "Nothing waiting on you.", items: [...h.waiting.map(item), ...(o?.waiting ?? [])] },
      { title: "⚙️ Running", empty: "Nothing running.", items: [...h.running.map(item), ...(o?.running ?? [])] },
      { title: "🗂️ Recent", empty: o ? "Nothing in the last 7 days." : "No other tickets in the last 7 days.", items: [...h.recent.map(item), ...(o?.recent ?? [])].slice(0, 12) },
    ],
    // With the other conversations listed, they needn't be counted.
    note: jiraLines.homeNote(o ? 0 : h.otherRunning),
  };
}
