#!/usr/bin/env bash
set -euo pipefail

BASE="${1:-http://127.0.0.1:43182}"
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

curl -fsS "$BASE/workbench.html" >/dev/null || fail "workbench.html not reachable"
curl -fsS "$BASE/api/versions" >/tmp/wb-versions.json || fail "/api/versions not reachable"
grep -q 'login-explore.html' /tmp/wb-versions.json || fail "login-explore.html missing from /api/versions"

for v in a b c; do
  body="$(curl -fsS "$BASE/login-explore.html?variant=$v")" || fail "variant $v not reachable"
  printf '%s' "$body" | grep -q 'body.single' || fail "variant $v single mode CSS missing"
  printf '%s' "$body" | grep -q "data-variant=\"$v\"" || fail "variant $v artboard missing"
done

if find "$ROOT/design" -maxdepth 1 -name '__*.html' -print -quit | grep -q .; then
  fail "temporary design/__*.html page exists"
fi

printf 'OK  workbench + login variants + no temp pages\n'
