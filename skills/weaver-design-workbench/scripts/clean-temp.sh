#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
find "$ROOT/design" -maxdepth 1 -name '__*.html' -print -delete
