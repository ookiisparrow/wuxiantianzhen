# Shipping overview, 10s arbitration, and funnel approval

Covers live operator triage in `data-tab="inbox"`, `data-tab="people"`, and `data-tab="funnel_cfg"`: ready-to-ship & `manual_hold` queues, 2h SLA blind photo arbitration (`#lightbox`), zero-deposit Step 4 weaver activation, logistics/postage reconciliation, and return-station after-sales.

## Sub-features

- **Inbox triage (`data-tab="inbox"`)**: 10s photo arbitration (`#lightbox`, `#btnLbToggleRef`, `#btnLbApprove` -> `admin.arbitratePhotoReview`), cooling queue (`#coolingModal`), offline copy kit (`#offlineShipModal`), starter kits (`admin.shipStarterKit`), manual hold reassignment (`admin.reassignManualHold`), and return-station / loss claims (`admin.recordDouyinReturnAtStation`, `admin.recordPackageLogisticsLoss`).
- **Doudian logistics & address sync**: `admin.listDoudianDispatchQueue`, `admin.syncWeaverDoudianAddress`, `admin.importDouyinLogistics`, `admin.reconcileDouyinShippingBills`, `admin.lookupOrderFulfillmentCard`, and `weaver.reportTrackingNo`.
- **Zero-deposit contract approval (`data-tab="people"` / `data-tab="funnel_cfg"`)**: `admin.funnelApproveContract` activates `usr_hz_candidate_01` with an auto-allocated 7-char province short code (`ZJ26...`), queues starter kit (`pending_pack`), and marks `depositStatus: "abolished"`.

## How to get to it (user POV)

- Land on `button[data-tab="inbox"]` to inspect escalated review `rev_sla_seed_01` in `#lightbox` and click `#btnLbApprove`, resolve `pkg_hold_seed_01`, or open `button[data-tab="people"]` / `button[data-tab="funnel_cfg"]` to activate `usr_hz_candidate_01`.

## Driving it with ego-browser and control-wxtz

- **10s arbitration**: From `data-tab="inbox"`, open `rev_sla_seed_01` in `#lightbox` and click `#btnLbApprove` (or call `admin.arbitratePhotoReview`). Verify `orderPackages/pkg_review_seed_01.status === "awaiting_seal"`.
- **Funnel contract activation**: Call `admin.funnelApproveContract` for `usr_hz_candidate_01` (`contractVersion: "v2026.11"`). Verify via `control-wxtz.mjs inspect` that `users/usr_hz_candidate_01` has `funnelStage === "approved"` + valid `ZJ26...` `weaverNo`, and `recruitFunnel/funnel_usr_hz_candidate_01` has `stage === "approved"` & `depositStatus === "abolished"`.
- **Logistics & after-sales**: Exercise `admin.importDouyinLogistics` (empty pickup time keeps `ready_to_ship` + `pickup_scheduled`; non-empty advances `ready_to_ship -> shipped`) and `admin.reconcileDouyinShippingBills` via `control-wxtz.mjs api`.

## Gotchas

- `admin.funnelApproveContract` and `weaver.signContract` require `recruitFunnel.stage === "pending_contract"`; calling again returns `INVALID_STATE_TRANSITION`.
