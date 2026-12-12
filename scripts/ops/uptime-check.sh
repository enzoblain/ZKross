#!/usr/bin/env bash
# Probes the health URLs given as "name=url" arguments and writes the failures
# to $UPTIME_REPORT (one line each). Exits 1 when one failed, 0 when all
# answered 200 with "ok": true (or when there was nothing to probe).
# Prints names only: run logs and the issue are public, a URL may hold a token.
# Used by .github/workflows/uptime.yml; runnable by hand:
#   bash scripts/ops/uptime-check.sh relayer=https://host/health indexer=https://host/indexer/health
# No `set -e`: a failed probe is recorded and the next target is still probed.
set -uo pipefail
report="${UPTIME_REPORT:-/dev/null}"
: > "$report"
failed=0
for target in "$@"; do
  name="${target%%=*}"
  url="${target#*=}"
  why=""
  # Two attempts, so one dropped packet does not raise an alert.
  for attempt in 1 2; do
    body="$(mktemp)"
    code="$(curl -sS --max-time 20 -o "$body" -w '%{http_code}' "$url" 2>/dev/null || true)"
    if [ "$code" = 200 ] && grep -Eq '"ok" *: *true' "$body"; then why=""; rm -f "$body"; break; fi
    if [ "$code" = 000 ] || [ -z "$code" ]; then why="no answer (timeout or connection error)"
    elif [ "$code" = 200 ]; then why="HTTP 200 but the body does not say ok"
    else why="HTTP $code"; fi
    rm -f "$body"
    [ "$attempt" = 1 ] && sleep 10
  done
  if [ -n "$why" ]; then
    echo "DOWN  $name  $why"
    echo "- **$name**: $why" >> "$report"
    failed=1
  else
    echo "UP    $name"
  fi
done
exit "$failed"
