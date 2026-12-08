# System settings and workstation bridge

System settings (`ws-settings`) gives operators one live workspace to manage CloudBase operator auth, 30-day revocable device pairing tokens, Doudian channel driver switching, order cooling and dispatch circuit breakers, weaver-bound bag sticker printing and `<10` replenishment, multi-entity (`sole_prop` / `ltd`) tax & payment migration, legal contract versioning, and local workstation controls.

## Sub-features

- `settings-auth-and-devices` displays current operator status (`#settingsAuthStatus`), supports logout (`#btnSettingsLogout`), switches Doudian channel driver (`data-cfg-driver="ego_cdp|doudian_openapi"`), issues 30-day `wxtz-pair:` device sessions (`#btnIssueDevice`), renders a one-time copyable pairing banner (`#issuedDeviceBanner`), and revokes sessions (`data-revoke-device`).
- `settings-cooling-and-policy` persists presale cooling (`data-cfg-cool`), spot cooling (`data-cfg-spot-cool`), and wave ship policy (`data-cfg-ship-policy`) on tap, and atomically saves all 12 dispatch, yarn, and return-advance fields via `#btnSaveAllCfg`.
- `settings-bag-stickers` prints weaver-prefixed bag sticker CSVs (`#selBagWeaver`, `#selBagQty`, `#btnGenBagStickers`) and handles `<10` low-stock replenishment (`data-bag-replenish-weaver` + `data-bag-replenish-mode="solo|yarn"`).
- `settings-entity-and-legal` displays live monthly tax revenue (`#cfgTaxSummary`) and D1/D2 500-slot meters (`#cfgD1SlotsText`, `#cfgD2SlotsText`), persists `legalEntityId` / `mchId` / `allowOpenidRebind` / tax thresholds / return address via `#btnSaveEntityCfg`, and edits legal contract metadata and body via `#btnToggleLegalEditor` and `#btnSaveLegalCfg`.
- `settings-workstation-bridge` preserves `#workstationBar` (`ws://127.0.0.1:3881`) status, driver/mode selectors, and dispatch/sync/reconcile commands.

## How to get to it (user POV)

- Open `/?t=settings` or `/?panel=ws-settings` directly, or click `更多` (`#btnOpenMenuSheet`) -> `系统配置与电脑助手` (`button[data-panel="ws-settings"]`).
- Ensure the Admin Console is authenticated (`#endpointInput` and `#jwtInput` populated, or signed in via `#btnAdminLogin`); opening `ws-settings` automatically hydrates all four cards from `admin.getSettingsSnapshot`.

## Driving it with ego-browser and control-wxtz

Preconditions:

- `control-wxtz.mjs doctor --run-id <RUN_ID>` reports `ok: true`.
- Baseline seeded weavers `usr_w_live_01` (`WV-JZH-001`, 3 unused bags `<10`) and `usr_w_mp_02` (`WV-JZH-002`, 1 unused bag `<10`) exist in `users` and `bagStickers`.

- **Deep-link and hydrate.** Open `${baseUrl}/?t=settings` in `ego-browser`. Fill `#endpointInput` with `meta.apiUrl` and `#jwtInput` with `meta.adminToken` (or verify local-dev auto-bootstrap). Confirm `#ws-settings` has class `active`, `#cfgBagStockBadge` shows `当前包材总余量 4 枚`, and `#bagLowStockList` lists low-stock weavers.
- **Driver switch & 30-day device pairing.** Click `button[data-cfg-driver="doudian_openapi"]` and verify `#settingsAuthFeedback` confirms the cloud switch. Fill `#inpDevName` with `"验证测试机"`, click `#btnIssueDevice`, confirm `#issuedDeviceBanner` shows `wxtz-pair:` and `#authorizedDevicesList` adds the active device row. Click `button[data-revoke-device]` (accepting `confirm`) and verify the row transitions to `已吊销`.
- **Policy & cooling update.** Click `button[data-cfg-cool="60"]`, update `#cfgRevSla` to `"3"`, and click `#btnSaveAllCfg`. Verify `#settingsPolicyFeedback` reports atomic save and reload persists `reviewSlaHours = 3` and `presaleCoolMin = 60`.
- **Bag sticker print & replenish.** Select a weaver in `#selBagWeaver`, set `#selBagQty` to `"20"`, click `#btnGenBagStickers`, and verify `#cfgBagStockBadge` increases by 20. Click `button[data-bag-replenish-mode="solo"]` on a low-stock row and verify it transitions to `补寄已登记 ✓`.
- **Entity, warehouse & legal contract.** Update `#cfgSelfShip` to `"6"`, `#cfgRetAddr`, toggle `#cfgOpenidRebind`, and click `#btnSaveEntityCfg`. Open `#btnToggleLegalEditor`, update `#cfgLegalVersion` to `"v2026.13"`, and click `#btnSaveLegalCfg`. Verify `#cfgContractTitle` reflects `v2026.13`.
- **CLI & DB proof.** Run `control-wxtz.mjs api --run-id <RUN_ID> --role admin --action admin.getSettingsSnapshot --payload '{}'` and `control-wxtz.mjs inspect --run-id <RUN_ID> --collection config` to verify persisted config docs (`doudian`, `dispatch`, `finance`, `payment`, `authMigration`, `warehouse`, `legal`, `admin_device_session:*`, `bag_sticker_replenish:*`). Capture `.verify-artifacts/<RUN_ID>/ws-settings.snapshot.txt` and `.verify-artifacts/<RUN_ID>/ws-settings.png`.

## Gotchas

- `settlementPolicy.douyinReturnAdvanceBp` requires `1..10000` (`#cfgRetAdv` enforces `1..100` integer percent); entering `0` is rejected both client-side and server-side.
- `finance.taxBrakeFen` must stay between `finance.monthlyRevenueTaxAlertFen` and `finance.solePropMonthlyCeilingFen` (default ¥100,000); setting a brake above the monthly ceiling returns `VALIDATION_ERROR`.
- Switching `data-cfg-driver` persists to CloudBase immediately even when local workstation (`ws://127.0.0.1:3881`) is offline; workstation sync errors are surfaced non-fatally in `#settingsAuthFeedback`.
- Full `wxtz-pair:` device pairing codes are shown only once inside `#issuedDeviceBanner`; refreshing `admin.getSettingsSnapshot` only returns the masked `tokenPreview`.
