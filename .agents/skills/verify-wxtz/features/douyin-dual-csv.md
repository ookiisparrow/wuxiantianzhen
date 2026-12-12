# Douyin dual-CSV import guard

Blocks Douyin order imports unless a matching refund/after-sale file is provided or the operator explicitly confirms zero refunds today (`#chkZeroRefund`), preventing refunded orders from dispatching to weavers.

## Sub-features

- Hard block without refund rows or `#chkZeroRefund` on both `admin.previewDouyinCsv` and `admin.commitDouyinCsv`.
- Dry-run preview (`admin.previewDouyinCsv`) and idempotent formal import (`admin.commitDouyinCsv`) persisting `confirming` packages (or immediate dispatch when `#chkAutoDispatchNow` is checked) plus `auditLog`. Closed refund records also carry structured `closedRefundEntries` (`{ externalOrderId, parentExternalOrderId? }`), and multi-chunk `commitCsvStep12` keeps same-parent orders together while sending `autoDispatchNow` only on the final chunk.

## How to get to it (user POV)

- Open `button[data-tab="csv"]` (under settings / manual fallback), upload or paste order & refund sheets, toggle `#chkZeroRefund` only when zero refunds exist, preview first, then commit.

## Driving it with ego-browser and control-wxtz

- **UI check**: Click `button[data-tab="csv"]`, verify `#chkZeroRefund` is unchecked by default, confirm preview/commit without refund data is blocked, then check `#chkZeroRefund` and commit. Save `.verify-artifacts/<RUN_ID>/tab-csv.png`.
- **CLI & DB proof**: Exercise `admin.previewDouyinCsv` and `admin.commitDouyinCsv` (both blocked without `zeroRefundConfirmed: true` and succeeding with it), then inspect `orderPackages` and `auditLog` via `control-wxtz.mjs inspect`.

## Gotchas

- Excel scientific-notation order IDs (e.g. `6.9123E+18`) are intentionally rejected by both preview and commit.
- Re-committing identical `externalOrderId` rows is idempotent and creates `0` duplicate packages.
