# Live safe stock calculator

Computes tonight's Douyin livestream sellable ceiling per style from active `live`-pool weavers' net free hours and ready stock without double-selling shared capacity, applying the monthly tax-redline brake.

## Sub-features

- `#safeStockModal` computes `readyStock`, `craftCapacity`, and `totalSafeQty` across custom horizon days (`#inpSsHorizon`, capped at `1..14` days to leave 24h pickup buffer inside Douyin's 15-day presale ceiling) and float share weights (`#inpSsWeight`, distributing the remainder proportionally without `Math.floor` zeroing), supports client-side offline `.xlsx` export (`#btnSsXlsx`, enabled even when workstation is offline `?wsPort=65533`), or live push (`#btnSsPush`, requires online workstation).
- Product page `#btnProdDownloadXlsx` also generates `.xlsx` directly in the Admin frontend and works when the workstation is offline.
- `admin.liveSafeStockPlan` CLI parity matches the rendered modal numbers and rejects `horizonDays > 14`.

## How to get to it (user POV)

- Open the authenticated Admin Console (`baseUrl`, auto-bootstrapped via `/__dev/bootstrap`) and open the safe-stock calculator modal (`#safeStockModal`) from the topbar tax/capacity trigger, then adjust `#inpSsHorizon` / `#inpSsWeight` and click `#btnSsCalc`.

## Driving it with ego-browser and control-wxtz

- **UI check**: Open `#safeStockModal`, set `#inpSsHorizon` to `"5"`, click `#btnSsCalc`, and confirm `#safeStockBody` renders `TZ-SASA-01` (3 ready units + positive craft capacity) and `TZ-PAPA-01`. Save `.verify-artifacts/<RUN_ID>/safe-stock.{snapshot.txt,png}`.
- **CLI parity**: Run `control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.liveSafeStockPlan --payload '{"horizonDays":5,"shareWeights":{"TZ-SASA-01":70,"TZ-PAPA-01":30}}'` and verify `data["TZ-SASA-01"].totalSafeQty` matches `#safeStockBody`.

## Gotchas

- `admin.liveSafeStockPlan` requires an authenticated admin session; unauthenticated requests return `FORBIDDEN` and open `#authModal`.
