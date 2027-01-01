# Mini-Program to cloud full lifecycle

Verifies end-to-end cross-role transitions via `POST /wxtz-api`: `mp-buyer` catalog/order/refund/restock/ticket flows, `webhook.wxpay`, `cron.dispatchTick`, `mp-weaver` dashboard/accept/pattern/yarn/seal/exit/ticket flows, `webhook.kuaidi100`, `system.health`, and all 5 cron triggers.

## Sub-features

- **Auth & `mp-buyer` flow (11 `buyer.*` actions)**: `auth.login` (server-verified `phoneCode`; plaintext `phone` rejected under `--strict-auth`), `buyer.listCatalog`, `buyer.saveAddress`, `buyer.checkSellability`, `buyer.createOrder` (`ready_stock` CAS lock + optional `preferredWeaverShortCode` repeat dispatch), `buyer.listOrders` (double-blind `省份 · 7位永久短码` projection), `buyer.confirmReceipt`, `buyer.requestRefund` (`in_transit_intercept` for shipped packages), `buyer.subscribeRestock`, `buyer.submitTicket`, `buyer.myTickets`, and `buyer.claimPassport` (bag-card QR passport claim).
- **`mp-weaver` fulfillment, yarn & account flow (20 actions; 7 onboarding/QC actions live in `photo-qc-and-reviewer.md`)**: `weaver.dashboard`, `weaver.saveBankCard`, `weaver.saveAddress`, `weaver.respondOffer`, `weaver.getHeadPattern`, `weaver.getPatternSignedUrl`, `weaver.releaseOrder`, `weaver.sealAndSubmit`, `weaver.reportTrackingNo`, `weaver.verifyWaybillByTrackingNo`, `weaver.reportCourierNoShow`, `weaver.resolveEarlyRefundChoice`, `weaver.saveYarnDraft`, `weaver.submitYarnClaim`, `weaver.cancelYarnClaim`, `weaver.confirmYarnReceived`, `weaver.setAcceptingOrders`, `weaver.requestExit`, `weaver.submitTicket`, and `weaver.myTickets`.
- **Webhooks, health & all 5 cron triggers**: `system.health`, `webhook.wxpay`, `webhook.kuaidi100`, `cron.dispatchTick`, `cron.fiveMinuteWatchdog`, `cron.dailySettleAndReconcile`, `cron.dailyDueAndStockAlert`, and `cron.weeklyGovernance` (`mp-buyer` / `mp-weaver` calls to `cron.*` or `webhook.*` return `FORBIDDEN`).

## How to get to it (user POV)

- Buyer browses & orders in `mp-buyer`, WeChat Pay & cron dispatch to `mp-weaver`, weaver seals & ships, and operator inspects the parcel on `button[data-tab="inbox"]` (or run `npm run verify:mp` / `npm run verify:e2e`).

## Driving it with ego-browser and control-wxtz

1. Call `system.health` (`--role public`), `buyer.listCatalog`, `buyer.checkSellability` (`{"productId":"prod_sasa_ready","qty":1}`), `auth.login` (`--role mp-buyer --openid oid_b_e2e`, payload `{"phoneCode":"wx_phone_13977778888"}`), and `buyer.saveAddress`; verify plaintext `phone` and `--role mp-buyer --action cron.dispatchTick --allow-error true` (explicit `--role mp-buyer`, since default `--role admin` is allowed) both fail with `FORBIDDEN`.
2. Call `buyer.createOrder` (`{"productId":"prod_sasa_ready","receiverAddrId":"<ADDR_ID>","qty":1}`), verify `buyer.listOrders`, then `--role internal --action webhook.wxpay --payload '{"orderId":"<ORD_ID>","wxTransactionId":"WX_001"}'` and `--role internal --action cron.dispatchTick` (pass `--now-ms` inside `08:00–21:00 CST` AND strictly `>= pkg.dispatchableAt` — if running after 21:00 CST, use tomorrow's 11:00 CST!).
3. Inspect `orderPackages` for `assignedWeaverId`, call `weaver.dashboard`, `weaver.respondOffer` (`decision: "accept"` — ready-stock parcels jump directly to `awaiting_seal`), and `weaver.sealAndSubmit` (unused weaver `bagStickerCode` or `EMG-*` + `cloud://` `sealedPhotoFileId`) as that weaver's openid. Verify `weaver.getHeadPattern` / `weaver.getPatternSignedUrl` on a `making` queue-head package (e.g. seeded `pkg_making_demo_01` as `oid_w_live_01` or a `prod_sasa_mto` order; calling them on an `awaiting_seal` ready-stock parcel returns `FORBIDDEN`).
4. Advance `webhook.kuaidi100` (`state: "picked_up"` then `state: "signed"`), or test `buyer.claimPassport`, `buyer.confirmReceipt` / `buyer.requestRefund` / `buyer.subscribeRestock` and `weaver.saveYarnDraft` / `weaver.submitYarnClaim` / `weaver.cancelYarnClaim` / `weaver.confirmYarnReceived` (on fresh seed, `usr_w_live_01` must cancel seeded `claim_usr_w_live_01_2026W48` before re-submitting `>= 3` skeins, and `admin.exportSupplierYarnCsv` must mark a claim `dispatched` before `weaver.confirmYarnReceived`).
5. Run `cron.fiveMinuteWatchdog`, `cron.dailyDueAndStockAlert`, `cron.weeklyGovernance`, and `cron.dailySettleAndReconcile` (`mismatches: []`).

## Gotchas

- `mp-buyer` and `mp-weaver` share unified `users` (`usr_<id>`) by phone; `assertNotSelfOrder` blocks dispatching a weaver's own buyer order, so use a distinct buyer phone.
- Ready-stock locks decrement `availableQty` and increment `reservedQty` on `buyer.createOrder`, mark `reservations[].paid = true` on `webhook.wxpay`, and decrement `reservedQty` (`availableQty` net `0`) via CAS on `weaver.respondOffer`.
- `cron.dispatchTick` enforces `08:00–21:00 CST` and `pkg.dispatchableAt <= nowUtcMs`; outside daytime CST, pass a future daytime `--now-ms`.
- `weaver.dashboard` `incomeEntries[]` separates returned-package fulfillment status (`returned`) from actual ledger payout progress via `paidCraftFeeFen` and `returnPayoutStage` (`advance_unpaid` / `resale_unpaid` / `partial_paid` / `settled`); bounced bank payouts leave `paidCraftFeeFen` unchanged so unpaid returned entries never display as paid.
