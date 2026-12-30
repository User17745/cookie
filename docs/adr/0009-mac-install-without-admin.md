# 0009: On a Mac, everything installs into the person's own folders

- **Status:** Accepted, 2026-12-30, shipped in 0.76.0.
- **Where:** `install.sh` (`git_ok`, `install_mac_git`), `scripts/install.mjs` (`installGhMac`,
  `getT3Mac`, `putLocalBinOnPath`), [INSTALL.md](../INSTALL.md).

## Context

Company Macs often come without admin rights. The worker, Node and Claude Code already installed
without them, but three things didn't:

- **git.** Apple's comes with the Command Line Tools, which need an admin password. Without them
  `/usr/bin/git` still exists, as a stand-in that opens Apple's installer. The install took it for a
  real git and failed at the clone.
- **T3 Code** had to be downloaded and dragged to Applications by hand.
- **gh** came from Homebrew, which needs an admin to set up.

Signing in to Claude also stopped the install, to be started again afterwards.

## Decision

Always install into the person's own folders. The installer doesn't check for admin rights, so there
is one path to test, and it's the same for everyone. Anything already there and working is left alone.

| Tool | From | To | Checked against |
|---|---|---|---|
| git | [dugite-native](https://github.com/desktop/dugite-native), the git GitHub Desktop ships | `~/.cookiebot/git`, run by a script at `~/.local/bin/git` | A version and SHA-256 written in `install.sh` |
| T3 Code | Its GitHub releases | `~/Applications` | The SHA-512 in `latest-mac.yml`, then Apple's signature check for its developer's team ID |
| gh, without Homebrew | Its GitHub releases | `~/.local/bin/gh` | The release's SHA-256 list |

- `~/.local/bin` goes on `PATH` in `.zprofile`, not `.zshenv`: macOS re-sorts `PATH` between the two,
  which would put Apple's stand-in for git first again.
- At a terminal, the installer starts the Claude sign-in, and on a first install offers GitHub's.
- When a download fails, the install falls back to what it did before: it says what to install by hand.

## Options considered

| Option | For | Against |
|---|---|---|
| **Own folders for everyone (chosen)** | One path; no password. | Two more download sources, and a git version to keep up to date here. |
| Detect admin rights, use system folders when there | Shared by every user of the Mac. | Two paths to test, for no gain to the person installing. |
| git from conda-forge | Newest git, no version to maintain. | About 370 MB on disk against 150, through a second package manager. |
| Ask IT for the Command Line Tools | Apple's own git. | Waits on someone else. |

## Consequences

- The standalone git changes only when `install.sh` names a newer one. Bump it when git has a security release.
- It has no macOS keychain helper, so git signs in to GitHub through gh. The sign-in the installer offers sets that up.
- If T3 Code changes its developer's team ID or its release file names, the download is refused and
  the person is asked to install it by hand, until the installer is updated.
- Uninstall removes the standalone git. gh, T3 Code and the `PATH` line stay, as Claude Code does.
- Windows still uses winget, which can ask for an admin.
