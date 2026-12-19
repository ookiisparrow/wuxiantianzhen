---
name: verify-wxtz
description: >-
  Drive and verify the wuxiantianzhen (无限天真 / 织女平台) Admin Web Console
  (packages/admin, 3 primary tabs + 5 settings sections + 15 dialogs) and unified
  wxtz-api cloud router (@wxtz/cloud, 132 actions across auth, weaver, reviewer,
  buyer, admin, system, webhook, and cron). Use this skill whenever proving UI,
  API, dispatch, CSV import/export, CS/after-sales, DLQ/analytics, funnel,
  reviewer QC, or double-entry ledger behavior in this repository.
---

# Verify wuxiantianzhen (`verify-wxtz`)

Drives `packages/admin` in `ego-browser` against an isolated local `wxtz-api` server (`scripts/dev-server.ts`) and verifies persisted mutations via read-only DB inspection. Read [features/README.md](./features/README.md) first to select the journey(s) matching your change.

Runtime wrappers: run Node via `./scripts/with-node.sh`; run browser checks via `ego-browser` (default `~/.local/bin/ego-browser` or `$EGO_BROWSER_BIN`; run `ego-browser skill` once per session). Request `BypassSandbox: true` only when the sandbox blocks Node, local ports, or macOS XPC.

Related automated suites:
- Mini-Program DevTools E2E (under `--strict-auth`): `npm run verify:mp` (`scripts/verify-mp-devtools.mjs`)
- Four-end E2E (`admin` + `workstation` + `mp-weaver` + `mp-buyer` + `cloud`): `npm run verify:e2e` (`scripts/verify-four-end-e2e.ts`)

## 1. Launch, Workstation Lifecycle & Doctor

Launch an isolated cloud/admin instance (`/tmp/wxtz-verify-<RUN_ID>`, `--port 0`, `--strict-auth`, `--mock-ports`, seeded via [scripts/dev/seed.ts](../../../scripts/dev/seed.ts), artifacts in `.verify-artifacts/<RUN_ID>/`). On launch timeout or early exit, `control-wxtz.mjs` terminates the spawned detached child process group so no orphan PIDs leak:

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs launch --run-id <RUN_ID>
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs doctor --run-id <RUN_ID>
```

Optional isolated local workstation lifecycle (`packages/workstation/src/server.ts`, state under `/tmp/wxtz-verify-<RUN_ID>-ws`; real server exposes unauthenticated `GET /health` and token-protected `GET /api/workstation/status` — there is no `/api/workstation/health` route in `server.ts`, though `--health-path` overrides the probe path for mocks):

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs workstation start --run-id <RUN_ID> [--port 0]
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs workstation status --run-id <RUN_ID> [--ws-url http://127.0.0.1:3881] [--health-path /health]
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs doctor --run-id <RUN_ID> --check-workstation
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs workstation stop --run-id <RUN_ID>
```

Never drive an instance failing `doctor` (`ok: true`, matching `gitHead`, `runId`, `dataDir`, and `admin.overview`).

## 2. Drive

### A. Browser surface (`packages/admin` via `ego-browser`)

When opened on `baseUrl` (`http://127.0.0.1:<port>/`), `packages/admin` auto-bootstraps from `GET /__dev/bootstrap` (or sign in via `#authModal` using `#inpAuthPasscode` and `#btnAdminLoginSubmit`):

```bash
~/.local/bin/ego-browser nodejs <<'EOF'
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

Verified navigation handles:
- **Shell**: `#appRoot`, `#topChromeHeader`, `#appVersionBadge`, `#btnEnvCapsule`, `#envCapsulePopover`, `#envRescueBanner`, `#btnOpenSpotlight`, `#btnHelperStatus`, `#btnOpenAuth`, `#toast`.
- **3 primary top-nav tabs** (`button[data-tab="..."]`): `inbox` (`待处理`), `product` (`产品管理`), `settings` (`设置`).
- **5 settings sections** (under `settings`, `button[data-settings-sec="..."]`): `auto` (`自动规则`), `weaver` (`织女与袋码`), `money` (`账单与报表`), `device` (`本机与表格`), `more` (`更多设置`).
- **Secondary sub-views** (not top-nav buttons): `cs` (via `data-open-aftersales`, `data-open-ticket`, or `data-tab="cs"` in `#cfgHealthCard`), `csv` (via `data-tab="csv"` in offline banner, manual menu, settings `device`/`more`, or Spotlight), `media` (alias rendering `product`). Legacy keys `people`, `funnel_cfg`, `finance`, `analytics` are internal redirect aliases to `settings` sections and are not top-nav tabs.
- **All 15 `<dialog>` modals** (`packages/admin/index.html`):
  1. `#lightbox` (`#lbTitle`, `#btnLbToggleRef`, `#btnLbPrev`, `#btnLbNext`, `#btnCloseLb`, `#lbBody`, `#btnLbBack`, `#btnLbApprove`)
  2. `#coolingModal` (`#coolTitle`, `#btnCloseCool`, `#coolingList`, `button[data-release-cooling]`, `button[data-hold-pkg]`)
  3. `#confirmModal` (`#cfmTitle`, `#btnCloseCfm`, `#cfmDesc`, `#cfmDetails`, `#btnCfmCancel`, `#btnCfmOk`)
  4. `#authModal` (`#authTitle`, `#btnCloseAuth`, `#authModalBody`, `#inpAuthPasscode`, `#inpAuthEndpoint`, `#chkAuthPersist30d`, `#btnAdminLoginSubmit`, `#btnAuthGoSettings`, `#btnAdminLogout`)
  5. `#safeStockModal` (`#safeStockTitle`, `#btnCloseSafeStock`, `#safeStockBody`, `#inpSsHorizon`, `#inpSsWeight`, `#btnSsCalc`, `#btnSsXlsx`, `#btnSsCancel`, `#btnSsPush`)
  6. `#offlineShipModal` (`#offShipTitle`, `#btnCloseOffShip`, `#offlineShipBody`, `#btnOffShipCancel`)
  7. `#settlementModal` (`#settleTitle`, `#btnCloseSettle`, `#settlementBody`, `input[data-settle-fail]`, `#btnSettleVoid`, `#btnSettleCancel`, `#btnSettleConfirm`)
  8. `#reviewerModal` (`#revModalTitle`, `#btnCloseRevModal`, `#reviewerModalBody`, `#inpRevName`, `#inpRevAcc`, `#inpRevPwd`, `#selRevBound`, `#btnRevCancel`, `#btnRevSave`)
  9. `#videoPickerModal` (`#vidPickTitle`, `#btnCloseVidPick`, `#videoPickerBody`, `button[data-pick-vid]`, `#btnVidPickDone`)
  10. `#selfCheckModal` (`#selfCheckTitle`, `#btnSelfCheckRerunFull`, `#btnCloseSelfCheck`, `#selfCheckModalBody`, `#btnModalReconnectWs`, `button[data-jump-health]`)
  11. `#spotlightModal` (`#spotlightInput`, `#btnCloseSpotlight`, `#spotlightBody`, `button[data-spot-lookup]`, `button[data-spot-task]`, `button[data-spot-weaver]`, `button[data-spot-nav]`)
  12. `#yarnModal` (`#yarnModalTitle`, `#btnCloseYarnModal`, `#yarnModalBody`, `button[data-toggle-yarn-stock]`)
  13. `#phonePreviewModal` (`#phonePreviewTitle`, `#btnPrevRoleToggle`, `#btnClosePhonePreview`, `#phonePreviewBody`)
  14. `#weaverDrawerModal` (`#weaverDrawerTitle`, `#btnCloseWeaverDrawer`, `#weaverDrawerBody`, `button[data-credit-delta]`, `button[data-switch-pool]`, `button[data-toggle-style]`, `button[data-resync-addr]`, `button[data-preflight-del]`)
  15. `#bagStickerQrModal` (`#bagQrTitle`, `#btnCloseBagQrModal`, `#bagStickerQrBody`, `button[data-pick-bag-qr]`)

Close `taskSpace` cleanly when done:
```bash
~/.local/bin/ego-browser nodejs -e 'const task = await taskSpace(<SPACE_ID>); await task.finish({ keep: [] });'
```

### B. Cloud API & Read-only DB Inspection (`control-wxtz.mjs`)

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.overview
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role mp-weaver --openid oid_staff_rev_01 --action reviewer.login --payload '{"username":"rev_01","password":"123456"}'
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role mp-buyer --openid oid_b_verify_01 --action auth.login --payload '{"phoneCode":"wx_phone_13966668888"}'
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role internal --action cron.dispatchTick

# Read-only DB inspection (/tmp/wxtz-verify-<RUN_ID>/db.json)
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs inspect --run-id <RUN_ID> [--collection <name>] [--id <docId>]
```

## 3. Evidence, Stand-in Boundaries & Cleanup

- Save proofs under `.verify-artifacts/<RUN_ID>/`: accessibility snapshot (`.snapshot.txt`), PNG (`.png`), CSV downloads (`page.waitForEvent("download")` + `saveAs`), and `inspect` snapshots (`.db.json`).
- **Stand-in boundaries**: `--mock-ports` runs real `@wxtz/shared`, `@wxtz/cloud`, and `packages/admin` over local HTTP with `InMemoryDb` + `createMockExternalPorts()`; it does not cover live CloudBase indexes/ACL, WeChat Mini-Program WebView rendering (use `npm run verify:mp`), live WeChat Pay V3 RSA signatures, Kuaidi100 webhooks, or production ZTO credentials.
- **Always tear down** (even on failure):
  ```bash
  ./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs cleanup --run-id <RUN_ID>
  ```
  `cleanup` terminates both recorded dev-server and managed workstation process groups (`SIGTERM` -> `SIGKILL`), deletes `/tmp/wxtz-verify-<RUN_ID>` and `/tmp/wxtz-verify-<RUN_ID>-ws`, and preserves `.verify-artifacts/<RUN_ID>/`.
