# Shipping overview, 10s arbitration, and funnel approval

Covers live operator triage in `data-tab="inbox"` and `data-tab="settings"` -> `data-settings-sec="weaver"`: ready-to-ship & `manual_hold` queues, 2h SLA blind photo arbitration (`#lightbox`), offline shipping kit (`#offlineShipModal`), weaver drawer (`#weaverDrawerModal`), zero-deposit Step 4 weaver activation, logistics/reship reconciliation, and return-station after-sales.

## Sub-features

- **Inbox triage (`data-tab="inbox"`)**: hydrates from `admin.overview`; 10s photo arbitration (`#lightbox`, `#btnLbToggleRef`, `#btnLbApprove` -> `admin.arbitratePhotoReview`), cooling queue (`#coolingModal`), offline copy kit (`#offlineShipModal`, opened when workstation is offline), starter kits (`admin.shipStarterKit`), manual hold reassignment (`admin.reassignManualHold`), manual sign confirmation (`admin.confirmPackageSigned`), and return-station / loss claims (`admin.recordDouyinReturnAtStation`, `admin.recordPackageLogisticsLoss`).
- **Doudian logistics, reship & address sync**: `admin.listDoudianDispatchQueue`, `admin.syncWeaverDoudianAddress`, `admin.checkWeaverAddressDeletePreflight`, `admin.importDouyinLogistics`, `admin.resetCancelledDouyinPickup`, `admin.reconcileDouyinShippingBills`, `admin.recordSyncedDoudianFlags`, `admin.reportDoudianAnomalies`, `admin.recordAutoReship`, `admin.recordAutoReshipCancelOnly`, `admin.lookupOrderFulfillmentCard`, and `weaver.reportTrackingNo`.
- **Weaver governance & funnel approval (`settings` -> `data-settings-sec="weaver"`, `#weaverDrawerModal`, `#foldWeaverRecruit`)**: `admin.listWeavers`, `admin.upsertWeaverProfile`, `admin.manageWeaverStatus`, `admin.promoteWeaverPool`, `admin.toggleStyleEnrollment`, `admin.getRecruitAdminState`, `admin.funnelPassPortfolio`, `admin.funnelPassTrialPhotos`, `admin.funnelSampleInspect`, `admin.funnelReleaseWaitCapacity`, and `admin.funnelApproveContract` (activates `usr_hz_candidate_01` with auto-allocated 7-char province short code `ZJ26...`, queues starter kit `pending_pack`, marks `depositStatus: "abolished"`).

## How to get to it (user POV)

- Land on `button[data-tab="inbox"]` to inspect escalated review `rev_sla_seed_01` in `#lightbox` and click `#btnLbApprove`, or resolve `pkg_hold_seed_01`.
- Click `button[data-tab="settings"]` -> `button[data-settings-sec="weaver"]` to search/filter weavers (`select[id="selPeoplePool"]`, `#inpPeopleSearch`), open `#weaverDrawerModal` (`button[data-open-weaver-drawer]`), or expand `#foldWeaverRecruit` for recruit gates and reviewers.

## Driving it with ego-browser and control-wxtz

- **10s arbitration**: From `data-tab="inbox"`, open `rev_sla_seed_01` in `#lightbox` and click `#btnLbApprove` (or call `admin.arbitratePhotoReview`). Verify `orderPackages/pkg_review_seed_01.status === "awaiting_seal"`.
- **Funnel contract activation**: Call `admin.funnelApproveContract` for `usr_hz_candidate_01` (`contractVersion: "v2026.11"`). Verify via `control-wxtz.mjs inspect` that `users/usr_hz_candidate_01` has `funnelStage === "approved"` + valid `ZJ26...` `weaverNo`, and `recruitFunnel/funnel_usr_hz_candidate_01` has `stage === "approved"` & `depositStatus === "abolished"`.
- **Logistics & after-sales**: Exercise `admin.importDouyinLogistics` (empty pickup time keeps `ready_to_ship` + `pickup_scheduled`; non-empty advances `ready_to_ship -> shipped`), `admin.recordAutoReship` / `admin.recordAutoReshipCancelOnly`, and `admin.reconcileDouyinShippingBills` via `control-wxtz.mjs api`.

## Gotchas

- `admin.funnelApproveContract` and `weaver.signContract` require `recruitFunnel.stage === "pending_contract"`; calling again returns `INVALID_STATE_TRANSITION`.
- Top-nav no longer exposes `people` or `funnel_cfg` tabs; always drive via `button[data-tab="settings"]` then `button[data-settings-sec="weaver"]`.
