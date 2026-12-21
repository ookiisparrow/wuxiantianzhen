--------------------------- MODULE DispatchReship ---------------------------
(*
 * Formal model of one douyin_online single-order package across:
 *   1. Workstation dispatch WAL (executeDispatchWave / dispatchWalReconciler)
 *   2. Buyer aftersale refund & auto-cancel pickup (commitDouyinImport / processPendingAutoCancels / confirmDouyinPickupCancelled)
 *   3. Auto-reship / courier switch (executeAutoReshipTasks / recordAutoReship / recordAutoReshipCancelOnly)
 *   4. Concurrent admin CSV logistics import (importDouyinLogisticsCsv / logisticsSync)
 *
 * Every action cites the exact repo file:line it abstracts.
 * One TLA+ action = one indivisible step in code (one cloud tx/CAS, one Doudian call, one WAL file write).
 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tracks,                     \* {"T1", "T2", "T3"}
  NoTrack,                    \* "NONE"
  MaxCrashes,                 \* 1
  MaxCsvCaptures,             \* 1
  \* --- Guard flags (all TRUE in main DispatchReship.cfg; flipped FALSE in mutants) ---
  G_WalStuckFailClosed,       \* packages/workstation/src/drivers/dispatchWalReconciler.ts:324-348
  G_CancelledLiveTrackAlert,  \* packages/cloud/src/services/douyinCsv/logisticsSync.ts:142-183, 255-262
  G_PreGateWalReconcile,      \* packages/workstation/src/drivers/egoCdpDriver.ts:974, 1708-1710
  G_ReshipCancelBeforeBook,   \* packages/workstation/src/drivers/egoCdpDriver.ts:1850-1910 before :1958
  G_SkipVoidedTrackOnActive   \* packages/cloud/src/services/douyinCsv/logisticsSync.ts:92, 184-186

VARIABLES
  \* Doudian external truth
  dd,                 \* [Tracks -> {"none", "live", "cancelled", "picked"}]
  nextIdx,            \* 1..4 (allocates T1 -> T2 -> T3 in order)
  refund,             \* {"none", "pending", "confirmed"}
  \* Cloud package & shipment docs
  pkgStatus,          \* {"ready_to_ship", "manual_hold", "cancelled_made", "shipped"}
  aft,                \* {"none", "pending_review", "cancel_pickup_pending", "in_transit_intercept", "resolved"}
  hasConfirmedRefund, \* BOOLEAN (tracks confirmedRefundOrderIds non-empty)
  shipStatus,         \* {"ready_to_ship", "pickup_scheduled", "in_transit", "cancelled"}
  shipTrack,          \* Tracks \cup {NoTrack}
  voided,             \* SUBSET Tracks (ship.voidedTrackingNos)
  reshipCount,        \* 0..2 (ship.autoReshipCount, AUTO_RESHIP_MAX_COUNT = 2)
  overdue,            \* BOOLEAN (2h CST overdue, 24h pickup deadline, or weaverReportCourierNoShow)
  \* Workstation persistent WAL (survives crashes)
  walDispStatus,      \* {"none", "submitting", "pending_waybill_upload"}
  walDispTrack,       \* Tracks \cup {NoTrack}
  walReshipStatus,    \* {"none", "submitting", "pending_waybill_upload"}
  walReshipTrack,     \* Tracks \cup {NoTrack}
  \* Workstation sequential process (runExclusive / BrowserLockToken)
  wsPc,               \* program counter
  wsOldTrack,         \* Tracks \cup {NoTrack}
  wsNewTrack,         \* Tracks \cup {NoTrack}
  wsOutcome,          \* {"none", "cancelled", "already_picked_up", "cancel_failed"}
  crashes,            \* 0..MaxCrashes
  \* Concurrent Admin CSV logistics upload (outside workstation browser lock)
  csvRow,             \* Tracks \cup {NoTrack}
  csvPicked,          \* BOOLEAN
  csvCaptures,        \* 0..MaxCsvCaptures
  \* Human alerts / critical tickets
  alerted,            \* SUBSET Tracks
  walStuckAlert       \* BOOLEAN

vars == <<
  dd, nextIdx, refund,
  pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
  walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
  wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes,
  csvRow, csvPicked, csvCaptures,
  alerted, walStuckAlert
>>

TrackSeq == <<"T1", "T2", "T3">>
TrackOrNone == Tracks \cup {NoTrack}

HasFreeze == aft # "none" /\ aft # "resolved"
HasPendingWal == walDispStatus # "none" \/ walReshipStatus # "none"

\* Packages eligible for dispatch queue (packages/cloud/src/services/douyinCsv/dispatchQueue.ts:19-62)
InDispatchQueue ==
  pkgStatus = "ready_to_ship" /\ ~HasFreeze /\ shipStatus = "ready_to_ship" /\ shipTrack = NoTrack

\* Packages eligible for auto-reship (packages/cloud/src/services/douyinCsv/dispatchQueue.ts:122-149)
InAutoReshipQueue ==
  pkgStatus = "ready_to_ship"
  /\ ~HasFreeze
  /\ shipStatus = "pickup_scheduled"
  /\ shipTrack # NoTrack
  /\ reshipCount < 2
  /\ overdue

\* Packages surfaced in admin.overview aftersaleCases with cancel_pickup_pending
\* (packages/cloud/src/runtime/routes/admin.ts:399-412; packages/workstation/src/autopilotEngine.ts:2783-2789)
InAutoCancelQueue ==
  (aft = "cancel_pickup_pending")
  \/ (pkgStatus = "cancelled_made" /\ shipStatus = "pickup_scheduled")

\* RecordAutoReship eligibility (packages/cloud/src/services/douyinCsv/reshipAndReset.ts:20-34)
CanRecordAutoReship(t) ==
  pkgStatus = "ready_to_ship"
  /\ ~HasFreeze
  /\ shipStatus \in {"ready_to_ship", "pickup_scheduled"}
  /\ t # NoTrack

Init ==
  /\ dd = [t \in Tracks |-> "none"]
  /\ nextIdx = 1
  /\ refund = "none"
  /\ pkgStatus = "ready_to_ship"
  /\ aft = "none"
  /\ hasConfirmedRefund = FALSE
  /\ shipStatus = "ready_to_ship"
  /\ shipTrack = NoTrack
  /\ voided = {}
  /\ reshipCount = 0
  /\ overdue = FALSE
  /\ walDispStatus = "none"
  /\ walDispTrack = NoTrack
  /\ walReshipStatus = "none"
  /\ walReshipTrack = NoTrack
  /\ wsPc = "idle"
  /\ wsOldTrack = NoTrack
  /\ wsNewTrack = NoTrack
  /\ wsOutcome = "none"
  /\ crashes = 0
  /\ csvRow = NoTrack
  /\ csvPicked = FALSE
  /\ csvCaptures = 0
  /\ alerted = {}
  /\ walStuckAlert = FALSE

TypeOK ==
  /\ dd \in [Tracks -> {"none", "live", "cancelled", "picked"}]
  /\ nextIdx \in 1..(Len(TrackSeq) + 1)
  /\ refund \in {"none", "pending", "confirmed"}
  /\ pkgStatus \in {"ready_to_ship", "manual_hold", "cancelled_made", "shipped"}
  /\ aft \in {"none", "pending_review", "cancel_pickup_pending", "in_transit_intercept", "resolved"}
  /\ hasConfirmedRefund \in BOOLEAN
  /\ shipStatus \in {"ready_to_ship", "pickup_scheduled", "in_transit", "cancelled"}
  /\ shipTrack \in TrackOrNone
  /\ voided \subseteq Tracks
  /\ reshipCount \in 0..2
  /\ overdue \in BOOLEAN
  /\ walDispStatus \in {"none", "submitting", "pending_waybill_upload"}
  /\ walDispTrack \in TrackOrNone
  /\ walReshipStatus \in {"none", "submitting", "pending_waybill_upload"}
  /\ walReshipTrack \in TrackOrNone
  /\ wsPc \in {
       "idle",
       "disp_pre_refund", "disp_wal_sub", "disp_book", "disp_wal_pend", "disp_import",
       "canc_dd", "canc_confirm",
       "reship_live_refund", "reship_cancel_old", "reship_after_cancel",
       "reship_book", "reship_wal_pend", "reship_record", "reship_rollback"
     }
  /\ wsOldTrack \in TrackOrNone
  /\ wsNewTrack \in TrackOrNone
  /\ wsOutcome \in {"none", "cancelled", "already_picked_up", "cancel_failed"}
  /\ crashes \in 0..MaxCrashes
  /\ csvRow \in TrackOrNone
  /\ csvPicked \in BOOLEAN
  /\ csvCaptures \in 0..MaxCsvCaptures
  /\ alerted \subseteq Tracks
  /\ walStuckAlert \in BOOLEAN

\* ---------------------------------------------------------------------------
\* Reusable cloud DB mutation helpers (faithful to single-tx semantics)
\* ---------------------------------------------------------------------------

\* packages/cloud/src/services/douyinCsv.ts:445-591 (single-order refund tx)
ApplyCloudRefundImport ==
  IF pkgStatus = "cancelled_made" THEN
    UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>
  ELSE IF pkgStatus = "shipped" THEN
    /\ aft' = "in_transit_intercept"
    /\ hasConfirmedRefund' = (hasConfirmedRefund \/ refund = "confirmed")
    /\ UNCHANGED <<pkgStatus, shipStatus, shipTrack, voided, reshipCount, overdue>>
  ELSE IF refund = "pending" THEN
    \* douyinCsv.ts:477-501: pending_review freezes package, preserves cancel_pickup_pending if already set
    /\ aft' = IF aft = "cancel_pickup_pending" THEN "cancel_pickup_pending" ELSE "pending_review"
    /\ UNCHANGED <<pkgStatus, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>
  ELSE \* refund = "confirmed"
    IF pkgStatus \in {"ready_to_ship", "manual_hold"} /\ shipStatus = "pickup_scheduled" THEN
      \* douyinCsv.ts:502-517: scheduled pickup -> cancel_pickup_pending
      /\ aft' = "cancel_pickup_pending"
      /\ hasConfirmedRefund' = TRUE
      /\ UNCHANGED <<pkgStatus, shipStatus, shipTrack, voided, reshipCount, overdue>>
    ELSE
      \* douyinCsv.ts:568-591: unscheduled single-order -> cancelled_made + resolved + cancel shipment
      /\ pkgStatus' = "cancelled_made"
      /\ aft' = "resolved"
      /\ hasConfirmedRefund' = TRUE
      /\ shipStatus' = "cancelled"
      /\ overdue' = FALSE
      /\ UNCHANGED <<shipTrack, voided, reshipCount>>

\* packages/cloud/src/services/douyinCsv/logisticsSync.ts:138-262 (syncDouyinPackageLogistics tx)
ApplyImportLogistics(t, isPicked) ==
  IF t = NoTrack THEN
    UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
  ELSE IF pkgStatus = "cancelled_made" THEN
    \* logisticsSync.ts:142-183, 255-262
    IF ~G_CancelledLiveTrackAlert THEN
      UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
    ELSE IF t \in voided THEN
      UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
    ELSE IF shipTrack = t /\ aft = "resolved" /\ shipStatus = "cancelled" /\ ~isPicked THEN
      UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
    ELSE
      /\ shipStatus' = IF isPicked THEN "in_transit" ELSE "pickup_scheduled"
      /\ shipTrack' = t
      /\ voided' = voided \cup (IF shipTrack # NoTrack /\ shipTrack # t THEN {shipTrack} ELSE {})
      /\ aft' = IF isPicked THEN "in_transit_intercept" ELSE "cancel_pickup_pending"
      /\ alerted' = alerted \cup {t}
      /\ overdue' = FALSE
      /\ UNCHANGED <<pkgStatus, hasConfirmedRefund, reshipCount>>
  ELSE IF G_SkipVoidedTrackOnActive /\ ~isPicked /\ t \in voided THEN
    \* logisticsSync.ts:92, 184-186: skip stale non-pickup rows carrying already-voided trackingNo
    UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
  ELSE IF shipStatus = "cancelled" THEN
    \* logisticsSync.ts:187-189: silent no-op on cancelled shipment of non-cancelled package
    UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
  ELSE IF ~isPicked /\ pkgStatus = "ready_to_ship" THEN
    \* logisticsSync.ts:191-194: overwriteTracking=true (non-voided trackingNo only when G_SkipVoidedTrackOnActive=TRUE)
    IF shipStatus \in {"ready_to_ship", "pickup_scheduled"} THEN
      /\ shipStatus' = "pickup_scheduled"
      /\ shipTrack' = t
      /\ voided' = voided \cup (IF shipTrack # NoTrack /\ shipTrack # t THEN {shipTrack} ELSE {})
      /\ overdue' = IF shipTrack # t THEN FALSE ELSE overdue
      /\ UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, reshipCount, alerted>>
    ELSE
      UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
  ELSE IF isPicked /\ (pkgStatus = "ready_to_ship" \/ (pkgStatus = "manual_hold" /\ shipStatus = "pickup_scheduled")) THEN
    \* logisticsSync.ts:195-210: real pickup advances package to shipped & escalates aftersale
    /\ pkgStatus' = "shipped"
    /\ shipStatus' = "in_transit"
    /\ shipTrack' = t
    /\ voided' = voided \cup (IF shipTrack # NoTrack /\ shipTrack # t THEN {shipTrack} ELSE {})
    /\ aft' = IF aft \in {"pending_review", "cancel_pickup_pending"} THEN "in_transit_intercept" ELSE aft
    /\ overdue' = FALSE
    /\ UNCHANGED <<hasConfirmedRefund, reshipCount, alerted>>
  ELSE IF pkgStatus = "shipped" /\ aft \in {"pending_review", "cancel_pickup_pending"} THEN
    \* logisticsSync.ts:235-236
    /\ aft' = "in_transit_intercept"
    /\ UNCHANGED <<pkgStatus, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
  ELSE
    \* logisticsSync.ts:94: manual_hold without pickup or already shipped/in_transit -> no-op
    UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>

\* packages/cloud/src/services/douyinCsv/reshipAndReset.ts:25-46 (recordAutoReshipOutcome tx)
ApplyRecordAutoReship(t) ==
  IF shipStatus = "pickup_scheduled" /\ shipTrack = t THEN
    \* Idempotent shortcut (reshipAndReset.ts:22, 32-34)
    UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>
  ELSE
    /\ shipStatus' = "pickup_scheduled"
    /\ shipTrack' = t
    /\ voided' = voided \cup (IF shipTrack # NoTrack /\ shipTrack # t THEN {shipTrack} ELSE {})
    /\ reshipCount' = IF reshipCount < 2 THEN reshipCount + 1 ELSE reshipCount
    /\ overdue' = FALSE
    /\ UNCHANGED <<pkgStatus, aft, hasConfirmedRefund>>

\* packages/cloud/src/services/douyinCsv/reshipAndReset.ts:62-103 (recordAutoReshipCancelOnly tx)
ApplyRecordAutoReshipCancelOnly(expectedTrack) ==
  IF pkgStatus \in {"ready_to_ship", "manual_hold"}
     /\ shipStatus = "pickup_scheduled"
     /\ (expectedTrack = NoTrack \/ shipTrack = expectedTrack)
  THEN
    /\ shipStatus' = "ready_to_ship"
    /\ shipTrack' = NoTrack
    /\ voided' = voided \cup (IF shipTrack # NoTrack THEN {shipTrack} ELSE {})
    /\ reshipCount' = IF reshipCount < 2 THEN reshipCount + 1 ELSE reshipCount
    /\ overdue' = FALSE
    /\ UNCHANGED <<pkgStatus, aft, hasConfirmedRefund>>
  ELSE
    UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>

\* ---------------------------------------------------------------------------
\* 1. Environment actions (Buyer / Merchant / Courier / Clock)
\* ---------------------------------------------------------------------------

BuyerRequestsRefund ==
  /\ refund = "none"
  /\ refund' = "pending"
  /\ UNCHANGED <<dd, nextIdx, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

MerchantConfirmsRefund ==
  /\ refund = "pending"
  /\ refund' = "confirmed"
  /\ UNCHANGED <<dd, nextIdx, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

CourierPicksUp(t) ==
  /\ dd[t] = "live"
  /\ dd' = [dd EXCEPT ![t] = "picked"]
  /\ UNCHANGED <<nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* packages/cloud/src/services/douyinCsv/dispatchQueue.ts:134-136 & fulfillment.ts:1277-1393
PickupOverdue ==
  /\ shipStatus = "pickup_scheduled"
  /\ ~overdue
  /\ overdue' = TRUE
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* ---------------------------------------------------------------------------
\* 2. Cloud refund import (workstation sync / hot-folder CSV / webhook)
\*    packages/cloud/src/services/douyinCsv.ts:445-591
\* ---------------------------------------------------------------------------

CloudImportsRefund ==
  /\ refund # "none"
  /\ ApplyCloudRefundImport
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* ---------------------------------------------------------------------------
\* 3. Concurrent Admin CSV logistics upload (outside workstation BrowserLockToken)
\*    packages/cloud/src/runtime/routes/admin.ts:748 -> logisticsSync.ts:299-345
\* ---------------------------------------------------------------------------

\* Captures a live or picked Doudian row for later CSV upload (admin upload or hot-folder scan)
AdminCsvCapture(t) ==
  /\ csvRow = NoTrack
  /\ csvCaptures < MaxCsvCaptures
  /\ dd[t] \in {"live", "picked"}
  /\ csvRow' = t
  /\ csvPicked' = (dd[t] = "picked")
  /\ csvCaptures' = csvCaptures + 1
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, alerted, walStuckAlert>>

AdminCsvImportBuffered ==
  /\ csvRow # NoTrack
  /\ ApplyImportLogistics(csvRow, csvPicked)
  /\ csvRow' = NoTrack
  /\ csvPicked' = FALSE
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvCaptures, walStuckAlert>>

\* ---------------------------------------------------------------------------
\* 4. Workstation Crash (resets wsPc & locals; persistent WAL & alerts survive)
\* ---------------------------------------------------------------------------

WsCrash ==
  /\ wsPc # "idle"
  /\ crashes < MaxCrashes
  /\ wsPc' = "idle"
  /\ wsOldTrack' = NoTrack
  /\ wsNewTrack' = NoTrack
  /\ wsOutcome' = "none"
  /\ crashes' = crashes + 1
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* ---------------------------------------------------------------------------
\* 5. Workstation WAL Reconciliation
\*    packages/workstation/src/drivers/dispatchWalReconciler.ts:136-349
\* ---------------------------------------------------------------------------

\* Phase A2: Replay saved dispatch waybill via admin.importDouyinLogistics (dispatchWalReconciler.ts:193-217)
WsReconcileDispSaved ==
  /\ wsPc = "idle"
  /\ walDispStatus = "pending_waybill_upload"
  /\ walDispTrack # NoTrack
  /\ ApplyImportLogistics(walDispTrack, FALSE)
  /\ walDispStatus' = "none"
  /\ walDispTrack' = NoTrack
  /\ UNCHANGED <<dd, nextIdx, refund, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, walStuckAlert>>

\* Phase B (dispatch): ParcelCenter matches live/picked booking t and imports (dispatchWalReconciler.ts:221-318)
WsReconcileDispPhaseBMatch(t) ==
  /\ wsPc = "idle"
  /\ walDispStatus = "submitting"
  /\ dd[t] \in {"live", "picked"}
  /\ ApplyImportLogistics(t, dd[t] = "picked")
  /\ walDispStatus' = "none"
  /\ walDispTrack' = NoTrack
  /\ UNCHANGED <<dd, nextIdx, refund, walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, walStuckAlert>>

\* Phase B (dispatch): ParcelCenter returns no match (not yet indexed or never booked)
\* dispatchWalReconciler.ts:324-348 (Fail-Closed keeps WAL & raises DispatchWalStuckError)
WsReconcileDispPhaseBStuck ==
  /\ wsPc = "idle"
  /\ walDispStatus = "submitting"
  /\ IF G_WalStuckFailClosed THEN
       /\ walStuckAlert' = TRUE
       /\ UNCHANGED <<walDispStatus, walDispTrack>>
     ELSE
       \* Mutant: clears unresolved WAL without raising stuck alert
       /\ walDispStatus' = "none"
       /\ walDispTrack' = NoTrack
       /\ UNCHANGED <<walStuckAlert>>
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walReshipStatus, walReshipTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted>>

\* Phase A1: Replay saved reship waybill via admin.recordAutoReship, or on INVALID_STATE_TRANSITION (~CanRecordAutoReship)
\* self-heal via optional cancelScheduledPickup + recordAutoReshipCancelOnly or fallback admin.importDouyinLogistics
\* (dispatchWalReconciler.ts:144-256)
WsReconcileReshipSavedOk ==
  /\ wsPc = "idle"
  /\ walReshipStatus = "pending_waybill_upload"
  /\ walReshipTrack # NoTrack
  /\ \/ ( /\ CanRecordAutoReship(walReshipTrack)
          /\ ApplyRecordAutoReship(walReshipTrack)
          /\ UNCHANGED <<dd, alerted>> )
     \/ ( /\ ~CanRecordAutoReship(walReshipTrack)
          /\ dd[walReshipTrack] \in {"live", "cancelled"}
          /\ dd' = [dd EXCEPT ![walReshipTrack] = "cancelled"]
          /\ ApplyRecordAutoReshipCancelOnly(NoTrack)
          /\ UNCHANGED <<alerted>> )
     \/ ( /\ ~CanRecordAutoReship(walReshipTrack)
          /\ \E isPicked \in (IF dd[walReshipTrack] = "picked" THEN {FALSE, TRUE} ELSE {FALSE}) :
               ApplyImportLogistics(walReshipTrack, isPicked)
          /\ UNCHANGED <<dd>> )
  /\ walReshipStatus' = "none"
  /\ walReshipTrack' = NoTrack
  /\ UNCHANGED <<nextIdx, refund, walDispStatus, walDispTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, walStuckAlert>>

\* Phase A1/B (reship) transient failure, import failure, or ParcelCenter unmatched -> Fail-Closed
\* dispatchWalReconciler.ts:211-345
WsReconcileReshipStuck ==
  /\ wsPc = "idle"
  /\ walReshipStatus # "none"
  /\ (walReshipStatus = "submitting" \/ ~CanRecordAutoReship(walReshipTrack))
  /\ IF G_WalStuckFailClosed THEN
       /\ walStuckAlert' = TRUE
       /\ UNCHANGED <<walReshipStatus, walReshipTrack>>
     ELSE
       \* Mutant: clears unresolved reship WAL without raising stuck alert
       /\ walReshipStatus' = "none"
       /\ walReshipTrack' = NoTrack
       /\ UNCHANGED <<walStuckAlert>>
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted>>

\* Phase B (reship): ParcelCenter matches live/picked booking t and resolves via recordAutoReship,
\* or on INVALID_STATE_TRANSITION (~CanRecordAutoReship) self-heals via cancel+cancelOnly or importDouyinLogistics
\* (dispatchWalReconciler.ts:276-328)
WsReconcileReshipPhaseBMatchOk(t) ==
  /\ wsPc = "idle"
  /\ walReshipStatus = "submitting"
  /\ dd[t] \in {"live", "picked"}
  /\ \/ ( /\ CanRecordAutoReship(t)
          /\ ApplyRecordAutoReship(t)
          /\ UNCHANGED <<dd, alerted>> )
     \/ ( /\ ~CanRecordAutoReship(t)
          /\ dd[t] = "live"
          /\ dd' = [dd EXCEPT ![t] = "cancelled"]
          /\ ApplyRecordAutoReshipCancelOnly(NoTrack)
          /\ UNCHANGED <<alerted>> )
     \/ ( /\ ~CanRecordAutoReship(t)
          /\ ApplyImportLogistics(t, dd[t] = "picked")
          /\ UNCHANGED <<dd>> )
  /\ walReshipStatus' = "none"
  /\ walReshipTrack' = NoTrack
  /\ UNCHANGED <<nextIdx, refund, walDispStatus, walDispTrack,
                 wsPc, wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, walStuckAlert>>

\* ---------------------------------------------------------------------------
\* 6. Workstation Dispatch Wave (executeDispatchWave + runDispatchWaveWriter)
\*    packages/workstation/src/drivers/egoCdpDriver.ts:967-1293
\*    packages/workstation/src/writers/dispatchWriter.ts:73-335
\* ---------------------------------------------------------------------------

\* Start dispatch wave: requires WAL reconciled (G_PreGateWalReconcile) and package in dispatch queue
WsDispStart ==
  /\ wsPc = "idle"
  /\ (G_PreGateWalReconcile => ~HasPendingWal)
  /\ InDispatchQueue
  /\ wsPc' = "disp_pre_refund"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Pre-dispatch live aftersale check (egoCdpDriver.ts:1044-1143)
WsDispPreRefundClean ==
  /\ wsPc = "disp_pre_refund"
  /\ refund = "none"
  /\ wsPc' = "disp_wal_sub"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

WsDispPreRefundHit ==
  /\ wsPc = "disp_pre_refund"
  /\ refund # "none"
  /\ ApplyCloudRefundImport
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* onBeforeWeaverSubmit: write WAL submitting (egoCdpDriver.ts:1170-1178)
WsDispWriteWalSubmitting ==
  /\ wsPc = "disp_wal_sub"
  /\ walDispStatus' = "submitting"
  /\ walDispTrack' = NoTrack
  /\ wsPc' = "disp_book"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* executeOnlinePostGroup: book new courier on Doudian (dispatchWriter.ts:146-174)
WsDispBookDoudian ==
  /\ wsPc = "disp_book"
  /\ nextIdx <= Len(TrackSeq)
  /\ LET t == TrackSeq[nextIdx] IN
     /\ dd' = [dd EXCEPT ![t] = "live"]
     /\ nextIdx' = nextIdx + 1
     /\ wsNewTrack' = t
     /\ wsPc' = "disp_wal_pend"
  /\ UNCHANGED <<refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* executeOnlinePostGroup rejected before submit -> onWeaverNotSubmitted clears submitting WAL (egoCdpDriver.ts:1179-1190)
WsDispNotSubmitted ==
  /\ wsPc = "disp_book"
  /\ walDispStatus' = "none"
  /\ walDispTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* onAfterWeaverSubmitted: write WAL pending_waybill_upload with captured track (egoCdpDriver.ts:1280-1285)
WsDispWriteWalPending ==
  /\ wsPc = "disp_wal_pend"
  /\ walDispStatus' = "pending_waybill_upload"
  /\ walDispTrack' = wsNewTrack
  /\ wsPc' = "disp_import"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* onAfterWeaverSubmitted: call admin.importDouyinLogistics and mark WAL submitted/cleared (egoCdpDriver.ts:1251-1289)
WsDispImportCloud ==
  /\ wsPc = "disp_import"
  /\ ApplyImportLogistics(wsNewTrack, FALSE)
  /\ walDispStatus' = "none"
  /\ walDispTrack' = NoTrack
  /\ wsNewTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, walStuckAlert>>

\* ---------------------------------------------------------------------------
\* 7. Workstation Auto-Cancel Unpicked Refunds (processPendingAutoCancels)
\*    packages/workstation/src/autopilotEngine.ts:2758-2928
\*    packages/workstation/src/egoDriver.ts:3168-3345
\*    packages/cloud/src/services/buyerMall.ts:785-987
\* ---------------------------------------------------------------------------

\* Pre-gate WAL reconcile + reads admin.overview aftersaleCases (autopilotEngine.ts:2760-2806; admin.ts:399-412)
WsCancelStart ==
  /\ wsPc = "idle"
  /\ (G_PreGateWalReconcile => ~HasPendingWal)
  /\ InAutoCancelQueue
  /\ wsOldTrack' = shipTrack
  /\ wsPc' = "canc_dd"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* cancelScheduledPickup(wsOldTrack) on Doudian (egoDriver.ts:3168-3345)
WsCancelOnDoudian ==
  /\ wsPc = "canc_dd"
  /\ \/ (wsOldTrack # NoTrack /\ dd[wsOldTrack] = "live" /\ dd' = [dd EXCEPT ![wsOldTrack] = "cancelled"] /\ wsOutcome' = "cancelled")
     \/ (wsOldTrack # NoTrack /\ dd[wsOldTrack] = "live" /\ UNCHANGED dd /\ wsOutcome' = "cancel_failed")
     \* egoDriver.ts:3225, 3299: already-cancelled waybill returns outcome="cancelled" (or cancel_failed if hidden)
     \/ (wsOldTrack # NoTrack /\ dd[wsOldTrack] = "cancelled" /\ UNCHANGED dd /\ wsOutcome' \in {"cancelled", "cancel_failed"})
     \* egoDriver.ts:3226, 3240, 3251, 3298: picked up returns already_picked_up
     \/ (wsOldTrack # NoTrack /\ dd[wsOldTrack] = "picked" /\ UNCHANGED dd /\ wsOutcome' \in {"already_picked_up", "cancel_failed"})
     \* egoDriver.ts:3294: missing/no trackingNo -> cancel_failed
     \/ (wsOldTrack = NoTrack /\ UNCHANGED dd /\ wsOutcome' = "cancel_failed")
  /\ wsPc' = "canc_confirm"
  /\ UNCHANGED <<nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* admin.confirmDouyinPickupCancelled(outcome) — NO trackingNo guard! (buyerMall.ts:785-987)
WsCancelConfirmCloud ==
  /\ wsPc = "canc_confirm"
  /\ IF wsOutcome = "cancel_failed" THEN
       \* buyerMall.ts:790-817 + autopilotEngine.ts:2883-2894 (alerts operator naming package/order)
       /\ IF pkgStatus = "shipped" \/ aft = "in_transit_intercept" \/ (~InAutoCancelQueue /\ ~HasFreeze) THEN
            UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>
          ELSE
            /\ aft' = "cancel_pickup_pending"
            /\ UNCHANGED <<pkgStatus, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>
       /\ alerted' = alerted \cup (IF shipTrack # NoTrack THEN {shipTrack} ELSE {}) \cup (IF wsOldTrack # NoTrack THEN {wsOldTrack} ELSE {})
     ELSE IF wsOutcome = "already_picked_up" THEN
       \* buyerMall.ts:818-876 + autopilotEngine.ts:2883-2894
       /\ IF shipStatus = "cancelled" \/ (pkgStatus = "shipped" /\ aft = "in_transit_intercept") THEN
            UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>
          ELSE
            /\ shipStatus' = "in_transit"
            /\ pkgStatus' = IF pkgStatus \in {"ready_to_ship", "manual_hold"} THEN "shipped" ELSE pkgStatus
            /\ aft' = IF pkgStatus = "cancelled_made" \/ HasFreeze THEN "in_transit_intercept" ELSE aft
            /\ overdue' = FALSE
            /\ UNCHANGED <<hasConfirmedRefund, shipTrack, voided, reshipCount>>
       /\ alerted' = alerted \cup (IF shipTrack # NoTrack THEN {shipTrack} ELSE {}) \cup (IF wsOldTrack # NoTrack THEN {wsOldTrack} ELSE {})
     ELSE \* wsOutcome = "cancelled" (buyerMall.ts:886-977)
       /\ IF pkgStatus = "cancelled_made" THEN
            IF aft = "cancel_pickup_pending" \/ shipStatus = "pickup_scheduled" THEN
              /\ shipStatus' = "cancelled"
              /\ aft' = "resolved"
              /\ overdue' = FALSE
              /\ UNCHANGED <<pkgStatus, hasConfirmedRefund, shipTrack, voided, reshipCount, alerted>>
            ELSE
              UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
          ELSE IF pkgStatus \in {"ready_to_ship", "manual_hold"} /\ HasFreeze THEN
            IF ~hasConfirmedRefund /\ aft = "pending_review" THEN
              \* buyerMall.ts:899-910: pending-only -> manual_hold + ship cancelled
              /\ pkgStatus' = "manual_hold"
              /\ shipStatus' = "cancelled"
              /\ aft' = "pending_review"
              /\ overdue' = FALSE
              /\ UNCHANGED <<hasConfirmedRefund, shipTrack, voided, reshipCount, alerted>>
            ELSE
              \* buyerMall.ts:971-977: full single-order confirmed refund -> cancelled_made + resolved + ship cancelled
              /\ pkgStatus' = "cancelled_made"
              /\ shipStatus' = "cancelled"
              /\ aft' = "resolved"
              /\ overdue' = FALSE
              /\ UNCHANGED <<hasConfirmedRefund, shipTrack, voided, reshipCount, alerted>>
          ELSE
            UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue, alerted>>
  /\ wsOldTrack' = NoTrack
  /\ wsOutcome' = "none"
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsNewTrack, crashes, csvRow, csvPicked, csvCaptures, walStuckAlert>>

\* ---------------------------------------------------------------------------
\* 8. Workstation Auto-Reship (executeAutoReshipTasks)
\*    packages/workstation/src/drivers/egoCdpDriver.ts:1636-2145
\*    packages/cloud/src/services/douyinCsv/reshipAndReset.ts:11-96
\* ---------------------------------------------------------------------------

\* Pull task from admin.getCopilotStateSnapshot (no lease!) + WAL gate (egoCdpDriver.ts:1688-1710)
WsReshipStart ==
  /\ wsPc = "idle"
  /\ (G_PreGateWalReconcile => ~HasPendingWal)
  /\ InAutoReshipQueue
  /\ wsOldTrack' = shipTrack
  /\ wsPc' = "reship_live_refund"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Live refund check before cancelling old waybill (egoCdpDriver.ts:1770-1848)
WsReshipLiveRefundClean ==
  /\ wsPc = "reship_live_refund"
  /\ refund = "none"
  /\ wsPc' = "reship_cancel_old"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

WsReshipLiveRefundHit ==
  /\ wsPc = "reship_live_refund"
  /\ refund # "none"
  /\ ApplyCloudRefundImport
  /\ wsOldTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Cancel old trackingNo on Doudian (egoCdpDriver.ts:1850-1910)
WsReshipCancelOldOk ==
  /\ wsPc = "reship_cancel_old"
  /\ wsOldTrack # NoTrack
  /\ dd[wsOldTrack] \in {"live", "cancelled"}
  /\ dd' = [dd EXCEPT ![wsOldTrack] = "cancelled"]
  /\ wsPc' = "reship_after_cancel"
  /\ UNCHANGED <<nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

WsReshipCancelOldPickedUp ==
  /\ wsPc = "reship_cancel_old"
  /\ wsOldTrack # NoTrack
  /\ dd[wsOldTrack] = "picked"
  \* egoCdpDriver.ts:1861-1899: syncs pickedUpAtMs via admin.importDouyinLogistics
  /\ ApplyImportLogistics(wsOldTrack, TRUE)
  /\ wsOldTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, walStuckAlert>>

WsReshipCancelOldFailed ==
  /\ wsPc = "reship_cancel_old"
  /\ wsOldTrack # NoTrack
  /\ dd[wsOldTrack] \in {"live", "cancelled", "picked"}
  /\ IF G_ReshipCancelBeforeBook THEN
       \* egoCdpDriver.ts:1901-1910: abort reship task, do NOT book new courier
       /\ wsOldTrack' = NoTrack
       /\ wsPc' = "idle"
     ELSE
       \* Mutant: ignore cancel_failed and proceed to book new courier anyway
       /\ wsPc' = "reship_after_cancel"
       /\ UNCHANGED <<wsOldTrack>>
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Abort/firewall/pre-submit-fail after cancelling old track -> admin.recordAutoReshipCancelOnly
\* egoCdpDriver.ts:1913-1950, 2118-2126; reshipAndReset.ts:60-96 (NO freeze check!)
WsReshipCancelOnly ==
  /\ wsPc = "reship_after_cancel"
  /\ IF pkgStatus \in {"ready_to_ship", "manual_hold"} /\ shipStatus = "pickup_scheduled" /\ (wsOldTrack = NoTrack \/ shipTrack = wsOldTrack) THEN
       /\ shipStatus' = "ready_to_ship"
       /\ shipTrack' = NoTrack
       /\ voided' = voided \cup (IF shipTrack # NoTrack THEN {shipTrack} ELSE {})
       /\ reshipCount' = reshipCount + 1
       /\ overdue' = FALSE
       /\ UNCHANGED <<pkgStatus, aft, hasConfirmedRefund>>
     ELSE
       UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>
  /\ wsOldTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Write reship: WAL submitting before clicking submit (egoCdpDriver.ts:1980-1992)
WsReshipWriteWalSubmitting ==
  /\ wsPc = "reship_after_cancel"
  /\ walReshipStatus' = "submitting"
  /\ walReshipTrack' = NoTrack
  /\ wsPc' = "reship_book"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Book new courier on Doudian (egoCdpDriver.ts:1958-1995)
WsReshipBookDoudian ==
  /\ wsPc = "reship_book"
  /\ nextIdx <= Len(TrackSeq)
  /\ LET t == TrackSeq[nextIdx] IN
     /\ dd' = [dd EXCEPT ![t] = "live"]
     /\ nextIdx' = nextIdx + 1
     /\ wsNewTrack' = t
     /\ wsPc' = "reship_wal_pend"
  /\ UNCHANGED <<refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Rebook rejected before submit (non-ambiguous): remove reship: WAL & call recordAutoReshipCancelOnly
\* egoCdpDriver.ts:2118-2126; reshipAndReset.ts:60-96 (NO freeze check!)
WsReshipNotSubmitted ==
  /\ wsPc = "reship_book"
  /\ walReshipStatus' = "none"
  /\ walReshipTrack' = NoTrack
  /\ IF pkgStatus \in {"ready_to_ship", "manual_hold"} /\ shipStatus = "pickup_scheduled" /\ (wsOldTrack = NoTrack \/ shipTrack = wsOldTrack) THEN
       /\ shipStatus' = "ready_to_ship"
       /\ shipTrack' = NoTrack
       /\ voided' = voided \cup (IF shipTrack # NoTrack THEN {shipTrack} ELSE {})
       /\ reshipCount' = reshipCount + 1
       /\ overdue' = FALSE
       /\ UNCHANGED <<pkgStatus, aft, hasConfirmedRefund>>
     ELSE
       UNCHANGED <<pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue>>
  /\ wsOldTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack,
                 wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Write reship: WAL pending_waybill_upload with new track (egoCdpDriver.ts:2044-2062)
WsReshipWriteWalPending ==
  /\ wsPc = "reship_wal_pend"
  /\ walReshipStatus' = "pending_waybill_upload"
  /\ walReshipTrack' = wsNewTrack
  /\ wsPc' = "reship_record"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* admin.recordAutoReship(wsNewTrack) succeeds (egoCdpDriver.ts:2064-2073; reshipAndReset.ts:11-58)
WsReshipRecordOk ==
  /\ wsPc = "reship_record"
  /\ CanRecordAutoReship(wsNewTrack)
  /\ ApplyRecordAutoReship(wsNewTrack)
  /\ walReshipStatus' = "none"
  /\ walReshipTrack' = NoTrack
  /\ wsOldTrack' = NoTrack
  /\ wsNewTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, walDispStatus, walDispTrack,
                 wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* admin.recordAutoReship rejected with INVALID_STATE_TRANSITION (freeze/status changed)
\* egoCdpDriver.ts:2084-2088; workstation server.ts:333 includes [INVALID_STATE_TRANSITION] in Error.message
WsReshipRecordRejected ==
  /\ wsPc = "reship_record"
  /\ ~CanRecordAutoReship(wsNewTrack)
  /\ wsPc' = "reship_rollback"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOldTrack, wsNewTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, alerted, walStuckAlert>>

\* Rollback cancel new trackingNo + release old trackingNo via recordAutoReshipCancelOnly + emit alert naming wsNewTrack
\* cdpAutoReshipOps.ts:461-474; reshipAndReset.ts:62-103
WsReshipRollbackCancelOk ==
  /\ wsPc = "reship_rollback"
  /\ dd[wsNewTrack] \in {"live", "cancelled"}
  /\ dd' = [dd EXCEPT ![wsNewTrack] = "cancelled"]
  /\ ApplyRecordAutoReshipCancelOnly(wsOldTrack)
  /\ walReshipStatus' = "none"
  /\ walReshipTrack' = NoTrack
  /\ alerted' = alerted \cup {wsNewTrack}
  /\ wsOldTrack' = NoTrack
  /\ wsNewTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<nextIdx, refund, walDispStatus, walDispTrack, wsOutcome, crashes, csvRow, csvPicked, csvCaptures, walStuckAlert>>

WsReshipRollbackCancelFail ==
  /\ wsPc = "reship_rollback"
  \* cancel_failed or already_picked_up: keeps reship: WAL pending, raises walStuckAlert + auto_reship_failed naming wsNewTrack
  /\ alerted' = alerted \cup {wsNewTrack}
  /\ walStuckAlert' = TRUE
  /\ wsOldTrack' = NoTrack
  /\ wsNewTrack' = NoTrack
  /\ wsPc' = "idle"
  /\ UNCHANGED <<dd, nextIdx, refund, pkgStatus, aft, hasConfirmedRefund, shipStatus, shipTrack, voided, reshipCount, overdue,
                 walDispStatus, walDispTrack, walReshipStatus, walReshipTrack,
                 wsOutcome, crashes, csvRow, csvPicked, csvCaptures>>

\* Valid idle stutter so terminal states do not trigger false deadlocks (mid-operation deadlocks still fail!)
IdleDone ==
  /\ wsPc = "idle"
  /\ UNCHANGED vars

Next ==
  \* Environment
  \/ BuyerRequestsRefund
  \/ MerchantConfirmsRefund
  \/ \E t \in Tracks : CourierPicksUp(t)
  \/ PickupOverdue
  \* Cloud refund import
  \/ CloudImportsRefund
  \* Concurrent Admin CSV logistics upload
  \/ \E t \in Tracks : AdminCsvCapture(t)
  \/ AdminCsvImportBuffered
  \* Workstation crash
  \/ WsCrash
  \* Workstation WAL reconcile
  \/ WsReconcileDispSaved
  \/ \E t \in Tracks : WsReconcileDispPhaseBMatch(t)
  \/ WsReconcileDispPhaseBStuck
  \/ WsReconcileReshipSavedOk
  \/ WsReconcileReshipStuck
  \/ \E t \in Tracks : WsReconcileReshipPhaseBMatchOk(t)
  \* Workstation dispatch wave
  \/ WsDispStart
  \/ WsDispPreRefundClean
  \/ WsDispPreRefundHit
  \/ WsDispWriteWalSubmitting
  \/ WsDispBookDoudian
  \/ WsDispNotSubmitted
  \/ WsDispWriteWalPending
  \/ WsDispImportCloud
  \* Workstation auto-cancel
  \/ WsCancelStart
  \/ WsCancelOnDoudian
  \/ WsCancelConfirmCloud
  \* Workstation auto-reship
  \/ WsReshipStart
  \/ WsReshipLiveRefundClean
  \/ WsReshipLiveRefundHit
  \/ WsReshipCancelOldOk
  \/ WsReshipCancelOldPickedUp
  \/ WsReshipCancelOldFailed
  \/ WsReshipCancelOnly
  \/ WsReshipWriteWalSubmitting
  \/ WsReshipBookDoudian
  \/ WsReshipNotSubmitted
  \/ WsReshipWriteWalPending
  \/ WsReshipRecordOk
  \/ WsReshipRecordRejected
  \/ WsReshipRollbackCancelOk
  \/ WsReshipRollbackCancelFail
  \* Terminal idle stutter
  \/ IdleDone

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Safety Properties (Invariants)
\* ---------------------------------------------------------------------------

\* A live Doudian booking is watched if:
\*   (1) Cloud tracks it as pickup_scheduled, OR
\*   (2) Persistent WAL holds it (pending with track t, or submitting for the order), OR
\*   (3) A human alert / critical ticket names it.
Watched(t) ==
  \/ (shipTrack = t /\ shipStatus = "pickup_scheduled")
  \/ (walDispStatus = "pending_waybill_upload" /\ walDispTrack = t)
  \/ (walReshipStatus = "pending_waybill_upload" /\ walReshipTrack = t)
  \/ (walDispStatus = "submitting")
  \/ (walReshipStatus = "submitting")
  \/ (t \in alerted)

\* Property 1: Whenever the workstation is idle, every live Doudian booking is watched.
NoSilentLiveBooking ==
  wsPc = "idle" => \A t \in Tracks : dd[t] = "live" => Watched(t)

\* Property 2: Whenever the workstation is idle, at most one Doudian booking is live.
AtMostOneLiveBooking ==
  wsPc = "idle" => Cardinality({t \in Tracks : dd[t] = "live"}) <= 1

=============================================================================
