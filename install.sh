#!/usr/bin/env sh
# One-line install for macOS and Linux:
#   curl -fsSL https://raw.githubusercontent.com/User17745/cookie/main/install.sh | sh
#
# Clones (or updates) the app into ~/.cookiebot/app, then runs scripts/install.mjs, which does the
# real work: checks, skills, settings, pairing and the background service. Options after `-s --`
# are passed on, e.g. `curl ... | sh -s -- --yes`. Safe to re-run; it's also how you update.
#
# Missing git or Node 24: it asks once, then installs them. Node goes in ~/.cookiebot/node, just
# for this app (no sudo, the system's Node is left alone), checked against nodejs.org's SHA-256 list.
#
# INSTALL_REF picks a branch or tag other than main (for testing a change before it merges).
# NODE_DIST overrides where Node is downloaded from (tests use a local folder).
# The folder name must match SLUG in src/brand.ts (test/install-bootstrap.test.ts checks this).
set -eu

REPO_URL="https://github.com/User17745/cookie.git"
HOME_DIR="$HOME/.cookiebot"
APP_DIR="$HOME_DIR/app"
NODE_DIR="$HOME_DIR/node"
NODE_DIST="${NODE_DIST:-https://nodejs.org/dist/latest-v24.x}"
REF="${INSTALL_REF:-main}"

fail() { printf '%s\n' "$*" >&2; exit 1; }

# Asks a yes/no question on the terminal (default yes). With --yes, or no terminal to ask on,
# the answer is yes: someone running it unattended wants it to finish.
ASSUME_YES=no
for a in "$@"; do [ "$a" = "--yes" ] || [ "$a" = "-y" ] && ASSUME_YES=yes; done
confirm() {
  if [ "$ASSUME_YES" = yes ] || ! (: </dev/tty) 2>/dev/null; then echo "$1 yes"; return 0; fi
  printf '%s [Y/n] ' "$1" >/dev/tty
  read -r answer </dev/tty || answer=""
  case "$answer" in [nN]*) return 1 ;; *) return 0 ;; esac
}

# git -------------------------------------------------------------------------------------------
if ! command -v git >/dev/null 2>&1; then
  if [ "$(uname -s)" = Darwin ]; then
    xcode-select --install >/dev/null 2>&1 || true
    fail "git is missing. macOS is showing a window to install it (Command Line Tools): click Install, then run this again."
  elif command -v apt-get >/dev/null 2>&1 && confirm "git is missing. Install it with sudo apt-get?"; then
    sudo apt-get install -y git >/dev/null || fail "Installing git failed. Install it yourself, then run this again."
  elif command -v dnf >/dev/null 2>&1 && confirm "git is missing. Install it with sudo dnf?"; then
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
  if confirm "$have. Install Node 24 just for this app, in $NODE_DIR?"; then
    install_node
    node_ok || fail "Node 24 didn't install correctly. Install it from https://nodejs.org, then run this again."
  else
    fail "Node 24 or newer is needed. Get it from https://nodejs.org, then run this again."
  fi
fi

# The app ---------------------------------------------------------------------------------------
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
