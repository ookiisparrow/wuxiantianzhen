# Autopilot banner, risk-pause probe, stop, and 15 exception cards

Verifies the workstation-attached banner (`#dispatchCard`), risk-pause probe-before-resume flow (`#wsRiskPausedAlert`), stop-with-autopilot-pause (`#btnWsStopNow`), and all 15 `WorkstationExceptionCard["kind"]` cards from `packages/workstation/src/engine/autopilotTypes.ts`.

## Sub-features

- **Banner & risk-pause controls**: `#dispatchCard` (`data-tab="inbox"`), `#btnWsStopNow` (`停止（会暂停自动）`), `#wsRiskPausedAlert` (`已暂停`, `button[data-ws-action="resume-risk-pause"]` posting `{ humanConfirmed: true }` to `/api/workstation/risk-pause/probe`), and `button[data-ws-action="toggle-auto"]`.
- **Exception card actions (exact 15 `WorkstationExceptionCard["kind"]` values)**:
  1. `auth_expired` — `button[data-ws-action="resume-risk-pause"]` + `data-resolve-ws-exc`.
  2. `captcha` — `button[data-ws-action="resume-risk-pause"]` + `data-resolve-ws-exc`.
  3. `making_refund_alert` — `button[data-open-aftersales]`, optional `button[data-ws-lookup-order]`, + `data-resolve-ws-exc`.
  4. `dispatch_blocked` — with `weaverId`: `button[data-ws-retry-weaver]` + `button[data-open-weaver-drawer]`; on `reconciling`: `button[data-wave="reconcile"]`; on `sync_orders`/hotfolder: `button[data-ws-action="scan-hotfolder"]`; otherwise `button[data-settings-sec="weaver"]` (+ `data-resolve-ws-exc`).
  5. `dispatch_ready` — in `confirm_once`/`full_auto`: `.task-cards-stack button[data-confirm-ready-wave="1"][data-wave="dispatch_all"]` (sends `POST /api/workstation/dispatch` with `mode: "confirm_once"`, `humanConfirmed: true`; leaves `collision_high_risk` orders `awaiting_confirm`); in `assist_fill`: renders prefill-only `button[data-wave="dispatch_all"]` (`只填单预填`) without `data-confirm-ready-wave="1"`, and `handleConfirmReadyWave`/`handleWsConfirmWeaver` refuse auto-submit (+ `data-resolve-ws-exc`).
  6. `awaiting_confirm` — `.task-cards-stack button[data-ws-confirm-weaver]` (sends `POST /api/workstation/dispatch` with `singleWeaverId`, `mode: "confirm_once"`, `humanConfirmed: true`) + `data-resolve-ws-exc`.
  7. `freight_over_limit` — with `weaverId` & `suggestedFreightFen > 0`: `.task-cards-stack button[data-ws-freight-weaver]` (`data-ws-freight-fen`, sends `overrideMaxFreightFen`); otherwise `button[data-settings-sec="auto"]` (+ `data-resolve-ws-exc`).
  8. `dispatch_wal_stuck` — `.task-cards-stack button[data-ws-wal-resolve]` (the only kind omitting `data-resolve-ws-exc`; opens `#confirmModal` -> `POST /api/workstation/dispatch-wal/resolve` with `{ weaverId, checkpointKey?, orderIds? }`, requiring `checkpointKey` or non-empty `orderIds` unless `weaverId === "wal_corrupt"`).
  9. `daily_slot_exhausted` — reconcile slot: `button[data-wave="reconcile"]`; dispatch slot: `button[data-wave="dispatch_all"]` (+ `data-resolve-ws-exc`).
  10. `browser_disconnected` — uses `default:` actions (`button[data-ws-run-selfcheck="full"]` + `button[data-tab="csv"]` + `data-resolve-ws-exc`).
  11. `restart_storm` — uses `default:` actions (`button[data-ws-run-selfcheck="full"]` + `button[data-tab="csv"]` + `data-resolve-ws-exc`).
  12. `stock_mismatch` — `button[data-open-safestock]` + `button[data-ws-download-xlsx="stock"]` + `data-resolve-ws-exc`.
  13. `listing_fallback` — `button[data-ws-download-xlsx="product"]` (`data-ws-sku`) + `button[data-tab="product"]` + `data-resolve-ws-exc`.
  14. `tax_redline` — `button[data-settings-sec="more"]` + `button[data-settings-sec="money"]` + `data-resolve-ws-exc`.
  15. `system_error` — `button[data-ws-run-selfcheck="full"]` + `button[data-tab="csv"]` + `data-resolve-ws-exc`; when `/死信|队列/` matches or `wsSnapshot.queue` has `dead_letter > 0` / `breakerState !== "closed"`, also renders `#btnWsResumeQueue` (`button[data-ws-action="resume-queue"]`, `"恢复队列 / 重试失败任务"`, calling `POST /api/workstation/queue/resume` with `{ includeDeadLetter: true }` and resolving `data-ws-exc-id`).
- **Cooling, hold & pickup strips**: `#coolingModal button[data-release-cooling]` (`admin.releaseCoolingPackage`), `button[data-hold-pkg]` (`admin.holdPackage` via `#confirmModal`), `button[data-release-hold-pkg]` (`admin.releaseManualHold`), `button[data-reassign-hold-pkg]` (`admin.reassignManualHold`), `#scheduledPickupStrip button[data-reset-cancelled-pickup]` (`admin.resetCancelledDouyinPickup` via `#confirmModal`), plus cloud reship sync (`admin.recordAutoReship`, `admin.recordAutoReshipCancelOnly`, `admin.getCopilotStateSnapshot`, `admin.workstationHeartbeat`).
- **Schedule & cloud alert webhook**: `data-tab="settings"` -> `data-settings-sec="auto"` renders `#wsAutoScheduleCard` (`#cfgWsPrimaryCarrier`, `#cfgWsFallbackCarrier`, `#cfgWsMaxFreightYuan`, `#cfgWsReconcileTime`, `#cfgWsMorningDispatchTime`, `#cfgWsDispatchTime`, `#btnSaveWsAutoCfg` — disabled offline) and a sibling `.grouped-list` below it with `button[data-ws-bool="enableAutoStockCruise"]`, `button[data-ws-bool="alertWebhookEnabled"]`, `#cloudAlertWebhookStatus`, `#inpWsAlertWebhook`, `#btnSaveAlertWebhook`, `#btnTestAlertWebhook` (disabled offline), and conditional `#btnClearAlertWebhook` (`admin.setAlertWebhook`).

## How to get to it (user POV)

- Land on `.desktop-nav-seg button[data-tab="inbox"]` to inspect `#dispatchCard`, open `#coolingModal` via `button[data-open-cooling]` (visible once cooling orders exist), or trigger any card in `.task-cards-stack`.
- Switch to `.desktop-nav-seg button[data-tab="settings"]` -> `button[data-settings-sec="auto"]` for `#wsAutoScheduleCard` and `#cloudAlertWebhookStatus`.

## Driving it with ego-browser and control-wxtz

- Start an isolated workstation alongside `dev-server`: run `control-wxtz.mjs workstation start --run-id <RUN_ID>` and confirm `control-wxtz.mjs doctor --run-id <RUN_ID> --check-workstation` reports `ok: true` (`GET /health` + `GET /api/workstation/status`). Attach the browser via `?wsPort=<wsMeta.port>` and apply `wsMeta.token` in **设置 → 本机与表格** (`#inpWorkstationToken` + `#btnSaveWorkstationToken`).
- Scope `dispatch_ready` clicks under `.task-cards-stack button[data-wave="dispatch_all"]` because `#dispatchCard` also renders a `data-wave="dispatch_all"` button.
- Verify offline-editable webhook sync: `#btnClearAlertWebhook` is absent on fresh seed until `#inpWsAlertWebhook` + `#btnSaveAlertWebhook` saves a URL (while `#btnTestAlertWebhook` and `#btnSaveWsAutoCfg` stay disabled offline); verify persistence via `admin.getSettingsSnapshot` / `admin.setAlertWebhook`, then clear via `#btnClearAlertWebhook`.
- For automated 15-card UI assertions without touching Doudian or host `:3881`, dynamically import the ESM modules inside `page.evaluate` (`const { STATE } = await import("/src/f3b3Core.js"); const { renderAll } = await import("/src/f3b3Views.js");`), set `STATE.wsOnline = true`, populate `STATE.wsSnapshot.running`, `STATE.wsSnapshot.riskPaused`, and `STATE.wsSnapshot.exceptions`, then call `renderAll()`.

## Gotchas

- Only the 15 exception kinds listed above exist in `WorkstationExceptionCard["kind"]`; auto-reship flows through `admin.recordAutoReship` / `admin.recordAutoReshipCancelOnly` and engine `sourcePhase: "auto_reship"`, while address-sync todos render as inbox tasks rather than workstation exception cards.
- Baseline seed has `0` `confirming` cooling orders and `0` `pickup_scheduled` shipments, so `button[data-open-cooling]` and `#scheduledPickupStrip` appear only after committing a non-`skipCoolingOff` Douyin order or importing an un-picked tracking row.
- `control-wxtz.mjs launch` alone only starts `scripts/dev-server.ts`; call `control-wxtz.mjs workstation start` (or `npm run verify:e2e`) when testing live workstation attachment.
