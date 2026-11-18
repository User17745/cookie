#!/bin/bash
# Run Cookie as a macOS background service (a per-user LaunchAgent).
#
#   scripts/cookie.sh install [--awake]   install and start; starts again at login and after crashes
#                                         --awake also stops the Mac from idle-sleeping while Cookie runs
#   scripts/cookie.sh start | stop | restart | status
#   scripts/cookie.sh logs                follow the log
#   scripts/cookie.sh uninstall           stop and remove the service
set -euo pipefail

LABEL="com.user17745.cookie"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/cookie.log"
DOMAIN="gui/$(id -u)"

loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }

# bootout returns before the job is fully gone (Cookie takes ~1.5 s to flush pending messages), so
# wait for it; otherwise an immediate start sees the dying job as loaded and never loads it again.
unload() {
  loaded || return 0
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  # Cookie finishes picking up in-flight messages before it exits (up to ~75 s).
  for _ in $(seq 1 450); do loaded || return 0; sleep 0.2; done
  echo "Timed out waiting for Cookie to stop" >&2
  return 1
}

install() {
  local node awake=""
  node="$(command -v node)" || { echo "node not found on PATH" >&2; exit 1; }
  [ -f "$ROOT/.env" ] || { echo "Missing $ROOT/.env (copy .env.example and fill it in)" >&2; exit 1; }
  [ "${1:-}" = "--awake" ] && awake="<string>/usr/bin/caffeinate</string><string>-i</string>"
  mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
  cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>$awake<string>$node</string><string>$ROOT/src/index.ts</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(dirname "$node"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>90</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
  unload
  launchctl bootstrap "$DOMAIN" "$PLIST"
  echo "Installed and started. Logs: $LOG"
}

case "${1:-}" in
  install) install "${2:-}" ;;
  uninstall)
    unload
    rm -f "$PLIST"
    echo "Removed."
    ;;
  start)
    [ -f "$PLIST" ] || { echo "Not installed: run '$0 install' first" >&2; exit 1; }
    if loaded; then launchctl kickstart "$DOMAIN/$LABEL"; else launchctl bootstrap "$DOMAIN" "$PLIST"; fi
    loaded && echo "Started." || { echo "Failed to start (see $LOG)" >&2; exit 1; }
    ;;
  stop)
    if loaded; then unload && echo "Stopped."; else echo "Not running."; fi
    ;;
  restart)
    [ -f "$PLIST" ] || { echo "Not installed: run '$0 install' first" >&2; exit 1; }
    loaded || launchctl bootstrap "$DOMAIN" "$PLIST"
    launchctl kickstart -k "$DOMAIN/$LABEL"
    echo "Restarted."
    ;;
  status)
    if loaded; then
      pid="$(launchctl print "$DOMAIN/$LABEL" | awk '/pid =/ {print $3; exit}')"
      if [ -n "$pid" ]; then
        ps -o rss=,%cpu=,etime= -p "$pid" | awk -v p="$pid" '{printf "Running (pid %s): %.0f MB, %s%% CPU, up %s\n", p, $1/1024, $2, $3}'
      else
        echo "Loaded but not running (see logs)."
      fi
    else
      echo "Stopped."
    fi
    grep "is up as" "$LOG" 2>/dev/null | tail -1 || true
    ;;
  logs) tail -n 50 -f "$LOG" ;;
  *) sed -n '2,9p' "$0"; exit 1 ;;
esac
