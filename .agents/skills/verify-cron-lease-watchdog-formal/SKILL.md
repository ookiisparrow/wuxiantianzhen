---
name: verify-cron-lease-watchdog-formal
description: "对「派单定时任务租约（cronJob_dispatchTick / dispatchTickLock）× 5 分钟巡检补跑竞态」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改 runTrackedCronJob / runDispatchTickCron / runScheduledCronCatchupWatchdog / runFiveMinuteWatchdog（systemOpsService.ts）、acquireDispatchTickLock / releaseDispatchTickLock / dispatchPoolTick（dispatch.ts）、定时触发路由（routes/system.ts）、健康检查超时阈值（resilience.ts）或原子更新适配器（wxCloudAdapter.ts）时，必须读取并运行本技能。"
---

# 分布式派单定时任务租约 × 5 分钟巡检恢复 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举两个并发 `dispatchTick` 工作实例与 5 分钟巡检（`runScheduledCronCatchupWatchdog`）在共享租约（原子 CAS 抢占、3 分钟 TTL 到期、过期接管、令牌校验释放、执行中途崩溃与连续失败耗尽告警）下的全部可达状态。

- **SYNC_COMMIT**：`db82f24`（基线祖先提交；`--drift-only` 同时校验非模型 Tier-1 源码自该提交起无新提交，与 `SYNC_COVERED_SHA256` 共同校验）。
- **SYNC_COVERED_SHA256**：`bf709ecc7d7db2ac820cb657f056b9786091d8f34f3c55fab82aa086ee2aeee0`（仅在确认 `formal/cron-lease-watchdog/CronLeaseWatchdog.tla` 与当前受覆盖源码一致并跑通全量 TLC 检验后，同步更新本字段与 [scripts/formal/check-cron-lease-watchdog.mjs](../../../scripts/formal/check-cron-lease-watchdog.mjs) 中的 `SYNC_COVERED_SHA256` 与 `SYNC_COMMIT`）。
- **结果解读约定**：凡读取任意一次 TLC 检验结果（主配置违例反例、突变体反例或状态转移图），**必须使用 `/statechart` 技能解读**。

---

## 1. 触发范围与一键命令

双层漂移校验（Dual-Tier）、SANY 语法校验与 `SKILL.md` 一致性（`SYNC_COMMIT`、`SYNC_COVERED_SHA256`、4 个 Tier-1 根文件与 5 个 Tier-2 壳文件）由 [scripts/formal/check-cron-lease-watchdog.mjs](../../../scripts/formal/check-cron-lease-watchdog.mjs) 作为唯一代码真源并已接入 `npm run verify`（`--drift-only`）：

**Tier-1（4 个根文件 + 5 个 `mutants/*.cfg` = 9 文件非传递 SHA-256 + fail-closed 相对 sidecar 白名单 `TIER1_ALLOWED_SUPPORT_IMPORTS`）**：
- `packages/cloud/src/services/systemOpsService.ts`
- `packages/cloud/src/runtime/wxCloudAdapter.ts`
- `formal/cron-lease-watchdog/CronLeaseWatchdog.tla`
- `formal/cron-lease-watchdog/CronLeaseWatchdog.cfg`

任何 Tier-1 文件新增未列出的本地相对 import（含 `.js -> .ts`、`@wxtz/shared/*` 子路径或不可解析的动态 `import()`）都会立即触发 fail-closed 漂移阻断。

**Tier-2（6 个命令式壳文件 / 15 条 `lexJsTs` 词法不变式 `TIER2_SHELL_GUARDS`）**：
- `packages/cloud/src/services/dispatch.ts`（`dispatchTickLock` 3 分钟 TTL、`acquireDispatchTickLock` 与 `releaseDispatchTickLock` 委托 `kit/db.ts` 唯一租约入口 `acquireConfigLease` / `releaseConfigLease`、`dispatchPoolTick` 先抢锁后执行并在 `finally` 释放）
- `packages/cloud/src/runtime/routes/system.ts`（`cronRoute` 强制 `assertCronCaller`、`cron.dispatchTick` 经 `runDispatchTickCron` 接入 `dispatchPoolTick`、`cron.fiveMinuteWatchdog` 透传 `envStage` 与 `runDispatchTick` 补跑、`dailySettleAndReconcile`/`dailyDueAndStockAlert`/`weeklyGovernance` 经 `runTrackedCronJob` 租约保护）
- `packages/cloud/src/kit/resilience.ts`（巡检与派单停滞健康阈值 20m / 90m / 14h、`runSystemHealthCheck` 读取 `cronJob_dispatchTick` / `cronJob_fiveMinuteWatchdog` 并对失败/卡滞/耗尽升级告警）
- `packages/cloud/src/kit/config.ts`（`dispatchTickLock` 保留在 `HARD_EXACT_CATEGORY`、`cronJob_*` / `cronFailWebhook_*` / `cronExhaustedWebhook_*` 收口在 `SCOPED_PREFIX_POLICY` 并经 `assertConfigWriteAllowed` / `mergeSystemConfig` 阻断普通配置覆写）
- `packages/cloud/src/kit/db.ts`（`isRetryableTxConflictError` 事务冲突分类、`assertConfigLeaseWriteAllowed` 拒绝入口外直写 `cronJob_*` / `dispatchTickLock`、唯一租约入口 `acquireConfigLease` / `renewConfigLease` / `releaseConfigLease` 的 TTL 到期回收 + `atomicUpdate -> insert -> retry` CAS + `holderId` 条件释放）
- `packages/cloud/src/kit/inMemoryDb.ts`（`MemoryDocBase` 的 `insertDoc` 防重与 `atomicUpdateDoc` 冻结守卫前置校验）

`--drift-only` 同时执行 `git rev-list <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`（过滤 `.tla` / `.cfg` / `.mmd` / `README.md` 避免改规范自循环）：即使 `SYNC_COVERED_SHA256` 已匹配，只要受覆盖 Tier-1 源码存在新于 `SYNC_COMMIT` 的提交仍会 fail-closed 报错并输出 `committedDiff`。

凡触发漂移检查或改动上述租约与巡检恢复逻辑时，运行完整模型检验与状态图检查：

```bash
./scripts/with-node.sh node scripts/formal/check-cron-lease-watchdog.mjs
./scripts/with-node.sh node formal/cron-lease-watchdog/view.mjs --check
```

常用调试参数：
- `node scripts/formal/check-cron-lease-watchdog.mjs --drift-only`：仅跑 Tier-1 哈希与相对 sidecar 白名单守卫、Tier-2 词法壳不变式、配置/突变体完整性、`SKILL.md` 一致性、`SYNC_COMMIT` 新鲜度与 SANY 语法检查。
- `node scripts/formal/check-cron-lease-watchdog.mjs --cfg-only`：仅校验 `CronLeaseWatchdog.cfg` 与 `mutants/*.cfg`。
- `node scripts/formal/check-cron-lease-watchdog.mjs --bootstrap-only`：校验 `.tools/formal/` 下 JDK >= 11 与 `tla2tools.jar` SHA-256。
- `node scripts/formal/check-cron-lease-watchdog.mjs --allow-drift`：仅在本地迭代修改模型期间临时忽略漂移（默认 fail-closed，任何漂移必退出 1）。
- `node scripts/formal/check-cron-lease-watchdog.mjs --main-only --trace` / `--mutant <name> --trace`：打印原始反例轨迹。

---

## 2. 安全性质与突变体

模型 [formal/cron-lease-watchdog/CronLeaseWatchdog.tla](../../../formal/cron-lease-watchdog/CronLeaseWatchdog.tla) 检验 7 条不变式（另含 `NoDeadlock`）：

1. **`TypeOK`**：全部状态变量落入定义域。
2. **`NoDualValidLeaseInCritical`**：同一时刻绝不允许两个不同执行者（`w1` / `w2` / `wd`）同时持有未过期租约（`myExp[a] > clock`）进入派单执行区 `critical`。
3. **`LeaseTokenOwnership`**：任何处于 `critical` 且租约未过期的执行者，其持有的令牌、过期时间与运行状态必须与锁记录完全一致（防止覆盖或误删他人租约）。
4. **`WatchdogNoActiveOverlap`**：5 分钟巡检补跑 `wd` 不得在任一工作实例持有未过期租约期间进入 `critical`。
5. **`NoSwallowedExpiredLease`**：巡检发现崩溃或卡滞留下的过期 `running` 租约且未达失败上限时，不得静默吞掉不接管。
6. **`ExhaustedFailureAlerts`**：连续失败满 `MaxConsecFails`（3 次）停止自动补跑时，必须触发 `alertExhausted = TRUE`。
7. **`RunningLeaseWellFormed`**：只要租约处于 `running`，锁记录必须存在且含有有效持有令牌与 `leaseExp > 0`。

**主配置与 5 个突变体**（定义见 `formal/cron-lease-watchdog/CronLeaseWatchdog.cfg` 与 `mutants/*.cfg`）：
- 主配置开启全部 5 个守卫布尔常量，TLC 全量探索 **10,655 generated / 3,744 distinct states（00s）**，**7 条不变式全部 PASS 且 0 死锁**。
- 5 个突变体各自关闭 1 个守卫，必须各自触发预期违例：
  - `no_cas_acquire`（`G_CasAcquire = FALSE`）→ `NoDualValidLeaseInCritical`
  - `no_fenced_release`（`G_FencedRelease = FALSE`）→ `LeaseTokenOwnership`
  - `watchdog_ignores_active_lease`（`G_WatchdogRespectsActiveLease = FALSE`）→ `WatchdogNoActiveOverlap`
  - `no_ttl_expiry_reclaim`（`G_TtlExpiryReclaim = FALSE`）→ `NoSwallowedExpiredLease`
  - `no_exhaustion_alert`（`G_ExhaustionAlertEscalation = FALSE`）→ `ExhaustedFailureAlerts`

---

## 3. 建模边界与源码核对备忘

**建模边界**：2 个并发 `dispatchTick` 工作实例（`w1`、`w2`）与 1 个 5 分钟巡检（`wd`），离散时钟取关键检查点 `{0, 3, 5}` 分钟（`LeaseTTL = 3`、`WatchdogInterval = 5`、`MaxConsecFails = 3`、`MaxTokens = 4`）。在 `runDispatchTickCron` 与 `runScheduledCronCatchupWatchdog` 路径中，`opts.now` 同时传入 `runTrackedCronJob` 与 `dispatchPoolTick`，因此两者共享同一时间戳与 3 分钟 TTL，本模型将其合为单一租约记录。

**明确未覆盖与源码观察（通过本检验不代表以下场景无竞态）**：
- **管理端直调 `dispatchPoolTick` 与 `cronJob_dispatchTick` 双锁错位**：`routes/admin.ts:176` 与 `routes/adminDispatch.ts:54` 直接调用 `dispatchPoolTick` 而绕过 `cronJob_dispatchTick`；若直调方持有 `dispatchTickLock`（或崩溃遗留未过期锁）期间 `cron.dispatchTick` 触发，`dispatchPoolTick` 会返回 `{ lockContended: true }` 而不抛错，`runDispatchTickCron` 未配置 `partialFailureReason` 检查 `lockContended`，会记为 `succeeded` 并推进 `lastSucceededAt`（不影响 `dispatchTickLock` 自身互斥，但可能掩盖一次被跳过的巡检轮次）。
- **跨 5 分钟周期且 `lastSucceededAt === null` 的首次崩溃**：`runScheduledCronCatchupWatchdog`（`systemOpsService.ts:386, 408-409`）仅在同周期或 `status === "failed"` 或 `prod` 且 `now - lastSucceededAt >= 10m` 时触发补跑；首次从未成功就跨周期崩溃时依赖下一轮 `cron.dispatchTick` 触发器经 `canAcquire` 接管过期租约。
- **活体 GC/网络冻结超过 TTL**：纯墙钟 TTL 租约不含心跳续期或存储层单调栅栏令牌（`dispatchPoolTickLocked` 对单包裹状态流转另由 `transitionDoc` CAS 保护）。
- **多实例工作站并发抢占与其它定时任务**（`dailySettleAndReconcile` / `dailyDueAndStockAlert` / `weeklyGovernance` 虽共用 `runTrackedCronJob`，但本模型仅针对 `dispatchTick` 周期与 5 分钟退避参数）。

---

## 4. 区分真实 Bug 与建模误差、以及更新流程

1. **区分真假缺陷**：先用 `/statechart` 读最短反例路径，按 `CronLeaseWatchdog.tla` 注释核对真实代码前置条件、事务/CAS 锁粒度与 `holderId` 校验——真实代码已拦截的属于**建模误差**（修正模型前置条件，切勿弱化不变式）；真实代码也能走通的属于**真实缺陷**（保留反例并报告，修前不删动作凑绿）。
2. **代码有意变更后的同步步骤**：
   1. 审阅 `git log <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`，确认所有变更未削弱模型守卫；
   2. 跑 `./scripts/with-node.sh node scripts/formal/check-cron-lease-watchdog.mjs --allow-drift` 查看漂移文件、TLC 全量结果与输出的 `covered files SHA-256`；
   3. 如有语义变化，同步更新 `formal/cron-lease-watchdog/CronLeaseWatchdog.tla`、`formal/cron-lease-watchdog/view.mjs`（运行 `--write` 重生成 `statechart.mmd`）及必要突变体与 `MUTANT_EXPECTATIONS`；
   4. 重跑全量检验与 `./scripts/with-node.sh node formal/cron-lease-watchdog/view.mjs --check`；
   5. 同步更新本文件与 `scripts/formal/check-cron-lease-watchdog.mjs` 中的 `SYNC_COMMIT` 与 `SYNC_COVERED_SHA256`（以及增减时的 `COVERED_FILES`），再跑 `npm run verify`。
