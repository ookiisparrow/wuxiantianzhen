---
name: verify-webhook-out-of-order-formal
description: "对「微信支付/快递100 乱序与重放回调 × 过期 _rN/taskId 并发防护 × 终态单调性」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改微信支付回调、超时关单、退款巡检、快递100 回调或上门取件调度（packages/cloud/src/services/buyerMall.ts / packages/cloud/src/services/buyerMall/sweeps.ts / packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts / packages/cloud/src/services/fulfillment/pickupOps.ts / packages/cloud/src/kit/orderLifecycle.ts）时，必须读取并运行本技能。"
---

# 微信支付 × 快递100 乱序回调 × 世代围栏 × 终态单调 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举单笔订单（现货与按单排产双路径）在超时关单、现货锁被抢、重复微信支付回调、派单前秒退与失败重试、多代快递100 预约（`t0` / `t1`）、事务前预检与事务内复检并发交错下的全部可达状态。

- **SYNC_COMMIT**：`73f95ca`（基线祖先提交；`--drift-only` 同时校验非模型 Tier-1 源码自该提交起无新提交，与 `SYNC_COVERED_SHA256` 共同校验）。
- **SYNC_COVERED_SHA256**：`e3c28d8072818f05195e81a5c802d05f7a110816707216514ed36e35fc121ff0`（仅在确认 `formal/webhook-out-of-order/WebhookOutOfOrder.tla` 与当前受覆盖源码一致并跑通全量 TLC 检验后，同步更新本字段与 [scripts/formal/check-webhook-out-of-order.mjs](../../../scripts/formal/check-webhook-out-of-order.mjs) 中的 `SYNC_COVERED_SHA256` 与 `SYNC_COMMIT`）。
- **结果解读约定**：凡读取任意一次 TLC 检验结果（主配置违例反例、突变体反例或状态转移图），**必须使用 `/statechart` 技能解读**。

---

## 1. 触发范围与一键命令

双层漂移校验（Dual-Tier）、SANY 语法校验与 `SKILL.md` 一致性（`SYNC_COMMIT`、`SYNC_COVERED_SHA256`、7 个 Tier-1 根文件与 10 个 Tier-2 壳文件）由 [scripts/formal/check-webhook-out-of-order.mjs](../../../scripts/formal/check-webhook-out-of-order.mjs) 作为唯一代码真源并已接入 `npm run verify`（`--drift-only`）：

**Tier-1（7 个根文件 + 6 个 `mutants/*.cfg` = 13 文件非传递 SHA-256 + fail-closed 相对 sidecar 白名单 `TIER1_ALLOWED_SUPPORT_IMPORTS`）**：
- `packages/cloud/src/services/buyerMall.ts`
- `packages/cloud/src/services/buyerMall/sweeps.ts`
- `packages/cloud/src/services/fulfillment/kuaidi100Webhook.ts`
- `packages/cloud/src/services/fulfillment/pickupOps.ts`
- `packages/cloud/src/kit/orderLifecycle.ts`
- `formal/webhook-out-of-order/WebhookOutOfOrder.tla`
- `formal/webhook-out-of-order/WebhookOutOfOrder.cfg`

任何 Tier-1 文件新增未列出的本地相对 import（含 `.js -> .ts`、`@wxtz/shared/*` 子路径或不可解析的动态 `import()`）都会立即触发 fail-closed 漂移阻断。

**Tier-2（10 个命令式壳文件 / 20 条 `lexJsTs` 词法不变式 `TIER2_SHELL_GUARDS`）**：
- `packages/cloud/src/kit/ids.ts`（`ledgerKeyPay` 按 `pay:${orderId}` 确定性生成收款凭证幂等键）
- `packages/cloud/src/kit/ledger.ts`（`postLedgerEntry` 事务内查重与 `DUPLICATE_IDEMPOTENCY_KEY` 幂等收敛、`postLedgerPair` 透传调用方 `_id`）
- `packages/shared/src/status.ts`（`SHIPMENT_STATUS_SPEC` 保持 `signed`/`lost_or_damaged`/`cancelled` 严格终态、`ORDER_STATUS_SPEC` 保留 `closed -> paid` 晚到恢复与 `refunded` 终态、`REFUND_STATUS_SPEC` 保留 `refunding <-> failed` 重试与 `succeeded` 终态）
- `packages/cloud/src/kit/transition.ts`（`transitionStatus` 强制 `canTransition` + 状态/版本 CAS、`transitionOrderStatus` 强制守卫与订单状态表、`reconcileCancelledShipmentPickupTx` 严限仅 `cancelled` 源态恢复至 `pickup_scheduled`/`in_transit`/`signed`）
- `packages/cloud/src/kit/stockLock.ts`（`commitPaidStockReservationStrict` 在库存锁过期回收时返回 `exhausted` 并清理过期 `reservedStockDocId`、`releaseReservationsByDocIdsTx` 释放预占并清订单指针）
- `packages/cloud/src/services/fulfillment/sharedHelpers.ts`（`CLEAR_PICKUP_TASK_PATCH` 重置取件世代时清空 `kuaidi100TaskId`/`kuaidi100OrderId`/`pickupSchedulingLockAt`/`trackingNo`）
- `packages/cloud/src/services/buyerMall/helpers.ts`（`executeWxRefundWithRevert` 明确失败转 `failed` 并告警、`resolvePendingRefundByAdmin` 覆盖 `refunding`/`failed` 核销与查单、幂等记账、标订单 `refunded` 与退款 `succeeded`）
- `packages/cloud/src/runtime/routes/system.ts`（`webhook.wxpay` 与 `webhook.kuaidi100` 拒绝小程序端直调并接入验签与服务处理器、`cron.fiveMinuteWatchdog` 接入未付关单与卡滞退款巡检）
- `packages/cloud/src/services/systemOpsService.ts`（`handleWxPayWebhookRoute` 验签/金额/商户号校验并转发支付与退款事件、`verifyAndNormalizeKuaidi100Webhook` 验签并标准化快递回调）
- `packages/cloud/src/kit/inMemoryDb.ts`（`MemoryDocBase` 的 `insertDoc` 判重与 `atomicUpdateDoc` 冻结快照守卫语义）

`--drift-only` 同时执行 `git rev-list <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`（仅针对 Tier-1 非模型源码，过滤 `.tla` / `.cfg` / `.mmd` / `README.md`）。

完整模型检验命令：

```bash
./scripts/with-node.sh node scripts/formal/check-webhook-out-of-order.mjs
```

常用调试参数：
- `node scripts/formal/check-webhook-out-of-order.mjs --bootstrap-only`：下载并校验固定版本 JDK 与 `tla2tools.jar`。
- `node scripts/formal/check-webhook-out-of-order.mjs --drift-only`：仅跑 Tier-1 非传递哈希、Tier-1 相对 sidecar 白名单、Tier-2 词法不变式、配置/突变体完整性、`SKILL.md` 一致性、`SYNC_COMMIT` 新鲜度与 SANY 语法检查。
- `node scripts/formal/check-webhook-out-of-order.mjs --cfg-only`：仅校验 `WebhookOutOfOrder.cfg` 与 `mutants/*.cfg`。
- `node scripts/formal/check-webhook-out-of-order.mjs --allow-drift`：仅在本地迭代修改模型期间临时忽略漂移。
- `node scripts/formal/check-webhook-out-of-order.mjs --main-only --trace` / `--mutant <name> --trace`：打印原始反例轨迹。

---

## 2. 安全性质与突变体

模型 [formal/webhook-out-of-order/WebhookOutOfOrder.tla](../../../formal/webhook-out-of-order/WebhookOutOfOrder.tla) 检验 5 条核心不变式（另含 `CHECK_DEADLOCK TRUE`）：

1. **`TypeOK`**：全部状态变量落入定义域。
2. **`PayLedgerIdempotent`**：同一订单的 `mp_pay` 收款凭证最多入账一次，且已付/已履约/已退款状态与单次入账严格对应。
3. **`LatePayNeverDispatchesSilently`**：订单超时关单后晚到支付，或现货订单（`ready_stock`）库存锁过期被回收后晚到支付，必须转入 `manual_hold` 并同步写告警与挂起原因，绝不静默进入 `waiting_dispatch`。
4. **`StaleCourierGenerationIgnored`**：旧 `_rN` 重试批次或 `taskId` 不匹配的快递100 回调（含事务前预检通过后并发切换世代的 TOCTOU 竞态）绝不改动新运单。
5. **`ShipmentMonotonicAfterTerminal`**：`signed` / `lost_or_damaged` 终态绝不回退；`cancelled` 运单仅在收到实测 `picked_up` 或 `signed` 时恢复对账并同时标记 `picked_up_after_cancelled` 异常与告警。

**主配置与 6 个突变体**（见 `formal/webhook-out-of-order/WebhookOutOfOrder.cfg` 与 `mutants/`）：
- 主配置开启全部 6 个守卫布尔常量（`G_PayLedgerIdempotent`、`G_LatePayManualHold`、`G_CheckTaskId`、`G_CheckGenGuard`、`G_RecheckInTx`、`G_MonotonicTerminal`），**5 条不变式必须全绿 PASS 且 0 死锁**。
- 6 个突变体必须各自触发预期违例：
  - `formal/webhook-out-of-order/mutants/no_pay_ledger_idempotency.cfg` → `PayLedgerIdempotent`
  - `formal/webhook-out-of-order/mutants/no_late_pay_manual_hold.cfg` → `LatePayNeverDispatchesSilently`
  - `formal/webhook-out-of-order/mutants/no_task_id_guard.cfg` → `StaleCourierGenerationIgnored`
  - `formal/webhook-out-of-order/mutants/no_gen_guard.cfg` → `StaleCourierGenerationIgnored`
  - `formal/webhook-out-of-order/mutants/no_tx_recheck_toctou.cfg` → `StaleCourierGenerationIgnored`
  - `formal/webhook-out-of-order/mutants/allow_signed_regress.cfg` → `ShipmentMonotonicAfterTerminal`

---

## 3. 建模边界与明确未覆盖范围

**建模边界**：单笔订单（初始非确定性选择 `ready_stock` 或 `made_to_order`）、最多 2 次微信支付回调（首次 + 重放）、2 代取件任务（`t0`、`t1`，`MaxRetry = 2` 对应源码 3 次重试耗尽转取消）、1 槽位 `precheckedCb` 缓冲建模预检与事务提交间的 TOCTOU 竞态。

**明确未覆盖（通过本检验不代表以下场景无竞态）**：
- **按单排产（`made_to_order`）溢出占用现货锁后被回收**：当订单未关单且 `ord.reservedStockDocId` 已被回收清空时，`buyerMall.ts:202` 按域内既定规则退回 `waiting_dispatch`（`isReadyStockReuse: false`），不转 `manual_hold`。
- **多订单合包部分退款拆单与旧运单作废**（由 `OrderSplitStock` 模型覆盖）。
- **微信发货信息上报重试（`wxShippingSyncStatus`）与运费调账凭证（`ship_fee_adj`）的并发序列**。
- **3 代及以上取件重试或超过 1 个同时停在预检后的并发快递回调**。

---

## 4. 更新流程

1. 审阅 `git log <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`，确认所有变更未削弱模型守卫；
2. 跑 `./scripts/with-node.sh node scripts/formal/check-webhook-out-of-order.mjs --allow-drift` 获取全量 TLC 结果与最新 `covered files SHA-256`；
3. 如有语义变化，同步更新 `formal/webhook-out-of-order/WebhookOutOfOrder.tla`、`mutants/` 与 `formal/webhook-out-of-order/view.mjs`（并重跑 `view.mjs --write`）；
4. 同步更新本文件与 `scripts/formal/check-webhook-out-of-order.mjs` 中的 `SYNC_COMMIT`、`SYNC_COVERED_SHA256`、`COVERED_FILES` 与 `TIER2_SHELL_GUARDS`，再跑完整校验与 `npm run verify`。
