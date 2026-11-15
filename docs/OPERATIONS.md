# Running Cookie

How to start, stop and look after Cookie on a Mac, and what it costs in resources.

## How it runs

Cookie is a single Node process. It connects to Slack over Socket Mode, so it needs no public URL,
open ports or tunnels. It calls the `t3` CLI to start and check agent threads. The agents themselves
run inside T3 Code, not inside Cookie.

```
launchd ──▶ node src/index.ts (Cookie) ──▶ t3 CLI ──▶ T3 Code server ──▶ Claude Code / Codex …
               │                                         (desktop app or `t3 serve`)
               └─ Slack (Socket Mode WebSocket)
```

T3 Code must be running (the desktop app or `t3 serve`) for Cookie to start agent runs. If it
isn't, Cookie replies with the "oven won't turn on" message and DMs the admin.

## The service (launchd)

`scripts/cookie.sh` installs Cookie as a per-user LaunchAgent (`com.user17745.cookie`):

| Command | What it does |
| --- | --- |
| `scripts/cookie.sh install` | Writes `~/Library/LaunchAgents/com.user17745.cookie.plist` and starts Cookie. It then starts at every login and restarts after a crash (at most once every 30 s). |
| `scripts/cookie.sh install --awake` | Same, but wraps Cookie in `caffeinate -i` so the Mac doesn't idle-sleep while it runs. Good for a desktop that stays on; costs battery on a laptop. The display can still sleep. |
| `scripts/cookie.sh status` | Whether it's running, with memory, CPU and uptime, plus the last startup line from the log. |
| `scripts/cookie.sh restart` | Restart. Needed after `git pull`, editing `.env`, or changing `prompts/cookie-mode.md`. |
| `scripts/cookie.sh stop` / `start` | Stop until you start it again (also stops the crash-restart). `start` brings it back. |
| `scripts/cookie.sh logs` | Follow `~/Library/Logs/cookie.log`. |
| `scripts/cookie.sh uninstall` | Stop it and remove the LaunchAgent. Nothing else is deleted. |

Re-run `install` after moving the repo or changing Node versions: the plist stores absolute paths.

**Running in a terminal instead** (for development): stop the service first, so two Cookies don't
both answer, then run `pnpm dev`, which restarts on file changes.

## What happens on stop, restart or crash

- Messages still waiting out their "quiet window" are sent on as requests before a normal stop.
- Request state lives in SQLite (`<COOKIE_WORKSPACE>/cookie.db`). On startup Cookie reloads it:
  runs still going in T3 are picked up again and reported when they finish. Runs that never
  reached T3 get a "dropped the tray while restarting" message and can be retried with `retry`.
- Agent runs keep going inside T3 while Cookie is down. Cookie just reports them late.
- While the Mac sleeps, nothing runs. Slack messages sent during sleep are delivered over Socket
  Mode when Cookie reconnects, as long as it's within Slack's retry window (a few minutes).
  Messages sent during longer sleeps can be missed. Use `--awake` if that matters.

## Resource use

Measured on the M-series Mac this runs on:

| What | Memory | CPU |
| --- | --- | --- |
| Cookie, idle | ~70 MB | ~0% |
| One status check of a running agent (`t3 thread show`) | ~170 MB for ~0.3 s, then it exits | one check per running request every `POLL_INTERVAL_MS` (10 s) |
| Five agent runs in progress | the above, five checks every 10 s | ~15% of one core on average |
| The coding agents (Claude Code, Codex, …) | inside T3 Code, typically hundreds of MB each | heavy while building and testing |

To use less, raise `POLL_INTERVAL_MS` (e.g. `20000` halves the checking cost; results arrive up to
20 s later) or lower `MAX_CONCURRENT_RUNS`.

Disk: run outputs (screenshots, videos) collect in `<COOKIE_WORKSPACE>/runs/<request-id>/`. Videos
can be tens of MB each. Delete old run folders now and then; Cookie doesn't need them once the
reply is posted.

## Configuration changes

All settings are in `.env` (see `.env.example`). After changing it, run `scripts/cookie.sh restart`.

| Setting | Default | Notes |
| --- | --- | --- |
| `ALLOWED_SLACK_USER_IDS` | empty = everyone | Comma-separated member IDs to restrict access. |
| `MAX_CONCURRENT_RUNS` | 5 | Extra requests wait in a queue and are told their place. |
| `POLL_INTERVAL_MS` | 10000 | How often running agents are checked. |
| `HEARTBEAT_MS` | 180000 | "Still baking…" update interval. |
| `RUN_TIMEOUT_MS` | 2700000 (45 min) | After this, the request is reported as timed out. The T3 thread is left alone. |
| `BURST_QUIET_MS` | 15000 | Base wait for more messages; adapts to how the last message ends. |
| `TIER_CHAT`, `TIER_ANSWER`, `TIER_AGENTIC`, `TIER_CODE` | Haiku 5.5, Haiku 5.5, Sonnet 5.5, Opus 5.5 | Provider/model per tier, e.g. `codex/gpt-6-luna/low`. See "Model tiers" in the README. |
| `STATUS_DELAY_MS` | 20000 | A status line is only posted if a run is still going after this long. |
| `COOKIE_EMOJI` | none | Custom emoji used for Cookie's signature reaction. |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Cookie doesn't react at all | `scripts/cookie.sh status`; then `logs` for `failed to start` (bad tokens) or Socket Mode errors. In channels, is Cookie invited (`/invite @cook`) and was it tagged or addressed by name? |
| "The oven won't turn on" | T3 Code isn't running, or `T3_BIN` is wrong. Open the T3 app or run `t3 serve`. |
| "Out of flour" | The agent's subscription or API usage limit was hit. Wait, then reply `retry`. |
| "Waiting for a human to approve…" | The T3 thread is waiting for a permission approval. Open the T3 link from the admin DM. |
| Messages show "cook" instead of "Cookie" | The `chat:write.customize` scope is missing: add it and reinstall the app. |
| Two replies to every message | Two Cookies are running (e.g. the service and a terminal). Stop one. |
