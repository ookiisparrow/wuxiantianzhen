# CS desk, fulfillment X-ray, and full-stage after-sales

Verifies the secondary `cs` workspace (`data-tab="cs"`): weaver/buyer ticket replies, privacy-redacted Doudian order X-ray lookup, and the full-stage after-sales & refund state machine (`pending_review` -> `cancel_pickup_pending` -> `in_transit_intercept` -> `signed_return_pending` -> return station resale / logistics loss).

## Sub-features

- **Ticket desk (`data-cs-mode="tickets"`)**: `admin.listTickets`, `admin.resolveTicket`, filters `button[data-cs-f="all|weaver|wechat|douyin"]`, ticket picker `button[data-cs-pick]`, quick-reply chips (`button[data-cs-quick]`), `#csInputBox`, and `#btnCsSend`.
- **Fulfillment X-ray lookup**: `#inpCsLookupOrder` + `#btnCsLookupOrder` (and `#spotlightModal` `data-spot-lookup`) calling `admin.lookupOrderFulfillmentCard`; workstation/batch read-only check calls `admin.batchLookupOrderFulfillmentCards`. Exposes `safeProofText`, manual-hold (`data-hold-pkg`), release (`data-release-hold-pkg`), and reassign (`data-reassign-hold-pkg`).
- **After-sales & refund kanban (`data-cs-mode="aftersales"`)**: filters `button[data-as-filter="all|pending_review|cancel_pickup_pending|in_transit_intercept|signed_return_pending|station_and_mp"]`; return tracking input `#asTrack_<pkgId>` + `button[data-as-save-track]` (`admin.updateAftersaleReturnTracking`); stage actions `admin.confirmPendingAftersaleRefund` (`data-as-confirm-refund`; on multi-child / multi-SKU packages with `externalOrderIds.length > 1`, both `data-as-confirm-refund` and Inbox `data-resolve="as:<pkgId>"` open `#confirmModal` with `input[data-as-child-order]` checkboxes and submit selected `confirmedExternalOrderIds` to split refunded child order(s) and unfreeze healthy siblings), `admin.releaseAftersaleHold` (`data-as-release`), `admin.confirmDouyinPickupCancelled` (`data-as-pickup-outcome`), `admin.resolveInTransitReturn` (`data-as-transit-outcome`), `admin.recordDouyinReturnAtStation` (`data-as-return-station`), `admin.recordPackageLogisticsLoss` (`data-as-loss`), `admin.resolveRefund` (`data-mp-refund-act`), plus downstream finance settlement `admin.completeReturnStationResale` and `admin.recordCourierClaimRecovery`.

## How to get to it (user POV)

- Open `data-tab="cs"` from any inbox ticket card (`button[data-open-ticket]`), after-sale card (`button[data-open-aftersales]`), or `button[data-tab="settings"]` -> `button[data-settings-sec="more"]` -> `#cfgHealthCard` (`button[data-tab="cs"]`).
- Toggle between `工单沟通` (`data-cs-mode="tickets"`) and `售后退货看板` (`data-cs-mode="aftersales"`).

## Driving it with ego-browser and control-wxtz

- **UI check**: Open `data-tab="cs"`, pick a ticket (`button[data-cs-pick]`), enter text in `#csInputBox`, click `#btnCsSend`, then query a seeded order in `#inpCsLookupOrder` + `#btnCsLookupOrder` and switch to `button[data-cs-mode="aftersales"]`.
- **CLI & DB proof**: Call `admin.listTickets`, `admin.resolveTicket`, `admin.lookupOrderFulfillmentCard`, `admin.batchLookupOrderFulfillmentCards`, `admin.releaseAftersaleHold`, `admin.confirmPendingAftersaleRefund`, `admin.confirmDouyinPickupCancelled`, `admin.resolveInTransitReturn`, `admin.updateAftersaleReturnTracking`, `admin.recordDouyinReturnAtStation`, `admin.recordPackageLogisticsLoss`, and `admin.resolveRefund` via `control-wxtz.mjs api`, then inspect `tickets`, `refunds`, and `orderPackages`.

## Gotchas

- `cs` is a secondary view (not in the 3-tab primary top-nav); reach it through action links, `#cfgHealthCard`, or direct `switchTab("cs")` / URL param.
- Return-station resale completion (`admin.completeReturnStationResale`) and courier claim recovery (`admin.recordCourierClaimRecovery`) execute in `settings` -> `data-settings-sec="money"`.
