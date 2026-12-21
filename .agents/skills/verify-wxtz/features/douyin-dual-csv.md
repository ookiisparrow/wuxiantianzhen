# Douyin dual-CSV import guard

Blocks Douyin order imports unless a matching refund/after-sale file is provided or the operator explicitly confirms zero refunds today (`#chkZeroRefund`), preventing refunded orders from dispatching to weavers, and covers unshipped cooling/hold guards.

## Sub-features

- **Dual-CSV hard block, shop selector & chunked commit**: hard block without refund rows or `#chkZeroRefund` on both `admin.previewDouyinCsv` and `admin.commitDouyinCsv`; `#selCsvShop` lets the operator choose `D1` or `D2` (`doudianShopId`) for manual CSV import; persists `confirming` packages (or immediate dispatch when `#chkAutoDispatchNow` is checked) plus `auditLog`. Closed refund records carry structured `closedRefundEntries` (`{ externalOrderId, parentExternalOrderId? }`), and multi-chunk `commitCsvStep12` (>450 rows) keeps same-parent orders together, sends `doudianShopId` on every chunk, sends `autoDispatchNow` only on the final chunk, and merges all summary counts and package/order ID arrays across chunks.
- **Cooling & manual-hold interception**: `#coolingModal` releases cooling packages (`admin.releaseCoolingPackage`); ready packages on `data-tab="csv"`, `#coolingModal`, and `#dispatchCard` expose `button[data-hold-pkg]` (`admin.holdPackage`); `manual_hold` packages expose `button[data-release-hold-pkg]` (`admin.releaseManualHold`) and `button[data-reassign-hold-pkg]` (`admin.reassignManualHold`).

## How to get to it (user POV)

- Open `button[data-tab="csv"]` (from offline banner, `#btnManualMenu`, `settings` -> `data-settings-sec="device"` / `more`, or Spotlight), upload or paste order & refund sheets, toggle `#chkZeroRefund` only when zero refunds exist, preview first, then commit.

## Driving it with ego-browser and control-wxtz

- **UI check**: Open `data-tab="csv"`, verify `#chkZeroRefund` is unchecked by default, confirm preview/commit without refund data is blocked, then check `#chkZeroRefund` and commit. Save `.verify-artifacts/<RUN_ID>/tab-csv.png`.
- **CLI & DB proof**: Exercise `admin.previewDouyinCsv`, `admin.commitDouyinCsv` (blocked without `confirmZeroRefundsToday: true`, succeeds with it), `admin.holdPackage`, `admin.releaseManualHold`, `admin.reassignManualHold`, and `admin.releaseCoolingPackage`, then inspect `orderPackages` and `auditLog` via `control-wxtz.mjs inspect`.

## Gotchas

- Excel scientific-notation order IDs (e.g. `6.9123E+18`) are intentionally rejected by both preview and commit.
- Re-committing identical `externalOrderId` rows is idempotent and creates `0` duplicate packages.
