# Catalog studio and workstation bridge

Verifies the 3-end product/pattern studio (`data-tab="product"`), `admin.listCatalogStudioAssets` / `admin.publishUnifiedCatalogItem`, and the local workstation bridge (`packages/workstation`, `127.0.0.1:3881`).

## Sub-features

- Live pattern & BOM studio (`admin.listCatalogStudioAssets`) with 15–60 byte Doudian title meter (`#titleByteBadge`, `#prodNameError`), yarn cost & non-deficit guard (`#yarnCostBadge`, `#yarnPoolGuardMount`), creator margin bar (`#marginBarMount`, `#chkProdCreator`), 12-color outage modal (`#btnOpenYarnModal` / `#yarnModal`), and phone preview (`#btnOpenPhonePreview` / `#phonePreviewModal`).
- Atomic cloud publish (`#btnProdPubMini`, `#btnProdPubAll`, `#btnProdClone`, `#btnProdDownloadXlsx`) via `admin.publishUnifiedCatalogItem` persisting `styles`, `products`, and cloned `patterns`.
- Local workstation status & safety controls (`#btnHelperStatus`, `#wsFrontierBadge`, `#wsRiskPausedAlert`, `#btnWsStopNow`, `#selWsSyncMode`).

## How to get to it (user POV)

- Click `button[data-tab="product"]`, edit `#inpProdTitle` and BOM/pricing, confirm green meters in `#titleByteBadge` and `#yarnPoolGuardMount`, then click `#btnProdPubMini` (cloud-only) or `#btnProdPubAll` (cloud + Doudian).

## Driving it with ego-browser and control-wxtz

- Switch via `await page.click('button[data-tab="product"]')`, trigger `#btnProdPubMini`, and confirm `#toast` reports success.
- Verify persistence via `control-wxtz.mjs inspect --run-id <RUN_ID> --collection styles`, `--collection products`, and `--collection auditLog`.
- Optional workstation check: start `npm run workstation`, verify `GET http://127.0.0.1:3881/api/workstation/status`, and confirm `#btnHelperStatus` leaves offline state.

## Gotchas

- When `packages/workstation` is stopped, the console degrades cleanly (`body.helper-offline`) without blocking any cloud tab.
- Default Doudian listing action is `save_draft` against golden template `3858030749064233873` (`[母版勿删]`, `cid=1000005698`).
