---
name: verify-dispatch-reship-formal
description: "对「抖店发件 WAL × 售后退单撤件 × 自动换快递」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改工作站发件 WAL 持久化与崩恢复对账（dispatchWalReconciler / stateStore / dispatchWriter）、自动换快递（executeAutoReshipTasks / recordAutoReship / recordAutoReshipCancelOnly）、退单自动撤件（processPendingAutoCancels / cancelScheduledPickup / confirmDouyinPickupCancelled）、退单导入冻结（douyinCsv.ts 售后分支）、抖店物流 CSV 回导（logisticsSync.ts）或相关队列路由（dispatchQueue.ts / adminDispatch.ts）时，必须读取并运行本技能。"
disable-model-invocation: true
---

# 抖店发件 WAL × 售后退单撤件 × 换快递 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举单包裹、单订单在「工作站顺序执行（含崩溃与 WAL 恢复）× 云端并发事务 × 运营延迟 CSV 回导 × 抖店外部真值」交错下的全部可达状态，检验发件、退单撤件与换快递之间的时序竞态。

- **结果解读约定**：凡读取任意一次 TLC 检验结果（主配置违例反例、突变体反例或状态转移图），**必须使用 `/statechart` 技能解读**。
- **漂移回对齐**：若代码已多次改动而未同步模型，使用 `/maintain-formal-verification-skill` 核对并拉齐。

---

## 1. 触发范围与一键命令

结构化边界漂移校验（`COVERED_FILES` 磁盘存在性、`TIER1_ALLOWED_SUPPORT_IMPORTS` 与 `@wxtz/shared` barrel AST 导入守卫、`AUTO_RESHIP_MAX_COUNT` 常量一致性、主配置/突变体完整性）、SANY 语法校验与 `SKILL.md` `COVERED_FILES` 一致性由 [scripts/formal/check-dispatch-reship.mjs](../../../scripts/formal/check-dispatch-reship.mjs) 作为唯一代码真源并已接入 `npm run verify`（`--drift-only`）：

**根覆盖文件（`COVERED_FILES`）**：
- `packages/shared/src/shippingSchedule.ts`
- `packages/workstation/src/ego/bookingOutcome.ts`
- `packages/workstation/src/kernel/dispatchReship.kernel.ts`
- `packages/workstation/src/drivers/dispatchWalReconciler.ts`
- `packages/cloud/src/services/douyinCsv/reshipAndReset.ts`
- `packages/cloud/src/services/douyinCsv/logisticsSync.ts`
- `packages/cloud/src/services/douyinCsv/dispatchQueue.ts`
- `packages/cloud/src/services/douyinCsv.ts`
- `packages/cloud/src/services/buyerMall/douyinAftersaleOps.ts`
- `formal/dispatch-reship/DispatchReship.tla`
- `formal/dispatch-reship/DispatchReship.cfg`

任何受覆盖文件新增未列出的本地相对 import（含 `.js -> .ts`、裸 `.` / `..`、跨工作区非 `@wxtz/shared` 包、未授权 `@wxtz/shared` 符号与不可解析的动态 `import()`）都会立即触发 fail-closed 漂移阻断。

凡触发漂移检查或改动发件/WAL/撤件/换发/物流回导/退单冻结逻辑时，运行完整模型检验：

```bash
npm run formal:dispatch-reship
```

常用调试参数：
- `node scripts/formal/check-dispatch-reship.mjs --drift-only`：仅跑 `COVERED_FILES` 存在性、AST sidecar/barrel 守卫、模型常量、配置/突变体、`SKILL.md` 对齐与 SANY 语法检查。
- `node scripts/formal/check-dispatch-reship.mjs --allow-drift`：仅在本地迭代修改模型期间临时忽略结构漂移（默认 fail-closed，任何漂移必退出 1）。
- `node scripts/formal/check-dispatch-reship.mjs --bootstrap-only`：优先离线复用主工作树工具链，缺失时下载并校验锁定工具链（Adoptium Temurin `jdk-21.0.5+11` + `tlaplus` `v1.7.4` `tla2tools.jar`，SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`，缓存于 `.tools/formal/`）。
- `node scripts/formal/check-dispatch-reship.mjs --main-only --trace` / `--mutant <name> --trace`：打印原始反例轨迹。

---

## 2. 安全性质与突变体

模型 [formal/dispatch-reship/DispatchReship.tla](../../../formal/dispatch-reship/DispatchReship.tla) 检验两条核心安全性质（另含 `TypeOK` 与 `NoDeadlock`）：

1. **`NoSilentLiveBooking`（无静默活跃寄件单）**：工作站空闲时，抖店上每一张待揽收（`live`）的预约快递单，必须被云端 `shipments` 跟踪、或挂在本地持久化 WAL 中、或已触发带单号告警；否则快递员会取走无人跟踪的包裹造成资损或暗扣运费。
2. **`AtMostOneLiveBooking`（同包至多一张活跃寄件单）**：工作站空闲时，抖店上同包待揽收预约单不超过 1 张；否则两家快递员抢揽、重复扣运费或织女错交包裹。

**主配置与 5 个突变体**（定义见 `formal/dispatch-reship/DispatchReship.cfg` 与 `mutants/*.cfg`）：
- 主配置开启全部守卫与真实并发交错（含延迟旧物流 CSV 回导，历史发现 F1 已由 `logisticsSync.ts` 的 `voidedTrackingNos` 守卫修复并纳入回归测试），**所有不变式必须全绿 PASS**。
- 5 个突变体各自关闭 1 个关键守卫（`G_WalStuckFailClosed`、`G_CancelledLiveTrackAlert`、`G_SkipVoidedTrackOnActive`、`G_PreGateWalReconcile`、`G_ReshipCancelBeforeBook`），且**必须全部触发预期违例**。
- 另有 4 个已建模守卫（`G_DispatchPreRefundCheck`、`G_ReshipLiveRefundCheck`、`G_RecordAutoReshipFreezeCheck`、`G_ReshipRollbackCancelNew`）保护防浪费运费/防冻结态覆写，若未来新增第三条性质（如禁止对已知退单保留未撤新单）可直接为其补突变体。

---

## 3. 建模边界与明确未覆盖范围

**建模边界**：单包裹单子单（`douyin_online`）、初始 `ready_to_ship`、至多 3 次下单（`T1..T3`）、`MaxCrashes = 1`、`MaxCsvCaptures = 1`、单次不可逆退单周期（不含撤回退款）；假设**每家抖店仅运行 1 台工作站**且发件/换发/撤件由 `runExclusive` / `BrowserLockToken` 串行互斥，云端退单与运营 CSV 回导可任意并发交错。

**明确未覆盖（通过本检验不代表以下场景无竞态）**：
- **多订单合包拆单路径（R4）**：合包部分退单拆出 `cancelled_made` 后留存单转 `manual_hold` 且旧运单置 `cancelled`，此时并发到达的物流回导会静默忽略（建议作为下一个独立形式化目标）。
- **小程序 / 快递 100 渠道**（`fulfillment.ts` `handleKuaidi100Webhook`）。
- **人工解锁 WAL** 与 **总控台对 `pending_review` 包裹直接撤件收口**。
- **多台工作站同时连同一抖店**（无 lease 的 `autoReshipTasks` 与无单号校验的 `confirmDouyinPickupCancelled` 会引入双单/误撤）。
- **流水线异步回传**（`supportsPipelinedSubmitHook` 的 `pendingUpload` 重叠执行）与 **定时巡检兜底告警**（`stateWatch.ts`）。

---

## 4. 区分真实 Bug 与建模误差、以及更新流程

1. **区分真假缺陷**：先用 `/statechart` 读最短反例路径，按 `DispatchReship.tla` 动作注释核对真实代码前置条件、事务/CAS 锁粒度与写库字段——真实代码已拦截的属于**建模误差**（修正模型前置条件，切勿弱化不变式）；真实代码也能走通的属于**真实缺陷**（保留发现并报告，修前不删动作凑绿）。
2. **代码有意变更后的同步步骤**：
   1. 核对受覆盖源码变更，确认所有改动未削弱模型守卫；
   2. 如有语义或依赖边界变化，同步更新 `formal/dispatch-reship/DispatchReship.tla`（如新增保护上述性质的守卫，补齐 `mutants/*.cfg` 并在 runner 的 `MUTANT_EXPECTATIONS` 注册）、`COVERED_FILES` / `TIER1_ALLOWED_SUPPORT_IMPORTS` 与本文件；
   3. 运行 `npm run formal:dispatch-reship` 确认主配置与全部突变体符合预期并用 `/statechart` 复核，再跑 `npm run verify`。
