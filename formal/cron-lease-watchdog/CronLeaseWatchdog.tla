------------------------- MODULE CronLeaseWatchdog -------------------------
(*
 * Formal model of distributed cron lease (cronJob_dispatchTick / dispatchTickLock)
 * x 5-minute watchdog catchup recovery race:
 *   - packages/cloud/src/services/systemOpsService.ts (runTrackedCronJob:108-159,
 *     runDispatchTickCron:294-306, runScheduledCronCatchupWatchdog:373-429,
 *     runFiveMinuteWatchdog:516-583)
 *   - packages/cloud/src/services/dispatch.ts (acquireDispatchTickLock:84-98,
 *     releaseDispatchTickLock:99-112, dispatchPoolTick:198-216)
 *   - packages/cloud/src/runtime/wxCloudAdapter.ts (insertRaw:358-380,
 *     atomicUpdateRaw:404-433)
 *
 * Units: 1 discrete clock step = 1 minute.
 *   LeaseTTL = 3         (CRON_LEASE_MS = 3 * MINUTE_MS, DISPATCH_TICK_LOCK_TTL_MS = 180_000)
 *   WatchdogInterval = 5 (cron.fiveMinuteWatchdog period and failedAt backoff = 5 * MINUTE_MS)
 *   MaxConsecFails = 3   (consecutiveFailures >= 3 exhaustion threshold)
 *
 * Modeling scope:
 *   - Two concurrent dispatchTick workers (w1, w2) + one 5-minute watchdog (wd).
 *   - Models the lease doc (exists, status, holder token, expiresAt, consecutiveFailures,
 *     failedAt, lastOkAt) with atomic CAS/insert-unique DB operations, worker crash mid-tick,
 *     slow worker delayed release after lease steal, and watchdog skip / backoff / recovery /
 *     exhaustion alert escalation.
 *   - Note: runDispatchTickCron passes opts.now into dispatchPoolTick, so in cron-to-cron
 *     races cronJob_dispatchTick and dispatchTickLock share the same timestamp and 3-min TTL.
 *     Direct admin callers of dispatchPoolTick (bypassing cronJob_dispatchTick) are noted
 *     in SKILL.md as outside this single-lease model.
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxClock,                         \* 5 (covers t=0 active, t=3 TTL expiry, t=5 watchdog)
  LeaseTTL,                         \* 3 minutes
  WatchdogInterval,                 \* 5 minutes
  MaxConsecFails,                   \* 3 consecutive failures
  MaxTokens,                        \* 4 monotonic lease tokens
  \* --- Guard flags (all TRUE in CronLeaseWatchdog.cfg; one FALSE per mutant) ---
  G_CasAcquire,                     \* atomicUpdate/insert uniqueness (systemOpsService.ts:127-133, dispatch.ts:91-96)
  G_FencedRelease,                  \* holderId === leaseId fence (systemOpsService.ts:137, dispatch.ts:105)
  G_WatchdogRespectsActiveLease,    \* skip running unexpired lease (systemOpsService.ts:407, 426)
  G_TtlExpiryReclaim,               \* reclaim lease when expiresAt <= now (systemOpsService.ts:115, dispatch.ts:89)
  G_ExhaustionAlertEscalation       \* emit exhaustion alert when consecFails >= 3 (systemOpsService.ts:410-421)

Workers == {"w1", "w2"}
Actors == {"w1", "w2", "wd"}
Tokens == {"none", "tok1", "tok2", "tok3", "tok4"}

TokenFor(n) ==
  CASE n = 1 -> "tok1"
    [] n = 2 -> "tok2"
    [] n = 3 -> "tok3"
    [] n = 4 -> "tok4"
    [] OTHER -> "none"

VARIABLES
  clock,            \* 0..MaxClock (minutes)
  tokSeq,           \* 0..MaxTokens (next token counter)
  leaseExists,      \* BOOLEAN (config doc created)
  leaseStatus,      \* {"none", "running", "succeeded", "failed"}
  leaseHolder,      \* Tokens
  leaseExp,         \* 0..(MaxClock + LeaseTTL)
  consecFails,      \* 0..MaxConsecFails
  failedAt,         \* -1..MaxClock (-1 means never failed)
  lastOkAt,         \* -1..MaxClock (-1 means never succeeded)
  pc,               \* [Actors -> {"idle", "checked_free", "critical", "releasing", "crashed"}]
  myTok,            \* [Actors -> Tokens]
  myExp,            \* [Actors -> 0..(MaxClock + LeaseTTL)]
  wdOutcome,        \* {"pending", "skipped_active", "skipped_backoff", "recovered", "exhausted_alerted", "exhausted_silent", "swallowed_expired"}
  alertExhausted    \* BOOLEAN

vars == <<
  clock, tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp,
  consecFails, failedAt, lastOkAt, pc, myTok, myExp, wdOutcome, alertExhausted
>>

CanAcquireLease(now) ==
  \/ ~leaseExists
  \/ leaseStatus # "running"
  \/ (G_TtlExpiryReclaim /\ leaseExp <= now)

LeaseActiveUnexpired(now) ==
  leaseExists /\ leaseStatus = "running" /\ leaseExp > now

WorkerCanProceed(w) ==
  pc[w] = "idle" /\ tokSeq < MaxTokens

Init ==
  /\ clock = 0
  /\ tokSeq = 0
  /\ leaseExists = FALSE
  /\ leaseStatus = "none"
  /\ leaseHolder = "none"
  /\ leaseExp = 0
  /\ consecFails = 0
  /\ failedAt = -1
  /\ lastOkAt = -1
  /\ pc = [a \in Actors |-> "idle"]
  /\ myTok = [a \in Actors |-> "none"]
  /\ myExp = [a \in Actors |-> 0]
  /\ wdOutcome = "pending"
  /\ alertExhausted = FALSE

TypeOK ==
  /\ clock \in 0..MaxClock
  /\ tokSeq \in 0..MaxTokens
  /\ leaseExists \in BOOLEAN
  /\ leaseStatus \in {"none", "running", "succeeded", "failed"}
  /\ leaseHolder \in Tokens
  /\ leaseExp \in 0..(MaxClock + LeaseTTL)
  /\ consecFails \in 0..MaxConsecFails
  /\ failedAt \in (-1)..MaxClock
  /\ lastOkAt \in (-1)..MaxClock
  /\ pc \in [Actors -> {"idle", "checked_free", "critical", "releasing", "crashed"}]
  /\ myTok \in [Actors -> Tokens]
  /\ myExp \in [Actors -> 0..(MaxClock + LeaseTTL)]
  /\ wdOutcome \in {"pending", "skipped_active", "skipped_backoff", "recovered", "exhausted_alerted", "exhausted_silent", "swallowed_expired"}
  /\ alertExhausted \in BOOLEAN

\* ---------------------------------------------------------------------------
\* Time progression (key decision points: active, TTL expiry, 5-min watchdog)
\* ---------------------------------------------------------------------------

AdvanceClock ==
  /\ clock < MaxClock
  /\ clock' = IF clock < LeaseTTL THEN LeaseTTL ELSE MaxClock
  /\ UNCHANGED <<tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp,
                 consecFails, failedAt, lastOkAt, pc, myTok, myExp, wdOutcome, alertExhausted>>

\* ---------------------------------------------------------------------------
\* Worker lease acquire (atomic CAS + insert race vs non-CAS overwrite mutant)
\* ---------------------------------------------------------------------------

WorkerCasAcquire(w) ==
  /\ G_CasAcquire
  /\ WorkerCanProceed(w)
  /\ CanAcquireLease(clock)
  /\ LET nextSeq == tokSeq + 1
         tok == TokenFor(nextSeq)
         exp == clock + LeaseTTL
     IN /\ tokSeq' = nextSeq
        /\ leaseExists' = TRUE
        /\ leaseStatus' = "running"
        /\ leaseHolder' = tok
        /\ leaseExp' = exp
        /\ pc' = [pc EXCEPT ![w] = "critical"]
        /\ myTok' = [myTok EXCEPT ![w] = tok]
        /\ myExp' = [myExp EXCEPT ![w] = exp]
  /\ UNCHANGED <<clock, consecFails, failedAt, lastOkAt, wdOutcome, alertExhausted>>

WorkerObserveFreeNoCas(w) ==
  /\ ~G_CasAcquire
  /\ WorkerCanProceed(w)
  /\ CanAcquireLease(clock)
  /\ pc' = [pc EXCEPT ![w] = "checked_free"]
  /\ UNCHANGED <<clock, tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp,
                 consecFails, failedAt, lastOkAt, myTok, myExp, wdOutcome, alertExhausted>>

WorkerBlindWriteNoCas(w) ==
  /\ ~G_CasAcquire
  /\ pc[w] = "checked_free"
  /\ tokSeq < MaxTokens
  /\ LET nextSeq == tokSeq + 1
         tok == TokenFor(nextSeq)
         exp == clock + LeaseTTL
     IN /\ tokSeq' = nextSeq
        /\ leaseExists' = TRUE
        /\ leaseStatus' = "running"
        /\ leaseHolder' = tok
        /\ leaseExp' = exp
        /\ pc' = [pc EXCEPT ![w] = "critical"]
        /\ myTok' = [myTok EXCEPT ![w] = tok]
        /\ myExp' = [myExp EXCEPT ![w] = exp]
  /\ UNCHANGED <<clock, consecFails, failedAt, lastOkAt, wdOutcome, alertExhausted>>

\* ---------------------------------------------------------------------------
\* Worker execution outcomes (succeed, fail, crash mid-tick, delayed stall)
\* ---------------------------------------------------------------------------

WorkerSucceedFinalize(w) ==
  /\ pc[w] = "critical"
  /\ myExp[w] > clock
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ myTok' = [myTok EXCEPT ![w] = "none"]
  /\ myExp' = [myExp EXCEPT ![w] = 0]
  /\ IF (~G_FencedRelease) \/ (leaseExists /\ leaseHolder = myTok[w]) THEN
       /\ leaseStatus' = "succeeded"
       /\ leaseHolder' = "none"
       /\ leaseExp' = 0
       /\ consecFails' = 0
       /\ lastOkAt' = clock
     ELSE
       UNCHANGED <<leaseStatus, leaseHolder, leaseExp, consecFails, lastOkAt>>
  /\ UNCHANGED <<clock, tokSeq, leaseExists, failedAt, wdOutcome, alertExhausted>>

WorkerFailFinalize(w) ==
  /\ pc[w] = "critical"
  /\ myExp[w] > clock
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ myTok' = [myTok EXCEPT ![w] = "none"]
  /\ myExp' = [myExp EXCEPT ![w] = 0]
  /\ IF (~G_FencedRelease) \/ (leaseExists /\ leaseHolder = myTok[w]) THEN
       /\ leaseStatus' = "failed"
       /\ leaseHolder' = "none"
       /\ leaseExp' = 0
       /\ consecFails' = IF consecFails < MaxConsecFails THEN consecFails + 1 ELSE MaxConsecFails
       /\ failedAt' = clock
     ELSE
       UNCHANGED <<leaseStatus, leaseHolder, leaseExp, consecFails, failedAt>>
  /\ UNCHANGED <<clock, tokSeq, leaseExists, lastOkAt, wdOutcome, alertExhausted>>

\* Hard crash (OOM / timeout): lease doc remains "running" until TTL expires
WorkerCrashMidTick(w) ==
  /\ pc[w] = "critical"
  /\ pc' = [pc EXCEPT ![w] = "crashed"]
  /\ myTok' = [myTok EXCEPT ![w] = "none"]
  /\ myExp' = [myExp EXCEPT ![w] = 0]
  /\ UNCHANGED <<clock, tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp,
                 consecFails, failedAt, lastOkAt, wdOutcome, alertExhausted>>

\* Slow worker whose lease expired finishes work and holds a pending stale release
WorkerStallToRelease(w) ==
  /\ pc[w] = "critical"
  /\ myExp[w] <= clock
  /\ pc' = [pc EXCEPT ![w] = "releasing"]
  /\ UNCHANGED <<clock, tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp,
                 consecFails, failedAt, lastOkAt, myTok, myExp, wdOutcome, alertExhausted>>

\* Delayed release runs after lease expiry (fenced by holderId in real code)
WorkerStaleRelease(w) ==
  /\ pc[w] = "releasing"
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ myTok' = [myTok EXCEPT ![w] = "none"]
  /\ myExp' = [myExp EXCEPT ![w] = 0]
  /\ IF (~G_FencedRelease) \/ (leaseExists /\ leaseHolder = myTok[w]) THEN
       /\ leaseStatus' = "succeeded"
       /\ leaseHolder' = "none"
       /\ leaseExp' = 0
       /\ consecFails' = 0
       /\ lastOkAt' = clock
     ELSE
       UNCHANGED <<leaseStatus, leaseHolder, leaseExp, consecFails, lastOkAt>>
  /\ UNCHANGED <<clock, tokSeq, leaseExists, failedAt, wdOutcome, alertExhausted>>

\* ---------------------------------------------------------------------------
\* 5-minute watchdog (systemOpsService.ts:373-429, 516-583)
\* ---------------------------------------------------------------------------

WatchdogSkipActive ==
  /\ clock >= WatchdogInterval
  /\ pc["wd"] = "idle"
  /\ wdOutcome = "pending"
  /\ G_WatchdogRespectsActiveLease
  /\ LeaseActiveUnexpired(clock)
  /\ wdOutcome' = "skipped_active"
  /\ UNCHANGED <<clock, tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp,
                 consecFails, failedAt, lastOkAt, pc, myTok, myExp, alertExhausted>>

WatchdogSkipBackoff ==
  /\ clock >= WatchdogInterval
  /\ pc["wd"] = "idle"
  /\ wdOutcome = "pending"
  /\ leaseExists
  /\ leaseStatus = "failed"
  /\ consecFails < MaxConsecFails
  /\ failedAt >= 0
  /\ clock - failedAt < WatchdogInterval
  /\ wdOutcome' = "skipped_backoff"
  /\ UNCHANGED <<clock, tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp,
                 consecFails, failedAt, lastOkAt, pc, myTok, myExp, alertExhausted>>

WatchdogExhaustedEscalate ==
  /\ clock >= WatchdogInterval
  /\ pc["wd"] = "idle"
  /\ wdOutcome = "pending"
  /\ leaseExists
  /\ leaseStatus # "running" \/ leaseExp <= clock
  /\ consecFails >= MaxConsecFails
  /\ IF G_ExhaustionAlertEscalation THEN
       /\ wdOutcome' = "exhausted_alerted"
       /\ alertExhausted' = TRUE
     ELSE
       /\ wdOutcome' = "exhausted_silent"
       /\ alertExhausted' = FALSE
  /\ UNCHANGED <<clock, tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp,
                 consecFails, failedAt, lastOkAt, pc, myTok, myExp>>

WatchdogCatchupAcquire ==
  /\ clock >= WatchdogInterval
  /\ pc["wd"] = "idle"
  /\ wdOutcome = "pending"
  /\ leaseExists
  /\ consecFails < MaxConsecFails
  /\ (leaseStatus = "running" \/ (leaseStatus = "failed" /\ (failedAt < 0 \/ clock - failedAt >= WatchdogInterval)))
  /\ IF LeaseActiveUnexpired(clock) THEN
       /\ ~G_WatchdogRespectsActiveLease
       /\ pc' = [pc EXCEPT !["wd"] = "critical"]
       /\ myTok' = [myTok EXCEPT !["wd"] = "none"]
       /\ myExp' = [myExp EXCEPT !["wd"] = 0]
       /\ wdOutcome' = "recovered"
       /\ UNCHANGED <<tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp>>
     ELSE IF ~G_TtlExpiryReclaim /\ leaseStatus = "running" /\ leaseExp <= clock THEN
       /\ wdOutcome' = "swallowed_expired"
       /\ UNCHANGED <<tokSeq, leaseExists, leaseStatus, leaseHolder, leaseExp, pc, myTok, myExp>>
     ELSE
       /\ tokSeq < MaxTokens
       /\ LET nextSeq == tokSeq + 1
              tok == TokenFor(nextSeq)
              exp == clock + LeaseTTL
          IN /\ tokSeq' = nextSeq
             /\ leaseExists' = TRUE
             /\ leaseStatus' = "running"
             /\ leaseHolder' = tok
             /\ leaseExp' = exp
             /\ pc' = [pc EXCEPT !["wd"] = "critical"]
             /\ myTok' = [myTok EXCEPT !["wd"] = tok]
             /\ myExp' = [myExp EXCEPT !["wd"] = exp]
             /\ wdOutcome' = "recovered"
  /\ UNCHANGED <<clock, consecFails, failedAt, lastOkAt, alertExhausted>>

WatchdogFinishRecovery ==
  /\ pc["wd"] = "critical"
  /\ pc' = [pc EXCEPT !["wd"] = "idle"]
  /\ myTok' = [myTok EXCEPT !["wd"] = "none"]
  /\ myExp' = [myExp EXCEPT !["wd"] = 0]
  /\ IF myTok["wd"] # "none" /\ ((~G_FencedRelease) \/ (leaseExists /\ leaseHolder = myTok["wd"])) THEN
       /\ leaseStatus' = "succeeded"
       /\ leaseHolder' = "none"
       /\ leaseExp' = 0
       /\ consecFails' = 0
       /\ lastOkAt' = clock
     ELSE
       UNCHANGED <<leaseStatus, leaseHolder, leaseExp, consecFails, lastOkAt>>
  /\ UNCHANGED <<clock, tokSeq, leaseExists, failedAt, wdOutcome, alertExhausted>>

\* Terminal stutter keeps CHECK_DEADLOCK TRUE while catching mid-flow deadlocks
Done ==
  /\ clock = MaxClock
  /\ \A a \in Actors : pc[a] \in {"idle", "crashed"}
  /\ UNCHANGED vars

Next ==
  \/ AdvanceClock
  \/ \E w \in Workers : WorkerCasAcquire(w)
  \/ \E w \in Workers : WorkerObserveFreeNoCas(w)
  \/ \E w \in Workers : WorkerBlindWriteNoCas(w)
  \/ \E w \in Workers : WorkerSucceedFinalize(w)
  \/ \E w \in Workers : WorkerFailFinalize(w)
  \/ \E w \in Workers : WorkerCrashMidTick(w)
  \/ \E w \in Workers : WorkerStallToRelease(w)
  \/ \E w \in Workers : WorkerStaleRelease(w)
  \/ WatchdogSkipActive
  \/ WatchdogSkipBackoff
  \/ WatchdogExhaustedEscalate
  \/ WatchdogCatchupAcquire
  \/ WatchdogFinishRecovery
  \/ Done

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Safety Invariants
\* ---------------------------------------------------------------------------

\* At most one actor executes in the critical section with an unexpired lease
NoDualValidLeaseInCritical ==
  \A a, b \in Actors :
    (a # b /\ pc[a] = "critical" /\ pc[b] = "critical" /\ myExp[a] > clock /\ myExp[b] > clock)
      => FALSE

\* Any actor holding an unexpired lease inside the critical section owns the lock doc
LeaseTokenOwnership ==
  \A a \in Actors :
    (pc[a] = "critical" /\ myExp[a] > clock)
      => (leaseExists /\ leaseHolder = myTok[a] /\ leaseExp = myExp[a] /\ leaseStatus = "running")

\* Watchdog catchup never overlaps a worker holding an unexpired lease
WatchdogNoActiveOverlap ==
  ~(pc["wd"] = "critical" /\ \E w \in Workers : pc[w] = "critical" /\ myExp[w] > clock)

\* Watchdog never silently swallows an expired running lease left by a crashed tick
NoSwallowedExpiredLease ==
  wdOutcome # "swallowed_expired"

\* Reaching MaxConsecFails without recovery must raise the exhaustion alert
ExhaustedFailureAlerts ==
  wdOutcome \in {"exhausted_alerted", "exhausted_silent"} => alertExhausted

\* Running lease metadata stays well-formed (never missing holder or expiry)
RunningLeaseWellFormed ==
  leaseStatus = "running" => (leaseExists /\ leaseHolder # "none" /\ leaseExp > 0)

=============================================================================
