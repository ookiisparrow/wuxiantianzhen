# Out-of-Order WeChat Pay & Kuaidi100 Webhooks TLA+ Model

Formal TLA+ model covering `handleWxPaySuccessWebhook`, `requestMpBuyerRefund`, `reconcileStuckRefundingDocs`, `sweepExpiredUnpaidOrdersCore`, `isStaleCourierCallback` + `handleKuaidi100Webhook`, `scheduleMpPickupForShipment`, `cancelShipmentAndEscalateManualHold`, and `orderLifecycle` status advancement (`packages/cloud/src/services/buyerMall.ts`, `packages/cloud/src/services/buyerMall/sweeps.ts`, `packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts`, `packages/cloud/src/services/fulfillment/pickupOps.ts`, `packages/cloud/src/kit/orderLifecycle.ts`).

- **Run**: `./scripts/with-node.sh node scripts/formal/check-webhook-out-of-order.mjs`
- **Statechart check**: `./scripts/with-node.sh node formal/webhook-out-of-order/view.mjs --check`
- **Full guide, covered files, bounds, and sync steps**: [.agents/skills/verify-webhook-out-of-order-formal/SKILL.md](../../.agents/skills/verify-webhook-out-of-order-formal/SKILL.md)
- **Model**: [WebhookOutOfOrder.tla](WebhookOutOfOrder.tla)
- **Configs**: [WebhookOutOfOrder.cfg](WebhookOutOfOrder.cfg) (main model, all 5 invariants must PASS), [mutants/](mutants/) (6 mutants; each must FAIL on its target invariant)
