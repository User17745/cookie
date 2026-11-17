# Cookie 🍪

A Slack bot (tag it as **`@cook`**) that hands teammates' requests to coding agents through
[T3 Code](https://t3.codes) and comes back with answers, or with tested pull requests,
before/after screenshots and walkthrough videos.

```
Slack (DM · group DM · @cook in a channel)
  │  messages sent close together are combined into one request
  ▼
Cookie (this app: Bolt in Socket Mode, runs on your machine)
  │  t3 thread start/send/show --json
  ▼
T3 Code thread (Claude Code, Codex, …) working in COOKIE_WORKSPACE
  │  follows prompts/cookie-mode.md + the workspace's AGENTS.md
  ▼
Reply in the Slack thread: summary, PR link, screenshots, video
```

## How it behaves

- **Where it listens:** every DM to Cookie; `@cook` mentions or its nicknames (Cook, Cookie,
  Cookieo, Cookio) in channels and group DMs it's been added to; replies in threads it's
  working in; and, for 5 minutes after it answers someone, that person's next message.
- **Listen mode:** `@cook listen here` makes Cookie answer every top-level message in that
  channel without a tag (good for test channels or an #ask-cookie channel).
  `@cook stop listening` turns it off. Channels where the only human member is the operator are in listen mode
  automatically (membership is re-checked every 10 minutes).
- **The conversation as context:** whenever Cookie is called, the agent gets the conversation it
  was called into: the whole thread when called in one, otherwise the channel's last 50 messages
  from the past 24 hours, each with time, author (name and Slack ID) and file names. Files from
  those messages are downloaded too (newest first, up to 10, skipping anything over 20 MB). The
  model works out what the request refers to.
- **Check-ins outside the thread:** "are you on it?" posted at the top level while that person's
  work is running gets a progress reply instead of starting a new request.
- **Several messages count as one request.** Cookie waits until the sender pauses. The wait
  adapts: about 30s after messages that look unfinished (`…`, `:`, "and"), about 8s after
  finished ones (`.`, `?`), 15s otherwise. "go" starts right away. Slack doesn't tell bots
  when someone is typing, so the wait is based on how the message ends.
- **Each Slack thread is one conversation with one agent thread.** Replies in the thread are
  follow-ups. If the agent is busy, they become its next turn. A reply that tags someone else
  without naming Cookie ("@Bhanu is this good?") is checked by the fast model first, and Cookie
  stays quiet unless it's for Cookie too.
- **Inline or thread, the model decides (DMs):** short, chat-like answers go inline, sometimes
  as two or three short messages sent like texting; detailed answers, anything with a PR or files,
  and all channel replies go in a thread. Replying under an inline answer continues that
  conversation.
- **Forwarded messages and links:** forward a teammate's message to Cookie, or paste links to
  messages (any age, in channels Cookie is a member of), with or without a note. Cookie reads
  them and treats them as part of the request, credited to their authors, files included. A link
  to a thread's first message brings the whole thread (up to 50 replies).
- **Attachments:** screenshots, documents and recordings attached to a message are downloaded
  (needs the `files:read` scope) into `<workspace>/inbox/…` and handed to the agent. A message
  with attachments starts on the agentic tier.
- **Memory per person:** the agent can `remember` / `forget` lasting facts about the requester
  (role, what they own, how they like answers). Stored by Slack ID, so two people with the same
  name never share memories.
- **PR follow-ups:** Cookie checks open PRs every 5 minutes (`gh pr view`) and tells the requester
  in the thread when theirs is merged or closed.
- **Per-person working folders:** code work happens in git worktrees under
  `<workspace>/users/<SlackID>-<firstname>/`.
- **Draft first, PR when asked:** code changes default to quick drafts (change, fast sanity check,
  before/after screenshots, reply in minutes, committed locally). The full test suite, PR, CI and
  walkthrough video only happen when the person wants to finalize. The model judges that from the
  conversation, not keywords, and asks if it's unclear. A draft left unfinalized gets one
  follow-up after 4 hours (`DRAFT_FOLLOWUP_MS`).
- **Status updates only when needed:** quick answers arrive on their own; until then a reaction
  on the message is the acknowledgement. If a run takes more than 20 s, a live status line shows
  the agent's own latest progress note (e.g. "⏳ (6 min) _running the full test suite again_"),
  updated as it changes, or "⏳ Still working (3 min)" if it hasn't written one. It's deleted
  when the answer arrives. The answer is a new message (so Slack notifies) with a small grey
  footer: model (tier) · requester outside DMs · T3 thread. A new PR is announced once, and sent
  to the channel.
- **Memory:** each request includes the last few exchanges with the same person in the same
  chat, so Cookie doesn't repeat itself. History never crosses chats.
- **Conversations in channels:** after Cookie answers someone, their next top-level message
  within 5 minutes (`CONVERSATION_WINDOW_MS`) is for Cookie without a tag, as long as nobody
  else has spoken in the channel in between.
- **Failures are never silent.** Usage limits, login problems, network errors, timeouts,
  restarts and agent failures each get a cookie-themed message, and the admin gets a DM with
  the details (except about their own requests). Reply `retry` in the thread to try again.
- **Concurrency:** 5 agent runs at once by default (`MAX_CONCURRENT_RUNS`). Extra requests
  wait in a queue and are told their place in line.
- **Restarts:** state is kept in SQLite. On startup Cookie picks up runs still in progress and
  apologises for any that were lost.
- **Access:** open to everyone in the workspace by default. Set `ALLOWED_SLACK_USER_IDS` to
  restrict it. When it lists only the admin, the agent's instructions describe Cookie as the
  admin's personal assistant (teammates' feedback arrives forwarded by them); otherwise as a
  team bot. The wording follows the setting, so it always matches how Cookie is used. Each request tells the agent who is asking and whether they are the owner, so
  per-user rules can be added under "Per-user rules" in `prompts/cookie-mode.md`.
- **Name:** messages show *Cookie* (`BOT_DISPLAY_NAME`, which needs the `chat:write.customize`
  scope), while the tag stays `@cook`. The app icon is `assets/cookie-avatar.png`.
- **Media safety:** only files inside the request's outputs folder are uploaded to Slack.

All user-facing lines live in [`src/copy/`](src/copy). The agent's instructions are in
[`prompts/cookie-mode.md`](prompts/cookie-mode.md).

## Model tiers

Each request runs on the smallest model that can handle it:

| Tier | For | Default model |
| --- | --- | --- |
| `chat` | small talk, greetings, acknowledgements | Claude Haiku 5.5 |
| `answer` | questions answered from the conversation, history and workspace docs | Claude Haiku 5.5 |
| `agentic` | tools and investigation (code reading, CLIs, data, Jira/Notion/GitHub), no code changes | Claude Sonnet 5.5 |
| `code` | code changes that end in a tested pull request | Claude Opus 5.5 |

- A keyword classifier (`src/agent/tiers.ts`) picks the starting tier instantly, with no model call.
- The PR-writing guide in [`skills/cookie-pr/SKILL.md`](skills/cookie-pr/SKILL.md) (used when finalizing) is added to
  code-tier prompts: problem-first titles and descriptions, before/after evidence, a risk line, and
  watching CI until it's green before reporting done.
- If the agent finds the request needs more, it replies with `status: "escalate"` and Cookie
  quietly restarts the work one tier up, passing along what happened so far. A follow-up that
  needs a bigger tier (e.g. "now change it") moves the conversation the same way.
- The footer shows which model and tier answered, e.g. `claude-haiku-5-5 (chat)`.
- Models are set per tier with `TIER_CHAT` / `TIER_ANSWER` / `TIER_AGENTIC` / `TIER_CODE`
  (`provider/model[/effort]`), so any T3 provider works, e.g. `codex/gpt-6-luna/low`.
- Reasoning effort is recorded but not applied yet: T3's CLI has no flag for it, so each model's
  default is used (Haiku 5.5 medium, Sonnet 5.5 high, Opus 5.5 medium). Never max.

## Setup

Requirements: Node 24+, pnpm, and T3 Code with its `t3` CLI (`~/.t3/bin/t3`) and a running
server (the desktop app or `t3 serve`).

1. **Create the Slack app:** go to [api.slack.com/apps](https://api.slack.com/apps), choose
   *Create New App* → *From a manifest*, pick your workspace and paste
   [`slack-manifest.yaml`](slack-manifest.yaml).
2. **Get the tokens:**
   - *Basic Information* → *App-Level Tokens* → generate one with the `connections:write`
     scope. This is `SLACK_APP_TOKEN` (`xapp-…`).
   - *Install App* → install to the workspace. Copy the *Bot User OAuth Token*. This is
     `SLACK_BOT_TOKEN` (`xoxb-…`).
3. **Configure:** `cp .env.example .env` and fill in the tokens, your Slack member ID
   (`ADMIN_SLACK_ID`) and `COOKIE_WORKSPACE`.
4. **Run:**
   ```bash
   pnpm install
   pnpm start        # or: pnpm dev (restarts on file changes)
   ```
5. **Try it:** DM Cookie, or invite it to a channel (`/invite @cook`) and tag it.

## Running as a background service (macOS)

Full details, including what happens on restarts and troubleshooting: [docs/OPERATIONS.md](docs/OPERATIONS.md).

```bash
scripts/cookie.sh install          # start now, at every login, and again after a crash
scripts/cookie.sh install --awake  # same, and keep the Mac from idle-sleeping while it runs
scripts/cookie.sh status           # running? memory, CPU, uptime
scripts/cookie.sh restart          # after pulling changes or editing .env
scripts/cookie.sh stop | start
scripts/cookie.sh logs             # follow ~/Library/Logs/cookie.log
scripts/cookie.sh uninstall
```

Resource use: the Cookie process itself takes about 70 MB of RAM and near-zero CPU when idle.
While agent runs are in progress, it checks each one every 10 seconds with a short `t3` CLI call
(about 0.3 s and 170 MB peak, then it exits). With 5 runs going, that averages about 15% of one
CPU core. Raise `POLL_INTERVAL_MS` to lower it. The coding agents themselves run inside T3 Code
and use far more than Cookie.

## Development

```bash
pnpm test         # vitest
pnpm typecheck    # tsc --noEmit
```

Node runs the TypeScript directly (type stripping), so there's no build step. Code layout:

| Path | What it does |
| --- | --- |
| `src/index.ts` | Wiring: Bolt app, message handler, burst collection, polling loop |
| `src/slack/route.ts` | Decides what an incoming message means (pure, tested) |
| `src/slack/burst.ts` | Combines messages sent close together; adaptive wait |
| `src/slack/adapter.ts` | Slack Web API calls |
| `src/runs/supervisor.ts` | Request lifecycle: queue, start, poll, heartbeat, timeout, deliver, fail, recover |
| `src/agent/t3.ts` | The only module that calls the `t3` CLI |
| `src/agent/prompt.ts`, `result.ts` | Prompts to the agent and parsing of its `cookie-result` block |
| `src/copy/` | Everything Cookie says |
| `src/store/db.ts` | SQLite state (`node:sqlite`) |

## Monitoring

How to see what Cookie is doing, for people and for agents working on this repo. More on running
and troubleshooting the service: [docs/OPERATIONS.md](docs/OPERATIONS.md).

### In Slack
- Every answer has a small grey footer: `model (tier) · for @person · T3 thread`. The T3 link
  opens the agent's full session.
- Failures post a cookie-themed message in the thread. The admin (`ADMIN_SLACK_ID`) gets a DM
  with details and links for other people's failures and for runs waiting on an approval in T3.
- Reactions show pickup: 👀 or a topic emoji when a message is collected, 🍪 for no-run messages,
  👂 when a channel is switched to listen mode.

### The service
```bash
scripts/cookie.sh status   # running? memory, CPU, uptime, last startup line
scripts/cookie.sh logs     # follow ~/Library/Logs/cookie.log
```
Log lines worth knowing:

| Line | Meaning |
| --- | --- |
| `Cookie is up as <@U…> · workspace … · max N runs · access: …` | started or restarted |
| `started turn for <request-id> { thread: '<t3-thread-id>' }` | an agent turn began |
| `handing <request-id> from answer to agentic` | moved to a bigger tier |
| `request <request-id> failed (<kind>) …` | a failure was reported to Slack |
| `custom name/icon needs the chat:write.customize scope …` | Slack app is missing a scope |

### In T3 Code
Cookie's threads live in the T3 project that contains `COOKIE_WORKSPACE`, titled
`🍪 [tier] Person: first line`. The model picker in T3's composer can show the wrong model for
these threads (see Known limitations); the thread's real model is in `t3 thread show`.
```bash
t3 thread list --project "$COOKIE_WORKSPACE" --json          # newest first, with status and model
t3 thread show <t3-thread-id> --json --messages 20          # state and latest messages
```
To confirm which model actually answered, check the agent's own session log:
`~/.claude/projects/<project>/<session>.jsonl` (Claude Code) or `~/.codex/sessions/…` (Codex).

### The SQLite database
State is in `<COOKIE_WORKSPACE>/cookie.db` (here: `RTR/.cookie/cookie.db`). Open it read-only;
stop the service (`scripts/cookie.sh stop`) before any manual edit.

- `requests`: one row per Slack conversation: `id`, `channel`, `channelName`, `threadTs`,
  `requesterName`, `status` (queued, running, done, needs_input, failed), `tier`, `t3ThreadId`,
  `turns`, `requestText`, `replySummary`, `error`, `createdAt`/`updatedAt` (ms since epoch).
- `channels`: `channel`, `listen` (1 = listen mode on).
- `turn_metrics`: one row per agent turn: `requestId`, `turn`, `tier`, `tierReason` (why that
  tier: classifier match, escalation, follow-up), `provider`, `model`, `status`, `inputTokens`,
  `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`, `usageSource`
  (`claude-log` / `codex-log`, read from the agent's own session log), `durationMs`, `prUrl`.
- `memories`: `userId`, `userName`, `fact`: what Cookie remembers about each person.

```bash
DB="$COOKIE_WORKSPACE/cookie.db"
# Latest requests
sqlite3 -readonly -header -column "$DB" "SELECT id, channelName, requesterName, tier, status, turns,
  substr(requestText,1,50) AS asked, datetime(createdAt/1000,'unixepoch','localtime') AS at
  FROM requests ORDER BY createdAt DESC LIMIT 20;"
# What's running or queued right now
sqlite3 -readonly -header -column "$DB" "SELECT id, tier, status, t3ThreadId FROM requests
  WHERE status IN ('running','queued');"
# Failures with reasons
sqlite3 -readonly -header -column "$DB" "SELECT id, requesterName, tier, substr(error,1,80) AS error
  FROM requests WHERE status = 'failed' ORDER BY updatedAt DESC LIMIT 20;"
# Tier mix and follow-up rounds, last 7 days
sqlite3 -readonly -header -column "$DB" "SELECT tier, COUNT(*) AS requests, ROUND(AVG(turns),1) AS avg_turns
  FROM requests WHERE createdAt > (strftime('%s','now') - 7*86400) * 1000 GROUP BY tier;"
# Tokens and time per tier, last 7 days
sqlite3 -readonly -header -column "$DB" "SELECT tier, model, COUNT(*) AS turns,
  SUM(inputTokens) AS input, SUM(cacheReadTokens) AS cache_read, SUM(cacheWriteTokens) AS cache_write,
  SUM(outputTokens) AS output, ROUND(AVG(durationMs)/1000.0,1) AS avg_s
  FROM turn_metrics WHERE createdAt > (strftime('%s','now') - 7*86400) * 1000 GROUP BY tier, model;"
# Why requests landed on each tier
sqlite3 -readonly -header -column "$DB" "SELECT tierReason, COUNT(*) AS n FROM turn_metrics GROUP BY 1 ORDER BY 2 DESC;"
# PRs opened and their state
sqlite3 -readonly -header -column "$DB" "SELECT requesterName, prUrl, prState FROM requests WHERE prUrl IS NOT NULL;"
# What Cookie remembers about people
sqlite3 -readonly -header -column "$DB" "SELECT userName, userId, fact FROM memories ORDER BY userName;"
# Channels in listen mode
sqlite3 -readonly "$DB" "SELECT channel FROM channels WHERE listen = 1;"
```
Run outputs (screenshots, videos, CSVs) are in `<COOKIE_WORKSPACE>/runs/<request-id>/`.

## Known limitations

- **Reasoning effort isn't applied per tier.** `t3 thread start` has no reasoning option, so each
  model runs at its default: Haiku 5.5 medium, Sonnet 5.5 high, Opus 5.5 medium (never max). The
  `/effort` part of `TIER_*` is validated and recorded but has no effect. The only gap from the
  intended setup is the chat tier (wanted low, gets medium). Fix: once T3's CLI accepts a reasoning
  option, pass `config.tierModels[tier].effort` in `src/agent/t3.ts` → `start()`. Possible
  workaround (untested): a separate T3 provider instance launched with `--effort low`.
- **T3's model picker can show the wrong model for Cookie's threads.** Models hidden in T3's
  settings (e.g. Haiku 5.5, GPT-6 Luna) can't be shown in the composer, which falls back to a
  visible model. The thread still runs on the right one (check the footer or `t3 thread show`).
  Unhide the models you route to, and don't continue Cookie's threads from the T3 composer.
- **A thread keeps its model for life.** Moving up a tier starts a new T3 thread, with the
  conversation so far passed as a summary rather than the full transcript.
- **The tier classifier is keyword-based.** Wrong guesses upward cost money; wrong guesses
  downward cost one quick turn before the agent escalates. Tune the patterns in
  `src/agent/tiers.ts` as real traffic shows misses.
- **Files appear as posted by "cook"**, not "Cookie": Slack's file upload ignores the custom name.
- **Slack doesn't tell bots when someone is typing**, so multi-message requests are collected
  with an adaptive wait instead.
- **Inline replies are DM-only.** Channels always get threaded replies, to keep them tidy.
- **Isolation is folders only.** Code work happens in per-person worktree folders, but every agent
  still runs as the operator, on the operator's machine, with the same tools and data access.
  Containers or VMs per task are future work.
- **Token usage is read from local session logs** (Claude Code and Codex). Other providers record
  no usage until a reader is added in `src/agent/usage.ts`.
- **Billing:** during the PoC, agents run on the operator's own provider logins. See below.

## Billing note

During the PoC, Cookie runs agents on the operator's own T3 provider logins. Before opening it
to other teammates, point the `TIER_*` settings at API-key-backed T3 provider instances and check
each AI lab's terms.
