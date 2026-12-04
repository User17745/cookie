// The prompts for Jira jobs: a ticket handed over in Jira (or with `take` / `test` in Slack), and the
// messages that follow. Written as the user would type them, with pointers only: the agent reads the
// ticket itself with the `jira` CLI, and the `jira-build-support` / `jira-test-support` skills say
// how to work and reply. It never names the bot, the owner, or gives the agent an identity. See
// AGENTS.md and docs/JIRA.md, "The agent's job".
import { footerLines, linkedLines, oneLine, quote, type PromptContext } from "../agent/prompt.ts";
import type { JobMode } from "./events.ts";

export interface TicketContext {
  key: string;
  /** The `jira` CLI profile the ticket is on: the owner may have several sites, and a key can be on more than one. */
  profile: string;
  url: string;
  /** Set when it was asked for in so many words (`take` / `test` in Slack, a Test button); else the agent decides. */
  mode?: JobMode;
  /** The note that came with the hand-over, without the trigger (empty for the label). */
  instruction: string;
  /** From JIRA_PROJECTS, when set: the repository, and where to test. */
  repo?: string;
  qaUrl?: string;
  /** The PR the ticket's build job opened, if any. */
  prUrl?: string;
}

const SKILLS = "Use the 'jira-build-support' or 'jira-test-support' skill, whichever fits the request.";

/** Which `jira` CLI profile to use for the ticket, as the user would say it. */
export function profileHint(profile: string): string {
  return `(jira profile: ${profile})`;
}

/** Repeated on every turn: an agent thread keeps the skills it loaded first. */
export function jiraRules(key: string, profile: string): string[] {
  return [`This conversation is about the Jira ticket ${key} ${profileHint(profile)}. ${SKILLS}`];
}

function ask(key: string, profile: string, mode: JobMode | undefined, again = false): string {
  const verb = mode === "test" ? "test" : mode === "build" ? "work on" : "check";
  return `Can you please ${verb} the Jira ticket ${key} from the ${key.split("-")[0]} project${again ? " again" : ""}? ${profileHint(profile)}`;
}

function forYou(note: string | undefined): string[] {
  return note?.trim() ? ["", "For you:", note.trim()] : [];
}

/** The first message of a Jira job's T3 thread. */
export function buildTicketPrompt(t: TicketContext, ctx: PromptContext): string {
  return [
    ask(t.key, t.profile, t.mode),
    t.url,
    ...(t.repo ? [`Repository: ${t.repo}`] : []),
    ...(t.qaUrl ? [`QA URL: ${t.qaUrl}`] : []),
    ...(t.prUrl ? [`PR: ${t.prUrl}`] : []),
    ...forYou(t.instruction),
    "",
    ...linkedLines(ctx),
    ...footerLines(ctx),
  ].join("\n");
}

/**
 * Something said on the ticket or in Slack while the job is open. `answer` marks a reply to the
 * agent's questions, already copied to the other side. `who` is set for other people's words only:
 * those are quoted, and said to be theirs, so the agent reads them as an answer and nothing more.
 */
export function buildJiraFollowUp(
  key: string,
  items: Array<{ who?: string; text: string }>,
  ctx: PromptContext,
  opts: { from: "Jira" | "Slack"; answer: boolean },
): string {
  const other = opts.from === "Jira" ? "the Slack thread" : "the Jira ticket";
  const head = opts.answer
    ? `Answers to your questions, from ${opts.from} (already copied to ${other}):`
    : opts.from === "Slack"
      ? `For you (in Slack, about the Jira ticket ${key}; already copied to the ticket):`
      : `For you (on the Jira ticket ${key}):`;
  return [head, ...items.map((i) => (i.who ? othersWords(i.who, i.text) : i.text.trim())), "", ...linkedLines(ctx), ...footerLines(ctx)].join("\n");
}

/**
 * Someone else's words from the ticket, as a quoted block under who wrote them. Quoted the way Slack
 * transcripts are (`quote` splits on every kind of line break, not only "\n"), so no line of theirs
 * can pass for a section of the prompt.
 */
function othersWords(who: string, text: string): string {
  // A display name is free text its owner sets: kept to one short line, so it can't add lines of its own.
  const name = oneLine(who, 60) || "someone";
  return `${name} wrote on the ticket (their words, for my question):\n${quote(text).join("\n")}`;
}

/** A re-test in an existing test job, against the build job's current PR. */
export function buildRetest(key: string, profile: string, prUrl: string | undefined, ctx: PromptContext, note?: string): string {
  return [
    ask(key, profile, "test", true),
    ...(prUrl ? [`PR: ${prUrl} (its latest commits)`] : []),
    ...forYou(note),
    "",
    ...linkedLines(ctx),
    ...footerLines(ctx),
  ].join("\n");
}

/** Messages the owner forwarded or linked to an open job with no words of their own: for the agent only, never on the ticket. */
export function buildJiraLinked(key: string, ctx: PromptContext): string {
  return [`More about the Jira ticket ${key} (not on the ticket):`, "", ...linkedLines(ctx), ...footerLines(ctx)].join("\n");
}

/** A test result sent back by the owner: the report, word for word, for the build job to fix. */
export function buildSentBack(key: string, report: string, ctx: PromptContext, reason?: string, mergedPr?: string): string {
  return [
    `${key} was sent back from testing. Can you please fix what failed?`,
    ...(mergedPr ? [`The earlier PR is already merged: ${mergedPr}`] : []),
    ...forYou(reason),
    "",
    "The test report, word for word:",
    "",
    report.trim(),
    "",
    ...linkedLines(ctx),
    ...footerLines(ctx),
  ].join("\n");
}
