---
name: verify-order-split-stock-formal
description: "对「整单毒丸 SKU 隔离 × 合包部分退款拆单 × 现货库存预占」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改抖店导单毒丸隔离（douyinCsv.ts）、合包部分退单拆单与旧运单作废（douyinCsv.ts / logisticsSync.ts / buyerMall/douyinAftersaleOps.ts）、现货库存预占与支付熔断回滚（stockLock.ts / buyerMall.ts / routes/buyer.ts）或相关状态迁移（orderLifecycle.ts / dispatch.ts / catalogAdmin.ts / systemOpsService.ts / routes/system.ts）时，必须读取并运行本技能。"
---

# 整单毒丸 SKU 隔离 × 合包部分退款拆单 × 现货库存预占 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举两子单父单导单、合包部分退单拆单与延迟旧物流 CSV 回导并发交错，以及现货池预占在支付网关成功/失败/熔断三分支下的全部可达状态。

- **SYNC_COMMIT**：`6c29c08`（基线祖先提交；`--drift-only` 同时校验非模型源码自该提交起无新提交，与 `SYNC_COVERED_SHA256` 共同校验）。
- **SYNC_COVERED_SHA256**：`97cb21dd832fe18d9098a48a31f25ea45ebaf4c7be7c6e063cc698c9523cdc88`（仅在确认 `formal/order-split-stock/OrderSplitStock.tla` 与当前受覆盖源码一致并跑通全量 TLC 检验后，同步更新本字段与 [scripts/formal/check-order-split-stock.mjs](../../../scripts/formal/check-order-split-stock.mjs) 中的 `SYNC_COVERED_SHA256` 与 `SYNC_COMMIT`）。
- **结果解读约定**：凡读取任意一次 TLC 检验结果（主配置违例反例、突变体反例或状态转移图），**必须使用 `/statechart` 技能解读**。
- **漂移回对齐**：若代码已多次改动而未同步模型，使用 `/maintain-formal-verification-skill` 核对并拉齐。

---

## 1. 触发范围与一键命令

传递漂移校验、SANY 语法校验与 `SKILL.md` 一致性（`SYNC_COMMIT`、`SYNC_COVERED_SHA256` 与 16 个 `COVERED_FILES` 根文件）由 [scripts/formal/check-order-split-stock.mjs](../../../scripts/formal/check-order-split-stock.mjs) 作为唯一代码真源并已接入 `npm run verify`（`--drift-only`）：

**根覆盖文件（`COVERED_FILES`，连同传递导入与 `mutants/*.cfg`、`mutants/*.tla` 共 71 个受哈希文件）**：
- `packages/cloud/src/kit/stockLock.ts`
- `packages/cloud/src/kit/orderLifecycle.ts`
- `packages/cloud/src/services/douyinCsv.ts`
- `packages/cloud/src/services/douyinCsv/logisticsSync.ts`
- `packages/cloud/src/services/buyerMall.ts`
- `packages/cloud/src/services/buyerMall/helpers.ts`
- `packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts`
- `packages/cloud/src/services/buyerMall/sweeps.ts`
- `packages/cloud/src/services/buyerPortalService.ts`
- `packages/cloud/src/services/catalogAdmin.ts`
- `packages/cloud/src/services/dispatch.ts`
- `packages/cloud/src/services/systemOpsService.ts`
- `packages/cloud/src/runtime/routes/buyer.ts`
- `packages/cloud/src/runtime/routes/system.ts`
- `formal/order-split-stock/OrderSplitStock.tla`
- `formal/order-split-stock/OrderSplitStock.cfg`

`--drift-only` 同时执行 `git rev-list <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`（过滤 `.tla` / `.cfg` / `.mmd` / `README.md` 避免改规范自循环）：即使 `SYNC_COVERED_SHA256` 已匹配，只要受覆盖源码存在新于 `SYNC_COMMIT` 的提交仍会 fail-closed 报错并输出 `committedDiff`。

凡触发漂移检查或改动上述核心逻辑时，运行完整模型检验：

```bash
npm run formal:order-split-stock
```

常用调试参数：
- `node scripts/formal/check-order-split-stock.mjs --drift-only`：仅跑传递文件哈希、配置/突变体完整性、`SKILL.md` 一致性、`SYNC_COMMIT` 新鲜度与 SANY 语法检查。
- `node scripts/formal/check-order-split-stock.mjs --cfg-only`：仅校验 `OrderSplitStock.cfg` 与 `mutants/*.cfg`（及可选 `mutants/*.tla`）。
- `node scripts/formal/check-order-split-stock.mjs --allow-drift`：仅在本地迭代修改模型期间临时忽略漂移（默认 fail-closed，任何漂移必退出 1）。
- `node scripts/formal/check-order-split-stock.mjs --main-only --trace` / `--mutant <name> --trace`：打印原始反例轨迹。

---

## 2. 安全性质与突变体

模型 [formal/order-split-stock/OrderSplitStock.tla](../../../formal/order-split-stock/OrderSplitStock.tla) 检验 5 条核心不变式（另含 `NoDeadlock`）：

1. **`TypeOK`**：全部状态变量落入定义域。
2. **`SkuQuantityConservation`**：部分退款拆单后，留存包件数与拆出 `cancelled_made` 件数之和始终守恒为父单总件数 2。
3. **`NoPoisonedSiblingDispatched`**：若同父单下子单 `c2` 存在未映射/缺失 SKU（毒丸），兄弟子单 `c1` 与 `c2` 均不得进入 `dispatchable`。
4. **`NoStaleWaybillShippedAfterSplit`**：合包发生部分退款拆单后，留存子单 `c1` 绝不可被旧预拆单运单 `T1` 标记为 `shipped`。
5. **`StockReservationConservation`**：现货池 `available >= 0`、`reserved >= 0`、`available + reserved + sold = TotalStock`，且订单处于 `closed` 时严禁泄漏 `reserved > 0`。

**主配置与 4 个突变体**（定义见 `formal/order-split-stock/OrderSplitStock.cfg` 与 `mutants/`）：
- 主配置开启全部 3 个守卫布尔常量（`G_WholeParentPoisonIsolation`、`G_PartialRefundSplitsAndCancelsOldWaybill`、`G_CircuitOpenRollsBackStockReservation`），**5 条不变式必须全绿 PASS 且 0 死锁**。
- 4 个突变体必须各自触发预期违例：
  - `no_sibling_poison_isolation` → `NoPoisonedSiblingDispatched`
  - `no_partial_refund_split_freeze` → `NoStaleWaybillShippedAfterSplit`
  - `no_circuit_open_stock_rollback` → `StockReservationConservation`
  - `no_sku_qty_conservation`（独立突变模块 `mutants/no_sku_qty_conservation.tla` `EXTENDS OrderSplitStock`）→ `SkuQuantityConservation`

---

## 3. 建模边界与明确未覆盖范围

**建模边界**：单父单双子单（`c1`、`c2`）、单次部分退款拆单、至多 1 次延迟旧物流 CSV 抓包（`T1`）、`TotalStock = 2` 现货池与单笔订单支付网关三态交错（`ok` / `failed` / `circuit_open`）。

**明确未覆盖（通过本检验不代表以下场景无竞态）**：
- **3 件及以上多子单连续多次部分退单**（`OrderSplitStock.tla` 仅建模 2 子单一次性拆分）。
- **织女主动报缺/回收债抵扣（`clawbackDebtByPkg`）与并发过期回收叠加路径**。
- **跨包发件 WAL / 自动换快递 / 撤件竞态**（见独立模型 [verify-dispatch-reship-formal](../verify-dispatch-reship-formal/SKILL.md)）。
- **微信支付异步延迟回调（`late_pay_after_close`）与人工介入 `manual_hold` 后的资金冲正账务**。

---

## 4. 区分真实 Bug 与建模误差、以及更新流程

1. **区分真假缺陷**：先用 `/statechart` 读最短反例路径，按 `OrderSplitStock.tla` 动作注释核对真实代码前置条件、事务/CAS 锁粒度与写库字段——真实代码已拦截的属于**建模误差**（修正模型前置条件，切勿弱化不变式）；真实代码也能走通的属于**真实缺陷**（保留发现并报告，修前不删动作凑绿）。
2. **代码有意变更后的同步步骤**：
   1. 审阅 `git log <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`，确认所有变更未削弱模型守卫；
   2. 跑 `npm run formal:order-split-stock -- --allow-drift` 查看漂移文件、TLC 全量结果与输出的 `covered files SHA-256`；
   3. 如有语义变化，同步更新 `formal/order-split-stock/OrderSplitStock.tla`（必要时补齐 `mutants/` 并在 runner 的 `MUTANT_EXPECTATIONS` 注册）；
   4. 重跑 `npm run formal:order-split-stock -- --allow-drift` 确认主配置与全部 4 个突变体符合预期，并用 `/statechart` 复核；
   5. 同步更新本文件与 `scripts/formal/check-order-split-stock.mjs` 中的 `SYNC_COMMIT` 与 `SYNC_COVERED_SHA256`（以及增减时的 `COVERED_FILES`），再跑 `npm run formal:order-split-stock` 与 `npm run verify`。
