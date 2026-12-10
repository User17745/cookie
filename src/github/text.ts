// Words for GitHub: the /cook trigger, the prompts for automatic turns, the PR card, and turning
// a Slack-formatted reply into something safe to post on GitHub. Pure functions.
import { branchPrefixLine, footerLines, requestMarker, type PromptContext } from "../agent/prompt.ts";
import { redactText } from "../relay/redact.ts";
import { looksSecret } from "../shared/secrets.ts";
import { brand, DEFAULT_TRIGGER, SHORT_TRIGGER } from "../brand.ts";
import { findTrigger, withoutTrigger } from "../shared/trigger.ts";
import type { Finding, PrSnapshot } from "./snapshot.ts";
import { MARKER, isFailing, isInfraFailure, parsePrUrl } from "./snapshot.ts";

import type { FindingOutcome, Watch } from "./store.ts";
import { MAX_COMMENT_CHARS, MAX_LINE_COMMENTS, type LineComment } from "../agent/result.ts";

/** What the card's and pings' buttons do: the thread commands, plus `retry`. */
export type GhCommand = "ready" | "rerun" | "retry" | "resume" | "pause";
/** Button labels, and the likely next step's style. */
export const GH_BUTTONS: Record<GhCommand, { label: string; style?: "primary" }> = {
  ready: { label: "🚀 Mark ready", style: "primary" },
  rerun: { label: "🔁 Rerun failed CI" },
  retry: { label: "🔁 Retry the fix", style: "primary" },
  resume: { label: "▶️ Resume auto-fix", style: "primary" },
  pause: { label: "⏸️ Pause auto-fix" },
};

/** Hidden in everything the worker posts on GitHub, so its own comments are never read as triggers. */
export { MARKER };

/**
 * The request in a comment that calls the bot: `/cookie` or `/cook` anywhere in it, as a word of its
 * own, outside quotes and code (blocks and `inline`). Returns the comment's text without the
 * trigger, or null when the comment doesn't call the bot (or is the bot's own). Only `/`: on GitHub,
 * `@cook` would notify whoever owns that login.
 */
export function parseTrigger(body: string): string | null {
  if (body.includes(MARKER)) return null;
  const text = body.replace(/\r\n/g, "\n");
  // The same text with quotes and code blanked out (same length), so a match's place is the same in both.
  let inFence = false;
  const masked = text
    .split("\n")
    .map((line) => {
      const fence = /^\s*(```|~~~)/.test(line);
      if (fence) inFence = !inFence;
      if (fence || inFence || /^\s*>/.test(line)) return " ".repeat(line.length);
      return line.replace(/`[^`]*`/g, (c) => " ".repeat(c.length));
    })
    .join("\n");
  const span = findTrigger(masked, [DEFAULT_TRIGGER, SHORT_TRIGGER], "/");
  return span ? withoutTrigger(text, span) : null;
}

const TABLE_LINE = /^\s*\|.*\|\s*$/;

/**
 * Line by line, outside code blocks: Slack's `•` bullets become Markdown list items (GitHub shows a
 * `•` line as plain text, so a list came out as one paragraph), and a table gets a blank line before
 * and after it (without one, GitHub reads the lines after a table as more rows).
 */
function markdownBlocks(text: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence || /^\s*(```|~~~)/.test(line)) {
      out.push(line);
      continue;
    }
    const prev = out.at(-1) ?? "";
    const isTable = TABLE_LINE.test(line);
    const wasTable = TABLE_LINE.test(prev);
    if (line.trim() && prev.trim() && isTable !== wasTable) out.push("");
    out.push(line.replace(/^(\s*)[•◦▪]\s+/, "$1- "));
  }
  return out.join("\n");
}

/** Slack mrkdwn → GitHub Markdown, for replies Cookie posts on GitHub. */
export function slackToMarkdown(text: string): string {
  return markdownBlocks(text)
    .replace(/<@[UW][A-Z0-9]+>/g, "")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "[$2]($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,:;!?]|$)/g, "$1**$2**")
    .replace(/(^|[\s(])~([^~\n]+)~(?=[\s).,:;!?]|$)/g, "$1~~$2~~")
    .trim();
}

/** Whose behalf a GitHub comment is posted on: the gh login, and its profile name when set. */
export interface Signer {
  login: string;
  name?: string;
}

/**
 * What goes on GitHub for a reply: GitHub Markdown, personal details masked, a signature line
 * naming the owner, and Cookie's marker. The login is a link, not an @mention, so nobody is notified.
 * Null when it looks like it holds a secret (then nothing is posted and the owner is told).
 */
export function githubBody(reply: string, signer?: Signer | null, opts: { autoReview?: boolean; aiReview?: boolean } = {}): string | null {
  const body = redactText(slackToMarkdown(reply));
  if (!body || looksSecret(body)) return null;
  const notice = opts.autoReview ? `${autoReviewNotice(signer)}\n\n` : opts.aiReview ? `${aiReviewNotice(signer)}\n\n` : "";
  return `${notice}${body}\n\n<sub>${brand.name}, on behalf of ${signedBy(signer)}</sub>\n${MARKER}`;
}

/** A comment-only GitHub review: what `gh.review` posts (the REST API's field names). */
export interface ReviewPayload {
  /** The review's text: notes on left-out comments, then the signature. */
  body: string;
  /** Just the signature (not sent): what a fallback posted beside the review ends with, so the notes aren't repeated. */
  sig: string;
  /** The commit the agent reviewed: GitHub places the lines on it, or refuses them (422). */
  commit_id?: string;
  comments: Array<{ path: string; line: number; side: "RIGHT"; start_line?: number; start_side?: "RIGHT"; body: string }>;
  /**
   * The answer (signed), when the review carries it as its body: the summary and its line comments
   * are then one item on the PR (ADR 0005). Not sent as is: see reviewBody.
   */
  summary?: string;
  /** The "working on it" comment that review replaces: deleted once the review is posted. */
  progressId?: number;
  /** The lines couldn't go on the diff and the summary was posted as a comment: only the fallback is left. */
  summaryPosted?: boolean;
}

/** What a review carrying the answer says: the summary, with the left-out notes above its signature. */
export function reviewBody(review: ReviewPayload): string {
  const summary = review.summary ?? "";
  const notes = review.body.slice(0, review.body.length - review.sig.length).trim();
  if (!notes) return summary;
  const at = summary.lastIndexOf("\n\n<sub>");
  return at < 0 ? `${summary}\n\n${notes}` : `${summary.slice(0, at)}\n\n${notes}${summary.slice(at)}`;
}

/** Comments the result block had but the review can't carry: over the cap, or cut short. */
export interface LeftOut {
  overCap?: number;
}

/**
 * A review's findings as comments on the lines they're about. Each is masked and marked like any
 * reply; one that looks like it holds a secret is left out. The review's own text is the signature,
 * so it's clear whose AI posted the comments, and it says how many were left out, so none goes
 * missing without a word. Null when no comment is left.
 */
export function reviewPayload(comments: LineComment[], signer?: Signer | null, opts: { commit?: string; leftOut?: LeftOut } = {}): ReviewPayload | null {
  const out: ReviewPayload["comments"] = [];
  let secret = 0;
  for (const c of comments) {
    const masked = redactText(slackToMarkdown(c.body));
    if (!masked) continue;
    if (looksSecret(masked)) {
      secret++;
      continue;
    }
    const body = masked.length > MAX_COMMENT_CHARS ? `${masked.slice(0, MAX_COMMENT_CHARS)}… (cut short)` : masked;
    out.push({
      path: c.path,
      line: c.line,
      side: "RIGHT",
      ...(c.startLine ? { start_line: c.startLine, start_side: "RIGHT" as const } : {}),
      body: `${body}\n${MARKER}`,
    });
  }
  const notes = [
    secret &&
      (out.length
        ? `${secret} more ${secret === 1 ? "comment was" : "comments were"} left out: ${secret === 1 ? "it looked" : "they looked"} like ${secret === 1 ? "it" : "they"} held a token or key.`
        : `${secret} line ${secret === 1 ? "comment was" : "comments were"} left out: ${secret === 1 ? "it looked" : "they looked"} like ${secret === 1 ? "it" : "they"} held a token or key. The summary lists every finding.`),
    opts.leftOut?.overCap &&
      `${opts.leftOut.overCap} more ${opts.leftOut.overCap === 1 ? "comment wasn't" : "comments weren't"} posted (over the limit of ${MAX_LINE_COMMENTS}); the summary lists every finding.`,
  ].filter(Boolean);
  // Nothing to post and nothing to say.
  if (!out.length && !notes.length) return null;
  const sig = `<sub>${brand.name}, on behalf of ${signedBy(signer)}</sub>\n${MARKER}`;
  return { body: [...notes, sig].join("\n\n"), sig, ...(opts.commit ? { commit_id: opts.commit } : {}), comments: out };
}

/** GitHub's limit on one comment is 65,536 characters: the fallback stays under it with room to spare. */
const FALLBACK_MAX = 60_000;

/**
 * The same comments as one PR comment, for when GitHub won't place them on the diff (a line outside
 * the changes, or a file renamed since): nothing the review found is lost. Paths are masked like the
 * rest, and a fallback too long for one comment stops with a note on how many didn't fit.
 */
export function reviewFallback(review: Omit<ReviewPayload, "sig"> & { sig?: string }, opts: { beside?: boolean } = {}): string {
  // Beside a posted review, the notes are already on it: only the signature here.
  const tail = `\n\n${opts.beside && review.sig ? review.sig : review.body}`;
  const parts: string[] = [];
  let size = tail.length;
  for (const [i, c] of review.comments.entries()) {
    const path = redactText(c.path);
    const where = c.start_line ? `${path}:${c.start_line}-${c.line}` : `${path}:${c.line}`;
    const item = `**\`${where}\`**\n\n${c.body.replace(MARKER, "").trim()}`;
    if (size + item.length + 200 > FALLBACK_MAX) {
      const more = review.comments.length - i;
      parts.push(`…and ${more} more ${more === 1 ? "comment" : "comments"}, too long for one GitHub comment; the summary lists every finding.`);
      break;
    }
    parts.push(item);
    size += item.length + 7;
  }
  return `${parts.join("\n\n---\n\n")}${tail}`;
}

/**
 * Opens an automatic review (one nobody typed): written by the code, never by the agent, so it's
 * always there and always says the same thing.
 */
export function autoReviewNotice(signer?: Signer | null): string {
  return [
    "> [!NOTE]",
    `> This is an automatic AI review, written on behalf of ${signedBy(signer)} because their review was requested.`,
    "> Its findings haven't been checked by a person yet: validate them before acting on them.",
  ].join("\n");
}

/**
 * Opens a review someone asked for with `/cook` (an answer with a merge verdict or risk): written by
 * the code, never by the agent, like the automatic one.
 */
export function aiReviewNotice(signer?: Signer | null): string {
  return [
    "> [!NOTE]",
    `> This is an AI review, written on behalf of ${signedBy(signer)}.`,
    "> AI can make mistakes: validate its findings before acting on them.",
  ].join("\n");
}

/** What an automatic review asks: the same words the owner uses in a `/cook`. */
export const AUTO_REVIEW_ASK = "share a triage of this PR and review it.";

/** The DM post that starts an automatic review's thread. */
export function autoReviewHead(url: string, repo: string, number: number, title: string): string {
  return `🍪 Your review was requested on <${url}|${repo}#${number}> · ${title}\nI'm reviewing it, and I'll post the review on the PR with a note that it's an automatic AI review.`;
}

/** The DM thread note when new commits on an automatically reviewed PR start a re-review. */
export function rereviewNote(url: string, repo: string, number: number): string {
  return `🔄 New commits on <${url}|${repo}#${number}> since my last review. I'm reviewing what changed, and I'll post it on the PR.`;
}

/** The DM thread note when a PR has had its last automatic re-review. */
export function rereviewCapNote(url: string, repo: string, number: number, max: number): string {
  return `I've re-reviewed <${url}|${repo}#${number}> ${max} times, so I'll stop following its new commits. Write \`/cook\` on the PR to ask for another review.`;
}

/** "Ada ([ada-l](https://github.com/ada-l))", "[ada-l](…)" without a name, "its owner" without a login. */
function signedBy(signer?: Signer | null): string {
  if (!signer?.login || !/^[A-Za-z0-9-]+$/.test(signer.login)) return "its owner";
  const link = `[${signer.login}](https://github.com/${signer.login})`;
  // A profile name is free text: keep it to plain words so it can't add links, mentions or HTML.
  const name = (signer.name ?? "")
    .replace(/[^\p{L}\p{N} .'-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return name ? `${name} (${link})` : link;
}

const BOT_NAMES: Record<string, string> = { coderabbitai: "CodeRabbit", "greptile-apps": "Greptile", macroscopeapp: "Macroscope" };
export const botName = (login: string): string => BOT_NAMES[login] ?? login;

// The prompts below are pointers only: the agent reads the PR, comments and logs itself with `gh`,
// and the `github-pr-support` / `github-issue-support` skills say how to work and reply. See AGENTS.md.

export interface PromptBase {
  requestId: string;
  outputsDir: string;
}

function footer(p: PromptBase): string[] {
  return [
    "",
    `${requestMarker(p.requestId)} Started automatically from GitHub. Outputs folder: ${p.outputsDir}`,
    branchPrefixLine(),
    "Use the 'github-pr-support' and 'slack-reply' skills.",
  ];
}

/** An automatic turn: AI reviewers left findings on the PR. */
export function reviewPrompt(p: PromptBase & { snap: PrSnapshot; findings: Finding[]; reviewIds: number[] }): string {
  const repo = parsePrUrl(p.snap.url)?.repo ?? "<owner>/<repo>";
  return [
    `AI reviewers left comments on the pull request ${p.snap.url} (branch ${p.snap.branch}). Can you please handle them?`,
    "",
    "The findings:",
    ...p.findings.map((f, i) => `${i + 1}. ${botName(f.bot)} (${f.severity}) on ${f.path ?? "the PR"}${f.line ? `:${f.line}` : ""}: ${f.url}`),
    ...(p.reviewIds.length
      ? [
          "",
          `Reviews with more findings in their body (outside the diff, or nitpicks): ${p.reviewIds.map((id) => `repos/${repo}/pulls/${p.snap.number}/reviews/${id}`).join(", ")}.`,
        ]
      : []),
    ...footer(p),
  ].join("\n");
}

/** An automatic turn: CI is failing on the PR's head commit. */
export function ciPrompt(p: PromptBase & { snap: PrSnapshot }): string {
  // Cancelled or timed-out jobs aren't the code's fault: only real failures are listed.
  const failing = p.snap.checks.filter((c) => isFailing(c.state) && !isInfraFailure(c.state));
  return [
    `CI is failing on the pull request ${p.snap.url} (branch ${p.snap.branch}, commit ${p.snap.headSha.slice(0, 7)}). Can you please fix it?`,
    "",
    "Failing checks:",
    ...failing.map((c) => `- ${c.name}: ${c.state}${c.url ? ` (${c.url})` : ""}`),
    ...footer(p),
  ].join("\n");
}

/** A /cook comment: where it was written, and what it says without the trigger word. */
export interface TriggerInput {
  /** The comment's link. */
  url: string;
  onPr: boolean;
  text: string;
}

const kindOf = (c: TriggerInput) => (c.onPr ? "PR" : "issue");

/** The note, masked like any Slack or Jira text the agent gets; nothing when the /cook was bare. */
function forYou(c: TriggerInput, ctx: PromptContext): string[] {
  const text = c.text.trim();
  if (!text) return [];
  return ["", "For you:", ctx.redacted ? redactText(text) : text];
}

/** Every turn names the skill: an agent thread keeps the skills it loaded first. */
function triggerSkill(c: TriggerInput): string {
  return `Use the '${c.onPr ? "github-pr-support" : "github-issue-support"}' skill.`;
}

/** A /cook comment that starts a conversation: the ask and the link; the agent reads the rest with `gh`. */
export function triggerPrompt(c: TriggerInput, ctx: PromptContext): string {
  return [`Can you please check this GitHub ${kindOf(c)}? ${c.url}`, ...forYou(c, ctx), "", triggerSkill(c), ...footerLines(ctx)].join("\n");
}

/**
 * New commits on a PR this conversation reviewed automatically: review only what changed since the
 * last review, and say which earlier findings are fixed. Its answer is posted on the PR.
 */
export function rereviewPrompt(c: { url: string; from: string; to: string }, ctx: PromptContext): string {
  return [
    `New commits were pushed to the GitHub PR you reviewed: ${c.url}`,
    `Can you please review what changed since your last review (${c.from}..${c.to}), and say which of your earlier findings are now fixed and which are still open?`,
    "Your reply is posted there too.",
    "",
    triggerSkill({ url: c.url, onPr: true, text: "" }),
    ...footerLines(ctx),
  ].join("\n");
}

/** A /cook comment that continues a conversation already running. Its answer goes there too. */
export function triggerFollowUp(c: TriggerInput, ctx: PromptContext): string {
  return [
    `A new comment on the GitHub ${kindOf(c)}: ${c.url}`,
    "Your reply is posted there too.",
    ...forYou(c, ctx),
    "",
    triggerSkill(c),
    ...footerLines(ctx),
  ].join("\n");
}

/** Copy of a /cook comment in the Slack thread, so both places show the whole conversation. */
export function triggerNote(c: { url: string; repo: string; number: number; text: string; busy?: boolean; linkOnly?: boolean }): string {
  const text = c.text.length > 600 ? `${c.text.slice(0, 600)}…` : c.text;
  const head = `↪️ From GitHub (<${c.url}|${c.repo}#${c.number}>)${c.busy ? ", next after what I'm on now" : ""}`;
  // In a channel, people there may not see the repo: a link only.
  return c.linkOnly ? `${head}.` : `${head}:\n>${text.replace(/\n/g, "\n>")}`;
}

export interface CardInput {
  snap: PrSnapshot;
  watch: Watch;
  outcomes: FindingOutcome[];
  /** An automatic turn is running for this PR right now. */
  working: "review" | "ci" | null;
  maxRounds: number;
  ticket: string | null;
  /** Auto-fix only runs on the owner's own PRs. */
  mine: boolean;
}

/** The PR card: one Slack message, edited in place as things change. */
export function renderCard(c: CardInput): string {
  const { snap, watch } = c;
  const state = snap.state === "MERGED" ? " · merged 🎉" : snap.state === "CLOSED" ? " · closed" : snap.isDraft ? " · draft" : "";
  const out = [`🍪 <${snap.url}|PR #${snap.number}> · ${snap.title}${c.ticket ? ` · ${c.ticket}` : ""}${state}`];
  if (snap.state !== "OPEN") return out.join("\n");

  // The same check can run twice (on push and on pull_request): name it once.
  const failing = [...new Set(snap.checks.filter((ch) => isFailing(ch.state)).map((ch) => ch.name))];
  const ci =
    snap.ci === "SUCCESS"
      ? "CI ✅"
      : isFailing(snap.ci)
        ? `CI ❌ ${failing.slice(0, 3).join(", ")}${failing.length > 3 ? "…" : ""}`
        : snap.ci
          ? "CI ⏳"
          : "CI —";
  const perBot = new Map<string, { total: number; open: number }>();
  for (const f of snap.findings) {
    const b = perBot.get(f.bot) ?? { total: 0, open: 0 };
    b.total++;
    if (!f.resolved && !f.outdated) b.open++;
    perBot.set(f.bot, b);
  }
  const reviews = [...perBot].map(([bot, b]) => `${botName(bot)} ${b.total} → ${b.open ? `${b.open} open` : "all resolved"}`);
  const people = snap.humanComments ? [`${snap.humanComments} from people`] : [];
  out.push([ci, ...(reviews.length ? reviews : ["no AI review comments yet"]), ...people].join(" · "));

  const pushed = c.outcomes.filter((o) => o.outcome === "pushed_back");
  if (pushed.length) {
    const reasons = pushed
      .map((o) => o.reason)
      .filter(Boolean)
      .slice(0, 3);
    out.push(`Pushed back on ${pushed.length}${reasons.length ? `: ${reasons.join("; ")}` : ""}`);
  }

  if (!c.mine) out.push("_Not your PR, so I'm only watching it._");
  else if (c.working === "review") out.push("⏳ _Working through the review comments…_");
  else if (c.working === "ci") out.push("⏳ _Fixing CI…_");
  else if (watch.paused) out.push("⏸️ Auto-fix paused. Reply `resume` to turn it back on.");
  else if (watch.stuck === "failed")
    out.push("⚠️ The last review fix failed, so automatic fixes are stopped. Reply `retry` to run it again, or `resume` to start fresh.");
  else if (watch.rounds) out.push(`Review round ${watch.rounds} of ${c.maxRounds}`);
  return out.join("\n");
}

/**
 * The card's buttons and its grey footer. The buttons follow the PR's state, at most three, the
 * likely next step first. The footer names the reply commands, so they're known without buttons
 * (an older relay has no buttons; replying works everywhere).
 */
export function cardControls(c: CardInput): { commands: GhCommand[]; footer: string } {
  const { snap, watch } = c;
  if (snap.state !== "OPEN" || !c.mine) return { commands: [], footer: "" };
  const commands: GhCommand[] = [];
  const green = snap.ci === "SUCCESS" || (snap.ci === null && !snap.checks.length);
  if (c.working) commands.push("pause");
  else {
    if (watch.stuck === "failed") commands.push("retry");
    if (watch.paused || watch.stuck === "failed" || watch.stuck === "rounds" || watch.ciStuck === "ci") commands.push("resume");
    if (isFailing(snap.ci)) commands.push("rerun");
    if (green && snap.isDraft) commands.push("ready");
    if (!commands.includes("resume")) commands.push("pause");
  }
  return { commands: commands.slice(0, 3), footer: CARD_FOOTER };
}

/** Under the card. Never starts a part with "for ": the relay's "· for <name>" follows it. */
export const CARD_FOOTER = "I fix AI review comments and red CI here on my own · reply `pause`, `resume`, `rerun` or `ready` in this thread anytime";

/** Open findings worth listing in a ping: pushed back, or minor ones left alone. */
/**
 * Open threads for the Ready ping: AI findings the agent never answered first, then people's
 * threads, then findings it pushed back on or left (minor). `unanswered` counts the first kind.
 */
export function openList(snap: PrSnapshot, outcomes: FindingOutcome[]): { text: string; unanswered: number } {
  const known = new Map(outcomes.map((o) => [o.url, o]));
  const open = snap.findings.filter((f) => !f.resolved && !f.outdated);
  const label = (f: Finding) => `<${f.url}|${botName(f.bot)}${f.path ? ` on ${f.path}` : ""}>`;
  const unanswered = open.filter((f) => !known.has(f.url) && f.severity === "major");
  const rest = open.filter((f) => !unanswered.includes(f));
  const items = [
    ...unanswered.map((f) => `• ${label(f)} (not answered)`),
    ...snap.humanThreads.map((t) => `• <${t.url}|${t.author}${t.path ? ` on ${t.path}` : ""}> (a person)`),
    ...rest.map((f) => {
      const o = known.get(f.url);
      return `• ${label(f)}${o?.reason ? `: ${o.reason}` : o ? "" : " (minor, left for you)"}`;
    }),
  ];
  const shown = items.slice(0, 5);
  if (items.length > shown.length) shown.push(`…and ${items.length - shown.length} more on <${snap.url}|the PR>`);
  return { text: shown.join("\n"), unanswered: unanswered.length };
}

/** The "working on it" comment on GitHub: GitHub Markdown, before githubBody adds the signature. */
export const progressLines = {
  start: "🍪 **Working on it.** My steps show here as I go, and the answer replaces this comment.",
  /** `start` on a public repo, where the steps aren't shown. */
  startPublic: "🍪 **Working on it.** The answer replaces this comment.",
  /** `timeline`: the Slack status line's text (current step on top, then the finished ones). */
  update: (timeline: string) => `🍪 **Working on it**\n\n${timeline}\n\nThe answer replaces this comment.`,
  failed: "⚠️ I couldn't finish this. Its owner can reply `retry` in Slack, or write a new `/cook` here.",
  stopped: "⏹️ Stopped by its owner. A new `/cook` here starts it again.",
  inSlack: "⏸️ This continues with its owner in Slack. Nothing more is posted here unless they ask for it with `/cook`.",
  secret: "⚠️ The answer stayed in Slack: it looked like it held a token or key, so it isn't posted here.",
  /** Left in place of this comment when GitHub won't delete it once the review is posted. */
  reviewPosted: "✅ The review is posted below.",
};

export const ghLines = {
  ready: (who: string, url: string, open: string, draft: boolean, unanswered = 0) =>
    `${who} <${url}|your PR> is ready for you: CI is green (or there is none) and the AI reviews are handled${unanswered ? `, except ${unanswered} the agent didn't answer` : ""}.${draft ? " It's still a draft: reply `ready` to mark it ready for review." : ""}${open ? `\nStill open, for you to decide:\n${open}` : ""}`,
  stuckRounds: (who: string, url: string, n: number) =>
    `${who} I've done ${n} rounds of AI review fixes on <${url}|the PR> and the reviewers keep finding things, so I've stopped. Have a look, then reply \`resume\` for ${n} more rounds.`,
  stuckCi: (who: string, url: string, n: number) =>
    `${who} CI on <${url}|the PR> is still failing after ${n} fixes, so I've stopped. Have a look, or reply \`resume\` to let me try again.`,
  infraRed: (who: string, url: string, checks: string[]) =>
    `${who} CI on <${url}|the PR> didn't finish (${checks.slice(0, 3).join(", ")} cancelled or timed out), even after a rerun. Reply \`rerun\` to try once more.`,
  ciNotFixed: (who: string, url: string, note: string | null) =>
    `${who} CI on <${url}|the PR> is still failing and I didn't change anything${note ? `: ${note}` : "."} Have a look, or reply \`rerun\`.`,
  baseRed: (who: string, url: string, checks: string[]) =>
    `${who} CI on <${url}|the PR> fails on ${checks.slice(0, 3).join(", ")}, which also fails on the base branch. That's not this PR's doing, so I've left it alone.`,
  changesRequested: (who: string, url: string, reviewer: string) =>
    `${who} ${reviewer} asked for changes on <${url}|the PR>. Tell me here what to do, or write \`/cook\` and your notes in a comment on the PR.`,
  secretBlocked: (who: string, url: string) =>
    `${who} I didn't post my answer on <${url}|GitHub>: it looked like it contained a token or key. It's here in Slack only.`,
  startFailed: (who: string) => `${who} I couldn't start on this (see the worker log). Reply here to try again.`,
  postFailed: (who: string, url: string, kind: "answer" | "finding") =>
    kind === "answer"
      ? `${who} I couldn't post my answer on <${url}|GitHub> (GitHub kept refusing for hours). It's here in Slack only.`
      : `${who} a reply on a review comment wasn't posted on <${url}|the PR> (GitHub kept refusing for hours). The fix itself was pushed; the thread just has no answer.`,
  answeredInSlack: "Answered in Slack, where the conversation continued.",
  /** The owner's answer from the ✍️ Answer form to a question the agent asked here. */
  fromSlack: (text: string) => `Answered in Slack:\n\n${text.replace(/^/gm, "> ")}`,
  /** Under the agent's questions in Slack: the ✍️ Answer form, the only answer copied to GitHub. */
  answerOffer: (url: string, label: string) =>
    `✍️ To answer on <${url}|${label}> as well, use *Answer*. A plain reply here goes to the agent but stays in Slack.`,
  answerIntro: "Your answer is posted on the issue or PR, then sent to the agent.",
  /** After the form: what was sent (quoted in a DM; a channel gets only the link, as for the questions). */
  formAnswer: (url: string, label: string, text?: string) =>
    `✍️ Answered with the form, sent to the agent and copied to <${url}|${label}>.${text ? `\n${text.replace(/^/gm, "> ")}` : ""}`,
  answerSecretBlocked: (who: string, url: string) =>
    `${who} I didn't copy your answer to <${url}|GitHub>: it looked like it contained a token or key. The agent still got it.`,
  /** The form's message, once its round is over. */
  answerClosed: "_Answered._",
  answerInThread: "_Answered here in Slack, so nothing was copied to GitHub._",
  staleAsk: "Those questions were already answered, or replaced by newer ones.",
  answeredOnGithub: (url: string, label: string) => `↪️ Answered on GitHub: <${url}|${label}>.`,
  linkOnly: (url: string, label: string, failed: boolean) =>
    failed
      ? `I couldn't answer your \`/cook\` on <${url}|${label}>. Reply \`retry\` here to try again.`
      : `I need something from you to answer your \`/cook\`: see <${url}|${label}>.`,
  retired: "_No longer watched: this conversation moved on to another PR. Write `/cook` on this one to watch it again._",
  paused: "⏸️ Paused: I won't fix review comments or CI on this PR until you reply `resume`.",
  resumed: (rounds: number) => `▶️ Back on: I'll handle AI review comments and CI on this PR again (${rounds} more rounds).`,
  rerun: (n: number) =>
    n ? `🔁 Rerunning ${n} failed CI ${n === 1 ? "run" : "runs"}.` : "Nothing to rerun: no failed GitHub Actions runs on the latest commit.",
  markedReady: "🚀 Marked ready for review.",
  alreadyReady: "It's already marked ready for review.",
  noPr: "There's no open PR in this conversation yet.",
  commandFailed: (what: string) => `I couldn't ${what} on GitHub just now. Try again in a minute.`,
  /** On the issue a conversation started from, once the PR it opened for it is merged. */
  issuePrMerged: (prUrl: string, number: number) => `✅ [#${number}](${prUrl}), the PR for this issue, is merged.`,
  buttonStale: "That button is for a PR that's merged, closed or no longer watched here, so nothing happened.",
  retrying: "🔁 Retrying the last fix.",
  nothingToRetry: "Nothing to retry: the last fix didn't fail.",
  /** A ping's buttons, replaced with what pressing one did. */
  done: (text: string, outcome: string) => `${text}\n→ ${outcome}`,
};
