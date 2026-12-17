# Backlog

Known work that is deliberately not done yet, collected from PRs #44 to #46 and `RELAY.md`
(2026-11-27). Remove an item when it ships, and say which PR shipped it.

## Features not built

From #45's "Not in this PR". These are ideas from [Switch](https://github.com/sandbox-quantum/switch);
any of them would be re-implemented, not ported, because of its licence.

- **Edit or withdraw a request** before it's sent to the agent.
- **Per-request workspace or model**, instead of the one set in `~/.cookiebot/.env`.
- **Daily digest.** Jira and GitHub should share one summary, not have one each (see `JIRA.md`,
  "Not in this version").
- **Soft limits.** Not specified yet; Switch has them.
- **T3 approvals and interrupt** from Slack. These are blocked until the `t3` CLI supports them.

From v0.30.0 (Jira on every `jira` CLI profile):

- **Link prompts on every site.** The relay keeps one Jira site per person (`relay.watchLinks`), so
  a pasted ticket link prompts only for the first profile's site. Several sites need a relay change.
- **`take BUG-1` when two sites have `BUG`.** Cookie asks you to hand it over on the ticket instead.
  A way to name the site in Slack (say, a pasted link) would settle it.

From `RELAY.md`, "Build order":

- **Onboard a second person.** Only the admin's worker is paired so far.

From the install work (v0.37.0), on the back burner:

- **The installer's default relay is the owner's own domain** (`DEFAULT_RELAY_URL` in
  `scripts/install.mjs`, and `DEFAULT_SCRIPT_BASE` for invites). That arguably breaks the "no
  owner-specific names" rule. Kept for now. One way out: a placeholder default, with invites
  always carrying `--relay` (set `RELAY_PUBLIC_URL`).
- **Automatic updates** (of the app; for the team skills, the worker DMs the owner about a new
  release daily and installs it when they press Install update, `src/worker/skills-update.ts`).
  Releases exist now (`v0.36.0` on). What's missing is an updater the restart doesn't kill: on Linux `systemctl restart` ends every process in the worker's cgroup, so
  it needs its own unit (`systemd-run --user`), and an equivalent on macOS and Windows.

From the rollout hardening (v0.45.0), left out on purpose or not checked live:

- **Requests the relay signs.** The worker now pins its owner and refuses odd file and private-value
  ids, but a relay could still forge a request for the real owner. Also open: widget actions with no
  owner check on the worker, a `RELAY_URL` that must be TLS, and checking the worker's public key.
- **Pairing leftovers.** A live code isn't dropped when the same key pairs by invite; Allow on the
  admin page can still invite someone already paired (it asks first); `relay invite` prints the token; `#pairAttempts` is
  never pruned; the pairing rate limit and the IP shown come from `CF-Connecting-IP`, trusted from
  any caller (only non-addresses are rejected); unacknowledged requests go to the machine that
  replaced the old one.
- **Worker IP addresses** are now kept in audit rows, security log lines and DMs (PRIVACY.md). This
  is a new personal detail and needs the owner's sign-off.
- **Masking gaps:** a forwarded message's `author_subname`, `attachments[].footer`, `mailto:`/`tel:`
  values under `url`, lowercase PAN, binary files, text that isn't UTF-8, files the worker attaches
  to Jira, and the phone formats RELAY.md lists as not covered. The prompt's PII note and the skills
  don't yet say text files are masked.
- **Skills supply chain:** releases have no checksum or signature, upstream skills aren't pinned
  before team skills 2.3.0, releases have no CI gate, `install.sh` is served from `main`, npm installs run without a lockfile,
  and the installer doesn't confirm a `RELAY_SKILLS` repo. An Install update button from before a
  relay restart says it has expired, and no second DM comes for that version (the DM names the
  install command for that case).
- **Skill text to match the prompts** (agent-skills repo): `slack-reply` 1.4.0 and
  `jira-build-support` / `jira-test-support` 1.2.0 cover the requester's lines and other people's
  words as data, in team skills 2.3.0 (to be tagged once the agent-skills branch merges), which
  also pins the upstream skills (`frontend-design`, `sentry-cli`) to commit SHAs. Still to
  do: `github-pr-support` should say never to run a PR's code during an automatic review.
- **Jira with teammates:** the footer filter still hides teammates' worker comments from Slack, the
  shared label only triggers for whoever added it first, the reporter is read at poll time, and
  files the agent attaches get no content check.
- **GitHub automatic reviews:** no fork check, installation tokens aren't narrowed to the repo, and
  two workers can each review a PR when a team auto-assigns reviewers.
- **Not checked against live Slack or GitHub:** `user_team` and the shared-channel flags, Slack's
  method tiers on the quota page, whether this bot's posts carry its `user`, the GraphQL fields
  and `user-review-requested:@me` behind automatic reviews, how Windows' Task Scheduler treats
  exit code 3, and whether a worker's answer to the relay's close (which decides the "another machine
  connected with your key" DM) gets through the Cloudflare tunnel.
- **Not run:** the runbooks for moving the relay and for the release layout.
- **Budgets are per person:** each person's Tier 3 refill is under Slack's limit, but several busy
  workers together can still go over it for the whole app.
- **Admin page:** assets are read per request (kept on purpose: edit and reload).
- **Admin page, many people:** each person's lane is about 120 px tall shut, so past a dozen people
  People gets long. A filter by name, or showing only lanes with something marked, would help then.

From the admin page revamp, left out on purpose.

Each of these needs the owner's sign-off, since it keeps personal data somewhere new:

- **Real channel names** from Slack (`conversations.info`) or sent by the worker. Private channel
  and group DM names would be a new kind of data on the relay. Only DMs with the bot get a name
  (`DM with <name>`), from names the relay already has.
- **Host names in the audit table** (which door or session made a change). It would move the proxy
  host name, often a machine name, from the pruned `events` table to the never-cleaned `audit` table.
- **Worker IP addresses on the page.** See "Worker IP addresses" above. The page masks them.
- **A worker setup summary** (signed in to GitHub or Jira, T3 running), sent to the relay. It would
  send a teammate's logins and setup from their machine. Asking them to run `--doctor` costs nothing.
- **A record of ignored messages**, to answer "why didn't it answer me?". It would keep who wrote
  where and when for messages that weren't requests. History filtered by channel covers most of it.

Each of these was turned down as not worth it for one admin and a few workers:

- **Push updates** (SSE or WebSocket) instead of the 5-second poll. On loopback the poll is cheap.
- **A cheaper poll** (a revision number or `?since=`). It adds state and merge logic for no gain
  anyone can measure.
- **A styled confirm dialog.** The browser's own is accessible and blocks redraws.
- **Keyboard shortcuts.** The nav links already jump between parts.
- **Installing the page as an app (PWA).** A bookmark does most of it.
- **Charts:** a Tier 3 gauge, peak high-water marks, request volume. The per-method counts and the
  429s in History show real pressure. Look again with five or more people on the relay.
- **A channels view.** It would repeat the Requests table.
- **A paged events API.** All 200 rows come with the state and are filtered on the page.
- **Splitting `admin.js`** into modules. It's long but has clear sections, and the DOM tests run
  without a split.

From the video tour (`site/tour.html`, v0.52.2):

- **A clean Jira demo.** The Jira walkthrough was recorded on a real tracker before Jira was merged,
  so it can't be published. Re-record it on the sandbox Jira project; the tour uses one Jira
  scene from the feature showcase until then.
- **A clean "Slack message to tested PR" story.** The first showcase was a real session on real
  work. Its story (ask, draft, screenshots, a second option, a PR) is the best demo there is;
  re-record it on the sandbox repo.
- **Two scenes in the public feature showcase** show a real repo name (about 0:28–0:44 and
  2:31–2:43). Re-render them with a made-up repo and replace the YouTube upload. The tour's clips
  skip both scenes.
- **The GitHub walkthrough is from v0.15**, and the feature showcase from v0.33. Re-record them
  when the difference starts to mislead. The narrated admin page walkthrough (v0.47) already does,
  so the tour uses new silent clips from `pnpm admin:preview` instead.

From the agent-habits review (2026-12-17), on the back burner:

- **Thread watchdog.** Watch every T3 thread, not just Cookie's. When Abhi is away (no message
  in that thread for N minutes, and the Mac idle per `ioreg -c IOHIDSystem`), and a thread
  ended by offering a slow but safe check ("want me to run the full suite?"), reply "go ahead
  with the safe ones", at most once or twice per thread. It never answers questions about what
  Abhi wants. Risky actions (deploys, writes to shared systems) stay blocked by permissions, not
  by the watchdog's judgment, so a wrong call can only speed things up, never do harm. This
  builds on the supervisor's existing idle nudge (`MAX_NUDGES` in `src/runs/supervisor.ts`).
  **Waiting on:** the 2026-12-17 AGENTS.md rule "do the cheap checks before replying". Re-count
  around 2026-12-24 how many final replies still end in "my guess, not checked" plus an offer.
  (`python3 -I scripts/hedge-count.py`). Build this only if many of those are slow safe checks. Baseline: 2.5 per 100 final replies
  (week of 14 Dec); from 10 Dec, 6 of 28 such replies (21%) offered the check instead of doing it.

## Known gaps (low severity)

These are left until one of them causes a real problem.

**A review's own line comments aren't resolved on a re-review** (v0.61.0, [ADR 0003](adr/0003-review-layout-and-line-comments.md)).
The worker resolves an AI reviewer's thread once it's fixed, but not the line comments Cookie's own
review posted. On a re-review, the summary's "Earlier findings / Now" table says which are fixed;
the threads stay open until someone resolves them.

**A PR card stuck in an unreachable channel** (v0.44.0). A `/cook` on a PR always starts a fresh DM
conversation, so it no longer moves the PR's card away from a conversation whose channel the bot
can't post in any more (left or archived). The card, pings and automatic fixes stay there.

**Possible double handling** (#44). The design favours handling a request twice over losing it.

- A crash part-way through a follow-up, `stop` or `retry` can handle it twice.
- A relay call cut off mid-flight may already have posted, and gets retried.
- Two worker processes on the same key can both handle a request.
- **Jira:** if the worker dies after Jira accepts a comment but before the reply comes back, a
  resend posts the comment again.
- **After a restart:** a failed or `needs_input` GitHub turn can tag the owner again during that
  window.

**Turn state** (#46):

- The record of which end-of-turn steps already ran is kept in memory. After a restart, the end of
  a turn re-runs in full.
- A `/cook` that stalls into `needs_input`, or is closed as "answered in one run", stays unmarked
  and can run again.
- When two `test` requests race on one Jira ticket, the second one's note is dropped.

**Request state** (the state-machine review, 0.52.1):

- The relay's queue is in memory. A graceful stop tells each waiting sender, but a relay that's
  killed (`SIGKILL`, a crash) loses them without a notice. Keeping the queue in `relay.db` would
  put Slack message text at rest, so it's left out.
- Which unsent prompt an automatic GitHub turn left behind is kept in memory. After a worker
  restart, a failed review or CI turn's unsent prompt counts as the owner's and holds automatic
  fixes on that PR until `retry` or the owner writes. It fails safe: nothing of the owner's is lost.
- A follow-up whose send to T3 fails just after `stop` stays on the stopped request for `retry`,
  with no failure notice.
- A Jira comment that can't be posted at the end of a turn isn't retried. The owner gets a "couldn't
  post" note in Slack.
- The reaction added when a request arrives stays after the request expires or is dropped.
- `gh` CLI calls have no time limit (the `t3` ones have since 0.52.1).

**Implicit state machines** (the second state review, 0.53.1). Found by reading the code; none
reproduced in a test, so left until one bites:

- **Relay:** a request sent to a live worker that never acknowledges it (hung, but still answering
  pings) never times out; only the admin page shows it. A worker's `secretAck` that comes after the
  15 s wait is ignored, so Slack says "try again" though the value was saved. A replaced
  connection's late `runs` report can overwrite the new one's. A revoke that lands while a request
  checks the channel's members queues it with an "offline" notice before the sweep drops it.
- **Relay:** `sweep()` and worker messages are started with `void`, and nothing catches a failing
  `relay.db` write there (a busy lock, a full disk). Node would exit on that rejection.
- **Relay:** an untagged message sent right after a tagged one can be ignored while the relay looks
  up the channel (the batch only opens after that await). DMs and channels it already knows aren't
  affected.
- **Worker:** nothing times out between the socket opening and the relay's hello. The relay's
  features and protocol are read at the first hello only, so a relay rolled back while the worker
  runs still gets Retry buttons and Answer forms. A shutdown during `recover()` at startup, or a
  button pressed while draining, can touch the store after it's closed.
- **Jira:** a restart between the verdict comment and saving it as signed can post a second verdict
  comment; the same between a send-back and saving `sentBack` sends the report twice. An answer from
  the ticket and one from the ✍️ form at the same moment can both reach the agent.
- **Jira:** a job left waiting on its questions when the ticket was unfollowed is still waiting
  when it's followed again, so the reporter's next ordinary comment is taken as the answer. A move
  that times out but went through anyway is announced as the owner's.
- **GitHub:** a `/cook` on an issue, while a review turn on the same conversation waits on the
  owner, replaces that turn's origin, so its findings' outcomes aren't posted. Whether the `/cook`
  should wait or count as the answer is a design call. `resume` from the card can be partly undone
  by a poll that read the watch before it. A progress edit in flight when the owner presses Stop can
  land after "stopped".
- **Requests:** after a restart part-way through ending a turn (see "Turn state"), `turns` is counted
  twice and a PR notice that failed isn't posted again. The folded-run check (90 s with no new run) can't tell a
  follow-up T3 folded in from a `retry` T3 is slow to start: after a failed run, a slow retry is
  closed as failed (as it already was closed as done after a finished one). A Jira job unfollowed
  while waiting on its questions gets no ✍️ Answer form when followed again; a Slack reply still
  reaches the agent. `retry` (a button) makes a turn without
  `pump()`'s concurrency limit when it picks a run back up.

**GitHub own-PR enrolment** (#46). If the worker stops during the hand-over of a `/cook` on your
own PR, the PR isn't enrolled for watching. The fix is to enrol before the origin is saved, but that
changes when every own-PR `/cook` enrols.

**Relay read window and budget**:

- Channels shared with another organisation are refused for requests and reads, not for posts or
  files: a worker can still post, react, upload, or download a file shared there, in one its owner
  is in.
- The "another Slack team" check compares the sender's team with the relay's own, so on Enterprise
  Grid it may refuse colleagues from a sibling workspace (`RELAY_ALLOW_EXTERNAL=on` lifts it).
- Budgets and read grants live in memory: a relay restart fills buckets and forgets grants, so a worker
  picking up a request across the restart gets an "unavailable" transcript for it.

**Long replies split across messages** (#46):

- A split can land inside a Markdown table. Code blocks are safe since #45.

**Admin page and commands** (the admin page review fixes):

- A revoked person whose worker is still connected shows with no roster details (since, last seen,
  version): `relay.db` has no read of the `workers` row for someone not allowed.
- Member IDs only in the events history get a name only when the relay already knows it (no
  `users.info` call for them): a stranger refused in a security line shows as an ID.
- The quota's per-person calls still count a call later refused on the `lookup` budget (it shows
  under `refusedBy.lookup` too).
- `resume` on the command line for something not paused exits 0 ("weren't paused"); the page answers 404.
- A used invite's row is kept (marked used), so a second use of the same link is refused as "used".
- No automated test covers the clean stop, the security-line, backup, settings-problem and
  relay-start wiring in `main.ts`: they need a live Slack start (the parts it calls, `relaySettings`
  and `socketEvents`, are tested on their own).
- A Slack socket drop within a minute of the last recorded drop isn't recorded, nor its return
  (`socketEvents` keeps flapping from pushing out request rows); a recorded drop always gets its
  return.
- An installer dry run with no relay `.env` yet still says the admin password is in that file.
- The quota's in-memory list of the latest 429s (`quota.recentLimits`) is
  still in `/api/state`, but the page no longer draws it: History shows the 429s from the `events`
  table, which survive a restart. It can go once nothing else reads it.
- On a phone only People becomes cards; the other tables scroll sideways.
- Settings shows the restart command, but the page doesn't notice when `.env` changed since the
  relay started.

## From the 50-person scale review (v0.54.0)

Ten reviewers looked at whether one relay carries 50 teammates. The verdict was yes, with fixes.
Shipped in v0.54.0: a bad frame or message from any socket no longer stops the relay, events are
kept to 50,000 rows instead of 1000 (days rather than hours at 50 people), each person keeps their own runs on the admin page,
teammates' requests waiting for input no longer fill the admin's Now, and a worker on an older
protocol is told once to update. These were checked and judged not to bite at 50. Watch them as
the team grows:

- **App-wide Slack read budget.** Budgets are per person (above). Reads normally run at a few
  pickups a minute, but a busy minute could pause the shared reads client. The fix would be one
  relay-wide bucket for `conversations.history` and `conversations.replies`.
- **The file proxy buffers whole files** (up to 50 MB) and masks text on the relay's only thread,
  so a large text file stalls everyone for about a second. Workers move files one at a time, so
  it's rare. A lower cap on masked text, or a limit on transfers in flight, would cover it.
  `maskSecrets` also overflows the stack on a text file of several MB holding an unterminated
  private-key block: that upload gets a 500.
- **The `posts` table is never pruned**, so it grows by a few thousand tiny rows a day at 50, and the
  daily `VACUUM INTO` backup slowly gets longer (about 0.3 s after a year).
- **Widget tokens share one pool** of 20,000. One worker posting buttons in a loop could expire
  others' buttons. Normal re-renders don't fill it.
- **Caches checked only when read** (`#lastLabel`, members of made-up channels) grow slowly until a
  restart.
- **Jira polling:** every worker searches its site each minute and re-reads shared tickets'
  comments for about 11 minutes after each change, each on its owner's own login.

## From the load test (scripts/load, docs/LOAD-TEST.md)

The load test ran the real relay and 50 real workers (up to 200 in a ramp) against a fake Slack enforcing Slack's
documented limits. Nothing was lost or answered twice in any run, and the relay process answered
its health and admin pages in milliseconds up to 200 workers. Slack's per-app limits are the limit:

- **Name lookups (`users.info`) when everyone starts or asks at once.** Workers' `users.info` calls
  pass straight through the relay, and each worker caches names (transcript authors) only for
  itself; the relay's own solo-channel check caches relay-wide but starts empty after a restart. At
  50 people 15 minutes of busy-hour traffic peaked at 84 of 100 a minute, other runs at 70–97, and a
  team-wide burst reached the limit: 160 429s, and each 429 pauses all the relay's reads (pickup p95
  48 s, worst 93 s). With the limit lifted, demand was 280 a minute in that burst, and 153 and 327
  at 100 and 200 people. Fix: the relay answers workers' `users.info` from one shared cache (it
  already cuts the answer to name and bot flag). The one to fix before inviting everyone.
- **Status-line edits use most of `chat.update`'s Tier 3.** 41–48 a minute at 50 people (limit 50), 50 under a runaway without budgets;
  50 of 50 with a 429 at 100, and 224 429s at 200, where card and status edits timed out. Fix: tie
  the status-edit budget (`UPDATE_BUDGET_PER_MINUTE`) and the per-person edit budget to what's left
  of the app's limit, so card edits and a runaway can't take what status lines need.
- **A runaway's own 429s.** Posting into its DM at its budget (1 a second) trips Slack's
  per-channel limit, 260 and 284 times in two 6-minute runs, and each 429 pauses the shared posts client
  for a second. Nobody else's replies slowed in the test, but Slack sees the app drawing 429s. Fix:
  hold posts to one channel under Slack's per-channel rate in the relay.
- **One unexplained 313 ms event-loop stall** in 1 of 2 clean churn runs (the generator's worst was
  127 ms at the time, so not the machine). No effect anyone would see (pickup p95 187 ms, nothing
  lost), and the re-run, which records when the worst stall happens, didn't reproduce it (worst
  106 ms). Worth a look if it shows up again.

## Rejected

- **Stop, then Retry while the thread is still being made, starts two T3 threads** (0.53.1 review).
  Intended: the retry's turn owns the request and the stopped start is let go
  (`test/supervisor.test.ts`, "after a stop during thread creation"). Waiting would hold Retry for up
  to the 5-minute `thread start` limit.

- **SM-5b:** tagging the owner again for a second approval in the same turn. The tests say once per
  turn, on purpose.
