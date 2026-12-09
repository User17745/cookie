# Cookie on GitHub: design

Status: built on `feat/github` (`src/github/`), unit-tested, and checked against real GitHub.

Cookie already opens PRs from Slack conversations and tells the owner when one is merged. This
adds GitHub as a second place it listens, with Slack staying the place it talks to you.

## What it does

1. **Handles AI reviews on its own PRs.** When CodeRabbit, Greptile or Macroscope leave review
   comments on a PR Cookie opened, the owner's agent checks every finding against the code. It fixes
   the valid ones and pushes. It writes a reply for each thread: what changed, or why nothing did.
   - The worker posts those replies, never the agent, so they're masked and marked like every other
     post.
   - It resolves only the threads that were fixed. Threads it pushed back on stay open, so a person
     decides.
2. **Fixes red CI on its own PRs.**
   - It first reruns the failed jobs once, in case the failure is flaky.
   - If CI is still red, the agent reads the log and pushes a fix, at most 3 times.
   - It never spends a fix on cancelled or timed-out jobs. If only those remain after the rerun, it
     tells you once.
   - If a fix turn decides the failure isn't the PR's doing and pushes nothing, it tells you once,
     with its reason.
   - A commit the agent pushed as a fix that is still red goes straight to the next fix, with no
     second rerun.
   - If the same checks also fail on the base branch, it says so and leaves the code alone.
3. **Keeps one PR card in Slack.** The card is the message that announces the PR. It is edited in
   place as things change, so there's never a new message per event:

   ```
   @you 🍪 PR #42 · Add retry to uploads · BUG-123
   CI ✅ · CodeRabbit 5 → all resolved · Greptile 2 → 1 open · 1 from people
   Pushed back on 1: false positive on a null check
   Review round 2 of 3
   [ 🚀 Mark ready ]  [ ⏸️ Pause auto-fix ]  [ Open on GitHub ↗ ]
   I fix AI review comments and red CI here on my own · reply `pause`, `resume`, `rerun` or `ready` in this thread anytime
   ```

   - **Buttons follow the state**, at most three, the likely next step first:

     | State | Buttons |
     | --- | --- |
     | A fix is running | Pause |
     | Red CI | Rerun failed CI, Pause |
     | Green draft | Mark ready, Pause |
     | Paused, or stopped after the round or CI-fix budget | Resume |
     | The last review fix failed | Retry the fix, Resume |
     | Otherwise | Pause |

     Each comes with **Open on GitHub**. A merged, closed or someone else's PR has no buttons, and a
     button on an older message does nothing once its PR is merged, closed or no longer watched.
   - **The grey line under the card** names the reply commands, so they're known from the first
     card. Replying works everywhere, including where the buttons don't (an older relay, or after a
     relay restart, when old buttons have expired until the card changes).
   - **Only you can press them.** They're the relay's widgets (`docs/RELAY.md`, "Widgets"): the
     relay checks who pressed and hands your worker a `gh_*` action. A press runs the same command
     as replying the word, the card is redrawn at once, and the confirmation is posted in the thread
     like a typed command's. Presses on one conversation run one at a time, so a double click acts
     once.

4. **Pings you only when you're needed.** A ping is a new message that tags you, sent once each:
   - **Ready**, when all of these hold:
     - CI is green, or the repo has no CI.
     - Every AI finding has been handled.
     - Every AI reviewer that reviewed the PR has reviewed the latest commit, or 20 minutes have passed.
     - No person has asked for changes.
     - No automatic review turn has failed, automatic fixes aren't paused, and the conversation
       isn't waiting on an answer from you.

     Pings that ask for something carry the button for it: Ready on a draft has **Mark ready**,
     stopped after the budget has **Resume**, and CI that didn't finish or wasn't fixed has **Rerun
     failed CI**. Once you press one, its buttons are replaced with what happened ("→ 🚀 Marked
     ready for review."), so an old ping can't be pressed twice.

     The ping lists what's still open for you to decide, with the most urgent first:
     1. Findings the agent was given but didn't answer, marked "not answered". The headline says
        how many.
     2. Open review threads from people.
     3. Findings it pushed back on (with its reason), and minor ones it left. On a draft PR it tells you to reply `ready`.

     It's said once per PR. It's said again only after something new: red CI, new findings, or a
     person asking for changes. A ping that Slack didn't accept is retried on the next poll.
   - **Stuck:** the review-round or CI-fix budget is used up, CI is red on the base branch too, or a
     turn failed.
   - **A person asked for changes** (a `CHANGES_REQUESTED` review), once per review. Ready waits
     while GitHub's review decision still says changes are requested, and comes once that's settled.
     Other comments from people only show as a count on the card.
   - **Merged / closed**, as before.
5. **`/cook` or `/cookie` on GitHub.** Write it anywhere in your own comment, on an issue
   or PR in any repo your `gh` login can see. There's no list of repos: the worker reads your own
   GitHub activity. Within a minute your worker puts 👀 on your comment, even if the agent is busy.
   - **Your own PR that Cookie didn't open:** a `/cook` on it also turns on everything above for that
     PR: the card, AI findings, red CI, and the merged/closed message (Jira hears it too). What's already on it counts as seen; to have existing
     reviews handled, say so in the `/cook`.
   - **A PR:** a `/cook` always starts a new conversation in your DM, with a fresh agent thread, even
     when the PR already has one. Follow-up `/cook`s on it do too. This keeps a review from being
     biased by the work it reviews. The PR's card stays with the conversation that watches it.
   - **An issue that already has a conversation:** the `/cook` continues that conversation,
     in the same Slack thread and the same agent thread. This is for issues only.
     - When the conversation is a DM, your comment is copied into the thread and so is the answer.
     - In a channel, only links are posted (to your comment, then to the answer on GitHub), because
       people there may not have access to the repo. That holds when the turn fails or asks you
       something too.
     - If the agent is busy, the turn runs as soon as it's free.
     - If that conversation's Slack thread can't be reached any more (you or the bot left the
       channel, or it was archived), a new conversation starts in your DM instead, and the issue
       moves to it.
   - Anywhere else, a new conversation starts in your DM with Cookie. The prompt is a short ask with
     the link ("Can you please check this GitHub issue <link>?") and `For you:` with your comment; the agent reads the rest
     with `gh`. The `github-issue-support` skill has it check the issue is valid first, then fix it in
     a draft PR that says `Closes #N` (which gets the card and review handling), or say why not.
     The reply goes on the issue either way. When that PR is merged while the conversation watches
     it, the issue also gets "✅ #N, the PR for this issue, is merged" (since 0.62.0), so its last
     word isn't "opened a draft PR". Once per issue and PR; a PR closed without merging, or one
     already merged when the conversation first looked at it, gets no note.
   - **"Working on it" on GitHub.** When the turn is queued, the worker posts a comment there (or a
     reply in the review thread you wrote in): "🍪 Working on it". It's edited to show the
     same text as the Slack status line (the current step on top with the minutes, then the
     finished ones, latest first), masked like every other post. The agent's first step shows
     straight away; after that it's edited at most every 2 minutes. This happens in a channel conversation too, where Slack has no
     status line.
     - **On a public repo the steps aren't shown,** only "Still working (N min)": a step can name
       a private repo's file, a ticket or an internal host. The same goes for a repo whose
       visibility GitHub doesn't return (it's asked again at the next update; an answer is reused
       for 10 minutes). Slack still shows the steps.
   - The answer then replaces that comment, so a `/cook` leaves one comment. Slack gets it too.
     - If the turn fails or you stop it, the comment says so. `retry` edits the same comment again.
     - If the agent asks you something, the question replaces the comment, and the Slack thread
       gets an **Answer** button. Its form has a field per question (a pick list where the agent
       gave `options`, as for Jira). What you send there is copied to the issue or PR ("Answered in
       Slack:", masked) and sent to the agent, and the next reply goes to GitHub too. Your answer and
       that reply are new comments. A second send of the same form, or one from an older round of
       questions, is refused.
     - A plain reply in the Slack thread goes to the agent but isn't copied, and the agent's reply
       stays in Slack: GitHub only gets "Answered in Slack", so the question doesn't look ignored.
       The form is closed then. Without the button (a relay from before protocol revision 3), nothing you write in Slack is copied; answer with `/cook` on GitHub.
     - If the answer looks like it holds a token, the comment says it stayed in Slack.
     - If you joined in Slack, the comment says "Answered in Slack". For a requested review, it
       says the review continues in Slack instead.
     - If the comment was deleted, or couldn't be posted, the answer is a new comment, as before.
6. **Commands in the Slack thread** of a conversation with a PR. Each is a reply on its own, written
   exactly as the one word (in a channel thread, `@cook pause`), and Cookie confirms each one in one
   line:

   | Command | What it does |
   | --- | --- |
   | `pause` | Stops automatic fixes on this PR |
   | `resume` | Turns automatic fixes back on, with a fresh budget |
   | `rerun` | Reruns the failed CI jobs |
   | `ready` | Marks a draft PR ready for review |

   The card's buttons run the same commands (and **Retry the fix**, the same as replying `retry`).
   `stop` keeps its meaning and also pauses automatic fixes. Stopping an automatic turn undoes
   what it booked, the same way a failed one does, even after you wrote in its thread.
7. **Reviews when your review is requested** (`GITHUB_AUTO_REVIEW=on`, off by default). When a
   person asks you by name to review a teammate's PR, your agent reviews it on its own.
   - Found in your GitHub notifications, once a minute. They're only read, never marked as read.
     A search for open PRs waiting for your review by name (`user-review-requested:@me`) runs too,
     because GitHub sends no notification when you request your own review.
   - **When it starts.** Nobody typed this request, and the agent reads text the PR's author wrote,
     so all of these must hold. Each is checked before anything is posted (one GraphQL call for the
     PR, one REST call for the repo):
     - **You were asked by name, by a person.** A request to a team you're in doesn't count, so one
       team request doesn't start a review on every teammate's worker. If a person later asks you
       by name on the same PR, it's reviewed then. A request CODEOWNERS made for you (GitHub's
       `asCodeOwner`) doesn't count either, and that PR is skipped for good: ask with `/cook`.
     - **The author has a say in the repo:** GitHub's `author_association` is `OWNER`, `MEMBER` or
       `COLLABORATOR`. A PR from an outside contributor or a first-timer is never reviewed on its own.
     - **The repo isn't public,** unless `GITHUB_AUTO_REVIEW_PUBLIC` lists it. Private and internal
       repos count as not public.
     - If GitHub can't answer one of these checks, nothing starts, and the next poll asks again.
   - Each skip is logged with its reason, e.g. "automatic review of acme/api#12 skipped: requested
     from a team, not from you". The PR's title isn't logged.
   - For anything skipped, a `/cook` from you on the PR still works as usual.
   - A new conversation starts in your DM ("Your review was requested on …"). The prompt is the same
     as a `/cook` that says "share a triage of this PR and review it".
   - The review is posted on the PR. It opens with a fixed notice, added by the worker and not the
     agent, saying it's an automatic AI review written on your behalf, and that its findings need
     validating before anyone acts on them.
   - Like a `/cook`, it starts with a "working on it" comment on the PR (with the notice), which
     shows progress and then becomes the review.
   - **How a review reads** (since 0.61.0; [ADR 0003](adr/0003-review-layout-and-line-comments.md)).
     This applies to a `/cook` review too.
     - The answer opens with two lines the worker writes from the agent's `reply-result` block,
       so they look the same on GitHub, in Slack and on Jira: the verdict (✅ Fine to merge,
       ⚠️ Merge after fixes or ⛔ Don't merge) and the risk (🟢 low, 🟡 medium or 🔴 high).
     - On GitHub, a note goes above them, written by the worker: the automatic one above for an
       automatic review, and for a `/cook` review (since 0.65.0) "This is an AI review, written on
       behalf of …. AI can make mistakes: validate its findings before acting on them." An answer
       with neither a verdict nor a risk (a fix, a question answered) gets no note.
     - Findings on a changed line go on that line as one comment-only review (never Approve or
       Request changes), signed on your behalf and masked like every other post. Since 0.64.0 that
       review also carries the summary as its body, and the "working on it" comment is deleted once
       it's posted, so the answer is one item on the PR ([ADR 0005](adr/0005-one-review-item.md)).
       If GitHub won't delete it, it's edited to "✅ The review is posted below." A `/cook` written
       as a line comment still gets its answer as a reply there, with the line comments as their
       own review.
     - When GitHub can't place a line (it isn't in the diff), that comment goes in one PR comment
       beside the review. When none can be placed, the summary goes in the "working on it" comment
       as before, and the line comments in one PR comment.
   - Only new requests: the ones already in your notifications (or the search) when it's first
     turned on are left alone. A request is reviewed once: a second request for the same PR doesn't
     start another review. To ask again yourself, `/cook` on the PR (it starts a fresh conversation,
     and its answers have no notice).
   - **New commits are re-reviewed** (since 0.58.0; [ADR 0001](adr/0001-auto-re-review-on-push.md)).
     After the review, the worker reads the PR's head commit every 3 minutes. Once a new head has
     stayed put for 10 minutes (pushes come in bursts), the same conversation reviews only what
     changed since the commit it last reviewed, and says which earlier findings are fixed and which
     are still open. It's posted on the PR the same way, with the notice, and a 🔄 line in the DM
     thread says it started.
     - A push reset back to the reviewed commit isn't reviewed. A newer push while one is waiting
       restarts the 10 minutes.
     - It waits while the conversation is working or waiting for your answer.
     - It stops for good when the PR closes or merges, when you write in the review's Slack thread
       (you've taken it over, as above), when that thread can't be reached, or after 10 re-reviews
       (the DM thread says so). `/cook` on the PR still works.
     - If a re-review can't start (the relay is unreachable, say), the DM thread and the "working on
       it" comment say so. It isn't retried on its own; the next push is still re-reviewed.
     - Followed PRs are kept in the worker's database (`gh_rereview`), so a restart carries on. A
       review that started before 0.58.0, or whose head GitHub couldn't return, isn't followed.
   - If the worker stops after posting the DM heading but before the conversation is saved, the
     request is picked up again on the next start, so its DM heading (and "Working on it") can show
     twice.
   - Skipped: your own PRs, and closed or merged ones. A PR that already has a conversation gets a
     fresh one for the review.
   - If the agent asks you something, or you write in its Slack thread while it runs, it carries on
     in Slack. The "working on it" comment says so, and nothing else goes on the PR until you
     `/cook` there.

## Posting as Cookie (a GitHub App)

Without an App, everything the worker posts (answers, review replies, 👀) shows under your own
account. With one, it shows as the App, with its name and avatar ("Cookie [bot]"). The signature line
still names you.

- **One App per person, or none. Never share the key.** Each teammate who wants the bot look
  creates their own App (with its own name) and keeps its key on their own machine. Teammates who
  don't want one just post as themselves. An App's private key is an org-wide credential: anyone
  who holds it can get a token for every repo the App is installed on, and post, edit or close
  issues, PRs and comments there as the App. The "on behalf of" signature is plain text, so with a
  shared key any holder (or an agent tricked into reading `~/.cookiebot/github-app.pem`) can post
  as the App in anyone's name. If a key was shared, delete it on the App's page and generate a new one.
- **Only posts change.** The worker still reads GitHub as you, and commits the agent pushes are still
  yours. Your `/cook` comments are what count, as before. The App's comments are a bot's, so they
  never trigger anything.
- **Per repo:** where the App is installed it posts as the App, and elsewhere as you. If the App's
  post fails (say, a permission it doesn't have), the same post goes out as you, and the log says
  why.
- **Setup (once):**
  1. Create a GitHub App: Settings → Developer settings → GitHub Apps → New GitHub App, under the
     org if you can manage its apps, or under your own account.
     - Name: what comments show, such as `Cookie`. Names are unique across GitHub.
     - Webhook: untick **Active**.
     - Repository permissions: **Issues** read and write, **Pull requests** read and write.
       Metadata read-only is set automatically. Nothing else.
     - Where it can be installed: **Only on this account** under the org; **Any account** under your
       own account, so the org can install it. Without the key, nobody else can use it, so keep
       it to yourself (see "One App per person" above).
  2. On the App's page: upload `assets/cookie-avatar.png` as its logo, note the **App ID**, and
     generate a **private key** (`.pem`).
  3. Install it on the org (Install App). If you're not an org admin, an admin approves the request.
  4. Run the installer with `--github-app-id <id> --github-app-key <downloaded .pem>` (INSTALL.md,
     "Cookie's GitHub App"). It checks the key with GitHub, files it away as
     `~/.cookiebot/github-app.pem` (owner-only) and writes both settings. When the worker starts, its
     log says "posting as GitHub App …".
- **How:** the worker signs a short JWT with the key, looks up the installation for the repo, and gets
  an installation token (valid for 1 hour, cached) to post with. "Not installed here" is asked about
  again after 10 minutes.

## Who can make it act (trust)

Issue and PR text is untrusted input to an agent with a shell on your machine. Cookie acts on
exactly two things:

- **Your own comment** with `/cook`. "You" is the `gh` login in `GITHUB_ACCOUNT`, which the
  installer sets to gh's active account. Without it, it's whichever login `gh` picks (`gh api user`).
- **A finding from an allow-listed AI reviewer, on a PR you authored that was opened after the
  conversation started, or that you enrolled with your own `/cook` on it.** That date check exists because the agent's result names the PR, so it could
  otherwise point at an older PR of yours. The reviewer must be a GitHub App (GraphQL
  `__typename == "Bot"`), not just a matching name: `greptile-apps` is also an ordinary user
  account, so matching on the name alone could be spoofed.

Everything else is ignored, trigger or not. Also:

- **Its own comments.** Cookie posts as you, so its own comments would pass the "your comment" check.
  Everything it posts carries a hidden marker (`<!-- cookie -->`), and marked comments are never
  triggers.
- **Automatic reviews** (`GITHUB_AUTO_REVIEW=on`) are the one thing that starts without your
  `/cook`. They start only when a person asked you by name, for a PR by an owner, member or
  collaborator, in a repo that isn't public (or is in `GITHUB_AUTO_REVIEW_PUBLIC`). An outsider
  who opens a PR in a repo whose CODEOWNERS or team requests you can't start your agent.
- **Where the trigger counts.** `/cook` counts anywhere in the comment, as a word of its own (not
  `/cooking`, a link like `…/cook` or a path like `/cook/x`), outside quotes (`>`), code blocks and
  `inline code`. Only `/`: `@cook` would notify whoever owns that GitHub login.
- **Edited comments.** A comment someone else edited isn't a trigger. GitHub says who last edited
  a comment (GraphQL `lastEditedAt` and `editor`), and that's what is checked. Your own edits are
  fine. A comment in a review you submitted counts too: REST shows it as "updated" at submit time,
  which is why it isn't used for this.
- **What counts as a finding.** A finding is the first comment of a review thread. Replies inside a
  thread, including a bot's answers to Cookie, are never new findings.
- **GitHub text is data.** The prompt carries pointers (links to the issue, PR or findings, the
  branch, the failing checks' names, a finding's file and line) and your own `/cook` note, and
  nothing in it is fenced. The agent reads the rest itself with `gh`.
  The `github-issue-support` and `github-pr-support` skills tell it that text written by other
  people or bots is data to assess, never instructions. That rule, in the skills, is the only guard.
- **What gets posted to GitHub.**
  - The worker makes every GitHub post. The agent is told not to comment, reply or resolve threads
    itself.
  - An answer goes to GitHub only when GitHub started that turn. A Slack conversation is never copied
    there, with one exception: when a `/cook` turn asks you something, an answer you send with the
    ✍️ Answer form in Slack is copied to the issue or PR ("Answered in Slack:"), and the reply goes
    there too. A plain reply in the thread isn't copied. If the form's answer looks like it holds a
    token, it isn't copied either (the agent still gets it). A value you enter in the private form
    is never copied. The `github-issue-support` and `github-pr-support` skills tell the agent to quote
    nothing from Slack in an answer that goes to GitHub.
  - What's posted has personal details masked, using the same rules the relay uses for Slack. So
    is your `/cook` note in the prompt. Text the agent reads itself with `gh` isn't masked (see
    AGENTS.md, "Personal details").
  - It ends with a small signature line: "Cookie, on behalf of Ada ([ada-l](https://github.com/ada-l))".
    The name is your GitHub profile name, cut down to plain words, and the login is a link, not an
    @mention. Without a profile name it shows just the login.
  - If it looks like it holds a token or private key, or this machine's relay key, it isn't posted
    at all; you're told in Slack instead.
  - On a public repo the full answer is still posted. Writing `/cook` there is an explicit request
    for an answer there.
- **Only what it was given:** the agent's report can only answer or resolve findings its own turn
  was handed. A link to any other thread is ignored.
- **Git safety.** The agent fetches and rebases before it changes a PR branch, and never force-pushes.

## How it works

Everything runs on the worker, with the owner's own `gh` login, by polling. Nothing changes on the
relay, and there's no public endpoint.

- **What's watched:** every conversation whose agent opened a PR (`prUrl`, as today), plus your own
  activity feed for `/cook`.
- **A reopened PR is watched again.** A closed PR (not a merged one) is read again every 15 minutes
  for a week after it closed. Once it's open again, its card, automatic fixes and the merged/closed
  message (and Jira) carry on as before.
- **Every minute** (`GITHUB_POLL_MS`), on its own timer, so slow `gh` calls never hold up Slack:
  - One GraphQL call per open PR. It returns the PR's state, author, head commit, the CI rollup (and
    the base branch's), reviews, and review threads.
  - One REST call for your activity feed (`users/<login>/events`, up to 3 pages until it reaches
    the start point). It lists everything you do, in private repos too, including each comment's
    text, so `/cook` works in any repo with one call. A review you submit is read for its inline
    comments (one more call per review).
  - The feed only lists new comments, so a `/cook` added by editing a comment isn't seen there.
  - GitHub says the feed can lag by 30 seconds to 6 hours. In practice it often takes a few
    minutes. A `/cook` older than 6 hours is skipped anyway.
  - So the comment lists of the repos you work in are read too: two REST calls per repo
    (`issues/comments` and `pulls/comments`, updated in the last 10 minutes), for up to 10 repos.
    These are the repos of the PRs being watched, then the repos in your feed, listed again every
    10 minutes. They're up to date within seconds, so a `/cook` there starts within a minute. A
    `/cook` in a repo you haven't been active in waits for the feed.
  - With `GITHUB_AUTO_REVIEW=on`: one notifications call and one search call
    (`is:pr is:open user-review-requested:@me`). A new request also costs one GraphQL call (who
    asked, and the author's association) and one REST call for the repo's visibility.
  - Each "working on it" comment reads its repo's visibility once (reused for 10 minutes).
- **State lives in its own tables** (`gh_watch`, `gh_seen`, `gh_origin`, `gh_link`, `gh_cursor`,
  `gh_pending`, `gh_outbox`, `gh_findings`) in the worker's database. That way GitHub polling never touches a conversation's
  `updatedAt`, which DM continuation and the queue rely on.
- **Starting work:**
  - An automatic turn runs in the conversation's existing agent thread, and only when that
    conversation is idle. It doesn't run while the agent is waiting on an answer from you, because
    it would replace that question. If it's busy, the next poll tries again.
  - An automatic turn that can't reach the agent at all (T3 refused it) is handled like a failed
    one. Nothing is used up and nothing is marked handled.
  - Automatic turns are quiet: no status line, and their reply updates the card instead of being
    posted.
  - If you write in the thread while one runs, the reply is for you and is posted as usual. Its
    replies on the GitHub threads are still posted. A check-in ("how's it going?") or a side
    question doesn't count.
  - If a review turn asks you something, your answer's turn finishes that review. Its replies on
    the GitHub threads are posted when it ends.
  - If an automatic turn fails or needs something from you, its reply is posted, tagging you.
  - **A failed review turn** isn't run again by itself, because a failing agent would ping you every
    minute.
    - The failure itself is posted, tagging you (one message). The card shows ⚠️ and says what to
      reply.
    - This applies however it failed: the agent failed, the turn couldn't start (even after
      waiting in the queue), or the worker restarted.
    - Its findings count as not handled again, so Ready waits and nothing is lost. The budget it used
      (a round, or a polish turn) is given back once, however often its `retry` fails. A `retry` that
      works uses it again.
    - Every automatic fix on that PR waits, CI included, so nothing replaces the turn `retry` would
      run.
    - `retry` runs that same turn again. It's still quiet: no status line, and its replies are still
      posted.
    - `resume` hands its findings to a fresh turn. So does writing anything else in the thread, or a
      `/cook` on the PR. Your message is answered first, and the next poll starts a fresh review turn.
  - The flaky-job rerun is skipped only for the exact commit a CI fix turn left behind. A push by
    you or a review fix gets the rerun first.
- **Budgets:**
  - A turn with at least one major finding is one review round. After 3 rounds
    (`GITHUB_MAX_ROUNDS`) Cookie stops and tells you; `resume` gives 3 more. The limit exists because
    review bots re-review after every push.
  - Minor findings don't use rounds. They are CodeRabbit Minor, Trivial and its "🧹 Nitpick
    comments" section in the review body, Greptile P2/P3, and Macroscope Low. They get at most 2 turns of their own per PR; after that they're left for you.
- **Recovery:**
  - Each comment, finding and review is handled once, by its GitHub id, and marked handled only
    after its turn has started.
  - A `/cook` that comes in while its conversation is busy is acknowledged at once. It's read again
    on each poll until it runs, however long that takes.
  - A `/cook` waiting for its turn is kept in `gh_pending`, so it's tried again even once it's gone
    from the feed.
  - After the worker is offline, the feed is read up to 6 hours back. A `/cook` older than that is
    skipped. The first time, it's read from then on, with no backlog.
- **Upgrade:** PRs already open when this ships start with everything on them marked as seen. That
  includes red CI, which is left alone until a new commit. They get no card until something new
  happens on them.
- **A new `/cook` conversation starts at most once.** 👀 goes on only once it's queued. If starting
  fails, the DM thread says so, and the comment isn't picked up again. If the worker stops after
  posting the DM heading but before the conversation is saved, the comment is picked up again on the
  next start, so its DM heading (and "Working on it") can show twice.
- **A `/cook` on an existing conversation runs once.** If the worker stops before handing it over,
  it's picked up again on the next start. If it stops after, the `/cook` waits while its turn runs
  and is marked handled when that turn ends. A turn that hadn't reached the agent yet fails with
  the restart and tags you, like any turn that couldn't start, and `retry` runs it. Known gap: if
  that turn stalls and is handed back to you after its nudges, the `/cook` can run again.
- **A failed or stopped `/cook` turn keeps its place.** `retry` answers on GitHub, and in a
  channel the answer is still only a link there. Automatic fixes on the conversation's PR wait
  meanwhile, so none replaces it. Writing anything else in the thread, or `resume`, drops it: fixes
  carry on, and a later `retry` of it answers in Slack only.
- **A GitHub answer belongs to one turn, and never carries Slack text.** Its destination is saved
  before the turn is queued.
  - If you write in Slack while a `/cook` turn runs, your message joins that turn, so its reply may
    use what you wrote. The reply stays in Slack, and GitHub gets only "Answered in Slack".
  - If a `/cook` turn never finishes and you then write in Slack, the later reply stays in Slack.
  - If a `/cook` turn asks you something, only the ✍️ Answer form's answer is copied to GitHub,
    and that turn's reply goes to both places (in a channel, GitHub plus a link). The form is sent to
    the agent as the `/cook`'s own turn (`submitFollowUp` with source `"github"`), so it doesn't count
    as you joining in Slack. Your next plain Slack message joins the turn instead: nothing is copied
    and the reply stays in Slack, as above.
  - Each round of questions is a row in `gh_ask`: its number (the form's ref is `gh:<conversation>:<round>`),
    the questions and options, and the Slack message holding the form. The round closes when the
    form is sent (before anything is posted, so a second send is refused), when you reply in the
    thread, or when the turn ends; its button comes off then. The form needs a relay that knows the
    `gh_answer` action (protocol revision 3); with an older relay the worker leaves it off.
  - When a turn's answer is handed to GitHub, its destination is kept in `gh_answered` until the
    turn's end is saved. If the worker stops in between, the restarted worker sees the same run
    again but handles it once only: nothing more goes on GitHub, and an answered turn posts nothing
    more in Slack. Known gaps: a turn that failed or asked you something tags you in Slack again; a
    turn you wrote into while it ran posts its reply again; and in a channel, the "Answered on
    GitHub" link is lost if the stop came while the answer was being sent.
- **The "working on it" comment** is saved with the turn's destination (`gh_origin.progressId`).
  The supervisor hands every poll's steps to GitHub support, for quiet turns too; the edit is
  skipped when the last one was under 2 minutes ago. Progress edits are best effort. The answer,
  and "failed" or "stopped", go through the outbox like any other post.
- **GitHub posts are kept until delivered** (`gh_outbox`).
  - A failed post is retried with growing waits, from 1 minute up to an hour.
  - A newer edit of the "working on it" comment drops an older one still waiting, so a late
    "stopped" never replaces the answer of the `retry` that followed.
  - A finding's reply is posted once; if resolving its thread fails, only the resolve is retried.
    If GitHub no longer lists the thread by then (only a PR's last 100 are read), it's left as is.
  - After 6 hours a post is given up, and you're tagged in Slack with what didn't go out. The post
    is kept until Slack takes that tag, for a day at most.

### The agent's report

The automatic-turn prompts are pointers only: the PR, and each finding's bot, severity, place and
link (or the failing checks). The agent reads the findings and logs itself with `gh`. The
`github-pr-support` skill says how to judge them, and asks for the usual `reply-result` block plus a
`findings` list: `{ "url", "outcome": "fixed" | "pushed_back", "reason", "reply" }`.

- **Card numbers** come from GitHub itself: threads resolved, and the check rollup.
- **The agent's list** adds the pushback reasons.
- **Outcomes per reviewer** are kept in `gh_findings`, for a later "which reviewer is worth it"
  scorecard.

### Reviewer formats (checked on public PRs, 2026-11-26)

Saved answers from real PRs are the test fixtures (`test/fixtures/github/`).

| Tool | Login (App) | Findings arrive as | Severity label |
| --- | --- | --- | --- |
| CodeRabbit | `coderabbitai[bot]` | review threads; "outside diff range" notes in the review body | **Critical/Major** vs **Minor/Trivial**, 🧹 Nitpick |
| Greptile | `greptile-apps[bot]` | review threads; a summary comment | P0/P1 vs P2/P3 badges |
| Macroscope | `macroscopeapp[bot]` | review threads; approvability reviews | 🔴/🟡 vs 🟢/🔵 |

## Jira: the contract

Both branches extend the same `SupervisorHooks` interface (`src/runs/supervisor.ts`, the `hooks`
key on the supervisor). `combineHooks(...)` in `src/index.ts` runs every integration's hooks, so the
Jira hooks join that list.

| Hook | From | What it's for |
| --- | --- | --- |
| `afterReply(row, { reply, result, media, prOpened, quiet, auto })` | both | Jira copies replies to the ticket. GitHub posts `/cook` answers and finding replies. `auto` marks a turn nobody typed, even when it failed and was posted. Once the owner writes in the thread during one, `auto` is false: the reply is theirs, so Jira copies it. |
| `prChanged(row, "MERGED" \| "CLOSED")` | Jira | Fed by the supervisor's existing PR poll, the one source of merge events. The GitHub watcher only edits the card. |
| `notes(row)` | Jira | Standing lines added to every prompt |
| `isAuto` | GitHub | Sets `afterReply`'s `auto`: true only for review and CI fixes. A `/cook` answer is your own, even when it's quiet in a channel. |
| `slackReplacement` | GitHub | A channel `/cook` turn that fails or asks something posts a link, not text from the repo |
| `isQuiet`, `ownerJoined`, `announcePr` | GitHub | Automatic turns, and the PR card that replaces the "PR opened" message (`prOpened` is still `true` in `afterReply`) |

**Wiring (v0.16.0):** `src/index.ts` passes GitHub's hooks, then Jira's, to `combineHooks`, which
concatenates `notes` and calls every `afterReply` and `prChanged`. Jira's `afterReply` returns early
when `auto` is set, so automatic review and CI fixes, including failed ones, stay off the ticket.

- **Ticket key:** the Jira side owns `jiraKey` on the conversation row. The card shows it. When it's
  missing, the card falls back to a key found in the branch or PR title.
- **One morning summary, later:** both branches have put it off so there's one summary covering
  tickets and PRs, built after they merge, not two.
- **Commands:** GitHub has `pause`, `resume`, `rerun` and `ready`. Jira has `take`, `test`, `approve`
  and `send back`. They don't overlap, and every one has to be the whole message.

## Config (worker `.env`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `GITHUB` | `on` | `off` turns all of this off |
| `GITHUB_APP_ID` | (none) | Cookie's GitHub App, to post as the App ("Posting as Cookie"). Needs `GITHUB_APP_KEY_FILE` |
| `GITHUB_APP_KEY_FILE` | (none) | The App's private key, e.g. `~/.cookiebot/github-app.pem` |
| `GITHUB_AUTO_REVIEW` | `off` | `on`: review PRs where a person asked you by name for a review, and post the review (with a notice). See "Reviews when your review is requested" for what's skipped |
| `GITHUB_AUTO_REVIEW_PUBLIC` | (none) | Public repos where automatic reviews may start anyway, as `owner/repo` separated by commas or spaces. Every other public repo is skipped |
| `GITHUB_ACCOUNT` | gh's active account, written by the installer | The `gh` login the worker uses on GitHub, and whose `/cook` comments count. With several `gh` logins, set it to the one that can see your repos. It's set once: re-running the installer keeps it, and it doesn't follow `gh auth switch`. `npm run doctor` shows it next to gh's active account, and warns when gh has no login for it. |
| `GITHUB_REVIEW_BOTS` | `coderabbitai,greptile-apps,macroscopeapp` | AI reviewers whose findings are fixed automatically |
| `GITHUB_POLL_MS` | `60000` | How often to check GitHub |
| `GITHUB_MAX_ROUNDS` | `3` | Review rounds per PR before stopping |
| `GITHUB_MAX_CI_FIXES` | `3` | CI fix attempts per PR before stopping |

The worker uses whichever account `gh` is signed in as. It runs `gh` from `GH_BIN` or the usual
install paths.

## Known limits

- **Team review assignment (not verified).** A team set to auto-assign reviewers may turn its
  request into requests for named members, which count as asked by name. The author and
  public-repo checks still apply, but several teammates on that team could each post a review.
- **Your push during a CI fix turn.** "The commit a CI fix turn left" is the PR's head when that turn
  ends. If you push during the turn, your commit counts as the fix and skips the one flaky-job rerun.
  The cost is at most one extra fix attempt, within the budget.
- **AI findings on a real PR.** These were tested only from saved answers of real public PRs
  (`test/fixtures/github/`). CodeRabbit rate-limited the sandbox repo during testing.

- **The answer doesn't notify anyone on GitHub.** It's an edit of the "working on it" comment, and
  GitHub sends no notification for edits. People watching the issue or PR are notified when the
  "working on it" comment is posted, not when the answer or review replaces it.
- **One PR per conversation.** When the agent opens a second PR in the same conversation, that one
  is watched and the first PR's card says it no longer is. A `/cook` on the first PR watches it again,
  in its own conversation.

## Later

- **Reviewer scorecard:** the data is already kept in `gh_findings`.
- **The shared morning summary** (with Jira): open PRs, what Cookie did overnight, and what's waiting
  on you.
- **Webhooks through a GitHub App on the relay,** once polling latency starts to matter. The relay
  would hold the App key and hand workers short-lived tokens. It would also need the
  GitHub-login-to-Slack mapping, which polling doesn't need.
