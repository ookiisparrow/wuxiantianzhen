# Health check, DLQ, watchdog, and analytics

Verifies cloud health diagnostics, dead-letter queue (DLQ) archival, workstation heartbeat monitoring, the 5-minute watchdog cron, and style sales/rework analytics under `data-tab="settings"` -> `data-settings-sec="more"`.

## Sub-features

- **System health & heartbeat**: `system.health` (public endpoint probe), `admin.systemHealthCheck` (`#cfgHealthCard`, `#btnRefreshHealth`), `admin.workstationHeartbeat` (updates `workstationHeartbeat` freshness checked by `#btnEnvCapsule` and `#envRescueBanner`), and `cron.fiveMinuteWatchdog`.
- **Dead-letter queue (DLQ)**: `admin.listDeadLetters` (`limit: 30` in console loader) and `admin.resolveDeadLetter` (`button[data-resolve-dlq]`, sends `{ id, note: "admin_console_resolved" }`).
- **Analytics summary**: `admin.getAnalyticsSummary` hydrating `STATE.analytics` (`styleMetrics` sales/rework cards in `data-settings-sec="more"`, `excessStock.totalQty` KPI card in `data-settings-sec="money"`).

## How to get to it (user POV)

- Click `button[data-tab="settings"]` -> `button[data-settings-sec="more"]` (or open `#btnHelperStatus` -> `#selfCheckModal` -> click `button[data-jump-health]`) to view `#cfgHealthCard`, style metrics, and DLQ rows.

## Driving it with ego-browser and control-wxtz

- **UI check**: Click `button[data-tab="settings"]`, click `button[data-settings-sec="more"]`, click `#btnRefreshHealth`, and verify `#cfgHealthCard` updates with ledger balance + heartbeat status and any open DLQ row exposes `button[data-resolve-dlq]`.
- **CLI & DB proof**: Run `control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.systemHealthCheck`, `--action admin.listDeadLetters --payload '{"limit":30}'`, `--action admin.getAnalyticsSummary`, and `--role internal --action cron.fiveMinuteWatchdog`. When testing heartbeat staleness, post `admin.workstationHeartbeat` and re-check `admin.systemHealthCheck.checks.workstationHeartbeat`.

## Gotchas

- `admin.resolveDeadLetter` archives the DLQ item and reloads `loadSystemHealth`; it does not replay the failed operation automatically.
- Top-nav no longer exposes an `analytics` tab; style metrics and `#cfgHealthCard` live under `settings` -> `data-settings-sec="more"`.
