# 0002: The worker's database lives in the worker's home, not the workspace

- **Status:** Accepted, 2026-12-09, shipped in 0.60.0.
- **Where:** `src/config.ts` (`workerDbPath`, `oldDbPath`), `src/store/db-move.ts` (`moveDb`),
  `src/index.ts` (`prepareWorkspace`), [INSTALL.md](../INSTALL.md) "Your workspace folder".
- **Issue:** [#111](https://github.com/User17745/cookie/issues/111).

## Context

Before 0.60 the worker's database defaulted to `<workspace>/cookiebot.db`. `docs/INSTALL.md` tells
people they can change `WORKER_WORKSPACE` later. Doing that quietly started a new, empty database:
jobs, threads and the Jira and GitHub state stayed behind in the old folder. The new folder also
wasn't a T3 Code project until the first request, and the worker's `.cookiebot` folder showed up as
untracked when the workspace is a git repo.

## Decision

1. **Default `WORKER_DB` to `~/.cookiebot/cookiebot.db`.** That folder already holds the key and
   settings, and doesn't change with the workspace. `WORKER_DB` still wins.
2. **Move an old database once, on a service start.** When there's no database in the home and one
   is still at `<workspace>/cookiebot.db`, the worker copies it with `VACUUM INTO` to a temporary
   name, runs `PRAGMA quick_check` on the copy, renames it into place, then removes the old files
   (`-wal` and `-shm` too). If anything fails, it logs why and keeps using the old one where it is.
3. **Until it's moved, everything uses the old one.** Path resolution picks the workspace's
   database while there's none in the home, so `--doctor` and `--cleanup` never create an empty
   one in the home first. The move would otherwise take that empty one for the real database.
4. **On each service start**, the worker also adds the workspace to T3 Code (`ensureProject`,
   which may fail quietly while T3 isn't open yet) and writes `.cookiebot/.gitignore` (`*`) in the
   workspace.

## Options considered

- **Keep reading the old database where it is.** That avoids moving data, but changing the
  workspace would still lose it, which is the bug.
- **Rename the three files.** Simpler, but it fails across volumes, and a crash between renames
  leaves a database without its log. `VACUUM INTO` writes one consistent file, and the rename into
  place is atomic.
- **A `--set-workspace` command that moves everything.** Not needed once the database doesn't
  depend on the workspace. Changing the setting and restarting is enough.
- **Keep run files (`runs/`, `inbox/`) out of the workspace too.** Not done: the agent is pointed at
  its outputs folder and works inside the workspace, so they stay there, ignored by git.

## Consequences

- Uninstalling now removes the database with `~/.cookiebot`. Before, it was left in the workspace.
- Going back to a version before 0.60 after the move finds no database in the workspace and starts an empty
  one. To go back, set `WORKER_DB=~/.cookiebot/cookiebot.db` first.
- Two workers on one machine with different workspaces would share a database unless one sets
  `WORKER_DB`. The installer sets up only one worker per user, so this isn't a supported setup.
