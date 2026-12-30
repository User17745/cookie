# Installing your worker

Cookie is one Slack app. Your messages to it are routed to **your** worker: a program on your own
machine that runs agents with your own Claude seat through T3 Code. This guide sets that up on
macOS, Linux or Windows.

In Slack you tag the bot by the app's bot name, written `@<bot>` below.

New to it? The [setup guides](https://getcookie.abhishekaggarwal.com/setup.html) walk through
running your own relay, inviting teammates and joining a team's relay, step by step, with
heads-ups where first-timers usually trip. This page is the full reference.

## Before you start

Setting Cookie up for yourself, with no team relay to join? See
[Your own relay](#your-own-relay): the same install with `--own-relay`, plus a Slack app of your own.

1. **Get an invite.** Ask the admin: they allow you on the admin page and the bot DMs you an
   invite (if that DM fails, or they use the `invite <your member ID>` admin command instead, the
   admin sends it to you themselves). It holds the install
   command for your OS with a one-use token, so the install pairs you by itself: there's no code
   to DM. Run it as it is, and don't share it: anyone who runs it gets paired as you. It expires
   after 24 hours, and pairing by code or unpairing cancels it; ask again for a new one.

   Without an invite, the admin can still allow you with the `allow <your member ID>` admin command
   (Slack: your profile, then "⋮", then "Copy member ID"), and you pair with a code (see Pairing).
   You also need your relay's address from them: there's no default relay. Tagging the bot before
   you're set up shows it too.

2. **What you need.** At least 2 GB of memory: T3 Code and the agent together don't fit in 1 GB
   (the system kills the agent or T3 Code, and the installer's agent check says it's probably
   memory). The installer installs what's missing and leaves what's there. **On a Mac, nothing
   needs admin rights:** it all goes in your own folders
   ([why](adr/0009-mac-install-without-admin.md)).
   - **git** and **Node 24 or newer.** On macOS and Linux, missing Node goes in
     `~/.cookiebot/node`, just for this app. Missing git comes from apt or dnf on Linux (with
     sudo), and from winget on Windows (`Git.Git`, with Node as `OpenJS.NodeJS.LTS`). On a Mac
     without Apple's Command Line Tools, the installer downloads the standalone git that GitHub
     Desktop uses (about 60 MB) into `~/.cookiebot/git`, run by `~/.local/bin/git`.
   - **Claude Code**, signed in with your own seat. A missing one is installed with Anthropic's
     installer (`claude.ai/install.sh`, or `install.ps1` on Windows). If it's signed out, the
     installer opens your browser to sign in and carries on. With `--yes` or no terminal, it stops
     instead: run `claude` once to sign in, then run it again.
   - **T3 Code.** On macOS, a missing one is downloaded into `~/Applications` (about 240 MB) and
     opened, after checking its checksum and that its developer signed it. On Windows, install the
     app from https://t3.codes and open it once. There, or on a Mac where the download failed, the
     installer opens that page and waits for the app; with `--yes`, or with no terminal, it stops
     instead and says to install it. On Linux, the installer
     sets up the `t3` CLI and a background `t3 serve`. Before pairing, the installer asks the agent
     for a one-word reply through T3, with your model, and stops if none comes. This leaves a
     "Setup check" thread in T3 each time it runs.
   - Optional: the **GitHub CLI**, signed in (`gh auth login`), for GitHub issues and PRs. A
     missing one is installed with brew (macOS; without brew, GitHub's own build goes in
     `~/.local/bin`, and `brew upgrade` won't update that copy), winget (Windows) or your
     distro's package (Linux, with sudo). On Linux with `--yes` or no terminal, it only tries sudo
     without a password (`sudo -n`), so it may be skipped with a warning. Without gh, or without
     a sign-in, GitHub stays off; sign in later and run the install again to turn it on. In a terminal, the
     first install offers to sign you in.
   - Optional: the `jira`, `ntn` (Notion) and `aws` CLIs. The installer only checks for them.
     The `jira` CLI is [CLI Toolkit for Jira](https://github.com/User17745/jira-cli-toolkit):
     `brew install user17745/tap/jira-cli-toolkit`, then `jira auth login --profile <name>`. On a Mac
     where Homebrew stops at "Your Command Line Tools are too outdated" and you have no admin rights
     to update them, put the release binary for your OS on your PATH as `jira` instead (for example
     `~/.local/bin/jira`), after checking it against the release's `SHA256SUMS`. `brew upgrade`
     won't update that copy.
   - Optional: tools some of the skills need. The installer and `npm run doctor` look for them once
     that skill is installed: `ffmpeg` (`say-it-aloud`, `walkthrough`) and `sentry` (`sentry-cli`).
     `review-fix` uses `coderabbit` when it's there and other reviewers when it isn't. The `walkthrough` skill also downloads Playwright's Chromium
     (about 150 MB) the first time it runs.
     With the `jira` CLI signed in, Jira works with no settings: the installer reports what it
     will watch, e.g. "Jira: on for profiles <name>, <name> (all projects)" (see
     [JIRA.md](JIRA.md#scope-profiles-and-projects)).

## Install

macOS / Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex
```

This downloads the latest release of the app into `~/.cookiebot/app` (or updates it to it), then
runs the installer. To try a branch or tag instead, set `INSTALL_REF` (e.g. `INSTALL_REF=main`). To pass
options: `curl … | sh -s -- --yes` on macOS / Linux, or `$env:INSTALL_ARGS="--yes"` before the
command on Windows.

The installer checks your tools (installing what's missing, leaving the rest alone), installs the worker's
dependencies and the skills, asks for your workspace folder (first install only) and, without an
invite, your relay's address,
writes `~/.cookiebot/.env`, pairs you with Slack and starts the worker as a background service.
The model and GitHub account have defaults; change `AGENT_MODEL` or `GITHUB_ACCOUNT` in the `.env`
and run the install again. What that file sets wins over the same names in your shell, so a
`RELAY_URL` or `SLACK_BOT_TOKEN` another tool left there can't change where the worker connects.

Options: `--invite <token>` (from the invite; pairs with no code), `--relay <url>` (your relay; an
invite carries it), `--own-relay` (a relay of your own on this machine, see below), `--yes` (no questions: use the default workspace folder), `--dry-run` (show what
it would do, change nothing), `--skills <owner/repo>`, `--no-skills`, `--no-service`. With no terminal
(a script, CI, or an agent's shell), it runs as if given `--yes`, and stops if it doesn't know the
relay.

**Skills.** The installer installs the latest [skill-issue](https://github.com/User17745/skill-issue)
release: the skills Cookie's requests name (`slack-reply`, and the Jira and GitHub ones) plus a
few general ones. It installs **only the skills**: your `AGENTS.md` and `CLAUDE.md` are left alone,
and a skill you already have with the same name is kept (that one isn't installed; the installer
says so). `--skills <owner/repo>` installs another repo's latest release instead, built the same
way (e.g. your team's fork of skill-issue); invites carry it when the relay sets `RELAY_SKILLS`.
`--no-skills` skips the step.

The worker then tells you about new versions, but installs nothing by itself: once a day (and each
time it starts) it looks for a newer release of the same repo and, when there is one, DMs you once
for that version, with the repo, a link to its release notes and an **Install update** button.
Pressing it installs exactly that version (never a later one you haven't seen), the same way the
installer does, and says in the DM's thread how it went. Until your relay is updated (it needs
protocol revision 5), the DM has no button and names the command to run
instead: the installer again (`node ~/.cookiebot/app/scripts/install.mjs`; the DM gives the full path),
which installs the latest release, keeps your settings and restarts the worker. If `node` isn't
found, use the installer's own Node as in [doctor](#somethings-not-working-doctor). After a relay
restart, the button on an older DM says it has expired; the DM with the button names that command
too, so run it then.

Agent threads already open keep the old copy of a skill; new ones get the update. A skill the
installer put in is replaced as it is, so a change you made to one by hand is lost; your own skills
(same name, installed by you) stay as they are. The check only runs where the installer installed the
skills (not after `--no-skills`), and `SKILLS_AUTO_UPDATE=off` in `~/.cookiebot/.env` turns it off.
Any other value, including the `on` of older versions (which installed updates unattended), now means
the DM and button.

## Your own relay

The relay is what holds the Slack app's tokens and passes each person's messages to their own
worker. With `--own-relay`, the installer runs one on this machine, next to your worker, with a
Slack app you make. It's yours alone until you add teammates (below).

```sh
curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh -s -- --own-relay
```

```powershell
$env:INSTALL_ARGS="--own-relay"; irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex
```

**The Slack app.** The installer shows these steps when the relay has no tokens yet:

1. [Create the app](https://api.slack.com/apps?new_app=1&manifest_yaml=display_information%3A%0A%20%20name%3A%20Cookie%0A%20%20description%3A%20Passes%20each%20teammate's%20requests%20to%20their%20own%20coding%20agent%20and%20posts%20back%20its%20answer%2C%20PRs%2C%20screenshots%20and%20walkthroughs.%0A%20%20background_color%3A%20%22%238b5a2b%22%0Afeatures%3A%0A%20%20app_home%3A%0A%20%20%20%20home_tab_enabled%3A%20true%0A%20%20%20%20messages_tab_enabled%3A%20true%0A%20%20%20%20messages_tab_read_only_enabled%3A%20false%0A%20%20bot_user%3A%0A%20%20%20%20display_name%3A%20cook%0A%20%20%20%20always_online%3A%20true%0A%20%20agent_view%3A%0A%20%20%20%20agent_description%3A%20Passes%20your%20requests%20to%20your%20own%20coding%20agent%20and%20posts%20back%20its%20answer%2C%20PRs%20and%20screenshots.%0Aoauth_config%3A%0A%20%20scopes%3A%0A%20%20%20%20bot%3A%0A%20%20%20%20%20%20-%20chat%3Awrite%0A%20%20%20%20%20%20-%20chat%3Awrite.customize%0A%20%20%20%20%20%20-%20reactions%3Awrite%0A%20%20%20%20%20%20-%20files%3Awrite%0A%20%20%20%20%20%20-%20files%3Aread%0A%20%20%20%20%20%20-%20users%3Aread%0A%20%20%20%20%20%20-%20channels%3Aread%0A%20%20%20%20%20%20-%20groups%3Aread%0A%20%20%20%20%20%20-%20im%3Aread%0A%20%20%20%20%20%20-%20mpim%3Aread%0A%20%20%20%20%20%20-%20channels%3Ahistory%0A%20%20%20%20%20%20-%20groups%3Ahistory%0A%20%20%20%20%20%20-%20im%3Ahistory%0A%20%20%20%20%20%20-%20im%3Awrite%0A%20%20%20%20%20%20-%20mpim%3Ahistory%0A%20%20%20%20%20%20-%20assistant%3Awrite%0Asettings%3A%0A%20%20event_subscriptions%3A%0A%20%20%20%20bot_events%3A%0A%20%20%20%20%20%20-%20message.channels%0A%20%20%20%20%20%20-%20message.groups%0A%20%20%20%20%20%20-%20message.im%0A%20%20%20%20%20%20-%20message.mpim%0A%20%20%20%20%20%20-%20member_joined_channel%0A%20%20%20%20%20%20-%20member_left_channel%0A%20%20%20%20%20%20-%20app_home_opened%0A%20%20interactivity%3A%0A%20%20%20%20is_enabled%3A%20true%0A%20%20org_deploy_enabled%3A%20false%0A%20%20socket_mode_enabled%3A%20true%0A%20%20token_rotation_enabled%3A%20false%0A)
   (pick your workspace, then Create: this link fills in the settings from `slack-manifest.yaml`).
2. **Install App → Install to Workspace → Allow**, and copy the **Bot User OAuth Token** (`xoxb-…`).
3. **Basic Information → App-Level Tokens → Generate Token and Scopes**: any name, the
   `connections:write` scope, Generate. Copy the token (`xapp-…`).
4. In Slack, your profile → ⋮ → **Copy member ID** (`U…`): you're the relay's admin.

If your workspace needs an admin to approve new apps, Slack asks them first. One app is enough
for any number of relays over time, but only one relay can use it at once: Slack hands each
message to just one of the app's connections.

**An app made earlier** may lack the `member_joined_channel` and `member_left_channel` events. Add
them under **Event Subscriptions → Subscribe to bot events**, then reinstall when Slack asks. They
let the relay see at once that a channel has a second person in it. Without them it still notices
within a minute.

**What the installer does with them.** At a terminal it asks for the three values, without
showing them, and checks them with Slack. Without a terminal (`--yes`, or an agent's shell), it
writes `~/.cookiebot-relay/.env` with them blank and stops: fill them in there and run the
install again. They're never taken from options or your shell, so they don't end up in your shell
history or a chat. Then it starts the relay as a service, waits until it's connected to Slack, and
pairs your worker with it (`DM @<bot>: pair …`, as above).

- **Settings and data:** `~/.cookiebot-relay/` (`.env`, readable only by you, and `relay.db`).
  The port is 8787; if something else uses it, set `RELAY_PORT` there and run the install again.
- **Channels shared with another organisation** (Slack Connect): the relay doesn't take requests
  there; whoever tags the bot is told privately. To allow them, add `RELAY_ALLOW_EXTERNAL=on` to
  that `.env` and restart the relay (see RELAY.md, "Channels shared with another organisation").
- **Backups:** the relay copies `relay.db` to `~/.cookiebot-relay/backups` once a day and keeps
  the newest 14. Copy that folder off the machine now and then; `--uninstall` deletes it. See
  [RELAY.md](RELAY.md#backups) for settings and how to restore.
- **Logs:** `~/Library/Logs/cookiebot-relay.log` (macOS), `journalctl --user -u cookiebot-relay -f`
  (Linux), `%USERPROFILE%\.cookiebot-relay\relay.log` (Windows).
- **Updating:** the same one-line install, without `--own-relay`: it remembers, and restarts the
  relay on the new version too.
- **Admin page:** the installer turns it on. When the relay's `.env` has no `RELAY_ADMIN_PASSWORD`
  (or one shorter than 12 characters), it writes a random one there; one you set yourself is kept as
  it is. The summary prints the address and where the password is:
  `Admin page: http://127.0.0.1:8788 (on this machine only)`, or with `RELAY_ADMIN_HOSTS` set, those
  `https://` addresses too ("through your proxy"). Open it in a browser on this machine
  and sign in with `RELAY_ADMIN_PASSWORD` from `~/.cookiebot-relay/.env`. To change the password,
  edit that line and run the install again, which restarts the relay; `RELAY_ADMIN_PORT=0` there
  turns the page off. To open it from
  another device, see [RELAY.md](RELAY.md#admin-page).
- **Admin commands:** the summary prints the command form and the commands, e.g.
  `RELAY_ENV_FILE="$HOME/.cookiebot-relay/.env" node ~/.cookiebot/app/src/relay/main.ts list`
  (on Windows, `$env:RELAY_ENV_FILE="…"; & node "…\main.ts" list`). It lists `list`,
  `allow <member ID>`, `invite <member ID>`, `revoke <member ID>`, `unpair <member ID>`,
  `uninvite <member ID>`, `audit [n]`, `events [n]`, `pause <channel ID | all> [reason] [--for 1h]`,
  `resume <channel ID | all>`, `backup`, `status` (is the relay up?) and `help`.
  The relay's own messages (usage, "Undo: … resume …") print the same form. `list`, `audit` and
  `events` take `--json`; `revoke`, `unpair` and `pause all` ask first in a terminal (`--yes` skips
  that). See [RELAY.md](RELAY.md#admin-commands).
- A relay this installer didn't set up (one you run by hand) is left alone: `--own-relay` stops
  and says so, and `--uninstall` doesn't touch it. To move a hand-run relay over to the
  installer, keeping its pairings, see
  [HOSTING.md](HOSTING.md#move-a-hand-run-relay-to-a-release).

### Adding teammates

Your relay listens on this machine only (`ws://127.0.0.1:8787`). For teammates to reach it, give
it a public HTTPS address with a tunnel to `localhost:8787` (for example Cloudflare Tunnel or
`tailscale funnel`), set `RELAY_PUBLIC_URL` in `~/.cookiebot-relay/.env` to that address, and
run the install again (until then, invites, including those sent from the admin page, carry this
machine's own address, which teammates can't use). Then invite each teammate: Allow on the admin
page DMs them their install command (if the DM fails, the page shows it for you to send), or the
admin command's `invite <member ID>` prints it for you to send them. Your own worker keeps using the
relay on this machine. [HOSTING.md](HOSTING.md) has the tunnel steps and how to check it from
outside; [RELAY.md](RELAY.md) says how the relay works.

## Installing with a coding agent

You can ask your coding agent (Claude Code, Codex, …) to do the install. It's tested end to end
with Claude Code and an invite on a fresh Linux machine; on Windows the agent needs you to
install T3 Code first, and on any machine you need to be signed in to Claude. The install goes on
the machine where the agent runs its commands, which for a remote session isn't your laptop.

Paste this to your agent, with your invite command (if you have one) and folder filled in:

```
Please set up Cookie on this machine for me, so I can ask my coding agent from Slack, Jira and GitHub.

Follow the "Installing with a coding agent" section of this guide:
https://raw.githubusercontent.com/User17745/cookie/main/docs/INSTALL.md

My invite command (from Cookie's DM, if my team already runs Cookie; leave empty to set up my own relay):
<paste here>

My workspace folder (where my repos are; leave empty for the default):
<e.g. ~/code>

Ask me before anything only I can do: installing T3 Code, signing in, making the Slack app and filling in its tokens, or sending the pairing code in Slack and confirming it.
```

The invite's token goes to your agent's model provider with the prompt. It works once and the
agent uses it straight away, but if you'd rather not, leave it out and pair with a code. With your
own relay, you put the Slack app's tokens in a file yourself, so you don't paste them to the agent.

**For the agent:**

1. **Check what only the person can do, first, and ask them for what's missing:**
   - An invite command from the bot's DM, or confirmation that the admin has allowed them (then
     they pair with a code in step 4). Don't print or share the invite's token. If they left the
     invite empty to set up their own relay, use `--own-relay` in step 3 instead.
   - On macOS and Windows, the T3 Code app: `~/.t3/bin/t3` (`t3.cmd` on Windows) exists once
     it's installed and opened. If it's missing, ask them to install it from https://t3.codes and
     open it; the installer can't do this for them without a terminal.
   - Claude Code signed in: `claude auth status`. If it's signed out, ask them to run `claude`
     once and sign in.
2. **The workspace folder**, if they named one: put `WORKER_WORKSPACE=<folder>` in
   `~/.cookiebot/.env` before installing (create the file if needed). The installer keeps it and
   asks nothing. Otherwise it uses `~/.cookiebot/workspace`.
3. **Run the install with `--yes`**, so it never waits on a question even if your shell has a
   terminal. With an invite, run the invite's command as it is and add `--yes`: on macOS / Linux
   append it after the token (`… | sh -s -- --invite <token> --yes`); on Windows add it to
   `INSTALL_ARGS` (`$env:INSTALL_ARGS="--invite <token> --yes"`). Without an invite, ask the
   person for their relay's address and add it:
   `curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh -s -- --relay <address> --yes`, or on Windows
   `$env:INSTALL_ARGS="--relay <address> --yes"; irm https://raw.githubusercontent.com/User17745/cookie/main/install.ps1 | iex`.
   For their own relay, use `… | sh -s -- --own-relay --yes` (Windows:
   `$env:INSTALL_ARGS="--own-relay --yes"`). The first run stops with the steps for making a
   Slack app and the file for its values: show them the steps, and ask them to put the values in
   that file themselves (never paste tokens into the chat), then run it again.
   It can take several minutes, so run it where you can read its output as it comes.
4. **Pairing without an invite:** the install prints `DM @<bot>: pair XXXX-XXXX` and waits. Show
   the person that line exactly, and ask them to send it as a DM to the bot in Slack, then press
   **Confirm** on the bot's reply if the machine it describes is this one. The code expires after
   10 minutes; if it does (or they press Cancel), the install stops and says pairing failed: run
   it again for a new code.
5. **If it stops**, it prints what's wrong and the one thing to do next. Do it if you can, or ask
   the person when only they can (signing in, sudo's password, installing the T3 app), then run
   the install again. Running it again is always safe.
6. **Check it worked:** `node ~/.cookiebot/app/src/index.ts --doctor` (Windows:
   `node "$env:USERPROFILE\.cookiebot\app\src\index.ts" --doctor`) should show no ❌. If `node`
   isn't found, the installer put its own in `~/.cookiebot/node/bin`: put that first on `PATH`
   and run it again (see [doctor](#somethings-not-working-doctor)). Tell the
   person what it reports, including any ⚠️ (for example, GitHub off because `gh` isn't signed
   in), and that the bot DMs them "Paired" with a first thing to try.

## T3 Code's telemetry

T3 Code sends usage data unless `T3CODE_TELEMETRY_ENABLED` is `false`. The installer turns it off
only on a T3 Code it set up, and leaves one you already had as you set it:

- **The services it writes:** the worker's own, and on Linux the `t3 serve` service it sets up
  when there's no T3 Code yet.
- **macOS / Windows, when T3 Code wasn't installed before this run:** a marked block in your
  shell's startup file (`~/.zshenv` for zsh; `~/.bash_profile` or `~/.profile` for bash), which
  the desktop app reads, or on Windows a user environment variable (`setx`). Quit and reopen T3 Code
  once for it to apply. `--uninstall` removes either again.

If `T3CODE_TELEMETRY_ENABLED` is already set, it's left as it is.

## Your workspace folder

The agent starts every request in the workspace folder (default `~/.cookiebot/workspace`), so it
only knows about what's there. Pick a folder that holds, or points to, the repos you work on, with
an `AGENTS.md` saying which repo is which, where worktrees go, and which test accounts or dev URLs
to use. Your existing projects folder is usually the right choice. You can change it later in
`~/.cookiebot/.env` (`WORKER_WORKSPACE`) and restart the worker.

Changing it keeps your history: the worker's database is `~/.cookiebot/cookiebot.db`, not in the
workspace (set `WORKER_DB` to put it elsewhere). Versions before 0.60 kept it in the workspace, as
`cookiebot.db`; the worker moves that one to `~/.cookiebot` on its first start, unless there's
already one there. On each start the worker also adds the workspace to T3 Code as a project (if T3
Code is open; otherwise the first request does), and keeps its own `.cookiebot` folder in the
workspace out of git with a `.gitignore`.

## Agent access

Your agent runs with the permissions T3 Code gives new threads: **Settings > Default permissions**
in T3 Code (a project can override it). Cookie doesn't change it, and the `t3` CLI can't set it per
thread.

- **Full access** (`full-access`, T3's built-in default): the agent runs commands and edits files
  without asking, as you, with your `gh`, `jira`, SSH and cloud logins. Requests carry other
  people's text: the Slack conversation, messages you link, files, tickets and PRs. Cookie quotes
  that text and keeps it apart from your request, but a model can still be talked into something
  by text written to trick it. With full access, nothing stops it before it acts.
- **Supervised** (`approval-required`): the agent asks before it runs a command. The run waits,
  and Cookie posts "✋ I need something from you…" in the Slack thread with a link to approve it in
  T3 Code. You can't approve from Slack itself. Slower, but you see each command first.

Pick the one you're comfortable with. `doctor` looks at the newest T3 thread in your workspace and
warns while it runs with Full access. With no threads yet, or output it can't read, it says it
can't tell.

## Pairing

With an invite, there's nothing to do: the install pairs you, and the bot DMs you "Paired".

Without one, during install you'll see something like:

```
DM @<bot>: pair 4829-1137
```

Send exactly that as a DM to the bot in Slack. The bot replies with the machine that asked (its
IP address, version and when the code was made) and **Confirm** / **Cancel** buttons. Press
Confirm only if that's the machine you're setting up; nothing is paired before you do. If you
didn't ask for it (someone sent you a code to DM, say), press Cancel and tell the admin. The
installer carries on once you confirm. Codes expire after 10 minutes. Your key stays on your
machine (`~/.cookiebot/key`); nobody else sees it.

The bot also DMs you when a different machine is paired as you, or another machine connects with
your key, with its IP address and when. If that wasn't you, tell the admin and DM the bot
`unpair`. When the relay disconnects your worker for good (it's too old for the relay, or your
pairing was removed), the bot DMs you why and what to do, at most once a day. When your worker is
older than the relay but still works, it DMs you once to update it (once per protocol revision).
When your worker is on an older release than the relay, it DMs you the version that's out and the
one-line update to run, at most once a week until you update.

An invite that's expired, was already used or was cancelled by the admin falls back to a code. If pairing fails, check the
admin has allowed you, then re-pair:

```sh
WORKER_ENV_FILE="$HOME/.cookiebot/.env" node "$HOME/.cookiebot/app/src/index.ts" --pair
```

```powershell
$env:WORKER_ENV_FILE="$env:USERPROFILE\.cookiebot\.env"; node "$env:USERPROFILE\.cookiebot\app\src\index.ts" --pair
```

Then run the installer again to set up the service. Running it again is always safe; it backs up
your old `.env` first and keeps the settings you added.

The worker remembers whose it is (`~/.cookiebot/owner`, saved at pairing). If the relay ever says
it belongs to someone else, the worker stops and its log says `the relay says this machine belongs
to …, but it was paired to …`. If that's right (you're handing the machine over), pair again as
above; if not, tell whoever runs the relay.

**The relay refused the worker** (unpaired or revoked, another machine with the same key, or a
worker too old for the relay): the worker's log says why and what to do, on a line starting
`stopping:`. The service starts it again, and it waits before reconnecting (5 minutes, longer each
time it's refused in a row) with a line starting `waiting … before connecting`. Pairing again
(`--pair`, above) or, for a worker too old for the relay, updating (the install command) fixes it,
and the waiting worker connects within 30 seconds. While `--pair` runs, the service waits for it
rather than connect with the same key. A machine the relay no longer knows (you paired another
machine, or were unpaired) stops for good on its next try, and the service leaves it stopped. Pair
it again with `--pair` (above), then run the installer again to start it: `--pair` only pairs.

Another machine with the same key (a copied `~/.cookiebot`): each connection replaces the other.
The first time, the worker restarts after a wait; replaced again, it stays stopped, with a log line
saying another machine is using this key. Stop the worker on one of them, then run the installer
again on the one you keep to start it (`--pair` won't help: it would only knock the other one off
again).

## Updating

Run the same one-line install again: it pulls the latest release (each version merged to `main`
becomes a GitHub release, `vX.Y.Z`), re-runs the installer (keeping
your settings and pairing) and restarts the worker (on Windows it ends the running `cookiebot` task and starts it again).

### Settings you added are kept

The installer writes the settings it manages (`RELAY_URL`, `AGENT_MODEL`, `WORKER_WORKSPACE`,
`T3_BIN`, `GITHUB_ACCOUNT` and the GitHub App's two settings) and carries every other line over as
it was, under "Kept from the previous file", for example `GITHUB_AUTO_REVIEW=on` or `JIRA_*`. The
old file is still backed up first, as `.env.<date>-<time>`. It writes no `JIRA_*` setting itself:
Jira watches every `jira` CLI profile and project unless you add `JIRA_PROFILE` or `JIRA_PROJECTS`
to narrow it, or `JIRA=off`.

## Cookie's GitHub App (optional)

With a GitHub App, Cookie's comments on GitHub show as the App instead of you (see GITHUB.md,
"Posting as Cookie"). The installer sets it up from the App ID and its private key:

```sh
node ~/.cookiebot/app/scripts/install.mjs --github-app-id <app id> --github-app-key ~/Downloads/<app>.private-key.pem
```

- **Each teammate uses their own App, or none.** Never copy someone else's key: it can post,
  edit and close things in every repo the App is installed on, as the App, in anyone's name (see
  GITHUB.md, "One App per person").
- It checks with GitHub that the key belongs to that App, copies the key to
  `~/.cookiebot/github-app.pem` (readable only by you), and writes `GITHUB_APP_ID` and
  `GITHUB_APP_KEY_FILE`. You can delete the downloaded file afterwards.
- Run interactively, it asks for the App ID instead. Re-running keeps what's set.
- If GitHub rejects the key, or there's no key, the App isn't written and Cookie posts as you.

**New machine, or the key is lost:** the key can always be replaced. On the App's settings page
(github.com → Settings → Developer settings → GitHub Apps → your App → Private keys), generate a new
key, then run the command above with it. If the old machine was lost, delete its key on that page
too. The App's install on your org belongs to the App, so nothing else needs redoing.

## Something's not working: `doctor`

```sh
node ~/.cookiebot/app/src/index.ts --doctor
```

If you have no `node` of your own, the installer put one in `~/.cookiebot/node/bin`. Put it first on
`PATH`, not just in the command, since T3 Code's check runs `node` too:

```sh
PATH="$HOME/.cookiebot/node/bin:$PATH" node ~/.cookiebot/app/src/index.ts --doctor
```

It checks this machine's worker and changes nothing: the version, the workspace folder, the key
(and that only you can read it), the relay (up, and connected to Slack), whether this key is paired
and a worker is connected with it now, the background service, T3 Code (running, and the workspace is
a project), the permissions your agent's threads run with (see [Agent access](#agent-access)), the team skills, which `jira` profiles and projects Jira is watching, and the `gh` and
`jira` logins it uses. Anything that isn't right comes
with the one thing to do next:

```
✅ Relay: https://cookie.example.com is up and connected to Slack
❌ Pairing: paired, but no worker is connected with this key right now
   → Start the background service (see Service below), or run `pnpm start`
⚠️  Service: com.cookiebot.worker isn't loaded
   → Re-run the installer, or run `pnpm start` in a terminal
```

It exits with 1 when something needs fixing. It asks the relay through `GET /me` with your key, so
it doesn't take over your worker's connection. A relay older than this check can't answer that
part; the doctor says so as a warning.

## Clearing old files: `cleanup`

```sh
node ~/.cookiebot/app/src/index.ts --cleanup            # preview
node ~/.cookiebot/app/src/index.ts --cleanup --yes      # remove
node ~/.cookiebot/app/src/index.ts --cleanup --days 30  # keep a month
```

Two folders grow with every request, both in `.cookiebot/` inside your workspace: `inbox/` (files
downloaded from Slack for the agent; text files are masked, images and PDFs **aren't**) and `runs/<request>/` (each request's outputs
folder). Folders of yours in the workspace itself are never touched. `cleanup` lists
what hasn't changed in 14 days (or `--days`), with sizes, and removes it only with `--yes`. A
request that's still queued or running keeps its folder, and nothing in Slack, Jira, GitHub or T3 is
touched. `doctor` suggests it once the inbox holds more than 500 batches.

The worker also trims `runs/` on its own, at start and every six hours. Agents clone repos and
install packages in a request's outputs folder (a PR review's `security-review` clone, node_modules),
up to a few GB each. Once a request has been quiet for 2 days, any folder over 50 MB directly inside
its outputs folder is removed. Small files (reports, screenshots, logs) stay until `cleanup`. A
request that's queued, running, waiting on your answer or an open draft (committed locally, no PR
yet) is left alone, and so is anything in `runs/` that isn't a request's folder. A later follow-up
just clones again.

## Logs

| OS | Where |
| --- | --- |
| macOS | `~/Library/Logs/cookiebot.log` |
| Linux | `journalctl --user -u cookiebot -f` |
| Windows | `%USERPROFILE%\.cookiebot\worker.log` |

On Linux, the installer turns on `loginctl enable-linger` so the worker keeps running while you're
logged out (uninstalling turns it off again, unless it was already on). If your system doesn't allow
that, it says to run `sudo loginctl enable-linger $USER`.

### Stopping the worker (macOS)

Next to the worker, the installer sets up a small watchdog (`com.cookiebot.watchdog`). Every 2
minutes it loads the worker's job again if something has unloaded it (it once vanished after a
sleep, #110), and logs a line saying so. It never restarts a worker that's loaded and has stopped
on purpose. So a plain `launchctl bootout` comes back within 2 minutes. To stop the worker until
you start it again:

```sh
launchctl disable gui/$(id -u)/com.cookiebot.worker
launchctl bootout gui/$(id -u)/com.cookiebot.worker
```

To start it again, `launchctl enable` the same name, then
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.cookiebot.worker.plist`, or run the
installer again. `doctor` has a Watchdog line. Stopping it this way closes its connection
cleanly, so 10 minutes later the relay DMs you that it stopped (see below); that's expected.

If the worker stops and doesn't come back within 10 minutes, the relay DMs you, and again when
it's back. Only a clean close the relay receives counts as a stop:

- Shutting down or logging out closes it cleanly, so it counts: you get the "stopped" DM 10
  minutes later and the "back" DM at your next login.
- A sleeping Mac or a dropped network isn't a stop, so it doesn't alert. Neither does a worker
  that stops while the network is down: the relay never sees it close.

## Uninstall

The installer's summary prints the command. With the installer's own Node (`~/.cookiebot/node`) or
your own:

```sh
node ~/.cookiebot/app/scripts/install.mjs --uninstall             # add --dry-run to see what it would do
```

On Windows: `node "$env:USERPROFILE\.cookiebot\app\scripts\install.mjs" --uninstall`.

It undoes what the installer did: stops and removes the worker's service and its watchdog, and your own relay if
the installer set one up (its service and `~/.cookiebot-relay`, with the tokens and pairings; the
Slack app stays). On Linux it also removes the T3 Code service it set up, and turns off
`enable-linger` if it was the installer that turned it on. It removes the telemetry setting it
added, and deletes `~/.cookiebot`: your settings, your key, the app, and the default workspace. Copy out anything you
want to keep first.

Your history goes with it: the worker's database is `~/.cookiebot/cookiebot.db`.

It leaves alone what's yours: a workspace folder outside `~/.cookiebot` (with the worker's
`.cookiebot` folder there, and a `cookiebot.db` from before 0.60 that was never moved; delete them
if you like), the skills (your agents
may use them), Claude Code, T3 Code and your other tools. The pairing stops working once the key is
gone; your admin can remove you (Revoke on the relay's admin page, or its revoke command).
