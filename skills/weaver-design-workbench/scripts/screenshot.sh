#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
URL="${1:?usage: screenshot.sh <url> <out.png> [width] [height]}"
OUT="${2:?usage: screenshot.sh <url> <out.png> [width] [height]}"
WIDTH="${3:-1428}"
HEIGHT="${4:-983}"
WAIT="${WAIT:-8}"
BUDGET="${BUDGET:-9000}"
EDGE="${EDGE:-/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge}"

[ -x "$EDGE" ] || { echo "Edge not found: $EDGE" >&2; exit 1; }
case "$OUT" in
  /*) ;; *) OUT="$ROOT/$OUT" ;;
esac
mkdir -p "$(dirname "$OUT")"

PROFILE="$(mktemp -d "${TMPDIR:-/tmp}/wb-shot.XXXXXX")"
LOG="$(mktemp "${TMPDIR:-/tmp}/wb-shot-log.XXXXXX")"
cleanup() { rm -rf "$PROFILE" "$LOG"; }
trap cleanup EXIT

"$EDGE" \
  --headless --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --hide-scrollbars --no-first-run --no-default-browser-check --disable-extensions \
  --user-data-dir="$PROFILE" --window-size="${WIDTH},${HEIGHT}" \
  --virtual-time-budget="$BUDGET" --screenshot="$OUT" "$URL" >"$LOG" 2>&1 &
PID=$!
sleep "$WAIT"
kill "$PID" 2>/dev/null || true
wait "$PID" 2>/dev/null || true

[ -s "$OUT" ] || { echo "screenshot failed; see $LOG" >&2; exit 1; }
printf 'OK  %s  (%sx%s)\n' "$OUT" "$WIDTH" "$HEIGHT"
