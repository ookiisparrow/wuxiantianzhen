# wuxiantianzhen verification map

Maintained index of end-to-end verification journeys for `packages/admin` and `@wxtz/cloud`. Launch, doctor, `ego-browser` bootstrap, proof rules, and `cleanup` live in [../SKILL.md](../SKILL.md); seeded baseline entities (`SEED`) live in [scripts/dev/seed.ts](../../../../scripts/dev/seed.ts).

## Features

- [Live safe stock calculator](./live-safe-stock.md): `#safeStockModal` & `admin.liveSafeStockPlan` multi-style capacity and tax-brake calculation.
- [Catalog studio and workstation bridge](./catalog-studio-and-workstation.md): `data-tab="product"` 3-end publish (`admin.listCatalogStudioAssets`, `admin.publishUnifiedCatalogItem`) and local workstation status (`#btnHelperStatus` / `#wsFrontierBadge`).
- [Douyin dual-CSV import guard](./douyin-dual-csv.md): `data-tab="csv"` zero-refund hard block (`#chkZeroRefund`), dry-run preview, formal commit, and idempotency.
- [Shipping overview, 10s arbitration, and funnel approval](./funnel-and-arbitration.md): `data-tab="inbox"` & `data-tab="people"` dispatch queue, `#lightbox` 10s photo arbitration, zero-deposit contract activation, and return-station after-sales.
- [Weekly JZH yarn CSV and 14-day bank payout](./yarn-and-payout-csv.md): `data-tab="finance"` supplier yarn CSV (`#btnExportYarnCsv`), corporate payout CSV (`#btnExportBankPayout`), `#settlementModal` remittance confirmation, and zero-diff ledger reconciliation.
- [Mini-Program to cloud full lifecycle](./mp-and-cloud-lifecycle.md): `mp-buyer` order & ready-stock lock, `webhook.wxpay`, `cron.dispatchTick`, `mp-weaver` accept & seal, `webhook.kuaidi100`, and governance/reconcile crons.
- [2-photo shipment QC, staff reviewer blind desk, and silent capacity gate](./photo-qc-and-reviewer.md): `weaver.submitFinishedWork` (2 photos), `mp-weaver` `reviewer.*` blind desk (2s dwell, 3-tier verdicts, self-review block, `mp-buyer` isolation), retired `volunteer.*` `NOT_FOUND`, and `wait_capacity` release.
- [System settings and workstation bridge](./system-settings.md): `data-tab="settings"` operator auth, 30-day device sessions, policy/cooling rules, bag stickers, multi-entity & legal contract config, and self-check (`#selfCheckModal`).
- [Autopilot banner, risk-pause probe, stop, and dispatch_ready](./autopilot-banner.md): `#dispatchCard` live workstation banner, `#wsRiskPausedAlert` probe-before-resume, `#btnWsStopNow`, and `confirm_once` `dispatch_ready` confirmation.
