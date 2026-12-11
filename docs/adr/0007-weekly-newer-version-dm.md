# 0007: A worker behind the relay's release gets a "newer version" DM, at most once a week

- **Status:** Accepted, 2026-12-11, shipped in 0.67.0. Adds to the protocol update nudge from
  0.54.0; doesn't replace it.
- **Where:** `src/relay/relay.ts` (`#versionNudge`, `VERSION_NUDGE_GAP_MS`), `src/relay/db.ts`
  (`workers.versionTold`, `claimVersionNudge`, `forgetVersionNudge`), `src/copy/lines.ts`
  (`newerVersion`), [INSTALL.md](../INSTALL.md#pairing).

## Context

Until now the relay only DMed someone to update when their worker spoke an older protocol, once per
protocol revision. The comment on that nudge ruled out telling people per release: "which would be
too often". A teammate's worker sat nine releases behind (v0.57.2 against v0.66.0) without being
told, because it still spoke a protocol the relay accepts. It missed every fix since, and the owner
had to notice and chase them by hand. The owner asked for an update command (2026-12-11).

## Decision

When a worker connects and says a release older than the relay's own, its owner gets one DM: the
version they're on, the one that's out, and the one-line update for macOS/Linux and Windows (`--yes`,
which keeps settings and pairing). Then not again for seven days, whatever the reconnects or
releases, across relay restarts (`workers.versionTold`).

- The relay's own version is "latest": no call to GitHub. A relay that hasn't been updated yet tells
  nobody, and a worker newer than its relay isn't told anything.
- A missing or unreadable version is left alone.
- When the protocol nudge fires on the same connect, it's the only DM.
- Marked before sending and put back if the DM didn't go, like the protocol nudge.

## Options considered

| Option | For | Against |
|---|---|---|
| **Relay DM, at most weekly (chosen)** | Reaches workers that are already old (they run old code, so a worker-side check never reaches them). No new moving parts. | Copy-and-paste, not one click. |
| Relay DM per release | Simplest rule. | Releases come several a day; the reason it was ruled out before. |
| Worker checks GitHub and DMs its owner | Knows the true latest, even ahead of the relay. | Only helps workers already on the new code; needs the network and a token-free GitHub call. |
| "Install update" button | One click. | Needs an updater the worker's restart doesn't kill, per OS (BACKLOG "Automatic updates"). Later. |

## Consequences

- Someone behind gets at most one reminder a week until they update; the DM says so.
- How current people are depends on the relay being updated: a relay on an old release nudges
  toward that release.
- The update itself is still by hand; the one-click updater stays on the backlog.
