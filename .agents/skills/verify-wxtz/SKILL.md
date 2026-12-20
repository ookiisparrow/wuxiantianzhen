---
name: verify-wxtz
description: >-
  Drive and verify the wuxiantianzhen Admin Web Console (packages/admin, 3 primary tabs +
  5 settings sections + 15 dialogs) and unified wxtz-api cloud router (@wxtz/cloud,
  132 actions). Use when proving UI, API, dispatch, CSV, CS/after-sales, DLQ, funnel,
  reviewer QC, or ledger behavior.
---

# Verify wuxiantianzhen (`verify-wxtz`)

Drives `packages/admin` in `ego-browser` against an isolated local `wxtz-api` server (`scripts/dev-server.ts`) and checks persisted DB state read-only. Start with [features/README.md](./features/README.md) to pick journeys.

Related suites: `npm run verify:mp` ([scripts/verify-mp-devtools.mjs](../../../scripts/verify-mp-devtools.mjs), `--strict-auth`) and `npm run verify:e2e` ([scripts/verify-four-end-e2e.ts](../../../scripts/verify-four-end-e2e.ts), four-end stack).

## 1. Launch, Workstation & Doctor

Runtime paths and sandbox rules follow `AGENTS.md` §3.

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs launch --run-id <RUN_ID>
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs doctor --run-id <RUN_ID>
# Optional isolated workstation (real server exposes GET /health & token-protected GET /api/workstation/status; no /api/workstation/health route):
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs workstation start --run-id <RUN_ID> [--port 0]
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs workstation status --run-id <RUN_ID> [--ws-url http://127.0.0.1:3881] [--health-path /health]
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs doctor --run-id <RUN_ID> --check-workstation
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs workstation stop --run-id <RUN_ID>
```

Never drive an instance failing `doctor` (`ok: true`, matching `gitHead`, `runId`, `dataDir`, `admin.overview`).

## 2. Drive

### A. Browser (`packages/admin` via `ego-browser`)

`baseUrl` auto-bootstraps via `GET /__dev/bootstrap` (or sign in via `#authModal` using `#inpAuthPasscode` and `#btnAdminLoginSubmit`):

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

Navigation handles (detail selectors per flow live in [features/README.md](./features/README.md)):
- **Shell**: `#appRoot`, `#topChromeHeader`, `#appVersionBadge`, `#btnEnvCapsule`, `#envCapsulePopover`, `#envRescueBanner`, `#btnOpenSpotlight`, `#btnHelperStatus`, `#btnOpenAuth`, `#toast`.
- **3 primary tabs** (`button[data-tab="..."]`): `inbox` (`待处理`), `product` (`产品管理`), `settings` (`设置`).
- **5 settings sections** (`button[data-settings-sec="..."]`): `auto` (`自动规则`), `weaver` (`织女与袋码`), `money` (`账单与报表`), `device` (`本机与表格`), `more` (`更多设置`).
- **Secondary sub-views** (not top-nav): `cs` (`data-tab="cs"`), `csv` (`data-tab="csv"`), `media` (alias for `product`). Legacy keys (`people`, `funnel_cfg`, `finance`, `analytics`) redirect internally to `settings`.
- **15 `<dialog>` modals**: `#lightbox`, `#coolingModal`, `#confirmModal`, `#authModal`, `#safeStockModal`, `#offlineShipModal`, `#settlementModal`, `#reviewerModal`, `#videoPickerModal`, `#selfCheckModal`, `#spotlightModal`, `#yarnModal`, `#phonePreviewModal`, `#weaverDrawerModal`, `#bagStickerQrModal`.

Close `taskSpace` cleanly: `await task.finish({ keep: [] });`.

### B. Cloud API & DB Inspection

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.overview
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role mp-weaver --openid oid_staff_rev_01 --action reviewer.login --payload '{"username":"rev_01","password":"123456"}'
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role mp-buyer --openid oid_b_verify_01 --action auth.login --payload '{"phoneCode":"wx_phone_13966668888"}'
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs api --run-id <RUN_ID> --role internal --action cron.dispatchTick
./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs inspect --run-id <RUN_ID> [--collection <name>] [--id <docId>]
```

## 3. Evidence, Stand-in Boundaries & Cleanup

- Store proofs under `.verify-artifacts/<RUN_ID>/` (`.snapshot.txt`, `.png`, downloaded CSV, `.db.json`).
- `--mock-ports` does not cover live CloudBase indexes/ACL, MP WebView rendering (use `npm run verify:mp`), live WxPay V3 RSA signatures, Kuaidi100 webhooks, or production ZTO credentials.
- Always run cleanup (even on failure):
  ```bash
  ./scripts/with-node.sh node .agents/skills/verify-wxtz/scripts/control-wxtz.mjs cleanup --run-id <RUN_ID>
  ```
