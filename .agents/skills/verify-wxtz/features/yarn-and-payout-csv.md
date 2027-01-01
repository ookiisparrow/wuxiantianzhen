# Weekly JZH yarn CSV and 14-day bank payout

Exports supplier-ready weekly yarn CSVs (marking claims `dispatched`), generates corporate bank batch payout CSVs from pure craft fees (`EXP_CRAFT_COST`), confirms remittance or voids batches with `0 Fen` double-entry reconciliation diff, and settles return-station resales and courier claims.

## Sub-features

- **Weekly yarn export & redownload**: `#yarnWeekKey`, `#btnExportYarnCsv` (`admin.exportSupplierYarnCsv`), `#btnRedownloadYarnCsv` (`admin.redownloadSupplierYarnCsv`).
- **14-day bank payout & settlement modal**: `#btnExportBankPayout` (`admin.exportBankPayoutCsv`, downloads CSV and refreshes batch list; fail-closed on any bank-card decryption failure with `decryptFailedWeavers` surfaced in error details / toast & `[data-payout-error-banner]` alert without creating an empty `paid` batch; CSV memo starts with `${weaverShortCode}-${periodLabel}` and includes return-station 2-stage compensated packages in package count), row redownload `button[data-redownload-batch]` (`admin.redownloadBankPayoutCsv`), row opener `button[data-open-settle="<batchId>"]` -> `#settlementModal` (`input[data-settle-fail]`, `#btnSettleConfirm` -> `admin.confirmBankPayoutPaid`, `#btnSettleVoid` / `button[data-void-batch]` -> `#confirmModal #btnCfmOk` -> `admin.voidSettlementBatch`).
- **Return resale, courier claims & reconciliation**: `button[data-resale-settle]` (`#inpResale_<id>` -> `admin.completeReturnStationResale`), `button[data-claim-recover]` / `button[data-claim-bad]` (`#inpClaim_<id>`, `#inpClaimRef_<id>` -> `admin.recordCourierClaimRecovery`), MP refund buttons (`button[data-rf-op]` -> `admin.resolveRefund`), and zero-diff check (`--role internal --action cron.dailySettleAndReconcile`). *(Baseline seed has `0` `refunds` docs, so resale/claim/MP-refund rows render only after creating refund/return/loss records.)*

## How to get to it (user POV)

- Click `.desktop-nav-seg button[data-tab="settings"]` -> `button[data-settings-sec="money"]`, verify `#yarnWeekKey` (`2026W48`), click `#btnExportYarnCsv`, then click `#btnExportBankPayout`, click `button[data-open-settle]` on the exported batch row to open `#settlementModal`, and confirm remittance (`#btnSettleConfirm`) or void (`#btnSettleVoid` -> `#confirmModal #btnCfmOk`).

## Driving it with ego-browser and control-wxtz

- Switch via `await page.click('.desktop-nav-seg button[data-tab="settings"]')` then `await page.click('button[data-settings-sec="money"]')`.
- Arm `page.waitForEvent("download")` before clicking `#btnExportYarnCsv` and `#btnExportBankPayout`; save both CSVs into `.verify-artifacts/<RUN_ID>/` and verify `WV-JZH-001` / `JZH-4P-001`, decrypted bank payout rows (`林织巧`, `6214830012348821`, `28.00`), and `${weaverShortCode}-${periodLabel}` memo format (e.g. `ZJ26101-202612下...`).
- To verify fail-closed decryption error handling, corrupt a payable weaver's ciphertext or run with a mismatched `WXTZ_BANK_CRYPTO_KEY`, click `#btnExportBankPayout`, and verify `#toast` + `[data-payout-error-banner]` surface `decryptFailedWeavers` while 0 empty `paid` batches are created.
- Open the batch via `button[data-open-settle]` and confirm remittance inside `#settlementModal` (`#btnSettleConfirm`, or `admin.confirmBankPayoutPaid`), and verify redownload via `admin.redownloadSupplierYarnCsv` (`{"exportBatchId":"2026W48"}`) / `admin.redownloadBankPayoutCsv` (`{"batchId":"<batchId>"}`).
- Verify via `control-wxtz.mjs inspect` that `--collection yarnClaims --id claim_usr_w_live_01_2026W48` moved to `"dispatched"`, `--collection orderPackages --id pkg_settled_seed_01` moved to `"settled"`, and `--role internal --action cron.dailySettleAndReconcile` returns `mismatches: []`.

## Gotchas

- Always arm `page.waitForEvent("download")` before clicking `#btnExportYarnCsv` or `#btnExportBankPayout` and call `saveAs()` before ending the script.
- Every CSV emitted by `downloadTextFile` (supplier yarn export/redownload and bank payout export/redownload) must start with a single UTF-8 BOM (`EF BB BF`, never double `EF BB BF EF BB BF`), and initial export bytes must match redownload bytes identically.
- Re-exporting the same `weekKey` via `admin.exportSupplierYarnCsv` returns `exportedClaimCount: 0` (use `#btnRedownloadYarnCsv` / `admin.redownloadSupplierYarnCsv` with `exportBatchId` for historical re-download).
- Top-nav no longer exposes a `finance` tab; navigate via `.desktop-nav-seg button[data-tab="settings"]` then `button[data-settings-sec="money"]`.
