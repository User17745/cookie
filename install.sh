#!/usr/bin/env sh
# One-line install for macOS and Linux:
#   curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh
#
# Clones (or updates) the app into ~/.cookiebot/app, then runs scripts/install.mjs, which does the
# real work: checks, skills, settings, pairing and the background service. Options after `-s --`
# are passed on, e.g. `curl ... | sh -s -- --yes`. Safe to re-run; it's also how you update.
#
# Missing git or Node 24 gets installed; anything already there is left alone. Node goes in
# ~/.cookiebot/node, just for this app (no sudo; the system's Node is untouched), checked against
# nodejs.org's SHA-256 list. git comes from the package manager (sudo asks for your password).
#
# It installs the latest release (a vX.Y.Z tag; see .github/workflows/release.yml), or main when
# GitHub can't say which that is. INSTALL_REF picks another branch or tag (for testing a change
# before it merges). RELEASES_URL overrides where the latest release is looked up (tests).
# NODE_DIST overrides where Node is downloaded from (tests use a local folder).
# The folder name must match SLUG in src/brand.ts (test/install-bootstrap.test.ts checks this).
set -eu

REPO_URL="https://github.com/User17745/cookie.git"
HOME_DIR="$HOME/.cookiebot"
APP_DIR="$HOME_DIR/app"
NODE_DIR="$HOME_DIR/node"
NODE_DIST="${NODE_DIST:-https://nodejs.org/dist/latest-v24.x}"
# The releases page redirects to releases/tag/vX.Y.Z; unlike GitHub's API it has no hourly limit
# per address (shared by everyone behind an office network).
RELEASES_URL="${RELEASES_URL:-https://github.com/User17745/cookie/releases/latest}"

fail() { printf '%s\n' "$*" >&2; exit 1; }

# git -------------------------------------------------------------------------------------------
if ! command -v git >/dev/null 2>&1; then
  if [ "$(uname -s)" = Darwin ]; then
    xcode-select --install >/dev/null 2>&1 || true
    fail "git is missing. macOS is showing a window to install it (Command Line Tools): click Install, then run this again."
  elif command -v apt-get >/dev/null 2>&1; then
    echo "git is missing: installing it with sudo apt-get"
    sudo apt-get install -y git >/dev/null || fail "Installing git failed. Install it yourself, then run this again."
  elif command -v dnf >/dev/null 2>&1; then
    echo "git is missing: installing it with sudo dnf"
    sudo dnf install -y git >/dev/null || fail "Installing git failed. Install it yourself, then run this again."
  else
    fail "git is missing. Install it with your package manager, then run this again."
  fi
fi

# Node 24 ---------------------------------------------------------------------------------------
# A Node installed here earlier comes first.
[ -x "$NODE_DIR/bin/node" ] && PATH="$NODE_DIR/bin:$PATH" && export PATH
node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]; }

install_node() {
  case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) fail "Unsupported system $(uname -s); install Node 24 from https://nodejs.org" ;; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) fail "Unsupported CPU $(uname -m); install Node 24 from https://nodejs.org" ;; esac
  tmp=$(mktemp -d)
  curl -fsSL "$NODE_DIST/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || fail "Couldn't reach $NODE_DIST to download Node. Install Node 24 from https://nodejs.org, then run this again."
  line=$(grep " node-v24[0-9.]*-$os-$arch.tar.gz\$" "$tmp/SHASUMS256.txt" | head -1)
  [ -n "$line" ] || fail "No Node 24 download for $os-$arch. Install it from https://nodejs.org, then run this again."
  sum=${line%% *}
  file=${line##* }
  echo "Downloading $file"
  curl -fsSL "$NODE_DIST/$file" -o "$tmp/$file" || fail "Downloading Node failed. Install Node 24 from https://nodejs.org, then run this again."
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/$file"); else got=$(shasum -a 256 "$tmp/$file"); fi
  [ "${got%% *}" = "$sum" ] || fail "The Node download didn't match its checksum; nothing was installed. Try again."
  mkdir -p "$tmp/node"
  tar -xzf "$tmp/$file" -C "$tmp/node" --strip-components=1
  rm -rf "$NODE_DIR"
  mkdir -p "$HOME_DIR"
  mv "$tmp/node" "$NODE_DIR"
  rm -rf "$tmp"
  PATH="$NODE_DIR/bin:$PATH"
  export PATH
}

if ! node_ok; then
  if command -v node >/dev/null 2>&1; then have="Node $(node --version) is too old"; else have="Node 24 isn't installed"; fi
  echo "$have: installing Node 24 just for this app, in $NODE_DIR"
  install_node
  node_ok || fail "Node 24 didn't install correctly. Install it from https://nodejs.org, then run this again."
fi

# The app ---------------------------------------------------------------------------------------
# Which version: INSTALL_REF if set, else the latest release, else main.
if [ -n "${INSTALL_REF:-}" ]; then
  REF="$INSTALL_REF"
else
  REF=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$RELEASES_URL" 2>/dev/null | grep -o '/tag/v[0-9][0-9.]*$' | grep -o 'v[0-9][0-9.]*') || REF=""
  [ -n "$REF" ] || REF=main
fi

if [ -d "$APP_DIR/.git" ]; then
  echo "Updating $APP_DIR ($REF)"
  # A branch or a tag alike: fetch it, then check out exactly that commit.
  git -C "$APP_DIR" fetch --quiet origin "$REF"
  git -C "$APP_DIR" checkout --quiet --detach FETCH_HEAD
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
