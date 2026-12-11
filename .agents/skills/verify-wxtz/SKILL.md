---
name: verify-wxtz
description: >-
  Drive and verify the wuxiantianzhen (无限天真 / 织女平台) Admin Web Console
  (packages/admin, F3-B3 10-tab console) and unified wxtz-api cloud router
  (@wxtz/cloud across admin, mp-weaver including reviewer desk, mp-buyer, webhook, and cron).
  Use this skill whenever proving UI, API, dispatch, CSV import/export, funnel,
  reviewer QC, or double-entry ledger behavior in this repository.
---

# Verify wuxiantianzhen (`verify-wxtz`)

Drives the live `packages/admin` console in `ego-browser` against an isolated local `wxtz-api` server (`scripts/dev-server.ts`) and verifies persisted mutations via read-only DB inspection. Read [features/README.md](./features/README.md) first to pick the journey(s) matching your change.

Host paths on this machine: Node v22 at `/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node`; `ego-browser` at `/Users/sparrow/.local/bin/ego-browser` (run `/Users/sparrow/.local/bin/ego-browser skill` once per session). Retry with `BypassSandbox: true` only when the sandbox blocks Node, local ports, or macOS XPC.

## 1. Launch & Doctor

Start an isolated instance (disposable `/tmp/wxtz-verify-<RUN_ID>`, ephemeral `--port 0`, seeded via [scripts/dev/seed.ts](../../../scripts/dev/seed.ts), artifacts in `.verify-artifacts/<RUN_ID>/`) and verify health before driving:

```bash
NODE=/Users/sparrow/.local/share/pi-node/node-v22.23.1-darwin-arm64/bin/node
$NODE .agents/skills/verify-wxtz/scripts/control-wxtz.mjs launch --run-id <RUN_ID>
$NODE .agents/skills/verify-wxtz/scripts/control-wxtz.mjs doctor --run-id <RUN_ID>
```

Never drive an instance that fails `doctor` (`ok: true`, matching `gitHead`, `runId`, `dataDir`, and live `admin.overview`).

## 2. Drive

### A. Browser surface (`packages/admin` via `ego-browser`)

When loaded on `baseUrl` (`http://127.0.0.1:<port>/`), `packages/admin` auto-bootstraps credentials from `GET /__dev/bootstrap` (or sign in via `#authModal` using `#inpAuthPasscode` and `#btnAdminLoginSubmit`):

```bash
/Users/sparrow/.local/bin/ego-browser nodejs <<'EOF'
const fs = await import("node:fs");
const meta = JSON.parse(fs.readFileSync("/tmp/wxtz-verify-<RUN_ID>/instance.json", "utf8"));
const task = await taskSpace("verify-wxtz-<RUN_ID>");
const page = task.page("p1");
await page.goto(meta.baseUrl);
await page.waitForFunction(() => document.querySelector("#btnOpenAuth")?.textContent?.includes("账号"), undefined, { timeout: 5000 });
console.log({ taskSpaceId: task.spaceId, page: page.label });
console.log(await page.snapshot({ scope: "full_page" }));
EOF
```

Live navigation handles (checked automatically by `architecture-guards.test.ts`):
- Shell & modals: `#appRoot`, `#topChromeHeader`, `#btnOpenAuth`, `#authModal`, `#safeStockModal`, `#coolingModal`, `#confirmModal`, `#lightbox`, `#settlementModal`, `#reviewerModal`, `#selfCheckModal`, `#spotlightModal`, `#yarnModal`, `#toast`.
- Primary & grouped tabs (`button[data-tab="..."]`): `inbox`, `product`, `settings`, `cs`, `media`, `people`, `funnel_cfg`, `finance`, `analytics`, `csv`.

Always close the `taskSpace` cleanly when done:
```bash
/Users/sparrow/.local/bin/ego-browser nodejs -e 'const task = await taskSpace(<SPACE_ID>); await task.finish({ keep: [] });'
```

### B. Cloud API & Read-only DB Inspection (`control-wxtz.mjs`)

```bash
# Cloud routes (--role: admin | mp-weaver | mp-buyer | internal)
$NODE .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.overview
$NODE .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role mp-weaver --openid oid_staff_rev_01 --action reviewer.login --payload '{"username":"rev_01","password":"123456"}'
$NODE .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role mp-buyer --openid oid_b_verify_01 --action auth.login --payload '{"phoneCode":"wx_phone_13966668888"}'
$NODE .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role internal --action cron.dispatchTick

# Independent read-only DB inspection (/tmp/wxtz-verify-<RUN_ID>/db.json)
$NODE .agents/skills/verify-wxtz/scripts/control-wxtz.mjs inspect --run-id <RUN_ID> [--collection <name>] [--id <docId>]
```

## 3. Evidence, Stand-in Boundaries & Cleanup

- Save all proofs under `.verify-artifacts/<RUN_ID>/`: UI accessibility snapshot (`.snapshot.txt`), PNG screenshot (`.png`), CSV downloads (`page.waitForEvent("download")` + `saveAs`), and `inspect` DB snapshots (`.db.json`).
- **Stand-in boundaries**: `--mock-ports` runs real `@wxtz/shared`, `@wxtz/cloud`, and `packages/admin` over local HTTP with `InMemoryDb` + `createMockExternalPorts()`; it does not cover live Tencent CloudBase indexes/ACL, WeChat Mini-Program WebView rendering, live WeChat Pay V3 RSA signatures, Kuaidi100 webhooks, or production ZTO credentials.
- **Always tear down** (even on failure):
  ```bash
  $NODE .agents/skills/verify-wxtz/scripts/control-wxtz.mjs cleanup --run-id <RUN_ID>
  ```
  `cleanup` terminates only the recorded `pid`, removes `/tmp/wxtz-verify-<RUN_ID>`, and preserves `.verify-artifacts/<RUN_ID>/`.
