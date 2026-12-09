# Hosting a relay for your team

The relay is the one program that talks to Slack for everyone: it holds the Slack app's tokens and
passes each request to its sender's own worker. A team runs one relay; each person runs their own
worker and pairs it with that relay ([INSTALL.md](INSTALL.md)). For how the relay works inside, see
[RELAY.md](RELAY.md).

Just for yourself? You don't need this page: the installer's `--own-relay` sets up a relay and your
worker on one machine ([INSTALL.md](INSTALL.md#your-own-relay)). This page is for making that relay
reachable by teammates, and for running it well over time.

What's been tried, and what hasn't, is said at each step.

## 1. Pick the machine

The relay should run where it's always on: requests sent while it's down get no reply. It needs
little: Node 24, and memory to spare (on a test VM the relay peaked at about 100 MB). Whoever runs it can read every message it routes
(in memory, before masking) and holds the Slack tokens, so settle who that is first
([PRIVACY.md](PRIVACY.md)).

- **An always-on Mac or Linux machine that also runs your own worker:** use the installer's
  `--own-relay` ([INSTALL.md](INSTALL.md#your-own-relay)). It makes the Slack app link, checks the
  tokens with Slack, runs the relay as a service from a release, and pairs your worker with it.
  Tried end to end on Linux; macOS and Windows are covered by tests only.
- **A server that should only run the relay** (no worker, no agent): the installer always sets up a
  worker too, so skip it. Clone a release tag, run `pnpm install --prod --frozen-lockfile` in the
  clone, put the relay's settings in `~/.cookiebot-relay/.env` (see step 2), and run
  `RELAY_ENV_FILE=~/.cookiebot-relay/.env node <clone>/src/relay/main.ts start` under the host's
  service manager (a systemd unit or a LaunchAgent). Not tried yet.

Don't run the relay from a checkout you work in: a branch switch or a half-done edit goes live at
its next restart. See [Move a hand-run relay to a release](#move-a-hand-run-relay-to-a-release).

## 2. Make the Slack app

Make it from the one-click link in [INSTALL.md](INSTALL.md#your-own-relay), which fills in every
setting from [slack-manifest.yaml](../slack-manifest.yaml). The relay needs three values in its
`.env`: `SLACK_BOT_TOKEN` (`xoxb-…`), `SLACK_APP_TOKEN` (`xapp-…`, with `connections:write`) and
`RELAY_ADMIN_SLACK_ID` (your member ID). `--own-relay` asks for them, hidden, and checks them with
Slack before installing anything.

**One relay per Slack app.** Slack gives each message to just one of an app's connections, so two
relays on the same tokens (an old host left running after a move, or a test copy) each see some of
the messages and some of the workers. The relay reports Slack's connection count as
`slackConnections` on `/ready` (from the `num_connections` in Slack's `hello`, checked against a
live connection). Slack sends that count only when the relay connects, and after a network drop or
a sleep it still counts the relay's own dead connection for up to a minute: `/ready` can say `2`
then, with no `warning`, and reads `1` again a minute later. More connections than that log
`security slack_connections count=2`, add a `warning` to `/ready`, show on the admin page, and DM
the admin once per run. No `slackConnections` means unknown, not one. Fix: stop the other relay.

## 3. Give it an address teammates can reach

The relay listens on `127.0.0.1:8787` only. Workers on other machines connect to it over
WebSockets, so it needs a public HTTPS address that forwards to `http://localhost:8787`:

- **Cloudflare Tunnel** (what this project's own relay uses). Needs a domain on Cloudflare. What
  was done for it, and works:
  1. Create a tunnel in the Cloudflare dashboard, and route a hostname such as
     `relay.example.com` to `http://localhost:8787` (its DNS record was made with
     `cloudflared tunnel route dns <tunnel> relay.example.com`). Where these are in the dashboard
     changes over time; Cloudflare's own tunnel docs have the current steps.
  2. Save the tunnel's run token in a file only you can read: `~/.cloudflared/<tunnel>.token`,
     mode 600. It's a secret: anyone with it can run your tunnel.
  3. Run `cloudflared tunnel run --token-file ~/.cloudflared/<tunnel>.token`, as a service so it
     survives restarts (a LaunchAgent on macOS; a systemd user unit on Linux, not tried).
- **Another tunnel or reverse proxy** (for example `tailscale funnel`, or nginx with a certificate on
  a server with a public IP) should work the same way, as long as it forwards WebSockets. Not tried.

Then set the address in the relay's `.env` and restart it (with `--own-relay`, run the installer
again: it keeps your settings and restarts the relay):

```bash
RELAY_PUBLIC_URL=wss://relay.example.com
```

Invites carry this address. Until it's set they carry `ws://127.0.0.1:8787`, which only works on
the relay's own machine.

**Check from another machine:** `curl https://relay.example.com/health` returns `ok` (the process
answers). `/ready` says whether it can do its job: `200` with
`{"ready":true,"checks":{"slack":true,"db":true},"workersConnected":3,"version":"0.45.0",…,"slackConnections":1}`,
or `503` while the Slack connection is down or the database can't be read. The worker count is for
information only (a teammate's laptop being asleep doesn't make the relay unready), and it names no
one. `version` and `commit` say what's running; the start line in the relay's log says the same.

T3 Code runs its own `cloudflared`, so manage your tunnel only by its service label and never kill
`cloudflared` by name.

## 4. Add teammates

Invite each person from the admin page (Allow), or with the admin command's `invite <member ID>`:
see [INSTALL.md](INSTALL.md#adding-teammates). The admin command is the one the installer printed,
for example:

```bash
RELAY_ENV_FILE="$HOME/.cookiebot-relay/.env" node ~/.cookiebot/app/src/relay/main.ts list
```

It also takes `allow`, `revoke`, `audit`, `pause`, `resume` and `backup`. The admin page and those
commands are described in [RELAY.md](RELAY.md#admin-whos-online-what-changed-pausing).

## 5. Keep it running

- **Updates:** with `--own-relay`, the one-line install again, without `--own-relay` (it remembers),
  updates the relay and your worker together. A relay-only server: check out the new release tag,
  `pnpm install --prod --frozen-lockfile`, restart its service.
- **Backups:** the relay copies its database once a day to `~/.cookiebot-relay/backups`. Copy that
  folder off the machine on a schedule: see [RELAY.md](RELAY.md#backups), which also says how to
  restore.
- **Logs:** `~/Library/Logs/cookiebot-relay.log` (macOS), `journalctl --user -u cookiebot-relay -f`
  (Linux), `%USERPROFILE%\.cookiebot-relay\relay.log` (Windows). No message text.

## Move a hand-run relay to a release

A relay started by hand from a checkout (the way this project's relay first ran) runs whatever is
checked out, with its tokens in the repo's `.env`. The installer's `--own-relay` runs it from
`~/.cookiebot/app` instead (a clone at a release tag, changed only by the installer), with its
settings in `~/.cookiebot-relay/.env`.

The installer refuses `--own-relay` next to a relay it didn't set up (a `relay.db` or relay service
already there), so it never takes one over by accident. To move a hand-run relay on macOS over,
keeping every pairing (not yet tried end to end; pick a quiet time, since nothing answers in Slack
between steps 2 and 4):

1. **Back up**, from the checkout (safe while it runs): `pnpm relay backup`.
2. **Stop the hand-run relay for good.** `bootout` stops it, but its plist would start it again at
   the next login (`RunAtLoad`) and KeepAlive restarts a plain kill, so move the plist away too
   (kept for a rollback):

   ```bash
   launchctl bootout gui/$(id -u)/com.cookiebot.relay
   mkdir -p ~/relay-moved && mv ~/Library/LaunchAgents/com.cookiebot.relay.plist ~/relay-moved/
   curl -s http://127.0.0.1:8787/health || echo stopped
   ```

   Leave the tunnel running: it points at port 8787, which the new relay uses too.
3. **Hand its settings to the installer.** The database stays where it is:
   `~/.cookiebot-relay/relay.db` is the installer's place too.

   ```bash
   cp <checkout>/.env ~/.cookiebot-relay/.env && chmod 600 ~/.cookiebot-relay/.env
   touch ~/.cookiebot-relay/set-up-by-installer
   ```

   The mark tells the installer this relay is now its own, so `--own-relay` adopts it instead of
   refusing. The installer rewrites that `.env`: it keeps the tokens, admin ID, port,
   `RELAY_PUBLIC_URL` and every other setting (`RELAY_ADMIN_PASSWORD`, `RELAY_BACKUP_*` …), and
   pins `RELAY_DB` to `~/.cookiebot-relay/relay.db`.
4. **Run the one-line install with `--own-relay`** ([INSTALL.md](INSTALL.md#your-own-relay)). It
   checks the tokens with Slack, writes the relay's LaunchAgent (same label, now running
   `~/.cookiebot/app`), starts it and waits for `/ready`. This machine's worker is already paired in
   that database, so there's no code to DM; its `RELAY_URL` becomes `ws://127.0.0.1:8787`.
5. **Check:** `curl -s http://127.0.0.1:8787/ready` shows `"ready":true`, `"slackConnections":1`,
   no `warning`, and the release's `version`. From now on the admin commands are the installer's
   (see [Add teammates](#4-add-teammates)).
6. **Take the tokens out of the repo:** delete `<checkout>/.env` once the new relay has run for a
   day.

Note that `--uninstall` now removes `~/.cookiebot-relay`, database and backups included, since the
mark says the installer set it up.

**Rollback:** `launchctl bootout gui/$(id -u)/com.cookiebot.relay`, move the old plist back into
`~/Library/LaunchAgents`, `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.cookiebot.relay.plist`,
and delete `~/.cookiebot-relay/set-up-by-installer` (or a later `--uninstall` deletes the database).

## Move the relay to another host

Not yet tried end to end. Plan a quiet time: while no relay runs, messages to the bot get no reply,
and requests waiting for an offline worker are lost. Moving to a host run by someone new also sends
unmasked Slack text and the Slack tokens there, so settle that first ([PRIVACY.md](PRIVACY.md)).

Never let two relays run on the same Slack app ([step 2](#2-make-the-slack-app)), so the old one
stops before the new one starts:

1. **Old host: stop the relay and its tunnel, for good.** On macOS, `bootout` stops a LaunchAgent;
   moving its plist away stops `RunAtLoad` bringing it back at the next login (keep the files for a
   rollback). A second tunnel connector on the same token would also take some of the workers'
   traffic.

   ```bash
   launchctl bootout gui/$(id -u)/com.cookiebot.relay
   launchctl bootout gui/$(id -u)/<your tunnel's label>
   mkdir -p ~/relay-moved
   mv ~/Library/LaunchAgents/com.cookiebot.relay.plist ~/Library/LaunchAgents/<your tunnel's label>.plist ~/relay-moved/
   launchctl print gui/$(id -u)/com.cookiebot.relay    # should say it can't find the service
   curl -s http://127.0.0.1:8787/health || echo stopped
   ```

   On Linux, for an installer-made relay: `systemctl --user disable --now cookiebot-relay.service`.
2. **Old host: back up.** The relay is stopped, so nothing changes after this copy: the admin
   command's `backup` (or `pnpm relay backup` in a checkout). It prints the file it wrote.
3. **Copy to the new host**, owner-only: that backup as `relay.db`, the relay's `.env` and the
   tunnel's token.

   ```bash
   ssh <new host> 'mkdir -p -m 700 ~/.cookiebot-relay'
   scp ~/.cookiebot-relay/backups/relay-<time>Z.db <new host>:.cookiebot-relay/relay.db
   scp <the relay's .env> <new host>:.cookiebot-relay/.env
   ssh <new host> 'chmod 600 ~/.cookiebot-relay/relay.db ~/.cookiebot-relay/.env'
   ```

   Remove any `RELAY_DB` or `RELAY_BACKUP_DIR` line in that `.env` that names a path on the old host.
4. **New host: start the relay from a release.** With the installer: `touch
   ~/.cookiebot-relay/set-up-by-installer`, then the one-line install with `--own-relay`. It sets up
   a worker on that host as well, so it needs what a worker needs there first: Claude Code
   installed and signed in, and the T3 Code CLI (on Linux the installer sets that up itself). For a
   relay-only server, see [step 1](#1-pick-the-machine).

   Once the relay is running, the installer shows a pairing code for that host's worker. **Don't
   DM or confirm that code** unless the new host's worker is meant to replace your own: each person
   has one paired machine, so confirming it unpairs your laptop's worker. Let the code expire, or
   press **Cancel**. The installer then says pairing failed, but the relay is already running as a
   service, so carry on with step 5.
5. **Check it's the only one:** `curl -s http://127.0.0.1:8787/ready` shows `"ready":true` and
   `"slackConnections":1`, with no `warning`. A `2` means the old relay is still running: back to
   step 1.
6. **Point the tunnel at it.** Run `cloudflared tunnel run --token-file …` on the new host with the
   copied token; the route and DNS don't change. If the public address does change, set
   `RELAY_PUBLIC_URL`, and every worker needs the new address (the installer again, with `--relay`).
7. **Check the workers came back:** they reconnect on their own; the admin command's `list` or the
   admin page shows them online within a minute or two. Then DM the bot to try it.

**Rollback:** stop the new relay and tunnel the same way, move the plists back into
`~/Library/LaunchAgents` and `launchctl bootstrap gui/$(id -u) <plist>` each. Anyone who paired on
the new host meanwhile has to pair again. Once the new host has run for a few days, delete the
tokens (`.env`, the tunnel token) and `relay.db` from the old one.
