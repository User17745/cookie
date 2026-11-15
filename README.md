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

- **Where it listens:** every DM to Cookie; `@cook` mentions in channels and group DMs it's
  been added to; and replies in threads it's working in.
- **Several messages count as one request.** Cookie waits until the sender pauses. The wait
  adapts: about 30s after messages that look unfinished (`…`, `:`, "and"), about 8s after
  finished ones (`.`, `?`), 15s otherwise. "go" starts right away. Slack doesn't tell bots
  when someone is typing, so the wait is based on how the message ends.
- **Each Slack thread is one conversation with one agent thread.** Replies in the thread are
  follow-ups. If the agent is busy, they become its next turn.
- **Status updates:** one status message that's edited in place, with a "Still baking…"
  update every 3 minutes. The final reply replaces it and carries a footer: bot · model ·
  provider · requester · T3 thread link. A finished PR is also posted to the channel.
- **Failures are never silent.** Usage limits, login problems, network errors, timeouts,
  restarts and agent failures each get a cookie-themed message, and the admin gets a DM with
  the details. Reply `retry` in the thread to try again.
- **Concurrency:** 5 agent runs at once by default (`MAX_CONCURRENT_RUNS`). Extra requests
  wait in a queue and are told their place in line.
- **Restarts:** state is kept in SQLite. On startup Cookie picks up runs still in progress and
  apologises for any that were lost.
- **Access:** open to everyone in the workspace by default. Set `ALLOWED_SLACK_USER_IDS` to
  restrict it. Each request tells the agent who is asking and whether they are the owner, so
  per-user rules can be added under "Per-user rules" in `prompts/cookie-mode.md`.
- **Name:** messages show *Cookie* (`BOT_DISPLAY_NAME`, which needs the `chat:write.customize`
  scope), while the tag stays `@cook`. The app icon is `assets/cookie-avatar.png`.
- **Media safety:** only files inside the request's outputs folder are uploaded to Slack.

All user-facing lines live in [`src/copy/`](src/copy). The agent's instructions are in
[`prompts/cookie-mode.md`](prompts/cookie-mode.md).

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

## Billing note

During the PoC, Cookie runs agents on the operator's own T3 provider logins. Before opening it
to other teammates, switch the T3 provider instances to API-key billing (set `T3_PROVIDER` to
an API-key-backed instance) and check each AI lab's terms.
