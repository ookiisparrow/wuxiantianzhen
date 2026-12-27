# 04. Pickup Scan and Immediate Yarn Pool Accrual

Verifies that real courier pickup (`collectTime > 0`) reconciled from the Doudian parcel center advances the package from `ready_to_ship` to `shipped`, records platform shipping fee from the shipping bill, and **immediately** accrues the weaver's yarn pool (`LIAB_YARN_POOL` via `accrue_yarn:<pkgId>`) without prematurely accruing craft fee (`LIAB_WEAVER_PAYABLE`).

## Sub-features

- `bf-parcel-pickup-reconcile`: Digital Twin seeds a picked-up parcel (`pickedUp: true`, non-empty `collectTime`) and a `420` Fen shipping bill; Admin UI `#btnManualMenu` -> `button[data-wave="reconcile"]` pulls parcel center & billing rows into Cloud (`admin.importDouyinLogistics` + `admin.reconcileDouyinShippingBills`).
- `bf-immediate-yarn-accrual`: On the `ready_to_ship` -> `shipped` transition (`logisticsSync.ts`), Cloud atomically posts `accrue_yarn:<pkgId>` (`eventType: "yarn_accrue_ship"`, `Dr EXP_MATERIAL_COST 400` / `Cr LIAB_YARN_POOL 400`) and increments `weaverAccounts.yarnPoolBalanceFen` to `400` Fen (for `TZ-SASA-01`).
- `bf-craft-fee-isolation`: Confirms `weaverAccounts.payableBalanceFen` stays `0` at pickup (craft fee is strictly deferred until 7 days after buyer sign).
- `bf-shipping-bill-ledger`: Confirms `ship_fee:<pkgId>` ledger entry records the reconciled `420` Fen shipping charge.

## How to get to it (user POV)

- Operator triggers `#btnManualMenu` -> `button[data-wave="reconcile"]` (or waits for the scheduled daily reconcile wave) after the courier scans the package.
- Weaver immediately sees free yarn pool credit increase in `mp-weaver` so she can claim next week's yarn without advancing cash out of pocket.

## Driving it with control-bizflow and ego-browser

Preconditions:

- Stage 03 completed: `<pkgMainId>` is `ready_to_ship` with bound `<trackMain>` (`shipments.status === "pickup_scheduled"`).

- **Seed picked-up parcel & shipping bill on Digital Twin.** Merge `makeTwinParcel({ orderId: orderMainId, trackingNo: trackMain, pickedUp: true })` and `makeTwinBill({ billId, trackingNo: trackMain, amountFen: 420 })` into Digital Twin (`POST /__chaos/seed`).
- **Run reconcile wave in Admin UI.** Click `#btnManualMenu` -> `#manualMenuPopover button[data-wave="reconcile"]` in `ego-browser`, wait for `#toastText` to include `"包裹与运费对账完成"`, and capture `04-admin-pickup-reconciled.png`.
- **Inspect package & shipment state.** Run `control-bizflow.ts inspect --run-id <RUN_ID> --collection orderPackages --id <pkgMainId>` and confirm `status === "shipped"`. Inspect `shipments` and confirm `status === "in_transit"` and `pickedUpAt > 0`.
- **Inspect ledger & weaver wallet.** Run `control-bizflow.ts inspect --run-id <RUN_ID> --collection ledgerEntries --id accrue_yarn:<pkgMainId>` and `--id ship_fee:<pkgMainId>`. Inspect `weaverAccounts` for `main` weaver and assert `yarnPoolBalanceFen === 400` and `payableBalanceFen === 0`.

## Gotchas

- **Only `collectTime` proves real pickup**: On real Doudian, `包裹状态=已发货` can appear while `揽件时间` is still empty (documented in [02-调研记录.md](../../../../docs/02-调研记录.md)). Cloud only advances `ready_to_ship -> shipped` and accrues yarn when `pickedUpAtMs` is populated.
- **No double-accrual at Day 7**: Because `accrue_yarn:<pkgId>` posts at pickup, Stage 05's 7-day `accrue:<pkgId>` entry must credit ONLY `LIAB_WEAVER_PAYABLE` (pure craft fee) and omit `LIAB_YARN_POOL`.
- **Real-store billing quirks**: Real Doudian shipping bills have a 5-minute export cooldown and split into pre-hold + next-day weight adjustment; verify bill aggregation by tracking number on real first-wave orders.
