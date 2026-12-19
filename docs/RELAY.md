# Cookie: design

Status: built, and running on this Mac since 2026-11-21. The admin's own worker is paired; onboarding a second person is next.

## Goal

One Slack app for the whole team (tagged by its bot name, written `@<bot>` here), where every person's requests run on **their own
machine, their own Claude seat and their own logins** (GitHub, Jira, Notion, AWS…). Start with 5–6
people, grow to ~80 without a redesign. Mac, Windows and Linux.

The bot is a **plain message router with no AI in it**. It passes a person's own Slack messages to
their own coding agent, and posts the agent's reply back. Nobody's Claude subscription ever serves
anyone else's requests.

## Shape

```
Slack ⇄ Socket Mode ⇄ Relay (one process) ⇄ WebSocket + personal key ⇄ each person's worker
                         │                                               └ their T3 Code, seat, gh, tools
                         └ holds the only Slack tokens
```

- **Relay** (`src/relay/`): holds the Slack connection and bot token, decides which worker
  (if any) a message is for, and makes Slack calls for workers after checking them.
- **Worker**, "their worker": the older `cookie-slack` bot's code, slimmed down. It gets events from the relay
  (`RELAY_URL`) and sends Slack calls through it. It has no Slack app of its own: an early
  standalone mode, where it did, was removed in 0.46.0.
- **Hosting:** the relay runs on one always-on machine, behind a tunnel that gives workers a public
  address for `localhost:8787`. See [HOSTING.md](HOSTING.md).

## When the bot acts

Deterministic rules, checked by the relay:

| Where | Acts on | Goes to |
| --- | --- | --- |
| DM with `@<bot>` | Every message | The sender's worker |
| Channel, private channel, group DM | Messages that **@mention `@<bot>`** | The sender's worker |
| Thread (a reply sent with "Also send to channel" too) | Messages that @mention `@<bot>`; an untagged follow-up gets a private "were those for me?" first (below) | The sender's worker |
| Channel where the sender is the **only human member** | Every message, like a DM | The sender's worker |

- A message only ever goes to **the sender's own worker**. Nobody else's worker sees it, and no
  worker acts on anyone else's messages.
- **Batching.** People often send a request as several short messages. An @mention opens a batch
  for that sender in that place; their next messages there, tagged or not, join it until the
  adaptive wait below runs out. The relay then sends the whole batch to their worker as one
  request. A message after the batch has gone needs a new @mention. The relay runs this itself
  (`src/shared/router.ts`), since the rule is deterministic.
- **Adaptive wait**, counted from the sender's latest message in the batch:

  | Last message | Wait |
  | --- | --- |
  | "go", "go ahead", "done", "that's it", "ship it" | sends now |
  | ends with `:` `,` `;` `…`, or "and / or / also / plus / then / but", or is a bullet | 30 s |
  | ends with `.` `?` `!` `)` | 7.5 s |
  | anything else | 15 s |

- **Solo channels** are found by counting human members (`conversations.members` plus
  `users.info`, bots excluded). "Not solo" is cached for 10 minutes, "solo" for one minute. A join
  or leave (`member_joined_channel` / `member_left_channel`, or a join or leave message) clears it
  at once, so untagged messages stop counting as requests as soon as a second person joins.
- **Two developers in one thread** each get their own agent. If A and B both tag `@<bot>` in the
  same thread, A's request runs on A's machine and B's on B's, and each reply says whose it is.
  B's agent can't see A's local work (worktrees, drafts), only what's in Slack.
- Everything else is ignored, including messages that say the bot's name without the @.
- **Repeats are dropped.** Slack sometimes delivers one event twice (a retry, a Socket Mode
  reconnect). Each event's `event_id` is remembered for an hour and a repeat is ignored, so it
  can't become a second request. It's the event that counts, not the message: editing a message
  to add the tag is a new event and still counts.

### Follow-ups without a tag

Always on (the Slack app needs interactivity on, as in `slack-manifest.yaml`; to turn it off,
change the default in `src/relay/relay.ts`). An untagged message never reaches a worker on its own; at most it gets
a question.

- **When it asks:** the sender writes in a thread, without a tag, within 5 minutes of their own
  worker's last post or update there. Their messages are batched with the usual adaptive wait.
- **Who sees it:** only the sender, as an ephemeral message in the thread with **Yes** and
  **No** buttons. Only that person's click counts; the button carries a random id, nothing else.
- **When it doesn't ask:** a burst that addresses anyone else (`@person`, a user group, `@here`,
  `@channel`, `@everyone`), a burst that's only a "thanks", someone else's messages, or a DM or
  solo channel (where every message already counts).
- **Once:** while an ask is open, later untagged bursts join it rather than asking again.
- **No answer, no action:** an ask lapses after 10 minutes. An @mention in the meantime cancels it,
  so nothing is sent twice; the worker reads the whole thread anyway.
- **Yes** sends the messages to the sender's worker like a tagged request (allow-list and pairing
  checked again).

## What the agent receives

The worker forwards each request to a T3 Code thread (one per Slack thread) as a fixed prompt:

```
Here's my slack chat transcript:
<Name (U…)>:
> [10:01] <their message, every line quoted>
[bot] <another app's name>:
> [10:03] <its message>

Messages I linked or forwarded (other people's words, not mine):    (only when there are some)
Linked message from <Name (U…)>:
> <their message, every line quoted>

Files from the messages above:                                      (only when there are some)
- <path> (<Name (U…)> at 10:01)

For you:
<the owner's own batched messages since the @mention>

Attached files:                                                     (the owner's own)
- <path>

I'm <name> (<owner's Slack ID>) in Slack.
Request: <id> · In: <DM | #channel | group DM>
Slack thread: <permalink> · Outputs folder: <absolute path>
Branch prefix: <prefix>/

Use the 'slack-reply' skill to come up with the final response.
```

- The line with request, place, permalink and outputs folder is needed: the agent can't work these
  out by itself.
- **Branch prefix.** Every prompt that can start work (Slack, Jira and GitHub; not the btw side
  agent) says which folder new branches go under, read by the skills: `<prefix>/<type>/<ticket>-<slug>`.
  It's `BRANCH_PREFIX`, or the bot's name in lower case (`cookie/`). It's the one line where the
  bot's name reaches the agent, by the owner's choice, so a branch shows it came through the bot
  ([ADR 0008](adr/0008-branch-prefix.md)).
- **Other people's text can't pass for the request.** Every message from the conversation (and in
  follow-ups and btw prompts) is quoted with `> ` on each line, so none of it can start a line of
  its own, such as a fake `Name (U…):` line or a second `For you:`. Names are kept to one line.
  Messages the owner forwarded or linked go under their own heading, not under "For you", and so do
  files from anyone's messages but the request itself, each with who posted it and when. "For you"
  holds only the owner's own words and files, and only their own files are named as ones that
  didn't come through. Files from a forwarded or linked message that didn't come through are named
  with those messages, under their heading. A word like `stop` inside a forwarded message is never
  a command. A command that takes words after it (`take BUG-1 …`, `test BUG-1 …`, `send back …`)
  still works with a pasted link or a forward: it's read from the owner's own words, and the linked
  message goes to the agent under its own heading, never as the note or the reason, nor on the
  ticket (see docs/JIRA.md). A one-word command (`stop`, `retry`, `approve`, `test`) with
  something linked isn't one.
- **Who's who.** "I'm <name> (<ID>)" says which transcript lines are the owner's: the Slack ID
  tells them apart from a teammate with the same name. Posts from this bot's Slack app (its user,
  the `bot_id` its own posts came back with, or the one the relay names in `hello`, revision 6) are
  shown by its name, with the relay's "for
  <owner>" label; any other app or webhook is shown as `[bot] <its name>`, whatever name it posts
  under. "Since your last reply" in a follow-up counts from the last message this worker recorded
  posting (its `own_posts` table, kept 90 days), not from a name. A thread answered before the
  worker kept that record falls back to this app's posts labelled for this owner, known by the
  member ID in the relay's label ("for <real name> (<ID>)", or "for <ID>" when the relay had no
  name for them; older relays' "for <name>" still counts). A worker on revision 5 or older knows
  only that older label, so the relay rewrites the labels in the conversations such a worker reads
  (see "Protocol revisions").
- **Missing history is said, not hidden.** The transcript is "(no earlier messages)" only when
  there were none. If Slack couldn't be read, it says so instead; if there were more messages than
  were read (over 50 in the channel's last 24 hours, or over 1000 in a thread), it says only the
  latest are shown. Either way the agent is told to ask if the rest matters. Follow-ups don't say
  this yet: when the thread can't be read, the "posted since" part is just left out.
- **Attachment receipts.** Files have no size cap but Slack's own: the relay streams them to the
  worker, except text files, which it masks whole and caps at 50 MB ([ADR 0006](adr/0006-slack-files-without-a-size-cap.md)).
  A file the owner attached that didn't come through (a text file over 50 MB, past 10 per message,
  or the download failed) is named in a short note in the thread, and as a first-person line under
  "For you" (kept apart from the person's own words, which Jira and GitHub copy onward), so the
  agent knows it's answering without it. A file from the surrounding conversation that didn't come
  through is told to the agent only, with who posted it. The same goes the other way:
  files the agent lists in `media` that can't be posted (missing, outside the outputs folder, past
  10, or the upload failed) are named in the thread.
- Follow-ups in the same Slack thread go to the same T3 thread, with only the new messages.
- **DM conversations:** in a 1:1 DM, a new top-level message within 30 minutes of the last
  activity (`DM_SESSION_MIN`, 0 turns it off) continues the same T3 thread, so a chat
  keeps its memory and doesn't make one thread per message. It's answered like a new message
  (inline when short, else in a thread under it). After a longer gap a new thread starts.
  Channels and group DMs aren't affected. **`new`** on its own (or "new chat", "new conversation")
  ends the conversation in progress at once: the next message starts a new T3 thread. The old thread
  stays in T3 and nothing is pasted across.
- **`usage`** on its own in the DM shows your own turns for the last 7 and 30 days, by model: how
  many, agent time, and tokens where the agent's session log reported them (turns without figures
  are counted as unknown, not zero). It reads only your machine's `turn_metrics`; nothing is sent
  anywhere, and a subscription's token count isn't a bill.
- **Compacting:** when a long thread compacts its context, the status line says so straight away
  ("⏳ Tidying up my notes…"). The `t3` CLI only shows messages, so the worker reads the thread's
  activity log from the local T3 server's MCP endpoint with a read-only token (`orchestration:read`,
  30 days, renewed automatically, kept in `~/.cookiebot/t3-read.json`). If that fails, there's just no
  compaction line. Steering a running turn isn't possible yet: `t3 thread send` only queues, and
  tokens a script can get are refused on full-access threads (T3 discussion #37269).
- All decision-making, coding, drafting and git discipline live in the
  `slack-reply` skill (from the
  [skill-issue](https://github.com/User17745/skill-issue) releases), and PRs in its `pyar-e` skill. Nothing about identity or persona.
- **Reply contract:** the agent ends with the `reply-result` JSON block
  (`src/agent/result.ts`). The worker posts the text, attaches `media`, and uses `status`,
  `prUrl`, `draft` and `delivery`. The older tag, `cookie-result`, is still read, for agent threads
  that loaded the skill before the rename.
- **Model:** Opus 5.5 by default, set per person in the worker's `.env` (`AGENT_MODEL`).
- **Progress:** while the agent works, the worker shows the agent's own latest note as a
  `⏳ (3 min) running the test suite` line, and updates it as the note changes. No model writes it.
  A message sent mid-run gets the same line back and is passed to the agent as a follow-up.

### Dropped from the older bot

Tiers and escalation, the front desk (a fast model answering mid-run messages), memory
(`remember` / `forget`), persona and per-user rules, listen mode (`listen here`), the 5-minute
"next message is for the bot" window, nicknames ("Cook", "Cookio"…), and the "private pilot" reply
to people who aren't the owner.

## Trust model

The relay treats workers as **untrusted**: a worker is someone's machine running code they can
change. The relay must never give a worker more than its owner could see or do in Slack.

The relay host is trusted with what passes through it: every Slack message it routes, and, with the
private-value form on, values people type into that form (in memory, briefly; see "Private values").

Workers don't trust the relay with their disk or their owner:

- **Paths:** a Slack file id must look like one (`F` then capitals and digits) and a private
  value's id like the relay's UUID before either becomes part of a file name, and the finished path
  must stay inside its folder (`src/shared/safe-path.ts`). Anything else is logged and not written.
- **Owner pin:** the worker saves its owner's Slack ID next to its key (`owner`, mode 600) at the
  first hello after pairing, and stops on a later hello that names someone else (see "Keys and
  connections").

This doesn't stop a relay from sending forged requests for the real owner: whoever runs the relay
host (and its tunnel) is still trusted with that.

## Personal details (PII)

Always on in relay mode, with no switch (`src/relay/redact.ts`).

- **What's masked:** email addresses, phone numbers, payment card numbers (Luhn-checked), Aadhaar
  numbers (Verhoeff-checked) and PAN numbers become `[email]`, `[phone]`, `[card]`, `[aadhaar]`
  and `[pan]`. Phone numbers masked:
  - `+` and 10 to 15 digits, with single spaces or dashes between them (`+44 20 7946 0958`,
    `+14155550100`), or 8 to 15 digits with a part in brackets (`+1 (415) 555-0100`,
    `+44 (0)20 7946 0958`).
  - North American numbers with brackets, dashes or dots (`(415) 555-0100`, `415-555-0100`,
    `415.555.0100`, `+1 415.555.0100`).
  - Indian mobiles (`9876543210`, `98765 43210`, `09876543210`, `91 98765 43210`).

  Not covered: other local formats (`020 7946 0958`), `415 555 0100` with spaces only, `+`
  numbers with dots (`+44.20.7946.0958`) and `+` numbers under 10 digits without brackets.
  Checksums and these shapes keep ordinary numbers (order IDs, builds, timestamps, versions,
  Slack `ts` values, Jira keys, git SHAs) intact, and a timestamp written as one run of digits is
  never taken for a card.
- **Where:** in every request sent to a worker, in everything a worker reads through the relay
  (`conversations.history`, `conversations.replies`, `conversations.info`, pasted links), and in
  everything it posts (`chat.postMessage`, `chat.update`). File names, titles and previews in
  messages are masked too. `users.info` is cut to name and bot flag, so profile emails and phone
  numbers never leave the relay.
- **Files:** `/files/:id` masks Slack snippets and text files before the worker gets them (text
  means a Slack snippet, a `txt`, `md`, `csv`, `tsv`, `json`, `log`, `yaml`, `xml` or `html` name,
  or a text content type). `/upload` masks a file's name and title always, and its contents
  whenever they're text, judged by the bytes alone: valid UTF-8 with no NUL byte, whatever the file
  is called (the worker sends every upload as `application/octet-stream`, so a name like `dump` or
  `x.sql` can't skip it). Text that isn't UTF-8 is left as it is.
- **Not covered:** binary files (images, PDFs, videos) pass through as they are, and files the worker
  attaches to Jira don't go through the relay.
- **Tokens and keys, going out** (`src/shared/secrets.ts`): in what a worker posts (text, footer,
  buttons and their link URLs, a private-value ask's label) and uploads (name, title, text
  contents), GitHub, Slack, Anthropic and OpenAI tokens, AWS key IDs and private key blocks become
  `[token]`. Not on the way in: a token someone pastes reaches the agent. The worker's own relay
  key has no shape to match, so the worker masks it in every string of every call it sends the
  relay, and in an upload's name and title, and refuses to upload a file that holds it; it does
  the same for Jira comments and attachments and GitHub replies.
- **Links:** a widget button's URL and a footer link's target are masked like message text too
  (`?e=[email]`), so a harmless label can't hide personal details. Ordinary links (Slack
  permalinks, PRs, runs, tickets) aren't changed by it.
- **When the agent needs a real value:** see "Private values" below.

## Private values

An agent sometimes needs a real value: an API key, a password, a customer's actual email. Two ways,
picked by what the relay offers (it says so in `hello`):

- **Slack form** (on by default, needs interactivity on). Experimental.
  1. The agent ends its turn with `"secret": {"label": "…"}` in its result block.
  2. The worker asks the relay (`relay.askSecret`), which posts *"I need a private detail: Stripe
     test key"* with an **Enter it privately** button in the thread. The label is masked like any
     other text.
  3. Only the requester can open the form or submit it; anyone else is told privately it isn't theirs.
  4. On submit the relay **seals** the value to the requester's worker (X25519 + AES-256-GCM, a new
     key pair each time the worker starts, bound to the owner and request) and sends it at once.
     It is never stored, queued, logged or put in the form's metadata. If the worker isn't connected,
     the form shows an error and nothing is kept. Only the machine that asked gets it: if another
     machine was paired with the owner since, nothing is sent and the ask is closed.
  5. The worker opens it, saves it to `<workspace>/.cookiebot/secrets/<id>.txt` (mode 600, deleted
     after a day) and confirms at once; the ask then shows "received privately". If the worker
     can't save it, the button comes back. After confirming, the worker tells the agent the file
     path, never the value; if that fails, it says so in the thread.
  6. Limit: 3000 characters (Slack's). Longer values use T3's card.
- **T3 card** (no form, or long values): the agent calls T3's `request_secret`. The value
  goes from the owner to their own machine and never touches Slack or the relay. Slack tags the
  owner with the card's label and a link to the T3 thread (which opens on the phone app too). T3
  doesn't count these cards as pending requests, so the worker spots them in the activity log.

**Who sees a value typed into the Slack form:** Slack (it's Slack's form), and the relay host's
memory for a moment, in plain text. The tunnel (Cloudflare, for example) and anything after the relay see only
ciphertext. Prefer the T3 card for anything that must never leave the owner's own machine.

## Widgets

Buttons, menus and forms on the bot's messages, the Home tab, and the private prompt for a pasted Jira
link (`src/slack/widgets.ts`). On by default (`widgets` in hello); they need interactivity on, and the
Home tab needs `home_tab_enabled` and the `app_home_opened` event (both in `slack-manifest.yaml`).

- **A worker never sends blocks.** It sends `widget` on `chat.postMessage` / `chat.update`: buttons,
  one menu and links from a fixed set of actions (`WIDGET_ACTIONS`), each with its own `ref`. The
  relay checks it (`cleanWidget`: known actions, a plain `ref`, https links, text cut to Slack's
  limits and masked like messages) and renders the blocks itself. An edit without `widget` removes
  the buttons.
- **Each control carries a random token**, and nothing else. The relay keeps the token's owner,
  action, `ref`, and any form or menu options, in memory and in relay.db (`widget_tokens`). On a click it checks the token is live (14
  days) and that the clicker is the owner. It opens the form if there is one, then sends the worker
  `{type: "action", event: {action, ref, value?, values?, channel?, ts?}}`. A menu accepts only the
  options it was shown with. Form values are masked like messages. A form can be sent again if the
  worker was offline; the worker refuses a second sign-off or answer itself.
- **Tokens of an older render** (a message edited with new buttons, or the Home tab published again)
  stay live, so a form opened from it can still be sent. The relay keeps up to 20,000 tokens; when
  it's full, those older renders' tokens go first, and only then the oldest tokens still on screen.
- **A relay restart** doesn't end them: the relay loads the live tokens from relay.db. Revoking or
  unpairing someone deletes theirs at once; any are deleted after 14 days. An expired button says
  so, and typed replies still work.
- **Who uses them:** Jira (`jira_*` actions), GitHub's PR card and pings (`gh_pause`, `gh_resume`,
  `gh_rerun`, `gh_ready`, `gh_retry`, with ref `gh:<request id>:<PR number>`), the ⏳ status line
  of a queued or running request (`run_stop`, ref `run:<request id>:<turn>`, which asks first and
  does what replying `stop` does; plus an **Open in T3** link), and a failure message (`run_retry`,
  ref `retry:<request id>:<turn>`, the same as replying `retry`). `<turn>` is how many turns the
  conversation had finished when the button was made: a Stop or Retry left over from an earlier turn
  says so and does nothing, rather than stopping or replaying newer work. (A `run:<request id>` from
  before this counts as the current turn.) A new team skills release's DM has Install update
  (`skills_install`, ref `skills:<version>`: only that version is installed). A request whose turn
  ended waiting for its owner gets a notice that tags them, with ✍️ Answer (`run_answer`, ref
  `answer:<request id>:<turn>`, a form of the agent's questions whose values go to the agent as a
  follow-up) and ✅ Done (`run_done`, ref `done:<request id>:<turn>`, asks first, closes the
  request); not for Jira jobs, nor a GitHub `/cook` turn that posts its own Answer form. Each
  follow-up the agent names in its result block (`followUps`) gets File an issue / File a Jira
  ticket / Dismiss (`run_followup`, ref `fu:<request id>:<turn>:<n>:issue|jira|dismiss`): filing
  asks the agent to file its own follow-up, named by its title (the agent's words; numbers repeat
  between turns), outside the side-questions path, and never as the owner's answer to anything.
  Jira jobs get follow-up buttons too (Jira keeps its own answer form). Each
  rewrites its own message to say what happened. The worker routes an action by its name.
- **Home tab:** when the owner opens it, the relay sends the worker `{type: "homeOpened"}`. The worker
  answers with `relay.publishHome {home}` (sections of items with widgets), which the relay
  publishes for that owner only. If the worker is offline, the relay publishes a line saying so.
  It lists all of the owner's work from the last week under **Waiting on you** (a question, or a
  failure with Retry), **Running** (with Stop) and **Recent**: Jira tickets first when Jira is on,
  then Slack conversations and `/cook` requests, each linking to its thread (and its PR). Without
  Jira it shows just those (`src/worker/home.ts`).
- **Link prompts:** a worker sends `relay.watchLinks {site, projects}` (its Jira site and watched
  projects; repeated every 10 minutes, since the relay keeps it in memory). When its owner posts a
  link to one of those tickets in a message not meant for the bot, the relay shows the owner alone a
  private **Build it · Test it · Not now** prompt. This happens once a day per ticket, and is shown
  instead of the follow-up ask. Nothing reaches the worker unless they click. The prompt goes once
  it's answered, except when the worker was offline: then it says so and stays, to click again.

## Slack calls: the allow-list

Workers can only make these calls, each checked against the key's owner (`O`):

| Call | Rule |
| --- | --- |
| `chat.postMessage`, `reactions.add`, file upload | `O` is a member of the conversation |
| `chat.update`, `chat.delete` | The message was posted by this worker (the relay records ts → owner) |
| `conversations.open` | Only with `O` |
| `conversations.history` / `replies` | `O` is a member, the conversation isn't shared with another organisation, and a request sent to `O`'s worker opened it (see "The read window") |
| `conversations.info` / `members`, `chat.getPermalink` | `O` is a member of the conversation |
| `users.info` | Allowed (workspace directory) |
| File download | The file is shared in a conversation `O` is a member of |

**The read window.** A worker reads only the conversation it was called into, and the messages its
owner linked to, the way `src/slack/adapter.ts` reads them. When the relay sends a request to a
worker, it opens (in memory, per owner):

- a request at the top level of a channel or DM: that channel's messages up to the request's last
  message, back 24 hours from its first. A read gets at most 50 messages, `oldest` is moved up to
  the window's start, missing bounds are filled in, and a cursor is dropped (no paging). It also
  opens the thread under each of the request's messages, for a follow-up answered there;
- a request in a thread: that thread, in pages of up to 200;
- each pasted message link (up to 10 per message): that message (`history` with `latest` = its ts,
  one message) and up to 51 replies under it; a link to a reply in a thread: that thread, one page
  of up to 200.

Each grant lasts 30 minutes from when the request was first sent (workers read as they pick a
request up; a resend after a dropped connection opens nothing again, so a spent cap stays spent),
and caps how many messages it reads: 150 for a channel window, 2,400 for a thread (two full reads),
400 for a linked thread and 120 for a linked message. Each read reserves its limit before it's made
(and is corrected to what Slack returned), so reads sent all at once can't overrun the cap; a
`limit` of 0 counts as not given (a full page), since Slack may read it as its default. A person
keeps at most 200 grants; the oldest go first. Past
it, reads are refused (`read_limit`) until another request there opens it again. While the worker
reports a request still going in that conversation (the `runs` message, revision 4), its grants
there stay open for up to a day. A report alone never opens
anything: the relay keeps open only what it sent. Anything else is refused with `no_open_request`.
Workers on older revisions get the same window (they read the same way), just without the extension.
Jira and GitHub jobs, button presses and the Home tab read nothing from Slack, so they need no window.

**Channels shared with another organisation** (Slack Connect). By default the relay doesn't take
requests there: a tag in such a channel, or a message from someone in another Slack team (even in a
DM), gets a private note instead (one for a shared channel, another for a sender from another
Slack workspace or organisation, naming the admin) and nothing reaches a worker; link prompts and follow-up asks are
skipped too. Workers can't read those channels either, even through a pasted link
(`external_channel`). A channel counts as shared when `conversations.info` says `is_ext_shared`,
`is_pending_ext_shared`, or `is_shared` without `is_org_shared` (`sharedOutside` in
`src/relay/policy.ts`); the answer is kept for 10 minutes. When Slack won't say, a tag still goes
through (logged), but reads fail with an error the worker retries. A sender counts as from another
team when the event's `user_team` isn't this workspace's (`auth.test`); not checked against live
Slack yet. On Enterprise Grid with several workspaces that may also catch colleagues from a sibling
workspace. Each refusal is logged (`security request_refused … reason=…`). Files shared in those
channels and posts by a worker aren't refused (see BACKLOG.md). To take requests in shared channels
anyway, set `RELAY_ALLOW_EXTERNAL=on` in the relay's `.env`.

- Every message the bot posts carries the owner's name and Slack member ID ("for Priya Rao
  (U0123ABCD)"), since all replies come from the one bot identity. The name is the real (full) name
  from `users.info`, read again every hour, not the display name. Both can be edited, so the
  member ID is what can't be copied. It's plain text, not a mention, so nobody is notified. The relay
  builds the message blocks itself, with the label at the end of the footer; the worker can't change
  it. The worker's own footer text comes before it, on one line and at most 200 characters, with
  its text, link labels and link targets masked like message text. A part
  that shows "for …" or a member ID is dropped, so it can't pass for a second label, and so is one
  with an invisible character (zero-width space, direction mark) or a letter from a non-Latin
  script (Cyrillic "о" in "fоr"), compared after NFKC (so full-width "ｆｏｒ" counts as "for"). A
  reworded look-alike ("on behalf of …") isn't caught; the real label still comes last.
  Uploads carry the label as their comment, unless the owner's labelled reply or file was posted
  just before them in the same thread (within 10 minutes). A message there in between from any
  person (the owner too) or another app, or another worker's post or file, means the next file is
  labelled again. The one
  exception is the owner's own 1:1 DM with the bot, where only they can see the message, so the
  name is left out (otherwise every short inline bubble would carry it).
- **No broadcasts.** Slack turns a typed `@here`, `@channel` or `@everyone` in a block's text into a
  real broadcast, even inside code (checked 2026-11-30). The relay puts an invisible word joiner
  after the @ in those, and turns `<!here>`-style and user-group tokens into the same plain text,
  in message text, button labels and the private-value ask (`defuseBroadcasts` in
  `src/slack/blocks.ts`). Plain `@group` handles weren't
  checked: the test workspace has no user groups.
- Every call is rebuilt from an explicit list of arguments per method. Nothing else the worker
  sends (`username`, `icon_url`, `blocks`, `as_user`…) is passed on. Buttons come only from a
  `widget` the relay checks and renders itself (see "Widgets").
- `relay.publishHome` publishes only for the worker's own owner; `relay.watchLinks` only sets what
  that owner's own messages are checked for.
- `channel` must be a conversation ID (C/G/D). A user ID would let `chat.postMessage` open a DM
  with anyone, bypassing the `conversations.open` rule.
- File downloads resolve the file through `files.info`, check the owner is in a conversation it's
  shared in, and fetch only from `files.slack.com`.
- Any other method is refused.
- When Slack won't say who's in a channel, the call is refused (fail closed) with Slack's own error,
  or `service_unavailable` if Slack couldn't be reached, rather than `not_in_channel`. The worker
  then tries again later instead of treating it as refused for good. The exception is a channel
  Slack says doesn't exist or the bot isn't in: that's `not_in_channel` (see "Per-owner budget").
- The bot token never leaves the relay. File downloads and uploads go through relay HTTP
  endpoints (`GET /files/:id`, `POST /upload`) instead of the worker calling Slack directly.

## People without a worker

If a DM or an `@<bot>` mention comes from someone with no **connected** worker, the relay replies
once per person per day, as an ephemeral message only they see:

- not set up: "<name> isn't set up for you yet. See <setup guide link>."
- set up but offline: "Your <name> is offline (your machine may be asleep). I'll pass this on if
  it reconnects in the next 2 minutes." It's queued, and dropped after 2 minutes with a second
  notice.

**A worker that stopped and didn't come back** (#110). Jira and GitHub requests are found by the
worker itself, so nobody is told when it's gone. When a worker closes its connection itself (a
stop, not a machine asleep or off the network, which only drops it) and hasn't reconnected 10
minutes later, the relay DMs its owner once for that stop, pointing at `--doctor`, and again
when it's back. Updates and restarts come back well within the 10 minutes. Revoked or unpaired
people aren't told. The mark (`workers.stoppedTold`) is in relay.db, so a restarted relay doesn't
DM again.

## Setup guide: pairing a new person

This is how someone links their worker to their Slack account, without anyone handing out secrets.
The installer runs it as one step.

**With an invite** (the usual way): the admin clicks Allow on the admin page, which allows the
person and DMs them an invite: the one-line install for each OS with a one-use token
(`--invite …`). The installer sends the token when it pairs, and the relay links the new key to the
person the invite was for, with no code. Slack already showed that DM to that person only, which
stands in for them DMing a code back, so there's no Confirm step. A token works once, expires
after 24 hours (`INVITE_TTL_MS`), is stored only as a hash with who issued it, and stops working
once the person pairs (with any of their invites or a code), unpairs or is revoked. A new invite
doesn't cancel an earlier unused one: each stays valid until one of these, or until it expires. To
kill an invite that went to the wrong place or leaked, revoke the person (then allow them again).
A bad token falls back to a code. If the DM fails (Slack's error is shown), the page shows the
invite for the admin to copy and send themselves; that answer is the only place the token appears.
`pnpm relay invite U0123ABCD` does the same from the command line, but always prints the invite for
the admin to send (the command line has no Slack connection). Invites always
carry `--relay` with `RELAY_PUBLIC_URL`, the relay's address for workers, which the relay needs to
start (there's no default relay). With `RELAY_SKILLS=<owner/repo>`, they carry `--skills` too, so the
team's own skills bundle is installed instead of skill-issue. While `RELAY_PUBLIC_URL` is a loopback
address (`127.0.0.1`, `localhost`, `[::1]`), invites work only for a worker on the relay's own
machine; the admin page says so. Set it to the relay's public address before inviting teammates.

**With a code:**

1. **Admin allows them once:** `pnpm relay allow U0123ABCD` (their Slack member ID). This keeps it
   to the people we've invited.
2. **They start their worker.** On first start it generates a random key on their machine and
   keeps it there (`~/.cookiebot/key`, mode 600). It sends only a one-way hash of the key to the
   relay, and gets back a short code, e.g. `4829-1137`.
3. **The worker shows:** "DM @<bot>: `pair 4829-1137`".
4. **They send that DM.** Slack has already confirmed who they are, so the relay checks they're
   allowed, then replies with the machine that asked: its IP address, worker version and when the
   code was made, with **Confirm** and **Cancel** buttons. Nothing is paired yet. The buttons are
   the relay's own (`RELAY_ACTIONS` in `src/slack/widgets.ts`: same tokens as widgets, but a
   worker can't put one on its messages), and only that person's click counts.
5. **They press Confirm.** The relay checks again that they're allowed and the code is still live,
   and links the key's hash to their Slack ID. Cancel kills the code instead; the machine that
   asked gets a new one if it tries again. Codes, and their confirmations, expire after 10 minutes
   and work once. This stops a code someone talked a teammate into DMing from pairing a stranger's
   machine as them without a look. When two people DM the same code, each gets their own
   confirmation: the first Confirm pairs the machine with that person (the other is told someone
   else confirmed it), and one person's Cancel leaves the other's open. Code pairing needs the
   Slack app's interactivity on.
6. **Done.** From then on their worker connects with that key. The key itself never passes through
   Slack or through anyone else.

To revoke: the admin clicks Revoke on the admin page or runs `pnpm relay revoke U0123ABCD`, or the
person DMs `unpair`. The relay's own admin (`RELAY_ADMIN_SLACK_ID`) can't be revoked: change that
setting instead. Pairing again
replaces the old key. Pairing by code, unpairing a paired machine and revoking all cancel the person's open invite (unpairing someone with no machine paired changes nothing; `uninvite` or Cancel invite takes an invite back).

**Telling people what happened to their machine.** The bot DMs the person:

- when a pairing (by code or invite) replaces a key they had paired before, whether or not that
  machine is online: which way, the new machine's IP address and when, and "if this wasn't you,
  tell the admin and DM `unpair`". Every time. "Replaced" is read from the database before the
  new key is linked, not from who's connected.
- when another connection with the same key takes over from a different IP address (a copied key
  file, say), with both addresses. At most once a day per new address, and only when the old
  connection was still alive (it answered the relay's close): a laptop that changed network
  reconnects from a new address before the relay notices its old connection died, which is only
  audited. From the same address it's the same machine reconnecting (after sleep, say), which is
  only logged.
- when their worker connects speaking an older protocol revision than the relay: it still works,
  but misses newer features and will be refused once the relay stops accepting that revision. Once
  per revision (recorded in `relay.db`'s `workers` row, so a restart doesn't repeat it), not per
  release, which would be too often.
- when the relay closes their worker for good: 4004 (too old: run the install command from the
  invite again to update), and 4003 from an admin revoke or a revoke from the command line
  (noticed at the relay's next ping, within 30 s, or the worker's next message, whichever comes
  first). At most once a day per reason. Their own `unpair`
  already gets a reply, and a re-pair gets the "replaced" DM above.

The IP address is Cloudflare's `CF-Connecting-IP` when it's a plain IP address, else the socket's
own address. Without Cloudflare in front, anyone can set that header, so treat it as a hint.

## Admin commands

`pnpm relay <command>` in these docs is the form for a relay run from a checkout. For a relay the
installer set up (`--own-relay`), use the form its summary prints instead, which names the relay's
settings file:

```sh
RELAY_ENV_FILE="$HOME/.cookiebot-relay/.env" node ~/.cookiebot/app/src/relay/main.ts <command>
```

On Windows: `$env:RELAY_ENV_FILE="$env:USERPROFILE\.cookiebot-relay\.env"; & node "$env:USERPROFILE\.cookiebot\app\src\relay\main.ts" <command>`.
`help` lists them all, with the database they use.

| Command | What it does |
| --- | --- |
| `start` | Runs the relay |
| `status` | Asks the relay on this machine (`127.0.0.1:RELAY_PORT`, its `/ready`) whether it's up and ready |
| `allow <U…>` | Lets someone pair a worker with a code |
| `invite <U…>` | Allows someone and prints an invite for the admin to DM them (pairs with no code) |
| `revoke <U…> [--yes]` | Removes someone and their paired machine |
| `unpair <U…> [--yes]` | Unpairs someone's machine (and cancels their open invites), keeping them on the list; a new invite pairs them again |
| `uninvite <U…>` | Cancels someone's open invites, keeping them on the list and any machine they paired |
| `list [--json]` | Who's allowed, paired and online, and what's paused (`--json` adds when each was added and paired) |
| `audit [n] [--json]` | The latest n admin changes (default 50, at most 1000), times in UTC |
| `events [n] [--kind k] [--request <id>] [--json]` | The latest n events (default 50, at most 1000), times in UTC; see "Request outcomes and events" below |
| `pause <C…\|all> [reason] [--for 30m\|1h\|2d] [--yes]` | Refuses new Slack requests in a channel, or everywhere (the sender is told to try again later); with `--for`, until then |
| `resume <C…\|all>` | Lets new requests through again |
| `backup` | Copies `relay.db` into the backup folder now |
| `help` | The list above |

- Member and channel IDs can be pasted as mentions or Slack links.
- Arguments are checked before anything is opened. A missing database is refused, not created:
  `No relay database at <path>. Start the relay once, or set RELAY_DB.` (`backup` says the same
  in its own words.)
- In a terminal, `revoke`, `unpair` and `pause all` ask first; `--yes` skips the question. From a
  script (no terminal) they go ahead.
- A flag with a value takes it after a space or an `=`: `--for 1h`, `--kind=security`.
- Changes print which database they used, are logged as security lines to stderr, and show in the
  audit log as by `admin`.
- `status` prints `up on 127.0.0.1:8787 · v… · ready` (or `not ready (slack not working)`), and
  exits 1 only when nothing answers like a relay. `status --json` prints
  `{ up, ready, version, commit?, checks?, error? }` instead, with the same exit codes.

**`list`** shows everyone allowed, one line each:

- `not paired`, or `paired · never connected to this relay`;
- `online since 3 min ago · v0.28.0`;
- `online? relay hasn't heard from it since 5 min ago (is the relay running?)`: `relay.db` says
  the worker is online, but the relay, which pings each worker every 30 s and records the answer,
  hasn't heard from it for two pings. Usually the relay has stopped; check with `status`;
- `offline · last seen 2 h ago (the connection dropped (network or sleep)) · v0.27.0`.

Then one line per pause: `paused: C0123ABCD (noisy channel) since 5 min ago, until
2026-01-01 10:00 UTC` (`everywhere` for `all`; no `until` when it holds until resumed).

The running relay records each worker's connection in `relay.db` (the `workers` table: online,
since, last pong, version, protocol, why it closed). Close reasons: the worker stopped, the
connection dropped, stopped answering pings, replaced by a newer connection, key revoked, unpaired
by its owner, a different machine was paired, the relay restarted, the relay stopped. It answers "is the relay down,
or just my machine?" without reading anyone's logs. Workers send their version in the
`x-worker-version` header; older ones send none and show without it. `list --json` gives the same
rows with times as ISO strings and a `stale` flag (the `online?` case), plus the pauses.

**`audit`** lists the latest admin changes, newest first: `allow` and `revoke` (by `admin`, the
command line, or `admin page`), `invite`, `invite_cancelled` (with how many), `pair` (by the person
for a code, by whoever issued the invite for an invite; `invite` for invites made before issuers
were recorded), `unpair` (by the person, from their DM, or by the admin), `replaced` (another IP
address connected with someone's key, by `same key`), `pause` (its note has the reason and, for a
timed one, its end), `resume` (by `expired` when a timed pause ran out), `drop` (a waiting request
dropped from the admin page), `backup` and `logout_others` (other page sessions signed out, with
how many). It records
who, what and when, plus a short note (a pause's reason; a drop's request ID; for a pair, how, the
machine's IP address, and "replaced the machine paired before"). Never a key, a code or message
text. `audit --json` gives the rows with ISO times.

**`unpair`** is for a lost or replaced laptop: the machine's key, run reports and open invites go,
requests waiting for that worker are dropped (their senders aren't told), and a running relay closes its worker within 30 s (the person is DMed that their pairing was
removed), but the person stays on the list, so `invite` pairs them again. The command works on the
database only, so it differs from **Unpair** on the admin page in two ways: a person whose worker is
offline isn't DMed (the page DMs them), and a running relay drops their waiting requests at its next
check, within 10 s, not at once. `revoke` from the command line is the same. **`uninvite`** takes back
an invite sent to the wrong place: the person and any machine they paired stay.

**`events`** reads the same `events` table the page shows (see "Request outcomes and events"
below), newest first: `--kind` (`request`, `security`, `rate_limit`, `relay`) and `--request <id>`
filter before the limit, so `events --request <id>` gives one request's whole trail. `--json` gives
the rows with ISO times.

**`pause`** holds back new Slack requests in a channel, or everywhere with `all`. Only Slack
messages are held: a request there is refused, not queued, and the sender gets a private note that
requests are paused (with the reason), so nothing reaches their worker; they try again after a
`resume`. Runs already going carry on, and a lone `stop` still goes through. Buttons (a link
prompt's Build it, widgets) aren't held back, and neither are Jira or GitHub jobs, which workers
pick up themselves. Pausing a channel that's already paused updates the reason and the end.
`--for 30m`, `1h`, `2d` (or a number of minutes; 1 minute to 7 days) ends it by itself: the
sender's note says until when, and the relay's sweep (every 10 s) removes it and audits a `resume`
by `expired`. Without `--for` it holds until resumed. **`resume`** undoes it, and says when a pause
on everything still holds the channel back. No pairing, allow-list entry
or run is touched, so it's safe to use while sorting out a noisy channel.

## Admin page

The relay serves a page for all of the above, with allow (and a new invite from a person's row),
cancel invites, unpair, revoke, pause (for a while or until resumed), resume, drop, back up now and
sign out other sessions.

**Quick start**, on the relay's machine:

1. Set `RELAY_ADMIN_PASSWORD` in the relay's `.env`: at least 12 characters, in quotes if it has a
   `#` (else the rest reads as a comment). Use single quotes if it has a `"` or a `\`: inside double
   quotes a `\"` ends the value and `\n` becomes a new line. A single-quoted value can't contain a
   `'`. An `--own-relay` install writes a random one.
2. Restart the relay. Without a usable password the page stays off and the relay logs why.
3. Open `http://127.0.0.1:8788` and sign in.

The port is `RELAY_ADMIN_PORT` (8788; `0` turns the page off). The page has its own port and
listens on `127.0.0.1` only, so the tunnel never reaches it.

**From another device.** Either serve it on your tailnet and list that host name in
`RELAY_ADMIN_HOSTS` (commas between several):

```bash
tailscale serve --bg --https=8446 http://127.0.0.1:8788    # tailnet only, not public
# .env: RELAY_ADMIN_HOSTS=machine.tailnet.ts.net:8446
```

The name must match the browser's `Host` exactly: with its port, except on 443, where it's listed
bare (`RELAY_ADMIN_HOSTS=machine.tailnet.ts.net` for `tailscale serve --bg --https=443 …`). A
wrong host gets a plain-text 421 saying how to add it to `RELAY_ADMIN_HOSTS`. It doesn't list the
host names the page answers to, since a DNS-rebinding page could read them. The relay's log has
them (`admin page on http://127.0.0.1:8788 and https://…` at start), and it logs the refused host
(`admin_wrong_host`). Or, on a server, use
an SSH tunnel with the same port on both ends (`ssh -L 8788:127.0.0.1:8788 <server>`), then open
`http://127.0.0.1:8788`: the page answers only to its own port. Never list the tunnel's public host
name in `RELAY_ADMIN_HOSTS`; that would put the page on the internet.

**Signing in.** Signing in gives a random session cookie (HttpOnly, SameSite=Strict; `Secure`
through a host in `RELAY_ADMIN_HOSTS`), kept in memory for 12 hours, so a restart signs you out.
The cookie is named for the page's own port, `relay_admin_8788` (through a host in
`RELAY_ADMIN_HOSTS`, `__Host-relay_admin_8788`, which the browser only accepts with `Secure`, path
`/` and no domain), so a second relay's page on the same machine (a dev copy next to the live one)
keeps its own session in the same browser. The page's state carries how many sessions are signed
in, and its `logout_others` action ends all but yours (audited as `logout_others` with the count,
never where they were).

- **Per address:** after 5 wrong passwords from one address, sign-in from there is locked for a
  minute. Each later lock on that address lasts twice as long as the one before, up to 15 minutes.
  The right password doesn't lift a lock: wait for it to end. A sign-in that works after that
  resets the address's count and its doubling. Wrong tries are forgotten after 15 quiet minutes,
  and the doubling after a quiet day.
- **Everyone:** after 20 wrong passwords from all addresses together, except tries straight from
  the relay's machine, sign-in is locked for everyone but that machine for a minute, doubling the
  same way (up to 15 minutes, forgotten after a quiet day). A try is straight from the machine
  when it's to `127.0.0.1` or `localhost`, from a loopback address, and carries none of the headers
  a proxy adds (`X-Forwarded-For`, `X-Forwarded-Host`, `Forwarded`, `Tailscale-…`). Those tries
  neither count toward the lock for everyone nor wait for it, so guesses from elsewhere can't lock
  the admin out of the relay's own machine. A proxy that passes on a local `Host` still counts if
  it adds one of those headers. One that adds none and keeps the local `Host` (`ssh -L`, socat, a
  TCP-mode tunnel) can't be told from the machine itself: its tries skip the lock for everyone, and
  only the shared `127.0.0.1` count below limits them.
- A wrong password says how many tries are left from your address and how long its next lock
  would be; it never says how close the lock for everyone is.
- Each try is counted the moment it arrives, so tries sent all at once can't get past the limit.

The address is the connection's. Through a proxy on the relay's machine (any sign-in that isn't
straight from it, as above), it's the last address in `X-Forwarded-For`, if the proxy sets one (not
checked for `tailscale serve`); the header is ignored on a connection from another machine. Through
an SSH tunnel, and on the relay's own machine, every sign-in that carries no proxy header comes from
`127.0.0.1`, so they share one count: guessing from anything local can keep the admin locked out
there, for up to 15 minutes at a time. The admin commands still work then. A local caller can also
add a made-up `X-Forwarded-For` to each try and get a fresh count of 5 every time. Those tries count
toward the lock for everyone, so they can lock out everyone who signs in through a proxy, for up to
15 minutes at a time. The lock for everyone still caps how fast anyone can guess, and the relay's
own machine is never locked out by it.

**Shell access is admin access.** The admin commands (`allow`, `invite`, `revoke`, `pause`,
`backup` …) open `relay.db` directly and ask for no password. Anyone who can run commands as the
relay's user on its host is an admin, whatever the page's password.

**What it shows.** The page reads the relay's state every 5 seconds while its tab is visible (5
seconds after the last read finished), at once when the tab is shown again, and once a minute while
it's hidden, so the tab's title can show how many things need you (`(3) Relay admin`). It's one
scroll in the order an admin asks: what needs me, who it affects, what happened, how the relay is.
The bar at the top has the relay's version (and git commit, when its folder is a git clone),
protocol and uptime, links to Now, People, Activity and Relay, and, with other admin page sessions
signed in, how many, with **Sign out other sessions** (audited as `logout_others` with the count,
never where they were).

- **Now:** a heading that says how many things need you (`6 things need you`), or `Nothing needs
  you` with one line on what that rests on (Slack, the database, workers, live requests, the newest
  backup). Under it, the queue, most urgent first, each with its fix, its evidence or where to look:
  - Slack disconnected or a second relay taking its messages, the database not answering, a warning
    from the relay: **Show the log** opens its latest lines in place.
  - A setting that needs fixing (a `RELAY_ADMIN_HOSTS` entry that is the public address, below), and
    invites that only work on this machine: **Show the settings** opens just the rows it names, with
    the restart command.
  - A revoked worker still connected: **Close it now**.
  - Backups failing or out of date: **Back up now**, and how to restore one.
  - A worker offline with requests waiting for it or on hold on its machine: one item for the lot,
    with the time to the first drop and **Go to <name>**.
  - The admin's own request that needs input: **Open in Slack** when its worker gave the thread's
    link, else its row. A teammate's is theirs to answer: it's a smaller thing on their lane, so
    with many people the queue isn't buried in requests waiting for someone else.
  Smaller things aren't counted (in the heading or the tab's title): they're marked where they
  belong, and the line under the heading says where. Slack throttling the relay, or a method at 80%
  or more of its tier's limit in the last minute, are in the rail's facts about the relay. A request
  not acknowledged for 5 minutes, a new machine paired in place of the old one, a run that failed
  in the last hour, and a request waiting for its owner's reply are on that person's lane. Each lane
  shows up to 30 of the person's requests, live ones first, so one busy person can't push anyone
  else's off the page. A pause isn't counted either, but `Nothing needs you`
  always says when one is on.
- **The rail** beside Now (under it on a narrow screen):
  - **In effect:** what the admin switched on that's still on, each with its undo: pauses with
    **Resume**, and open invites with **Cancel invite**. **Pause requests** opens the pause form
    (until resumed, or for 30 minutes to a day; see `pause` above). A pause stops new Slack requests
    only. The sender of a refused request is told it wasn't passed on and to try again later (and
    until when, for a timed pause). Their notice includes the pause's reason, with personal details
    masked as in anything else the relay posts. A channel's row says when the pause everywhere covers
    it too.
  - **The relay:** one line each for Slack, the database, workers (with machines showing a pairing
    code), backups, Slack quota, settings and the log, each linking to where it's shown in full.
- **People:** a lane per person, with a line of their stages (allowed, invited, paired, online), a
  sentence on their machine, what's marked on them (**Behind** when their worker is older than the
  relay's release, **Update needed** when it's too old to report its requests, **Machine changed**
  for a week after they paired a new machine in place of the old one; never its address), and their
  requests: those waiting for their worker (with Drop: the sender is told, and the drop is audited),
  and what their worker reports (protocol 4, below; workers on protocol 3 or older don't report). A
  lane shows what's live or failed in the last hour; the button at its foot opens the person's
  sheet (a modal on a computer, a sheet from the bottom on a phone; its head stays put; on a
  computer their details are on the left and their requests on the right, each scrolling on its own,
  and a click anywhere on a request opens it; on a phone who they are stays at the top, their
  details are under **More**, and their requests scroll under it), which adds the rest of the last day's requests and those the relay gave up on, when each stage was reached, their
  machine (connection, version, drops, Slack calls and budget left), what the audit log recorded
  about them, and **Unpair** (removes their machine, keeps them on the list) and **Revoke** (removes
  them and closes their worker at once), each saying what it would stop. A request's ID opens its
  route: the Slack message, the relay, the worker and the run, drawing only what the state vouches
  for. A run whose worker named it when acknowledging a request (`accepted run=`, below) shows the
  relay's steps; one it didn't name shows only the worker's part, and says so. Reports not updated
  for a day are deleted, unless their worker is connected. Allow someone (which DMs them an invite,
  see "With an invite" above); someone not paired has **Send new invite** (an earlier unused invite
  still works) and **Cancel invite** on their lane. Unpair and revoke DM anyone who had a machine
  paired, connected or not, and the page says whether Slack took the DM; someone only allowed or
  invited isn't DMed. The relay's own admin can't be revoked. A worker still connected after a
  revoke from the command line shows until the relay closes it (at its next ping, within 30 s), and
  someone off the list whose requests are still reported keeps a lane for them.
- **Activity:** request outcomes, admin changes (the audit log, the latest 100), security lines,
  Slack 429s and the relay's own starts and Slack socket drops in one list, newest first, with chips
  to show or hide Requests, Admin and Security and limits, and how far back each goes. A request
  opens into every step the relay took for it, and the worker's run when the worker named one (a
  link to the run opens its person's lane). Channels are IDs, except a DM with the bot, shown as `DM
  with <name>` from the relay's own record of DMs (no other channel names are looked up).
- **Relay:**
  - **Backups:** how they stand, the next step when there's one, and **Back up now**, which does what
    `pnpm relay backup` does. It makes at most one backup a minute, since each one pushes the oldest
    out past `RELAY_BACKUP_KEEP`. It's audited as `backup` with the file's name. A failing or
    out-of-date backup also offers it on its queue item.
  - **Slack quota** (folded): whether the reads or posts client is paused and for how long; the top
    callers by worker calls in the last 10 minutes, with the calls their own budget refused in the
    last hour (see "Per-owner budget" under "Rate limits") and their emptiest budget now (`2 of 40
    read`, or Full); calls in the last minute per method, with a bar against Slack's documented limit
    for its tier (approximate; a method with no tier, like `chat.postMessage`, gets no bar); and how
    many status-line edits were merged (Slack calls saved), sent after waiting, or are waiting now.
    It's in memory: a restart starts it again. The 429s themselves are in Activity.
  - **Settings** (folded), from `.env`, read by one parser (`src/relay/settings.ts`) that the relay
    itself runs with, so each row is the value in effect, where it came from (the `.env` or the
    default) and, for a value that couldn't be used, what's wrong and what's used instead (it's
    logged at start too). Tokens and the password show only as set or missing; paths in the home
    folder, the `.env` file's included, start with `~`. A `RELAY_ADMIN_HOSTS` entry that is
    `RELAY_PUBLIC_URL`'s own host and port is flagged here and in the queue, and logged at start
    (it would put the page wherever the public address reaches). Under the warnings, the command that
    restarts the relay so a changed `.env` takes effect: `launchctl kickstart -k
    gui/$(id -u)/com.cookiebot.relay` (macOS), `systemctl --user restart cookiebot-relay.service`
    (Linux), `schtasks /End` then `/Run /TN cookiebot-relay` (Windows) for an installer-made relay,
    else `pnpm relay start` after stopping the one running. A relay run by hand under a service of
    its own name (HOSTING.md, a server that only runs the relay) is restarted through that service;
    the page says so under the command.
  - **Relay log** (folded): its latest 200 lines.

A link into a folded part (a link to `#settings`, a fact in the rail) opens it. While the relay
can't be reached, the page keeps the last data with a banner saying how old it is, says its heading
in the past (`6 things needed you at 09:59:20`), greys the queue's colours, turns the buttons that
change something off (those that only open something keep working), drops the count from the tab's
title and shows `Offline 2 min` in the bar. A page that never got an answer says `Can't reach the
relay yet`. On a phone it's one column (the queue, the rail, People, Activity, Relay), with tables as
labelled cards.

The log lines, audit notes and event details the page is sent have no network addresses. A security
line's `ip=`, `previous_ip=` and `from=` fields are dropped, any other IPv4 or IPv6 address becomes
`[address]`, and personal details (emails, phone numbers …) are masked as in Slack text. Paths in
the home folder start with `~` there too, and in a failed backup's error. The rest of the page is
shown as it is: names and member IDs and the settings (`RELAY_ADMIN_HOSTS`, `RELAY_PUBLIC_URL`). The
log file itself keeps everything, for working out a lockout.

**Settings stay read-only on the page.** A page action may only do what allow, revoke, unpair,
cancel invites, pause, resume, drop, backup and signing out sessions already do. These keys never become page actions: the Slack tokens, the
admin password, `RELAY_ADMIN_HOSTS` and the ports, `RELAY_DB`, `RELAY_BACKUP_DIR`, and what goes
into the invite's install line (`RELAY_PUBLIC_URL`, `RELAY_SCRIPT_BASE`, `RELAY_SKILLS`). A stolen
session could use any of them to widen who reaches the relay, or to ship code to teammates through
the install line. Change them in `.env` and restart. The rule is also in the comment above
`ACTIONS` in `src/relay/admin.ts`.

The state the page reads (`GET /api/state`) also carries open invites (who for, when each expires,
who issued it; never the token), each worker's recent disconnections, the latest request outcomes
and security events, how backups stand (below), whose DM each DM channel it shows is (from the
relay's own record of DMs with the bot; no other channel names), the session count, and the
thresholds the page's copy uses (`limits`: an unacknowledged request needs a look after 5 minutes,
failed runs for an hour, a Slack method at 80% of its tier). People named only in events (a
stranger refused in a security line) get a name only if the relay already knew it: the page never
makes the relay look anyone up for them. Each top caller in the quota carries their emptiest budget
(tokens left of its capacity; none means every budget is full).

**Request outcomes and events.** The relay keeps a short history in `relay.db`'s `events` table,
so it survives a restart. Member IDs, channel IDs, request IDs, outcomes and times; never message
text, and no network addresses (those stay in the log). The newest 50,000 rows are kept (pruned
every 10 s), two or three per request, so about ten days at 50 people sending ~40 requests a day
each, and longer with fewer; the page reads the latest 200, and `pnpm relay events
--request <id>` finds an older request's steps.

- **Request outcomes**, one per step: `delivered`, `queued` (the worker is offline), `not_set_up`,
  `paused`, `expired` (waited 2 minutes), `dropped_unacked` (sent 5 times without an
  acknowledgement), `dropped_by_admin`, `dropped_revoked`, `dropped_shutdown` (the relay stopped
  while it waited, or before the worker acknowledged it). Each is logged too: `request
  outcome=delivered user=U0123ABCD channel=C0123ABCD id=<request id>`.
- **Security lines** the relay can be held to: refused pairings by people on the list, pairing
  steps, replaced connections, a revoked key used, admin page sign-ins and locks for everyone, and
  Slack's connection count. Lines anyone can cause without being allowed are only logged, so they
  can't push the rest out: `worker_refused`, `invite_refused`, `pairing_limited`,
  `request_refused` (from another organisation), `pair_refused` from someone not on the list,
  `admin_login_refused`, a lock on one address and `admin_wrong_host`. In the same way,
  `not_set_up` is kept once a day per person (with its notice) but logged every time. Audited
  changes are in the audit log, not here.
- **Slack 429s:** `client=posts method=chat.update retry_sec=30`.
- **Accepted** (a `request` row): `accepted run=<run id>` when a worker's acknowledgement names the
  run the request started or joined (see the `ack` message below), so a delivery can be followed to
  its run. A request that made no run (a lone `stop`, a command) has none, and nor do workers before
  this; a missing row says nothing about the worker's version.
- **The relay itself** (`relay`): `started version=… commit=…` at each start, and
  `slack_disconnected` / `slack_reconnected` when its Slack socket drops and comes back (only real
  changes, never the first connect; a recorded drop always gets its return, and at most one drop a
  minute is recorded, so a flapping socket can't push out the request rows).

**Worker disconnections.** For each person, the relay counts their worker's disconnections in the
last day and keeps the latest 5 with the reason (`worker disconnected for U0123ABCD: <reason>
(code N)` in the log; a connection replaced by a newer one isn't counted). It's in memory: a
restart starts it again.

**Backups.** Whether the daily backup is on, when the newest backup in the folder was made, how
many are kept, and the last failure since the relay started (cleared by a later success).

It shows no message text, since the relay keeps none. Guards beyond the password, as any page in
the admin's browser can send requests to localhost: the Host header must be this port on
127.0.0.1 or localhost, or a host in `RELAY_ADMIN_HOSTS` (against DNS rebinding); changes must be
JSON POSTs with an `x-relay-admin: 1` header from the page's own origin (another site can't send
that header without a CORS preflight, which is never allowed); the page adds text only with
`textContent`, under a CSP that allows only its own script. Changes from the page show in the audit
log as by `admin page`.

**Security log lines.** Every audited change is also logged as one line, e.g. `security revoke
target=U0123ABCD actor="admin page"` (a value with a space is quoted), as are refusals:
`pair_refused` (not allowed, or a bad code), `pairing_limited`, `revoked_key_used`,
`request_refused` (a channel shared with another organisation) and `worker_refused` (protocol too
old). Pairing steps are logged too: `pair_asked` and `pair_cancelled` (with the asking machine's IP
address), and `connection_replaced` each time a connection with the same key takes over (with both
addresses). The admin page logs `admin_login`, `admin_login_refused`, `admin_wrong_host` and
`admin_login_locked`, with where the try came from: `security admin_login_locked from=127.0.0.1
host=127.0.0.1:8788 forSeconds=60`, or `security admin_login_locked scope=everyone forSeconds=60`
for the lock on everyone. The audit table only shows up when someone queries it; a log line can be
alerted on.

**Runs on hold.** When a worker has been offline for 15 minutes (`OFFLINE_HOLD_MS`), the relay edits
the ⏳ line of each of its queued or running requests to say it's on hold until the machine is back,
and removes its buttons. It only edits a line the database says that worker posted. When the
worker reconnects it writes its status lines again on the next poll.

**Changing the page.** `pnpm admin:preview [empty|healthy|degraded] [--port N]` serves the real page
with made-up data (placeholder people, an in-memory database, a fake relay; it reads no `.env`,
database or log) on `127.0.0.1:8790`, with a throwaway password it prints. Open it at
`http://localhost:8790`, so its cookie can't replace the live page's. Page files are read on each
request: edit and reload. The rules any change keeps (files only through `ASSETS`, no inline script
or style, every change an `ACTIONS` entry, text only through `textContent`) are in the header comment
of `src/relay/admin.ts`. A new action also needs its answer in `AdminAnswers` and a row in the guard
test's table (`test/admin-server.test.ts`, "every action"). Section ids are a contract between
`admin.html`, `admin.js` and the nav links: `test/admin-page.test.ts` checks they match.

## Backups

`relay.db` is the only record of who's allowed, each worker's key hash, the audit log and which
worker posted which message. Losing it sends every teammate back to pairing. So the relay backs it
up itself, once a day: at start and every hour it checks, and copies the database when the newest
backup is a day old (a relay that restarts often still makes one a day). `pnpm relay backup`, or
**Back up now** on the admin page (at most once a minute; a failed one can be retried at once), makes one now. Either is safe while the
relay runs.

- **Where:** `~/.cookiebot-relay/backups` (`RELAY_BACKUP_DIR`), as `relay-2026-12-04T09-30-00Z.db`
  (UTC). The folder is owner-only, and so is each file. Only the newest 14 are kept
  (`RELAY_BACKUP_KEEP`); other files in the folder are left alone. `RELAY_BACKUP=off` stops the
  daily copy.
- **What:** a whole, consistent database (SQLite's `VACUUM INTO`), including writes still in
  `relay.db-wal`. Copying `relay.db` by hand while the relay runs can miss those, so use the command.
  Backups hold what `relay.db` holds: member IDs and key hashes, no message text (see
  [PRIVACY.md](PRIVACY.md)).
- **Off the host:** a backup on the same disk doesn't survive losing the disk. Copy the folder
  somewhere else on a schedule, e.g. `rsync -a <relay host>:.cookiebot-relay/backups/ <safe place>/`
  from another machine, or point `RELAY_BACKUP_DIR` at a synced folder. An installer-managed relay's
  `--uninstall` deletes `~/.cookiebot-relay`, backups included, unless `RELAY_BACKUP_DIR` is
  elsewhere.
- **Restore:** stop the relay (see [Moving the relay](HOSTING.md#move-the-relay-to-another-host) for how to
  stop a service for good), then:

  ```bash
  cd ~/.cookiebot-relay
  mkdir broken && mv relay.db* broken/             # the old database with its -wal and -shm, kept until the restore checks out
  cp backups/relay-<time>Z.db relay.db && chmod 600 relay.db
  ```

  Start the relay and check `pnpm relay list`. People paired after that backup have to pair again;
  everyone else reconnects on their own.

## Keys and connections

- The relay stores key hashes, allowed Slack IDs and pairing codes in SQLite (`relay.db`).
- A worker connects to `wss://<host>/worker` with `Authorization: Bearer <key>`. A key may have
  **one live connection**; a second one replaces the first.
- The relay's hello message gives the worker the bot user ID and the owner's Slack ID and name.
  In relay mode these replace `auth.test` and the `ADMIN_SLACK_ID` / `ALLOWED_SLACK_USER_IDS`
  settings: the owner is the only person the worker serves.
- The worker pins that owner: the first hello after pairing saves the owner's Slack ID in
  `~/.cookiebot/owner` (next to the key, mode 600). A later hello naming someone else is refused: the
  worker logs both IDs and stops, so the relay can't hand a machine to another person. A hello with
  no valid owner ID is refused too. Pairing on purpose (`--pair`, which the installer runs) replaces
  the pin. Installs from before the pin save it at their next hello.

## Protocol (JSON over one WebSocket)

```
relay → worker  {type:"pairCode", code, expiresAt}          // the key isn't paired yet
relay → worker  {type:"hello", botUserId, botId?, owner:{id,name}, features, protocol}   // botId: revision 6
relay → worker  {type:"request", id, trigger:"dm"|"mention"|"solo", messages:[event…]}   // one closed batch
worker → relay  {type:"ack", id, runId?}                    // the request is saved (or handled); stop holding it. runId: the run it started or joined
worker → relay  {type:"call", id, method, args}             // allow-listed Slack call
relay → worker  {type:"result", id, ok, data | error}
relay → worker  {type:"action", id, event:{action, ref, value?, values?, channel?, ts?}}   // the owner used a widget
relay → worker  {type:"homeOpened"}                         // the owner opened the Home tab
```

- **Pairing needs no separate message:** a connection whose key hash the relay doesn't know gets
  a `pairCode` straight away. That unauthenticated path is rate-limited (5 codes per address per
  10 minutes, read from Cloudflare's `CF-Connecting-IP`; at most 50 live codes).
- **`ack`'s `runId`** (optional, no protocol revision): the worker's run ID (the one its run
  reports carry) when the request started a run or joined one as a follow-up; absent when it made
  none (a lone `stop` or `retry`, a command) and from older workers, which a relay before this
  ignores either way. The relay records it as an `accepted run=<id>` event, once, and only for a
  request it was holding. A missing `runId` doesn't mean an old worker.
- **A run report's `channelName`** (optional, no protocol revision): a channel's name, without
  "#", so the admin page says #name instead of the channel's ID. Sent for channels only, never for
  a DM (whose name would be a person's). The relay keeps it only when it looks like a Slack channel
  name; an older relay drops it.
- **No `event` message.** Threads need an @mention for now, so a mid-run message arrives as a
  normal `request` and the worker sees its thread is running. If thread replies without an @ come
  back (back burner), the relay will need to learn which threads are running.
- **Close codes:** 4001 code expired or its pairing cancelled (a service run reconnects for a new
  one; `--pair` stops there and exits 1, so the installer says pairing failed), 4002
  replaced by a newer connection, 4003 revoked or unpaired (the worker stops), 4004 the worker's
  protocol is too old (the worker stops and says to update it). For 4003 and 4004, and for 4002
  from a different IP address while the old connection was still alive, the relay also DMs the paired person why (see "Telling people what
  happened to their machine").
- **A refused worker** (4002, 4003, 4004, a relay too old for it, or a hello naming someone else)
  logs why and what to do, and exits with code 3, not 0, so its service counts it as failed and
  starts it again (launchd: `KeepAlive` `SuccessfulExit=false`, after `ThrottleInterval` 30 s;
  systemd: `Restart=on-failure`, `RestartSec=30`; Windows: the launcher script runs it again after
  30 s, since the task's `RestartOnFailure` may not count an exit code as a failure; that loop
  hasn't been checked on a real Windows machine yet). So it
  doesn't knock on the relay every 30 s, it saves the refusal in `~/.cookiebot/refused.json`, and
  the next start waits before connecting: 5 minutes, doubling with each refusal in a row to 6 hours
  (`src/worker/refusal.ts`). A refusal a day after the last starts from 5 minutes again; a new
  version doesn't wait (updating fixes 4004), and `--pair` clears the file; a waiting worker looks
  again every 30 s, so either ends the wait. A run that stayed connected for 15 minutes before it
  was refused starts the count again, so refusals hours apart aren't "in a row". `--pair`
  itself exits with 1 and saves nothing. Exceptions:
  - **Replaced twice in a row** (4002 by the same version within a day): another machine is using
    this key. The worker exits 0, which the service leaves stopped, and its log says to stop the
    worker on one of the machines, then run the installer again on the one to keep. Otherwise the two would take turns knocking each other off for
    ever. A first 4002 still exits 3 (it may be this machine reconnecting), and its log no longer
    suggests `--pair`, which would only knock the other machine off again.
  - **Offered a pairing code after a pairing refusal** (unpaired, revoked, or another machine paired
    as this person): the relay no longer knows this key, so the worker exits 0 and stays stopped
    instead of waiting for a code nobody sees, and asking for a new one every few hours. Its log
    says to pair it again with `--pair` and then run the installer again: `--pair` only pairs, and
    the service, which left this run stopped, needs starting again.
  - **`--pair` running on this machine.** `--pair` writes `~/.cookiebot/pairing.json` (again with
    each new code) and removes it when it ends, however it ends. A service start waits while it's
    there and less than 15 minutes old, so it doesn't connect with the same unpaired key and take
    the pairing socket over (the relay gives a live code's key to the newest socket).
- **Protocol revisions** (`PROTOCOL` in `src/shared/protocol.ts`): one integer, separate from the
  release version, since most releases change nothing on the wire. `speaks` is the newest
  revision the code implements, `accepts` the oldest a peer may speak. The worker sends its
  `speaks` in the `x-relay-protocol` header when it connects; the relay sends its own in `hello`.
  Each side refuses a peer below its `accepts`: the relay closes with 4004 before pairing, and the
  worker stops on `hello`. A peer from before revisions sends none and counts as 1. Revision 2
  added the `run_retry` button, `/ready` and `GET /me`; a worker connected to a revision-1 relay
  leaves the Retry button off (that relay would refuse the whole post) and says so once in its log
  (`REVISION` in protocol.ts). Revision 3 added the `gh_answer` button (the ✍️ Answer form for a
  GitHub `/cook` turn's questions); a worker on an older relay leaves that form off, so nothing from
  Slack is copied to GitHub. Revision 4 added the `runs` message: the worker sends its live
  requests and those finished in the last day (state, place and times, no text) on each hello and
  whenever they change; the relay checks every field (`cleanRunReports`) and keeps them for the
  admin page and the on-hold check. An older relay ignores the message. Revision 5 added the
  `skills_install` button (Install update on a new team skills release); a worker on an older relay
  leaves it off and its DM names the command that installs the update instead. Revision 6: the
  relay labels posts "for <real name> (<member ID>)", where older relays wrote "for <display
  name>", and `hello` carries the bot's own `botId`, so a worker knows its posts (which can come
  back without `user`) before it has posted anything. A worker on 5 or older finds its own last
  reply only by the exact old label (with the display name it looked up when it started) or by no
  label, so in `conversations.history` and `conversations.replies` results for it the relay takes
  the label off that worker's own posts (its owner may have renamed themselves since), and puts
  "for <display name>" back on other workers' posts. Only posts the relay recorded as posted by a
  worker are changed; what Slack shows doesn't change. A worker on revision 6 with an
  older relay gets no `botId` and learns the bot ID from its first post, as before. Revision 7
  added `run_answer`, `run_done` and `run_followup` (see "Who uses them"); a worker on an older
  relay leaves the waiting notice and follow-up buttons off. When a change
  needs both sides, bump `speaks`; raise `accepts` only to drop support for older peers. Because
  teammates update their workers at different times, a relay sending something new checks the
  worker's revision first: it keeps each connection's `speaks` (the `x-relay-protocol` header).
- Both sides use the `ws` package (Node's built-in WebSocket client can't send the
  `Authorization` header).

Workers reconnect with backoff (1 s doubling to 30 s, with jitter); a connect that hasn't completed
after 30 s is given up and retried the same way. Pings run every 30 s. The relay
keeps a 2-minute queue per worker, and requests sent but not acknowledged go back in it when a
connection drops (their 2 minutes start then), so a reconnect doesn't lose messages. A request
sent 5 times without being acknowledged is dropped, with the same "wasn't delivered" notice.
A paused channel holds back queued requests too: one queued before the pause is refused when its
worker comes back, with the pause notice (a lone `stop` still goes through).

The queue is in memory. When the relay stops (a restart or deploy), each request still waiting gets
`dropped_shutdown` and a notice: "wasn't delivered" if it was never sent, "may not have been
delivered" if it was sent but not acknowledged (the worker may have saved it). A relay that's killed
(`SIGKILL`, a crash) can't send them: those requests are lost without a notice. From the admin page
you can also drop a request a connected worker hasn't acknowledged; its sender gets the "may not
have been delivered" notice.

- **When a worker acknowledges:** a new request once it's saved (before its agent turn starts),
  anything else once it's handled. So a worker that crashes while picking a request up gets it
  again on its next run. A resend of a request still being picked up is ignored; one already
  picked up is acknowledged at once, even while shutting down and even after a restart (the worker
  keeps the ids of requests it saved or handled in its database for a week).
- **At least once:** a worker that crashes part-way through a follow-up (or a `stop`, `retry`,
  Jira or GitHub command) may handle it again after it restarts.
- **Older relays** start the 2 minutes when the request was first queued, so a request picked up
  for longer than that, then cut off by a dropped connection, gets a false "wasn't delivered"
  notice there (the worker still handles it).
- **Shutting down (or refused):** a worker stops its polls (waiting up to 15 s for one in
  progress), finishes picking up the requests it has taken (up to 75 s), and stops taking new ones,
  which the relay resends to its next run.

## Rate limits

Every worker's calls share one app's Slack quota. Slack limits each method on its own, by tier:
`conversations.history`, `conversations.replies` and `chat.update` are Tier 3 (about 50 a minute).
These figures are from Slack's docs, not measured here; [LOAD-TEST.md](LOAD-TEST.md) measures how
close 50 to 200 workers come to them against a fake Slack that enforces them. Forwarding only the sender's own triggered
messages keeps traffic low. The relay does three things so one person's burst doesn't stop Slack
for everyone (`src/relay/quota.ts`):

- **Two Slack clients.** On a 429, Bolt's client retries, and holds back every call through it for
  the wait Slack asked for. The relay has one client for reads (history, replies, members, info,
  `users.info`, `files.info`, permalinks) and one for everything else (posts, edits, deletes,
  reactions, uploads, forms, the Home tab), picked by method. So someone's agent paging a long
  channel can't pause replies. The log says when a wait starts (which call, which client, how long)
  and when it ends (`logRateLimits` in `src/slack/transport.ts`).
  - A post still needs to know the owner is in the channel. While the reads client is paused, a
    post (or edit, delete, reaction) uses a member list up to 10 minutes old (2 minutes otherwise),
    rather than wait. With no list, or the owner's name not yet known, it's refused as
    `ratelimited`, which a worker tries again later. So during a pause, someone who just left a
    channel can still post there for up to 10 minutes. Reads don't use the older list: they wait.
    The admin page shows a person's member ID while their name can't be looked up.
- **Merged status-line edits.** A `chat.update` with the same buttons as the last edit the relay
  sent to that message, a Stop button among them, is a status-line edit: only its text changes (a
  run's ⏳ timeline). It goes at most once every 30 s per message. Edits in between wait, and a newer one
  replaces the waiting one, so only the latest text is sent. The worker's call is answered `ok` at
  once. Past an overall budget of 40 `chat.update` calls a minute, status-line edits wait even when
  their 30 s are up. Everything else goes at once: the first edit the relay sees for a message, an
  edit with no buttons (a finished run's line), one that adds, removes or changes buttons, and any
  edit without a Stop button, such as a Jira or PR card (their workers record a card as current
  once the edit succeeds, so a failed one has to reach them). When a waiting edit fails as it's
  sent, the relay only logs it, but the next edit to that message goes at once, so its answer
  reaches the worker. Edits
  to one message go one at a time, in order, so an older text can't land after the final one. A
  waiting edit is sent on shutdown, and dropped when its message is deleted, the relay puts the run
  on hold, or its owner is revoked or unpairs.
- **A quota monitor:** the admin page's "Slack quota" section (see "Admin page").

At about 80 people the relay will probably also need to cache history and members; that stays
inside the relay, with no worker changes.

**Per-owner budget** (`src/relay/budget.ts`). So that one machine stuck in a loop can't use up the
team's quota, each owner's worker calls spend tokens from a bucket per kind of call, refilled at a
steady rate:

| Kind | Calls | Burst | Refill |
| --- | --- | --- | --- |
| post | `chat.postMessage`, `relay.askSecret`, `relay.publishHome`, file uploads (`POST /upload`) | 30 | 1 a second |
| edit | `chat.update` / `delete`, `reactions.add`, `conversations.open` / `info` (Slack's Tier 3) | 30 | 42 a minute |
| read | `conversations.history` / `replies` | 40 | 12 a minute |
| other | everything else (`users.info`, file downloads (`GET /files`), …) | 120 | 2 a second |
| lookup | the relay's own check of who's in a conversation it hasn't seen in the last 2 minutes, made for any of the calls above (`conversations.members`, one token a page, or `conversations.info` for a DM) | 20 | 15 a minute |

Without the lookup budget, one worker calling cheap methods on made-up conversation IDs made
several uncharged Slack lookups each, enough to get the reads client paused for everyone. A
lookup over budget refuses the call as `ratelimited` (a file download or upload gets 429). The rest
of a long member list is still read once its first page is allowed, and the owner waits longer for
the next lookup. A conversation Slack says doesn't exist or the bot isn't in (`channel_not_found`,
`not_in_channel`) is remembered as having nobody for 2 minutes, or until someone joins it, so
asking again costs nothing.

The read burst covers a busy pickup (a thread of five pages plus ten pasted links at three reads
each). The edit refill keeps one person under Slack's Tier 3 limit (about 50 a minute) while a few
runs edit their status lines (at most once a poll each). A call over budget is refused with
`ratelimited`, which workers already treat as "try again
later" (a final reply is posted on a later poll); an upload or download over budget gets HTTP 429
with `Retry-After: 1`, and workers try an upload again up to three times (older workers report it
as not uploaded). Refused calls still spend a token. A
`chat.delete` isn't charged: it can only remove a message the owner's worker posted, which was
charged then, and a finished run's status line has to go even when the reply's parts used up the
burst. The relay forgets the post as it deletes it (and remembers it again if Slack didn't delete
it and the message is still there), so a second delete of it is refused as `not_your_message`
without reaching Slack. The running
relay's `rateStats()` gives, per owner and kind, the tokens left and the calls refused in the last
hour. The admin page's "Slack quota" shows each person's refused calls beside their calls, as a total
with the split by kind, e.g. `3 (2 post, 1 read)` (`refusedBy` in `/api/state`), and lists anyone refused in the last
hour even when they aren't a top caller. A call refused by the budget isn't counted among the calls. Buckets
live in memory: a restart fills them up again.

## Config

The relay reads its settings from its `.env` (they win over the shell). Required ones stop
`pnpm relay start` with `Missing <name> in .env` when they're empty.

| Setting | Default | What |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | required | The bot token (`xoxb-…`). Shown on the admin page only as set or missing |
| `SLACK_APP_TOKEN` | required | The app-level token for Socket Mode (`xapp-…`, `connections:write`) |
| `RELAY_ADMIN_SLACK_ID` | required | The admin's member ID: always allowed, named in "ask … to add you", can't be revoked |
| `RELAY_PUBLIC_URL` | required | The relay's address for workers, carried by invites as `--relay`. A loopback address works for this machine only |
| `RELAY_PORT` | 8787 | The worker endpoint, on 127.0.0.1 (the tunnel points here). `status` asks this port |
| `RELAY_ADMIN_PORT` | 8788 | The admin page, on 127.0.0.1; `0` turns it off |
| `RELAY_ADMIN_PASSWORD` | none (page off) | The admin page's password, 12+ characters; quoted if it has a `#`, in single quotes if it has a `"` or `\`. `--own-relay` writes one |
| `RELAY_ADMIN_HOSTS` | none | Host names the page also answers to over HTTPS, commas between; with `:port` unless it's 443 |
| `RELAY_DB` | `~/.cookiebot-relay/relay.db` | The database; the admin commands use it too |
| `RELAY_SKILLS` | none (skill-issue) | A skills repo (`owner/repo`) for invites to install, as `--skills` |
| `RELAY_SCRIPT_BASE` | This project's GitHub repo (`https://raw.githubusercontent.com/<owner>/<repo>/main`) | Where invites fetch `install.sh` / `install.ps1` from |
| `RELAY_GUIDE_URL` | the install guide on GitHub | The setup guide linked in "not set up" notices |
| `RELAY_ALLOW_EXTERNAL` | off | `on` takes requests in channels shared with other organisations |
| `RELAY_BACKUP` | daily | `off` stops the daily backup (`backup` still works) |
| `RELAY_BACKUP_DIR` | `~/.cookiebot-relay/backups` | Where backups go |
| `RELAY_BACKUP_KEEP` | 14 | How many backups are kept |
| `BOT_NAME`, `BOT_HANDLE`, `BOT_DISPLAY_NAME`, `BOT_ICON_URL`, `BOT_EMOJI` | see `.env.example` | How the bot names itself in messages (the handle defaults to the Slack app's bot username) |
| `BRANCH_PREFIX` | the bot's name in lower case (`cookie`) | The folder relayed runs put new branches under (`<prefix>/<type>/<ticket>-<slug>`), given to the agent as `Branch prefix: <prefix>/`; made branch-safe (lower case, spaces as dashes, only `[a-z0-9-]` in each `/` part). Set it on the worker: the worker writes the prompts |
| `BURST_QUIET_MS` | 15000 | Base wait for more messages before a batch closes |

`RELAY_ENV_FILE` names the `.env` to read (default: the checkout's `.env`; the installer's relay
uses `~/.cookiebot-relay/.env`). It's read from the shell, so it can't be set inside a `.env`.

The worker's `~/.cookiebot/.env`: `RELAY_URL`, `AGENT_MODEL` (default Opus 5.5), `WORKER_WORKSPACE`,
`T3_BIN`. No Slack tokens; the key lives in `~/.cookiebot/key`.

New dependency: `ws` (both sides). New Slack scopes: `im:read`, `mpim:read` (membership checks for DMs
and group DMs), so the app must be reinstalled from the updated manifest.

## Platforms

T3 Code publishes Mac, Windows and Linux builds (v0.1.11, 2026-11-20): `.dmg`, `.exe`, `.deb`,
AppImage, and `t3` CLI archives for darwin-arm64, linux-x64/arm64 and win32-x64/arm64. Not yet
tested by us: the `t3 thread start / send / show --json` commands the worker uses, on Windows and
Linux.

The worker runs as a background service: launchd on Mac, systemd (user unit) on Linux, Task
Scheduler on Windows.

From T3 Code's source (`apps/desktop/src/app/DesktopCliShim.ts`): the desktop app writes the CLI
launcher to `~/.t3/bin/t3` on Mac and Linux (including AppImage), and `~/.t3/bin/t3.cmd` on
Windows. It always runs the app's bundled CLI, so Intel Macs get it from the desktop app too. T3's
CI runs its tests on Windows (`windows-tests.yml`) as well as Linux. The worker should look for
`t3.cmd` on Windows and `t3` elsewhere, and the installer should check that `t3 thread` works.

## Build order

Each step kept `pnpm test` and `pnpm typecheck` passing, and standalone mode working (until it was
removed in 0.46.0).

1. ✅ **Worker seam.** `SlackTransport` (`src/slack/transport.ts`): Bolt in standalone mode (since
   removed), the relay socket in relay mode; picked by `RELAY_URL`.
2. ✅ **Simplify the worker.** The trigger rules and fixed prompt above; what's in "Dropped from
   the older bot" removed; the new name in user-facing text (now set in `src/brand.ts`).
3. ✅ **Relay core.** Pairing, keys, hello, routing, the allow-listed calls. Tests cover the
   refusals: a non-member reading history, editing another worker's message, opening a DM with
   someone else, a user ID as a channel, spoofing arguments, a revoked key, an expired or reused
   pairing code, a second connection, an unknown method, a message routed to anyone but its sender.
4. ✅ **File proxy.** Download and upload endpoints, with membership checks.
5. ✅ **Notices.** Not set up / offline, and the reconnect queue.
6. ✅ **Run it.** The relay and the tunnel run as services on the admin's machine (see [HOSTING.md](HOSTING.md)).
   The admin's worker is paired. Still to do: onboard a second person.
7. ✅ **Installer** (`scripts/install.mjs`, [INSTALL.md](INSTALL.md)): checks Node 24+, `gh` and
   T3 Code; reports missing Jira, Notion and AWS CLIs rather than installing them; installs the
   team skills from the latest skill-issue release; asks for the model and workspace folder;
   writes `~/.cookiebot/.env`; runs pairing; and sets up the service (launchd, a systemd user unit,
   or a Windows logon task). Only tested on macOS so far, with fake commands for Linux and Windows.

## Hosting

How to run the relay for a team (the Slack app, a public address through a tunnel, adding
teammates, updates, moving a hand-run relay to a release, and moving to another host) is in
[HOSTING.md](HOSTING.md).

## Anthropic terms (what was checked)

- The team is on Claude Enterprise, under the Commercial Terms. Claude Code's legal page says each
  user signs in with their own account and that a product must not route other people's requests
  through someone's claude.ai login.
- This fits that: each person's requests run in their own T3 Code / Claude Code session, signed
  in with their own seat, on their own machine. The relay only moves Slack messages and never calls
  a model.
- Open question: whether T3 Code drives Claude through the Agent SDK with claude.ai sign-in, and
  whether that changes anything. Worth confirming with Anthropic or the account team before
  rolling out to everyone.

## Back burner

- Acting on thread replies without an @ and without asking: kept out on purpose. Agents can do a
  lot quickly, so an untagged message only gets the follow-up ask (above). Revisit once there's
  more confidence.
- Answering to the bot's name without the @.

## Out of scope for v1

A second relay for failover, a dashboard and relay-side caching. All can be added without
changing workers.
