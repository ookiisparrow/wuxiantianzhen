# Live safe stock calculator

Computes tonight's Douyin livestream sellable ceiling per style from active `live`-pool weavers' net free hours and ready stock without double-selling shared capacity, applying the monthly tax-redline brake.

## Sub-features

- `#safeStockModal` computes `readyStock`, `craftCapacity`, and `totalSafeQty` across custom horizon days (`#inpSsHorizon`) and share weights (`#inpSsWeight`), and supports `.xlsx` export (`#btnSsXlsx`) or push (`#btnSsPush`).
- `admin.liveSafeStockPlan` CLI parity matches the rendered modal numbers.

## How to get to it (user POV)

- Open the authenticated Admin Console (`baseUrl`, auto-bootstrapped via `/__dev/bootstrap`) and open the safe-stock calculator modal (`#safeStockModal`) from the topbar tax/capacity trigger, then adjust `#inpSsHorizon` / `#inpSsWeight` and click `#btnSsCalc`.

## Driving it with ego-browser and control-wxtz

- **UI check**: Open `#safeStockModal`, set `#inpSsHorizon` to `"5"`, click `#btnSsCalc`, and confirm `#safeStockBody` renders `TZ-SASA-01` (3 ready units + positive craft capacity) and `TZ-PAPA-01`. Save `.verify-artifacts/<RUN_ID>/safe-stock.{snapshot.txt,png}`.
- **CLI parity**: Run `control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.liveSafeStockPlan --payload '{"horizonDays":5,"shareWeights":{"TZ-SASA-01":70,"TZ-PAPA-01":30}}'` and verify `data["TZ-SASA-01"].totalSafeQty` matches `#safeStockBody`.

## Gotchas

- `admin.liveSafeStockPlan` requires an authenticated admin session; unauthenticated requests return `FORBIDDEN` and open `#authModal`.
