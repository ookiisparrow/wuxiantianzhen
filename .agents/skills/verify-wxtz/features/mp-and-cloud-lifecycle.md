# Mini-Program to cloud full lifecycle

Verifies end-to-end cross-role transitions via `POST /wxtz-api`: `mp-buyer` order & ready-stock lock, `webhook.wxpay`, `cron.dispatchTick`, `mp-weaver` offer acceptance (`offered -> awaiting_seal` without double yarn deduction) & bag QR sealing, `webhook.kuaidi100`, tickets, and daily/weekly crons.

## Sub-features

- `mp-buyer` flow: `auth.login` (server-verified `phoneCode`; plaintext `phone` rejected with `FORBIDDEN`), `buyer.saveAddress`, `buyer.createOrder` (`ready_stock` CAS lock), and `webhook.wxpay`.
- Dispatch & weaver flow: `cron.dispatchTick`, `weaver.dashboard`, `weaver.respondOffer`, `weaver.sealAndSubmit` (creates `shipments` with `kuaidi100TaskId` & `kuaidi100OrderId`), `webhook.kuaidi100` (`picked_up -> signed`), and `weaver.submitTicket` / `admin.resolveTicket`.
- Boundary & governance: `mp-buyer` / `mp-weaver` calls to `cron.*` or `webhook.*` return `FORBIDDEN`; `cron.dailyDueAndStockAlert`, `cron.weeklyGovernance`, and `cron.dailySettleAndReconcile` (`mismatches: []`).

## How to get to it (user POV)

- Buyer orders in `mp-buyer`, WeChat Pay & timer dispatch to `mp-weaver`, weaver seals & ships, and operator inspects the parcel on `button[data-tab="inbox"]`.

## Driving it with ego-browser and control-wxtz

1. Call `auth.login` (`--role mp-buyer --openid oid_b_e2e`, payload `{"phoneCode":"wx_phone_13955556666"}`) and `buyer.saveAddress`; verify plaintext `phone` and `--action cron.dispatchTick --allow-error true` both fail with `FORBIDDEN`.
2. Call `buyer.createOrder` (`productId: "prod_sasa_ready"`, `qty: 1`), then `--role internal --action webhook.wxpay` and `--action cron.dispatchTick`.
3. Inspect `orderPackages` for `assignedWeaverId`, call `weaver.respondOffer` (`decision: "accept"`) and `weaver.sealAndSubmit` (`bagStickerCode` + `sealedPhotoFileId`) as that weaver's openid.
4. Advance `webhook.kuaidi100` (legacy `state: "picked_up"` or official Kuaidi100 push `status: 10` then `status: 13`), then run `cron.weeklyGovernance` and `cron.dailySettleAndReconcile` (`mismatches: []`).

## Gotchas

- `mp-buyer` and `mp-weaver` share unified `users` (`usr_<id>`) by phone; `assertNotSelfOrder` blocks dispatching a weaver's own buyer order, so use a distinct buyer phone.
- Ready-stock locks commit on `webhook.wxpay` and decrement `availableQty`/`reservedQty` via CAS on `weaver.respondOffer`.
