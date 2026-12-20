# Mini-Program to cloud full lifecycle

Verifies end-to-end cross-role transitions via `POST /wxtz-api`: `mp-buyer` catalog/order/refund/restock/ticket flows, `webhook.wxpay`, `cron.dispatchTick`, `mp-weaver` dashboard/accept/pattern/yarn/seal/exit/ticket flows, `webhook.kuaidi100`, `system.health`, and all 5 cron triggers.

## Sub-features

- **Auth & `mp-buyer` flow (11 `buyer.*` actions)**: `auth.login` (server-verified `phoneCode`; plaintext `phone` rejected under `--strict-auth`), `buyer.listCatalog`, `buyer.saveAddress`, `buyer.checkSellability`, `buyer.createOrder` (`ready_stock` CAS lock + optional `preferredWeaverShortCode` repeat dispatch), `buyer.listOrders` (double-blind `省份 · 7位永久短码` projection), `buyer.confirmReceipt`, `buyer.requestRefund` (`in_transit_intercept` for shipped packages), `buyer.subscribeRestock`, `buyer.submitTicket`, `buyer.myTickets`, and `buyer.claimPassport` (bag-card QR passport claim).
- **`mp-weaver` fulfillment, yarn & account flow (20 actions; 7 onboarding/QC actions live in `photo-qc-and-reviewer.md`)**: `weaver.dashboard`, `weaver.saveBankCard`, `weaver.saveAddress`, `weaver.respondOffer`, `weaver.getHeadPattern`, `weaver.getPatternSignedUrl`, `weaver.releaseOrder`, `weaver.sealAndSubmit`, `weaver.reportTrackingNo`, `weaver.verifyWaybillByTrackingNo`, `weaver.reportCourierNoShow`, `weaver.resolveEarlyRefundChoice`, `weaver.saveYarnDraft`, `weaver.submitYarnClaim`, `weaver.cancelYarnClaim`, `weaver.confirmYarnReceived`, `weaver.setAcceptingOrders`, `weaver.requestExit`, `weaver.submitTicket`, and `weaver.myTickets`.
- **Webhooks, health & all 5 cron triggers**: `system.health`, `webhook.wxpay`, `webhook.kuaidi100`, `cron.dispatchTick`, `cron.fiveMinuteWatchdog`, `cron.dailySettleAndReconcile`, `cron.dailyDueAndStockAlert`, and `cron.weeklyGovernance` (`mp-buyer` / `mp-weaver` calls to `cron.*` or `webhook.*` return `FORBIDDEN`).

## How to get to it (user POV)

- Buyer browses & orders in `mp-buyer`, WeChat Pay & cron dispatch to `mp-weaver`, weaver seals & ships, and operator inspects the parcel on `button[data-tab="inbox"]` (or run `npm run verify:mp` / `npm run verify:e2e`).

## Driving it with ego-browser and control-wxtz

1. Call `system.health`, `buyer.listCatalog`, `buyer.checkSellability`, `auth.login` (`--role mp-buyer --openid oid_b_e2e`, payload `{"phoneCode":"wx_phone_13977778888"}`), and `buyer.saveAddress`; verify plaintext `phone` and `--action cron.dispatchTick --allow-error true` both fail with `FORBIDDEN`.
2. Call `buyer.createOrder` (`productId: "prod_sasa_ready"`, `qty: 1`), verify `buyer.listOrders`, then `--role internal --action webhook.wxpay` and `--action cron.dispatchTick`.
3. Inspect `orderPackages` for `assignedWeaverId`, call `weaver.dashboard`, `weaver.respondOffer` (`decision: "accept"`), `weaver.getHeadPattern` / `weaver.getPatternSignedUrl`, and `weaver.sealAndSubmit` (`bagStickerCode` + `sealedPhotoFileId`) as that weaver's openid.
4. Advance `webhook.kuaidi100` (`state: "picked_up"` then `state: "signed"`), or test `buyer.claimPassport`, `buyer.confirmReceipt` / `buyer.requestRefund` / `buyer.subscribeRestock` and `weaver.saveYarnDraft` / `weaver.submitYarnClaim` / `weaver.cancelYarnClaim` / `weaver.confirmYarnReceived`.
5. Run `cron.fiveMinuteWatchdog`, `cron.dailyDueAndStockAlert`, `cron.weeklyGovernance`, and `cron.dailySettleAndReconcile` (`mismatches: []`).

## Gotchas

- `mp-buyer` and `mp-weaver` share unified `users` (`usr_<id>`) by phone; `assertNotSelfOrder` blocks dispatching a weaver's own buyer order, so use a distinct buyer phone.
- Ready-stock locks commit on `webhook.wxpay` and decrement `availableQty`/`reservedQty` via CAS on `weaver.respondOffer`.
