#!/bin/sh
set -eu

if [ "$#" -eq 0 ]; then
  echo "Usage: scripts/with-node.sh <command> [args...]" >&2
  exit 2
fi

ver_is_newer() (
  cand="$1"
  best="$2"
  set -f
  IFS=.
  set -- $cand
  a1="${1:-0}"
  a2="${2:-0}"
  a3="${3:-0}"
  set -- $best
  b1="${1:-0}"
  b2="${2:-0}"
  b3="${3:-0}"
  case "$a1$a2$a3$b1$b2$b3" in
    *[!0-9]*) exit 1 ;;
  esac
  [ "$a1" -gt "$b1" ] && exit 0
  [ "$a1" -lt "$b1" ] && exit 1
  [ "$a2" -gt "$b2" ] && exit 0
  [ "$a2" -lt "$b2" ] && exit 1
  [ "$a3" -gt "$b3" ]
)

NODE_BIN=""

if [ -n "${WXTZ_NODE_BIN:-}" ] && [ -x "${WXTZ_NODE_BIN}" ] && [ ! -d "${WXTZ_NODE_BIN}" ]; then
  NODE_BIN="${WXTZ_NODE_BIN}"
fi

if [ -z "$NODE_BIN" ] && [ -n "${HOME:-}" ] && [ -d "${HOME}/.local/share/pi-node" ]; then
  best_ver=""
  for candidate in "${HOME}"/.local/share/pi-node/*/bin/node; do
    [ -x "$candidate" ] && [ ! -d "$candidate" ] || continue
    dir="${candidate%/bin/node}"
    base="${dir##*/}"
    case "$base" in
      node-v*)
        ver="${base#node-v}"
        ver="${ver%%-*}"
        ;;
      *)
        ver=""
        ;;
    esac
    if [ -z "$NODE_BIN" ]; then
      NODE_BIN="$candidate"
      best_ver="$ver"
    elif [ -n "$ver" ]; then
      if [ -z "$best_ver" ] || ver_is_newer "$ver" "$best_ver"; then
        NODE_BIN="$candidate"
        best_ver="$ver"
      fi
    fi
  done
fi

if [ -z "$NODE_BIN" ] && command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
fi

if [ -z "$NODE_BIN" ]; then
  echo "[with-node] ERROR: no executable node binary found (set WXTZ_NODE_BIN, install pi-node, or add node to PATH)." >&2
  exit 1
fi

case "$NODE_BIN" in
  /*)
    NODE_DIR="${NODE_BIN%/*}"
    [ -n "$NODE_DIR" ] || NODE_DIR="/"
    ;;
  */*)
    NODE_DIR="${NODE_BIN%/*}"
    ;;
  *)
    NODE_DIR=""
    ;;
esac

if [ -n "$NODE_DIR" ]; then
  case "${PATH:-}" in
    "${NODE_DIR}"|"${NODE_DIR}:"*) ;;
    *) PATH="${NODE_DIR}${PATH:+:$PATH}" ;;
  esac
  export PATH
fi

if [ "$1" = "node" ]; then
  shift
  exec "$NODE_BIN" "$@"
fi

if [ "$1" = "gh" ]; then
  shift
  GH_BIN=""
  if [ -n "${WXTZ_GH_BIN:-}" ] && [ -x "${WXTZ_GH_BIN}" ] && [ ! -d "${WXTZ_GH_BIN}" ]; then
    GH_BIN="${WXTZ_GH_BIN}"
  elif [ -n "${HOME:-}" ] && [ -x "${HOME}/.local/node/bin/gh" ] && [ ! -d "${HOME}/.local/node/bin/gh" ]; then
    GH_BIN="${HOME}/.local/node/bin/gh"
  elif command -v gh >/dev/null 2>&1; then
    GH_BIN="$(command -v gh)"
  else
    echo "[with-node] ERROR: no executable gh binary found (set WXTZ_GH_BIN or install ~/.local/node/bin/gh)." >&2
    exit 1
  fi
  exec "$GH_BIN" "$@"
fi

exec "$@"
