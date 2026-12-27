# 05. 7-Day Craft Fee Accrual and 14-Day Bank Payout

Confirms buyer delivery (`signed`), binds the weaver's encrypted bank card, advances the virtual clock through the 7-day no-reason return window (`settled_ready` + pure craft fee accrual) and 14-day semi-monthly bank payout cadence, exports the decrypted bank payout CSV, confirms remittance in `#settlementModal`, and proves a `0 Fen` double-entry ledger audit.

## Sub-features

- `bf-confirm-signed`: Operator clicks `button[data-confirm-signed="<pkgMainId>"]` in Admin `csv` view (`admin.confirmPackageSigned`), setting `status === "signed"` and `settleEligibleAt === signedAt + 7 * DAY_MS`.
- `bf-bank-card-bind`: Weaver binds bank account via `weaver.saveBankCard`; Cloud stores AES-GCM ciphertext (`bankCardEncrypted`) and `bankCardLast4`.
- `bf-7d-accrual`: Virtual clock advances `+8 days` and runs `cron.dailySettleAndReconcile` -> package moves `signed` -> `settled_ready`, posts `accrue:<pkgMainId>` (`Dr EXP_CRAFT_COST 2800` / `Cr LIAB_WEAVER_PAYABLE 2800`, with NO duplicate `LIAB_YARN_POOL` line), and raises `payableBalanceFen` to `2800`.
- `bf-14d-bank-payout`: Virtual clock advances `+6 more days` (Day 14 semi-monthly cycle `YYYYMM上/下`); Operator navigates to `settings` -> `money`, clicks `#btnExportBankPayout` (`admin.exportBankPayoutCsv`), verifies decrypted CSV contents (`realName`, `6214830099887766`, `28.00`, `${weaverShortCode}-${periodLabel}` memo), opens `#settlementModal` via `button[data-open-settle]`, and clicks `#btnSettleConfirm` (`admin.confirmBankPayoutPaid`).
- `bf-zero-diff-audit`: Package moves `settled_ready` -> `settled`, `payableBalanceFen` returns to `0` while `yarnPoolBalanceFen` stays `400`, `cron.dailySettleAndReconcile` returns `mismatches: []`, and `verifyPersistedDoubleEntryLedger` reports 0 unbalanced entries, 0 account drifts, 0 negative wallets, and `totalDebitFen === totalCreditFen`.

## How to get to it (user POV)

- Operator opens `#btnManualMenu` -> `button[data-tab="csv"]` to confirm delivery when parcel-center sign timestamp has not yet synced.
- On the 14-day settlement date, operator opens `button[data-tab="settings"]` -> `button[data-settings-sec="money"]`, clicks `#btnExportBankPayout` to download the corporate bank batch CSV, uploads it to the bank client to wire funds, verifies bank receipts, then opens `button[data-open-settle]` -> `#settlementModal` and clicks `#btnSettleConfirm` (marking any bounced payees first via `input[data-settle-fail]`).

## Driving it with control-bizflow and ego-browser

Preconditions:

- Stage 04 completed: `<pkgMainId>` is `shipped`, `yarnPoolBalanceFen === 400`, `payableBalanceFen === 0`.

- **Confirm signed in Admin UI.** In `ego-browser`, click `#btnManualMenu` -> `#manualMenuPopover button[data-tab="csv"]`, click `button[data-confirm-signed="<pkgMainId>"]`, wait for the button to disappear, and capture `05-admin-signed-confirmed.png`. Verify `orderPackages/<pkgMainId>.status === "signed"` and `settleEligibleAt - signedAt === 7 * 86400000`.
- **Bind weaver bank card.** Run `control-bizflow.ts api --run-id <RUN_ID> --role mp-weaver --openid <mainOpenid> --action weaver.saveBankCard --payload '{"realName":"<realName>","bankCardNo":"6214830099887766","bankName":"招商银行嘉兴分行"}'`.
- **Advance +8 days for 7-day accrual.** Run `control-bizflow.ts clock --run-id <RUN_ID> --days 8`. Inspect `orderPackages/<pkgMainId>` (`status === "settled_ready"`), `ledgerEntries/accrue:<pkgMainId>` (no `LIAB_YARN_POOL` line), and `weaverAccounts` (`payableBalanceFen === 2800`, `yarnPoolBalanceFen === 400`).
- **Advance +6 days (Day 14) and settle via Admin UI.** Run `control-bizflow.ts clock --run-id <RUN_ID> --days 6`. In `ego-browser`, navigate to `button[data-tab="settings"]` -> `button[data-settings-sec="money"]`, click `#btnExportBankPayout`, wait for `button[data-open-settle]`, click it, capture `06-admin-bank-settlement-modal.png`, click `#settlementModal[open] #btnSettleConfirm`, wait for modal close, and capture `07-admin-bank-payout-settled.png`.
- **Verify exported CSV & 0-diff ledger.** Call `admin.redownloadBankPayoutCsv` for `<batchId>` and save `.verify-artifacts/bizflow-<RUN_ID>/bank-payout.csv`; assert `realName`, `6214830099887766`, `28.00`, and `${weaverShortCode}-` memo. Run `control-bizflow.ts api --run-id <RUN_ID> --role internal --action cron.dailySettleAndReconcile` (`mismatches: []`) and `control-bizflow.ts inspect --run-id <RUN_ID> --ledger-audit` (`ok: true`, `totalDebitFen === totalCreditFen`, `accountDrifts: []`).

## Gotchas

- **Clock advance refreshes Admin JWT**: Advancing the virtual clock by 8+ days can move close to JWT expiry; always use `control-bizflow.ts clock` (which persists the refreshed `adminToken` into `stack.json` and syncs it to the workstation) rather than raw HTTP calls.
- **Seeded payable weaver shares the batch**: `scripts/dev/seed.ts` pre-seeds `pkg_settled_seed_01` (`usr_w_live_01`, ¥28.00), so the exported bank CSV legitimately includes both `usr_w_live_01` and the bizflow `main` weaver. Assert the specific `main` weaver row and `pkgMainId` status rather than hardcoding `payeeCount === 1`.
- **Real corporate bank transfer is manual**: Local simulation proves CSV decryption, batch lock, lease, and ledger zero-diff; real-world remittance must wait for actual corporate e-bank execution and bounce/receipt verification before clicking `#btnSettleConfirm`.
