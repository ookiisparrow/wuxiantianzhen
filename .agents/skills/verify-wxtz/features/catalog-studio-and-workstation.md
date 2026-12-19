# Catalog studio and workstation bridge

Verifies the 3-end product/pattern studio (`data-tab="product"`, alias `media`), catalog CRUD/publish actions, and the local workstation bridge (`packages/workstation`, `127.0.0.1:3881`).

## Sub-features

- **Live pattern & BOM studio**: `admin.listCatalogStudioAssets` with 15–60 byte Doudian title meter (`#titleByteBadge`, `#prodNameError`), yarn cost & non-deficit guard (`#yarnCostBadge`, `#yarnPoolGuardMount`), creator margin bar (`#marginBarMount`, `#chkProdCreator`), 12-color outage modal (`#btnOpenYarnModal` / `#yarnModal`), stitch-video picker (`button[data-open-vid-pick]` / `#videoPickerModal`), and phone preview (`#btnOpenPhonePreview` / `#phonePreviewModal`, `#btnPrevRoleToggle`).
- **Atomic & granular catalog writes**: `#btnProdPubMini`, `#btnProdPubAll`, `#btnProdClone`, `#btnProdDownloadXlsx` (`admin.publishUnifiedCatalogItem`); plus granular cloud actions `admin.upsertYarn`, `admin.upsertPatternModule`, `admin.upsertPattern`, `admin.upsertStyle`, `admin.bindStyleDoudianProduct`, and `admin.upsertProduct`.
- **Local workstation bridge**: `#btnHelperStatus`, `#wsFrontierBadge`, `#wsRiskPausedAlert`, `#btnWsStopNow`, `#selWsSyncMode`, `admin.workstationHeartbeat`, and `admin.getCopilotStateSnapshot`.

## How to get to it (user POV)

- Click `button[data-tab="product"]`, edit `#inpProdTitle` and BOM/pricing, confirm green meters in `#titleByteBadge` and `#yarnPoolGuardMount`, optionally preview via `#btnOpenPhonePreview` or mount a video via `#videoPickerModal`, then click `#btnProdPubMini` (cloud-only) or `#btnProdPubAll` (cloud + Doudian).

## Driving it with ego-browser and control-wxtz

- Switch via `await page.click('button[data-tab="product"]')`, trigger `#btnProdPubMini`, and confirm `#toast` reports success.
- Verify persistence via `control-wxtz.mjs inspect --run-id <RUN_ID> --collection styles`, `--collection products`, `--collection patterns`, and `--collection auditLog`.
- Optional workstation check: run `control-wxtz.mjs workstation start --run-id <RUN_ID>` and `workstation status --run-id <RUN_ID>` (probes unauthenticated `GET /health` and authenticated `GET /api/workstation/status` with `X-Workstation-Token`), or run `npm run verify:e2e`.

## Gotchas

- When `packages/workstation` is stopped, the console degrades cleanly (`body.helper-offline`) without blocking any cloud tab.
- Default Doudian listing action is `save_draft` against golden template `3858030749064233873` (`[母版勿删]`, `cid=1000005698`).
