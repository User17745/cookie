// What the bot says about Jira, in Slack and on tickets. See docs/JIRA.md.
import { brand } from "../brand.ts";

const link = (url: string, key: string) => `<${url}|${key}>`;
const mode = (m: string) => (m === "test" ? "test" : "build");

/** Every comment the worker posts on a ticket ends with this; comments that carry it are never treated as events. */
export const footerMark = () => `coding agent (${brand.name})`;

export const jiraLines = {
  /** The top of a Jira job's thread in the owner's DM. */
  header: (key: string, url: string, summary: string, m: string, via: string) =>
    `${m === "test" ? "🧪" : "📋"} *${link(url, key)}* · ${summary}\n` +
    `${m === "test" ? "Test" : "Build"} job, handed over in ${via}. Replies here go to the agent. Answers to its questions are copied to the ticket, and comments on the ticket are copied here.`,
  /** In the Slack thread where `take` / `test` was typed. */
  startedElsewhere: (key: string, permalink: string | undefined) =>
    `On it: ${key} is being worked on in ${permalink ? `<${permalink}|your DM with me>` : "your DM with me"}, where the ticket's comments are copied.`,
  alreadyRunning: (key: string, m: string, permalink: string | undefined, noted = false) =>
    `${key} already has a ${mode(m)} job: ${permalink ? `<${permalink}|here>` : "in your DM with me"}.${noted ? " I've passed your note to it." : ""}`,
  notWatched: (key: string, projects: string[]) =>
    `${key} isn't in a project I watch (${projects.join(", ")}). Add it to JIRA_PROJECTS in your worker's settings.`,
  notFound: (key: string, why: string) => `I couldn't open ${key} in Jira: ${why}`,
  closed: (key: string, url: string, status: string) =>
    `${link(url, key)} is closed ("${status}"), so I didn't start. To work on it anyway, comment \`@${brand.handle} build\` or \`@${brand.handle} test\` on it, or say \`take ${key}\` / \`test ${key}\` here.`,
  /** A comment on the ticket, copied into the job's thread. */
  comment: (who: string, text: string, url: string) => `💬 *Jira* · ${who} (<${url}|comment>):\n${quote(text)}`,
  restrictedComment: (who: string, url: string) => `💬 *Jira* · ${who} left a restricted comment. <${url}|Open it in Jira>.`,
  sentAsAnswer: "↪️ Sent to the agent as an answer.",
  notAnAnswer: (who: string) =>
    `Not sent to the agent: from Jira, only the reporter or you can answer its questions. Reply here to pass on what ${who} said.`,
  moved: (key: string, to: string, who: string) => `🔀 ${key} was moved to *${to}* by ${who}.`,
  movedToQa: (key: string, to: string, who: string) => `🔀 ${key} was moved to *${to}* by ${who}. Reply \`test\` here to have it tested.`,
  closedNow: (key: string, to: string) => `🔀 ${key} is now *${to}* (closed). I've stopped following it; nothing more goes on the ticket.`,
  unlabeled: (key: string, label: string) => `🏷️ The \`${label}\` label came off ${key}, so I've stopped following it; nothing more goes on the ticket.`,
  /** After a reply went on the ticket: what happened there, in one line. */
  posted: (key: string, url: string, extra: string[]) => `📝 Copied to ${link(url, key)}${extra.length ? ` · ${extra.join(" · ")}` : ""}.`,
  movedTo: (to: string) => `moved to *${to}*`,
  /** The start move, made when the agent starts work. */
  workStarted: (key: string, url: string, line: string) => `▶️ Work started on ${link(url, key)}: ${line}.`,
  moveUnavailable: (name: string, available: string[]) => `couldn't move it to "${name}" (moves available now: ${available.join(", ") || "none"})`,
  pickedUp: (key: string, url: string, extra: string[]) => `📌 Picked up ${link(url, key)}${extra.length ? `: ${extra.join(" · ")}` : ""}.`,
  receiptPosted: "noted on the ticket",
  answerCopied: (key: string, url: string) => `↪️ Copied to ${link(url, key)} as your answer.`,
  answerHeld: (key: string, why: string) => `⚠️ I couldn't copy your answer to ${key} (${why}), so I haven't sent it to the agent either. Send it again to retry.`,
  testRunning: "A test is running; wait for its result.",
  buildRunning: (key: string) => `The build job for ${key} is still working, so its fix isn't in yet. Reply \`test\` once it's done.`,
  signOffElsewhere: (key: string, permalink: string | undefined) =>
    permalink ? `Sign off ${key} in <${permalink}|its test thread>, where the result is.` : `${key} has no test result yet. Reply \`test\` here to have it tested.`,
  ticketUnreadable: (key: string, why: string) => `⚠️ I couldn't read ${key} 3 times in a row, so I'm skipping what happened on it: ${why}`,
  alreadySigned: "This test result is already signed off. A new test run gives a new result to sign off.",
  moveFailed: (name: string, why: string) => `couldn't move it to "${name}": ${why}`,
  followingAgain: (key: string) => `🏷️ Following ${key} again. Reply here, or comment \`@${brand.handle} …\` on the ticket, to give it more to do.`,
  unfollowed: (key: string) =>
    `You stopped following ${key} (the label came off, or it was closed), so nothing more goes on the ticket. Put the label back, or say \`take ${key}\` / \`test ${key}\`, to follow it again.`,
  retesting: (key: string, permalink: string | undefined) => `🧪 Testing ${key} again in ${permalink ? `<${permalink}|its test thread>` : "its test thread"}.`,
  sentBackToBuild: (key: string, permalink: string | undefined) =>
    `↩️ ${key} was sent back from ${permalink ? `<${permalink}|testing>` : "testing"}. The test report went to the agent, word for word, to fix. Reply \`test\` here once the fix is in to test it again.`,
  reportPassed: "the report went to the build job to fix",
  fixNotOnOpenPr: "the fix isn't on an open PR, so the ticket wasn't moved (ask for a new PR to move it forward)",
  postFailed: (key: string, why: string) => `⚠️ I couldn't post this on ${key}: ${why}`,
  /** After a test result: the reply that matches the verdict first. */
  signOff: (verdict: "pass" | "fail", pass?: string, fail?: string) => {
    const approve = `\`approve\`${pass ? ` (moves it to *${pass}*)` : ""}`;
    const back = `\`send back\`${fail ? ` (moves it to *${fail}*)` : ""}`;
    const tip = "To send it back with a reason, write `send back: …`.";
    return verdict === "pass" ? `Passed. Reply ${approve} to sign it off, or ${back}. ${tip}` : `Failed. Reply ${back} to sign it off, or ${approve} to pass it anyway. ${tip}`;
  },
  nothingToSignOff: "There's no test result here to sign off yet.",
  signedOff: (key: string, pass: boolean, extra: string[]) => `${pass ? "✅ Approved" : "↩️ Sent back"}: ${key}${extra.length ? ` · ${extra.join(" · ")}` : ""}.`,
  prMerged: (key: string, extra: string[], canTest: boolean) =>
    `🔀 Jira: noted the merge on ${key}${extra.length ? ` · ${extra.join(" · ")}` : ""}.${canTest ? " Reply `test` here once it's deployed to have it tested." : ""}`,
  jiraDown: (why: string) => `⚠️ I can't reach Jira, so tickets handed to me aren't being picked up: ${why}\nCheck \`jira auth status\` on your machine. I'll say when it's working again.`,
  jiraBack: "✅ Jira is reachable again; tickets are being picked up.",
  eventFailed: (key: string, why: string) => `⚠️ Something on ${key} couldn't be handled after 3 tries, so I've skipped it: ${why}`,

  // On the ticket (posted as the owner, with the footer).
  receipt: (m: string) =>
    m === "test" ? "Picked up for testing. The results will be posted here." : "Picked up. Questions, if any, and the result will be posted here.",
  questionsIntro: "has a few questions before going ahead:",
  slackAnswer: (who: string, text: string) => `Answer from ${who} (in Slack):\n\n${text}`,
  slackNote: (who: string, text: string) => `From ${who} (in Slack):\n\n${text}`,
  prComment: (state: "MERGED" | "CLOSED", url: string) => (state === "MERGED" ? `PR merged: ${url}` : `PR closed without merging: ${url}`),
  verdictComment: (who: string, pass: boolean, reason?: string) => (pass ? `QA approved by ${who}.` : `QA: sent back by ${who}.${reason ? `\n\nReason: ${reason}` : ""}`),
  footer: (owner: string, prUrl?: string | null) => `Posted by ${owner}'s ${footerMark()}${prUrl ? ` · PR: ${prUrl}` : ""}`,
};

function quote(text: string): string {
  const clipped = text.length > 2500 ? `${text.slice(0, 2500)}… (more in Jira)` : text;
  return clipped
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}
