--------------------------- MODULE OrderSplitStock ---------------------------
(*
 * Formal model of three multi-order & ready-stock safety invariants:
 *   1. Whole-parent poison-SKU isolation on Douyin order import
 *      (packages/cloud/src/services/douyinCsv.ts:105-176)
 *   2. Merged multi-child package partial aftersale refund split & concurrent
 *      late logistics CSV (packages/cloud/src/services/douyinCsv.ts:576-615,
 *      packages/cloud/src/services/buyerMall.ts:135-143, 937-986,
 *      packages/cloud/src/services/douyinCsv/logisticsSync.ts:184-210)
 *   3. Ready-stock reservation x payment gateway (ok / failed / circuit_open)
 *      (packages/cloud/src/services/buyerMall.ts:180-294,
 *      packages/cloud/src/runtime/routes/buyer.ts:71-98,
 *      packages/cloud/src/kit/stockLock.ts:226-326)
 *
 * One TLA+ action = one indivisible step in code (one cloud tx/CAS or one
 * external gateway/CSV event).
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  TotalStock,                              \* 2
  \* --- Guard flags (all TRUE in OrderSplitStock.cfg; flipped FALSE in mutants) ---
  G_WholeParentPoisonIsolation,            \* douyinCsv.ts:119, 143, 165-173
  G_PartialRefundSplitsAndCancelsOldWaybill, \* douyinCsv.ts:576-615 & buyerMall.ts:937-986
  G_CircuitOpenRollsBackStockReservation   \* routes/buyer.ts:82-96 (commit 9fa8199)

VARIABLES
  \* --- Subsystem 1: Whole-parent poison-SKU import isolation ---
  parentImported,     \* BOOLEAN
  c2Poisoned,         \* BOOLEAN (child c2 has unmapped/missing SKU)
  c1PkgState,         \* {"pending", "quarantined", "dispatchable"}
  c2PkgState,         \* {"pending", "quarantined", "dispatchable"}
  \* --- Subsystem 2: Merged 2-child package partial refund split x late CSV ---
  survivingStatus,    \* {"ready_to_ship", "manual_hold", "shipped"}
  survivingQty,       \* 0..2
  splitStatus,        \* {"none", "cancelled_made"}
  splitQty,           \* 0..2
  shipStatus,         \* {"pickup_scheduled", "cancelled", "in_transit"}
  shipTrack,          \* {"T1", "T2", "NONE"}
  voidedTracks,       \* SUBSET {"T1", "T2"}
  partialRefundSplit, \* BOOLEAN
  csvCaptured,        \* BOOLEAN (at most one late CSV capture of T1)
  csvRowTrack,        \* {"T1", "NONE"}
  \* --- Subsystem 3: Ready-stock reservation x payment gateway ---
  available,          \* 0..TotalStock
  reserved,           \* 0..TotalStock
  sold,               \* 0..TotalStock
  orderState          \* {"none", "unpaid", "paid", "closed"}

vars == <<
  parentImported, c2Poisoned, c1PkgState, c2PkgState,
  survivingStatus, survivingQty, splitStatus, splitQty,
  shipStatus, shipTrack, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
  available, reserved, sold, orderState
>>

Init ==
  \* Subsystem 1: parent with two children (c1, c2) awaiting import
  /\ parentImported = FALSE
  /\ c2Poisoned = FALSE
  /\ c1PkgState = "pending"
  /\ c2PkgState = "pending"
  \* Subsystem 2: clean 2-child merged package (qty = 2) with scheduled waybill T1
  /\ survivingStatus = "ready_to_ship"
  /\ survivingQty = 2
  /\ splitStatus = "none"
  /\ splitQty = 0
  /\ shipStatus = "pickup_scheduled"
  /\ shipTrack = "T1"
  /\ voidedTracks = {}
  /\ partialRefundSplit = FALSE
  /\ csvCaptured = FALSE
  /\ csvRowTrack = "NONE"
  \* Subsystem 3: ready-stock pool starts with TotalStock available
  /\ available = TotalStock
  /\ reserved = 0
  /\ sold = 0
  /\ orderState = "none"

TypeOK ==
  /\ parentImported \in BOOLEAN
  /\ c2Poisoned \in BOOLEAN
  /\ c1PkgState \in {"pending", "quarantined", "dispatchable"}
  /\ c2PkgState \in {"pending", "quarantined", "dispatchable"}
  /\ survivingStatus \in {"ready_to_ship", "manual_hold", "shipped"}
  /\ survivingQty \in 0..2
  /\ splitStatus \in {"none", "cancelled_made"}
  /\ splitQty \in 0..2
  /\ shipStatus \in {"pickup_scheduled", "cancelled", "in_transit"}
  /\ shipTrack \in {"T1", "T2", "NONE"}
  /\ voidedTracks \subseteq {"T1", "T2"}
  /\ partialRefundSplit \in BOOLEAN
  /\ csvCaptured \in BOOLEAN
  /\ csvRowTrack \in {"T1", "NONE"}
  /\ available \in 0..TotalStock
  /\ reserved \in 0..TotalStock
  /\ sold \in 0..TotalStock
  /\ orderState \in {"none", "unpaid", "paid", "closed"}

\* ---------------------------------------------------------------------------
\* 1. Whole-parent poison-SKU isolation (douyinCsv.ts:105-176)
\* ---------------------------------------------------------------------------

ImportCleanParent ==
  /\ ~parentImported
  /\ parentImported' = TRUE
  /\ c2Poisoned' = FALSE
  /\ c1PkgState' = "dispatchable"
  /\ c2PkgState' = "dispatchable"
  /\ UNCHANGED <<survivingStatus, survivingQty, splitStatus, splitQty,
                 shipStatus, shipTrack, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
                 available, reserved, sold, orderState>>

ImportPoisonedParent ==
  /\ ~parentImported
  /\ parentImported' = TRUE
  /\ c2Poisoned' = TRUE
  /\ c2PkgState' = "quarantined"
  /\ c1PkgState' = IF G_WholeParentPoisonIsolation THEN "quarantined" ELSE "dispatchable"
  /\ UNCHANGED <<survivingStatus, survivingQty, splitStatus, splitQty,
                 shipStatus, shipTrack, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
                 available, reserved, sold, orderState>>

\* ---------------------------------------------------------------------------
\* 2. Merged 2-child partial aftersale refund split & concurrent late CSV
\*    (douyinCsv.ts:576-615; buyerMall.ts:135-143, 937-986; logisticsSync.ts:184-210)
\* ---------------------------------------------------------------------------

\* Concurrent operator/hot-folder captures a picked-up logistics CSV row for T1
CaptureLateCsvT1 ==
  /\ ~csvCaptured
  /\ csvRowTrack = "NONE"
  /\ shipTrack = "T1"
  /\ shipStatus = "pickup_scheduled"
  /\ csvCaptured' = TRUE
  /\ csvRowTrack' = "T1"
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingStatus, survivingQty, splitStatus, splitQty,
                 shipStatus, shipTrack, voidedTracks, partialRefundSplit,
                 available, reserved, sold, orderState>>

\* Partial aftersale refund for c2 splits c2 into cancelled_made (qty = 1),
\* freezes surviving c1 (qty = 1) into manual_hold, and voids/cancels old waybill T1.
PartialRefundSplitC2 ==
  /\ ~partialRefundSplit
  /\ survivingStatus = "ready_to_ship"
  /\ shipStatus = "pickup_scheduled"
  /\ shipTrack = "T1"
  /\ survivingQty' = 1
  /\ splitStatus' = "cancelled_made"
  /\ splitQty' = 1
  /\ partialRefundSplit' = TRUE
  /\ IF G_PartialRefundSplitsAndCancelsOldWaybill THEN
       /\ survivingStatus' = "manual_hold"
       /\ shipStatus' = "cancelled"
       /\ shipTrack' = "NONE"
       /\ voidedTracks' = voidedTracks \cup {"T1"}
     ELSE
       \* Mutant: splits c2 out into cancelled_made but leaves T1 active/un-voided
       /\ survivingStatus' = "manual_hold"
       /\ UNCHANGED <<shipStatus, shipTrack, voidedTracks>>
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 csvCaptured, csvRowTrack,
                 available, reserved, sold, orderState>>

\* Late logistics CSV row carrying picked-up T1 arrives (logisticsSync.ts:184-210)
ImportLateCsvT1 ==
  /\ csvRowTrack = "T1"
  /\ csvRowTrack' = "NONE"
  /\ IF shipStatus = "cancelled" \/ ("T1" \in voidedTracks) THEN
       UNCHANGED <<survivingStatus, shipStatus, shipTrack>>
     ELSE IF survivingStatus = "ready_to_ship" \/ (survivingStatus = "manual_hold" /\ shipStatus = "pickup_scheduled") THEN
       /\ survivingStatus' = "shipped"
       /\ shipStatus' = "in_transit"
       /\ shipTrack' = "T1"
     ELSE
       UNCHANGED <<survivingStatus, shipStatus, shipTrack>>
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingQty, splitStatus, splitQty, voidedTracks, partialRefundSplit, csvCaptured,
                 available, reserved, sold, orderState>>

\* Operator manually releases surviving c1 after re-bagging and schedules fresh waybill T2
ManualReleaseAndRebookT2 ==
  /\ partialRefundSplit
  /\ survivingStatus = "manual_hold"
  /\ shipStatus = "cancelled"
  /\ "T1" \in voidedTracks
  /\ survivingStatus' = "ready_to_ship"
  /\ shipStatus' = "pickup_scheduled"
  /\ shipTrack' = "T2"
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingQty, splitStatus, splitQty, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
                 available, reserved, sold, orderState>>

\* Fresh waybill T2 is legitimately picked up and shipped
CourierShipsFreshT2 ==
  /\ survivingStatus = "ready_to_ship"
  /\ shipStatus = "pickup_scheduled"
  /\ shipTrack = "T2"
  /\ survivingStatus' = "shipped"
  /\ shipStatus' = "in_transit"
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingQty, splitStatus, splitQty, shipTrack, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
                 available, reserved, sold, orderState>>

\* ---------------------------------------------------------------------------
\* 3. Ready-stock reservation x payment gateway (ok / failed / circuit_open)
\*    (buyerMall.ts:180-294; routes/buyer.ts:71-98; stockLock.ts:226-326)
\* ---------------------------------------------------------------------------

CreateReadyStockOrder ==
  /\ orderState \in {"none", "closed", "paid"}
  /\ available > 0
  /\ available' = available - 1
  /\ reserved' = reserved + 1
  /\ orderState' = "unpaid"
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingStatus, survivingQty, splitStatus, splitQty,
                 shipStatus, shipTrack, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
                 sold>>

PaymentGatewayOk ==
  /\ orderState = "unpaid"
  /\ reserved > 0
  /\ reserved' = reserved - 1
  /\ sold' = sold + 1
  /\ orderState' = "paid"
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingStatus, survivingQty, splitStatus, splitQty,
                 shipStatus, shipTrack, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
                 available>>

PaymentGatewayFailed ==
  /\ orderState = "unpaid"
  /\ reserved > 0
  /\ available' = available + 1
  /\ reserved' = reserved - 1
  /\ orderState' = "closed"
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingStatus, survivingQty, splitStatus, splitQty,
                 shipStatus, shipTrack, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
                 sold>>

PaymentGatewayCircuitOpen ==
  /\ orderState = "unpaid"
  /\ reserved > 0
  /\ orderState' = "closed"
  /\ IF G_CircuitOpenRollsBackStockReservation THEN
       /\ available' = available + 1
       /\ reserved' = reserved - 1
     ELSE
       \* Mutant (pre-9fa8199): closes order while leaking reserved ready-stock
       UNCHANGED <<available, reserved>>
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingStatus, survivingQty, splitStatus, splitQty,
                 shipStatus, shipTrack, voidedTracks, partialRefundSplit, csvCaptured, csvRowTrack,
                 sold>>

\* Terminal stutter so TLC keeps CHECK_DEADLOCK TRUE while catching mid-flow deadlocks
Done ==
  /\ parentImported
  /\ survivingStatus \in {"shipped", "manual_hold"}
  /\ csvRowTrack = "NONE"
  /\ orderState \in {"paid", "closed"}
  /\ UNCHANGED vars

Next ==
  \/ ImportCleanParent
  \/ ImportPoisonedParent
  \/ CaptureLateCsvT1
  \/ PartialRefundSplitC2
  \/ ImportLateCsvT1
  \/ ManualReleaseAndRebookT2
  \/ CourierShipsFreshT2
  \/ CreateReadyStockOrder
  \/ PaymentGatewayOk
  \/ PaymentGatewayFailed
  \/ PaymentGatewayCircuitOpen
  \/ Done

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Safety Invariants
\* ---------------------------------------------------------------------------

\* Active + cancelled split quantities always conserve the 2-child parent SKU count
SkuQuantityConservation ==
  /\ survivingQty + splitQty = 2
  /\ (splitStatus = "none" => splitQty = 0 /\ survivingQty = 2)
  /\ (splitStatus = "cancelled_made" => splitQty = 1 /\ survivingQty = 1)

\* When child c2 has a poison/unmapped SKU, neither sibling enters a dispatchable package
NoPoisonedSiblingDispatched ==
  c2Poisoned => (c1PkgState # "dispatchable" /\ c2PkgState # "dispatchable")

\* After a partial refund splits a merged package, surviving c1 must never be marked
\* shipped under the stale pre-split waybill T1
NoStaleWaybillShippedAfterSplit ==
  partialRefundSplit => ~(survivingStatus = "shipped" /\ shipTrack = "T1")

\* Ready-stock pool is conserved and no closed order leaks reserved stock
StockReservationConservation ==
  /\ available >= 0
  /\ reserved >= 0
  /\ available + reserved + sold = TotalStock
  /\ (orderState = "closed" => reserved = 0)

=============================================================================
