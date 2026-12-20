-------------------------- MODULE WebhookOutOfOrder --------------------------
(*
 * Formal model of out-of-order WeChat Pay & Kuaidi100 webhooks:
 *   - packages/cloud/src/services/buyerMall.ts (handleWxPaySuccessWebhook, requestMpBuyerRefund, reconcileStuckRefundingDocs)
 *   - packages/cloud/src/services/buyerMall/sweeps.ts (sweepExpiredUnpaidOrdersCore)
 *   - packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts (isStaleCourierCallback, handleKuaidi100Webhook)
 *   - packages/cloud/src/services/fulfillment/pickupOps.ts (scheduleMpPickupForShipment, cancelShipmentAndEscalateManualHold)
 *   - packages/cloud/src/kit/orderLifecycle.ts (escalateAftersaleOnLogisticsAdvance, markPackageOrdersFulfilledTx, markPackageOrdersRefundedTx)
 *
 * One TLA+ action = one atomic DB transaction/CAS step or pre-tx webhook read.
 * Retry exhaustion is scaled from 3 pickup attempts (nextRetry > 2) to MaxRetry = 2.
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  TaskIds,                \* {"t0", "t1"}
  MaxRetry,               \* 2 (0 -> 1 -> cancelled at 2)
  MaxPayWebhooks,         \* 2 (initial + duplicate replay)
  \* --- Guard flags (all TRUE in WebhookOutOfOrder.cfg; flipped FALSE in mutants) ---
  G_PayLedgerIdempotent,  \* ledger.ts:131 (ledgerKeyPay(ordId) dedup)
  G_LatePayManualHold,    \* buyerMall.ts:201-206,216-221 (manual_hold + atomic alert)
  G_CheckTaskId,          \* kuaidi100Webhook.ts isStaleCourierCallback taskId check
  G_CheckGenGuard,        \* kuaidi100Webhook.ts isStaleCourierCallback _rN gen check across non-cancelled statuses
  G_RecheckInTx,          \* kuaidi100Webhook.ts re-running isStaleCourierCallback in tx / CAS reload loops
  G_MonotonicTerminal     \* kuaidi100Webhook.ts:146,157,191,195 signed/lost_or_damaged monotonicity

NoCb == [task |-> "none", gen |-> -1, state |-> "none"]
CbTasks == {"none", "t0", "t1", "t_foreign"}
CbGens == {-1, 0, 1}
CbStates == {"picked_up", "in_transit", "signed", "pickup_failed", "lost"}
PrecheckSet == {NoCb} \cup [task : CbTasks, gen : CbGens, state : CbStates]

VARIABLES
  \* --- Order / Payment / Stock lock / Refund (buyerMall.ts & sweeps.ts) ---
  orderSaleType,            \* {"ready_stock", "made_to_order"}
  orderStatus,              \* {"unpaid", "closed", "paid", "fulfilled", "refunded"}
  payStatus,                \* {"init", "closed", "paid"}
  stockLock,                \* {"none", "held", "expired_reclaimed"}
  payWebhookDelivered,      \* 0..MaxPayWebhooks
  payLedgerCount,           \* 0..2
  refundStatus,             \* {"none", "refunding", "failed", "succeeded"}
  refundLedgerCount,        \* 0..2
  pkgStatus,                \* {"absent", "waiting_dispatch", "ready_to_ship", "shipped", "signed", "manual_hold", "cancelled_full"}
  latePayHoldReason,        \* {"none", "late_pay_after_close", "ready_stock_expired_after_pay"}
  latePayAlerted,           \* BOOLEAN
  closedBeforePay,          \* BOOLEAN (ghost latch recorded when pay webhook first moves order to paid)
  stockExpiredBeforePay,    \* BOOLEAN (ghost latch recorded when pay webhook first moves ready_stock order to paid)
  \* --- Shipment / Pickup generations / Courier callbacks (kuaidi100Webhook.ts & pickupOps.ts) ---
  shipStatus,               \* {"absent", "ready_to_ship", "pickup_scheduled", "in_transit", "signed", "lost_or_damaged", "cancelled"}
  shipGen,                  \* 0..MaxRetry
  activeTask,               \* {"none", "t0", "t1", "t_foreign"}
  issuedTasks,              \* SUBSET TaskIds
  precheckedCb,             \* PrecheckSet (1-slot buffer for callback paused between pre-tx guard and tx/CAS commit)
  courierAnomaly,           \* BOOLEAN ("picked_up_after_cancelled")
  cancelledReconciled,      \* BOOLEAN (ghost latch: cancelled shipment reconciled on physical picked_up/signed)
  cancelledReconciledAlert, \* BOOLEAN (tkt_kd100_cancelled_ship_reconciled_*)
  signedObserved,           \* BOOLEAN (ghost latch: shipStatus reached signed)
  lostObserved,             \* BOOLEAN (ghost latch: shipStatus reached lost_or_damaged)
  staleGenViolation,        \* BOOLEAN (ghost flag: stale _rN or mismatched taskId mutated non-cancelled shipment)
  terminalRegressViolation  \* BOOLEAN (ghost flag: signed/lost regressed or cancelled reconciled illegally)

vars == <<
  orderSaleType, orderStatus, payStatus, stockLock, payWebhookDelivered,
  payLedgerCount, refundStatus, refundLedgerCount, pkgStatus,
  latePayHoldReason, latePayAlerted, closedBeforePay, stockExpiredBeforePay,
  shipStatus, shipGen, activeTask, issuedTasks, precheckedCb,
  courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
  signedObserved, lostObserved, staleGenViolation, terminalRegressViolation
>>

TaskForGen(g) == IF g = 0 THEN "t0" ELSE "t1"
GenForTask(t) == IF t = "t0" THEN 0 ELSE IF t = "t1" THEN 1 ELSE -1

\* Production predicate: isStaleCourierCallback (kuaidi100Webhook.ts)
TaskMismatch(sTask, cbTask, checkFlag) ==
  checkFlag /\ cbTask # "none" /\ sTask # "none" /\ cbTask # sTask

GenTooOld(sStatus, sTask, sGen, sReconciled, cbTask, cbGen, cbState, checkFlag) ==
  /\ checkFlag
  /\ cbGen >= 0
  /\ cbGen < sGen
  /\ ~(sStatus = "cancelled" /\ cbState \in {"picked_up", "signed"})
  /\ ~(sStatus \in {"in_transit", "signed"} /\ sReconciled /\ cbTask # "none" /\ sTask # "none" /\ cbTask = sTask)

IsStaleCb(sStatus, sTask, sGen, sReconciled, cbTask, cbGen, cbState) ==
  IF G_CheckGenGuard /\ sStatus = "cancelled" /\ cbState \in {"picked_up", "signed"} THEN FALSE
  ELSE TaskMismatch(sTask, cbTask, G_CheckTaskId) \/ GenTooOld(sStatus, sTask, sGen, sReconciled, cbTask, cbGen, cbState, G_CheckGenGuard)

\* True specification predicate (always full checks, independent of mutant flags)
IsTrulyStale(sStatus, sTask, sGen, sReconciled, cbTask, cbGen, cbState) ==
  IF sStatus = "cancelled" /\ cbState \in {"picked_up", "signed"} THEN FALSE
  ELSE TaskMismatch(sTask, cbTask, TRUE) \/ GenTooOld(sStatus, sTask, sGen, sReconciled, cbTask, cbGen, cbState, TRUE)

\* Valid courier events that external world can emit for this shipment
ValidCourierCb(cbTask, cbGen, cbState) ==
  /\ shipStatus # "absent"
  /\ (
       \* Event from a previously scheduled pickup task (with or without _rN / taskId)
       (\E t \in issuedTasks :
          /\ cbTask \in {t, "none"}
          /\ cbGen \in {GenForTask(t), -1}
          /\ cbState \in {"picked_up", "in_transit", "signed", "pickup_failed", "lost"})
       \/
       \* Direct callback for current gen without taskId (e.g. /poll push on _r1)
       (cbTask = "none" /\ cbGen = shipGen /\ cbGen < MaxRetry /\ cbState \in {"picked_up", "signed"})
       \/
       \* Mismatched foreign taskId callback arriving without older _rN suffix
       (cbTask = "t_foreign" /\ cbGen = -1 /\ activeTask # "none" /\ cbState \in {"picked_up", "signed"})
     )

Init ==
  /\ orderSaleType \in {"ready_stock", "made_to_order"}
  /\ orderStatus = "unpaid"
  /\ payStatus = "init"
  /\ stockLock = IF orderSaleType = "ready_stock" THEN "held" ELSE "none"
  /\ payWebhookDelivered = 0
  /\ payLedgerCount = 0
  /\ refundStatus = "none"
  /\ refundLedgerCount = 0
  /\ pkgStatus = "absent"
  /\ latePayHoldReason = "none"
  /\ latePayAlerted = FALSE
  /\ closedBeforePay = FALSE
  /\ stockExpiredBeforePay = FALSE
  /\ shipStatus = "absent"
  /\ shipGen = 0
  /\ activeTask = "none"
  /\ issuedTasks = {}
  /\ precheckedCb = NoCb
  /\ courierAnomaly = FALSE
  /\ cancelledReconciled = FALSE
  /\ cancelledReconciledAlert = FALSE
  /\ signedObserved = FALSE
  /\ lostObserved = FALSE
  /\ staleGenViolation = FALSE
  /\ terminalRegressViolation = FALSE

TypeOK ==
  /\ orderSaleType \in {"ready_stock", "made_to_order"}
  /\ orderStatus \in {"unpaid", "closed", "paid", "fulfilled", "refunded"}
  /\ payStatus \in {"init", "closed", "paid"}
  /\ stockLock \in {"none", "held", "expired_reclaimed"}
  /\ payWebhookDelivered \in 0..MaxPayWebhooks
  /\ payLedgerCount \in 0..2
  /\ refundStatus \in {"none", "refunding", "failed", "succeeded"}
  /\ refundLedgerCount \in 0..2
  /\ pkgStatus \in {"absent", "waiting_dispatch", "ready_to_ship", "shipped", "signed", "manual_hold", "cancelled_full"}
  /\ latePayHoldReason \in {"none", "late_pay_after_close", "ready_stock_expired_after_pay"}
  /\ latePayAlerted \in BOOLEAN
  /\ closedBeforePay \in BOOLEAN
  /\ stockExpiredBeforePay \in BOOLEAN
  /\ shipStatus \in {"absent", "ready_to_ship", "pickup_scheduled", "in_transit", "signed", "lost_or_damaged", "cancelled"}
  /\ shipGen \in 0..MaxRetry
  /\ activeTask \in {"none", "t0", "t1", "t_foreign"}
  /\ issuedTasks \subseteq TaskIds
  /\ precheckedCb \in PrecheckSet
  /\ courierAnomaly \in BOOLEAN
  /\ cancelledReconciled \in BOOLEAN
  /\ cancelledReconciledAlert \in BOOLEAN
  /\ signedObserved \in BOOLEAN
  /\ lostObserved \in BOOLEAN
  /\ staleGenViolation \in BOOLEAN
  /\ terminalRegressViolation \in BOOLEAN

\* sweepExpiredUnpaidOrdersCore (sweeps.ts:102-123)
SweepCloseUnpaidOrder ==
  /\ orderStatus = "unpaid"
  /\ orderStatus' = "closed"
  /\ payStatus' = "closed"
  /\ stockLock' = IF stockLock = "held" THEN "expired_reclaimed" ELSE stockLock
  /\ UNCHANGED <<orderSaleType, payWebhookDelivered, payLedgerCount, refundStatus,
                 refundLedgerCount, pkgStatus, latePayHoldReason, latePayAlerted,
                 closedBeforePay, stockExpiredBeforePay,
                 shipStatus, shipGen, activeTask, issuedTasks, precheckedCb,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

\* Another buyer reclaims expired ready-stock lock before sweep closes order (stockLock.ts:256-278)
OtherBuyerReclaimStock ==
  /\ orderStatus = "unpaid"
  /\ orderSaleType = "ready_stock"
  /\ stockLock = "held"
  /\ stockLock' = "expired_reclaimed"
  /\ UNCHANGED <<orderSaleType, orderStatus, payStatus, payWebhookDelivered,
                 payLedgerCount, refundStatus, refundLedgerCount, pkgStatus,
                 latePayHoldReason, latePayAlerted, closedBeforePay, stockExpiredBeforePay,
                 shipStatus, shipGen, activeTask, issuedTasks, precheckedCb,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

\* handleWxPaySuccessWebhook (buyerMall.ts:171-236; ledger.ts:131)
WxPaySuccessWebhook ==
  /\ payWebhookDelivered < MaxPayWebhooks
  /\ payWebhookDelivered' = payWebhookDelivered + 1
  /\ IF orderStatus \in {"unpaid", "closed"} THEN
       LET isLateClosed == (orderStatus = "closed")
           isStockExp == (orderSaleType = "ready_stock" /\ stockLock = "expired_reclaimed")
           holdNeeded == (isLateClosed \/ isStockExp)
           escHold == (G_LatePayManualHold /\ holdNeeded)
       IN
       /\ orderStatus' = "paid"
       /\ payStatus' = "paid"
       /\ payLedgerCount' = IF payLedgerCount = 0 \/ ~G_PayLedgerIdempotent
                            THEN (IF payLedgerCount < 2 THEN payLedgerCount + 1 ELSE 2)
                            ELSE payLedgerCount
       /\ closedBeforePay' = isLateClosed
       /\ stockExpiredBeforePay' = (~isLateClosed /\ isStockExp)
       /\ pkgStatus' = IF escHold THEN "manual_hold" ELSE "waiting_dispatch"
       /\ latePayHoldReason' = IF ~escHold THEN "none"
                               ELSE IF isLateClosed THEN "late_pay_after_close"
                               ELSE "ready_stock_expired_after_pay"
       /\ latePayAlerted' = escHold
     ELSE
       \* Duplicate / replayed pay webhook when order is already paid/fulfilled/refunded
       /\ payLedgerCount' = IF ~G_PayLedgerIdempotent /\ payLedgerCount < 2
                            THEN payLedgerCount + 1
                            ELSE payLedgerCount
       /\ UNCHANGED <<orderStatus, payStatus, closedBeforePay, stockExpiredBeforePay,
                      pkgStatus, latePayHoldReason, latePayAlerted>>
  /\ UNCHANGED <<orderSaleType, stockLock, refundStatus, refundLedgerCount,
                 shipStatus, shipGen, activeTask, issuedTasks, precheckedCb,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

\* requestMpBuyerRefund pre-dispatch path (buyerMall.ts:261-278)
RequestPreDispatchRefund ==
  /\ orderStatus = "paid"
  /\ pkgStatus \in {"waiting_dispatch", "manual_hold"}
  /\ shipStatus = "absent"
  /\ refundStatus = "none"
  /\ pkgStatus' = "cancelled_full"
  /\ refundStatus' = "refunding"
  /\ UNCHANGED <<orderSaleType, orderStatus, payStatus, stockLock, payWebhookDelivered,
                 payLedgerCount, refundLedgerCount, latePayHoldReason, latePayAlerted,
                 closedBeforePay, stockExpiredBeforePay,
                 shipStatus, shipGen, activeTask, issuedTasks, precheckedCb,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

\* reconcileStuckRefundingDocs / refund gateway completion (buyerMall.ts:274-278,327-387)
CompletePreDispatchRefund ==
  /\ refundStatus = "refunding"
  /\ orderStatus = "paid"
  /\ orderStatus' = "refunded"
  /\ refundStatus' = "succeeded"
  /\ refundLedgerCount' = IF refundLedgerCount = 0 THEN 1 ELSE refundLedgerCount
  /\ UNCHANGED <<orderSaleType, payStatus, stockLock, payWebhookDelivered,
                 payLedgerCount, pkgStatus, latePayHoldReason, latePayAlerted,
                 closedBeforePay, stockExpiredBeforePay,
                 shipStatus, shipGen, activeTask, issuedTasks, precheckedCb,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

RefundGatewayFail ==
  /\ refundStatus = "refunding"
  /\ refundStatus' = "failed"
  /\ UNCHANGED <<orderSaleType, orderStatus, payStatus, stockLock, payWebhookDelivered,
                 payLedgerCount, refundLedgerCount, pkgStatus, latePayHoldReason, latePayAlerted,
                 closedBeforePay, stockExpiredBeforePay,
                 shipStatus, shipGen, activeTask, issuedTasks, precheckedCb,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

ReconcileRetryFailedRefund ==
  /\ refundStatus = "failed"
  /\ refundStatus' = "refunding"
  /\ UNCHANGED <<orderSaleType, orderStatus, payStatus, stockLock, payWebhookDelivered,
                 payLedgerCount, refundLedgerCount, pkgStatus, latePayHoldReason, latePayAlerted,
                 closedBeforePay, stockExpiredBeforePay,
                 shipStatus, shipGen, activeTask, issuedTasks, precheckedCb,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

\* Dispatch + weave + QC complete -> package and shipment ready_to_ship
AdvanceToReadyToShip ==
  /\ orderStatus = "paid"
  /\ pkgStatus = "waiting_dispatch"
  /\ refundStatus = "none"
  /\ shipStatus = "absent"
  /\ pkgStatus' = "ready_to_ship"
  /\ shipStatus' = "ready_to_ship"
  /\ shipGen' = 0
  /\ activeTask' = "none"
  /\ UNCHANGED <<orderSaleType, orderStatus, payStatus, stockLock, payWebhookDelivered,
                 payLedgerCount, refundStatus, refundLedgerCount, latePayHoldReason, latePayAlerted,
                 closedBeforePay, stockExpiredBeforePay, issuedTasks, precheckedCb,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

\* scheduleMpPickupForShipment (pickupOps.ts:98-198)
SchedulePickup ==
  /\ pkgStatus = "ready_to_ship"
  /\ shipStatus = "ready_to_ship"
  /\ shipGen < MaxRetry
  /\ LET t == TaskForGen(shipGen) IN
     /\ shipStatus' = "pickup_scheduled"
     /\ activeTask' = t
     /\ issuedTasks' = issuedTasks \cup {t}
  /\ UNCHANGED <<orderSaleType, orderStatus, payStatus, stockLock, payWebhookDelivered,
                 payLedgerCount, refundStatus, refundLedgerCount, pkgStatus,
                 latePayHoldReason, latePayAlerted, closedBeforePay, stockExpiredBeforePay,
                 shipGen, precheckedCb, courierAnomaly, cancelledReconciled,
                 cancelledReconciledAlert, signedObserved, lostObserved,
                 staleGenViolation, terminalRegressViolation>>

\* Apply a courier webhook (already passed guard check) to current shipment/package
ApplyCourierEffect(cbTask, cbGen, cbState) ==
  LET wasStaleNonCancel == IsTrulyStale(shipStatus, activeTask, shipGen, cancelledReconciled, cbTask, cbGen, cbState)
      isCancelledReconcile == (shipStatus = "cancelled" /\ cbState \in {"picked_up", "signed"})
      nextTaskKeep == IF activeTask = "none" \/ (isCancelledReconcile /\ cbTask # "none") THEN cbTask ELSE activeTask
  IN
  /\ staleGenViolation' = (staleGenViolation \/ wasStaleNonCancel)
  /\ IF cbState = "pickup_failed" THEN
       IF shipStatus = "pickup_scheduled" THEN
         LET nextGen == shipGen + 1 IN
         /\ shipGen' = nextGen
         /\ activeTask' = "none"
         /\ IF nextGen < MaxRetry THEN
              /\ shipStatus' = "ready_to_ship"
              /\ pkgStatus' = pkgStatus
            ELSE
              \* cancelShipmentAndEscalateManualHold (pickupOps.ts:44-96)
              /\ shipStatus' = "cancelled"
              /\ pkgStatus' = IF pkgStatus = "ready_to_ship" THEN "manual_hold" ELSE pkgStatus
         /\ UNCHANGED <<orderStatus, courierAnomaly, cancelledReconciled,
                        cancelledReconciledAlert, signedObserved, lostObserved,
                        terminalRegressViolation>>
       ELSE
         UNCHANGED <<shipStatus, shipGen, activeTask, pkgStatus, orderStatus,
                      courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                      signedObserved, lostObserved, terminalRegressViolation>>
     ELSE IF cbState = "lost" THEN
       IF shipStatus = "in_transit" THEN
         /\ shipStatus' = "lost_or_damaged"
         /\ lostObserved' = TRUE
         /\ UNCHANGED <<shipGen, activeTask, pkgStatus, orderStatus,
                        courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                        signedObserved, terminalRegressViolation>>
       ELSE
         UNCHANGED <<shipStatus, shipGen, activeTask, pkgStatus, orderStatus,
                      courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                      signedObserved, lostObserved, terminalRegressViolation>>
     ELSE IF cbState \in {"picked_up", "in_transit", "signed"} THEN
       LET isSigned == (cbState = "signed") IN
       IF shipStatus = "lost_or_damaged" THEN
         UNCHANGED <<shipStatus, shipGen, activeTask, pkgStatus, orderStatus,
                      courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                      signedObserved, lostObserved, terminalRegressViolation>>
       ELSE IF shipStatus = "cancelled" /\ ~isCancelledReconcile THEN
         UNCHANGED <<shipStatus, shipGen, activeTask, pkgStatus, orderStatus,
                      courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                      signedObserved, lostObserved, terminalRegressViolation>>
       ELSE IF shipStatus = "signed" /\ ~isSigned THEN
         IF G_MonotonicTerminal THEN
           UNCHANGED <<shipStatus, shipGen, activeTask, pkgStatus, orderStatus,
                        courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                        signedObserved, lostObserved, terminalRegressViolation>>
         ELSE
           \* Mutant: signed regresses back to in_transit
           /\ shipStatus' = "in_transit"
           /\ terminalRegressViolation' = TRUE
           /\ UNCHANGED <<shipGen, activeTask, pkgStatus, orderStatus,
                          courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                          signedObserved, lostObserved>>
       ELSE IF isCancelledReconcile THEN
         \* reconcileCancelledShipmentPickupTx (kuaidi100Webhook.ts:171-190,267-284)
         /\ shipStatus' = IF isSigned THEN "signed" ELSE "in_transit"
         /\ activeTask' = nextTaskKeep
         /\ courierAnomaly' = TRUE
         /\ cancelledReconciled' = TRUE
         /\ cancelledReconciledAlert' = TRUE
         /\ signedObserved' = (signedObserved \/ isSigned)
         /\ pkgStatus' = IF pkgStatus \in {"ready_to_ship", "manual_hold"}
                         THEN (IF isSigned THEN "signed" ELSE "shipped")
                         ELSE pkgStatus
         /\ orderStatus' = IF isSigned /\ orderStatus = "paid" THEN "fulfilled" ELSE orderStatus
         /\ UNCHANGED <<shipGen, lostObserved, terminalRegressViolation>>
       ELSE
         LET nextShip == IF isSigned THEN "signed"
                         ELSE IF shipStatus \in {"ready_to_ship", "pickup_scheduled"} THEN "in_transit"
                         ELSE shipStatus
         IN
         /\ shipStatus' = nextShip
         /\ activeTask' = nextTaskKeep
         /\ signedObserved' = (signedObserved \/ nextShip = "signed")
         /\ pkgStatus' = IF nextShip = "signed" /\ pkgStatus \in {"ready_to_ship", "manual_hold", "shipped"} THEN "signed"
                         ELSE IF nextShip = "in_transit" /\ pkgStatus \in {"ready_to_ship", "manual_hold"} THEN "shipped"
                         ELSE pkgStatus
         /\ orderStatus' = IF nextShip = "signed" /\ orderStatus = "paid" THEN "fulfilled" ELSE orderStatus
         /\ UNCHANGED <<shipGen, courierAnomaly, cancelledReconciled,
                        cancelledReconciledAlert, lostObserved, terminalRegressViolation>>
     ELSE
       UNCHANGED <<shipStatus, shipGen, activeTask, pkgStatus, orderStatus,
                    courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                    signedObserved, lostObserved, terminalRegressViolation>>

\* Step 1 of webhook: passes pre-tx guard (kuaidi100Webhook.ts:63-77) and pauses before tx/CAS
PrecheckCourierCallback(cbTask, cbGen, cbState) ==
  /\ precheckedCb = NoCb
  /\ ValidCourierCb(cbTask, cbGen, cbState)
  /\ ~IsStaleCb(shipStatus, activeTask, shipGen, cancelledReconciled, cbTask, cbGen, cbState)
  /\ precheckedCb' = [task |-> cbTask, gen |-> cbGen, state |-> cbState]
  /\ UNCHANGED <<orderSaleType, orderStatus, payStatus, stockLock, payWebhookDelivered,
                 payLedgerCount, refundStatus, refundLedgerCount, pkgStatus,
                 latePayHoldReason, latePayAlerted, closedBeforePay, stockExpiredBeforePay,
                 shipStatus, shipGen, activeTask, issuedTasks,
                 courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                 signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>

\* Step 2 of webhook: enters tx/CAS loop against CURRENT ship state
CommitPrecheckedCb ==
  /\ precheckedCb # NoCb
  /\ precheckedCb' = NoCb
  /\ LET cb == precheckedCb IN
     IF G_RecheckInTx /\ IsStaleCb(shipStatus, activeTask, shipGen, cancelledReconciled, cb.task, cb.gen, cb.state) THEN
       UNCHANGED <<orderSaleType, orderStatus, payStatus, stockLock, payWebhookDelivered,
                   payLedgerCount, refundStatus, refundLedgerCount, pkgStatus,
                   latePayHoldReason, latePayAlerted, closedBeforePay, stockExpiredBeforePay,
                   shipStatus, shipGen, activeTask, issuedTasks,
                   courierAnomaly, cancelledReconciled, cancelledReconciledAlert,
                   signedObserved, lostObserved, staleGenViolation, terminalRegressViolation>>
     ELSE
       /\ ApplyCourierEffect(cb.task, cb.gen, cb.state)
       /\ UNCHANGED <<orderSaleType, payStatus, stockLock, payWebhookDelivered,
                      payLedgerCount, refundStatus, refundLedgerCount,
                      latePayHoldReason, latePayAlerted, closedBeforePay,
                      stockExpiredBeforePay, issuedTasks>>

\* Direct atomic courier webhook arrival (no interleaving between pre-tx read and tx)
DeliverCourierCallback(cbTask, cbGen, cbState) ==
  /\ ValidCourierCb(cbTask, cbGen, cbState)
  /\ ~IsStaleCb(shipStatus, activeTask, shipGen, cancelledReconciled, cbTask, cbGen, cbState)
  /\ ApplyCourierEffect(cbTask, cbGen, cbState)
  /\ UNCHANGED <<orderSaleType, payStatus, stockLock, payWebhookDelivered,
                 payLedgerCount, refundStatus, refundLedgerCount,
                 latePayHoldReason, latePayAlerted, closedBeforePay,
                 stockExpiredBeforePay, issuedTasks, precheckedCb>>

IsTerminal ==
  \/ orderStatus \in {"closed", "refunded", "fulfilled"}
  \/ pkgStatus \in {"manual_hold", "cancelled_full"}
  \/ shipStatus \in {"signed", "lost_or_damaged", "cancelled"}

Done ==
  /\ IsTerminal
  /\ UNCHANGED vars

Next ==
  \/ SweepCloseUnpaidOrder
  \/ OtherBuyerReclaimStock
  \/ WxPaySuccessWebhook
  \/ RequestPreDispatchRefund
  \/ CompletePreDispatchRefund
  \/ RefundGatewayFail
  \/ ReconcileRetryFailedRefund
  \/ AdvanceToReadyToShip
  \/ SchedulePickup
  \/ \E t \in CbTasks, g \in CbGens, s \in CbStates :
       PrecheckCourierCallback(t, g, s) \/ DeliverCourierCallback(t, g, s)
  \/ CommitPrecheckedCb
  \/ Done

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

PayLedgerIdempotent ==
  /\ payLedgerCount <= 1
  /\ (payLedgerCount = 1 => orderStatus \in {"paid", "fulfilled", "refunded"})
  /\ (orderStatus \in {"paid", "fulfilled", "refunded"} => payLedgerCount = 1)
  /\ refundLedgerCount <= 1

LatePayNeverDispatchesSilently ==
  /\ ((closedBeforePay \/ stockExpiredBeforePay) =>
        (pkgStatus # "waiting_dispatch" /\ latePayAlerted = TRUE /\ latePayHoldReason # "none"))
  /\ (pkgStatus = "waiting_dispatch" => (~closedBeforePay /\ ~stockExpiredBeforePay))

StaleCourierGenerationIgnored ==
  ~staleGenViolation

ShipmentMonotonicAfterTerminal ==
  /\ ~terminalRegressViolation
  /\ ~(signedObserved /\ orderStatus = "refunded")
  /\ (signedObserved => shipStatus = "signed")
  /\ (lostObserved => shipStatus = "lost_or_damaged")
  /\ (cancelledReconciled =>
        (shipStatus \in {"in_transit", "signed", "lost_or_damaged"}
         /\ courierAnomaly = TRUE
         /\ cancelledReconciledAlert = TRUE))

=============================================================================
