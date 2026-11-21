# Installing your Slacko

Slacko is one Slack app. Your messages to it are routed to **your** Slacko: a worker on your own
machine that runs agents with your own Claude seat through T3 Code. This guide sets that up on
macOS, Linux or Windows.

## Before you start

1. **Ask the admin to allow you.** They run this on the relay, with your Slack member ID (Slack:
   your profile, then "⋮", then "Copy member ID"):

   ```sh
   pnpm relay allow U0123ABCD
   ```

2. **Install these:**
   - **Node 24 or newer** (`node --version`). https://nodejs.org
   - **GitHub CLI**, signed in: `gh auth login`, then check with `gh auth status`. Your account needs
     read access to `User17745/slacko` and `User17745/skill-issue`.
   - **T3 Code**, from https://t3.codes. Open it once (that installs its `t3` command) and sign in
     to Claude with your own seat.
   - Optional: the `jira`, `ntn` (Notion) and `aws` CLIs. The installer only checks for them.

## Install

The repo is private, so `git` needs your GitHub login to clone it. `gh auth setup-git` (once)
lets `git` use the account `gh` is signed in to.

macOS / Linux:

```sh
gh auth setup-git
git clone https://github.com/User17745/slacko.git "$HOME/.slacko/app"
node "$HOME/.slacko/app/scripts/install.mjs"
```

Windows (PowerShell):

```powershell
gh auth setup-git
git clone https://github.com/User17745/slacko.git "$env:USERPROFILE\.slacko\app"
node "$env:USERPROFILE\.slacko\app\scripts\install.mjs"
```

If the clone says "Repository not found", the account `gh` is signed in to doesn't have access
yet: check `gh auth status` and ask the admin to add it.

The installer checks your tools, installs Slacko's dependencies and the team skills, asks for your
model and workspace folder, writes `~/.slacko/.env`, pairs you with Slack and starts Slacko as a
background service.

Options: `--yes` (no questions, use defaults), `--dry-run` (show what it would do, change nothing),
`--no-skills`, `--no-service`, `--relay <url>`.

## Your workspace folder

The agent starts every request in the workspace folder (default `~/.slacko/workspace`), so it only
knows about what's there. Pick a folder that holds, or points to, the repos you work on, with an
`AGENTS.md` saying which repo is which, where worktrees go, and which test accounts or dev URLs to
use. Your existing projects folder is usually the right choice. You can change it later in
`~/.slacko/.env` (`SLACKO_WORKSPACE`) and restart Slacko.

## Pairing

During install you'll see something like:

```
DM @slacko: pair 4829-1137
```

Send exactly that as a DM to @slacko in Slack. The installer carries on once the relay confirms.
Codes expire after 10 minutes. Your key stays on your machine (`~/.slacko/key`); nobody else sees
it.

If pairing fails, check the admin has allowed you, then re-pair:

```sh
SLACKO_ENV_FILE="$HOME/.slacko/.env" node "$HOME/.slacko/app/src/index.ts" --pair
```

```powershell
$env:SLACKO_ENV_FILE="$env:USERPROFILE\.slacko\.env"; node "$env:USERPROFILE\.slacko\app\src\index.ts" --pair
```

Then run the installer again to set up the service. Running it again is always safe; it backs up
your old `.env` first.

## Updating

```sh
git -C ~/.slacko/app pull
node ~/.slacko/app/scripts/install.mjs
```

On Linux, then run `systemctl --user restart slacko.service`. On Windows, sign out and back in (or
end and re-run the `Slacko` task) so the new code is picked up.

## Logs

| OS | Where |
| --- | --- |
| macOS | `~/Library/Logs/slacko.log` |
| Linux | `journalctl --user -u slacko -f` |
| Windows | `%USERPROFILE%\.slacko\worker.log` |

On Linux, run `loginctl enable-linger $USER` once if Slacko should keep running while you're logged
out.

## Uninstall

The last command in each block removes your settings, your key, the app folder and the default
workspace (`~/.slacko/workspace`). Copy out anything you want to keep first.

macOS:

```sh
launchctl bootout gui/$(id -u)/com.slacko.worker
rm ~/Library/LaunchAgents/com.slacko.worker.plist
rm -rf ~/.slacko
```

Linux:

```sh
systemctl --user disable --now slacko.service
rm ~/.config/systemd/user/slacko.service
systemctl --user daemon-reload
rm -rf ~/.slacko
```

Windows (PowerShell):

```powershell
schtasks /End /TN Slacko
schtasks /Delete /TN Slacko /F
Remove-Item -Recurse -Force "$env:USERPROFILE\.slacko"
```

Ask the admin to run `pnpm relay revoke <your member ID>` too, or DM @slacko `unpair`.
