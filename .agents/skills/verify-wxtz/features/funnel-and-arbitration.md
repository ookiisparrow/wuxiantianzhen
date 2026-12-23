# Shipping overview, 10s arbitration, and funnel approval

Covers live operator triage in `data-tab="inbox"` and `data-tab="settings"` -> `data-settings-sec="weaver"`: ready-to-ship & `manual_hold` queues, 2h SLA blind photo arbitration (`#lightbox`), offline shipping kit (`#offlineShipModal`), weaver drawer (`#weaverDrawerModal`), zero-deposit Step 4 weaver activation, logistics/reship reconciliation, and return-station after-sales.

## Sub-features

- **Inbox triage (`data-tab="inbox"`)**: hydrates from `admin.overview`; 10s photo arbitration (`button[data-zoom-idx="0"][data-zoom-task="rev:rev_sla_seed_01"]` -> `#lightbox`, `#btnLbToggleRef`, `#btnLbApprove` runtime label `"通过"` -> `admin.arbitratePhotoReview`), cooling queue (`#coolingModal`, visible once cooling orders exist), offline copy kit (`#offlineShipModal`, opened in 2 clicks when workstation is offline: `button[data-wave="dispatch_all"]` -> `button[data-ship-weaver="<weaverId>"]`), starter kits (`admin.shipStarterKit`), manual hold reassignment / release (`button[data-resolve="hold:<pkgId>"]` / `data-reassign-hold-pkg` -> `admin.reassignManualHold`, `data-release-hold-pkg` -> `admin.releaseManualHold`), manual sign confirmation (`admin.confirmPackageSigned`), and return-station intake (`admin.recordDouyinReturnAtStation`; logistics loss `admin.recordPackageLogisticsLoss` lives in `cs` -> `aftersales` kanban).
- **Doudian logistics, reship & address sync**: `admin.listDoudianDispatchQueue`, `admin.syncWeaverDoudianAddress`, `admin.checkWeaverAddressDeletePreflight`, `admin.importDouyinLogistics`, `admin.resetCancelledDouyinPickup`, `admin.reconcileDouyinShippingBills`, `admin.recordSyncedDoudianFlags`, `admin.reportDoudianAnomalies`, `admin.recordAutoReship`, `admin.recordAutoReshipCancelOnly`, `admin.lookupOrderFulfillmentCard`, and `weaver.reportTrackingNo` (mostly backend/workstation/MP APIs rather than admin buttons).
- **Weaver governance & funnel approval (`settings` -> `data-settings-sec="weaver"`, `#weaverDrawerModal`, `#foldWeaverRecruit`)**: `admin.listWeavers`, `admin.upsertWeaverProfile` (API-only), `admin.manageWeaverStatus`, `admin.promoteWeaverPool`, `admin.toggleStyleEnrollment`, `admin.getRecruitAdminState`, `admin.funnelPassPortfolio`, `admin.funnelPassTrialPhotos`, `admin.funnelSampleInspect`, `admin.funnelReleaseWaitCapacity`, and `admin.funnelApproveContract` (activates `usr_hz_candidate_01` with auto-allocated 7-char province short code `ZJ26...`, queues starter kit `pending_pack`, marks `depositStatus: "abolished"`).

## How to get to it (user POV)

- Land on `.desktop-nav-seg button[data-tab="inbox"]` to open `rev_sla_seed_01` in `#lightbox` (`button[data-zoom-idx="0"][data-zoom-task="rev:rev_sla_seed_01"]`) and click `#btnLbApprove`, or resolve `pkg_hold_seed_01`.
- Click `.desktop-nav-seg button[data-tab="settings"]` -> `button[data-settings-sec="weaver"]` to search/filter weavers (`select[id="selPeoplePool"]`, `#inpPeopleSearch` — note `#inpPeopleSearch` re-renders `#appRoot` on `input`, so prefer `click` + `keyboard.insertText`), open `#weaverDrawerModal` (`button[data-open-weaver-drawer="usr_w_live_01"] >> nth=0`, rendered twice per row), or expand `#foldWeaverRecruit > summary` for recruit gates and reviewers.

## Driving it with ego-browser and control-wxtz

- **10s arbitration**: From `data-tab="inbox"`, click `button[data-zoom-idx="0"][data-zoom-task="rev:rev_sla_seed_01"]` -> toggle `#btnLbToggleRef` -> click `#btnLbApprove` (or call `admin.arbitratePhotoReview`). Verify `orderPackages/pkg_review_seed_01.status === "awaiting_seal"`.
- **Funnel contract activation**: Call `admin.funnelApproveContract` for `usr_hz_candidate_01` (`contractVersion: "v2026.11"`). Verify via `control-wxtz.mjs inspect` that `users/usr_hz_candidate_01` has `funnelStage === "approved"` + valid `ZJ26...` `weaverNo`, and `recruitFunnel/funnel_usr_hz_candidate_01` has `stage === "approved"` & `depositStatus === "abolished"`.
- **Logistics & after-sales (ordered)**: Exercise `admin.importDouyinLogistics` with empty pickup time first (creates `pickup_scheduled` shipment while keeping `ready_to_ship`), then `admin.recordAutoReship` / `admin.recordAutoReshipCancelOnly` (requires existing `ready_to_ship`/`pickup_scheduled` shipment), then `admin.importDouyinLogistics` with `pickedUpAtMs` (advances `ready_to_ship -> shipped`), and finally `admin.reconcileDouyinShippingBills` via `control-wxtz.mjs api`.

## Gotchas

- `admin.funnelApproveContract` and `weaver.signContract` require `recruitFunnel.stage === "pending_contract"`; calling again returns `INVALID_STATE_TRANSITION`.
- Top-nav no longer exposes `people` or `funnel_cfg` tabs; always drive via `.desktop-nav-seg button[data-tab="settings"]` then `button[data-settings-sec="weaver"]`.
