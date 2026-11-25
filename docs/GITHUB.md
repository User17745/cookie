# Cookie on GitHub: design

Status: in progress on `feat/github`.

Cookie already opens PRs from Slack conversations and tells the owner when one is merged. This
adds GitHub as a second place it listens, with Slack staying the place it talks to you.

## What it does

1. **Handles AI reviews on its own PRs.** When CodeRabbit, Greptile or Macroscope leave review
   comments on a PR Cookie opened, the owner's agent checks every finding against the code. It fixes
   the valid ones, pushes, and replies on each thread: what changed, or why it wasn't changed. Then it
   resolves the thread. You do nothing.
2. **Fixes red CI on its own PRs.** It reads the failing check's log, pushes a fix, and stops after
   3 tries.
3. **Keeps one PR card in Slack.** One message in the Slack thread the work started in, edited in
   place, never a new message per event:

   ```
   🍪 PR #42 · Add retry to uploads · BUG-123
   CI ✅ · CodeRabbit 5 threads, all resolved · Greptile 1, resolved
   Pushed back on 2: false positive on a null check; style only
   Review round 2 of 3
   ```

4. **Pings you only when you're needed.** A new message that tags you, and only for:
   - **Ready:** CI green, every AI thread resolved, nothing pushed for 10 minutes.
   - **Stuck:** 3 review rounds or 3 CI fixes used up, or a turn failed.
   - **A person asked for changes** (a human `CHANGES_REQUESTED` review).
   - **Merged / closed** (already there today).
5. **`/cook` or `/cookie` on GitHub.** Write it at the start of a line in a comment on an issue or PR,
   in a repo you list, and your own agent picks it up:
   - On a PR or issue Cookie already works on: it continues the same agent conversation and the same
     Slack thread.
   - Anywhere else: a new conversation starts in your DM with Cookie (the Slack thread for it). On an
     issue that asks for a change, the agent opens a draft PR that says `Closes #N`, and that PR gets
     the card and the review handling above.
   - The answer is posted back as a GitHub comment as well as in Slack.
6. **Thread commands in Slack:** in a conversation that has a PR, reply `pause` (stops automatic
   fixes for that PR), `resume`, `rerun` (reruns failed CI jobs) or `ready` (marks a draft PR ready
   for review). `stop` keeps its current meaning and also pauses automatic fixes.

## Who can make it act (trust)

Issue and PR text is untrusted input to an agent with a shell on your machine. Cookie acts on
exactly two things:

- **Your own comment** that starts a line with `/cook` or `/cookie`, in a repo listed in
  `GITHUB_REPOS` or on a PR Cookie opened for you. "You" is the `gh` login on your machine
  (`gh api user`).
- **A review from an allow-listed AI reviewer, only on a PR Cookie opened and that you authored.**
  The reviewer must be a GitHub App (GraphQL `__typename == "Bot"`), not just a matching name:
  `greptile-apps` is also an ordinary user account, so name matching alone could be spoofed.

Everything else is ignored, trigger or not. Also:

- Cookie posts as you, so its own comments would pass the "your comment" check. Everything it posts
  carries a hidden marker (`<!-- cookie -->`), and marked comments are never triggers.
- `/cook` only counts at the start of a line, outside quotes (`>`) and code blocks.
- A finding is the first comment of a review thread. Replies inside a thread (including the bot's
  answers to Cookie) are not new findings.
- Answers go back to GitHub only for turns GitHub started. A Slack conversation is never copied to
  GitHub, because Slack text can be private and the relay masks personal details in it.

## How it works

All of it runs on the worker, with the owner's own `gh` login, by polling. Nothing changes on the
relay apart from one optional field (below), and there is no public endpoint.

- **What's watched:** every conversation whose agent opened a PR (`prUrl`, as today), plus the repos
  in `GITHUB_REPOS` for `/cook`.
- **Every minute** (`GITHUB_POLL_MS`), on its own timer so slow `gh` calls never hold up Slack
  replies, it takes one GraphQL snapshot per open PR: state, author, head commit, the CI rollup,
  reviews and review threads. It also lists new issue, PR and inline comments in each watched repo
  since the last poll (two REST calls per repo).
- **State lives in its own tables** (`gh_watch`, `gh_seen`, `gh_findings`) in the worker's database,
  so GitHub polling never touches a conversation's `updatedAt`, which DM continuation and queue order
  rely on.
- **Starting work:** an automatic turn goes into the conversation's existing T3 thread only when that
  conversation is idle. While a turn runs or waits in the queue, the poll just tries again next
  minute. Automatic turns don't post their reply in Slack; their result updates the card instead.
  A failed automatic turn tags you, like any failure.
- **Rounds:** each new batch of AI findings is one round. After 3 rounds (`GITHUB_MAX_ROUNDS`) Cookie
  stops and tells you. Review bots re-review after every push, so without this limit the loop would
  never end.
- **Upgrade safety:** PRs already open when this ships start with their existing AI threads marked
  as seen, so the first poll doesn't send a burst of fix turns.
- **Only your PRs:** the agent's result block names the PR, so it could name someone else's. Automatic
  fixes run only when the PR's author is the `gh` login.

### The agent's report

The automatic-turn prompt asks the agent to end with the usual `reply-result` block plus a
`findings` list: `{ "url", "outcome": "fixed" | "pushed_back", "reason" }`. The card's numbers
come from GitHub itself (resolved threads, the check rollup); the agent's list adds only the
pushback reasons. Outcomes are kept per reviewer (`gh_findings`), which is what a later
"which reviewer is worth it" scorecard reads.

### Reviewer formats (checked on public PRs, 2026-11-26)

| Tool | Login (App) | Findings arrive as |
| --- | --- | --- |
| CodeRabbit | `coderabbitai[bot]` | review threads (severity like **Major**), plus outside-diff notes and nitpicks inside the review body |
| Greptile | `greptile-apps[bot]` | review threads with P0/P1/P2 badges, plus a summary comment |
| Macroscope | `macroscopeapp[bot]` | review threads (🟡 **Medium**), approvability reviews and comments |

The worker triggers a round on new unresolved bot threads, and also on a new bot review whose body
lists findings outside the diff. The agent is told to read both.

## Jira (parallel work on `feat/jira`)

The Jira worktree links a conversation to a ticket key. Here:

- The card shows a ticket key found in the PR's branch or title (`BUG-123`), so the two line up with
  no shared code.
- PR events that Jira cares about (opened, merged, ready) are the same ones that update the card; the
  Jira side can move the ticket on them.

## Relay: GitHub login (prepared, not used yet)

A worker sends its owner's GitHub login to the relay when it connects (`profile` message). The relay
stores it next to the pairing. Nothing reads it yet. It is the mapping webhooks will need later, and
Jira can add its account ID to the same message.

## Config (worker `.env`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `GITHUB` | `on` | `off` turns all of this off |
| `GITHUB_REPOS` | (none) | `owner/repo, …` where `/cook` comments are picked up |
| `GITHUB_REVIEW_BOTS` | `coderabbitai,greptile-apps,macroscopeapp` | AI reviewers whose findings are fixed automatically |
| `GITHUB_POLL_MS` | `60000` | How often to check GitHub |
| `GITHUB_MAX_ROUNDS` | `3` | Review rounds per PR before stopping |
| `GITHUB_MAX_CI_FIXES` | `3` | CI fix attempts per PR before stopping |

## Later

- Reactions on the card as controls (needs a `reaction_added` event in the Slack manifest).
- Reviewer scorecard and a morning DM.
- Webhooks through a GitHub App on the relay (the relay would hold the App key and hand workers
  short-lived tokens), when polling latency starts to matter.
