# wuxiantianzhen Business-Flow Verification Map

Maintained stage-by-stage verification map for the real end-to-end business lifecycle of `wuxiantianzhen`. Read this index before driving the stack, then follow the matching stage recipe in order (or execute the entire chain via `control-bizflow.ts run-mainline`).

This skill **complements** [verify-wxtz](../../verify-wxtz/SKILL.md) (which covers individual Admin UI surfaces and all 133 cloud actions) by proving cross-service handoffs across **Local Doudian Digital Twin**, **Cloud `wxtz-api` + Admin Web Console**, and the **Workstation (`ego_cdp`)**.

## Baseline preconditions

- Launch the isolated 3-service stack with `control-bizflow.ts launch --run-id <RUN_ID>`.
- Scratch state lives under `/tmp/wxtz-bizflow-<RUN_ID>/` with ephemeral ports (`127.0.0.1`), `WXTZ_SIM_ONLY=1`, and `WXTZ_DOUDIAN_ORIGIN=http://127.0.0.1:<twinPort>`.
- Run `control-bizflow.ts doctor --run-id <RUN_ID>` and require `"ok": true`, matching `gitHead`, `loopbackTwin: true`, and valid Admin JWT auth.
- Never drive `:3880`, `:3881`, a `verify-wxtz` instance, or production Doudian from this skill.
- Always open Admin Web Console with `?wsPort=<workstation.port>` and pin `localStorage.setItem("wxtz_admin_db_mode_v1", "local")` on that origin.

## Driving conventions

- Drive stages in lifecycle order (`01` -> `02` -> `03` -> `04` -> `05`) because each stage consumes the persisted output of the previous stage.
- Prefer stable DOM IDs, `data-*` attributes, and cloud action names over coordinates or tab order.
- Run cloud/workstation/twin/clock commands via `./scripts/with-node.sh node .agents/skills/verify-wxtz-bizflow/scripts/control-bizflow.ts <subcommand> --run-id <RUN_ID>`.
- Run `cleanup --run-id <RUN_ID>` after every run (pass or fail). Cleanup removes processes and `/tmp/wxtz-bizflow-<RUN_ID>/`, never `.verify-artifacts/bizflow-<RUN_ID>/`.

## Proof and skip reporting

- Capture the action and the resulting persisted state (screenshot + toast/response + `db-snapshot.json` + service logs).
- Financial stages (`04` and `05`) require `inspect --ledger-audit` reporting `unbalancedEntryIds: []`, `accountDrifts: []`, `negativeWalletCount: 0`, and `totalDebitFen === totalCreditFen`.
- Report any skipped Mini-Program DevTools UI step explicitly (e.g., if `mp-weaver` was driven via `wxtz-api` role `mp-weaver` instead of `wechatide`); never claim simulator WebView coverage without running `npm run verify:e2e` or `npm run verify:mp`.
- Every step that cannot be proven locally is explicitly tracked in [06-simulation-vs-real-store-boundaries.md](./06-simulation-vs-real-store-boundaries.md).

## Feature entry contract

Each stage file uses the four H2 sections in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with control-bizflow and ego-browser`, and `Gotchas`.

## Business-Flow Stages

1. [01. Doudian ingest and dispatch](./01-doudian-ingest-and-dispatch.md): Digital Twin order creation -> Admin/Workstation live pull (`sync_all`) -> cloud order/package creation -> `cron.dispatchTick` -> `offered`.
2. [02. Weaver accept, 2-photo submit, and blind QC](./02-weaver-accept-submit-and-blind-qc.md): `weaver.respondOffer` (`making`) -> `weaver.submitFinishedWork` (`photo_review`) -> staff `reviewer.*` blind redaction & negative guards -> `awaiting_seal`.
3. [03. Bag seal, workstation online-ship, and refund cancel-pickup](./03-seal-workstation-ship-and-cancel.md): `weaver.sealAndSubmit` (`ready_to_ship`) -> Admin/Workstation `dispatch_all` -> waybill readback (`pickup_scheduled`) -> weaver waybill barcode check (`weaver.reportTrackingNo`) + unpicked refund auto-cancel (`cancel_online_send` -> `cancelled_made`).
4. [04. Pickup scan and immediate yarn pool accrual](./04-pickup-yarn-accrual.md): Digital Twin parcel pickup (`collectTime` non-empty) + shipping bill -> Admin/Workstation `reconcile` -> `shipped` -> immediate `accrue_yarn:<pkgId>` (`LIAB_YARN_POOL` + `yarnPoolBalanceFen`), while `payableBalanceFen` stays `0`.
5. [05. 7-day craft fee accrual and 14-day bank payout](./05-settle-7d-and-bank-payout-14d.md): Manual sign confirmation (`signed`, `settleEligibleAt = signedAt + 7d`) -> weaver bank card binding -> `+8d` `cron.dailySettleAndReconcile` (`settled_ready`, `accrue:<pkgId>`) -> `+14d` bank CSV export (`#btnExportBankPayout`) & remittance (`#settlementModal` `#btnSettleConfirm`) -> `settled` + 0-diff ledger audit.
6. [06. Local simulation vs. real-store first-wave manual watch](./06-simulation-vs-real-store-boundaries.md): Explicit split of simulation-only operations vs. mandatory real-store `confirm_once` first-wave manual checks and pre-release stop line.
