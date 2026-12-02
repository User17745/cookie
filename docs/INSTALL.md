# Installing your worker

Cookie is one Slack app. Your messages to it are routed to **your** worker: a program on your own
machine that runs agents with your own Claude seat through T3 Code. This guide sets that up on
macOS, Linux or Windows.

In Slack you tag the bot by the app's bot name, written `@<bot>` below.

## Before you start

1. **Get an invite.** Ask the admin: they allow you on the admin page (or run
   `pnpm relay invite <your member ID>`), and the bot DMs you an invite. It holds the install
   command for your OS with a one-use token, so the install pairs you by itself: there's no code
   to DM. Run it as it is, and don't share it: anyone who runs it gets paired as you. It expires
   after 7 days; ask again for a new one.

   Without an invite, the admin can still allow you with `pnpm relay allow <your member ID>`
   (Slack: your profile, then "⋮", then "Copy member ID"), and you pair with a code (see Pairing).
   You also need your relay's address from them: there's no default relay. Tagging the bot before
   you're set up shows it too.

2. **What you need.** At least 2 GB of memory: T3 Code and the agent together don't fit in 1 GB
   (T3 Code gets killed and the agent never answers). The installer installs what's missing and
   leaves what's there:
   - **git** and **Node 24 or newer.** On macOS and Linux, missing Node goes in
     `~/.cookiebot/node`, just for this app. Missing git comes from apt or dnf on Linux (with
     sudo), and from winget on Windows (`Git.Git`, with Node as `OpenJS.NodeJS.LTS`). On macOS,
     missing git opens Apple's Command Line Tools window and the install stops: click Install,
     then run the install again.
   - **Claude Code**, signed in with your own seat. A missing one is installed with Anthropic's
     installer (`claude.ai/install.sh`, or `install.ps1` on Windows). Signing in is up to you: run
     `claude` once. The install stops if `claude auth status` says it's signed out.
   - **T3 Code.** On macOS and Windows, install the app from https://t3.codes and open it once.
     Run in a terminal without `--yes`, the installer opens that page and waits for the app; with
     `--yes`, or with no terminal, it stops instead and says to install it. On Linux, the installer
     sets up the `t3` CLI and a background `t3 serve`. Before pairing, the installer asks the agent
     for a one-word reply through T3, with your model, and stops if none comes. This leaves a
     "Setup check" thread in T3 each time it runs.
   - Optional: the **GitHub CLI**, signed in (`gh auth login`), for GitHub issues and PRs. A
     missing one is installed with brew (macOS, when brew is there), winget (Windows) or your
     distro's package (Linux, with sudo). On Linux with `--yes` or no terminal, it only tries sudo
     without a password (`sudo -n`), so it may be skipped with a warning. Without gh, or without
     a sign-in, GitHub stays off; sign in later and run the install again to turn it on.
   - Optional: the `jira`, `ntn` (Notion) and `aws` CLIs. The installer only checks for them.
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
invite carries it), `--yes` (no questions: use the default workspace folder), `--dry-run` (show what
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

## Installing with a coding agent

You can ask your coding agent (Claude Code, Codex, …) to do the install. It's been tried end to
end once, with Claude Code and an invite on a fresh Linux machine; on macOS and Windows the agent
needs you to install T3 Code first. The install goes on the machine where the agent runs its
commands, which for a remote session isn't your laptop.

Paste this to your agent, with your invite command and folder filled in:

```
Please set up Cookie on this machine for me, so I can ask my coding agent from Slack, Jira and GitHub.

Follow the "Installing with a coding agent" section of this guide:
https://raw.githubusercontent.com/User17745/cookie/main/docs/INSTALL.md

My invite command (from Cookie's DM; leave empty if I don't have one):
<paste here>

My workspace folder (where my repos are; leave empty for the default):
<e.g. ~/code>

Ask me before anything only I can do: installing T3 Code, signing in, or sending the pairing code in Slack.
```

The invite's token goes to your agent's model provider with the prompt. It works once and the
agent uses it straight away, but if you'd rather not, leave it out and pair with a code.

**For the agent:**

1. **Check what only the person can do, first, and ask them for what's missing:**
   - An invite command from the bot's DM, or confirmation that the admin has allowed them (then
     they pair with a code in step 4). Don't print or share the invite's token.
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
   It can take several minutes, so run it where you can read its output as it comes.
4. **Pairing without an invite:** the install prints `DM @<bot>: pair XXXX-XXXX` and waits. Show
   the person that line exactly, and ask them to send it as a DM to the bot in Slack. The code
   expires after 10 minutes; if it does, run the install again for a new one.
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

## Pairing

With an invite, there's nothing to do: the install pairs you, and the bot DMs you "Paired".

Without one, during install you'll see something like:

```
DM @<bot>: pair 4829-1137
```

Send exactly that as a DM to the bot in Slack. The installer carries on once the relay confirms.
Codes expire after 10 minutes. Your key stays on your machine (`~/.cookiebot/key`); nobody else
sees it.

An invite that's expired or was already used falls back to a code. If pairing fails, check the
admin has allowed you, then re-pair:

```sh
WORKER_ENV_FILE="$HOME/.cookiebot/.env" node "$HOME/.cookiebot/app/src/index.ts" --pair
```

```powershell
$env:WORKER_ENV_FILE="$env:USERPROFILE\.cookiebot\.env"; node "$env:USERPROFILE\.cookiebot\app\src\index.ts" --pair
```

Then run the installer again to set up the service. Running it again is always safe; it backs up
your old `.env` first and keeps the settings you added.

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
a project), the team skills, which `jira` profiles and projects Jira is watching, and the `gh` and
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
downloaded from Slack for the agent, **not masked**) and `runs/<request>/` (each request's outputs
folder). Folders of yours in the workspace itself are never touched. `cleanup` lists
what hasn't changed in 14 days (or `--days`), with sizes, and removes it only with `--yes`. A
request that's still queued or running keeps its folder, and nothing in Slack, Jira, GitHub or T3 is
touched. `doctor` suggests it once the inbox holds more than 500 batches.

## Logs

| OS | Where |
| --- | --- |
| macOS | `~/Library/Logs/cookiebot.log` |
| Linux | `journalctl --user -u cookiebot -f` |
| Windows | `%USERPROFILE%\.cookiebot\worker.log` |

On Linux, the installer turns on `loginctl enable-linger` so the worker keeps running while you're
logged out (uninstalling turns it off again, unless it was already on). If your system doesn't allow
that, it says to run `sudo loginctl enable-linger $USER`.

## Uninstall

The installer's summary prints the command. With the installer's own Node (`~/.cookiebot/node`) or
your own:

```sh
node ~/.cookiebot/app/scripts/install.mjs --uninstall             # add --dry-run to see what it would do
```

On Windows: `node "$env:USERPROFILE\.cookiebot\app\scripts\install.mjs" --uninstall`.

It undoes what the installer did: stops and removes the worker's service (and, on Linux, the T3 Code
service it set up, and `enable-linger` if it was the installer that turned it on), removes the
telemetry setting it added, and deletes
`~/.cookiebot`: your settings, your key, the app, and the default workspace. Copy out anything you
want to keep first.

It leaves alone what's yours: a workspace folder outside `~/.cookiebot` (with the worker's
`cookiebot.db` and its `.cookiebot` folder there; delete them if you like), the skills (your agents
may use them), Claude Code, T3 Code and your other tools. The pairing stops working once the key is
gone; your admin removes it with `pnpm relay revoke <your Slack member ID>`.
