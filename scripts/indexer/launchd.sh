#!/usr/bin/env bash
# Keeps the ZKross indexer running on this Mac as a launchd user agent: it
# starts at login, restarts if it crashes, survives closing the terminal, and
# resumes from its database cursors after a restart or reboot.
#   bash scripts/indexer/launchd.sh install      write the agent and start it
#   bash scripts/indexer/launchd.sh uninstall    stop it and remove the agent (the database stays)
#   bash scripts/indexer/launchd.sh status       is it loaded, does it answer
#   add --dry-run to install/uninstall to print what would be done and change nothing
# Settings (ZKROSS_INDEXER_*, SEPOLIA_RPC_URL, ZKROSS_STELLAR_ARCHIVE_URL) that
# are set in the shell running `install` are written into the agent; see
# docs/indexer.md. ZKROSS_LAUNCH_AGENTS_DIR / ZKROSS_LOG_DIR override the agent
# and log folders (used to test this script without touching the real ones).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
LABEL="com.zkross.indexer"
AGENTS_DIR="${ZKROSS_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
LOG_DIR="${ZKROSS_LOG_DIR:-$HOME/Library/Logs/zkross-indexer}"
PLIST="$AGENTS_DIR/$LABEL.plist"
PORT="${ZKROSS_INDEXER_PORT:-8790}"
DOMAIN="gui/$(id -u)"
SETTINGS=(ZKROSS_INDEXER_DB ZKROSS_INDEXER_HOST ZKROSS_INDEXER_PORT ZKROSS_INDEXER_ORIGINS ZKROSS_INDEXER_RATE ZKROSS_INDEXER_TRUST_PROXY ZKROSS_STELLAR_ARCHIVE_URL SEPOLIA_RPC_URL)

CMD="${1:-}"
DRY=0
[ "${2:-}" = "--dry-run" ] && DRY=1
fail() { echo "✗ $*" >&2; exit 1; }
run() { if [ "$DRY" = 1 ]; then echo "(dry run) $*"; else "$@"; fi; }
xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

plist() {
  local node="$1" var
  cat <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(printf %s "$node" | xml)</string>
    <string>--import</string>
    <string>tsx</string>
    <string>src/main.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$(printf %s "$REPO/services/indexer" | xml)</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$(printf %s "$LOG_DIR/indexer.log" | xml)</string>
  <key>StandardErrorPath</key><string>$(printf %s "$LOG_DIR/indexer.log" | xml)</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(printf %s "$(dirname "$node"):/usr/bin:/bin" | xml)</string>
PL
  for var in "${SETTINGS[@]}"; do
    if [ -n "${!var:-}" ]; then
      printf '    <key>%s</key><string>%s</string>\n' "$var" "$(printf %s "${!var}" | xml)"
    fi
  done
  cat <<PL
  </dict>
</dict>
</plist>
PL
}

case "$CMD" in
  install)
    [ "$(uname)" = Darwin ] || fail "launchd exists on macOS only; elsewhere use a systemd --user unit running the same command (docs/indexer.md)."
    NODE="$(command -v node)" || fail "Node.js is not installed."
    [ -d "$REPO/node_modules/tsx" ] || fail "Dependencies are missing: run npm install at the repo root."
    if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && ! launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
      fail "Port $PORT is already used by another program (a manual 'npm run indexer'? stop it first)."
    fi
    if [ "$DRY" = 1 ]; then
      echo "(dry run) would write $PLIST:"; plist "$NODE"
    else
      mkdir -p "$AGENTS_DIR" "$LOG_DIR"
      plist "$NODE" > "$PLIST"
      plutil -lint "$PLIST" >/dev/null || fail "Generated an invalid plist: $PLIST"
    fi
    if [ "${ZKROSS_LAUNCH_AGENTS_DIR:-}" ]; then echo "→ ZKROSS_LAUNCH_AGENTS_DIR is set: agent written, not loaded."; exit 0; fi
    run launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    run launchctl bootstrap "$DOMAIN" "$PLIST"
    [ "$DRY" = 1 ] && exit 0
    echo "→ Installed. It starts now and at every login; logs: $LOG_DIR/indexer.log"
    echo "  Check: bash scripts/indexer/launchd.sh status"
    ;;
  uninstall)
    run launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    run rm -f "$PLIST"
    echo "→ Agent removed. The database and logs are kept (services/indexer/data, $LOG_DIR)."
    ;;
  status)
    if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then echo "agent: loaded ($LABEL)"; else echo "agent: not loaded"; fi
    if curl -sf -m 3 "http://127.0.0.1:$PORT/v1/status"; then echo; else echo "indexer: no answer on port $PORT"; fi
    echo "logs: $LOG_DIR/indexer.log"
    ;;
  *) echo "usage: bash scripts/indexer/launchd.sh install|uninstall|status [--dry-run]" >&2; exit 2 ;;
esac
