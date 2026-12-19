-------------------------- MODULE PayoutSettlement --------------------------
(*
 * Formal model of 14-day bank settlement batch lifecycle, 5-min confirm lease
 * with expiry takeover, void/partial-bounce re-entry, and double-entry ledger:
 *   - packages/cloud/src/services/supplyAndPayout.ts (lines 352-644)
 *   - packages/cloud/src/kit/ledger.ts (lines 43-152)
 *   - packages/cloud/src/kit/worldInvariants.ts (Law 1, lines 56-167)
 *
 * One TLA+ action = one indivisible database transaction/CAS step or clock tick.
 * Units are normalized: w1 owes 2 units, w2 owes 1 unit (TotalPayable = 3).
 * Time uses discrete steps with LeaseTTL = 2 representing CONFIRMING_STALE_VOID_MS (5 min).
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Weavers,                    \* {"w1", "w2"}
  Workers,                    \* {"a1", "a2"}
  Batches,                    \* {"b1", "b2"}
  LeaseTTL,                   \* 2 (models 5-minute confirm lease & stale-void threshold)
  MaxTime,                    \* 4
  MaxLeaseEpoch,              \* 3
  \* --- Guard flags (all TRUE in PayoutSettlement.cfg; flipped FALSE in mutants) ---
  G_IdempotentPayoutKey,      \* ledger.ts:131 (payout:<batchId>:<weaverId> dedup)
  G_LeaseCheckOnWorkerCommit, \* supplyAndPayout.ts:567,627 (status + confirmLeaseOwner fence)
  G_BalancedPayoutEntry,      \* ledger.ts:43-57 (assertBalancedLines)
  G_BlockBounceAfterPayout    \* supplyAndPayout.ts:544 (hasPayoutLedgerEntryTx before markFailed)

VARIABLES
  \* --- Global clock & batch lock (settlementBatchLock) ---
  now,                 \* 0..MaxTime
  nextBatchNum,        \* 1..3 (allows up to 2 sequential batches: b1, b2)
  activeBatch,         \* {"none", "b1", "b2"}
  lockOwner,           \* {"none", "b1", "b2"}
  batchStatus,         \* {"none", "exported", "confirming", "paid", "voided"}
  voidedBatches,       \* SUBSET Batches
  confirmingAt,        \* -1..MaxTime
  leaseOwner,          \* {"none", "a1", "a2"}
  leaseOwnerEpoch,     \* 0..MaxLeaseEpoch
  leaseEpoch,          \* 0..MaxLeaseEpoch
  leaseExpiresAt,      \* -1..(MaxTime + LeaseTTL)
  \* --- Per-weaver settlement items, packages & snapshots ---
  itemStatus,          \* [Weavers -> {"absent", "pending", "paid", "failed"}]
  pkgStatus,           \* [Weavers -> {"settled_ready", "settled"}]
  pkgSettledBatch,     \* [Weavers -> {"none", "b1", "b2"}]
  payableBal,          \* [Weavers -> 0..3]
  \* --- Double-entry ledger totals & payout entries ---
  payoutLedger,        \* [Batches \X Weavers -> 0..3]
  payoutPostCount,     \* [Weavers -> 0..3]
  payoutDebit,         \* [Weavers -> 0..3]
  payoutBankCredit,    \* 0..6
  ledgerDebitTotal,    \* 0..9
  ledgerCreditTotal,   \* 0..9
  \* --- Concurrent admin worker local state (Phase 1 -> Phase 2 -> Phase 3) ---
  workerPc,            \* [Workers -> {"idle", "claimed"}]
  workerLeaseBatch,    \* [Workers -> {"none", "b1", "b2"}]
  workerLeaseEpoch,    \* [Workers -> 0..MaxLeaseEpoch]
  workerPaidDone,      \* [Workers -> SUBSET Weavers]
  workerFailedSnap,    \* [Workers -> SUBSET Weavers]
  \* --- Ghost flag recording commit under voided or superseded lease ---
  staleLeaseViolation  \* BOOLEAN

vars == <<
  now, nextBatchNum, activeBatch, lockOwner, batchStatus, voidedBatches,
  confirmingAt, leaseOwner, leaseOwnerEpoch, leaseEpoch, leaseExpiresAt,
  itemStatus, pkgStatus, pkgSettledBatch, payableBal,
  payoutLedger, payoutPostCount, payoutDebit, payoutBankCredit,
  ledgerDebitTotal, ledgerCreditTotal,
  workerPc, workerLeaseBatch, workerLeaseEpoch, workerPaidDone, workerFailedSnap,
  staleLeaseViolation
>>

InitPayable(w) == IF w = "w1" THEN 2 ELSE 1
TotalPayable == 3
BatchForNum(n) == IF n = 1 THEN "b1" ELSE "b2"
SumPair(f) == f["w1"] + f["w2"]

HasActiveLease ==
  leaseOwner # "none" /\ leaseExpiresAt > now

IsStaleConfirming ==
  batchStatus = "confirming" /\ ~HasActiveLease /\ confirmingAt >= 0 /\ (now - confirmingAt >= LeaseTTL)

HasValidLeaseFence(a) ==
  /\ activeBatch = workerLeaseBatch[a]
  /\ batchStatus = "confirming"
  /\ leaseOwnerEpoch = workerLeaseEpoch[a]

Init ==
  /\ now = 0
  /\ nextBatchNum = 1
  /\ activeBatch = "none"
  /\ lockOwner = "none"
  /\ batchStatus = "none"
  /\ voidedBatches = {}
  /\ confirmingAt = -1
  /\ leaseOwner = "none"
  /\ leaseOwnerEpoch = 0
  /\ leaseEpoch = 0
  /\ leaseExpiresAt = -1
  /\ itemStatus = [w \in Weavers |-> "absent"]
  /\ pkgStatus = [w \in Weavers |-> "settled_ready"]
  /\ pkgSettledBatch = [w \in Weavers |-> "none"]
  /\ payableBal = [w \in Weavers |-> InitPayable(w)]
  /\ payoutLedger = [p \in Batches \X Weavers |-> 0]
  /\ payoutPostCount = [w \in Weavers |-> 0]
  /\ payoutDebit = [w \in Weavers |-> 0]
  /\ payoutBankCredit = 0
  /\ ledgerDebitTotal = TotalPayable
  /\ ledgerCreditTotal = TotalPayable
  /\ workerPc = [a \in Workers |-> "idle"]
  /\ workerLeaseBatch = [a \in Workers |-> "none"]
  /\ workerLeaseEpoch = [a \in Workers |-> 0]
  /\ workerPaidDone = [a \in Workers |-> {}]
  /\ workerFailedSnap = [a \in Workers |-> {}]
  /\ staleLeaseViolation = FALSE

TypeOK ==
  /\ now \in 0..MaxTime
  /\ nextBatchNum \in 1..3
  /\ activeBatch \in {"none", "b1", "b2"}
  /\ lockOwner \in {"none", "b1", "b2"}
  /\ batchStatus \in {"none", "exported", "confirming", "paid", "voided"}
  /\ voidedBatches \subseteq Batches
  /\ confirmingAt \in -1..MaxTime
  /\ leaseOwner \in {"none", "a1", "a2"}
  /\ leaseOwnerEpoch \in 0..MaxLeaseEpoch
  /\ leaseEpoch \in 0..MaxLeaseEpoch
  /\ leaseExpiresAt \in -1..(MaxTime + LeaseTTL)
  /\ itemStatus \in [Weavers -> {"absent", "pending", "paid", "failed"}]
  /\ pkgStatus \in [Weavers -> {"settled_ready", "settled"}]
  /\ pkgSettledBatch \in [Weavers -> {"none", "b1", "b2"}]
  /\ payableBal \in [Weavers -> 0..3]
  /\ payoutLedger \in [Batches \X Weavers -> 0..3]
  /\ payoutPostCount \in [Weavers -> 0..3]
  /\ payoutDebit \in [Weavers -> 0..3]
  /\ payoutBankCredit \in 0..6
  /\ ledgerDebitTotal \in 0..9
  /\ ledgerCreditTotal \in 0..9
  /\ workerPc \in [Workers -> {"idle", "claimed"}]
  /\ workerLeaseBatch \in [Workers -> {"none", "b1", "b2"}]
  /\ workerLeaseEpoch \in [Workers -> 0..MaxLeaseEpoch]
  /\ workerPaidDone \in [Workers -> SUBSET Weavers]
  /\ workerFailedSnap \in [Workers -> SUBSET Weavers]
  /\ staleLeaseViolation \in BOOLEAN

\* createSettlementBatchAndExportBankCsv (supplyAndPayout.ts:352-474)
CreateBatch ==
  /\ lockOwner = "none"
  /\ nextBatchNum \in {1, 2}
  /\ \E w \in Weavers : payableBal[w] > 0
  /\ LET b == BatchForNum(nextBatchNum) IN
     /\ activeBatch' = b
     /\ lockOwner' = b
     /\ nextBatchNum' = nextBatchNum + 1
     /\ batchStatus' = "exported"
     /\ confirmingAt' = -1
     /\ leaseOwner' = "none"
     /\ leaseOwnerEpoch' = 0
     /\ leaseExpiresAt' = -1
     /\ itemStatus' = [w \in Weavers |-> IF payableBal[w] > 0 THEN "pending" ELSE "absent"]
  /\ UNCHANGED <<now, voidedBatches, leaseEpoch, pkgStatus, pkgSettledBatch, payableBal,
                 payoutLedger, payoutPostCount, payoutDebit, payoutBankCredit,
                 ledgerDebitTotal, ledgerCreditTotal,
                 workerPc, workerLeaseBatch, workerLeaseEpoch, workerPaidDone, workerFailedSnap,
                 staleLeaseViolation>>

\* confirmSettlementBatchPaid Phase 1 (supplyAndPayout.ts:528-557)
ClaimConfirmLease(a, failSet) ==
  /\ workerPc[a] = "idle"
  /\ batchStatus \in {"exported", "confirming"}
  /\ leaseEpoch < MaxLeaseEpoch
  /\ failSet \subseteq {w \in Weavers : itemStatus[w] \in {"pending", "failed"}}
  /\ IF batchStatus = "exported" THEN
       /\ confirmingAt' = now
     ELSE
       /\ ~HasActiveLease
       /\ \A w \in Weavers : itemStatus[w] = "failed" => w \in failSet
       /\ IF G_BlockBounceAfterPayout THEN
            \A w \in failSet :
              itemStatus[w] # "failed" => (itemStatus[w] # "paid" /\ payoutLedger[activeBatch, w] = 0)
          ELSE
            \A w \in failSet : itemStatus[w] # "paid"
       /\ UNCHANGED confirmingAt
  /\ LET nextItems == [w \in Weavers |->
           IF w \in failSet /\ itemStatus[w] = "pending" THEN "failed" ELSE itemStatus[w]]
         nextEpoch == leaseEpoch + 1
     IN
     /\ itemStatus' = nextItems
     /\ batchStatus' = "confirming"
     /\ leaseOwner' = a
     /\ leaseOwnerEpoch' = nextEpoch
     /\ leaseEpoch' = nextEpoch
     /\ leaseExpiresAt' = now + LeaseTTL
     /\ workerPc' = [workerPc EXCEPT ![a] = "claimed"]
     /\ workerLeaseBatch' = [workerLeaseBatch EXCEPT ![a] = activeBatch]
     /\ workerLeaseEpoch' = [workerLeaseEpoch EXCEPT ![a] = nextEpoch]
     /\ workerPaidDone' = [workerPaidDone EXCEPT ![a] = {}]
     /\ workerFailedSnap' = [workerFailedSnap EXCEPT ![a] = {w \in Weavers : nextItems[w] = "failed"}]
  /\ UNCHANGED <<now, nextBatchNum, activeBatch, lockOwner, voidedBatches,
                 pkgStatus, pkgSettledBatch, payableBal,
                 payoutLedger, payoutPostCount, payoutDebit, payoutBankCredit,
                 ledgerDebitTotal, ledgerCreditTotal, staleLeaseViolation>>

\* confirmSettlementBatchPaid Phase 2 per-item tx (supplyAndPayout.ts:563-624; ledger.ts:43-152)
WorkerProcessPayee(a, w) ==
  /\ workerPc[a] = "claimed"
  /\ itemStatus[w] \in {"pending", "paid"}
  /\ w \notin workerPaidDone[a]
  /\ w \notin workerFailedSnap[a]
  /\ IF G_LeaseCheckOnWorkerCommit THEN HasValidLeaseFence(a) ELSE TRUE
  /\ LET targetBatch == workerLeaseBatch[a]
         amt == InitPayable(w)
         alreadyPosted == payoutLedger[targetBatch, w] > 0
         doPost == (~alreadyPosted) \/ (~G_IdempotentPayoutKey)
         balCredit == IF G_BalancedPayoutEntry THEN amt ELSE 0
     IN
     /\ staleLeaseViolation' = (staleLeaseViolation \/ ~HasValidLeaseFence(a))
     /\ workerPaidDone' = [workerPaidDone EXCEPT ![a] = workerPaidDone[a] \cup {w}]
     /\ IF doPost /\ payableBal[w] >= 0 THEN
          /\ payoutLedger' = [payoutLedger EXCEPT ![<<targetBatch, w>>] = amt]
          /\ payoutPostCount' = [payoutPostCount EXCEPT ![w] = IF @ < 3 THEN @ + 1 ELSE @]
          /\ payoutDebit' = [payoutDebit EXCEPT ![w] = IF @ + amt <= 3 THEN @ + amt ELSE 3]
          /\ payableBal' = [payableBal EXCEPT ![w] = IF @ >= amt THEN @ - amt ELSE 0]
          /\ payoutBankCredit' = IF payoutBankCredit + balCredit <= 6 THEN payoutBankCredit + balCredit ELSE 6
          /\ ledgerDebitTotal' = IF ledgerDebitTotal + amt <= 9 THEN ledgerDebitTotal + amt ELSE 9
          /\ ledgerCreditTotal' = IF ledgerCreditTotal + balCredit <= 9 THEN ledgerCreditTotal + balCredit ELSE 9
          /\ pkgStatus' = [pkgStatus EXCEPT ![w] = "settled"]
          /\ pkgSettledBatch' = [pkgSettledBatch EXCEPT ![w] = targetBatch]
        ELSE
          UNCHANGED <<payoutLedger, payoutPostCount, payoutDebit, payableBal,
                      payoutBankCredit, ledgerDebitTotal, ledgerCreditTotal,
                      pkgStatus, pkgSettledBatch>>
  /\ UNCHANGED <<now, nextBatchNum, activeBatch, lockOwner, batchStatus, voidedBatches,
                 confirmingAt, leaseOwner, leaseOwnerEpoch, leaseEpoch, leaseExpiresAt,
                 itemStatus, workerPc, workerLeaseBatch, workerLeaseEpoch, workerFailedSnap>>

\* confirmSettlementBatchPaid Phase 3 finalize & lock release (supplyAndPayout.ts:625-631)
WorkerCommitBatch(a) ==
  /\ workerPc[a] = "claimed"
  /\ \A w \in Weavers :
       itemStatus[w] = "absent" \/ w \in workerPaidDone[a] \/ w \in workerFailedSnap[a]
  /\ IF G_LeaseCheckOnWorkerCommit THEN HasValidLeaseFence(a) ELSE TRUE
  /\ staleLeaseViolation' = (staleLeaseViolation \/ ~HasValidLeaseFence(a))
  /\ itemStatus' = [w \in Weavers |->
       IF w \in workerPaidDone[a] THEN "paid"
       ELSE IF w \in workerFailedSnap[a] THEN "failed"
       ELSE itemStatus[w]]
  /\ batchStatus' = "paid"
  /\ lockOwner' = "none"
  /\ leaseOwner' = "none"
  /\ leaseOwnerEpoch' = 0
  /\ leaseExpiresAt' = -1
  /\ workerPc' = [workerPc EXCEPT ![a] = "idle"]
  /\ workerLeaseBatch' = [workerLeaseBatch EXCEPT ![a] = "none"]
  /\ workerLeaseEpoch' = [workerLeaseEpoch EXCEPT ![a] = 0]
  /\ workerPaidDone' = [workerPaidDone EXCEPT ![a] = {}]
  /\ workerFailedSnap' = [workerFailedSnap EXCEPT ![a] = {}]
  /\ UNCHANGED <<now, nextBatchNum, activeBatch, voidedBatches, confirmingAt, leaseEpoch,
                 pkgStatus, pkgSettledBatch, payableBal,
                 payoutLedger, payoutPostCount, payoutDebit, payoutBankCredit,
                 ledgerDebitTotal, ledgerCreditTotal>>

\* Transient failure/crash releases own lease via CAS guard (supplyAndPayout.ts:633-643)
WorkerCrashReleaseLease(a) ==
  /\ workerPc[a] = "claimed"
  /\ leaseEpoch < MaxLeaseEpoch
  /\ IF batchStatus = "confirming" /\ leaseOwnerEpoch = workerLeaseEpoch[a] THEN
       /\ leaseOwner' = "none"
       /\ leaseOwnerEpoch' = 0
       /\ leaseExpiresAt' = -1
     ELSE
       UNCHANGED <<leaseOwner, leaseOwnerEpoch, leaseExpiresAt>>
  /\ workerPc' = [workerPc EXCEPT ![a] = "idle"]
  /\ workerLeaseBatch' = [workerLeaseBatch EXCEPT ![a] = "none"]
  /\ workerLeaseEpoch' = [workerLeaseEpoch EXCEPT ![a] = 0]
  /\ workerPaidDone' = [workerPaidDone EXCEPT ![a] = {}]
  /\ workerFailedSnap' = [workerFailedSnap EXCEPT ![a] = {}]
  /\ UNCHANGED <<now, nextBatchNum, activeBatch, lockOwner, batchStatus, voidedBatches,
                 confirmingAt, leaseEpoch, pkgStatus, pkgSettledBatch, payableBal,
                 itemStatus, payoutLedger, payoutPostCount, payoutDebit, payoutBankCredit,
                 ledgerDebitTotal, ledgerCreditTotal, staleLeaseViolation>>

\* Stale worker receives CAS_CONFLICT after lease takeover or batch void (lines 567,627)
WorkerStaleReject(a) ==
  /\ workerPc[a] = "claimed"
  /\ ~HasValidLeaseFence(a)
  /\ workerPc' = [workerPc EXCEPT ![a] = "idle"]
  /\ workerLeaseBatch' = [workerLeaseBatch EXCEPT ![a] = "none"]
  /\ workerLeaseEpoch' = [workerLeaseEpoch EXCEPT ![a] = 0]
  /\ workerPaidDone' = [workerPaidDone EXCEPT ![a] = {}]
  /\ workerFailedSnap' = [workerFailedSnap EXCEPT ![a] = {}]
  /\ UNCHANGED <<now, nextBatchNum, activeBatch, lockOwner, batchStatus, voidedBatches,
                 confirmingAt, leaseOwner, leaseOwnerEpoch, leaseEpoch, leaseExpiresAt,
                 itemStatus, pkgStatus, pkgSettledBatch, payableBal,
                 payoutLedger, payoutPostCount, payoutDebit, payoutBankCredit,
                 ledgerDebitTotal, ledgerCreditTotal, staleLeaseViolation>>

\* voidSettlementBatch (supplyAndPayout.ts:499-519)
VoidBatch ==
  /\ batchStatus \in {"exported", "confirming"}
  /\ (batchStatus = "exported" \/ IsStaleConfirming)
  /\ \A w \in Weavers : itemStatus[w] # "paid"
  /\ \A w \in Weavers : payoutLedger[activeBatch, w] = 0
  /\ batchStatus' = "voided"
  /\ voidedBatches' = voidedBatches \cup {activeBatch}
  /\ lockOwner' = "none"
  /\ leaseOwner' = "none"
  /\ leaseOwnerEpoch' = 0
  /\ leaseExpiresAt' = -1
  /\ UNCHANGED <<now, nextBatchNum, activeBatch, confirmingAt, leaseEpoch,
                 itemStatus, pkgStatus, pkgSettledBatch, payableBal,
                 payoutLedger, payoutPostCount, payoutDebit, payoutBankCredit,
                 ledgerDebitTotal, ledgerCreditTotal,
                 workerPc, workerLeaseBatch, workerLeaseEpoch, workerPaidDone, workerFailedSnap,
                 staleLeaseViolation>>

\* Bounded clock progression only while a confirming timer is pending
TickClock ==
  /\ batchStatus = "confirming"
  /\ now < MaxTime
  /\ (now < leaseExpiresAt \/ (confirmingAt >= 0 /\ now < confirmingAt + LeaseTTL))
  /\ now' = now + 1
  /\ UNCHANGED <<nextBatchNum, activeBatch, lockOwner, batchStatus, voidedBatches,
                 confirmingAt, leaseOwner, leaseOwnerEpoch, leaseEpoch, leaseExpiresAt,
                 itemStatus, pkgStatus, pkgSettledBatch, payableBal,
                 payoutLedger, payoutPostCount, payoutDebit, payoutBankCredit,
                 ledgerDebitTotal, ledgerCreditTotal,
                 workerPc, workerLeaseBatch, workerLeaseEpoch, workerPaidDone, workerFailedSnap,
                 staleLeaseViolation>>

\* Terminal stutter so TLC keeps CHECK_DEADLOCK TRUE while catching mid-flow deadlocks
Done ==
  /\ lockOwner = "none"
  /\ batchStatus \in {"paid", "voided"}
  /\ \A a \in Workers : workerPc[a] = "idle"
  /\ (nextBatchNum = 3 \/ \A w \in Weavers : payableBal[w] = 0)
  /\ UNCHANGED vars

Next ==
  \/ CreateBatch
  \/ \E a \in Workers, failSet \in SUBSET Weavers : ClaimConfirmLease(a, failSet)
  \/ \E a \in Workers, w \in Weavers : WorkerProcessPayee(a, w)
  \/ \E a \in Workers : WorkerCommitBatch(a)
  \/ \E a \in Workers : WorkerCrashReleaseLease(a)
  \/ \E a \in Workers : WorkerStaleReject(a)
  \/ VoidBatch
  \/ TickClock
  \/ Done

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Safety Invariants
\* ---------------------------------------------------------------------------

\* Law 1: double-entry debits equal credits and weaver snapshot equals ledger replay
DoubleEntryLedgerBalanced ==
  /\ ledgerDebitTotal = ledgerCreditTotal
  /\ ledgerDebitTotal = TotalPayable + payoutBankCredit
  /\ payoutBankCredit = SumPair(payoutDebit)
  /\ \A w \in Weavers :
       /\ payoutDebit[w] = payoutLedger["b1", w] + payoutLedger["b2", w]
       /\ payableBal[w] >= 0
       /\ payableBal[w] = InitPayable(w) - payoutDebit[w]

\* Zero duplicate payout posting per weaver/package across all batches
NoDuplicatePayoutPerPackage ==
  /\ \A w \in Weavers :
       /\ payoutPostCount[w] <= 1
       /\ Cardinality({b \in Batches : payoutLedger[b, w] > 0}) <= 1
       /\ (pkgStatus[w] = "settled") <=> (payoutPostCount[w] = 1)
       /\ payoutPostCount[w] = 1 =>
            (pkgSettledBatch[w] # "none" /\ payoutLedger[pkgSettledBatch[w], w] = InitPayable(w))

\* No write under voided batch or superseded lease; single active batch lock parity
NoSupersededLeaseOrVoidedConfirm ==
  /\ ~staleLeaseViolation
  /\ \A b \in voidedBatches : \A w \in Weavers : payoutLedger[b, w] = 0
  /\ (batchStatus \in {"exported", "confirming"}) <=> (lockOwner = activeBatch /\ activeBatch # "none")
  /\ (batchStatus \in {"none", "paid", "voided"}) => (lockOwner = "none")

\* Partial bounce leaves unpaid weaver obligation and package eligibility fully intact
PartialBouncePreservesUnpaidObligation ==
  \A w \in Weavers :
    (itemStatus[w] = "failed" /\ batchStatus \in {"confirming", "paid"}) =>
      (payoutLedger[activeBatch, w] = 0 /\ payableBal[w] = InitPayable(w) /\ pkgStatus[w] = "settled_ready")

=============================================================================
