# Weekly JZH yarn CSV and 14-day bank payout

Exports supplier-ready weekly yarn CSVs (marking claims `dispatched`), generates corporate bank batch payout CSVs from pure craft fees (`EXP_CRAFT_COST`), and confirms remittance with `0 Fen` double-entry reconciliation diff.

## Sub-features

- Weekly yarn export (`#yarnWeekKey`, `#btnExportYarnCsv`, `#btnRedownloadYarnCsv` -> `admin.exportSupplierYarnCsv`).
- 14-day bank payout batch export (`#btnExportBankPayout` -> `admin.exportBankPayoutCsv`) and settlement modal (`#settlementModal`, `#btnSettleConfirm`, `#btnSettleVoid` -> `admin.confirmBankPayoutPaid`).
- Zero-diff ledger check (`cron.dailySettleAndReconcile`).

## How to get to it (user POV)

- Click `button[data-tab="finance"]`, verify `#yarnWeekKey` (`2026W48`), click `#btnExportYarnCsv`, then click `#btnExportBankPayout` and confirm remittance inside `#settlementModal` (`#btnSettleConfirm`).

## Driving it with ego-browser and control-wxtz

- Switch via `await page.click('button[data-tab="finance"]')`.
- Arm `page.waitForEvent("download")` before clicking `#btnExportYarnCsv` and `#btnExportBankPayout`; save both CSVs into `.verify-artifacts/<RUN_ID>/` and verify `WV-JZH-001` / `JZH-4P-001` and decrypted bank payout rows.
- Confirm remittance via `#settlementModal` (`#btnSettleConfirm`) or `admin.confirmBankPayoutPaid`.
- Verify via `control-wxtz.mjs inspect` that `yarnClaims` moved to `"dispatched"`, `orderPackages/pkg_settled_seed_01` moved to `"settled"`, and `cron.dailySettleAndReconcile` returns `mismatches: []`.

## Gotchas

- Always arm `page.waitForEvent("download")` before clicking `#btnExportYarnCsv` or `#btnExportBankPayout` and call `saveAs()` before ending the script.
- Re-exporting the same `weekKey` via `admin.exportSupplierYarnCsv` returns `exportedClaimCount: 0` (use `#btnRedownloadYarnCsv` for historical re-download).
