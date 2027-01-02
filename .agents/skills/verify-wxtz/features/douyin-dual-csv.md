# Douyin dual-CSV import guard

Blocks Douyin order imports unless a matching refund/after-sale file is provided or the operator explicitly confirms zero refunds today (`#chkZeroRefund`), preventing refunded orders from dispatching to weavers, and covers unshipped cooling/hold guards.

## Sub-features

- **Dual-CSV hard block, shop selector, resale-mismatch isolation & chunked commit**: hard block when `refundRows === undefined && !confirmZeroRefundsToday` on both `admin.previewDouyinCsv` and `admin.commitDouyinCsv`; `#selCsvShop` lets the operator choose `D1` or `D2` (`doudianShopId`) for manual CSV import; persists `confirming` packages (or immediate dispatch with `skipCoolingOff: true` + `autoDispatchNow: true` when `#chkAutoDispatchNow` is checked) plus `auditLog`. Both `admin.previewDouyinCsv` (read-only, zero DLQ/ticket writes) and `admin.commitDouyinCsv` return `skippedOrderErrors` (structural/poison/ambiguous rows) and `resaleConflictErrors` (rows hitting a `resale_dedup` index whose SKU or quantity disagrees with the returned physical goods snapshot or fallback `ORDER_PACKAGES` record). During commit, conflicting resale rows are isolated into DLQ `douyin_resale_mismatch` with idempotent critical alert ticket `tkt_dy_resale_mismatch_<extId>` without blocking healthy orders in the same batch. Closed refund records carry structured `closedRefundEntries` (`{ externalOrderId, parentExternalOrderId? }`), and multi-chunk `commitCsvStep12` (>450 rows) keeps same-parent orders together, sends `doudianShopId` on every chunk, sends `autoDispatchNow` only on the final chunk, and merges all summary counts and package/order ID arrays across chunks.
- **Cooling & manual-hold interception**: `button[data-open-cooling]` on `#dispatchCard` opens `#coolingModal` with `button[data-release-cooling]` (`admin.releaseCoolingPackage`) and `button[data-hold-pkg]`; eligible unshipped packages on `data-tab="csv"`, `#coolingModal`, `#dispatchCard` (after expanding `button[data-toggle-weavers]`), CS X-ray, and Spotlight expose `button[data-hold-pkg]` (`#confirmModal #btnCfmOk` -> `admin.holdPackage`); `manual_hold` packages expose `button[data-release-hold-pkg]` (`admin.releaseManualHold`) and `button[data-reassign-hold-pkg]` (or Inbox `button[data-resolve="hold:<pkgId>"]` -> `admin.reassignManualHold`).

## How to get to it (user POV)

- Open `button[data-tab="csv"]` (from offline banner, `#btnManualMenu`, `settings` -> `data-settings-sec="device"` / `more`, or Spotlight `button[data-spot-nav="csv:"]`), upload `input[id="csvOrderFile"]` / `input[id="csvRefundFile"]` (or click `button[data-csv-op="demo_seed"]`; there is no paste textarea), toggle `#chkZeroRefund` only when zero refunds exist, then click `button[data-csv-op="step12"]` (runs preview then commits automatically).

## Driving it with ego-browser and control-wxtz

- **UI check**: Open `data-tab="csv"`, verify `#chkZeroRefund` is unchecked by default, click `button[data-csv-op="demo_seed"]` (auto-checks `#chkZeroRefund`), uncheck `#chkZeroRefund` and click `button[data-csv-op="step12"]` to confirm the block, then re-check `#chkZeroRefund` and click `button[data-csv-op="step12"]` to create 2 cooling packages. Return to `inbox` -> `button[data-open-cooling]` -> `#coolingModal button[data-release-cooling]`. Save `.verify-artifacts/<RUN_ID>/tab-csv.png`.
- **CLI & DB proof**: Exercise `admin.previewDouyinCsv`, `admin.commitDouyinCsv` (omitting `refundRows` & `confirmZeroRefundsToday` fails `VALIDATION_ERROR`, succeeds with `confirmZeroRefundsToday: true`), `admin.holdPackage`, `admin.releaseManualHold`, `admin.reassignManualHold`, and `admin.releaseCoolingPackage`, then inspect `orderPackages` and `auditLog` via `control-wxtz.mjs inspect`.

## Gotchas

- Excel scientific-notation order IDs (e.g. `6.9123E+18`) are intentionally rejected by both preview and commit.
- Re-committing identical `externalOrderId` rows is idempotent and creates `0` duplicate packages.
- Baseline seed has `0` `confirming` cooling packages; commit a non-`skipCoolingOff` Douyin order first before testing `#coolingModal` or `admin.releaseCoolingPackage`.
