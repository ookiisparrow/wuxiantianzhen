# Live safe stock calculator

Computes tonight's Douyin livestream sellable ceiling per style from active `live`-pool weavers' net free hours and ready stock without double-selling shared capacity, applying the monthly tax-redline brake.

## Sub-features

- `#safeStockModal` computes `readyStock`, `craftCapacity`, and `totalSafeQty` across custom horizon days (`#inpSsHorizon`, capped at `1..14` days to leave 24h pickup buffer inside Douyin's 15-day presale ceiling) and float share weights (`#inpSsWeight`, distributing the remainder proportionally without `Math.floor` zeroing), supports client-side offline `.xlsx` export (`#btnSsXlsx`, enabled even when workstation is offline `?wsPort=65533`), or live push (`#btnSsPush`, requires online workstation).
- Product page `#btnProdDownloadXlsx` also generates `.xlsx` directly in the Admin frontend and works when the workstation is offline.
- `admin.liveSafeStockPlan` CLI parity matches the rendered modal numbers and rejects `horizonDays > 14`.

## How to get to it (user POV)

- Open the authenticated Admin Console (`baseUrl`, auto-bootstrapped via `/__dev/bootstrap`) on the `inbox` tab, open `#dispatchCard` -> `#btnManualMenu` (`手动执行 ▾`) -> expand `<details><summary>更多工具 ▾</summary>` -> click `button[data-open-safestock]` (`更新开播库存`) to open `#safeStockModal` (secondary entry exists on a `stock_mismatch` workstation exception card), then adjust `#inpSsHorizon` / `#inpSsWeight` and click `#btnSsCalc`.

## Driving it with ego-browser and control-wxtz

- **UI check (path-independent, both fresh `inbox` before visiting `product` and after visiting `product`)**: Click `#btnManualMenu` -> `#manualMenuPopover details summary` -> `#manualMenuPopover button[data-open-safestock]`, verify `#inpSsHorizon`=`"5"`, `#inpSsWeight`=`"70"`, and `label[for="inpSsWeight"]` shows `主款 TZ-SASA-01 工时占比（%，其余 2 款平分 30%：TZ-PAPA-01 15%、TZ-TEST-01 15%）`. Click `#btnSsCalc`, and confirm `#safeStockBody` renders identical numbers both before and after visiting `product`: `TZ-SASA-01` (`2` live-pool ready units + `14` craft capacity = `16`, since `mp`-pool weaver stock is excluded), `TZ-PAPA-01` (`1` + `2` = `3`), and `TZ-TEST-01` (`2` + `5` = `7`). Save `.verify-artifacts/<RUN_ID>/safe-stock.{snapshot.txt,png}`.
- **CLI parity**: Run `control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.liveSafeStockPlan --payload '{"horizonDays":5,"shareWeights":{"TZ-SASA-01":70,"TZ-PAPA-01":15,"TZ-TEST-01":15}}'` and verify `data["TZ-SASA-01"].totalSafeQty` (`16`), `data["TZ-PAPA-01"].totalSafeQty` (`3`), and `data["TZ-TEST-01"].totalSafeQty` (`7`) match `#safeStockBody`.

## Gotchas

- `admin.liveSafeStockPlan` requires an authenticated admin session; unauthenticated requests return `FORBIDDEN` and open `#authModal`.
- `#btnSsPush` is disabled (`!STATE.wsOnline`) until the local workstation bridge is connected, while `#btnSsXlsx` and `#btnProdDownloadXlsx` generate `.xlsx` client-side and stay usable offline.
- On baseline seed, `TZ-SASA-01` has `2` units on `usr_w_live_01` (`pool: "live"`) and `1` on `usr_w_mp_02` (`pool: "mp"`); only `live`-pool stock counts toward Douyin livestream `readyStock`.
