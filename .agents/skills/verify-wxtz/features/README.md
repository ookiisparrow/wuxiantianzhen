# wuxiantianzhen verification map

Maintained index of end-to-end verification journeys for `packages/admin` (3 primary tabs, 5 settings sections, 15 `<dialog>` modals), `packages/workstation` (15 exception kinds), and `@wxtz/cloud` (all 133 actions from [router.ts](../../../../packages/cloud/src/runtime/router.ts)). Launch, workstation lifecycle, doctor, `ego-browser` bootstrap, proof rules, and `cleanup` live in [../SKILL.md](../SKILL.md); seeded baseline entities (`SEED`) live in [scripts/dev/seed.ts](../../../../scripts/dev/seed.ts).

Automated entrypoints: `npm run verify:mp` (Mini-Program DevTools under `--strict-auth`) and `npm run verify:e2e` (four-end E2E stack).

## Features

- [Live safe stock calculator](./live-safe-stock.md): `#safeStockModal` & `admin.liveSafeStockPlan` multi-style capacity and tax-brake calculation.
- [Catalog studio and workstation bridge](./catalog-studio-and-workstation.md): `data-tab="product"` 3-end publish (`admin.listCatalogStudioAssets`, `admin.publishUnifiedCatalogItem`, `admin.upsert*`, `admin.bindStyleDoudianProduct`), `#yarnModal`, `#videoPickerModal`, `#phonePreviewModal`, and workstation bridge (`GET /health`, `GET /api/workstation/status`).
- [Douyin dual-CSV import guard](./douyin-dual-csv.md): `data-tab="csv"` zero-refund hard block (`#chkZeroRefund`), dry-run preview, idempotent commit, cooling release, and manual-hold controls.
- [Shipping overview, 10s arbitration, and funnel approval](./funnel-and-arbitration.md): `data-tab="inbox"` & `settings` -> `data-settings-sec="weaver"` (`#weaverDrawerModal`, `#offlineShipModal`, `#lightbox`), dispatch queue, zero-deposit contract activation, logistics/reship sync, and weaver governance.
- [Weekly JZH yarn CSV and 14-day bank payout](./yarn-and-payout-csv.md): `settings` -> `data-settings-sec="money"` yarn CSV export/redownload, bank payout CSV export/redownload, `#settlementModal` remittance/void, return resale, courier claims, and zero-diff reconciliation.
- [Mini-Program to cloud full lifecycle](./mp-and-cloud-lifecycle.md): `auth.login`, all 11 `buyer.*` actions (including `buyer.claimPassport`), weaver order/yarn/exit/ticket actions, `webhook.wxpay`, `webhook.kuaidi100`, `system.health`, and all 5 `cron.*` triggers.
- [2-photo shipment QC, staff reviewer blind desk, and silent capacity gate](./photo-qc-and-reviewer.md): weaver onboarding/trial/sample/contract + 2-photo QC, `mp-weaver` `reviewer.*` blind desk, `#reviewerModal`, retired `volunteer.*` `NOT_FOUND`, and `wait_capacity` release.
- [System settings and workstation bridge](./system-settings.md): `data-tab="settings"` (`auto`, `weaver`, `money`, `device`, `more`), auth/refresh/device sessions, `#bagStickerQrModal`, alert webhook sync, entity/legal config, and `#selfCheckModal`.
- [Autopilot banner, risk-pause probe, stop, and 15 exception cards](./autopilot-banner.md): `#dispatchCard`, `#wsRiskPausedAlert`, `#btnWsStopNow`, `#coolingModal`, `#wsAutoScheduleCard`, and all 15 `WorkstationExceptionCard["kind"]` mappings.
- [CS desk, fulfillment X-ray, and full-stage after-sales](./cs-aftersale.md): `data-tab="cs"` (`tickets` and `aftersales` modes), `admin.listTickets`/`resolveTicket`, `lookupOrderFulfillmentCard`/`batchLookupOrderFulfillmentCards`, and all after-sale/refund/return/loss actions.
- [Health check, DLQ, watchdog, and analytics](./dlq-and-analytics.md): `settings` -> `data-settings-sec="more"` (`#cfgHealthCard`, `#btnRefreshHealth`, `data-resolve-dlq`, style metrics), `admin.systemHealthCheck`, `admin.listDeadLetters`/`resolveDeadLetter`, `admin.getAnalyticsSummary`, `admin.workstationHeartbeat`, and `cron.fiveMinuteWatchdog`.
