# Catalog studio and workstation bridge

Verifies the 3-end product/pattern studio (`data-tab="product"`, alias `media`), catalog CRUD/publish actions, and the local workstation bridge (`packages/workstation`, `127.0.0.1:3881`).

## Sub-features

- **Live pattern & BOM studio**: `admin.listCatalogStudioAssets` with 15–60 byte Doudian title meter (`#titleByteBadge` — `.sr-only` on initial render when valid, switches to visible green `.badge.b-ok` on `input`, or red `.badge.b-err` against single-source `DOUDIAN_FORBIDDEN_TITLE_WORDS` including `"零抽佣"` — and `#prodNameError`), yarn cost & non-deficit guard (`#yarnCostBadge`, `#yarnPoolGuardMount` — renders `.guard-note[role="alert"]` only on outage/deficit), creator margin bar (`#marginBarMount`, `#chkProdCreator`, inside a collapsed `<details>`), 12-color outage modal (`#btnOpenYarnModal` / `#yarnModal` -> `button[data-toggle-yarn-stock]` calling `admin.upsertYarn`), stitch-video picker (`button[data-open-vid-pick]` / `#videoPickerModal`), and phone preview (`#btnOpenPhonePreview` / `#phonePreviewModal`, `#btnPrevRoleToggle`).
- **Atomic & granular catalog writes**: `#btnProdClone` (local draft clone only), `#btnProdPubMini` (`admin.upsertPattern` -> `admin.publishUnifiedCatalogItem`), `#btnProdPubAll` (same two cloud calls + workstation `POST /api/workstation/create-product` when online), `#btnProdDownloadXlsx` (`admin.liveSafeStockPlan` + workstation `POST /api/workstation/xlsx/product`, disabled offline); plus granular cloud actions `admin.upsertYarn`, `admin.upsertPatternModule`, `admin.upsertPattern`, `admin.upsertStyle`, `admin.bindStyleDoudianProduct`, and `admin.upsertProduct`.
- **Local workstation bridge**: topbar `#btnHelperStatus` (`#selfCheckModal`), `inbox`-tab autopilot controls (`#wsFrontierBadge`, `#wsRiskPausedAlert`, `#btnWsStopNow`, `#selWsSyncMode`), `admin.workstationHeartbeat`, and `admin.getCopilotStateSnapshot`.

## How to get to it (user POV)

- Click `.desktop-nav-seg button[data-tab="product"]`, edit `#inpProdTitle` and BOM/pricing, confirm green `#titleByteBadge` (`b-ok` after editing) and no `.guard-note` alert in `#yarnPoolGuardMount`, optionally toggle `#yarnModal`, preview via `#btnOpenPhonePreview`, or mount a video via `#videoPickerModal`, then click `#btnProdPubMini` (cloud-only) or `#btnProdPubAll` (cloud + Doudian).

## Driving it with ego-browser and control-wxtz

- Switch via `await page.click('.desktop-nav-seg button[data-tab="product"]')`, clone or edit title, trigger `#btnProdPubMini`, and confirm `#toast` reports success (`云端图解/款式/小程序商品已发布`).
- Verify persistence via `control-wxtz.mjs inspect --run-id <RUN_ID> --collection styles`, `--collection products`, `--collection patterns`, and `--collection auditLog`.
- Optional workstation check: run `control-wxtz.mjs workstation start --run-id <RUN_ID>` and `workstation status --run-id <RUN_ID>` (probes unauthenticated `GET /health` and authenticated `GET /api/workstation/status` with `X-Workstation-Token`; to connect the browser UI, open `?wsPort=<wsMeta.port>` and apply `wsMeta.token` via `#inpWorkstationToken` + `#btnSaveWorkstationToken`), or run `npm run verify:e2e`.

## Gotchas

- When `packages/workstation` is stopped, the console degrades cleanly (`body.helper-offline`) without blocking any cloud tab.
- Default Doudian listing action is `save_draft` against golden template `3858030749064233873` (`[母版勿删]`, `cid=1000005698`).
