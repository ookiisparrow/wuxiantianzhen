-------------------- MODULE no_void_payout_guard --------------------
EXTENDS PayoutSettlement

\* Mutant: voidSettlementBatch skips hasPayoutLedgerEntryTx check (supplyAndPayout.ts:510)
VoidBatchMutant ==
  /\ batchStatus \in {"exported", "confirming"}
  /\ (batchStatus = "exported" \/ IsStaleConfirming)
  /\ \A w \in Weavers : itemStatus[w] # "paid"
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

MutantNext == Next \/ VoidBatchMutant
MutantSpec == Init /\ [][MutantNext]_vars

=============================================================================
