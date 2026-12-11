# Autopilot banner, risk-pause probe, stop, and dispatch_ready

Verifies the workstation-attached banner (`#dispatchCard`), risk-pause probe-before-resume flow (`#wsRiskPausedAlert`), stop-with-autopilot-pause (`#btnWsStopNow`), and scheduled `confirm_once` ready card (`dispatch_ready` -> `data-wave="dispatch_all"`).

## Key selectors

- `#dispatchCard`: top autopilot status banner on `data-tab="inbox"`.
- `#btnWsStopNow`: stop button shown while `wsSnapshot.running` is true, labeled `停止（会暂停自动）`.
- `#wsRiskPausedAlert`: risk-paused alert banner showing badge `已暂停` and a single recovery button `button[data-ws-action="resume-risk-pause"]`.
- `.task-cards-stack button[data-wave="dispatch_all"]`: `确认发出` primary button on a `dispatch_ready` exception card (scoped under `.task-cards-stack` because `#dispatchCard` also renders a `现在发件` button with `data-wave="dispatch_all"`).
- `.task-cards-stack button[data-ws-confirm-weaver]`: `确认发出` button on an `awaiting_confirm` exception card (sends `POST /api/workstation/dispatch` with `singleWeaverId`, `mode: "confirm_once"`, `humanConfirmed: true`).
- `.task-cards-stack button[data-ws-freight-weaver]`: `按 ¥X 放行发出` button on a `freight_over_limit` exception card (always sends `mode: "confirm_once"`, `humanConfirmed: true`, `overrideMaxFreightFen` from `data-ws-freight-fen`, and only resolves the card when `dispatchedWeavers > 0 && blockedExceptions === 0`).
- `.task-cards-stack button[data-ws-wal-resolve]`: `我已在抖店核实未发出，解除锁定` button on a `dispatch_wal_stuck` exception card (opens `#confirmModal`, then `POST /api/workstation/dispatch-wal/resolve` with `{ weaverId }`).
- `#coolingModal button[data-release-cooling]`: `立即放行派单` button in the cooling queue modal (`#coolingModal`, opened via `button[data-open-cooling]`), invoking `admin.releaseCoolingPackage`.

## Gotchas

- `control-wxtz.mjs launch` only starts `scripts/dev-server.ts` (cloud API + admin UI), not a workstation server. To exercise `#dispatchCard` and exception card controls without touching real Doudian or a running `:3881` daemon:
  1. For real workstation HTTP/WAL/instance-lock checks, launch `packages/workstation/src/server.ts` with isolated `WXTZ_STATE_PATH`, `WXTZ_DISPATCH_WAL_PATH`, ephemeral `WXTZ_WORKSTATION_PORT`, and `WXTZ_DISABLE_CAFFEINATE=1`.
  2. For admin UI card rendering and click payload checks in `ego-browser`, either attach the isolated workstation and rewrite `127.0.0.1:3881` (the `scripts/sim/run-plan-c-chaos-ui.ts` pattern) or import `/src/f3b3Core.js` + `/src/f3b3Views.js` in `page.evaluate` to populate `STATE.wsSnapshot.exceptions`, intercept `127.0.0.1:3881` fetches, and inspect recorded payloads.
