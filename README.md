# Cookie

**Your team's coding agents, in the threads your team already works in.** Tag `@cook` in a Slack
thread, on a Jira ticket or on a GitHub PR. The conversation goes to the coding agent on your own
machine (Claude Code, Codex or Antigravity, through T3 Code, on the subscription you already pay
for), and its answer comes back to the thread where the whole team can see it. There's no shared
API key, no extra AI bill and no copying back and forth.

[![Tag the bot in a channel: a status line shows, then the answer lands in the thread](site/media/slack-thread.gif)](https://getcookie.abhishekaggarwal.com/tour.html#slack)

[Website](https://getcookie.abhishekaggarwal.com) ·
[Tour](https://getcookie.abhishekaggarwal.com/tour.html) ·
[Feature showcase (3:54)](https://www.youtube.com/watch?v=5wOcrFB8Bf8) ·
[Setup guides](https://getcookie.abhishekaggarwal.com/setup.html) ·
[Install](docs/INSTALL.md) · MIT licence

In practice it replaces copying a Slack conversation into T3 Code, running the agent, and pasting
its answer back, on a loop, with a few conveniences. Slack is the first source. GitHub is the second
([docs/GITHUB.md](docs/GITHUB.md)). Jira works too: label a ticket or comment `@cook` on it, and your
agent builds or tests it and reports on the ticket and in Slack ([docs/JIRA.md](docs/JIRA.md)).
The agent gets no identity or persona: it's your own coding agent, reached from Slack. (The one
place the bot's name reaches it is the branch prefix, `cookie/` by default: see
[ADR 0008](docs/adr/0008-branch-prefix.md).)

One Slack app for the whole team. People tag it by the app's bot name (`@<bot>` below). Each
person's requests run on **their own machine, their own Claude seat and their own logins** (GitHub,
Jira, Notion, AWS…): their own worker. A small relay with no AI in it passes each person's own Slack
messages to their own worker and posts the replies back. Nobody's subscription serves anyone else's
requests.

```
Slack ⇄ Socket Mode ⇄ relay (one process) ⇄ WebSocket + personal key ⇄ each person's worker
                         └ holds the only Slack tokens               └ their T3 Code, seat, gh, tools
```

The full design (rules, trust model, protocol, allow-list, build order) is in
[docs/RELAY.md](docs/RELAY.md). Teammates install with [docs/INSTALL.md](docs/INSTALL.md). What's
not built yet, and the known gaps, are in [docs/BACKLOG.md](docs/BACKLOG.md).

## See it

**Ask in Slack** (the clip at the top). A status line shows while your agent works, then the answer
lands in the thread. Stop ends the request in Slack; to stop the agent itself, open it in T3.

**Say "ship it".** Changes start as a draft. Reply `@<bot> ship it` and you get a tested pull request.
The clip leaves out the step where, without the tag, it first asks whether that was for it.

[![It works in draft first, then opens a tested pull request when you say ship it](site/media/ship-it.gif)](https://getcookie.abhishekaggarwal.com/tour.html#daily)

**AI reviews on GitHub.** Your agent checks each AI review comment, fixes the valid ones and replies on every thread.

[![It checks each AI review comment, fixes the valid ones and replies on every thread](site/media/gh-ai-reviews.gif)](https://getcookie.abhishekaggarwal.com/tour.html#github)

The people, repos and tickets in these clips are made up. More in the
[tour](https://getcookie.abhishekaggarwal.com/tour.html) (Slack, GitHub, Jira, the admin page and
how it works), or watch the [feature showcase](https://www.youtube.com/watch?v=5wOcrFB8Bf8) (3:54)
and the [architecture walkthrough](https://www.youtube.com/watch?v=x_CUa4vRES0) (5:02).

## How it behaves

- **When it acts:** every DM to `@<bot>`; messages that @mention `@<bot>` in channels, group
  DMs and threads; every message in a channel where the sender is the only human. The bot's name
  without the @ does nothing. A bare `@<bot>` sent right after your message picks up
  that message as the request. Forgot the tag, or tagged the wrong person? Edit the message to add
  `@<bot>` and it counts as sent then.
- **Only for the sender:** a message only ever goes to the sender's own worker. Two people tagging
  `@<bot>` in one thread each get their own agent.
- **Follow-ups without a tag:** an untagged reply in a thread soon after your worker answered
  gets a private "were those for me?" with Yes / No buttons. Nothing runs unless you click Yes.
- **No accidental @here:** an `@here`, `@channel`, `@everyone` or user-group mention in anything
  the bot posts is shown as text and notifies nobody.
- **Personal details are masked:** emails, phone numbers, card, Aadhaar and PAN numbers are replaced
  (e.g. `[email]`) before a request reaches anyone's agent, and in what it posts back. Text files are
  masked too; images and PDFs aren't.
  [PRIVACY.md](docs/PRIVACY.md) lists everything kept, where, for how long, and what isn't masked.
- **Private values:** when the agent needs a real value (a key, a password), you get an **Enter it
  privately** button in the thread (experimental), or a private card in T3 Code.
  Only you can answer, and the value goes encrypted to your own worker, never into the chat.
- **Several messages, one request:** after the @mention, the sender's next messages in the same
  place join the request until they pause. The wait adapts to how the last message ends: "go"
  sends now, `.` `?` `!` waits 7.5 s, `:` `,` `…` or "and" waits 30 s, anything else 15 s.
- **The agent gets a short prompt, as you'd type it:** the conversation so far, the request,
  attachments and pointers (links, keys, the request ID). It's told to use the `slack-reply` skill,
  plus the Jira or GitHub skill for those requests (installed with the team skills). The skills
  decide how to work and how to reply. Opus 5.5 by default (`AGENT_MODEL`).
- **Progress:** a 👀 (or topic emoji) when a message is picked up; for slow runs, a `⏳` line with
  the agent's own latest note, replaced by the answer. A mid-run "how's it going?" gets that line
  back; anything else mid-run is passed to the agent.
- **DM conversations:** messages in a DM, or a channel where you and the bot are the only members, within 30 minutes of each other share one agent thread
  (`DM_SESSION_MIN`). When a long thread compacts its context, the status line says so.
- **Replies:** short answers inline in DMs and in channels where you and the bot are the only members, everything else in a thread, with a small grey footer:
  model · T3 thread · *for <owner> (<member ID>)* (the relay adds the owner's real name and Slack ID; workers can't change it).
  The name is left out in the owner's own DM with the bot, where only they see it.
  Screenshots and videos from the agent are attached. A new PR is announced once; merges and
  closes are reported; an unfinalized draft gets one reminder after 4 hours.
- **Failures are never silent:** usage limits, login problems, T3 not running, timeouts and agent
  failures each get a plain message. Reply `retry` in the thread to try again.
- **Questions while it's busy (btw):** a question sent while your agent is working gets a quick
  answer from a second agent, in its own short T3 thread, that reads the busy agent's
  conversation. The main work carries on. Anything that changes the work, or comes with files,
  is queued for the busy agent as its next step.
- **Long runs are never cut off:** after 45 min (`LONG_RUN_NOTICE_MS`) the bot says once that it's
  still going. Reply `stop` to make the worker stop working on it and stop posting. T3 doesn't let
  the worker interrupt the agent itself, so the reply links to the T3 thread, where you can.
- **The ⏳ status line has buttons** while a request is queued or running: **Stop** (asks first,
  the same as replying `stop`) and **Open in T3**, to watch or steer the run. Only you can press
  them; they go when the request ends.
- **GitHub** ([docs/GITHUB.md](docs/GITHUB.md)), with your own `gh` login:
  - On PRs your agent opened, it handles AI review comments (CodeRabbit, Greptile, Macroscope). It
    checks each one against the code, fixes the valid ones, replies on every thread, and resolves only
    the fixed ones.
  - It reruns, then fixes, red CI, within a budget.
  - One PR card in the Slack thread is edited as things change. You're pinged only when you're needed:
    the PR is ready, it's stuck, or a person asked for changes.
  - The card has buttons that follow its state (Pause, Resume, Rerun failed CI, Mark ready, Retry
    the fix), and so do pings that ask for something. Only you can press them. Replying `pause`,
    `resume`, `rerun` or `ready` in the thread does the same; the card says so.
  - Write `/cook` or `/cookie` anywhere in your own comment on GitHub, in any repo you
    can see, to ask your agent there. It answers there and in Slack, and an issue that asks for a change becomes a draft PR.
  - With `GITHUB_AUTO_REVIEW=on`, a teammate's PR where a person asked you by name for a review is
    reviewed on its own (not a team's request, and not on public repos unless you list them), and the
    review is posted there with a notice that it's an automatic AI review.
- **People without a worker** get a one-line pointer to the setup guide (once a day). If their
  worker is offline, the request waits 2 minutes for it to reconnect, then they're told.

## Running the relay (admin)

The simplest way: the installer's `--own-relay` runs a relay and your worker together on one
machine, with a Slack app you make from a one-click link ([docs/INSTALL.md](docs/INSTALL.md#your-own-relay)).
To run it for a team (a public address through a tunnel, adding teammates, updates), see
[docs/HOSTING.md](docs/HOSTING.md). By hand, from a release checkout on the machine that hosts it. It
needs Node 24 and pnpm (`corepack enable pnpm`):

```bash
pnpm install
cp .env.example .env     # SLACK_BOT_TOKEN, SLACK_APP_TOKEN, RELAY_ADMIN_SLACK_ID, RELAY_PUBLIC_URL
pnpm relay start              # Socket Mode + the worker endpoint on 127.0.0.1:8787
pnpm relay status             # is the relay on this machine up and ready?
pnpm relay invite U0123ABCD   # allow a teammate and print an invite to DM them (the admin page's Allow sends it)
pnpm relay allow U0123ABCD    # let a teammate pair with a code (their Slack member ID)
pnpm relay revoke U0123ABCD   # remove them and their paired machine
pnpm relay unpair U0123ABCD   # unpair their machine, keeping them on the list (uninvite: cancel open invites)
pnpm relay list               # who's allowed, paired and online, and what's paused (--json)
pnpm relay audit 20           # the latest admin changes (--json)
pnpm relay events 20          # the latest request outcomes, security lines, 429s, relay starts (--kind, --request, --json)
pnpm relay pause C0123ABCD    # hold back new Slack requests in a channel ("all" for everywhere; --for 1h to end by itself)
pnpm relay resume C0123ABCD
pnpm relay backup             # copy relay.db into the backup folder now
pnpm relay help
```

For a relay the installer set up, use the command form its summary prints instead of `pnpm relay`
([docs/RELAY.md](docs/RELAY.md#admin-commands)).

While it runs, the admin page at `http://127.0.0.1:8788` (this machine only; set
`RELAY_ADMIN_PASSWORD`, 12+ characters, in `.env` and restart to turn it on) shows who's set up,
what each worker is doing, what's waiting, the settings and recent activity, with allow, send a new
invite, cancel invites, unpair, revoke, pause (for a while or until resumed), resume, drop, back up
now and sign out other sessions. See [docs/RELAY.md](docs/RELAY.md#admin-page).

The Slack app comes from [slack-manifest.yaml](slack-manifest.yaml). The tunnel setup is in
[docs/HOSTING.md](docs/HOSTING.md#3-give-it-an-address-teammates-can-reach). Since v0.17.0 the manifest turns on the Home tab and the
`app_home_opened` event, for Jira's buttons and Home tab ([docs/JIRA.md](docs/JIRA.md#buttons-and-forms)).
For an existing app, update it from the manifest (or switch both on by hand), then restart the relay.

## Running a worker (everyone)

The installer does all of this: [docs/INSTALL.md](docs/INSTALL.md). By hand:

```bash
pnpm install
echo "RELAY_URL=https://<your relay>" >> ~/.cookiebot/.env
pnpm pair      # prints "DM @<bot>: pair 1234-5678"; send that DM, then press Confirm
pnpm start
```

A worker needs `RELAY_URL`: it reaches Slack only through a relay, which holds the Slack tokens.
Without one it stops and says how to get one (an invite, `--relay`, or `--own-relay`).

## Skills

How the agent works and replies is set by skills, not by Cookie's prompts. A prompt says which
skill to use: `slack-reply`, plus `jira-build-support` / `jira-test-support` for Jira and
`github-issue-support` / `github-pr-support` for GitHub. The installer gets them from the public
[skill-issue](https://github.com/User17745/skill-issue) releases (skills only, never replacing
yours; see [docs/INSTALL.md](docs/INSTALL.md)), or from your team's own repo with `--skills`.

For the maintainers, they're made in the private agent-skills repo:

- **On your machine:** agent-skills' `install.sh` links its skills into Claude Code, Codex,
  OpenCode and `~/.agents/skills`, so a `git pull` there updates every agent.
- **Teammates:** they get the skills listed in agent-skills' `team.json` through the team package
  (`skill-issue`). A skill Cookie relies on must be listed there.
- **Changing a skill:** do it in agent-skills, with its `skill-maker` skill. When a prompt here
  and a skill change together, change both in the same piece of work.

The product rules for working on Cookie are in [AGENTS.md](AGENTS.md).

## Development

```bash
pnpm test         # vitest
pnpm typecheck    # tsc --noEmit, and the admin page's script with checkJs (tsconfig.admin.json)
pnpm lint         # biome: bug-catching rules, and checks formatting
pnpm format       # biome: formats the code
pnpm admin:preview [empty|healthy|degraded]   # the relay's admin page with made-up data
```

Node 24+ runs the TypeScript directly, so there's no build step. CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs lint, typecheck and the tests on every pull request, with the tests on Ubuntu, macOS and Windows, plus shellcheck on `install.sh` and a gitleaks scan for secrets.

| Path | What it does |
| --- | --- |
| `src/brand.ts` | The product's name, @-handle and on-disk names, in one place |
| `src/shared/router.ts` | When the bot acts and how messages are batched (used by the relay) |
| `src/shared/protocol.ts` | Relay ⇄ worker messages |
| `src/relay/relay.ts` | The relay: pairing, routing, the reconnect queue, notices, file proxy |
| `src/relay/policy.ts` | The allow-list of Slack calls a worker may make |
| `src/relay/db.ts` | Relay state: allowed people, key hashes, pairing codes, who posted what |
| `src/relay/main.ts` | `pnpm relay start / status / allow / invite / revoke / unpair / uninvite / list / audit / events / pause / resume / backup` |
| `src/relay/settings.ts` | The relay's settings from `.env`: the values it runs with and the rows the admin page shows |
| `src/index.ts` | Worker entry: runs through the relay; `--pair`, `--doctor`, `--cleanup` |
| `src/worker/relay-client.ts` | The worker's relay connection (key, pairing, reconnects, calls, files) |
| `src/worker/worker.ts` | What a worker does with a request: links, files, conversation, then the supervisor |
| `src/slack/transport.ts` | The seam: Slack calls through the worker's own app, or through the relay |
| `src/slack/adapter.ts` | The Slack calls a worker makes |
| `src/runs/supervisor.ts` | Request lifecycle: queue, start, poll, progress, deliver, fail, recover |
| `src/agent/t3.ts` | The only module that calls the `t3` CLI |
| `src/jira/bridge.ts` | Jira jobs: polling, starting jobs, copying between the ticket and Slack, moves |
| `src/jira/sites.ts` | Jira on several `jira` CLI profiles (sites): one bridge each, and which one a job, button or `take` belongs to |
| `src/jira/cli.ts` | The only module that calls the `jira` CLI; finds the profiles to watch |
| `src/jira/events.ts`, `adf.ts`, `prompt.ts` | What counts as a Jira event; Jira's document format; the Jira prompt |
| `src/agent/prompt.ts`, `result.ts` | The fixed prompt, and parsing of the agent's `reply-result` block |
| `src/copy/` | Everything the bot says |
| `scripts/install.mjs` | The teammate installer (macOS, Linux, Windows) |
| `scripts/admin-preview.ts`, `test/fixtures/admin-state.ts` | `pnpm admin:preview`: the relay's admin page with made-up data; the same data the admin page's tests use |
| `site/` | The landing page (https://getcookie.abhishekaggarwal.com, on Vercel): one static `index.html`, no build. Open it in a browser to preview |

## Credits

Cookie's avatar (the cookie images in `assets/` and `site/`):
[Cookie icons created by Rohim - Flaticon](https://www.flaticon.com/free-icons/cookie).

The admin page's icons are from [Lucide](https://lucide.dev) (ISC licence).

## Licence

The code is under the [MIT licence](LICENSE). Third-party assets keep their own licences: the
cookie images (Flaticon) and the admin page's icons (Lucide) are credited above.
