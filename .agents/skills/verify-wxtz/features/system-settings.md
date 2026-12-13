# System settings and workstation bridge

Verifies `data-tab="settings"` for operator auth, 30-day revocable device sessions, Doudian driver & cooling policies, bag sticker generation & `<10` replenishment, multi-entity tax/legal config, and full self-check (`#selfCheckModal`).

## Sub-features

- **Dual-end env capsule & anti-hijack rescue**: topbar `#btnEnvCapsule` opens `#envCapsulePopover` (browser vs workstation `:3881` comparison, `#swProdEndpointLock` production anti-hijack lock, DB switcher hiding duplicate `staging` when equal to `prod`, `#envAutopilotModeGroup` 4-button gear `暂停 / 只填单 / 确认后发 / 全自动` with 1-click pause/wake & loopback auto-boot, online HTTPS workstation pairing); top-edge `#envRescueBanner` exposes `#btnOneClickSwitchProd` for 1-click atomic recovery to production via `POST /api/workstation/switch-env`.
- **Auth & 30-day devices**: `#btnOpenAuth` / `#authModal` (`#inpAuthPasscode`, `#btnAdminLoginSubmit`, `#btnAdminLogout`), `#inpDevName` + `#btnIssueDevice` (`admin.issueDeviceSession`, one-time `#issuedDeviceBanner`), `#authorizedDevicesList`, `#btnPruneOtherDevices`, and `admin.revokeDeviceSession`.
- **Policy & alerts**: `#btnSaveAllCfg` (`admin.updateSettings`), `#inpWsAlertWebhook` + `#btnSaveAlertWebhook` / `#btnTestAlertWebhook`, and `#btnRunFullSelfCheck` -> `#selfCheckModal` (`#btnSelfCheckRerunFull`).
- **Bag stickers & entity/legal**: `#selBagWeaver` + `#btnGenBagStickers` (`admin.generateBagStickers`), `#bagLowStockList` (`admin.recordBagStickerReplenish`), `#cfgTaxRow` / `#cfgRetAddr` / `#cfgOpenidRebind` / `#btnSaveEntityCfg`, and `#btnToggleLegalEditor` (`#cfgLegalTitle`, `#cfgLegalBody`, `#btnSaveLegalCfg`).

## How to get to it (user POV)

- Click `button[data-tab="settings"]` (which hydrates from `admin.getSettingsSnapshot`), adjust settings or issue a device code, and save.

## Driving it with ego-browser and control-wxtz

- Click `button[data-tab="settings"]`, verify `#bagLowStockList` and `#cfgTaxRow` render live seeded data.
- Fill `#inpDevName` (`"验证测试机"`), click `#btnIssueDevice`, confirm `#issuedDeviceBanner` displays a one-time `wxtz-pair:` token and `#authorizedDevicesList` adds the row.
- Click `#btnGenBagStickers` for a weaver in `#selBagWeaver`, update `#cfgRetAddr` / `#cfgOpenidRebind` and click `#btnSaveEntityCfg`, open `#btnToggleLegalEditor` and click `#btnSaveLegalCfg`.
- Open `#btnRunFullSelfCheck` -> verify `#selfCheckModal` renders health rows.
- Verify persisted config documents via `control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.getSettingsSnapshot` and `control-wxtz.mjs inspect --run-id <RUN_ID> --collection config`.

## Gotchas

- `settlementPolicy.douyinReturnAdvanceBp` requires `1..10000` (`0` is rejected client- and server-side).
- `finance.taxBrakeFen` must stay between `finance.monthlyRevenueTaxAlertFen` and `finance.solePropMonthlyCeilingFen` (default ¥100,000); exceeding the ceiling returns `VALIDATION_ERROR`.
- Full `wxtz-pair:` pairing codes appear only once inside `#issuedDeviceBanner`; refreshing `admin.getSettingsSnapshot` returns only the masked `tokenPreview`.
