---
name: verify-wxtz-bizflow
description: >-
  End-to-end local business-lifecycle verification for wuxiantianzhen across Local Doudian
  Digital Twin, isolated wxtz-api cloud dev-server + Admin Web Console, real workstation
  (WXTZ_SIM_ONLY=1), and ego-browser: Doudian order ingest -> dispatch -> weaver accept &
  2-photo submit -> staff blind QC -> bag seal + workstation online-ship / refund cancel-pickup
  -> pickup yarn pool accrual -> 7-day craft fee accrual & 14-day bank payout reconciliation.
  Complements (does not replace) verify-wxtz; explicitly maps local-sim-only vs real-store
  first-wave manual-watch boundaries.
---

# Verify wuxiantianzhen Business Flow (`verify-wxtz-bizflow`)

Drives one complete, isolated **real business lifecycle** across 3 live local processes (**Doudian Digital Twin** + **Cloud `dev-server` / Admin Web Console** + **Workstation `ego_cdp`**) with real `ego-browser` UI actions, cloud state transitions, and persisted double-entry ledger verification.

- **Complementarity with `verify-wxtz`**: Keep [verify-wxtz](../verify-wxtz/SKILL.md) for single-surface Admin/API feature drills (tabs, 15 modals, 133 actions, CS/DLQ/settings). Reach for `verify-wxtz-bizflow` before release or after touching cross-stage orchestration (ingest, dispatch, QC, sealing, workstation ship/cancel, pickup yarn accrual, 7-day settlement, 14-day bank payout).
- **Related full-MP suite**: When Mini-Program WebView rendering in WeChat DevTools also needs verification, run `npm run verify:e2e` ([verify-four-end-e2e.ts](../../../scripts/verify-four-end-e2e.ts)) or `npm run verify:mp` ([verify-mp-devtools.mjs](../../../scripts/verify-mp-devtools.mjs)).
- **Feature map**: Read [features/README.md](./features/README.md) first for stage-by-stage recipes and preconditions.
- **Release stop line**: This skill stops strictly **before** production deployment. Never write test data to `cloud1-d8g0zdtwsc86f0ed8` or run `release:deploy` from a verification run (see [release-wxtz](../release-wxtz/SKILL.md)).

## 1. Local Simulation vs. Real-Store First-Wave Boundaries

| 业务环节 | 只能本地仿真（严禁真店/正式库执行） | 必须在真店首波人工盯跑（仿真无法替代） |
|---|---|---|
| **抖店进单与店铺开关** | 造虚拟单、自买/织女下单测试（真店自买触犯抖店《虚假交易处置细则》最低罚 ¥1,000 至清退）、CSRF 10010 / 10008 / 滑块混沌注入 | 真店开卖前人工核对 **3 项必改开关**（关「自动合并」、发货地改「系统计算发货地」、一品一件开「自动发货」）；首波人工盯跑真实 DOM/RPC 报文与历史报表短信验证 |
| **派单与冷却期** | 虚拟时钟跳过冷却期 / 非派单时段、隔离种子织女做确定性派单 | 真实织女真机小程序接收派单提醒（一次性订阅消息 + 腾讯云实名短信兜底） |
| **织女接单交图与盲审** | 本地上传 demo 图片、负向守卫演练（`dwellMs < 2000`、跨端 `FORBIDDEN`、空拒因） | 织女端体验版/正式版真机拍照上传、`wx.getPhoneNumber`、隐私指引授权与实体刻度卡拍摄规范 |
| **封袋、工作站发件与退单撤件** | 模拟发件波次、模拟未揽收退单撤件（`cancel_online_send`）、Snapshot 2 运费突涨/改址伏击、SIGKILL 断电 WAL 恢复 | 工作站保持 **`confirm_once` 人工盯跑 1–2 波**；核对 1 主 + 1 兜底阶梯运费、500 存量地址短信验证码流程、**真店首笔真实单纸质代打面单隐私脱敏与乡镇 17:00 当日揽收率** |
| **揽收入账毛线与运费对账** | 注入包裹中心 `collectTime` 与运费账单，验证 `shipped` 即刻写 `accrue_yarn:<pkgId>` 入 `LIAB_YARN_POOL` | 真店包裹中心 `.xlsx` 真实字段核对（严禁认「已发货」，只认 `揽件时间` 非空）、在线寄件账单 5 分钟冷却及次日称重尾差聚合 |
| **7 天计提与 14 天网银打款** | 时钟快进 `+8d` / `+14d` 触发 `cron.dailySettleAndReconcile`、导出/核销测试批次、零差错复式账本审计 | 真实对公网银客户端导入 CSV 实际划款、逐笔核对银行回单与退票重付后再点 `#btnSettleConfirm`；离线冷备 `WXTZ_BANK_CRYPTO_KEY` |

Full breakdown: [features/06-simulation-vs-real-store-boundaries.md](./features/06-simulation-vs-real-store-boundaries.md).

## 2. Launch

Starts all 3 isolated local processes on ephemeral ports with scratch state under `/tmp/wxtz-bizflow-<RUN_ID>/`, `WXTZ_SIM_ONLY=1`, `WXTZ_DOUDIAN_ORIGIN=http://127.0.0.1:<twinPort>`, daytime CST clock alignment, seeded styles/bindings, and two fresh weavers (`main` + `cancel`, `creditScore: 100` so blind QC is mandatory). Never touches `:3880`, `:3881`, `verify-wxtz` instances, or production Doudian.

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts launch --run-id <RUN_ID>
```

Ready criteria enforced by `launch`:
- Digital Twin answers `GET /__chaos/state` with active CSRF token.
- Cloud `dev-server` answers `GET /__doctor` (`ok: true`) with freshly seeded DB and JWT token.
- Workstation answers `GET /health` (`ok: true`) and accepts `POST /api/workstation/config` bound to the isolated twin & cloud URLs.

## 3. Doctor

Read-only check verifying all 3 PIDs are alive, `gitHead` matches repo `HEAD`, `dataDir` matches `/tmp/wxtz-bizflow-<RUN_ID>/cloud-data`, `twinOrigin` is loopback-only, workstation status is healthy, and Admin JWT auth passes `admin.overview`. Run before driving or whenever anything looks off:

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts doctor --run-id <RUN_ID>
```

Never drive a stack whose `doctor` output does not return `"ok": true`.

## 4. Drive

### A. One-shot full 7-stage mainline + cancel-pickup branch

Runs the entire lifecycle end-to-end (real `ego-browser` UI against Digital Twin + Admin Web Console, real workstation pull/dispatch/cancel/reconcile, weaver + blind reviewer cloud actions, `+8d` 7-day accrual, `+14d` bank payout CSV export & `#settlementModal` remittance confirmation, and 0-diff double-entry ledger audit):

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts run-mainline --run-id <RUN_ID>
```

### B. Step-by-step harness commands (for targeted debugging or partial stages)

```bash
# Cloud API (roles: admin | mp-weaver | mp-buyer | internal | public)
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts api --run-id <RUN_ID> --role admin --action admin.overview
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts api --run-id <RUN_ID> --role internal --action cron.dispatchTick

# Isolated workstation API
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts ws --run-id <RUN_ID> --method GET --path /api/workstation/status
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts ws --run-id <RUN_ID> --method POST --path /api/workstation/sync-orders --body '{"pullOnly":true}'

# Isolated Doudian Digital Twin control
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts twin --run-id <RUN_ID> --op state

# Virtual cloud clock advance (auto-refreshes adminToken & syncs workstation token)
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts clock --run-id <RUN_ID> --days 8

# Read-only persisted DB inspection & double-entry ledger audit
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts inspect --run-id <RUN_ID> --collection orderPackages
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts inspect --run-id <RUN_ID> --ledger-audit
```

### C. Manual `ego-browser` attachment

Read `/tmp/wxtz-bizflow-<RUN_ID>/stack.json` for `cloud.baseUrl`, `workstation.port`, `twin.origin`, and `egoSpaces.admin`. Always open `${cloud.baseUrl}/?wsPort=${workstation.port}`, clear origin storage, and pin `localStorage.setItem("wxtz_admin_db_mode_v1", "local")` before interacting so the tab never attaches to host `:3881`.

Key verified UI handles:
- Manual wave menu: `#btnManualMenu` -> `#manualMenuPopover button[data-wave="sync_all"]`, `button[data-wave="dispatch_all"]`, `button[data-wave="reconcile"]`, `button[data-tab="csv"]`
- Confirmation modal & toast: `#confirmModal[open] #btnCfmOk`, `#toastText`
- Manual sign button (in `csv` view): `button[data-confirm-signed="<packageId>"]`
- Bank payout & remittance: `button[data-tab="settings"]` -> `button[data-settings-sec="money"]` -> `#btnExportBankPayout` -> `button[data-open-settle]` -> `#settlementModal[open] #btnSettleConfirm`

## 5. Evidence & Proof Standards

All proof artifacts are written to `.verify-artifacts/bizflow-<RUN_ID>/` (gitignored, preserved across `cleanup`):
- `00-doctor.json`: pre-drive 3-service health & git revision check.
- `01-doudian-twin-order.png` through `07-admin-bank-payout-settled.png`: action-to-result browser screenshots across Digital Twin, Admin dispatch, pickup reconcile, manual sign, and bank settlement modal.
- `bank-payout.csv`: exported corporate bank batch CSV with verified decrypted account, `28.00` craft fee, and `${weaverShortCode}-${periodLabel}` memo.
- `db-snapshot.json`: full persisted Cloud DB snapshot proving every collection state (`orderPackages`, `shipments`, `photoReviews`, `weaverAccounts`, `ledgerEntries`, `settlementBatches`, `weaverStock`).
- `twin.log`, `cloud.log`, `workstation.log`: runtime logs of all 3 isolated services.
- `summary.json`: machine-readable stage pass log, order/package/tracking/batch IDs, cancel-pickup verification, and 0-diff double-entry ledger audit (`unbalancedEntryIds: []`, `accountDrifts: []`, `negativeWalletCount: 0`, `totalDebitFen === totalCreditFen`).

Proof rules:
- Exercise real user/API entrypoints — never mutate `db.json` directly or bypass auth/CAS.
- Capture both the action and the resulting persisted state (DB + ledger + UI).
- Mocks are restricted strictly to production boundaries already isolated in code (`--mock-ports`, Local Doudian Digital Twin, virtual clock `/__dev/time`).

## 6. Cleanup

Always run cleanup (including after any failed run). Cleanup terminates ONLY the exact PIDs stored in `/tmp/wxtz-bizflow-<RUN_ID>/stack.json`, closes the run's dedicated `ego-browser` task spaces, deletes `/tmp/wxtz-bizflow-<RUN_ID>`, and verifies `.verify-artifacts/bizflow-<RUN_ID>/` remains intact:

```bash
./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts cleanup --run-id <RUN_ID>
```

## 7. Helpers

- [scripts/control-bizflow.ts](./scripts/control-bizflow.ts): executable orchestration CLI (`launch`, `doctor`, `api`, `ws`, `twin`, `clock`, `inspect`, `run-mainline`, `cleanup`).
- [scripts/twin-daemon.ts](./scripts/twin-daemon.ts): detached daemon wrapper around [scripts/sim/doudianDigitalTwin.ts](../../../scripts/sim/doudianDigitalTwin.ts) spawned by `control-bizflow.ts launch`.
