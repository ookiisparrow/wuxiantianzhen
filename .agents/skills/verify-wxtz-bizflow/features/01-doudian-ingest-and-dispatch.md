# 01. Doudian Ingest and Dispatch

Ingests paid orders from the Local Doudian Digital Twin through the real Workstation (`ego_cdp`) triggered from the Admin Web Console, persists `orders` / `orderPackages` / `externalOrderIndex` in Cloud DB, and dispatches them to eligible `live` weavers via `cron.dispatchTick`.

## Sub-features

- `bf-twin-seed`: Seed a paid Doudian order on the isolated Digital Twin (`POST /__chaos/seed`, `order_status: 2` `"备货中"`, SKU `TZ-SASA-01`).
- `bf-live-pull`: Trigger Admin Web Console `#btnManualMenu` -> `#manualMenuPopover button[data-wave="sync_all"]` (or `POST /api/workstation/sync-orders` `{ "pullOnly": true }`) to pull live orders and commit via `admin.commitDouyinCsv`.
- `bf-cooling-dispatch`: With cooling configured (`presaleCoolMin: 0, spotCoolMin: 0`, or after advancing virtual clock / clicking `#coolingModal button[data-release-cooling]`), run `cron.dispatchTick` to assign the package (`waiting_dispatch` -> `offered`) to the active weaver.
- `bf-dual-order-isolation`: Ingest a second order assigned to the cancel-branch weaver so Stage 03 can prove ship + cancel-pickup side by side without cross-contaminating the mainline order.

## How to get to it (user POV)

- Operator inspects incoming orders on Doudian Seller Center (`/ffa/morder/order/list`), then opens Admin Web Console (`/?wsPort=<wsPort>`), verifies workstation online badge (no `.offline-banner`), opens `#btnManualMenu`, and clicks `button[data-wave="sync_all"]`.
- System timer (or operator dev trigger) runs `cron.dispatchTick` during daytime dispatch hours (`dispatchStart`..`dispatchEnd`).

## Driving it with control-bizflow and ego-browser

Preconditions:

- `control-bizflow.ts launch --run-id <RUN_ID>` and `doctor --run-id <RUN_ID>` both returned `"ok": true`.
- Cloud virtual clock is aligned to daytime CST (handled automatically by `launch`), and seeded `DY_SEED_READY_01` has been cleared.

- **Seed twin order.** Run `control-bizflow.ts twin --run-id <RUN_ID> --op seed --body '<merge payload with TwinOrder>'` (automated inside `run-mainline`). Confirm Digital Twin page `${twin.origin}/ffa/morder/order/list` renders `"仿真孪生"` and capture `01-doudian-twin-order.png`.
- **Attach Admin Web Console & pull live orders.** Open `${cloud.baseUrl}/?wsPort=${workstation.port}` in `ego-browser`, pin `wxtz_admin_db_mode_v1 = "local"`, wait until `#btnOpenAuth` shows `"账号"` and `document.body` does not have class `helper-offline`, capture `02-admin-workstation-online.png`, then click `#btnManualMenu` and `#manualMenuPopover button[data-wave="sync_all"]`. Wait for `#toastText` to include `"同步完成"`.
- **Verify persisted ingest.** Run `control-bizflow.ts api --run-id <RUN_ID> --role admin --action admin.lookupOrderFulfillmentCard --payload '{"externalOrderId":"<orderId>"}'`. Observable result: `found: true`, non-empty `packageId`.
- **Dispatch offer.** Run `control-bizflow.ts api --run-id <RUN_ID> --role internal --action cron.dispatchTick`. Re-run `admin.lookupOrderFulfillmentCard`. Observable result: `packageStatus === "offered"` and `weaverNo === "<mainWeaverNo>"`.
- **DB proof.** Run `control-bizflow.ts inspect --run-id <RUN_ID> --collection orderPackages --id <packageId>` and verify `status === "offered"`, `channel === "douyin_online"`, and `assignedWeaverId` matches the target weaver.

## Gotchas

- **Nighttime CST block**: Dispatch skips waves outside daytime dispatch hours when real time is late evening/early morning. `control-bizflow.ts launch` automatically advances the isolated virtual clock to `10:30 CST` and opens `dispatchStart: "00:00"`..`dispatchEnd: "23:59"`.
- **Never test order creation on a real store**: Self-buying or asking a weaver to place and refund a test order on real Doudian violates Doudian anti-brushing rules (minimum penalty ¥1,000 up to store expulsion). Only execute this stage against the Local Digital Twin.
- **Workstation isolation**: Always open Admin with `?wsPort=<workstation.port>` and pin `wxtz_admin_db_mode_v1 = "local"` so the tab cannot attach to a real workstation listening on `:3881`.
