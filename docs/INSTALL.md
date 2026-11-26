# Installing your worker

Cookie is one Slack app. Your messages to it are routed to **your** worker: a program on your own
machine that runs agents with your own Claude seat through T3 Code. This guide sets that up on
macOS, Linux or Windows.

In Slack you tag the bot by the app's bot name, written `@<bot>` below.

## Renamed from Slacko

If you installed it under its old name (`~/.slacko`), update in place:

```sh
git -C ~/.slacko/app pull
node ~/.slacko/app/scripts/install.mjs
```

The installer stops the old service, moves `~/.slacko` to `~/.cookiebot`, renames the settings in
`.env` (`SLACKO_WORKSPACE` becomes `WORKER_WORKSPACE`, and so on) and the database
(`slacko.db` becomes `cookiebot.db`), and sets up the new service. Your key moves with the folder,
so you stay paired. Don't clone into `~/.cookiebot` first: the move is skipped when that folder
already exists.

## Before you start

1. **Ask the admin to allow you.** They run this on the relay, with your Slack member ID (Slack:
   your profile, then "⋮", then "Copy member ID"):

   ```sh
   pnpm relay allow U0123ABCD
   ```

2. **Install these:**
   - **Node 24 or newer** (`node --version`). https://nodejs.org
   - **GitHub CLI**, signed in: `gh auth login`, then check with `gh auth status`. Your account needs
     read access to `User17745/cookie` and `User17745/skill-issue`.
   - **T3 Code**, from https://t3.codes. Open it once (that installs its `t3` command) and sign in
     to Claude with your own seat.
   - Optional: the `jira`, `ntn` (Notion) and `aws` CLIs. The installer only checks for them.

## Install

The repo is private, so `git` needs your GitHub login to clone it. `gh auth setup-git` (once)
lets `git` use the account `gh` is signed in to.

macOS / Linux:

```sh
gh auth setup-git
git clone https://github.com/User17745/cookie.git "$HOME/.cookiebot/app"
node "$HOME/.cookiebot/app/scripts/install.mjs"
```

Windows (PowerShell):

```powershell
gh auth setup-git
git clone https://github.com/User17745/cookie.git "$env:USERPROFILE\.cookiebot\app"
node "$env:USERPROFILE\.cookiebot\app\scripts\install.mjs"
```

If the clone says "Repository not found", the account `gh` is signed in to doesn't have access
yet: check `gh auth status` and ask the admin to add it.

The installer checks your tools, installs the worker's dependencies and the team skills, asks for
your model and workspace folder, writes `~/.cookiebot/.env`, pairs you with Slack and starts the
worker as a background service.

Options: `--yes` (no questions, use defaults), `--dry-run` (show what it would do, change nothing),
`--no-skills`, `--no-service`, `--relay <url>`.

## Your workspace folder

The agent starts every request in the workspace folder (default `~/.cookiebot/workspace`), so it
only knows about what's there. Pick a folder that holds, or points to, the repos you work on, with
an `AGENTS.md` saying which repo is which, where worktrees go, and which test accounts or dev URLs
to use. Your existing projects folder is usually the right choice. You can change it later in
`~/.cookiebot/.env` (`WORKER_WORKSPACE`) and restart the worker.

## Pairing

During install you'll see something like:

```
DM @<bot>: pair 4829-1137
```

Send exactly that as a DM to the bot in Slack. The installer carries on once the relay confirms.
Codes expire after 10 minutes. Your key stays on your machine (`~/.cookiebot/key`); nobody else
sees it.

If pairing fails, check the admin has allowed you, then re-pair:

```sh
WORKER_ENV_FILE="$HOME/.cookiebot/.env" node "$HOME/.cookiebot/app/src/index.ts" --pair
```

```powershell
$env:WORKER_ENV_FILE="$env:USERPROFILE\.cookiebot\.env"; node "$env:USERPROFILE\.cookiebot\app\src\index.ts" --pair
```

Then run the installer again to set up the service. Running it again is safe; it backs up
your old `.env` first. But see "Settings the installer doesn't keep" below.

## Updating

```sh
git -C ~/.cookiebot/app pull
node ~/.cookiebot/app/scripts/install.mjs
```

On Linux, then run `systemctl --user restart cookiebot.service`. On Windows, sign out and back in
(or end and re-run the `cookiebot` task) so the new code is picked up.

### Settings the installer doesn't keep

The installer writes `.env` from scratch with only the settings it knows: `RELAY_URL`,
`AGENT_MODEL`, `WORKER_WORKSPACE`, `T3_BIN` and `GITHUB_ACCOUNT`. Anything you added by hand is
**dropped** on every run, for example:

- `GITHUB_AUTO_REVIEW=on` (automatic reviews when your review is requested)
- `GITHUB_APP_ID` and `GITHUB_APP_KEY_FILE` (posting as Cookie's GitHub App)
- `GITHUB=off`, `GITHUB_REVIEW_BOTS`, `GITHUB_MAX_ROUNDS` and the other GitHub settings
- `JIRA_*` (Jira support)
- tuning such as `MAX_CONCURRENT_RUNS`

Your old file is kept next to it as `.env.<date>-<time>`. After running the installer, copy those
lines back from it into `.env`, then restart the worker:

```sh
ls -t ~/.cookiebot/.env.*                    # the newest backup is first
grep -E '^(GITHUB_|JIRA_)' ~/.cookiebot/.env.<date>-<time> >> ~/.cookiebot/.env
launchctl kickstart -k gui/$(id -u)/com.cookiebot.worker   # macOS
```

## Logs

| OS | Where |
| --- | --- |
| macOS | `~/Library/Logs/cookiebot.log` |
| Linux | `journalctl --user -u cookiebot -f` |
| Windows | `%USERPROFILE%\.cookiebot\worker.log` |

On Linux, run `loginctl enable-linger $USER` once if the worker should keep running while you're
logged out.

## Uninstall

The last command in each block removes your settings, your key, the app folder and the default
workspace (`~/.cookiebot/workspace`). Copy out anything you want to keep first.

macOS:

```sh
launchctl bootout gui/$(id -u)/com.cookiebot.worker
rm ~/Library/LaunchAgents/com.cookiebot.worker.plist
rm -rf ~/.cookiebot
```

Linux:

```sh
systemctl --user disable --now cookiebot.service
rm ~/.config/systemd/user/cookiebot.service
systemctl --user daemon-reload
rm -rf ~/.cookiebot
```

Windows (PowerShell):

```powershell
schtasks /End /TN cookiebot
schtasks /Delete /TN cookiebot /F
Remove-Item -Recurse -Force "$env:USERPROFILE\.cookiebot"
```

Ask the admin to run `pnpm relay revoke <your member ID>` too, or DM `@<bot>` `unpair`.
