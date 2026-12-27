# 03. Bag Seal, Workstation Online-Ship, and Refund Cancel-Pickup

Covers weaver bag sealing (`ready_to_ship`), Admin + Workstation live online-ship booking against the Doudian Digital Twin with waybill readback (`pickup_scheduled`), weaver physical waybill barcode verification, and the unpicked buyer refund branch triggering automatic workstation shipment cancellation (`cancel_online_send` -> `cancelled_made`).

## Sub-features

- `bf-bag-seal`: Weaver scans pre-generated bag sticker QR (`admin.generateBagStickers`) and uploads sealed photo via `weaver.sealAndSubmit` -> `orderPackages.status === "ready_to_ship"`, `shipments` created (`ready_to_ship`).
- `bf-workstation-online-ship`: Admin UI `#btnManualMenu` -> `button[data-wave="dispatch_all"]` (confirming `#confirmModal[open] #btnCfmOk` if prompted) drives the workstation to book online-ship on Digital Twin, read back tracking numbers, and push them to Cloud via `admin.importDouyinLogistics` (`shipments.status === "pickup_scheduled"`, `packageStatus` stays `"ready_to_ship"` until actual pickup).
- `bf-waybill-verify`: Weaver scans the courier waybill barcode via `weaver.reportTrackingNo` -> wrong tracking number fails closed (`VALIDATION_ERROR`), matching tracking number sets `shipments.labelVerifiedAt > 0`.
- `bf-refund-cancel-pickup`: Buyer refund (`statusCode: 12` `"退款成功"`) on an unpicked parcel (`pickedUp: false`, `buttons: ["cancel_online_send"]`) triggers workstation `sync-orders` to cancel the online-ship booking on Digital Twin (`cancelledTrackingNos` includes `<trackCancel>`), move cloud package to `cancelled_made` (converted to weaver premade stock), mark shipment `cancelled`, and keep `yarnPoolBalanceFen === 0` and `payableBalanceFen === 0`.

## How to get to it (user POV)

- Weaver scans bag QR + snaps sealed photo on `pages/submit/index?step=seal`.
- Operator clicks `#btnManualMenu` -> `button[data-wave="dispatch_all"]` (or clicks confirm card under `confirm_once` mode in production first wave) in Admin Web Console.
- Weaver scans courier's printed waybill barcode to verify match before handing over the bag.
- When a buyer cancels before courier pickup, workstation pulls after-sales, cancels the Doudian online-ship reservation automatically, and converts the finished item to weaver premade stock.

## Driving it with control-bizflow and ego-browser

Preconditions:

- Stage 02 completed: `<pkgMainId>` and `<pkgCancelId>` are both `awaiting_seal`.

- **Seal both bags.** Run `weaver.sealAndSubmit` for `main` (`bagMain`) and `cancel` (`bagCancel`). Observable result: both return `status === "ready_to_ship"`.
- **Run live dispatch wave in Admin UI.** Reload Admin tab in `ego-browser`, click `#btnManualMenu` -> `#manualMenuPopover button[data-wave="dispatch_all"]`, confirm `#confirmModal[open] #btnCfmOk` if open, and wait for `#toastText` containing `"发件波次完成"` and `"回读运单"`. Capture `03-admin-dispatched-waybills.png`.
- **Confirm waybill writeback.** Query `admin.lookupOrderFulfillmentCard` for both orders. Observable result: both have non-empty `trackingNo` (`<trackMain>`, `<trackCancel>`), `packageStatus` remains `"ready_to_ship"`, and `twin --op state` shows both bookings in `submittedOnlinePosts`.
- **Verify waybill barcode guard.** Call `weaver.reportTrackingNo` for `<pkgMainId>` with `"YD000000000000"` (`--allow-error` -> `VALIDATION_ERROR`), then with `<trackMain>` -> `labelVerifiedAt > 0`.
- **Drive refund cancel-pickup branch.** Seed Digital Twin with `makeTwinAftersale` (`statusCode: 12`, `"退款成功"`) and unpicked parcel (`pickedUp: false`, `buttons: ["cancel_online_send"]`) for `<orderCancelId>`, then run `control-bizflow.ts ws --run-id <RUN_ID> --method POST --path /api/workstation/sync-orders --body '{"pullOnly":true}'`.
- **Assert cancel-pickup proof.** Run `twin --op state` and confirm `cancelledTrackingNos` contains `<trackCancel>` and NOT `<trackMain>`. Run `admin.lookupOrderFulfillmentCard` for `<orderCancelId>` and confirm `packageStatus === "cancelled_made"`. Inspect `weaverAccounts` for `cancel` weaver and confirm `yarnPoolBalanceFen === 0` and `payableBalanceFen === 0`.

## Gotchas

- **Picked-up refund does NOT cancel waybill**: Once `pickedUp: true` (`collectTime > 0`), workstation refuses `cancel_online_send` and escalates `aftersaleState` to `in_transit_intercept` (see `A5` in [run-plan-a-twin.ts](../../../../scripts/sim/run-plan-a-twin.ts)).
- **Real-store first wave MUST stay on `confirm_once`**: Local mainline uses `full_auto` to verify automated execution end to end, whereas the real store first 1–2 waves MUST run with `autopilotMode: "confirm_once"` and human eye-check (see [06-simulation-vs-real-store-boundaries.md](./06-simulation-vs-real-store-boundaries.md)).
- **Physical label privacy & rural pickup**: Local twin cannot verify courier-printed paper label masking or rural 17:00 pickup SLA; verify on the first genuine customer order via field photo.
