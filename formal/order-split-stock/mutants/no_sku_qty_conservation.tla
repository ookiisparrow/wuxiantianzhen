-------------------- MODULE no_sku_qty_conservation --------------------
EXTENDS OrderSplitStock

\* Mutant: partial refund split creates cancelled_made (qty = 1) while leaving survivingQty = 2
PartialRefundSplitC2Mutant ==
  /\ ~partialRefundSplit
  /\ survivingStatus = "ready_to_ship"
  /\ shipStatus = "pickup_scheduled"
  /\ shipTrack = "T1"
  /\ splitStatus' = "cancelled_made"
  /\ splitQty' = 1
  /\ partialRefundSplit' = TRUE
  /\ survivingStatus' = "manual_hold"
  /\ shipStatus' = "cancelled"
  /\ shipTrack' = "NONE"
  /\ voidedTracks' = voidedTracks \cup {"T1"}
  /\ UNCHANGED <<parentImported, c2Poisoned, c1PkgState, c2PkgState,
                 survivingQty, csvCaptured, csvRowTrack,
                 available, reserved, sold, orderState>>

MutantNext == Next \/ PartialRefundSplitC2Mutant
MutantSpec == Init /\ [][MutantNext]_vars

=============================================================================
