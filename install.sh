#!/usr/bin/env sh
# One-line install for macOS and Linux:
#   curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh
#
# Clones (or updates) the app into ~/.cookiebot/app, then runs scripts/install.mjs, which does the
# real work: checks, skills, settings, pairing and the background service. Options after `-s --`
# are passed on, e.g. `curl ... | sh -s -- --yes`. Safe to re-run; it's also how you update.
#
# INSTALL_REF picks a branch or tag other than main (for testing a change before it merges).
# The folder name must match SLUG in src/brand.ts (test/install-bootstrap.test.ts checks this).
set -eu

REPO_URL="https://github.com/User17745/cookie.git"
APP_DIR="$HOME/.cookiebot/app"
REF="${INSTALL_REF:-main}"

fail() { printf '%s\n' "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || fail "git is missing. Install it (macOS: xcode-select --install; Linux: your package manager), then run this again."
command -v node >/dev/null 2>&1 || fail "Node 24 or newer is missing. Get it from https://nodejs.org, then run this again."
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 24 ] || fail "Node $(node --version) is too old; Node 24 or newer is needed. Get it from https://nodejs.org, then run this again."

if [ -d "$APP_DIR/.git" ]; then
  echo "Updating $APP_DIR ($REF)"
  git -C "$APP_DIR" fetch --quiet origin "$REF"
  git -C "$APP_DIR" checkout --quiet "$REF"
  git -C "$APP_DIR" merge --quiet --ff-only FETCH_HEAD
else
  echo "Downloading into $APP_DIR ($REF)"
  mkdir -p "$(dirname "$APP_DIR")"
  git clone --quiet --branch "$REF" "$REPO_URL" "$APP_DIR"
fi

# Piped from curl, this script's stdin is the script itself: give the installer the terminal so
# it can ask its questions. Without a terminal (CI, ssh without -t) it runs as if given --yes.
if [ -t 1 ] && (: </dev/tty) 2>/dev/null; then
  exec node "$APP_DIR/scripts/install.mjs" "$@" </dev/tty
else
  exec node "$APP_DIR/scripts/install.mjs" "$@"
fi
