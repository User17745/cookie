# What's kept where

Everything Cookie stores, where it lives, how long it stays, and whether personal details in it are
masked. Read this before onboarding a team. Masking means email addresses, phone numbers, card,
Aadhaar and PAN numbers are replaced with `[email]`, `[phone]` and so on (`src/relay/redact.ts`).
Slack and Jira text is masked in relay mode only; what Cookie posts to GitHub is masked in both
modes. "Not masked" means kept as it arrived.

Cookie sends nothing to any service of its own: no telemetry, no analytics. It talks only to Slack
(through the relay), to the owner's own T3 Code, and to Jira and GitHub through the owner's own CLIs.
The owner's agent, though, sends what it works on to its model provider: see "Sent to the agent's
model provider".

## Sent to the agent's model provider

Each request runs in the requester's own agent in T3 Code, signed in with their own seat: Claude
Code by default, so Anthropic, or whichever provider `AGENT_MODEL` (`provider/model`, e.g.
`codex/…` for OpenAI) or `AGENT_PROVIDER` names in their worker's `.env`. Whatever the agent reads
goes to that provider with its prompts, under that seat:

- **Colleagues' messages.** The Slack conversation around a request: messages from everyone in
  the channel or thread, not only the person who asked, with each author's display name and Slack
  member ID. Names and IDs aren't masked; emails, phone numbers and the like are (relay mode).
- **Files.** Attachments and recent files in the conversation, and anything the agent makes and
  opens. Text files are masked on the way in (relay mode); images and PDFs aren't.
- **Jira and GitHub text** the agent fetches itself with the `jira` and `gh` CLIs: tickets,
  comments, attachments, issues, PRs and code. Not masked (AGENTS.md, principle 8).
- **What it reads on the machine:** the workspace, repos, command output.

How long the provider keeps it follows that seat's settings (for a team plan, what the
organisation's admin has set). Copies also stay on the requester's machine: the agent's own
session transcripts, wherever that agent keeps them (`~/.claude/projects/` for Claude Code), and
the T3 thread (see "In T3 Code"). Nobody in the channel is told when
their messages go to someone's agent; tell your team before you add the bot to shared channels.

## On the relay host

**`relay.db`** (SQLite, `~/.cookiebot-relay/relay.db`). No message text is stored. Button
tokens keep the short text a button's form or menu shows (masked like anything the relay posts).

| Table | Holds | Kept |
| --- | --- | --- |
| `allowed` | Slack member IDs allowed to pair, and when | Until `relay revoke` |
| `keys` | One SHA-256 hash of each person's worker key (never the key) | Until revoke, `unpair` or re-pairing |
| `codes` | Pairing codes and the key hash each is for | Replaced on the next code; 10-minute life |
| `invites` | A SHA-256 hash of each invite token, who it's for, who issued it, when it expires | Each stays valid until it expires (24 hours) or the person pairs (any invite or a code), unpairs, is unpaired or revoked, or the admin cancels their invites (`relay uninvite`); a new invite doesn't cancel an earlier one |
| `posts` | Which person's worker posted which message (channel, ts) | Not cleaned up |
| `dms` | Each DM channel with the bot, and whose it is | Not cleaned up |
| `workers` | Each person's connection: online, since, last seen, worker version, protocol, why it closed, and the protocol revision they were last told to update for | Overwritten on each connect (the update marker is kept) |
| `audit` | Admin changes: allow, revoke, invite, invites cancelled (how many), pair, unpair, replaced connections, pause (the reason and, for a timed one, its end), resume, drop (a waiting request's ID), backup (the file's name), other admin page sessions signed out (how many; never where); who, when, a short note. A pair's or replacement's note holds the worker machine's IP address (the admin page shows it as `[address]`) | Not cleaned up |
| `pauses` | Channels where new requests are held back, the admin's reason, and when a timed pause ends. The reason goes into the note a refused sender gets, masked like anything else the relay posts | Until `relay resume`, or a timed pause's end (the relay's sweep deletes it) |
| `runs` | Each worker's requests as it reports them: request ID, state, Slack channel and permalink, status-line ts, times, turn count. No text | Replaced on each report; the admin page shows up to 30 per person (live ones first); a finished request is reported for a day; deleted on revoke or `unpair`, and when not reported again for a day (unless its worker is connected) |
| `widget_tokens` | Each live button's token: whose it is, its action and the worker's reference (a ticket key, a PR or request ID), a menu's option values, and the form it opens (its title, labels and choices, masked as posted), when it was made. So a button keeps working after a relay restart | 14 days; deleted at once on revoke or `unpair` |
| `events` | Request outcomes (delivered, queued, paused, dropped …, and accepted with the worker's run ID), security lines, Slack 429s and the relay's own starts (version, git commit) and Slack socket drops: member ID, channel ID, request ID, outcome or a short key=value note, when. No message text, and no IP addresses: a security line's `ip=`, `previous_ip=` and `from=` stay in the log only. An admin page sign-in keeps the host name used (successful sign-ins only; wrong passwords are only logged) | The newest 50,000 rows (two or three per request) |

**Backups of `relay.db`** (`~/.cookiebot-relay/backups`, `RELAY_BACKUP_DIR`): whole copies of the
tables above, one a day, the newest 14 kept, owner-only. Anything copied off the host (as
[RELAY.md](RELAY.md#backups) suggests) carries the same member IDs, key hashes, channels and
permalinks, so keep that place as private as the relay host.

**In memory only** (gone on restart):

| What | Masked? | Kept |
| --- | --- | --- |
| A batch of someone's messages while it collects | Not yet (masked when sent) | Seconds (the adaptive wait) |
| A request waiting for an offline worker | Masked | 2 minutes, then dropped with a notice |
| Untagged follow-ups waiting on "were those for me?" | Not masked; never sent unless they say Yes | 10 minutes |
| A value typed into the private-value form | Plain text for a moment, then sealed to the worker | Not kept |
| Button tokens: owner, action, ref, form fields | Form values masked when submitted | 14 days, at most 20,000 |
| A worker waiting to pair: its IP address and version, shown to whoever DMs its code | No content | While its code is live (10 minutes) |
| Pairing confirmations waiting for Confirm or Cancel: who, the code, where the DM is | No content | 10 minutes |
| Real names, channel membership, bot flags | Names only | Names an hour, membership minutes |
| What each worker may read: channel, thread or message ts, from the requests sent to it | No content | 30 minutes; up to a day while the worker reports that request still going |
| Whether a channel is shared with another organisation | No content | 10 minutes |
| Each person's call budget: tokens left, times of refused calls | No content | Until the bucket is full again and an hour has passed with no refusal |
| Slack event IDs (to drop repeats) | No content | 1 hour |
| A status-line edit waiting to be merged into the next one (its text and buttons) | Masked when sent | Up to about 30 s, or until it's replaced |
| Slack quota counts: calls per method, calls per person's worker, 429s (method, wait, when). The counts are shown on the admin page; its Activity list shows the 429s from the `events` table | No content | 1 minute per method, 10 minutes per person, the latest 20 429s |
| Each person's worker disconnections: when and why. Shown on the admin page | No content | The latest 5, and a count for the last day |

**What a worker can read from Slack.** Only the conversation it was called into (a thread, or up
to 150 messages from a channel's last 24 hours, read 50 at a time, plus the threads under the
request's own messages) and the messages its owner linked to, while that request is open. The relay refuses anything else, so a worker can't page through a channel's
history on its own. Channels shared with another organisation (Slack Connect) are off by default:
their messages aren't passed on to a worker or readable by one, unless the admin sets
`RELAY_ALLOW_EXTERNAL=on`. Files shared there can still be downloaded by a worker whose owner is in
the channel, and a worker can still post there. See docs/RELAY.md, "The read window" and "Channels
shared with another organisation".

**Logs** (`~/Library/Logs/cookiebot-relay.log`): Slack member IDs, request and event IDs, error
codes, worker machines' IP addresses on pairing and connection security lines, and for admin page
sign-ins the address they came from and the host name used. No message text. The admin page shows
the latest 200 lines, with addresses and personal details masked: a security line's `ip=`,
`previous_ip=` and `from=` dropped, any other address shown as `[address]`, and paths in the home
folder starting with `~` (so a screenshot doesn't carry the account's name). The audit notes and
event details it shows are masked the same way. The log file keeps everything.

## On each worker's machine

**`cookiebot.db`** (SQLite, in the worker's home):

| Table | Holds | Masked? | Kept |
| --- | --- | --- | --- |
| `requests` | Each conversation: channel, thread, who asked, T3 thread, status, PR link, the first messages (`requestText`), the prompts sent (`lastPrompt`, `pendingPrompt`), a short reply summary, progress notes | Slack text masked. Agent replies are as written | Not cleaned up |
| `turn_metrics` | Per turn: model, tokens, duration, PR link | No content | Not cleaned up |
| `own_posts` | Channel and timestamp of each message the worker posted, so a follow-up counts from its own last reply | No content | 90 days |
| `jira_profile_seen`, `jira_profile_state` | Per `jira` CLI profile (site): Jira event IDs handled; ticket statuses, sign-off state, question rounds, jobs held back for a teammate (the note and any messages linked or forwarded with it, masked in relay mode, until a job starts on the ticket), which round of questions is open and reports Cookie posted. (Before v0.30.0, `jira_seen` and `jira_state`, moved over on first start) | Relay mode: text Cookie copied from Jira is masked; reports are the agent's | Not cleaned up |
| `gh_*` | PRs being watched, `/cook` comments waiting their turn (`gh_pending`, the comment's text), GitHub replies waiting to post (`gh_outbox`), what happened to each AI review finding, a `/cook` turn's open round of questions for the ✍️ Answer form (`gh_ask`, masked; the questions are cleared when the round closes) | Relay mode: `/cook` text is masked before the agent sees it, and replies before they're posted; `gh_pending` keeps it as GitHub sent it | Pending and outbox rows go once handled |

**Files** in the worker's own folder inside the workspace (`<WORKER_WORKSPACE>/.cookiebot/`); folders of yours in the workspace itself are never touched:

| Folder | Holds | Masked? | Kept |
| --- | --- | --- | --- |
| `inbox/` | Files downloaded from Slack for the agent (attachments, recent files in the conversation) | File names, snippets and text files masked; images, PDFs and other binary files **not masked** | Until `--cleanup` (see INSTALL.md) |
| `runs/<request>/` | What the agent made: screenshots, reports, and the repo clones it works in | As the agent wrote them (masked only in the copy posted to Slack, see below) | Folders over 50 MB: 2 days after the request goes quiet. The rest: until `--cleanup` |
| `secrets/` | Values entered in the private form, one file each, readable only by the owner | Real values, by design | Deleted after a day |

**Other files** in the worker's home: `key` (the relay key, mode 600), `owner` (the owner's Slack ID,
saved at pairing, mode 600), `refused.json` (when and why the relay last refused this worker, no
message text), `pairing.json` (only while `--pair` runs: when it last got a code), `t3-read.json` (a read-only
T3 token, 30 days, renewed), `.env` (settings; no Slack tokens: the relay holds them), and `github-app.pem`
when the GitHub App is set up.

**Logs** (`~/Library/Logs/cookiebot.log`): request IDs, statuses, errors; T3 thread IDs. Error text
from T3 or the CLIs can quote what they were working on.

## In T3 Code

Each request is a T3 thread on the owner's machine. It holds every prompt Cookie sent (Slack text,
masked in relay mode) and everything the agent did and wrote. Slack prompts name the owner by
display name and Slack ID ("I'm <name> (<ID>) in Slack."), so the agent can tell their messages
from a teammate's; the transcript already carries everyone's name and ID. Cookie never deletes T3 threads;
`new` and `--cleanup` leave them alone.

## Not masked (known and accepted)

- **Binary files.** Images, PDFs, videos and other files that aren't text reach the agent as they
  are, and go out to Slack as they are. Text files are masked both ways in relay mode, unless they
  aren't UTF-8: on the way in, a Slack snippet, a txt, md, csv, tsv, json, log, yaml, xml or html
  file, or a text content type; on the way out, any upload whose contents are UTF-8 text with no
  NUL byte, whatever it's called. Masking can change a number in a CSV or JSON file to `[phone]`.
- **What the agent fetches itself.** It reads Jira tickets with the `jira` CLI and GitHub with `gh`,
  under the owner's own logins; that text isn't masked (AGENTS.md, principle 8).
- **What goes back out.** Messages Cookie posts to Slack, and the names and titles of files it
  uploads, are masked on the way out, and so are uploads whose contents are text; images and PDFs
aren't. Tokens and keys are masked as `[token]` too (docs/RELAY.md, "Personal details"). Files attached
  to a Jira ticket go straight from the worker with the `jira` CLI, so they aren't masked at all
  (one holding the worker's relay key isn't attached).
- **Which Jira tickets the worker reads.** Since v0.30.0, with no `JIRA_PROFILE` or `JIRA_PROJECTS`,
  the worker searches every site the owner's `jira` CLI is signed in to, across every project their
  login can see, for tickets updated lately that carry the trigger label or word or already have a
  job, and reads those tickets' comments. It also lists the project keys each login can see (for
  `take KEY` and link prompts). Only the owner's own label or comment starts anything, and other
  comments only reach Slack for a ticket that already has a job. `JIRA_PROFILE` and `JIRA_PROJECTS`
  narrow this; `JIRA=off` stops it.
- **What Cookie posts to GitHub** (replies, questions, answers) is masked too.
- **The relay host** sees every message it routes, in memory, before masking.
