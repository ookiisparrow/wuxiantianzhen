# Autopilot banner, risk-pause probe, stop, and dispatch_ready

Verifies the workstation-attached banner (`#dispatchCard`), risk-pause probe-before-resume flow (`#wsRiskPausedAlert`), stop-with-autopilot-pause (`#btnWsStopNow`), and scheduled `confirm_once` ready card (`dispatch_ready` -> `data-wave="dispatch_all"`).

## Key selectors

- `#dispatchCard`: top autopilot status banner on `data-tab="inbox"`.
- `#btnWsStopNow`: stop button shown while `wsSnapshot.running` is true, labeled `停止（会暂停自动）`.
- `#wsRiskPausedAlert`: risk-paused alert banner showing badge `已暂停` and a single recovery button `button[data-ws-action="resume-risk-pause"]`.
- `.task-cards-stack button[data-wave="dispatch_all"]`: `确认发出` primary button on a `dispatch_ready` exception card (scoped under `.task-cards-stack` because `#dispatchCard` also renders a `现在发件` button with `data-wave="dispatch_all"`).

## Gotchas

- `control-wxtz.mjs launch` only starts `scripts/dev-server.ts` (cloud API + admin UI), not a workstation server. To exercise `#dispatchCard` live controls without touching real Doudian or a running `:3881` daemon, attach an isolated `createWorkstationServer` with a mock transport on an ephemeral port and rewrite `127.0.0.1:3881` to that port in `ego-browser` (the same pattern as `scripts/sim/run-plan-c-chaos-ui.ts`).
