# System settings and workstation bridge

Verifies `data-tab="settings"` across all 5 sidebar sections (`auto`, `weaver`, `money`, `device`, `more`) for operator auth, 30-day revocable device sessions, Doudian driver & cooling policies, bag sticker generation & QR preview (`#bagStickerQrModal`), multi-entity tax/legal config, and full self-check (`#selfCheckModal`).

## Sub-features

- **Dual-end env capsule & anti-hijack rescue**: topbar `#btnEnvCapsule` opens `#envCapsulePopover` (`#swProdEndpointLock`, `#envSwitchGroup`, `#envAutopilotModeGroup`, online HTTPS workstation pairing `#inpPairWsToken` / `#btnSavePairWsToken`); top-edge `#envRescueBanner` exposes `#btnOneClickSwitchProd` (`POST /api/workstation/switch-env`).
- **Auth & 30-day devices (`device` section)**: `#btnOpenAuth` / `#authModal` (`#inpAuthPasscode`, `#btnAdminLoginSubmit`, `#btnAdminLogout` -> `admin.login`, `admin.refreshSession`), `#inpDevName` + `#btnIssueDevice` (`admin.issueDeviceSession`, one-time `#issuedDeviceBanner`), `#authorizedDevicesList` (`admin.listDeviceSessions`), `#btnPruneOtherDevices`, and `button[data-revoke-dev]` (`admin.revokeDeviceSession`).
- **Policy, config & alerts (`auto` section)**: `#btnSaveAllCfg` (`admin.getSettingsSnapshot`, `admin.updateSettings`, low-level `admin.getConfig` / `admin.setConfig`), `#wsAutoScheduleCard`, `#inpWsAlertWebhook` + `#btnSaveAlertWebhook` / `#btnClearAlertWebhook` / `#btnTestAlertWebhook` (`admin.setAlertWebhook`), and `#btnRunFullSelfCheck` -> `#selfCheckModal` (`#btnSelfCheckRerunFull`).
- **Bag stickers & QR modal (`weaver` section)**: `#selBagWeaver`, `select[id="selBagQty"]`, `#btnGenBagStickers` (`admin.generateBagStickers`), `#btnViewUnusedBagStickers` -> `#bagStickerQrModal` (`admin.listWeaverUnusedBagStickers`, `button[data-pick-bag-qr]`), `#bagLowStockList` (`admin.recordBagStickerReplenish`).
- **Multi-entity & legal config (`more` section)**: `#cfgTaxRow`, `select[id="cfgLegalEntity"]`, `input[id="cfgTaxWarn"]`, `input[id="cfgTaxBrake"]`, `input[id="cfgSelfShip"]`, `input[id="cfgOldMch"]`, `input[id="cfgNewMch"]`, `#cfgOpenidRebind`, `#btnSaveEntityCfg`, and `#btnToggleLegalEditor` (`input[id="cfgLegalVersion"]`, `#cfgLegalTitle`, `input[id="cfgLegalSummary"]`, `#cfgLegalBody`, `#btnSaveLegalCfg`).

## How to get to it (user POV)

- Click `button[data-tab="settings"]` (defaults to `data-settings-sec="auto"`), then switch between `auto` (`自动规则`), `weaver` (`织女与袋码`), `money` (`账单与报表`), `device` (`本机与表格`), and `more` (`更多设置`).

## Driving it with ego-browser and control-wxtz

- Click `button[data-tab="settings"]`, navigate to `data-settings-sec="weaver"` to verify `#bagLowStockList` and `#btnViewUnusedBagStickers` (`#bagStickerQrModal`), and `data-settings-sec="more"` to verify `#cfgTaxRow` and `#cfgHealthCard`.
- In `data-settings-sec="device"`, fill `#inpDevName` (`"验证测试机"`), click `#btnIssueDevice`, confirm `#issuedDeviceBanner` renders a one-time `wxtz-pair:` token and `#authorizedDevicesList` adds the row.
- Open `#btnRunFullSelfCheck` -> verify `#selfCheckModal` renders health rows (or stays informative offline).
- Verify persisted config documents via `control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.getSettingsSnapshot`, `admin.listDeviceSessions`, and `control-wxtz.mjs inspect --run-id <RUN_ID> --collection config`.

## Gotchas

- `settlementPolicy.douyinReturnAdvanceBp` requires `1..10000` (`0` is rejected client- and server-side).
- `finance.taxBrakeFen` must stay between `finance.monthlyRevenueTaxAlertFen` and `finance.solePropMonthlyCeilingFen` (default ¥100,000); exceeding the ceiling returns `VALIDATION_ERROR`.
- Full `wxtz-pair:` pairing codes appear only once inside `#issuedDeviceBanner`; refreshing `admin.getSettingsSnapshot` / `admin.listDeviceSessions` returns only masked `tokenPreview`.
