# Catalog studio (3-end unified publish) and local workstation bridge

This feature verifies Workspace ② (`ws-catalog`, 商品与图解工坊) and the top global Autopilot bar (`#workstationBar` / `#wsExceptionInbox`) in `packages/admin`, together with the two cloud actions `admin.listCatalogStudioAssets` and `admin.publishUnifiedCatalogItem` and the local workstation gateway (`packages/workstation`, `http://127.0.0.1:3881` / `ws://127.0.0.1:3881`).

## Sub-features

- Live pattern/BOM loader (`admin.listCatalogStudioAssets`) populating `#catPatternSelect`, `#catStandardMin`, `#catCraftFeeYuan`, `#catYarnPoolYuan`, and `#catYarnBomJson`.
- Client-side and server-side 3-gate listing prechecks: 15–60 byte Doudian title length meter (`#catTitleByteHint`), forbidden word blocking, yarn-pool non-deficit (`yarnPoolAccrualFen >= materialCostFen`), and retail price cost-floor check (`#catCostHint`).
- Atomic 3-end cloud publish (`admin.publishUnifiedCatalogItem`): persists `styles` + `products` + cloned `patterns` (when creating a new SKU from an existing pattern), computes live safe initial stock with tax-redline brake, and outputs `doudianDraftSpec`.
- Global workstation bar (`#workstationBar`): WebSocket live state (`#wsStatusTitle`, `#wsDot`, `#wsTaskText`), channel driver switcher (`#wsDriverSelect`: `ego_cdp` / `doudian_openapi`), dispatch mode switcher (`#wsModeSelect`), one-click readonly 6-page sweep / order sync / reconcile / 5-lock dispatch / stop, and collapsible L3 exception inbox (`#wsExceptionInbox`).

## How to get to it (user POV)

1. Open the Admin Web Console (`baseUrl`) and bind `#endpointInput` + `#jwtInput` until `#modeBadge` carries `.badge-live`.
2. Optionally start the local workstation (`npm run workstation`) and confirm `#wsStatusTitle` shows `工作站在线`.
3. Click `button[data-panel="ws-catalog"]` in `#workspaceNav` to open Workspace ② (`#ws-catalog`).
4. Choose a pattern in `#catPatternSelect`, fill `#catSkuCode` and `#catTitle`, verify green meters in `#catTitleByteHint` and `#catCostHint`, and click `#btnPublishCloudOnly` (cloud-only) or `#btnPublishUnifiedAndClone` (cloud + Doudian golden template clone).

## Driving it with ego-browser and control-wxtz

- Switch workspace via `await page.click('button[data-panel="ws-catalog"]')` and wait for `#ws-catalog.active`.
- Trigger cloud atomic publish via `await page.click('#btnPublishCloudOnly')` and wait for `#catPublishResult` to include `云端原子落库成功`.
- Confirm DB persistence via `control-wxtz.mjs inspect --run-id <RUN_ID> --collection styles`, `--collection products`, and `--collection auditLog`.
- Switch back to `ws-stock` (`button[data-panel="ws-stock"]`) and click `#btnCalcStock` to confirm the newly published SKU appears in live safe stock output.
- For workstation HTTP/WS verification, start `node packages/workstation/src/server.ts`, verify `GET http://127.0.0.1:3881/api/workstation/status`, and confirm `#wsStatusTitle` switches to `工作站在线`.

## Gotchas

- `packages/admin/index.html` must never embed project-banned copy tokens as literal examples (enforced by `packages/admin/src/__tests__/adminAndClients.test.ts`).
- When `packages/workstation` is not running, the admin console degrades cleanly (`本机工作站离线`) without throwing console errors or blocking any cloud workspace.
- Default Doudian listing completion action (`#catPublishAction`) is `save_draft` (`保存草稿`) against golden template `3858030749064233873` (`[母版勿删]`, `cid=1000005698`).
