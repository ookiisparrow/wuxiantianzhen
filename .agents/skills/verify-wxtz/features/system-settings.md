# System settings and workstation bridge

Verifies `data-tab="settings"` across all 5 sidebar sections (`auto`, `weaver`, `money`, `device`, `more`) for operator auth, 30-day revocable device sessions, Doudian driver & cooling policies, bag sticker generation & QR preview (`#bagStickerQrModal`), multi-entity tax/legal config, and full self-check (`#selfCheckModal`).

## Sub-features

- **Dual-end env capsule & anti-hijack rescue**: topbar `#btnEnvCapsule` opens `#envCapsulePopover` (conditional `#swProdEndpointLock` when ws online, `#envSwitchGroup` on loopback, `#envShopSwitchGroup` (`data-switch-shop="D1|FLEVER"`) + `data-open-flever-panel` on loopback `local` when ws online, `#envAutopilotModeGroup`, non-loopback offline `#inpPairWsToken` / `#btnSavePairWsToken`); top-edge `#envRescueBanner` exposes `#btnOneClickSwitchProd` (`POST /api/workstation/switch-env`) when split or in local drill.
- **Shop profiles & FLEVER imitation drill (`device` section)**: `#shopProfilesCard` exposes mode badge (`本地仿真 · 抖店禁写` / `备店实测 · FLEVER` / `线上正式 · 主店 D1`), one-click `data-switch-shop="FLEVER|D1"` (`POST /api/workstation/config`), 4-field profile form (`#inpShopD1PlatformId`, `#inpShopTestPlatformId`, `#inpShopTestTemplateId`, `#inpShopTestLeafCatId`) + `#btnSaveShopProfiles` (`POST /api/workstation/shop-profiles`), `#fleverDrillBar` (`data-flever-drill="self_check|readonly_sweep|export_parcels|sync_stock"`, live drill buttons gated on `local` + `runtimeMode === "test_shop"`), and `#fleverDrillResult`.
- **Auth, workstation & 30-day devices (`device` section)**: `#btnOpenAuth` / `#authModal` (when signed out: `#inpAuthPasscode` + `#btnAdminLoginSubmit` -> `admin.login`; when signed in: `#btnAdminLogout` local logout; `admin.refreshSession` is workstation-daemon-only), Doudian driver switch `button[data-driver="ego_cdp|doudian_openapi"]`, `#inpWorkstationToken` + `#btnSaveWorkstationToken`, `#btnRunFullSelfCheck` -> `#selfCheckModal` (`#btnSelfCheckRerunFull`), `#inpDevName` + `#btnIssueDevice` (`admin.issueDeviceSession`, one-time `#issuedDeviceBanner`), `#authorizedDevicesList` (hydrated from `admin.getSettingsSnapshot`; standalone API `admin.listDeviceSessions`), `#btnPruneOtherDevices`, and `button[data-revoke-dev]` (opens `#confirmModal` -> `#btnCfmOk` -> `admin.revokeDeviceSession`).
- **Policy, config & alerts (`auto` section)**: `#btnSaveAllCfg` (`admin.getSettingsSnapshot`, `admin.updateSettings`; low-level `admin.setConfig` is used in `weaver` for `recruitPolicy` and `admin.getConfig` is API-only), `#wsAutoScheduleCard`, `#inpWsAlertWebhook` + `#btnSaveAlertWebhook` / conditional `#btnClearAlertWebhook` (`admin.setAlertWebhook`), and `#btnTestAlertWebhook` (workstation `POST /api/workstation/alert/test`, disabled offline).
- **Bag stickers & QR modal (`weaver` section)**: `#selBagWeaver`, `select[id="selBagQty"]`, `#btnGenBagStickers` (`admin.generateBagStickers`), `#btnViewUnusedBagStickers` -> `#bagStickerQrModal` (`admin.listWeaverUnusedBagStickers`, `button[data-pick-bag-qr]`), `#bagLowStockList` (`admin.recordBagStickerReplenish`).
- **Multi-entity & legal config (`more` section)**: `#cfgTaxRow`, `select[id="cfgLegalEntity"]`, `input[id="cfgTaxWarn"]`, `input[id="cfgTaxBrake"]`, `input[id="cfgSelfShip"]`, `input[id="cfgOldMch"]`, `input[id="cfgNewMch"]`, `#cfgOpenidRebind`, `#btnSaveEntityCfg`, and `#btnToggleLegalEditor` (`input[id="cfgLegalVersion"]`, `#cfgLegalTitle`, `input[id="cfgLegalSummary"]`, `#cfgLegalBody`, `#btnSaveLegalCfg`).

## How to get to it (user POV)

- Click `.desktop-nav-seg button[data-tab="settings"]` (defaults to `data-settings-sec="auto"`), then switch between `auto` (`自动规则`), `weaver` (`织女与袋码`), `money` (`账单与报表`), `device` (`本机与表格`), and `more` (`更多设置`).

## Driving it with ego-browser and control-wxtz

- Click `.desktop-nav-seg button[data-tab="settings"]`, navigate to `data-settings-sec="weaver"` to verify `#bagLowStockList` and `#btnViewUnusedBagStickers` (`#bagStickerQrModal`), and `data-settings-sec="more"` to verify `#cfgTaxRow`, `#btnToggleLegalEditor`, and `#cfgHealthCard`.
- In `data-settings-sec="device"`, fill `#inpDevName` (`"验证测试机"`), click `#btnIssueDevice`, confirm `#issuedDeviceBanner` renders a one-time `wxtz-pair:` token and `#authorizedDevicesList` adds the row; test `button[data-revoke-dev]` -> `#confirmModal #btnCfmOk` to revoke.
- Click `#btnRunFullSelfCheck` (in `device` section, or topbar `#btnHelperStatus`) -> verify `#selfCheckModal` renders 3 `.status-summary-card` tiles (and `#btnSelfCheckRerunFull` is disabled while offline).
- Verify persisted config documents via `control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.getSettingsSnapshot`, `admin.listDeviceSessions`, and `control-wxtz.mjs inspect --run-id <RUN_ID> --collection config`.

## Gotchas

- `settlementPolicy.douyinReturnAdvanceBp` requires `1..10000` (`0` is rejected client- and server-side).
- When `finance.legalEntityId !== "ltd"` (i.e. `sole_prop`), `finance.taxBrakeFen` must not exceed `finance.solePropMonthlyCeilingFen` (default ¥100,000; exceeding returns `VALIDATION_ERROR`) and must stay above `monthlyRevenueTaxAlertFen`.
- Full `wxtz-pair:` pairing codes appear only once inside `#issuedDeviceBanner`; refreshing `admin.getSettingsSnapshot` / `admin.listDeviceSessions` returns only masked `tokenPreview`.
