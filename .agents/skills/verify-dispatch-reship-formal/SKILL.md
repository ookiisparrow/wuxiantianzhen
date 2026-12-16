---
name: verify-dispatch-reship-formal
description: "对「抖店发件 WAL × 售后退单撤件 × 自动换快递」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改工作站发件 WAL 持久化与崩恢复对账（dispatchWalReconciler / stateStore / dispatchWriter）、自动换快递（executeAutoReshipTasks / recordAutoReship / recordAutoReshipCancelOnly）、退单自动撤件（processPendingAutoCancels / cancelScheduledPickup / confirmDouyinPickupCancelled）、退单导入冻结（douyinCsv.ts 售后分支）、抖店物流 CSV 回导（logisticsSync.ts）或相关队列路由（dispatchQueue.ts / admin.ts）时，必须读取并运行本技能。"
---

# 抖店发件 WAL × 售后退单撤件 × 换快递 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举单包裹、单订单在「工作站顺序执行（含崩溃与 WAL 恢复）× 云端并发事务 × 运营延迟 CSV 回导 × 抖店外部真值」交错下的全部可达状态，检验发件、退单撤件与换快递之间的时序竞态。

- **SYNC_COMMIT**：`990cce4`（已核对 `990cce4` 对应的业务代码与 `DispatchReship.tla` 模型，含 Wave 10–11 全部 23 条对抗审出缺陷修复：F01 撞城部分隔离仅将实提交单号写入回填与 WAL、F02 移除 `dispatchWriter.ts` 未接线且绕过风控/歧义门禁的 L1 旁路重试使代码恢复与 TLA+ 单次下单严格一致、F03–F23 涵盖地址同步/分页偏移合并/运费冲红水位线与热文件夹隔离/留库审照 SLA 与小程序端闭环/MP 在途拦截实调微信退款与账本/现货拒单升级/Lock-1 驱逐/退款撤件递增 `pickupRetryCount`/按父单隔离毒 SKU/已付补单 DLQ 与分页/合单部分退真拆包/日任务补跑保留 `partialFailureReason`/5m 派单跨窗连续失败与 08:00 CST 停滞钳位/快递100 `/poll` 回调/预付单刷新有效期/风控挂起守卫/工单升 `critical` 重开/控制台凭证隔离/熔断局部重试；TLC 3/3 不变量与 5/5 突变体全绿；仅在确认模型与新提交的真实代码逐行一致并跑通检查后，才同步推进本字段与 `scripts/formal/check-dispatch-reship.mjs` 中的 `SYNC_COMMIT`）。
- **结果解读约定**：凡读取本模型任意一次 TLC 检验结果（主配置违例反例、突变体反例或通过后的状态转移图），**必须使用 `/statechart` 技能解读**（以人类语言输出最短反例路径或状态图）。
- **漂移回对齐**：若代码已多次改动而未同步模型，使用 `/maintain-formal-verification-skill` 核对漂移并把模型拉回与代码一致。

---

## 1. 何时使用（覆盖文件与函数清单）

以下任一文件或函数发生改动时，运行本技能；`scripts/formal/check-dispatch-reship.mjs` 也会在每次运行时基于 `SYNC_COMMIT` 自动打印受覆盖文件的 Git 漂移报告：

| 文件 | 覆盖函数 / 范围 |
| :--- | :--- |
| `packages/shared/src/shippingSchedule.ts` | `AUTO_RESHIP_MAX_COUNT` 与 `DispatchReship.tla` 换发次数上界一致性 |
| `packages/shared/src/doudian/extractors.ts` | 抖店订单/运单号字段提取真源 |
| `packages/workstation/src/drivers/dispatchWalReconciler.ts` | `reconcilePendingDispatchWalCore`, `reconcileWalAfterParcelsImport` |
| `packages/workstation/src/drivers/egoCdpDriver.ts` | `executeDispatchWave`, `executeAutoReshipTasks`, `cancelScheduledPickup` |
| `packages/workstation/src/ego/bookingOutcome.ts` | 抖店下单/撤件页面结果解析 |
| `packages/workstation/src/csvHotFolder.ts` | 本地热文件夹延迟物流 CSV 自动回导 |
| `packages/workstation/src/egoDriver.ts` | `cancelOnlinePostPickup`（`:3168-3345`） |
| `packages/workstation/src/writers/dispatchWriter.ts` | `runDispatchWaveWriter`（发件提交流程与 WAL 钩子顺序） |
| `packages/workstation/src/stateStore.ts` | `upsertDispatchCheckpoint`, `removeDispatchCheckpoint`, `isPendingDispatchCheckpoint`, `hasSubmittingDispatchCheckpoint` |
| `packages/workstation/src/autopilotEngine.ts` | `processPendingAutoCancels`, `runAutoReshipIfEligible` |
| `packages/workstation/src/server.ts` | `createHttpCloudClient.invoke`（`:322-339` 错误码前缀 `[${code}]` 透传） |
| `packages/cloud/src/services/fulfillment.ts` | `PickupOverdue` 超时换发判定（`:1277-1393`） |
| `packages/cloud/src/services/douyinCsv/reshipAndReset.ts` | `recordAutoReshipOutcome`, `recordAutoReshipCancelOnly` |
| `packages/cloud/src/services/douyinCsv/logisticsSync.ts` | `syncDouyinPackageLogistics`, `computeShipmentPatch`, `upsertOrAdvanceShipmentTx`, `isLogisticsSyncNoOp` |
| `packages/cloud/src/services/douyinCsv/dispatchQueue.ts` | `buildDoudianDispatchQueue`, `getDoudianCopilotStateSnapshot` |
| `packages/cloud/src/services/douyinCsv.ts` | 退单事务分支（`:445-591`） |
| `packages/cloud/src/services/buyerMall.ts` | `confirmDouyinPickupCancelled`（`:785-987`） |
| `packages/cloud/src/runtime/routes/admin.ts` | `admin.overview` 售后列表与孤儿单重标（`:399-412`），`admin.recordAutoReship*`（`:680-687`），`admin.confirmDouyinPickupCancelled`（`:786`） |
| `formal/dispatch-reship/{DispatchReship.tla,DispatchReship.cfg,mutants/*.cfg}` | 模型本身、主配置必填不变式与全部 5 个突变体配置防篡改 |

---

## 2. 一键运行命令与工具链锁定

```bash
npm run formal:dispatch-reship
```

常用调试参数：
- `node scripts/formal/check-dispatch-reship.mjs --drift-only`：仅跑源码漂移、传递子模块覆盖、模型常量与 `SKILL.md` 对齐检查（已接入 `npm run verify`，无需启动 Java）。
- `node scripts/formal/check-dispatch-reship.mjs --allow-drift`：仅在本地迭代修改模型期间临时忽略漂移（默认严格 fail-closed，任何漂移必退出 1）。
- `node scripts/formal/check-dispatch-reship.mjs --bootstrap-only`：仅下载并校验工具链（仅首次联网需要）。
- `node scripts/formal/check-dispatch-reship.mjs --main-only --trace`：仅跑主配置并打印原始反例轨迹。
- `node scripts/formal/check-dispatch-reship.mjs --mutant <name> --trace`：单独复现某个突变体反例。

**锁定工具链版本**（自动缓存于被 `.gitignore` 忽略的 `.tools/formal/`）：
- **JDK**：Adoptium Temurin `jdk-21.0.5+11`（优先使用环境变量 `JAVA_HOME` 或 `PATH` 上已安装的 JDK ≥ 11，否则自动下载解压）。
- **TLC**：`tlaplus/tlaplus` `v1.7.4` (`tla2tools.jar`)，每次运行强制校验 SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`。

**健康基线输出示例**（耗时约 1–2 秒，退出码 `0`）：

```text
=== Drift Check (SYNC_COMMIT=<hash>) ===
Clean: no changes in covered files since SYNC_COMMIT.

=== Main Model (DispatchReship.cfg) ===
  [PASS] TypeOK [31550 generated, 8020 distinct, 00s]
  [PASS] NoSilentLiveBooking [31550 generated, 8020 distinct, 00s]
  [PASS] AtMostOneLiveBooking [31550 generated, 8020 distinct, 00s]

=== Mutants (5) ===
  [PASS] no_cancelled_live_track_alert: caught (NoSilentLiveBooking) [269 distinct, 00s]
  [PASS] no_pre_gate_wal_reconcile: caught (AtMostOneLiveBooking) [2228 distinct, 00s]
  [PASS] no_reship_cancel_before_book: caught (AtMostOneLiveBooking) [2105 distinct, 00s]
  [PASS] no_skip_voided_track_on_active: caught (NoSilentLiveBooking) [2538 distinct, 00s]
  [PASS] no_wal_stuck_fail_closed: caught (NoSilentLiveBooking) [137 distinct, 00s]
```

---

## 3. 验证性质与业务危害

模型 `formal/dispatch-reship/DispatchReship.tla` 检验两条安全性质（外加类型健全性 `TypeOK` 与非空闲无死锁 `NoDeadlock`）：

1. **`NoSilentLiveBooking`（无静默活跃寄件单）**
   - **性质**：每当工作站处于空闲态时，抖店上该包裹的每一张仍处于待揽收（`live`）的预约快递单，都必须被至少一方盯防——云端 `shipments` 正在跟踪该单号（`shipTrack = t ∧ shipStatus = "pickup_scheduled"`）、或本地持久化 WAL 仍挂着该单（`pending_waybill_upload(t)` 或 `submitting`）、或已触发明确带该单号的人工告警/工单（`t ∈ alerted`）。
   - **危害**：快递员按预约上门取走无人跟踪的包裹；若订单已退款则货被寄走造成资损，或被无记录地扣走运费。

2. **`AtMostOneLiveBooking`（同包至多一张活跃寄件单）**
   - **性质**：每当工作站处于空闲态时，抖店上该包裹处于待揽收（`live`）的预约快递单数量不超过 1 张。
   - **危害**：两家快递员同时上门抢揽、重复扣双份运费或引发织女错交包裹。

---

## 4. 主配置与突变体语义

1. **主配置 `formal/dispatch-reship/DispatchReship.cfg`**：全部真实守卫开启，全部真实并发交错开启（含运营延迟导入旧物流 CSV）。**所有不变式必须全绿 PASS**；若未来出现尚未修复的基线违例需要与突变体隔离，可按需临时引入 `formal/dispatch-reship/control.cfg`（runner 已支持条件执行）并在 `EXPECTED_MAIN_VIOLATIONS` 登记。
2. **突变体 `formal/dispatch-reship/mutants/*.cfg`**：每个突变体与主配置完全一致，仅把一个守卫开关改为 `FALSE`，且**必须触发预期性质违例**：
   - `no_wal_stuck_fail_closed.cfg`（关闭 `G_WalStuckFailClosed`）：验证移除 `dispatchWalReconciler.ts:324-348` 的 Fail-Closed 留存检查点机制会违背 `NoSilentLiveBooking`。
   - `no_cancelled_live_track_alert.cfg`（关闭 `G_CancelledLiveTrackAlert`）：验证移除 `logisticsSync.ts:142-183, 255-262` 的已取消包裹活跃运单复活告警会违背 `NoSilentLiveBooking`。
   - `no_skip_voided_track_on_active.cfg`（关闭 `G_SkipVoidedTrackOnActive`）：验证移除 `logisticsSync.ts:92, 184-186` 的非揽收旧作废单号拦截守卫会复现 F1 并违背 `NoSilentLiveBooking`。
   - `no_pre_gate_wal_reconcile.cfg`（关闭 `G_PreGateWalReconcile`）：验证移除 `egoCdpDriver.ts:974, 1708-1710` 发前/换发前 WAL 门禁会违背 `AtMostOneLiveBooking`。
   - `no_reship_cancel_before_book.cfg`（关闭 `G_ReshipCancelBeforeBook`）：验证移除 `egoCdpDriver.ts:1901-1910` 取消旧单失败即中止重约的门禁会违背 `AtMostOneLiveBooking`。

**已忠实建模但未单独做突变测试的守卫**（当前均按真实代码常开）：
- `G_DispatchPreRefundCheck`（`egoCdpDriver.ts:1044-1143` + `dispatchWriter.ts:156,203-208`）：防止对已退单的包裹新下单浪费运费；即使移除，新单仍被 WAL 和云端跟踪，不违背上述两条「静默/双单」性质。
- `G_ReshipLiveRefundCheck`（`egoCdpDriver.ts:1770-1848`）：防止对已退单包裹换快递重约浪费运费；即使移除，云端仍跟踪新单，不违背上述两条性质。
- `G_RecordAutoReshipFreezeCheck`（`reshipAndReset.ts:20-21,30`）：防止在售后冻结态覆盖换发记录；即使移除，云端仍跟踪新单，不违背上述两条性质。
- `G_ReshipRollbackCancelNew`（`egoCdpDriver.ts:2087-2102`）：在 `recordAutoReship` 被拒后立刻退掉新单并解卡 WAL；即使移除，`reship:` WAL 仍挂起且 `autopilotEngine.ts:2722` 会带新单号发告警，仍处于「被盯防」状态。若后续新增第三条性质（如「禁止对已知退单保留未撤新单 / WAL 活性」），可直接为这 4 条守卫补突变体。

---

## 5. 历史发现与修复记录

### 发现 F1（已修复）：运营延迟回导旧物流 CSV 覆盖换快递新单并误将活跃新单加入 `voidedTrackingNos`（R3）

- **当前状态**：**已修复**。主配置 `DispatchReship.cfg` 全性质（`TypeOK`、`NoSilentLiveBooking`、`AtMostOneLiveBooking`、`NoDeadlock`）均通过；突变体 `no_skip_voided_track_on_active` 证明拆除修复会立刻复现 `NoSilentLiveBooking` 违例。
- **修复位置**：`packages/cloud/src/services/douyinCsv/logisticsSync.ts:184-186`（事务内主守卫）及 `:92`（`isLogisticsSyncNoOp` 缓存前置过滤）——对非取消包裹的无实揽（`!hasRealPickup`）物流行，若 `cleanTracking` 命中 `curShip.voidedTrackingNos` 则直接跳过；若该旧单号带有真实揽收/签收时间（`pickedUpAtMs` / `signedAtMs`），仍按原逻辑推进至 `shipped` 并触发售后升格。回归测试见 `packages/cloud/src/__tests__/real_order_optimizations.test.ts`。
- **原反例历史（供回归排查参考）**：
  1. 工作站发件在抖店生成 `T1`，云端落库 `ready_to_ship / pickup_scheduled: T1`；此时一份含 `T1` 的物流表被导出（总控台手动上传 `admin.importDouyinLogistics` 或工作站热文件夹 `csvHotFolder.ts` 均可能延迟吸入）。
  2. `T1` 超时未揽收，工作站 `executeAutoReshipTasks` 取消 `T1`、重约 `T2` 并调用 `admin.recordAutoReship(T2)`，云端记为 `shipTrack = T2`、`voidedTrackingNos = [T1]`。
  3. 修复前，延迟回导的旧物流行 `T1` 进入 `logisticsSync.ts` 的 `ready_to_ship` 分支（`overwriteTracking: true` 且未检查 `voidedTrackingNos`），将云端反向覆盖回已取消的 `T1` 并把活跃的 `T2` 推入 `voidedTrackingNos`，导致 `T2` 沦为无人盯防的静默活跃单。

---

## 6. TLA+ 动作与真实代码对照表

| TLA+ 动作 / 算子 | 对应代码路径 |
| :--- | :--- |
| `ApplyCloudRefundImport` / `CloudImportsRefund` | `packages/cloud/src/services/douyinCsv.ts:445-591`（单订单退单事务） |
| `ApplyImportLogistics` / `AdminCsv*` | `packages/cloud/src/services/douyinCsv/logisticsSync.ts:22-77, 92, 138-262` |
| `ApplyRecordAutoReship` / `WsReshipRecord*` | `packages/cloud/src/services/douyinCsv/reshipAndReset.ts:11-58`；`egoCdpDriver.ts:2063-2115`；`server.ts:333` |
| `WsReshipCancelOnly` / `WsReshipNotSubmitted` | `packages/cloud/src/services/douyinCsv/reshipAndReset.ts:60-96`；`egoCdpDriver.ts:1913-1950, 2118-2126` |
| `WsReconcileDisp*` / `WsReconcileReship*` | `packages/workstation/src/drivers/dispatchWalReconciler.ts:136-349` |
| `WsDispStart` .. `WsDispImportCloud` | `packages/workstation/src/drivers/egoCdpDriver.ts:967-1293`；`dispatchWriter.ts:73-335`；`dispatchQueue.ts:19-62` |
| `WsCancelStart` .. `WsCancelConfirmCloud` | `packages/workstation/src/autopilotEngine.ts:2758-2928`；`egoDriver.ts:3168-3345`；`buyerMall.ts:785-987`；`admin.ts:399-412` |
| `WsReshipStart` .. `WsReshipRollback*` | `packages/workstation/src/drivers/egoCdpDriver.ts:1636-2145`；`dispatchQueue.ts:122-149`；`autopilotEngine.ts:2675-2756` |
| `PickupOverdue` | `packages/cloud/src/services/douyinCsv/dispatchQueue.ts:134-136`；`packages/cloud/src/services/fulfillment.ts:1277-1393` |

---

## 7. 验证边界、假设与未覆盖范围

**建模边界与假设**：
- 单包裹、单子订单（`douyin_online` 渠道），初始位于 `ready_to_ship / ready_to_ship`。
- 运单号上限 `Tracks = {"T1", "T2", "T3"}`（顺序分配，允许至多 3 次下单），崩溃次数上限 `MaxCrashes = 1`，运营 CSV 捕获上限 `MaxCsvCaptures = 1`，单次不可逆退单周期（`none -> pending -> confirmed`，不含买家撤回退款）。
- 假设**每家抖店店铺仅运行 1 台工作站**，且发件、换快递、退单撤件均由工作站内 `runExclusive` / `BrowserLockToken` 串行互斥（`autopilotEngine.ts:2379`）；运营 Web CSV 回导与云端退单导入可在任意步骤并发交错。

**明确未覆盖的范围**（通过本检验不代表以下场景无竞态）：
- **多订单合包拆单路径（R4）**：合包部分退单拆出 `cancelled_made` 后留存单转 `manual_hold` 且旧运单置 `cancelled`，此时并发到达的物流回导在 `logisticsSync.ts:93, 183` 静默忽略（建议作为下一个独立形式化验证目标）。
- **小程序 / 快递 100 渠道**（`fulfillment.ts` `handleKuaidi100Webhook`）。
- **人工解锁 WAL**（运维在工作站手动清除卡住的 WAL 检查点）及**人工在总控台对 `pending_review` 包裹直接触发撤件收口**（`buyerMall.ts:899-910`）。
- **多台工作站同时连接同一抖店店铺**（若未来支持多工作站并发操作同店，无 lease 的 `autoReshipTasks` 与无单号校验的 `confirmDouyinPickupCancelled` 会立刻引入双单/误撤，需扩展为多进程模型）。
- **流水线异步回传**（`supportsPipelinedSubmitHook` 的 `pendingUpload` 重叠执行）。
- **定时巡检兜底告警**（`stateWatch.ts` cron 告警）。

---

## 8. 区分真实 Bug 与建模误差、以及更新模型的流程

### 如何区分真实 Bug 与建模误差
1. 先用 `/statechart` 读取违例的最短反例路径。
2. 对照第 6 节对照表，逐一打开路径中每一步引用的源码行号，核对前置条件、事务/CAS 锁粒度与真实写库字段：
   - 若某一步在真实代码中会被守卫/CAS/锁拦截，则属于**建模误差**——修正 `DispatchReship.tla` 动作前置条件后重跑，切勿弱化不变式。
   - 若每一步都能在真实代码中真实发生，则属于**真实缺陷**——保留发现并按代码术语向用户报告（在修复前不要删减模型动作来凑绿）。

### 代码有意变更时如何同步更新模型
1. 运行 `npm run formal:dispatch-reship` 查看 Drift Check 列出的变更文件。
2. 在 `formal/dispatch-reship/DispatchReship.tla` 中同步修改对应动作及行号注释。
3. 若本次改动修复了已知发现（如修复 `logisticsSync.ts:187` 跳过 `voidedTrackingNos`），将对应动作更新为真实新逻辑、从 `scripts/formal/check-dispatch-reship.mjs` 的 `EXPECTED_MAIN_VIOLATIONS` 移除 `NoSilentLiveBooking`（保留 `Env_StaleCsvRows` 或新增对应守卫突变体证明去掉该修复会复现违例！）。
4. 若新增了保护 `NoSilentLiveBooking` 或 `AtMostOneLiveBooking` 的守卫，在 `formal/dispatch-reship/mutants/` 新增对应突变体并在 runner 的 `MUTANT_EXPECTATIONS` 注册。
5. 重新运行 `npm run formal:dispatch-reship` 确认主配置、对照基线与全部突变体符合预期，并用 `/statechart` 复核结果。
6. 确认无误后，将本文件与 `scripts/formal/check-dispatch-reship.mjs` 的 `SYNC_COMMIT` 同步推进到新的已验证提交哈希。
