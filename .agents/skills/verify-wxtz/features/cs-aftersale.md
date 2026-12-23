# CS desk, fulfillment X-ray, and full-stage after-sales

Verifies the secondary `cs` workspace (`data-tab="cs"`): weaver/buyer ticket replies, privacy-redacted Doudian order X-ray lookup, and the full-stage after-sales & refund state machine (`pending_review` -> `cancel_pickup_pending` -> `in_transit_intercept` -> `signed_return_pending` -> return station resale / logistics loss).

## Sub-features

- **Ticket desk (`data-cs-mode="tickets"`)**: `admin.listTickets`, `admin.resolveTicket`, filters `button[data-cs-f="all|weaver|wechat|douyin"]`, ticket picker `button[data-cs-pick]`, quick-reply chips (`button[data-cs-quick]`), `#csInputBox`, and `#btnCsSend`.
- **Fulfillment X-ray lookup**: `#inpCsLookupOrder` + `#btnCsLookupOrder` (and `#spotlightModal` `data-spot-lookup`) calling `admin.lookupOrderFulfillmentCard`; workstation/batch read-only check calls `admin.batchLookupOrderFulfillmentCards`. Exposes package status, `weaverNo`, manual-hold (`data-hold-pkg` -> `#confirmModal #btnCfmOk` -> `admin.holdPackage`), release (`data-release-hold-pkg` -> `admin.releaseManualHold`), and reassign (`data-reassign-hold-pkg` -> `admin.reassignManualHold`). *(Rich `safeProofText` is produced on `admin.overview.aftersaleCases[]` for the after-sales kanban.)*
- **After-sales & refund kanban (`data-cs-mode="aftersales"`)**: filters `button[data-as-filter="all|pending_review|cancel_pickup_pending|in_transit_intercept|signed_return_pending|station_and_mp"]`; return tracking input `#asTrack_<pkgId>` + `button[data-as-save-track]` (`admin.updateAftersaleReturnTracking`); copy-proof button (`data-copy-txt` from `safeProofText`); stage actions `admin.confirmPendingAftersaleRefund` (`data-as-confirm-refund`; on multi-child / multi-SKU packages with `externalOrderIds.length > 1`, both `data-as-confirm-refund` and Inbox `data-resolve="as:<pkgId>"` open `#confirmModal` with `input[data-as-child-order]` checkboxes and submit selected `confirmedExternalOrderIds` to split refunded child order(s) and unfreeze healthy siblings), `admin.releaseAftersaleHold` (`data-as-release`), `admin.confirmDouyinPickupCancelled` (`data-as-pickup-outcome` + `data-as-pkg`), `admin.resolveInTransitReturn` (`data-as-transit-outcome` + `data-as-pkg`), `admin.recordDouyinReturnAtStation` (`data-as-return-station`), `admin.recordPackageLogisticsLoss` (`data-as-loss`), `admin.resolveRefund` (`data-mp-refund-act` + `data-mp-refund-id`, or `data-rf-op` in `settings -> money`), plus downstream finance settlement `admin.completeReturnStationResale` and `admin.recordCourierClaimRecovery`.

## How to get to it (user POV)

- Open `data-tab="cs"` via `?t=cs`, an open inbox ticket card (`button[data-open-ticket]`), an inbox after-sale card (`<details class="card-more-details">` -> `button[data-open-aftersales]`), or `.desktop-nav-seg button[data-tab="settings"]` -> `button[data-settings-sec="more"]` -> `#cfgHealthCard` (`button[data-tab="cs"]`).
- Toggle between `工单沟通` (`data-cs-mode="tickets"`) and `售后退货看板` (`data-cs-mode="aftersales"`).

## Driving it with ego-browser and control-wxtz

- **UI check**: Open `?t=cs`, pick open ticket `button[data-cs-pick="tkt_seed_02"]` (`tkt_seed_01` is already `resolved`), click a `button[data-cs-quick]` chip or enter text in `#csInputBox`, click `#btnCsSend`, then query `DY_SEED_READY_01` in `#inpCsLookupOrder` + `#btnCsLookupOrder` (test `data-hold-pkg` -> `#confirmModal #btnCfmOk` -> `data-release-hold-pkg`), and switch to `button[data-cs-mode="aftersales"]` (seed an after-sale case first via `admin.commitDouyinCsv` with `refundRows` on e.g. `DY_QUEUE_DEMO_02`, since baseline seed has `0` after-sales/refunds).
- **CLI & DB proof**: Call `admin.listTickets`, `admin.resolveTicket`, `admin.lookupOrderFulfillmentCard`, `admin.batchLookupOrderFulfillmentCards`, `admin.holdPackage`, `admin.releaseManualHold`, `admin.reassignManualHold`, `admin.releaseAftersaleHold`, `admin.confirmPendingAftersaleRefund`, `admin.confirmDouyinPickupCancelled`, `admin.resolveInTransitReturn`, `admin.updateAftersaleReturnTracking`, `admin.recordDouyinReturnAtStation`, `admin.completeReturnStationResale`, `admin.recordPackageLogisticsLoss`, `admin.recordCourierClaimRecovery`, and `admin.resolveRefund` via `control-wxtz.mjs api`, then inspect `tickets`, `refunds`, `orderPackages`, and `ledgerEntries`.

## Gotchas

- `cs` is a secondary view (not in the 3-tab primary top-nav); reach it through action links, `#cfgHealthCard`, or URL param `?t=cs` (`switchTab` is an ESM export, not on `window`; `csViewMode` always initializes to `"tickets"`).
- Baseline seed has `0` after-sale cases and `0` refunds (`tkt_seed_01` is already `resolved`; use `tkt_seed_02` for reply tests).
- Return-station resale completion (`admin.completeReturnStationResale`) and courier claim recovery (`admin.recordCourierClaimRecovery`) execute in `settings` -> `data-settings-sec="money"`.
