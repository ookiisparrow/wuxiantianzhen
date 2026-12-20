# Distributed Cron Lease x 5-Min Watchdog TLA+ Model

Formal TLA+ model covering two concurrent `dispatchTick` workers contending on `cronJob_dispatchTick` / `dispatchTickLock` (atomic CAS acquire, 3-minute TTL expiry, stale lease steal, owner-token fencing on release, mid-tick crash) interleaved with the 5-minute watchdog (`runScheduledCronCatchupWatchdog`: active-lease skip, 5-minute failure backoff, expired-lease recovery, 3-failure exhaustion escalation alert).

- **Run**: `./scripts/with-node.sh node scripts/formal/check-cron-lease-watchdog.mjs`
- **Statechart**: `./scripts/with-node.sh node formal/cron-lease-watchdog/view.mjs --check` (`--write` to regenerate [statechart.mmd](statechart.mmd))
- **Full guide, covered files, bounds, and sync steps**: [.agents/skills/verify-cron-lease-watchdog-formal/SKILL.md](../../.agents/skills/verify-cron-lease-watchdog-formal/SKILL.md)
- **Model**: [CronLeaseWatchdog.tla](CronLeaseWatchdog.tla)
- **Configs**: [CronLeaseWatchdog.cfg](CronLeaseWatchdog.cfg) (main model, all 7 invariants must PASS), [mutants/](mutants/) (5 mutants; each must FAIL on its target invariant)
