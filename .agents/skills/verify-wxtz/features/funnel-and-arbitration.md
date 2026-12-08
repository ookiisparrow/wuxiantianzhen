# Shipping overview, 10s arbitration, and funnel approval

Shipping overview, 10s arbitration, and funnel approval let operations view live ready-to-ship and manual-hold parcels, resolve 2-hour SLA escalated blind photo reviews in one click, and activate Step 4 candidate weavers upon online cooperation contract confirmation with zero deposit.

## Sub-features

- `ship-live-overview` renders live Doudian weaver-grouped dispatch cards (`#readyShipGroups`, 7-char province short code, multi-package risk badges, 1-click copy for `commaOrderIds` & `weaverNo`), the Doudian 500 address-book sync / `dirty_addr_changed` circuit-breaker queue (`#doudianAddressTodoList` -> `admin.syncWeaverDoudianAddress`, with Lock 1 zero-in-flight guard before `cold_evicted`/`retired`), `manual_hold` (`pkg_hold_seed_01`) with inline `admin.reassignManualHold`, pending platform starter kits (`#starterKitList` -> `admin.shipStarterKit`), zero-dep `.xlsx/.csv` `包裹中心` multi-anomaly dedupe & strict `揽件时间` pickup-vs-shipped import (`#douyinParcelFile` / `#douyinLogisticsJson` -> `admin.importDouyinLogistics`), and 15-column `在线寄件账单` dual-row postage reconciliation (`#douyinBillFile` / `#btnReconcileBills` -> `admin.reconcileDouyinShippingBills`).
- `doudian-waybill-and-xray-api` exposes `weaver.reportTrackingNo` (Plan 1 barcode verification against `pickup_scheduled` shipments), `admin.listDoudianDispatchQueue`, and privacy-safe `admin.lookupOrderFulfillmentCard`.
- `funnel-10s-arbitrate` approves escalated review `rev_sla_seed_01`, moving `pkg_review_seed_01` from `photo_review` to `awaiting_seal`.
- `funnel-approve-contract` confirms cooperation contract signing (`v2026.11`) with zero deposit, activates `usr_hz_candidate_01` with an auto-allocated 7-char province short code (e.g. `ZJ26101`, or an explicit valid code like `ZJ26108`) in the `live`/`mp` pool, and queues `starterKitStatus: "pending_pack"` in `#starterKitList`.
- `after-sale-and-return-station` surfaces pending refunds, Douyin 7-day return-station two-stage payout (`#retPkgId` / `#btnRecordDouyinReturn` / `#afterSaleList`), and courier loss claim recovery in Workspace ④.

## How to get to it (user POV)

- Click `③ 抖店在线寄件台 & 物流回流` (`button[data-panel="ws-ship"]`) to inspect `#readyShipGroups`, `#doudianAddressTodoList`, `#douyinParcelFile`, `#douyinBillFile`, and `#manualHoldList`.
- Click `④ 漏斗终验/签约 & 10s仲裁` (`button[data-panel="ws-funnel"]`) to click `10秒通过` in `#arbitrateList` and `确认协议签署 · 正式开通织女（零押金）` (`#btnApproveWeaver`).

## Driving it with ego-browser and control-wxtz

Preconditions:

- Console is connected to live `wxtz-api`.
- Baseline seed includes `pkg_ready_seed_01`, `pkg_hold_seed_01`, `rev_sla_seed_01` (`needs_admin`), and `usr_hz_candidate_01` (`pending_contract`).

- **Inspect & drive Workspace ③.** Click `button[data-panel="ws-ship"]` (`{ label: "open shipping workspace" }`). Wait until `#readyShipGroups` renders `D1-WV-JZH-001` (or `pkg_ready_seed_01`) and `#manualHoldList` contains `pkg_hold_seed_01`. Optionally verify `#doudianAddressTodoList` sync (`button[data-addr-sync="synced"]`), upload a real 16-column `包裹中心` `.xlsx` into `#douyinParcelFile` -> `#btnImportDouyinLogistics` (empty `揽件时间` keeps package `ready_to_ship` & sets `shipments` -> `pickup_scheduled`; non-empty `揽件时间` deduplicates multi-anomaly rows and advances `ready_to_ship -> shipped` & `in_transit`), and upload a 15-column `在线寄件账单` `.xlsx` into `#douyinBillFile` -> `#btnReconcileBills` to persist summed `shippingCostFen`.
- **10-second SLA arbitration in Workspace ④.** Click `button[data-panel="ws-funnel"]` (`{ label: "open funnel and arbitration tab" }`). Wait until `#arbitrateList` shows `rev_sla_seed_01`. Click `button[data-rev="rev_sla_seed_01"][data-approve="true"]` (`{ label: "approve escalated photo review" }`). The row updates to `✅ 已完成 10 秒仲裁 (rev_sla_seed_01)：通过并解锁扫码装袋`.
- **Approve zero-deposit contract signing.** Verify `#funnelUserId` is `usr_hz_candidate_01`, `#funnelWeaverNo` defaults to empty (for automatic 7-char short code allocation, e.g. `ZJ26101`, or fill a valid `ZJ` code such as `ZJ26108`), and `#funnelContractVer` is `v2026.11`, then click `#btnApproveWeaver` (`{ label: "approve weaver contract" }`). `#funnelResult` updates to `🎉 已确认协议 (v2026.11) 签署并正式开通织女 ZJ26101` (or the explicit code entered).
- **Mutation proof.** Run `control-wxtz.mjs inspect --run-id <RUN_ID> --collection orderPackages --id pkg_review_seed_01` (`status === "awaiting_seal"`), `--collection users --id usr_hz_candidate_01` (`funnelStage === "approved"`, `weaverNo` matches `/^ZJ26[1-35-9][0-35-9]{2}$/`, `contractVersion === "v2026.11"`), and `--collection recruitFunnel --id funnel_usr_hz_candidate_01` (`stage === "approved"`, `depositStatus === "abolished"`). Capture screenshot `.verify-artifacts/<RUN_ID>/ws-funnel.png`.

## Gotchas

- Clicking `button[data-panel="ws-funnel"]` triggers `refreshOverview()`, which re-renders `#arbitrateList` from live `admin.overview`. Wait for `button[data-rev="rev_sla_seed_01"]` before clicking so the refresh does not replace the DOM node mid-click.
- `admin.funnelApproveContract` and `weaver.signContract` require the candidate's `recruitFunnel.stage` to be `"pending_contract"`; calling either a second time on an already-approved user returns `INVALID_STATE_TRANSITION`.
