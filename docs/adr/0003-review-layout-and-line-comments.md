# 0003: Reviews open with a verdict and risk line, and put findings on the lines they're about

- **Status:** Accepted, 2026-12-09, shipped in 0.61.0.
- **Where:** `src/agent/result.ts` (`merge`, `risk`, `comments`, `verdictLines`),
  `src/github/text.ts` (`slackToMarkdown`, `reviewPayload`, `reviewFallback`),
  `src/github/watcher.ts` (`#enqueueLineComments`, the `review` outbox item), `src/jira/adf.ts`
  (nested lists), the `github-pr-support` skill, [GITHUB.md](../GITHUB.md) item 7.

## Context

The findings in Cookie's PR reviews and Jira comments were useful, but hard to read. Twelve real
reviews were each 2,750–4,930 characters in one PR comment. CodeRabbit, Greptile and Macroscope post
a short summary and put each finding (about 430–540 visible characters) on the line it's about, where
it can be resolved on its own. On top of that, the reply was written once in Slack's format and
copied everywhere, which broke on GitHub and Jira:

- `•` bullets stayed plain text on GitHub, so every list showed as one paragraph.
- Lines straight after a table were read as more table rows.
- Jira flattened indented lists into one level.

## Decision

1. **The verdict and risk are fields, not prose.** `merge` (`ok`, `fix_first`, `no`) and `risk`
   (`low`, `medium`, `high`) in the `reply-result` block. The worker turns them into two lines with
   fixed icons at the top of the reply, so every place the reply goes shows the same thing.
2. **Findings on a changed line go on that line.** `comments: [{path, line, startLine?, body}]` in the
   result block. The worker posts them as one GitHub review with `event: COMMENT`, after the summary
   comment. It never approves or requests changes: that would be the owner's account formally
   approving a review no person has checked. If GitHub refuses a line (HTTP 422, the line isn't in
   the diff), the comments go in one PR comment instead, so nothing is lost. Before posting, the
   worker reads which lines the diff shows, so only the comments it can't place go in that PR
   comment. The review is sent with the commit the agent reviewed (`commit`, or the head when the
   turn ended), so a later push can't move a comment onto other code. It waits for the summary to
   post first. Once it's posted, what's left is saved with it, so a retry neither repeats nor
   drops a comment. Comments left out (they looked like a secret, or went over the cap of 30) are
   counted in the review's text.
3. **The converters write each place's own format.** GitHub gets `-` lists and blank lines around
   tables; Jira gets lists inside list items.
4. **The skill sets the layout.** It has the summary, a findings table with four severity words (Must fix,
   Should fix, Question, Nit), one line each for the security review and the tests, and everything
   else folded in `<details>`.

## Options considered

- **Keep one comment, only fix the formatting.** It's cheaper, but findings still can't be resolved
  one by one, and readers still have to find each line themselves.
- **Let the agent post the review itself with `gh`.** Rejected. Skills say the agent never writes to
  GitHub, so that every post is masked, marked and retried by the worker.
- **Approve or request changes from the verdict.** Rejected for the reason in decision 2.
- **Icons written by the agent.** Rejected. They'd drift between reviews, and Slack, GitHub and Jira
  would each need their own rule.

## Consequences

- A review needs the updated `github-pr-support` skill to use the new fields. A thread that loaded
  the old skill keeps writing the old layout, which still posts correctly.
- On a re-review, Cookie's own line comments that are now fixed aren't resolved automatically yet:
  the "Earlier findings / Now" table in the summary says which are fixed. See BACKLOG.md.
- Jira has no folding in this change: `<details>` is GitHub only.
- As with every other outbox post, a timeout after GitHub already created the review means the
  retry posts it a second time.
