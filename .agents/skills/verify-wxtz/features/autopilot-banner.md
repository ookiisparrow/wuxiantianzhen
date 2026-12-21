# Autopilot banner, risk-pause probe, stop, and 15 exception cards

Verifies the workstation-attached banner (`#dispatchCard`), risk-pause probe-before-resume flow (`#wsRiskPausedAlert`), stop-with-autopilot-pause (`#btnWsStopNow`), and all 15 `WorkstationExceptionCard["kind"]` cards from `packages/workstation/src/engine/autopilotTypes.ts`.

## Sub-features

- **Banner & risk-pause controls**: `#dispatchCard` (`data-tab="inbox"`), `#btnWsStopNow` (`停止（会暂停自动）`), `#wsRiskPausedAlert` (`已暂停`, `button[data-ws-action="resume-risk-pause"]` posting `{ humanConfirmed: true }` to `/api/workstation/risk-pause/probe`), and `button[data-ws-action="toggle-auto"]`.
- **Exception card actions (exact 15 `WorkstationExceptionCard["kind"]` values)**:
  1. `auth_expired` — `button[data-ws-action="resume-risk-pause"]` + `data-resolve-ws-exc`.
  2. `captcha` — `button[data-ws-action="resume-risk-pause"]` + `data-resolve-ws-exc`.
  3. `making_refund_alert` — `button[data-open-aftersales]`, optional `button[data-ws-lookup-order]`, + `data-resolve-ws-exc`.
  4. `dispatch_blocked` — with `weaverId`: `button[data-ws-retry-weaver]` + `button[data-open-weaver-drawer]`; on `reconciling`: `button[data-wave="reconcile"]`; on `sync_orders`/hotfolder: `button[data-ws-action="scan-hotfolder"]`; otherwise `button[data-settings-sec="weaver"]` (+ `data-resolve-ws-exc`).
  5. `dispatch_ready` — in `confirm_once`/`full_auto`: `.task-cards-stack button[data-confirm-ready-wave="1"][data-wave="dispatch_all"]` (sends `POST /api/workstation/dispatch` with `mode: "confirm_once"`, `humanConfirmed: true`; leaves `collision_high_risk` orders `awaiting_confirm`); in `assist_fill`: renders prefill-only `button[data-wave="dispatch_all"]` (`只填单预填`) without `data-confirm-ready-wave="1"`, and `handleConfirmReadyWave`/`handleWsConfirmWeaver` refuse auto-submit.
  6. `awaiting_confirm` — `.task-cards-stack button[data-ws-confirm-weaver]` (sends `POST /api/workstation/dispatch` with `singleWeaverId`, `mode: "confirm_once"`, `humanConfirmed: true`).
  7. `freight_over_limit` — with `weaverId` & `suggestedFreightFen > 0`: `.task-cards-stack button[data-ws-freight-weaver]` (`data-ws-freight-fen`, sends `overrideMaxFreightFen`); otherwise `button[data-settings-sec="auto"]` (+ `data-resolve-ws-exc`).
  8. `dispatch_wal_stuck` — `.task-cards-stack button[data-ws-wal-resolve]` (opens `#confirmModal` -> `POST /api/workstation/dispatch-wal/resolve` with `{ weaverId, checkpointKey?, orderIds? }`).
  9. `daily_slot_exhausted` — reconcile slot: `button[data-wave="reconcile"]`; dispatch slot: `button[data-wave="dispatch_all"]` (+ `data-resolve-ws-exc`).
  10. `browser_disconnected` — uses `default:` actions (`button[data-ws-run-selfcheck="full"]` + `button[data-tab="csv"]` + `data-resolve-ws-exc`).
  11. `restart_storm` — uses `default:` actions (`button[data-ws-run-selfcheck="full"]` + `button[data-tab="csv"]` + `data-resolve-ws-exc`).
  12. `stock_mismatch` — `button[data-open-safestock]` + `button[data-ws-download-xlsx="stock"]` + `data-resolve-ws-exc`.
  13. `listing_fallback` — `button[data-ws-download-xlsx="product"]` (`data-ws-sku`) + `button[data-tab="product"]` + `data-resolve-ws-exc`.
  14. `tax_redline` — `button[data-settings-sec="more"]` + `button[data-settings-sec="money"]` + `data-resolve-ws-exc`.
  15. `system_error` — `button[data-ws-run-selfcheck="full"]` + `button[data-tab="csv"]` + `data-resolve-ws-exc`; when `/死信|队列/` matches or `wsSnapshot.queue` has `dead_letter > 0` / `breakerState !== "closed"`, also renders `#btnWsResumeQueue` (`button[data-ws-action="resume-queue"]`, `"恢复队列 / 重试失败任务"`, calling `POST /api/workstation/queue/resume` with `{ includeDeadLetter: true }` and resolving `data-ws-exc-id`).
- **Cooling, hold & pickup strips**: `#coolingModal button[data-release-cooling]` (`admin.releaseCoolingPackage`), `button[data-hold-pkg]` (`admin.holdPackage`), `button[data-release-hold-pkg]` (`admin.releaseManualHold`), `button[data-reassign-hold-pkg]` (`admin.reassignManualHold`), `#scheduledPickupStrip button[data-reset-cancelled-pickup]` (`admin.resetCancelledDouyinPickup`), plus cloud reship sync (`admin.recordAutoReship`, `admin.recordAutoReshipCancelOnly`, `admin.getCopilotStateSnapshot`, `admin.workstationHeartbeat`).
- **Schedule & cloud alert webhook**: `#wsAutoScheduleCard` on `data-tab="settings"` (`data-settings-sec="auto"`): `#cfgWsPrimaryCarrier`, `#cfgWsFallbackCarrier`, `#cfgWsMaxFreightYuan`, `#cfgWsReconcileTime`, `#cfgWsMorningDispatchTime`, `#cfgWsDispatchTime`, `#btnSaveWsAutoCfg`, `button[data-ws-bool="enableAutoStockCruise"]`, and `#cloudAlertWebhookStatus` (`admin.setAlertWebhook` via `#inpWsAlertWebhook`, `#btnSaveAlertWebhook`, `#btnClearAlertWebhook`, `button[data-ws-bool="alertWebhookEnabled"]`).

## How to get to it (user POV)

- Land on `button[data-tab="inbox"]` to inspect `#dispatchCard`, open `#coolingModal` via `button[data-open-cooling]`, or trigger any card in `.task-cards-stack`.
- Switch to `button[data-tab="settings"]` -> `button[data-settings-sec="auto"]` for `#wsAutoScheduleCard` and `#cloudAlertWebhookStatus`.

## Driving it with ego-browser and control-wxtz

- Start an isolated workstation alongside `dev-server`: run `control-wxtz.mjs workstation start --run-id <RUN_ID>` and confirm `control-wxtz.mjs doctor --run-id <RUN_ID> --check-workstation` reports `ok: true` (`GET /health` + `GET /api/workstation/status`).
- Scope `dispatch_ready` clicks under `.task-cards-stack button[data-wave="dispatch_all"]` because `#dispatchCard` also renders a `data-wave="dispatch_all"` button.
- Verify offline-editable webhook sync (`#inpWsAlertWebhook`, `#btnSaveAlertWebhook`, `#btnClearAlertWebhook` enabled while `#btnTestAlertWebhook` stays disabled offline) and cloud persistence via `admin.getSettingsSnapshot` / `admin.setAlertWebhook`.
- For automated UI card assertions without touching Doudian or `:3881`, populate `STATE.wsSnapshot.exceptions` in `page.evaluate` (or attach the isolated workstation and intercept `127.0.0.1:3881` fetches).

## Gotchas

- Only the 15 exception kinds listed above exist in `WorkstationExceptionCard["kind"]`; auto-reship flows through `admin.recordAutoReship` / `admin.recordAutoReshipCancelOnly` and engine `sourcePhase: "auto_reship"`, while address-sync todos render as inbox tasks rather than workstation exception cards.
- `control-wxtz.mjs launch` alone only starts `scripts/dev-server.ts`; call `control-wxtz.mjs workstation start` (or `npm run verify:e2e`) when testing live workstation attachment.
