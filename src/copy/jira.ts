// What the bot says about Jira, in Slack and on tickets. See docs/JIRA.md.
import { brand } from "../brand.ts";

const link = (url: string, key: string) => `<${url}|${key}>`;
const mode = (m: string) => (m === "test" ? "test" : "build");

/** How the AI note at the top of an agent's reply starts (see jiraLines.aiNote and jobComment). */
export const AI_NOTE_LEAD = "🍪 AI-generated reply:";
/** Every comment the worker posts on a ticket ends with this; comments that carry it are never treated as events. */
export const footerMark = () => `coding agent (${brand.name})`;

export const jiraLines = {
  /** The top of a Jira job's thread in the owner's DM. */
  /** `form`: the ✍️ Answer form is on (the relay's buttons); without it, answers are given on the ticket. */
  header: (key: string, url: string, summary: string, m: string | undefined, via: string, form = false) =>
    `${m === "test" ? "🧪" : "📋"} *${link(url, key)}* · ${summary}\n` +
    `${m === "test" ? "Test job" : m === "build" ? "Build job" : "Handed over"} in ${via}. Replies here go to the agent and stay in Slack. ${form ? "Answers sent with *Answer* are copied to the ticket" : "Answer its questions on the ticket to have them copied"}, and comments on the ticket are copied here.`,
  /** In the Slack thread where `take` / `test` was typed. */
  startedElsewhere: (key: string, permalink: string | undefined) =>
    `On it: ${key} is being worked on in ${permalink ? `<${permalink}|your DM with me>` : "your DM with me"}, where the ticket's comments are copied.`,
  /** `passed`: what was handed to the job with it (the owner's note, or only what they forwarded or linked). */
  alreadyRunning: (key: string, m: string, permalink: string | undefined, passed?: "note" | "linked") =>
    `${key} already has a ${mode(m)} job: ${permalink ? `<${permalink}|here>` : "in your DM with me"}.${
      passed === "note" ? " I've passed your note to it." : passed === "linked" ? " I've passed what you forwarded to it." : ""
    }`,
  whichSite: (key: string, profiles: string[]) =>
    `${key.split("-")[0]} is on more than one of your Jira sites (jira profiles ${profiles.join(", ")}), so I haven't picked one. Hand ${key} over on the ticket itself (the label or a comment), or narrow JIRA_PROFILE.`,
  notFound: (key: string, why: string) => `I couldn't open ${key} in Jira: ${why}`,
  closed: (key: string, url: string, status: string) =>
    `${link(url, key)} is closed ("${status}"), so I didn't start. To work on it anyway, comment \`@${brand.handle}\` with what you need on it, or say \`take ${key}\` / \`test ${key}\` here.`,
  /** A comment on the ticket, copied into the job's thread. */
  comment: (who: string, text: string, url: string) => `💬 *Jira* · ${who} (<${url}|comment>):\n${quote(text)}`,
  restrictedComment: (who: string, url: string) => `💬 *Jira* · ${who} left a restricted comment. <${url}|Open it in Jira>.`,
  sentAsAnswer: "↪️ Sent to the agent as an answer.",
  notAnAnswer: (who: string) => `Not sent to the agent: from Jira, only the reporter or you can answer its questions. Reply here to pass on what ${who} said.`,
  /** A comment with the trigger in it is a request for its writer's own agent, never an answer. */
  handedOverNotAnswer: (who: string) =>
    `Not sent to the agent: ${who} wrote \`@${brand.handle}\` in it, so it's a request for their own agent, not an answer. Reply here to pass it on.`,
  /** Someone other than its writer (and you) edited the comment: its words may not be theirs. */
  editedNotUsed: (who: string, editor: string) =>
    `Not sent to the agent: ${editor} edited ${who}'s comment, so it isn't taken as a request or an answer. Reply here to pass it on.`,
  editedTrigger: (key: string, url: string, editor: string) =>
    `⚠️ Your \`@${brand.handle}\` comment on ${link(url, key)} was edited by ${editor}, so I didn't act on it. Comment again, or say \`take ${key}\` here.`,
  /** Another teammate's agent has a job on the ticket (its receipt or questions are there, with no result yet). */
  taken: (key: string, url: string, name: string, buttons: boolean) =>
    `🤝 ${link(url, key)} is already with ${name}'s agent, so I haven't started. ${
      buttons ? "Start anyway if you both mean to work on it." : `To start anyway, say \`take ${key} anyway\` (or \`test ${key} anyway\`).`
    }`,
  startAnyway: "Start anyway",
  startedAnyway: "_Started anyway._",
  staleAnyway: "That offer is out of date: the ticket was started since, or a newer offer replaced it.",
  anywayFailed: (key: string, why: string) => `⚠️ I couldn't start ${key}: ${why}. Click Start anyway again to retry.`,
  /** Files left off the ticket because they hold this machine's relay key. */
  keyFileLeftOut: (n: number) => `${n} file${n === 1 ? "" : "s"} left off: ${n === 1 ? "it holds" : "they hold"} this machine's relay key`,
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
  answerHeld: (key: string, why: string) =>
    `⚠️ I couldn't copy your answer to ${key} (${why}), so I haven't sent it to the agent either. Send it again to retry.`,
  testRunning: "A test is running; wait for its result.",
  signingOff: "This test result is being signed off. Reply `test` once that's done to test again.",
  testWaiting: "The test is waiting on an answer to its questions, so the earlier result can't be signed off now. Answer them first.",
  buildRunning: (key: string) => `The build job for ${key} is still working, so its fix isn't in yet. Reply \`test\` once it's done.`,
  signOffElsewhere: (key: string, permalink: string | undefined) =>
    permalink
      ? `Sign off ${key} in <${permalink}|its test thread>, where the result is.`
      : `${key} has no test result yet. Reply \`test\` here to have it tested.`,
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
    return verdict === "pass"
      ? `Passed. Reply ${approve} to sign it off, or ${back}. ${tip}`
      : `Failed. Reply ${back} to sign it off, or ${approve} to pass it anyway. ${tip}`;
  },
  nothingToSignOff: "There's no test result here to sign off yet.",
  signedOff: (key: string, pass: boolean, extra: string[]) =>
    `${pass ? "✅ Approved" : "↩️ Sent back"}: ${key}${extra.length ? ` · ${extra.join(" · ")}` : ""}.`,
  prMerged: (key: string, extra: string[], canTest: boolean) =>
    `🔀 Jira: noted the merge on ${key}${extra.length ? ` · ${extra.join(" · ")}` : ""}.${canTest ? " Reply `test` here once it's deployed to have it tested." : ""}`,
  jiraDown: (profile: string, why: string) =>
    `⚠️ I can't reach Jira through the \`${profile}\` jira profile, so tickets handed to me there aren't being picked up: ${why}\nCheck \`jira auth status --profile ${profile}\` on your machine. I'll say when it's working again.`,
  jiraBack: (profile: string) => `✅ Jira is reachable again through the \`${profile}\` jira profile; tickets there are being picked up.`,
  eventFailed: (key: string, why: string) => `⚠️ Something on ${key} couldn't be handled after 3 tries, so I've skipped it: ${why}`,

  // ---- Buttons and forms (docs/JIRA.md, "Buttons and forms") ----
  /** With sign-off buttons, the line under a test result. */
  signOffButtons: (verdict: "pass" | "fail") =>
    `${verdict === "pass" ? "Passed." : "Failed."} Sign it off with the buttons, or reply \`approve\` / \`send back: …\`.`,
  sendBackIntro: (fail?: string) =>
    `The test report goes to the build job, word for word, with your reason${fail ? `, and the ticket moves to *${fail}*` : ""}. The failed checks are filled in; edit them freely.`,
  answerIntro: "Your answer is posted on the ticket and in this thread, then sent to the agent.",
  /** After the answer form: the answer in the thread, so Slack shows what was sent. */
  formAnswer: (who: string, text: string) => `✍️ ${who} answered (form):\n${quote(text)}`,
  answered: "_Answered._",
  testStarted: "_→ 🧪 Testing started._",
  tested: "_→ 🧪 Tested._",
  staleOffer: "That test offer is out of date: it's been tested since, or a newer offer replaced it. Reply `test` here to test again.",
  remindAt: (unix: number) => `_⏰ I'll remind you at <!date^${unix}^{time}|in an hour>._`,
  reminder: (key: string, url: string) => `⏰ Reminder: ${link(url, key)} is ready to be tested.`,
  staleResult: "That result was replaced by a newer test run. Sign off the latest one.",
  staleAsk: "Those questions were already answered, or replaced by newer ones.",
  replaced: "_Replaced by a newer test result._",
  retestVoid: "_Testing again; this result no longer counts._",
  signedOffBy: (pass: boolean) => (pass ? "_✅ Approved._" : "_↩️ Sent back._"),
  unfollowedByYou: (key: string) =>
    `🛑 Stopped following ${key}: running work stopped, and nothing more goes on the ticket. Put the label back to follow it again.`,
  movedByYou: (key: string, line: string) => `🔀 ${key}: ${line} (from the card).`,
  card: (c: {
    key: string;
    url: string;
    summary: string;
    mode: string;
    via: string;
    status?: string;
    pr?: { url: string; state: string | null };
    prLine?: string;
    steps: Array<[string, boolean]>;
    unwatched: boolean;
  }) => {
    const pr = c.pr ? ` · *PR:* <${c.pr.url}|#${c.pr.url.split("/").pop()}>${c.pr.state && c.pr.state !== "OPEN" ? ` ${c.pr.state.toLowerCase()}` : ""}` : "";
    return [
      `${c.mode === "test" ? "🧪" : "📋"} *${link(c.url, c.key)}* · ${c.summary}`,
      `${c.mode === "test" ? "Test job, handed over" : c.mode === "build" ? "Build job, handed over" : "Handed over"} in ${c.via}. Replies here go to the agent; the ticket's comments are copied here.`,
      `*Status:* ${c.status ?? "unknown"}${pr}${c.prLine ? ` · ${c.prLine}` : ""}`,
      c.steps.map(([label, done]) => `${done ? "✅" : "▫️"} ${label}`).join("  ›  "),
      ...(c.unwatched ? ["_Not followed: nothing more goes on the ticket._"] : []),
    ].join("\n");
  },
  homeNote: (otherRunning: number) =>
    `${otherRunning ? `${otherRunning} other conversation${otherRunning === 1 ? " is" : "s are"} running. ` : ""}Buttons here do the same as in the threads; typed replies there still work.`,
  homeWaitingAsk: (n: number) => `The agent has ${n === 1 ? "a question" : `${n} questions`} before going ahead.`,
  homeWaitingSignOff: (verdict: string) => `Test ${verdict === "pass" ? "passed" : "failed"}: waiting for your sign-off.`,
  homeReadyForQa: "Ready to be tested.",
  homeRunning: (m: string | undefined) => (m === "test" ? "Testing." : m === "build" ? "Building." : "Working."),
  homeStatus: (status?: string) => (status ? `Status: ${status}.` : "Idle."),

  // On the ticket (posted as the owner, with the footer).
  receipt: (m: string | undefined) =>
    m === "test" ? "Picked up for testing. The results will be posted here." : "Picked up. Questions, if any, and the result will be posted here.",
  questionsIntro: "has a few questions before going ahead:",
  /** Ends a round of questions nobody will pick up: the owner stopped following the ticket. */
  questionsClosed: "No longer waiting for answers to the questions above: this ticket isn't being worked on now.",
  slackAnswer: (who: string, text: string) => `Answer from ${who} (in Slack):\n\n${text}`,
  slackNote: (who: string, text: string) => `From ${who} (in Slack):\n\n${text}`,
  prComment: (state: "MERGED" | "CLOSED", url: string) => (state === "MERGED" ? `PR merged: ${url}` : `PR closed without merging: ${url}`),
  verdictComment: (who: string, pass: boolean, reason?: string) =>
    pass ? `QA approved by ${who}.` : `QA: sent back by ${who}.${reason ? `\n\nReason: ${reason}` : ""}`,
  /** The panel that opens every reply the agent writes on a ticket: bold lead, then the rest. */
  aiNoteLead: AI_NOTE_LEAD,
  aiNote: (owner: string) => `written by ${owner}'s ${footerMark()}, not by ${owner}. AI can make mistakes: check it before taking it as a go-ahead.`,
  footer: (owner: string, prUrl?: string | null) => `Posted by ${owner}'s ${footerMark()}${prUrl ? ` · PR: ${prUrl}` : ""}`,
};

function quote(text: string): string {
  const clipped = text.length > 2500 ? `${text.slice(0, 2500)}… (more in Jira)` : text;
  return clipped
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}
