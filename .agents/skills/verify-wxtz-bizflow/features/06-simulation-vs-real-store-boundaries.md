# 06. Local Simulation vs. Real-Store First-Wave Boundaries

Explicitly separates operations that MUST stay inside local simulation from real-world store, logistics, Mini-Program, and banking checks that MUST be watched manually during the real store's first wave (and enforces the stop-before-release line).

## Sub-features

- `bf-sim-only-redlines`: Operations strictly forbidden on production Doudian or `cloud1-d8g0zdtwsc86f0ed8` (test order creation, self-buying, virtual refund/cancel drills, time-travel cron acceleration, chaos fault injection, mock webhooks).
- `bf-real-store-preopen-switches`: Three mandatory real Doudian store switches before selling (`合并寄件设置 -> 自动合并` OFF, `地址库 -> 发货地配置` = `系统计算发货地`, single-SKU `自动发货设置` ON).
- `bf-first-wave-manual-watch`: Mandatory `autopilotMode: "confirm_once"` human-watched first 1–2 waves covering live DOM/RPC drift, carrier tier pricing, 500-address SMS OTP, courier paper-label privacy masking, rural 17:00 pickup SLA, parcel `.xlsx` `揽件时间` field audit, real MP device upload/subscription messages, and real corporate bank transfer receipts.
- `bf-pre-release-stop`: Pre-release verification stops cleanly with local evidence + green `npm run verify` + intact `verify-wxtz`; actual production deploy requires explicit user confirmation via [release-wxtz](../../release-wxtz/SKILL.md).

## How to get to it (user POV)

- Before any release touching fulfillment, workstation automation, or settlement, the operator reviews this checklist alongside `.verify-artifacts/bizflow-<RUN_ID>/summary.json` and [05-待办与风险.md](../../../../docs/05-待办与风险.md) / [02-调研记录.md](../../../../docs/02-调研记录.md).
- On real store launch day, the operator keeps the workstation in `confirm_once` mode in Admin Web Console (`settings` -> `auto`) for the first 1–2 waves.

## Driving it with control-bizflow and ego-browser

Preconditions:

- Stages `01` through `05` passed on the isolated local stack and `cleanup --run-id <RUN_ID>` verified proof artifacts remain intact.

- **Confirm local-only isolation during run.** Check `00-doctor.json` and `doctor` output: `isolation.simOnly === true`, `isolation.loopbackTwin === true`, and `dataDir` is under `/tmp/wxtz-bizflow-<RUN_ID>/`.
- **Confirm local-only chaos/sim coverage.** For deeper workstation chaos (Snapshot 2 ambush, SIGKILL WAL crash, TTGCaptcha hang, CSRF 10010, 10008 auth expiry, hot-folder dedup), run `./scripts/with-node.sh node scripts/sim/run-plan-a-twin.ts` (never against a real store).
- **Confirm real-store manual-watch checklist is handed off before release.** Verify the operator handoff explicitly lists all 6 real-store manual-watch items:
  1. Real Doudian 3 switches verified (auto-combine OFF, system-calculated origin ON, auto-ship on pickup).
  2. Workstation kept on `confirm_once` for first 1–2 real waves (inspect carrier tier freight quote, address alias mapping, and SMS OTP on new weaver address creation within the 500-address cap).
  3. First genuine customer order paper-label privacy masking & rural 17:00 same-day pickup verified by weaver/courier photo (strictly no self-buy).
  4. Real Doudian export gates watched (order history SMS verification, 5-min billing export cooldown, parcel center `.xlsx` `揽件时间` non-empty check, captcha/session-expired human resume).
  5. Real device `mp-weaver` trial/prod build tested (`wx.getPhoneNumber`, photo upload to production CloudBase storage, privacy guide items, subscription message + SMS fallback).
  6. Real corporate bank client batch upload executed, remittance receipts & bounces reconciled manually before clicking `#btnSettleConfirm`, and `WXTZ_BANK_CRYPTO_KEY` cold-backed up offline.

## Gotchas

- **Never equate local twin PASS with real-store DOM immunity**: Doudian frontend RPC/DOM and WAF policies change without notice; `confirm_once` on the first 1–2 real waves catches drift before any waybill is booked blindly.
- **Zero-test-data rule on production**: Never inject synthetic orders, weavers, or settlement batches into `cloud1-d8g0zdtwsc86f0ed8`.
- **Pre-release stop line**: Do not run `npm run release:deploy`, `tcb deploy`, or push tags from this verification skill. Hand off verified artifacts and stop before deployment.
