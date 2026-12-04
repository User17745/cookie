# What's kept where

Everything Cookie stores, where it lives, how long it stays, and whether personal details in it are
masked. Read this before onboarding a team. Masking means email addresses, phone numbers, card,
Aadhaar and PAN numbers are replaced with `[email]`, `[phone]` and so on (`src/relay/redact.ts`,
relay mode only). "Not masked" means kept as it arrived.

Cookie sends nothing to any service of its own: no telemetry, no analytics. It talks only to Slack
(through the relay), to the owner's own T3 Code, and to Jira and GitHub through the owner's own CLIs.

## On the relay host

**`relay.db`** (SQLite, `~/.cookiebot-relay/relay.db`). No message text is stored.

| Table | Holds | Kept |
| --- | --- | --- |
| `allowed` | Slack member IDs allowed to pair, and when | Until `relay revoke` |
| `keys` | One SHA-256 hash of each person's worker key (never the key) | Until revoke, `unpair` or re-pairing |
| `codes` | Pairing codes and the key hash each is for | Replaced on the next code; 10-minute life |
| `posts` | Which person's worker posted which message (channel, ts) | Not cleaned up |
| `dms` | Each DM channel with the bot, and whose it is | Not cleaned up |
| `workers` | Each person's connection: online, since, last seen, worker version, protocol, why it closed | Overwritten on each connect |
| `audit` | Admin changes: allow, revoke, pair, unpair, pause, resume; who, when, a short note | Not cleaned up |
| `pauses` | Channels where new requests are held back, the admin's reason | Until `relay resume` |
| `runs` | Each worker's requests as it reports them: request ID, state, Slack channel and permalink, status-line ts, times, turn count. No text | Replaced on each report; a finished request is reported for a day; deleted on revoke or `unpair` |

**In memory only** (gone on restart):

| What | Masked? | Kept |
| --- | --- | --- |
| A batch of someone's messages while it collects | Not yet (masked when sent) | Seconds (the adaptive wait) |
| A request waiting for an offline worker | Masked | 2 minutes, then dropped with a notice |
| Untagged follow-ups waiting on "were those for me?" | Not masked; never sent unless they say Yes | 10 minutes |
| A value typed into the private-value form | Plain text for a moment, then sealed to the worker | Not kept |
| Button tokens: owner, action, ref, form fields | Form values masked when submitted | 14 days, at most 20,000 |
| Display names, channel membership, bot flags | Names only | Minutes |
| What each worker may read: channel, thread or message ts, from the requests sent to it | No content | 30 minutes; up to a day while the worker reports that request still going |
| Whether a channel is shared with another organisation | No content | 10 minutes |
| Each person's call budget: tokens left, times of refused calls | No content | Until the bucket is full again and an hour has passed with no refusal |
| Slack event IDs (to drop repeats) | No content | 1 hour |

**What a worker can read from Slack.** Only the conversation it was called into (a thread, or a
channel's last 24 hours, at most 50 messages) and the messages its owner linked to, while that
request is open. The relay refuses anything else, so a worker can't page through a channel's
history on its own. Channels shared with another organisation (Slack Connect) are off by default:
their messages aren't passed on to a worker or readable by one, unless the admin sets
`RELAY_ALLOW_EXTERNAL=on`. Files shared there can still be downloaded by a worker whose owner is in
the channel, and a worker can still post there. See docs/RELAY.md, "The read window" and "Channels
shared with another organisation".

**Logs** (`~/Library/Logs/cookiebot-relay.log`): Slack member IDs, request and event IDs, error
codes. No message text.

## On each worker's machine

**`cookiebot.db`** (SQLite, in the worker's home):

| Table | Holds | Masked? | Kept |
| --- | --- | --- | --- |
| `requests` | Each conversation: channel, thread, who asked, T3 thread, status, PR link, the first messages (`requestText`), the prompts sent (`lastPrompt`, `pendingPrompt`), a short reply summary, progress notes | Relay mode: Slack text masked. Standalone: not masked. Agent replies are as written | Not cleaned up |
| `turn_metrics` | Per turn: model, tokens, duration, PR link | No content | Not cleaned up |
| `jira_profile_seen`, `jira_profile_state` | Per `jira` CLI profile (site): Jira event IDs handled; ticket statuses, sign-off state, question rounds and reports Cookie posted. (Before v0.30.0, `jira_seen` and `jira_state`, moved over on first start) | Relay mode: text Cookie copied from Jira is masked; reports are the agent's | Not cleaned up |
| `gh_*` | PRs being watched, `/cook` comments waiting their turn (`gh_pending`, the comment's text), GitHub replies waiting to post (`gh_outbox`), what happened to each AI review finding, a `/cook` turn's open round of questions for the ✍️ Answer form (`gh_ask`, masked; the questions are cleared when the round closes) | Relay mode: `/cook` text is masked before the agent sees it, and replies before they're posted; `gh_pending` keeps it as GitHub sent it | Pending and outbox rows go once handled |

**Files** in the worker's own folder inside the workspace (`<WORKER_WORKSPACE>/.cookiebot/`); folders of yours in the workspace itself are never touched:

| Folder | Holds | Masked? | Kept |
| --- | --- | --- | --- |
| `inbox/` | Files downloaded from Slack for the agent (attachments, recent files in the conversation) | **Not masked**: files pass through as they are | Until `--cleanup` (see INSTALL.md) |
| `runs/<request>/` | What the agent made: screenshots, reports | As the agent wrote them | Until `--cleanup` |
| `secrets/` | Values entered in the private form, one file each, readable only by the owner | Real values, by design | Deleted after a day |

**Other files** in the worker's home: `key` (the relay key, mode 600), `t3-read.json` (a read-only
T3 token, 30 days, renewed), `.env` (settings; tokens only in standalone mode), and `github-app.pem`
when the GitHub App is set up.

**Logs** (`~/Library/Logs/cookiebot.log`): request IDs, statuses, errors; T3 thread IDs. Error text
from T3 or the CLIs can quote what they were working on.

## In T3 Code

Each request is a T3 thread on the owner's machine. It holds every prompt Cookie sent (Slack text,
masked in relay mode) and everything the agent did and wrote. Cookie never deletes T3 threads;
`new` and `--cleanup` leave them alone.

## Not masked (known and accepted)

- **Files.** Screenshots, PDFs and logs from Slack reach the agent as they are.
- **What the agent fetches itself.** It reads Jira tickets with the `jira` CLI and GitHub with `gh`,
  under the owner's own logins; that text isn't masked (AGENTS.md, principle 8). Anything Cookie
  posts back to Slack is masked again on the way out.
- **Which Jira tickets the worker reads.** Since v0.30.0, with no `JIRA_PROFILE` or `JIRA_PROJECTS`,
  the worker searches every site the owner's `jira` CLI is signed in to, across every project their
  login can see, for tickets updated lately that carry the trigger label or word or already have a
  job, and reads those tickets' comments. It also lists the project keys each login can see (for
  `take KEY` and link prompts). Only the owner's own label or comment starts anything, and other
  comments only reach Slack for a ticket that already has a job. `JIRA_PROFILE` and `JIRA_PROJECTS`
  narrow this; `JIRA=off` stops it.
- **Standalone mode.** No relay, so no masking anywhere.
- **The relay host** sees every message it routes, in memory, before masking.
