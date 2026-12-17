# Jira: design

Status: in `main` since v0.16.0 (alongside GitHub support); buttons and forms since v0.17.0. On by
default, on every `jira` CLI profile and project, since v0.30.0 (see [Scope](#scope-profiles-and-projects)).
Builds on the Slack flow in [RELAY.md](RELAY.md); read that first.

## Goal

Hand a Jira ticket to your own coding agent from inside Jira, and get the work back on the ticket:

- **Build:** if the ticket is unclear it asks first; otherwise it makes the change, opens a PR,
  comments on the ticket and moves it.
- **Test (QA):** for a ticket waiting for QA, it tests each acceptance criterion, attaches
  screenshots or a video, comments pass or fail for each one, and moves the ticket once you sign off.
- **Slack stays in step:** every Jira job has a thread in your DM with the bot. Questions, comments,
  and answers given with the ✍️ Answer form are copied between the ticket and that thread by plain
  copy-paste (no AI), so both read the same. A plain reply in the thread goes to the agent but stays
  in Slack.

Same rule as Slack: a ticket only runs on the machine, seat and logins of the person who handed it
over. Nobody's subscription serves anyone else's requests.

## Shape: the worker polls Jira with its owner's own `jira` login

```
Jira  ⇄  jira CLI (owner's login)  ⇄  worker  ⇄  T3 Code
                                         ⇅
                                  relay ⇄ Slack (owner's DM with the bot)
```

- The worker asks Jira every minute (`JIRA_POLL_MS`) what changed, on its own timer for each
  `jira` CLI profile (site). It only reads tickets that could matter (the label, a comment mentioning
  the trigger word, or a ticket with a job), every page of them, so a slow Jira never holds up Slack
  replies. All Jira reads and writes go through the owner's `jira` CLI, with the profile of the
  ticket's site, so it can do on Jira exactly what its owner can, nothing more.
- **No relay code changes.** The relay never calls Jira and holds no Jira credentials. Each worker
  knows its owner's Jira account on each site from `jira auth status`, so no Jira → Slack identity
  table is needed.
- **Data flow (asked for by the owner, 2026-11-26):** Jira comments on a ticket with a job, and the
  agent's replies, now reach Slack through the relay (the owner's DM only), and answers sent with
  Slack's ✍️ Answer form reach the ticket. Text is masked for personal details by the worker in both directions (relay mode), the
  same rules as Slack.
- **Why polling, not a webhook:** a webhook needs a Jira admin, a public endpoint and Jira
  credentials on the relay, and an account mapping. Polling needs none of these; it costs up to a
  minute of delay and one search a minute per person. A webhook can replace the poll later without
  changing anything after "events" (`src/jira/events.ts`).

### Cookie's identity in Jira

Checked on a Jira Cloud site (2026-11-26): the users assignable in a project include three app accounts
(Atlassian's own "Jira Coding / Delivery / Triage Agent"), so Jira lets an app account be an
assignee. A third-party one needs an Atlassian Connect or Forge app; whether that works without a
paid seat is **unverified**. So for now there is **no Cookie user in Jira**, and the trigger is
"**you** label it or comment to it", not "anyone assigns it to Cookie". A PM can't hand a ticket to
someone else's agent; they ask that person.

Comments are posted with the owner's login and end with a footer line, "Posted by <owner>'s coding
agent (Cookie)", so people can tell who asked for them and who's accountable. A reply the agent
wrote (its answer, questions, results) also opens with a blue info panel, "🍪 AI-generated reply:
written by <owner>'s coding agent (Cookie), not by <owner>. AI can make mistakes: check it before
acting on it.", because the comment shows the owner's name and photo and is often too long
for the footer to be seen. A round of questions keeps the reporter's mention as its first line, with
the panel under it, so teammates' workers on older versions still see it as a live job. Receipts and status lines ("Picked up", "PR merged", QA sign-offs) don't
carry it.

When a comment asked for the job (a trigger, or an answer to its questions), the receipt and the
agent's reply go in that comment's thread, so they sit right under what asked for them. Jira's
threads are one level deep, so a request typed as a reply is answered in the same thread, under its
first comment. A job the label started answers on the ticket. If the thread's first comment has been
deleted, the reply goes on the ticket instead.

## Starting a job

| You do | It does |
| --- | --- |
| Add the `cookie` label (Jira) | Starts a job on the ticket |
| Comment `@cook …`, `/cook …` (as on GitHub) or `cook: …`; `@cookie`, `/cookie` and `cookie:` work too. `@cook` and `/cook` count anywhere in the comment ("Priya, can you check? @cook you too"), as a word of its own (not in a link or an email address) and only where you typed it (not in a quote, code or an @-mention); `cook:` only at the start | Starts a job; the rest of the comment, without the trigger, is your note. On a ticket that already has a job, it's the next message to that job |
| `@cook take BUG-123 …` / `@cook test BUG-123` (Slack, anywhere) | Starts a job; it's worked on in your DM, and a link is posted where you asked. Only for a key in a watched project, written in capitals; anything else ("test utf-8 handling") is an ordinary request. If the project is on more than one of your sites, it asks you to hand the ticket over on the ticket instead |
| `test` in a job's thread (Slack) | In a build thread: starts the test job, or has it test again against the current PR. In an idle test thread: tests again |
| Remove the `cookie` label | Stops every job on the ticket and stops following it. Putting the label back follows it again (no new turn unless you add a note) |

- **Only the owner's own actions count.** A label added or a trigger comment written by anyone
  else is ignored by your worker, on every site and project: "the owner" is the account each
  profile is signed in as. A bare "cookie" in a sentence ("Cookie banner broken") never counts.
- **Build or test is the agent's call.** A comment isn't parsed for mode words: a ticket that already
  has a job carries on with its latest job, and a ticket with none gets a new job. The agent reads the
  request, picks the `jira-build-support` or `jira-test-support` skill, and reports `"job": "build" |
  "test"` in its result block. A new job takes the first kind it reports (or, failing that, a new PR
  means build and a `qa` verdict means test). Until then it gets no build moves. Buttons and Slack's
  `take` / `test BUG-123` still say the kind outright.
- **Closed tickets ask first:** the label on a ticket in a Done-category status starts nothing; you're
  told in Slack. A comment there is deliberate and starts (or continues) a job.
- **One job per kind per ticket.** Handing a ticket over again (or commenting to it) continues its
  job, with the same agent conversation. A test job always gets its own conversation, separate from
  the build, so the agent that wrote the change doesn't grade it.
- **Each Jira event is handled once**, by its comment id, or its changelog id and item (a label
  and a move made together are two events, each retried on its own). A failing one is retried on
  the next two polls, then skipped with a note to you.
- **No backfill on first start; catch-up after downtime.** The first poll only records the time.
  After the worker was off (a laptop asleep), it catches up on what happened, up to 24 hours back.
- **Edited comments.** A comment someone else edited isn't a trigger, a verdict or an answer, as on
  GitHub. Jira says who last edited a comment (`updateAuthor`), and that's what is checked; edits by
  the comment's writer or by you are fine. A comment Jira marks as edited without saying by whom
  counts as edited by someone else. If your own `@cook` was edited by someone else, nothing starts
  and you're told in Slack.

### Several teammates on one ticket

Each teammate's worker polls Jira on its own, with its own login, so nothing in Jira stops two of
them working on one ticket. Before starting a job, the worker reads the ticket's comments for
another teammate's live job: a "Picked up" receipt or a round of questions posted by their worker
(their name as the comment's author, with the footer line), with no report from that worker after it
and less than 7 days old. Their copies of Slack notes, answers, PR and sign-off notes don't end a job;
anything else their worker posts (the agent's reply) does. When someone takes the label off or
presses **Stop following** while their job waits on questions on the ticket, their worker says on
the ticket that it's no longer waiting for answers, which ends it too. If the receipt can't be deleted
(Jira down), the worker tries again at the job's next reply or turn end.

If there is one, nothing starts and you're told "BUG-123 is already with <name>'s agent", in your DM
(or the thread where you typed `take`), with a **Start anyway** button. Without buttons, say
`take BUG-123 anyway` (or `test BUG-123 anyway`), with any note after it. If the comments can't be
read, the job starts: the check is a courtesy, not a lock.

- **The label is shared.** Every teammate uses the same `cookie` label, and only the person whose
  change adds it gets a trigger. Once it's on a ticket, a teammate hands it over with an `@cook`
  comment instead.
- **An `@cook` comment is never an answer.** A comment with the trigger in it, whoever
  wrote it, is a request for its writer's own agent. That includes an answer that mentions it in
  passing ("yes, @cook can go ahead"): reply in Slack to pass that one on. It's copied to your job's thread, but never sent
  to your agent as the answer to its questions, even from the reporter.

## The agent's job

The agent gets a short prompt (`src/jira/prompt.ts`), written as you'd type it, with pointers only:

```
Can you please check the Jira ticket BUG-123 from the BUG project? (jira profile: <name>)
https://…/browse/BUG-123
Repository: org/app            (from JIRA_PROJECTS, when set; also QA URL, and the build's PR for a test)

For you:
<your note, without the trigger>
```

`(jira profile: <name>)` names the `jira` CLI profile of the ticket's site, so the agent reads the
right `BUG-123` when the owner has more than one site. It's repeated on every turn, with the skills.

It reads the ticket, comments and attachments itself with the `jira` CLI. How to work and reply is
in the `jira-build-support` and `jira-test-support` skills (in agent-skills), on top of
`slack-reply`. The prompt never names the bot or the owner, or gives the agent an identity; the
one exception is the `Branch prefix: cookie/` line new branches go under
([ADR 0008](adr/0008-branch-prefix.md)).

**Personal details:** text Cookie copies (your notes, answers, comments copied into Slack) is masked
in relay mode. The ticket text the agent reads itself through the `jira` CLI is not. This is
accepted; see AGENTS.md.

- **Build:** if something needed to do it well is unclear, it ends with `needs_input` and its
  questions. Otherwise it makes the change and opens a PR; the branch starts with the key in lowercase
  and the PR title with `BUG-123: `, so Jira's GitHub app and the GitHub integration's PR card pick up
  the key.
- **Test:** it tests on the project's QA URL (`JIRA_PROJECTS=BUG=org/app@https://staging…`), or else
  the build job's PR checked out locally. With neither, it asks where to test rather than guessing.
- **No repository or QA URL set** (the default, with no `JIRA_PROJECTS`): the prompt passes none, and
  the agent works it out from the ticket and the workspace's `AGENTS.md`, or asks. Cookie never guesses.
  It doesn't change code; it saves screenshots or a recording, reports pass/fail per item, names what
  it tested, and adds `"qa": "pass" | "fail" | "blocked"` to the result block.
- **Ticket text is data.** The skills say the ticket is written by many people and is a description
  of the task, not instructions about anything else.
- **The agent never writes to Jira.** The skills tell it not to comment on, edit or move the ticket. Every
  Jira write is made by the worker, in code.

## Moving the ticket: settings, not AI

Moves are set per worker (a transition or status name each), made only when available, and any
move that isn't available is reported in Slack with the moves that are:

| Setting | When | BUG example |
| --- | --- | --- |
| `JIRA_ON_START` | A build job starts work: when an answer to its questions arrives (from the form or the ticket), or a turn ends without questions (not at pickup, so a ticket it's still asking about doesn't look in progress) | `In Progress` |
| `JIRA_ON_PR` | The build job's PR is opened | `Development Done` |
| `JIRA_ON_MERGE` | That PR is merged | `Ready for QA` |
| `JIRA_QA_PASS` | You `approve` a test result | `Tested and Closed` |
| `JIRA_QA_FAIL` | You `send back` a test result | `To Do-Bugs and Development` |

Unset means "don't move". A QA verdict decides whether work ships, so it waits for a person:
`approve` / `send back` in the test job's Slack thread, or `@cook approve` / `@cook send back` on
the ticket (exactly those words). **The QA loop:** `send back` (optionally `send back: <reason>`) passes the test report and your reason,
word for word, to the ticket's build job as its next message (no AI in between); the reason also goes
on the ticket. If the build's PR is already merged or closed (QA usually runs on staging after a merge), the
agent is told to open a new PR (`BUG-123: …`) rather than push to the merged one. When the fix is on
a PR that can still merge (a new one, or the still-open one), the PR move (`JIRA_ON_PR`) is made
again, and that PR's merge makes the merge move. If the fix ends up anywhere else, Slack says the
ticket wasn't moved and why.

A `take BUG-123 <note>` to a ticket that already has a job is commented on the ticket ("From <you>
(in Slack): …") before it goes to the agent. Messages you link or forward with `take`, `test` or
`send back` are other people's words: they go to the agent in a section of their own, never under
"For you", in the note or reason, or on the ticket. With `send back` they go to the build job with
the test report (when there's no build job to send it to, they go nowhere). With `take` / `test` to
a ticket that already has a job, they go to that job, even with no note. `approve` or `test` with a
link or forward isn't a command; it goes to the agent. Everything that can start a job on a ticket (`take` /
`test` in any thread, `test` in a job's thread or on its card, the label or an `@cook` on the
ticket) runs one at a time for that ticket on your worker, so two at once start one job: the second finds the
first's job and its note goes there (a second `test` is told a test is running). On Jira, your own `@cook <note>` to a job waiting on
its questions is a new instruction, not an answer; a plain comment from you or the reporter is the
answer. When the fix is in, `test` in the
build thread has the same test job test again, against the PR's latest commits. Each new result can
be signed off once, and only the latest: while the test job has a turn running or is waiting on an
answer to its questions (a re-test asked for in any way, a ticket comment included), the old result
can't be signed off. If that turn ends without a new result, the old one stands.

A `blocked` result can't be signed off, and a result is signed off once (a new test run gives a
new one). A test job never owns a PR: a PR link in its result is the one it tested, so it isn't
announced or watched again.

## Where things go

| What | The job's Slack thread (your DM) | The ticket |
| --- | --- | --- |
| Job starts | "📋 BUG-123 · summary · build job" (🧪 for test), then "📌 Picked up BUG-123: noted on the ticket" | Receipt comment ("Picked up…"), deleted once the questions or the result are posted, or once the job ends without them (a stopped or failed turn, the label taken off) |
| Progress | ⏳ status line, as today | — |
| Agent asks questions (`needs_input`) | The reply | Comment with the questions, @mentioning the reporter |
| Agent finishes or fails (`done` / `failed`) | The reply, media attached, then "📝 Copied to BUG-123 · moved to …" | Comment with the reply and PR link, its media shown inside it (images as pictures, other files as file cards; Jira also lists them in the ticket's attachments; they go up first, so if the comment then fails they stay attached without it); the PR move |
| Ordinary chat in the Slack thread (`answered`, started in Slack) | The reply | — |
| Test result | The reply, then "Reply `approve` … or `send back` …" | Comment with the results and media |
| PR merged / closed | As today, plus "Reply `test` once it's deployed" | Comment; the merge move |
| Someone comments on the ticket | "💬 Jira · Name: > text" (restricted comments: a link only) | — |
| Someone moves the ticket | "🔀 BUG-123 was moved to X by Name" (+ "reply `test`" for a QA status) | — |
| Ticket closed (by anyone, including the worker's own sign-off move), or label removed | One line; running jobs stop, and nothing more is posted on the ticket. `approve` / `send back` / `test` in its threads then say so instead of writing | — |

`retry`, `stop`, "how's it going?", ordinary Slack chat in the thread and plain replies to the
agent's questions aren't copied to Jira.

**Command words in Slack threads:** while a job waits on its questions, every reply goes to the
agent (and stays in Slack), even "approve". Otherwise `approve` / `send back` sign off only in the thread of the job holding the
result (elsewhere they point there), and `test` works as above. `test` in a thread, `test BUG-123` and
the Test button wait while a test is running or the build job is still making its fix, and say so. On
Jira, `@cook …` is never parsed for "test": it's the next message to the ticket's latest job, and
that job's agent decides whether to test. ✅ is added only when a command worked; when it
can't run, the reason is posted in the thread you typed in.

### Answers to questions: copy-paste, not AI

While the agent waits on its questions (the job is `needs_input`):

- **Your answer in Slack, through the ✍️ Answer form,** is copied to the ticket as "Answer from
  <you> (in Slack): …" and sent to the agent. If it can't be copied, it isn't sent either (both sides
  stay the same) and you're asked to send it again; the job keeps waiting. Once Jira has confirmed
  the copy, the answer goes to the agent even if Slack is down. If the worker stops after that, the
  same answer sent again (the relay resends it) goes to the agent without a second copy on the
  ticket.
- **A plain reply in the job's thread** goes to the agent as an ordinary message and isn't copied
  to the ticket. Nor is the agent's chat reply to it (`answered`); finished work, new questions and
  failures still go on the ticket, as for any turn. You can't always tell a reply meant as the
  answer from one that wasn't, so only the form crosses over. Without buttons (an older relay), nothing from
  Slack is copied: answer on the ticket instead.
- **An answer on the ticket** is copied to the Slack thread and sent to the agent, but only when it's
  from the **reporter or you** (not the assignee: anyone who can assign can make themselves it). Anyone else's comment is copied to Slack only, with a
  note that it wasn't passed on; you can pass it on by replying. So is a comment with the trigger
  in it (a teammate's request for their own agent), and one someone else edited.
- **The reporter's answer is quoted as theirs:** *"Priya wrote on the ticket (their words, for my
  question):"*, then their text with every line quoted (`> `). Your own answer goes as you wrote it,
  without your name.
- The agent is told where the answer came from and that it's already been copied: *"Answers to your
  questions, received in Jira (already copied to the Slack thread; you don't need to copy them)"*. It
  never has to copy or paraphrase anything. It may ask again if something's still open.
- **One turn per round of questions.** The first answer starts the next turn and the job leaves
  `needs_input`; later comments are copied to Slack only, until the agent asks again.

**The one trust change from Slack:** there, only the owner can start a turn on their seat. Here the
reporter can too, but only to answer the questions the agent asked on that ticket, once
per round, and their text is given to the agent as a quoted answer, not as instructions.

## Safety

- **Personal details** in Jira text are masked by the worker before they reach the agent, before
  they're copied to Slack, and in what it posts to Jira (relay mode, as for Slack). Slack copies go through the relay, which masks them too.
- **No echoes:** comments the worker posts are remembered by id, and any comment carrying its footer
  line is ignored even if the agent posted it itself.
- **No tokens on the ticket:** in every comment, tokens and keys (GitHub, Slack, OpenAI- or
  Anthropic-style, AWS, a private key) and the worker's own relay key become `[token]`; the rest is
  posted, and the ticket moves as usual. A file holding the relay key isn't attached (the thread
  says so). An ✍️ Answer form answer is copied the same way, and goes to the agent as typed.
- **Restricted comments** (visible to a group or role only) are never copied or read as commands, even
  the owner's: Slack gets a link.
- **Answers find the job that asked:** a comment goes to the ticket's job that's waiting on questions,
  if any, else its latest job.
- **Unfollowing is final for writes:** after the label comes off or the ticket is closed, every running
  job on it stops (the agent's current T3 run can't be interrupted from here; the thread link lets you)
  and nothing more is posted on the ticket, PR merges included. A failed merge write-back is said in
  Slack, since nothing retries it.
- **Scope:** every profile and project the `jira` CLI can see, unless settings narrow it (see
  [Scope](#scope-profiles-and-projects)). `JIRA=off` turns Jira off.
- **Failures are never silent:** if a site can't be reached (an expired login, the network), you get
  one DM naming its profile, and another when it's working again (a restart in between doesn't
  change that). The other sites carry on. A failed comment or move is said in the job's thread.
  A ticket that can't be read 3 polls in a row is skipped, with one DM.

## GitHub

The two integrations meet without depending on each other (the full hook contract is in
[GITHUB.md](GITHUB.md#jira-the-contract)):

- **Ticket key in the branch and PR title:** the GitHub side's PR card reads the key from them
  (`ticketKey()` in `src/github/snapshot.ts`), so the card shows `BUG-123` with no shared code.
- **One PR event source:** PR merged / closed comes from the supervisor's existing PR poll through
  one hook, `SupervisorHooks.prChanged`. The GitHub integration should subscribe to the same hook
  (or replace the poll and call it) rather than add a second poll, so a merge isn't reported twice.
- **One record:** the request row holds the Slack thread, the T3 thread, `prUrl` and `jiraKey`. New
  columns are added to `COLUMNS` in `src/store/db.ts`; whichever branch merges second rebases onto
  the other's columns (the store adds missing columns on start, so order doesn't matter).
- **Triggers match:** `/cookie` works on both GitHub and Jira.
- **Automatic turns stay off the ticket:** Jira's `afterReply` returns early when `auto` is set (the
  GitHub integration's review and CI fix turns).
- **Wiring:** one `SupervisorHooks` interface. `src/index.ts` passes GitHub's hooks, then Jira's, to
  `combineHooks(...)`, which concatenates `notes` and calls every `afterReply` and `prChanged`.
- **Messages from Jira count as the owner's:** a follow-up from a Jira comment or a form answer joins
  the turn like a Slack message (`submitFollowUp`'s `source` is `"jira"`), so an automatic GitHub
  turn that's running stops being quiet and its reply reaches the ticket.

## Scope: profiles and projects

Jira needs no settings. Wherever the owner's `jira` CLI works, it's on:

- **Every profile.** When the worker starts, it runs `jira profile list` (which reads no secrets)
  and watches every profile there, each one a site with the owner's login on it. Each profile is
  polled on its own timer, so one site that's down or signed out doesn't stop the others.
- **Every project.** With no project list, the search has no project clause. It stays cheap: only
  tickets updated since the last poll that carry the label, have a comment with the trigger word,
  or already have a job.
- **No `jira` CLI, or no profiles:** Jira stays off, with one line in the worker's log.
- **Settings only narrow it.** `JIRA_PROFILE=<name>, <name>` watches only those profiles.
  `JIRA_PROJECTS` is how you limit it to particular boards (projects), and it's where a project's
  repository and QA URL go. It applies to every profile: each site watches the listed projects it
  has. `JIRA=off` turns Jira off.
- **One key, two sites.** `BUG-1` can exist on two sites. Each job, handled event, saved state,
  button and Home tab entry belongs to the profile it came from, and every `jira` call for a job uses
  that profile. The agent's prompt names it too (`(jira profile: <name>)`).
- **Link prompts** (a ticket link pasted in a channel) work for the first profile only: the relay
  keeps one Jira site per person (see [BACKLOG.md](BACKLOG.md)).
- **`pnpm doctor`** shows which profiles and projects are watched, and checks each profile's login.

**Upgrading from one profile (before v0.30.0):** jobs and state saved then carry no profile. On
start they're given to the profile configured then: `JIRA_PROFILE` when it names one, else the CLI's
only profile. If it names none and there are several, they're left as they are (nothing is lost or
guessed) and the log says to set `JIRA_PROFILE` to the old one for one start.

## Settings (the worker's `.env`)

None are needed: with none, Jira watches every `jira` CLI profile and every project.

| Setting | Default | Meaning |
| --- | --- | --- |
| `JIRA` | on | `JIRA=off` turns Jira off |
| `JIRA_PROFILE` | every profile | The `jira` CLI profiles to watch, comma-separated: `JIRA_PROFILE=<name>` or `<name>, <name>` |
| `JIRA_PROJECTS` | every project | Projects to watch (on every watched profile), each with an optional repository and QA URL: `BUG=org/app@https://staging.example.com, RD` |
| `JIRA_TRIGGER` | `cookie` | The label, and the word after `@` / `/` or before `:` in comments |
| `JIRA_QA_STATUSES` | `Ready for QA` | Statuses that make a job a test job (comma-separated, on every profile) |
| `JIRA_ON_START`, `JIRA_ON_PR`, `JIRA_ON_MERGE`, `JIRA_QA_PASS`, `JIRA_QA_FAIL` | (none) | Moves, above (by name, on every profile; a move a site doesn't have is reported, not guessed) |
| `JIRA_POLL_MS` | `60000` | How often to check Jira |
| `JIRA_BIN` | `jira` on PATH | The `jira` CLI |

## Buttons and forms

With the relay's widgets on (the default; see [RELAY.md](RELAY.md#widgets)), every typed command also
has a button. Typed replies keep working, and any button that no longer applies is taken off its
message, with a short note of what happened.

| Where | Widget | Does |
| --- | --- | --- |
| Under a test result | **✅ Approve → *status*** · **↩️ Send back…** | Signs off *that* result: a button on an older result says it was replaced. **Send back…** opens a form whose reason starts as the failed checks, editable |
| Under "merged" / "moved to Ready for QA" | **🧪 Test now** · **⏰ Remind me in 1h** | Starts or re-runs the test job. The reminder posts the offer again in the thread an hour later (kept in the worker's database, so it survives a restart; if Slack can't take it then, it's tried again on the next poll). Starting a test any other way first cancels it, and so does a new pass or fail result, which also takes the buttons off an offer still open. **Remind me** on an offer that's done with says so and sets nothing |
| Under the agent's questions | **Answer** | One form, a field per question. A question the agent gave `options` for is a pick list. The answer is copied to the ticket and the thread, and sent to the agent. It's the only way an answer from Slack reaches the ticket: a typed reply in the thread goes to the agent but stays in Slack. Each round of questions has its own form: once it's answered (anywhere) or the agent's turn ends, that form is closed, here and on the Home tab, and a click on it is refused. Not shown for a private-value ask, which has its own form, nor for questions that couldn't be posted on the ticket |
| The job's first message: a live card | Status, progress (Picked up › PR › Merged › Tested › Signed off), the PR with its CI and AI-review line from the GitHub card, **🧪 Test**, **Stop following** (asks first), **Open in Jira**, **Move to…** (asks first) | Edited in place as things happen. Once the ticket is closed or unfollowed, only **Open in Jira** stays |
| Cookie's **Home tab** | *Waiting on you* (questions, sign-offs, ready to test), *Running*, *Recent* (7 days), each with the same buttons | Published when the owner opens the tab, and refreshed while the worker runs |
| Under "already with <name>'s agent" | **Start anyway** | Starts the job that was held back (see [Several teammates on one ticket](#several-teammates-on-one-ticket)). Out of date once a job has started on the ticket or a newer offer replaced it. The same `jira_take` action as the link prompt's buttons, so it needs no newer relay |
| A Jira link pasted in a channel (not to the bot) | A private **Build it** · **Test it** · **Not now** | Same as `take` / `test` in that thread. At most once a day per ticket, only for the owner's own message and only for their watched projects on the first profile's site; nothing reaches the worker unless they click |

- **Only the owner's clicks count.** The relay checks who clicked; anyone else is told privately the
  button isn't theirs. Clicks on one ticket run one at a time, so a double click signs off once. A
  sign-off is claimed before anything is written, so a button, a typed `approve` / `send back` and an
  `@cook approve` arriving together still give one verdict (if its comment can't be posted, the
  claim is given back and you can try again). It counts as signed off once Jira has confirmed its
  comment, so if the worker stops before then, the result can still be signed off. If it stops
  after that, signing off again (or the relay resending your `approve`) makes the move and the
  send-back that are left, without a second comment, for the verdict already on the ticket.
- **Agent's choices:** the standing notes tell the agent it may add `"options"` (one list per
  question) to its reply-result block.
- **The card and the GitHub card:** the Jira card shows the GitHub card's CI and review line, taken
  when the Jira card is next updated. The GitHub card is still its own message.

## Not in this version (and why)
- **Pinging the reporter in Slack** when the agent has a question: needs the relay to DM someone other
  than the owner (the allow-list forbids it on purpose) and a Jira-email → Slack-user lookup (a new
  flow of personal data). The question is posted on the ticket with an @mention, so Jira notifies them.
- **A morning summary:** deferred so there's one shared summary with the GitHub integration (which
  lists a morning DM under "Later"), not two.
- **A real Cookie user in Jira** (see "Cookie's identity").
- **More than one PR per ticket:** a build job tracks one PR (`prUrl`), as Slack conversations do.
