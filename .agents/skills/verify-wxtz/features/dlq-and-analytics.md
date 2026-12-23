# Health check, DLQ, watchdog, and analytics

Verifies cloud health diagnostics, dead-letter queue (DLQ) archival, workstation heartbeat monitoring, the 5-minute watchdog cron, and style sales/rework analytics under `data-tab="settings"` -> `data-settings-sec="more"`.

## Sub-features

- **System health & heartbeat**: `system.health` (public endpoint probe), `admin.systemHealthCheck` (`#cfgHealthCard`, `#btnRefreshHealth`), `admin.workstationHeartbeat` (updates `workstationHeartbeat` freshness checked by `#btnEnvCapsule` and `#envRescueBanner`), and `cron.fiveMinuteWatchdog`.
- **Dead-letter queue (DLQ)**: `admin.listDeadLetters` (`limit: 30` in console loader) and `admin.resolveDeadLetter` (`button[data-resolve-dlq]`, sends `{ id, note: "admin_console_resolved" }`; executes real replay / terminal state verification for `upload_shipping_info`, `alertOutbox` / `admin_alert`, and other actionable scenes, fails closed if replay fails, and clears `alertOutbox.pending` so `cron.fiveMinuteWatchdog` will not resurrect resolved DLQs).
- **Analytics summary**: `admin.getAnalyticsSummary` hydrating `STATE.analytics` (`styleMetrics` sales/rework cards in `data-settings-sec="more"`, `excessStock.totalQty` KPI card in `data-settings-sec="money"`).

## How to get to it (user POV)

- Click `.desktop-nav-seg button[data-tab="settings"]` -> `button[data-settings-sec="more"]` (or open `#btnHelperStatus` -> `#selfCheckModal` -> click `button[data-jump-health]`) to view `#cfgHealthCard`, style metrics, and DLQ rows.

## Driving it with ego-browser and control-wxtz

- **UI check**: Click `.desktop-nav-seg button[data-tab="settings"]`, click `button[data-settings-sec="more"]`, click `#btnRefreshHealth`, and verify `#cfgHealthCard` updates with ledger status (`尚未执行首次日终对账` until `cron.dailySettleAndReconcile` runs) + heartbeat status and any open DLQ row exposes `button[data-resolve-dlq]` (fresh seed has `0` open DLQ items and renders `"当前没有失败积压任务。"`). Click `button[data-resolve-dlq]` to replay/clear the DLQ, then immediately invoke `cron.fiveMinuteWatchdog` and verify `admin.listDeadLetters` does not resurrect the resolved record.
- **CLI & DB proof**: Run `control-wxtz.mjs api --run-id <RUN_ID> --role public --action system.health`, `--role admin --action admin.systemHealthCheck`, `--action admin.listDeadLetters --payload '{"limit":30}'`, `--action admin.getAnalyticsSummary`, and `--role internal --action cron.fiveMinuteWatchdog`. When testing heartbeat staleness, post `admin.workstationHeartbeat` with `{"autopilotEnabled":true}` (default `false` stays `"green"` locally) and re-check `admin.systemHealthCheck` with `--now-ms` >30m later (`data.checks.workstationHeartbeat.status === "red"`).

## Gotchas

- `admin.resolveDeadLetter` runs real replay or terminal-state verification (e.g. resetting and re-pushing WeChat `upload_shipping_info`, re-delivering or clearing `alertOutbox.pending`) and fails closed when replay fails instead of silently marking the DLQ resolved.
- State-watch patrol (`cron.fiveMinuteWatchdog` -> `sweepStaleStates`) also flags `lost_compensated` packages unsettled for > 16 days with an idempotent `stale_lost_compensated` ticket.
- `#btnEnvCapsule` / `#envRescueBanner` `prod_heartbeat_stale` rescue state only activates in `prod` web mode (not `local` dev mode).
- Top-nav no longer exposes an `analytics` tab; style metrics and `#cfgHealthCard` live under `settings` -> `data-settings-sec="more"`.
