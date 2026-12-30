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
# nodejs.org's SHA-256 list. On Linux git comes from the package manager (sudo asks for your
# password). On macOS it goes in ~/.cookiebot/git (no admin rights needed): Apple's own git comes
# with the Command Line Tools, which only an admin can install.
#
# It installs the latest release (a vX.Y.Z tag; see .github/workflows/release.yml), or main when
# GitHub can't say which that is. INSTALL_REF picks another branch or tag (for testing a change
# before it merges). RELEASES_URL overrides where the latest release is looked up (tests).
# NODE_DIST overrides where Node is downloaded from (tests use a local folder); GIT_DIST and
# GIT_SHA256 do the same for macOS's git.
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

# Runs a download, up to 3 times: one dropped connection shouldn't end the install. curl's 22 means
# the server answered with an error (e.g. 404), which trying again won't change.
retry() {
  tries=1
  while :; do
    "$@" && return 0
    code=$?
    if [ "$code" -eq 22 ] || [ "$tries" -ge 3 ]; then return "$code"; fi
    tries=$((tries + 1))
    echo "The connection failed: trying again ($tries of 3)" >&2
    sleep 2
  done
}

# Checks a downloaded file's SHA-256: check_sha256 <file> <expected sum>.
check_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$1"); else got=$(shasum -a 256 "$1"); fi
  [ "${got%% *}" = "$2" ]
}

# git -------------------------------------------------------------------------------------------
# macOS: the standalone git GitHub Desktop ships (https://github.com/desktop/dugite-native). To
# update it, change the version, the build and both sums (each file's .sha256 on its release);
# the next install or update replaces the old one.
MAC_GIT_VERSION="v2.56.1-1"
MAC_GIT_BUILD="v2.56.1-43cd244"
MAC_GIT_SHA256_ARM64="50d3cc0c2370304a137f52083912607b458fd05b2e1fed323379a8d264b5582a"
MAC_GIT_SHA256_X64="4522e2bdcc52c8f205f5fe561d337a24fa0a16d190ac47eb85fcc09a5fdb9da4"
MAC_GIT_DIR="$HOME_DIR/git"
# In ~/.local/bin, which the worker's service and the agents have on their PATH too.
MAC_GIT_BIN="$HOME/.local/bin/git"

git_ok() {
  found=$(command -v git 2>/dev/null) || return 1
  [ "$(uname -s)" = Darwin ] || return 0
  # Without the Command Line Tools, /usr/bin/git is a stand-in that only opens Apple's installer
  # window: ask xcode-select, so that window never opens.
  if [ "$found" = /usr/bin/git ]; then xcode-select -p >/dev/null 2>&1 || return 1; fi
  git --version >/dev/null 2>&1
}

# Whether ~/.local/bin/git is the one this script wrote (it runs the git in MAC_GIT_DIR).
own_git() { [ -f "$MAC_GIT_BIN" ] && grep -q "$MAC_GIT_DIR/" "$MAC_GIT_BIN"; }

install_mac_git() {
  # -L too: a link to nothing isn't -e, and writing through it would create a file elsewhere.
  if { [ -e "$MAC_GIT_BIN" ] || [ -L "$MAC_GIT_BIN" ]; } && ! own_git; then fail "$MAC_GIT_BIN is there but doesn't work. Fix or remove it, then run this again."; fi
  case "$(uname -m)" in
    arm64) arch=arm64; sum=$MAC_GIT_SHA256_ARM64 ;;
    x86_64) arch=x64; sum=$MAC_GIT_SHA256_X64 ;;
    *) fail "Unsupported CPU $(uname -m); install git yourself, then run this again." ;;
  esac
  sum="${GIT_SHA256:-$sum}"
  file="dugite-native-$MAC_GIT_BUILD-macOS-$arch.tar.gz"
  dist="${GIT_DIST:-https://github.com/desktop/dugite-native/releases/download/$MAC_GIT_VERSION}"
  tmp=$(mktemp -d)
  echo "Downloading $file"
  retry curl --connect-timeout 20 -fsSL "$dist/$file" -o "$tmp/$file" || fail "Downloading git failed. Check your internet connection, then run this again."
  check_sha256 "$tmp/$file" "$sum" || fail "The git download didn't match its checksum; nothing was installed. Try again."
  mkdir -p "$tmp/git"
  tar -xzf "$tmp/$file" -C "$tmp/git"
  echo "$MAC_GIT_VERSION" >"$tmp/git/VERSION"
  rm -rf "$MAC_GIT_DIR"
  mkdir -p "$HOME_DIR" "$(dirname "$MAC_GIT_BIN")"
  mv "$tmp/git" "$MAC_GIT_DIR"
  rm -rf "$tmp"
  # This git has to be told where its own files are, so it's a small script, not a link.
  cat >"$MAC_GIT_BIN" <<EOF
#!/bin/sh
# Written by install.sh: runs the git in $MAC_GIT_DIR.
export GIT_EXEC_PATH="$MAC_GIT_DIR/libexec/git-core"
export GIT_TEMPLATE_DIR="$MAC_GIT_DIR/share/git-core/templates"
exec "$MAC_GIT_DIR/bin/git" "\$@"
EOF
  chmod +x "$MAC_GIT_BIN"
}

if [ "$(uname -s)" = Darwin ]; then
  # A git installed here earlier comes first, and is replaced when this script names a newer one.
  if own_git; then PATH="$HOME/.local/bin:$PATH" && export PATH; fi
  if ! git_ok; then
    echo "git isn't installed: installing one just for you, in $MAC_GIT_DIR (no admin rights needed)"
    install_mac_git
    PATH="$HOME/.local/bin:$PATH" && export PATH
    git_ok || fail "git didn't install correctly. Ask an admin to run xcode-select --install, then run this again."
  elif own_git && [ "$(cat "$MAC_GIT_DIR/VERSION" 2>/dev/null)" != "$MAC_GIT_VERSION" ]; then
    echo "Updating the git in $MAC_GIT_DIR to $MAC_GIT_VERSION"
    install_mac_git
  fi
elif ! git_ok; then
  if command -v apt-get >/dev/null 2>&1; then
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
  retry curl --connect-timeout 20 -fsSL "$NODE_DIST/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || fail "Couldn't reach $NODE_DIST to download Node. Install Node 24 from https://nodejs.org, then run this again."
  line=$(grep " node-v24[0-9.]*-$os-$arch.tar.gz\$" "$tmp/SHASUMS256.txt" | head -1)
  [ -n "$line" ] || fail "No Node 24 download for $os-$arch. Install it from https://nodejs.org, then run this again."
  sum=${line%% *}
  file=${line##* }
  echo "Downloading $file"
  retry curl --connect-timeout 20 -fsSL "$NODE_DIST/$file" -o "$tmp/$file" || fail "Downloading Node failed. Install Node 24 from https://nodejs.org, then run this again."
  check_sha256 "$tmp/$file" "$sum" || fail "The Node download didn't match its checksum; nothing was installed. Try again."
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
  REF=$(retry curl --connect-timeout 20 -fsSLI -o /dev/null -w '%{url_effective}' "$RELEASES_URL" 2>/dev/null | grep -o '/tag/v[0-9][0-9.]*$' | grep -o 'v[0-9][0-9.]*') || REF=""
  [ -n "$REF" ] || REF=main
fi

if [ -d "$APP_DIR/.git" ]; then
  echo "Updating $APP_DIR ($REF)"
  # A branch or a tag alike: fetch it, then check out exactly that commit.
  retry git -C "$APP_DIR" fetch --quiet origin "$REF"
  git -C "$APP_DIR" checkout --quiet --detach FETCH_HEAD
else
  echo "Downloading into $APP_DIR ($REF)"
  mkdir -p "$(dirname "$APP_DIR")"
  retry git clone --quiet --branch "$REF" "$REPO_URL" "$APP_DIR"
fi

# Piped from curl, this script's stdin is the script itself: give the installer the terminal so
# it can ask its questions. Without a terminal (CI, ssh without -t) it runs as if given --yes.
if [ -t 1 ] && (: </dev/tty) 2>/dev/null; then
  exec node "$APP_DIR/scripts/install.mjs" "$@" </dev/tty
else
  exec node "$APP_DIR/scripts/install.mjs" "$@"
fi
