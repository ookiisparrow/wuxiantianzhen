# Shipping overview, 10s arbitration, and funnel approval

Shipping overview, 10s arbitration, and funnel approval let operations view live ready-to-ship and manual-hold parcels, resolve 2-hour SLA escalated blind photo reviews in one click, and activate Step 4 candidate weavers upon online cooperation contract confirmation with zero deposit.

## Sub-features

- `ship-live-overview` renders live `ready_to_ship` (`pkg_ready_seed_01`), `manual_hold` (`pkg_hold_seed_01`) with inline `admin.reassignManualHold`, pending platform starter kits (`#starterKitList` -> `admin.shipStarterKit`), and Douyin logistics JSON back-import (`#douyinLogisticsJson` -> `admin.importDouyinLogistics`).
- `funnel-10s-arbitrate` approves escalated review `rev_sla_seed_01`, moving `pkg_review_seed_01` from `photo_review` to `awaiting_seal`.
- `funnel-approve-contract` confirms cooperation contract signing (`v2026.11`) with zero deposit, activates `usr_hz_candidate_01` as `WV-JZH-018` in the `mp` pool, and queues `starterKitStatus: "pending_pack"` in `#starterKitList`.
- `after-sale-and-return-station` surfaces pending refunds, Douyin 7-day return-station two-stage payout (`#retPkgId` / `#btnRecordDouyinReturn` / `#afterSaleList`), and courier loss claim recovery in Workspace ④.

## How to get to it (user POV)

- Click `③ 中通吉分组待打单 & 卡单` (`button[data-panel="ws-ship"]`) to inspect `#readyShipGroups` and `#manualHoldList`.
- Click `④ 漏斗终验/签约 & 10s仲裁` (`button[data-panel="ws-funnel"]`) to click `10秒通过` in `#arbitrateList` and `确认协议签署 · 正式开通织女（零押金）` (`#btnApproveWeaver`).

## Driving it with ego-browser and control-wxtz

Preconditions:

- Console is connected to live `wxtz-api`.
- Baseline seed includes `pkg_ready_seed_01`, `pkg_hold_seed_01`, `rev_sla_seed_01` (`needs_admin`), and `usr_hz_candidate_01` (`pending_contract`).

- **Inspect Workspace ③.** Click `button[data-panel="ws-ship"]` (`{ label: "open shipping workspace" }`). Wait until `#readyShipGroups` contains `pkg_ready_seed_01` and `#manualHoldList` contains `pkg_hold_seed_01`.
- **10-second SLA arbitration in Workspace ④.** Click `button[data-panel="ws-funnel"]` (`{ label: "open funnel and arbitration tab" }`). Wait until `#arbitrateList` shows `rev_sla_seed_01`. Click `button[data-rev="rev_sla_seed_01"][data-approve="true"]` (`{ label: "approve escalated photo review" }`). The row updates to `✅ 已完成 10 秒仲裁 (rev_sla_seed_01)：通过并解锁扫码装袋`.
- **Approve zero-deposit contract signing.** Verify `#funnelUserId` is `usr_hz_candidate_01`, `#funnelWeaverNo` is `WV-JZH-018`, and `#funnelContractVer` is `v2026.11`, then click `#btnApproveWeaver` (`{ label: "approve weaver contract" }`). `#funnelResult` updates to `🎉 已确认协议 (v2026.11) 签署并正式开通织女 WV-JZH-018（零押金 · 初始排产池：mp）！`.
- **Mutation proof.** Run `control-wxtz.mjs inspect --run-id <RUN_ID> --collection orderPackages --id pkg_review_seed_01` (`status === "awaiting_seal"`), `--collection users --id usr_hz_candidate_01` (`funnelStage === "approved"`, `weaverNo === "WV-JZH-018"`, `contractVersion === "v2026.11"`), and `--collection recruitFunnel --id funnel_usr_hz_candidate_01` (`stage === "approved"`, `depositStatus === "abolished"`). Capture screenshot `.verify-artifacts/<RUN_ID>/ws-funnel.png`.

## Gotchas

- Clicking `button[data-panel="ws-funnel"]` triggers `refreshOverview()`, which re-renders `#arbitrateList` from live `admin.overview`. Wait for `button[data-rev="rev_sla_seed_01"]` before clicking so the refresh does not replace the DOM node mid-click.
- `admin.funnelApproveContract` and `weaver.signContract` require the candidate's `recruitFunnel.stage` to be `"pending_contract"`; calling either a second time on an already-approved user returns `INVALID_STATE_TRANSITION`.
