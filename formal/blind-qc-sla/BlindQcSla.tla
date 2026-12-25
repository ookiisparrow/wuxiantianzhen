----------------------------- MODULE BlindQcSla -----------------------------
(*
 * Formal model of blind finished-photo QC review, self-review isolation,
 * review SLA escalation (never auto-approve), photo-review CAS locking,
 * and concurrent package cancellation vs approval:
 *   - packages/cloud/src/services/fulfillment/photoReviewOps.ts
 *   - packages/cloud/src/services/fulfillment.ts
 *   - packages/cloud/src/services/fulfillment/keptStock.ts
 *   - packages/cloud/src/kit/orderLifecycle.ts
 *
 * One TLA+ action = one indivisible database transaction/CAS step, pre-tx read,
 * or discrete SLA clock tick. Single package assigned to weaver "w1".
 * Reviewer "r_self" is bound to "w1" (isSelfReview = TRUE); "r1" and "r2" are
 * independent active reviewers racing on the same photo review.
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Reviewers,                    \* {"r_self", "r1", "r2"}
  SelfReviewers,                \* {"r_self"}
  Verdicts,                     \* {"exquisite", "pass", "reject"}
  MaxVersion,                   \* 6
  \* --- Guard flags (all TRUE in BlindQcSla.cfg; flipped FALSE in mutants) ---
  G_BlockSelfReview,            \* photoReviewOps.ts:45-46,71 (isSelfReview check)
  G_SlaAlertOnlyNeverAutoApprove, \* photoReviewOps.ts:269-282 (alert only, keep pending)
  G_PhotoReviewCas,             \* photoReviewOps.ts:233,296 (mustTransitionDoc CAS)
  G_BlockCancelledPkgApproval   \* photoReviewOps.ts:166-172 & status.ts:20

VARIABLES
  \* --- Order package state (assigned to weaver "w1") ---
  pkgStatus,          \* {"making", "photo_review", "awaiting_seal", "ready_to_ship", "cancelled_full", "cancelled_made"}
  aftersaleFreeze,    \* BOOLEAN (active aftersale freeze blocks submit/seal)
  pendingStockQc,     \* BOOLEAN (cancelled_made awaiting kept-stock QC approval)
  restocked,          \* BOOLEAN (kept-stock restocked after QC approval)
  everCancelled,      \* BOOLEAN (ghost: TRUE once pkg enters cancelled_full/cancelled_made)
  \* --- Photo review state ---
  revStatus,          \* {"none", "pending", "needs_admin", "approved", "rejected", "archived_skip"}
  revVersion,         \* 0..MaxVersion
  revDuplicateFlag,   \* BOOLEAN
  revVoteCount,       \* 0..2
  revFinalBy,         \* {"none", "r_self", "r1", "r2", "admin", "system_sla_auto", "system_pkg_cancelled", "system_skip_archive"}
  \* --- SLA clock & idempotent escalation ---
  clock,              \* 0..1 (0 = within SLA, 1 = overdue)
  slaAlerted,         \* BOOLEAN (photoReviews.slaAlertedAt)
  slaAlertCount,      \* 0..2 (alert tickets / system alerts emitted)
  slaAutoApproved,    \* BOOLEAN (ghost: TRUE if sweep auto-approved)
  sysClosedCancelled, \* BOOLEAN (TRUE if review closed due to cancelled package)
  \* --- Admin arbitration actor (pre-tx load -> tx commit) ---
  adminPc,            \* {"idle", "loaded", "done"}
  adminSnapVer,       \* 0..MaxVersion
  adminDecided,       \* BOOLEAN
  \* --- Concurrent reviewer actors (pre-tx load -> tx commit) ---
  revPc,              \* [Reviewers -> {"idle", "loaded", "done"}]
  revSnapVer,         \* [Reviewers -> 0..MaxVersion]
  revHasDecisionDoc,  \* [Reviewers -> BOOLEAN] (deterministic reviewDecisionId)
  revTotal,           \* [Reviewers -> 0..2]
  revExquisite,       \* [Reviewers -> 0..2]
  revPass,            \* [Reviewers -> 0..2]
  revReject           \* [Reviewers -> 0..2]

vars == <<
  pkgStatus, aftersaleFreeze, pendingStockQc, restocked, everCancelled,
  revStatus, revVersion, revDuplicateFlag, revVoteCount, revFinalBy,
  clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
  adminPc, adminSnapVer, adminDecided,
  revPc, revSnapVer, revHasDecisionDoc, revTotal, revExquisite, revPass, revReject
>>

CountTrue(f) == Cardinality({r \in Reviewers : f[r]})
SumReviewers(f) == f["r_self"] + f["r1"] + f["r2"]
TotalDecisions == CountTrue(revHasDecisionDoc) + (IF adminDecided THEN 1 ELSE 0)
NextVer == IF revVersion < MaxVersion THEN revVersion + 1 ELSE revVersion
IsCancelled(st) == st \in {"cancelled_full", "cancelled_made"}
CancelledNonKeptPkg == IsCancelled(pkgStatus) /\ ~(pkgStatus = "cancelled_made" /\ pendingStockQc)
ActiveReview == revStatus \in {"pending", "needs_admin"}

Init ==
  /\ pkgStatus = "making"
  /\ aftersaleFreeze = FALSE
  /\ pendingStockQc = FALSE
  /\ restocked = FALSE
  /\ everCancelled = FALSE
  /\ revStatus = "none"
  /\ revVersion = 0
  /\ revDuplicateFlag = FALSE
  /\ revVoteCount = 0
  /\ revFinalBy = "none"
  /\ clock = 0
  /\ slaAlerted = FALSE
  /\ slaAlertCount = 0
  /\ slaAutoApproved = FALSE
  /\ sysClosedCancelled = FALSE
  /\ adminPc = "idle"
  /\ adminSnapVer = 0
  /\ adminDecided = FALSE
  /\ revPc = [r \in Reviewers |-> "idle"]
  /\ revSnapVer = [r \in Reviewers |-> 0]
  /\ revHasDecisionDoc = [r \in Reviewers |-> FALSE]
  /\ revTotal = [r \in Reviewers |-> 0]
  /\ revExquisite = [r \in Reviewers |-> 0]
  /\ revPass = [r \in Reviewers |-> 0]
  /\ revReject = [r \in Reviewers |-> 0]

TypeOK ==
  /\ pkgStatus \in {"making", "photo_review", "awaiting_seal", "ready_to_ship", "cancelled_full", "cancelled_made"}
  /\ aftersaleFreeze \in BOOLEAN
  /\ pendingStockQc \in BOOLEAN
  /\ restocked \in BOOLEAN
  /\ everCancelled \in BOOLEAN
  /\ revStatus \in {"none", "pending", "needs_admin", "approved", "rejected", "archived_skip"}
  /\ revVersion \in 0..MaxVersion
  /\ revDuplicateFlag \in BOOLEAN
  /\ revVoteCount \in 0..2
  /\ revFinalBy \in {"none", "r_self", "r1", "r2", "admin", "system_sla_auto", "system_pkg_cancelled", "system_skip_archive"}
  /\ clock \in 0..1
  /\ slaAlerted \in BOOLEAN
  /\ slaAlertCount \in 0..2
  /\ slaAutoApproved \in BOOLEAN
  /\ sysClosedCancelled \in BOOLEAN
  /\ adminPc \in {"idle", "loaded", "done"}
  /\ adminSnapVer \in 0..MaxVersion
  /\ adminDecided \in BOOLEAN
  /\ revPc \in [Reviewers -> {"idle", "loaded", "done"}]
  /\ revSnapVer \in [Reviewers -> 0..MaxVersion]
  /\ revHasDecisionDoc \in [Reviewers -> BOOLEAN]
  /\ revTotal \in [Reviewers -> 0..2]
  /\ revExquisite \in [Reviewers -> 0..2]
  /\ revPass \in [Reviewers -> 0..2]
  /\ revReject \in [Reviewers -> 0..2]

\* submitFinishedWork non-skip path (fulfillment.ts:197-213)
SubmitFinishedWork(dupFlag) ==
  /\ pkgStatus = "making"
  /\ ~aftersaleFreeze
  /\ revStatus = "none"
  /\ pkgStatus' = "photo_review"
  /\ revStatus' = IF dupFlag THEN "needs_admin" ELSE "pending"
  /\ revVersion' = 1
  /\ revDuplicateFlag' = dupFlag
  /\ UNCHANGED <<aftersaleFreeze, pendingStockQc, restocked, everCancelled,
                 revVoteCount, revFinalBy, clock, slaAlerted, slaAlertCount,
                 slaAutoApproved, sysClosedCancelled, adminPc, adminSnapVer,
                 adminDecided, revPc, revSnapVer, revHasDecisionDoc,
                 revTotal, revExquisite, revPass, revReject>>

\* submitFinishedWork skip-review path (fulfillment.ts:177-196)
SubmitFinishedWorkSkip ==
  /\ pkgStatus = "making"
  /\ ~aftersaleFreeze
  /\ revStatus = "none"
  /\ pkgStatus' = "awaiting_seal"
  /\ revStatus' = "archived_skip"
  /\ revVersion' = 1
  /\ revFinalBy' = "system_skip_archive"
  /\ UNCHANGED <<aftersaleFreeze, pendingStockQc, restocked, everCancelled,
                 revDuplicateFlag, revVoteCount, clock, slaAlerted, slaAlertCount,
                 slaAutoApproved, sysClosedCancelled, adminPc, adminSnapVer,
                 adminDecided, revPc, revSnapVer, revHasDecisionDoc,
                 revTotal, revExquisite, revPass, revReject>>

\* submitKeptStockQcWork (fulfillment.ts:176, keptStock.ts:7-40)
SubmitKeptStockQc(dupFlag, skip) ==
  /\ pkgStatus = "cancelled_made"
  /\ pendingStockQc
  /\ revStatus = "none"
  /\ ~(dupFlag /\ skip)
  /\ revVersion' = 1
  /\ revDuplicateFlag' = dupFlag
  /\ IF skip THEN
       /\ revStatus' = "archived_skip"
       /\ revFinalBy' = "system_skip_archive"
       /\ pendingStockQc' = FALSE
       /\ restocked' = TRUE
     ELSE
       /\ revStatus' = IF dupFlag THEN "needs_admin" ELSE "pending"
       /\ UNCHANGED <<revFinalBy, pendingStockQc, restocked>>
  /\ UNCHANGED <<pkgStatus, aftersaleFreeze, everCancelled, revVoteCount,
                 clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminPc, adminSnapVer, adminDecided, revPc, revSnapVer,
                 revHasDecisionDoc, revTotal, revExquisite, revPass, revReject>>

\* sealAndSubmitShipment (fulfillment.ts:87-127, 216-227)
SealAndSubmitShipment ==
  /\ pkgStatus = "awaiting_seal"
  /\ ~aftersaleFreeze
  /\ pkgStatus' = "ready_to_ship"
  /\ UNCHANGED <<aftersaleFreeze, pendingStockQc, restocked, everCancelled,
                 revStatus, revVersion, revDuplicateFlag, revVoteCount, revFinalBy,
                 clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminPc, adminSnapVer, adminDecided, revPc, revSnapVer,
                 revHasDecisionDoc, revTotal, revExquisite, revPass, revReject>>

\* Buyer refund request activates aftersale freeze (blocks submit/seal)
RequestAftersaleFreeze ==
  /\ pkgStatus \in {"making", "photo_review", "awaiting_seal"}
  /\ ~aftersaleFreeze
  /\ aftersaleFreeze' = TRUE
  /\ UNCHANGED <<pkgStatus, pendingStockQc, restocked, everCancelled,
                 revStatus, revVersion, revDuplicateFlag, revVoteCount, revFinalBy,
                 clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminPc, adminSnapVer, adminDecided, revPc, revSnapVer,
                 revHasDecisionDoc, revTotal, revExquisite, revPass, revReject>>

\* Package cancellation (douyinCsv.ts:617-637, buyerMall/helpers.ts:272-278,
\* fulfillment.ts:532-565). closeOpenRev = FALSE models a race/unclosed review
\* so TLC verifies dispatchReviewOutcomeTx and sweepPhotoReviewSla guards.
CancelPackage(target, needQc, closeOpenRev) ==
  /\ ( \/ (pkgStatus = "making" /\ target \in {"cancelled_full", "cancelled_made"})
       \/ (pkgStatus \in {"photo_review", "awaiting_seal"} /\ target = "cancelled_made")
     )
  /\ (target = "cancelled_full" => ~needQc)
  /\ (pkgStatus = "awaiting_seal" => ~needQc)
  /\ (closeOpenRev => ActiveReview)
  /\ (~closeOpenRev /\ ActiveReview => pkgStatus = "photo_review")
  /\ pkgStatus' = target
  /\ aftersaleFreeze' = FALSE
  /\ everCancelled' = TRUE
  /\ pendingStockQc' = needQc
  /\ IF closeOpenRev THEN
       /\ revStatus' = "rejected"
       /\ revVersion' = NextVer
       /\ revFinalBy' = "system_pkg_cancelled"
       /\ sysClosedCancelled' = TRUE
     ELSE
       UNCHANGED <<revStatus, revVersion, revFinalBy, sysClosedCancelled>>
  /\ UNCHANGED <<restocked, revDuplicateFlag, revVoteCount, clock, slaAlerted,
                 slaAlertCount, slaAutoApproved, adminPc, adminSnapVer, adminDecided,
                 revPc, revSnapVer, revHasDecisionDoc, revTotal, revExquisite,
                 revPass, revReject>>

\* loadPendingReviewForReviewer (photoReviewOps.ts:36-64, 200)
ReviewerLoad(r) ==
  /\ revPc[r] = "idle"
  /\ revStatus = "pending"
  /\ (IF G_BlockSelfReview THEN r \notin SelfReviewers ELSE TRUE)
  /\ revPc' = [revPc EXCEPT ![r] = "loaded"]
  /\ revSnapVer' = [revSnapVer EXCEPT ![r] = revVersion]
  /\ UNCHANGED <<pkgStatus, aftersaleFreeze, pendingStockQc, restocked, everCancelled,
                 revStatus, revVersion, revDuplicateFlag, revVoteCount, revFinalBy,
                 clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminPc, adminSnapVer, adminDecided, revHasDecisionDoc,
                 revTotal, revExquisite, revPass, revReject>>

\* submitReviewerDecision tx (photoReviewOps.ts: dispatchReviewOutcomeTx blocks cancelled non-kept pkg)
ReviewerCommit(r, verdict) ==
  /\ revPc[r] = "loaded"
  /\ (IF G_PhotoReviewCas THEN (revStatus = "pending" /\ revVersion = revSnapVer[r]) ELSE TRUE)
  /\ (G_BlockCancelledPkgApproval => ~CancelledNonKeptPkg)
  /\ LET approved == verdict # "reject"
         nextRevStatus == IF approved THEN "approved" ELSE "rejected"
     IN
     /\ revStatus' = nextRevStatus
     /\ revVersion' = NextVer
     /\ revVoteCount' = 1
     /\ revFinalBy' = r
     /\ revPc' = [revPc EXCEPT ![r] = "done"]
     /\ revHasDecisionDoc' = [revHasDecisionDoc EXCEPT ![r] = TRUE]
     /\ revTotal' = [revTotal EXCEPT ![r] = IF @ < 2 THEN @ + 1 ELSE 2]
     /\ revExquisite' = [revExquisite EXCEPT ![r] = IF verdict = "exquisite" /\ @ < 2 THEN @ + 1 ELSE @]
     /\ revPass' = [revPass EXCEPT ![r] = IF verdict = "pass" /\ @ < 2 THEN @ + 1 ELSE @]
     /\ revReject' = [revReject EXCEPT ![r] = IF verdict = "reject" /\ @ < 2 THEN @ + 1 ELSE @]
     /\ IF pkgStatus = "cancelled_made" /\ pendingStockQc THEN
          IF approved THEN
            /\ IF G_BlockCancelledPkgApproval THEN
                 /\ pendingStockQc' = FALSE
                 /\ restocked' = TRUE
                 /\ UNCHANGED pkgStatus
               ELSE
                 /\ pkgStatus' = "ready_to_ship"
                 /\ UNCHANGED <<pendingStockQc, restocked>>
          ELSE
            UNCHANGED <<pkgStatus, pendingStockQc, restocked>>
        ELSE IF pkgStatus = "photo_review" THEN
          /\ pkgStatus' = IF approved THEN "awaiting_seal" ELSE "making"
          /\ UNCHANGED <<pendingStockQc, restocked>>
        ELSE IF approved /\ IsCancelled(pkgStatus) /\ ~G_BlockCancelledPkgApproval THEN
          /\ pkgStatus' = "ready_to_ship"
          /\ UNCHANGED <<pendingStockQc, restocked>>
        ELSE
          UNCHANGED <<pkgStatus, pendingStockQc, restocked>>
  /\ UNCHANGED <<aftersaleFreeze, everCancelled, revDuplicateFlag, clock, slaAlerted,
                 slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminPc, adminSnapVer, adminDecided, revSnapVer>>

\* transitionPhotoReviewTx or cancelled-pkg mutex throws CAS_CONFLICT for losing reviewer
ReviewerCasReject(r) ==
  /\ revPc[r] = "loaded"
  /\ (revStatus # "pending" \/ revVersion # revSnapVer[r] \/ (G_BlockCancelledPkgApproval /\ CancelledNonKeptPkg))
  /\ revPc' = [revPc EXCEPT ![r] = IF revStatus = "pending" /\ ~(G_BlockCancelledPkgApproval /\ CancelledNonKeptPkg) THEN "idle" ELSE "done"]
  /\ revSnapVer' = [revSnapVer EXCEPT ![r] = 0]
  /\ UNCHANGED <<pkgStatus, aftersaleFreeze, pendingStockQc, restocked, everCancelled,
                 revStatus, revVersion, revDuplicateFlag, revVoteCount, revFinalBy,
                 clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminPc, adminSnapVer, adminDecided, revHasDecisionDoc,
                 revTotal, revExquisite, revPass, revReject>>

\* adminArbitratePhotoReview pre-tx read (photoReviewOps.ts:289-291;
\* adminConsoleService.ts:91-92 surfaces both needs_admin and pending+slaAlerted)
AdminLoad ==
  /\ adminPc = "idle"
  /\ ActiveReview
  /\ adminPc' = "loaded"
  /\ adminSnapVer' = revVersion
  /\ UNCHANGED <<pkgStatus, aftersaleFreeze, pendingStockQc, restocked, everCancelled,
                 revStatus, revVersion, revDuplicateFlag, revVoteCount, revFinalBy,
                 clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminDecided, revPc, revSnapVer, revHasDecisionDoc,
                 revTotal, revExquisite, revPass, revReject>>

\* adminArbitratePhotoReview tx (approve=TRUE blocked on cancelled non-kept pkg)
AdminCommit(approve) ==
  /\ adminPc = "loaded"
  /\ (IF G_PhotoReviewCas THEN (ActiveReview /\ revVersion = adminSnapVer) ELSE TRUE)
  /\ ((G_BlockCancelledPkgApproval /\ approve) => ~CancelledNonKeptPkg)
  /\ revStatus' = IF approve THEN "approved" ELSE "rejected"
  /\ revVersion' = NextVer
  /\ revFinalBy' = "admin"
  /\ adminPc' = "done"
  /\ adminDecided' = TRUE
  /\ IF pkgStatus = "cancelled_made" /\ pendingStockQc THEN
       IF approve THEN
         IF G_BlockCancelledPkgApproval THEN
           /\ pendingStockQc' = FALSE
           /\ restocked' = TRUE
           /\ UNCHANGED pkgStatus
         ELSE
           /\ pkgStatus' = "ready_to_ship"
           /\ UNCHANGED <<pendingStockQc, restocked>>
       ELSE
         UNCHANGED <<pkgStatus, pendingStockQc, restocked>>
     ELSE IF pkgStatus = "photo_review" THEN
       /\ pkgStatus' = IF approve THEN "awaiting_seal" ELSE "making"
       /\ UNCHANGED <<pendingStockQc, restocked>>
     ELSE IF approve /\ IsCancelled(pkgStatus) /\ ~G_BlockCancelledPkgApproval THEN
       /\ pkgStatus' = "ready_to_ship"
       /\ UNCHANGED <<pendingStockQc, restocked>>
     ELSE
       UNCHANGED <<pkgStatus, pendingStockQc, restocked>>
  /\ UNCHANGED <<aftersaleFreeze, everCancelled, revDuplicateFlag, revVoteCount,
                 clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminSnapVer, revPc, revSnapVer, revHasDecisionDoc,
                 revTotal, revExquisite, revPass, revReject>>

\* Admin loses CAS race or approval blocked by cancelled package
AdminCasReject ==
  /\ adminPc = "loaded"
  /\ (~ActiveReview \/ revVersion # adminSnapVer \/ (G_BlockCancelledPkgApproval /\ CancelledNonKeptPkg))
  /\ adminPc' = IF ActiveReview /\ (~(G_BlockCancelledPkgApproval /\ CancelledNonKeptPkg) \/ revStatus = "needs_admin") THEN "idle" ELSE "done"
  /\ adminSnapVer' = 0
  /\ UNCHANGED <<pkgStatus, aftersaleFreeze, pendingStockQc, restocked, everCancelled,
                 revStatus, revVersion, revDuplicateFlag, revVoteCount, revFinalBy,
                 clock, slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminDecided, revPc, revSnapVer, revHasDecisionDoc,
                 revTotal, revExquisite, revPass, revReject>>

\* SLA deadline elapses while review is still pending
TickSlaClock ==
  /\ revStatus = "pending"
  /\ clock = 0
  /\ clock' = 1
  /\ UNCHANGED <<pkgStatus, aftersaleFreeze, pendingStockQc, restocked, everCancelled,
                 revStatus, revVersion, revDuplicateFlag, revVoteCount, revFinalBy,
                 slaAlerted, slaAlertCount, slaAutoApproved, sysClosedCancelled,
                 adminPc, adminSnapVer, adminDecided, revPc, revSnapVer,
                 revHasDecisionDoc, revTotal, revExquisite, revPass, revReject>>

\* sweepPhotoReviewSla (photoReviewOps.ts:260-285)
SweepPhotoReviewSla ==
  /\ revStatus = "pending"
  /\ clock = 1
  /\ IF pkgStatus = "cancelled_full" \/ (pkgStatus = "cancelled_made" /\ ~pendingStockQc) THEN
       /\ revStatus' = "rejected"
       /\ revVersion' = NextVer
       /\ revFinalBy' = "system_pkg_cancelled"
       /\ sysClosedCancelled' = TRUE
       /\ UNCHANGED <<pkgStatus, pendingStockQc, restocked, slaAlerted, slaAlertCount, slaAutoApproved>>
     ELSE IF G_SlaAlertOnlyNeverAutoApprove THEN
       /\ ~slaAlerted
       /\ slaAlerted' = TRUE
       /\ slaAlertCount' = IF slaAlertCount < 2 THEN slaAlertCount + 1 ELSE 2
       /\ revVersion' = NextVer
       /\ UNCHANGED <<pkgStatus, pendingStockQc, restocked, revStatus, revFinalBy, slaAutoApproved, sysClosedCancelled>>
     ELSE
       /\ revStatus' = "approved"
       /\ revVersion' = NextVer
       /\ revFinalBy' = "system_sla_auto"
       /\ slaAutoApproved' = TRUE
       /\ UNCHANGED <<slaAlerted, slaAlertCount, sysClosedCancelled>>
       /\ IF pkgStatus = "photo_review" THEN
            /\ pkgStatus' = "awaiting_seal"
            /\ UNCHANGED <<pendingStockQc, restocked>>
          ELSE IF pkgStatus = "cancelled_made" /\ pendingStockQc THEN
            /\ pendingStockQc' = FALSE
            /\ restocked' = TRUE
            /\ UNCHANGED pkgStatus
          ELSE
            UNCHANGED <<pkgStatus, pendingStockQc, restocked>>
  /\ UNCHANGED <<aftersaleFreeze, everCancelled, revDuplicateFlag, revVoteCount, clock,
                 adminPc, adminSnapVer, adminDecided, revPc, revSnapVer,
                 revHasDecisionDoc, revTotal, revExquisite, revPass, revReject>>

\* Terminal stutter so TLC keeps CHECK_DEADLOCK TRUE while catching mid-flow deadlocks
Done ==
  /\ \A r \in Reviewers : revPc[r] # "loaded"
  /\ adminPc # "loaded"
  /\ ~ActiveReview
  /\ ( \/ pkgStatus \in {"ready_to_ship", "cancelled_full"}
       \/ (pkgStatus = "cancelled_made" /\ (~pendingStockQc \/ revStatus = "rejected"))
       \/ (pkgStatus = "making" /\ revStatus = "rejected")
       \/ (pkgStatus = "awaiting_seal" /\ aftersaleFreeze)
     )
  /\ UNCHANGED vars

Next ==
  \/ \E dup \in BOOLEAN : SubmitFinishedWork(dup)
  \/ SubmitFinishedWorkSkip
  \/ \E dup, skip \in BOOLEAN : SubmitKeptStockQc(dup, skip)
  \/ SealAndSubmitShipment
  \/ RequestAftersaleFreeze
  \/ \E target \in {"cancelled_full", "cancelled_made"}, needQc, closeRev \in BOOLEAN : CancelPackage(target, needQc, closeRev)
  \/ \E r \in Reviewers : ReviewerLoad(r)
  \/ \E r \in Reviewers, v \in Verdicts : ReviewerCommit(r, v)
  \/ \E r \in Reviewers : ReviewerCasReject(r)
  \/ AdminLoad
  \/ \E approve \in BOOLEAN : AdminCommit(approve)
  \/ AdminCasReject
  \/ TickSlaClock
  \/ SweepPhotoReviewSla
  \/ Done

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Safety Invariants
\* ---------------------------------------------------------------------------

\* Each photo review has at most one terminal decision and reviewer counters match exactly
SingleFinalDecisionPerReview ==
  /\ TotalDecisions <= 1
  /\ revVoteCount = CountTrue(revHasDecisionDoc)
  /\ SumReviewers(revTotal) = CountTrue(revHasDecisionDoc)
  /\ \A r \in Reviewers :
       /\ revTotal[r] = revExquisite[r] + revPass[r] + revReject[r]
       /\ (revTotal[r] = 1) <=> revHasDecisionDoc[r]
  /\ (sysClosedCancelled => TotalDecisions = 0)
  /\ (revStatus \in {"none", "pending", "needs_admin"} => TotalDecisions = 0)

\* A weaver-bound or matching reviewer can never decide their own photo review
NoSelfReviewEverDecides ==
  /\ revFinalBy \notin SelfReviewers
  /\ \A r \in SelfReviewers : ~revHasDecisionDoc[r] /\ revTotal[r] = 0

\* SLA timeout only emits an idempotent alert and keeps the queue open; never auto-approves
SlaTimeoutNeverAutoApproves ==
  /\ ~slaAutoApproved
  /\ revFinalBy # "system_sla_auto"
  /\ slaAlertCount <= 1
  /\ (slaAlerted => slaAlertCount = 1)
  /\ (slaAlerted /\ TotalDecisions = 0 /\ ~sysClosedCancelled => revStatus = "pending")

\* Concurrent approval of a cancelled package never moves it back to awaiting_seal/ready_to_ship
CancelledPackageNeverEntersReadyToShip ==
  /\ (everCancelled => IsCancelled(pkgStatus))
  /\ ~(everCancelled /\ pkgStatus = "ready_to_ship")
  /\ ~(everCancelled /\ pkgStatus = "awaiting_seal")

=============================================================================
