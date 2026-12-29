---
name: verify-payout-settlement-formal
description: "对「14 天网银结款批次 × 5 分钟核销租约 × 作废/部分退票重结 × 复式账本」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改结款建批、5 分钟核销租约与超时接管、整批作废、退票保留余额或复式记账逻辑（packages/cloud/src/services/supplyAndPayout.ts / packages/cloud/src/kit/ledger.ts）时，必须读取并运行本技能。"
---

# 14 天批量结款 × 5 分钟核销租约 × 作废/部分退票 × 复式账本 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举两织女两批次结款、两管理员进程并发领租约/崩溃释放/超时接管、未打款批次作废、部分退票重入下批与复式记账借贷校验的全部可达状态。

- **SYNC_COMMIT**：`b0f3cda`（基线祖先提交；`--drift-only` 同时校验非模型 Tier-1 源码自该提交起无新提交，与 `SYNC_COVERED_SHA256` 共同校验）。
- **SYNC_COVERED_SHA256**：`3420f45b2dbe16fc892f4959360682f0cd01339916daaa7e87f1e6c678304004`（仅在确认 `formal/payout-settlement/PayoutSettlement.tla` 与当前受覆盖源码一致并跑通全量 TLC 检验后，同步更新本字段与 [scripts/formal/check-payout-settlement.mjs](../../../scripts/formal/check-payout-settlement.mjs) 中的 `SYNC_COVERED_SHA256` 与 `SYNC_COMMIT`）。
- **结果解读约定**：凡读取任意一次 TLC 检验结果（主配置违例反例、突变体反例或状态转移图），**必须使用 `/statechart` 技能解读**。

---

## 1. 触发范围与一键命令

双层漂移校验（Dual-Tier）、SANY 语法校验与 `SKILL.md` 一致性（`SYNC_COMMIT`、`SYNC_COVERED_SHA256`、4 个 Tier-1 根文件与 12 个 Tier-2 壳文件）由 [scripts/formal/check-payout-settlement.mjs](../../../scripts/formal/check-payout-settlement.mjs) 作为唯一代码真源并已接入 `npm run verify`（`--drift-only`）：

**Tier-1（4 个根文件 + 6 个 `mutants/*.cfg`/`*.tla` = 10 文件非传递 SHA-256 + fail-closed 相对 sidecar 白名单 `TIER1_ALLOWED_SUPPORT_IMPORTS`）**：
- `packages/cloud/src/services/supplyAndPayout.ts`
- `packages/cloud/src/kit/ledger.ts`
- `formal/payout-settlement/PayoutSettlement.tla`
- `formal/payout-settlement/PayoutSettlement.cfg`

任何 Tier-1 文件新增未列出的本地相对 import（含 `.js -> .ts`、`@wxtz/shared/*` 子路径或不可解析的动态 `import()`）都会立即触发 fail-closed 漂移阻断。

**Tier-2（12 个命令式壳文件 / 18 条 `lexJsTs` 词法不变式 `TIER2_SHELL_GUARDS`）**：
- `packages/cloud/src/kit/ids.ts`（`ledgerKeyPayout` 按 `payout:${batchId}:${payeeId}` 确定性生成打款幂等键、`ledgerKeyAccrue` / `ledgerKeyLossComp` 按包确定性生成应计键）
- `packages/shared/src/status.ts`（`ORDER_PACKAGE_STATUS_SPEC` 禁止 `signed -> settled` 提前跳过 7 天冷静期直结，限定 `settled_ready`/`lost_compensated -> settled` 且保持 `settled` 严格终态）
- `packages/shared/src/stateWatch.ts`（`PACKAGE_STATUS_GROUPS.PAYOUT_ELIGIBLE` 严格限定为 `settled_ready` 与 `lost_compensated`）
- `packages/cloud/src/services/fulfillment.ts`（`confirmPackageSigned` 落 `settleEligibleAt = signedAt + 7 * DAY_MS`、`sweepSettleEligiblePackages` 强校验 7 天冷静期与退款/售后冻结并在同事务内 `settled_ready` + `accrueSettledPackage`）
- `packages/cloud/src/kit/transition.ts`（`transitionStatus` 强制执行 `canTransition` 与 `status + version` CAS）
- `packages/cloud/src/kit/config.ts`（`settlementBatchLock` 与 `ledgerReconcileCheckpoint` 保留在 `HARD_EXACT_CATEGORY` 并经 `assertConfigWriteAllowed` / `mergeSystemConfig` 禁止普通配置覆写）
- `packages/cloud/src/runtime/routes/admin.ts`（`admin.exportBankPayoutCsv`、`admin.voidSettlementBatch`、`admin.confirmBankPayoutPaid` 路由与 `failedWeaverIds`/`failReasons` 退票名单完整透传）
- `packages/cloud/src/services/adminConsoleService.ts`（`parseConfirmBankPayoutPaidArgs` 保留 `batchId`、`failedWeaverIds` 与 `failReasons`）
- `packages/cloud/src/runtime/routes/system.ts`（`runDailySettle` 绑定 `sweepSettleEligiblePackages`、`cron.dailySettleAndReconcile` 经 `cronRoute + runTrackedCronJob` 挂接结算失败与对账差异上报告警）
- `packages/cloud/src/services/systemOpsService.ts`（`executeDailySettleAndReconcile` 顺序执行 7 天到期结算与 `reconcileAllWeaverAccounts` 并在异常时告警）
- `packages/cloud/src/kit/worldInvariants.ts`（Law 1 校验复式借贷平衡、织女账户快照与账本重放一致、且同包禁入多个有效结款批次）
- `packages/cloud/src/kit/inMemoryDb.ts`（`MemoryDocBase.insertDoc` 重复键拒绝与 `atomicUpdateDoc` 冻结快照守卫 CAS）

`--drift-only` 同时执行 `git rev-list <SYNC_COMMIT>..HEAD -- <tier1SourceFiles>`（过滤 `.tla` / `.cfg` / `.mmd` / `README.md`）。

完整模型检验命令：

```bash
./scripts/with-node.sh node scripts/formal/check-payout-settlement.mjs
```

常用调试参数：
- `node scripts/formal/check-payout-settlement.mjs --bootstrap-only`：下载并校验固定版本 JDK 与 `tla2tools.jar`。
- `node scripts/formal/check-payout-settlement.mjs --drift-only`：仅跑 Tier-1 非传递哈希 + fail-closed 相对 sidecar 检查 + Tier-2 词法壳不变式、配置/突变体完整性、`SKILL.md` 一致性、`SYNC_COMMIT` 新鲜度与 SANY 语法检查。
- `node scripts/formal/check-payout-settlement.mjs --cfg-only`：仅校验 `PayoutSettlement.cfg` 与 `mutants/*.cfg`（及突变体 `.tla` 结束分隔符）。
- `node scripts/formal/check-payout-settlement.mjs --allow-drift`：仅在本地迭代修改模型期间临时忽略漂移。
- `node scripts/formal/check-payout-settlement.mjs --main-only --trace` / `--mutant <name> --trace`：打印原始反例轨迹。

---

## 2. 安全性质与突变体

模型 [formal/payout-settlement/PayoutSettlement.tla](../../../formal/payout-settlement/PayoutSettlement.tla) 检验 5 条核心不变式（另含 `CHECK_DEADLOCK TRUE`）：

1. **`TypeOK`**：全部状态变量落入定义域。
2. **`DoubleEntryLedgerBalanced`**：复式记账借贷总额始终相等，每位织女应付快照等于初始应计减已出账借方且非负。
3. **`NoDuplicatePayoutPerPackage`**：每个织女包裹最多入账打款一次，跨批次与重试绝不重复记账，`pkgStatus = "settled"` 与单次入账严格等价。
4. **`NoSupersededLeaseOrVoidedConfirm`**：被接管旧租约或已作废批次禁止落账或结批；已作废批次绝无任何打款凭证；`settlementBatchLock` 与活动批次状态严格一致。
5. **`PartialBouncePreservesUnpaidObligation`**：部分退票（`itemStatus = "failed"`）当批零打款，全额保留织女 `payableBalanceFen` 与包裹 `settled_ready` 资格待下批重试。

**主配置与 5 个突变体**（见 `formal/payout-settlement/PayoutSettlement.cfg` 与 `mutants/`）：
- 主配置开启全部 4 个守卫布尔常量（`G_IdempotentPayoutKey`、`G_LeaseCheckOnWorkerCommit`、`G_BalancedPayoutEntry`、`G_BlockBounceAfterPayout`），**5 条不变式必须全绿 PASS 且 0 死锁**。
- 5 个突变体必须各自触发预期违例：
  - `no_idempotent_payout_key` → `NoDuplicatePayoutPerPackage`
  - `no_lease_fence_on_commit` → `NoSupersededLeaseOrVoidedConfirm`
  - `no_balanced_bounce_ledger` → `DoubleEntryLedgerBalanced`
  - `allow_bounce_after_payout` → `PartialBouncePreservesUnpaidObligation`
  - `no_void_payout_guard`（独立突变模块 `mutants/no_void_payout_guard.tla` `EXTENDS PayoutSettlement`）→ `NoSupersededLeaseOrVoidedConfirm`

---

## 3. 建模边界与明确未覆盖范围

**建模边界**：2 位织女（应付 `w1=2`、`w2=1`）、2 个并发管理员进程（`a1`、`a2`）、最多 2 个顺序批次（`b1`、`b2`）、离散时钟 `LeaseTTL = 2`（对应 `CONFIRMING_STALE_VOID_MS = 5 min`）、`MaxTime = 4`、`MaxLeaseEpoch = 3`。

**明确未覆盖（通过本检验不代表以下场景无竞态）**：
- **纯墙钟超时但尚未被新进程接管/作废的旧进程提交**：真实实现 `supplyAndPayout.ts:567` 通过服务端事务内的 `status === "confirming" && confirmLeaseOwner === leaseOwner` 围栏与幂等键 `payout:<batchId>:<weaverId>` 保证互斥；若无接管且未作废，旧进程仍可原子完成并被后续接管的 `hasPayoutLedgerEntryTx` 识别。
- **多法人主体拆分凭证（`entityAmounts`）的逐主体对账与单主体限定导出（`legalEntityId`）**。
- **3 个及以上顺序结款批次或 3 名以上并发管理员进程**。
- **下游网银 CSV 导出、银行卡密文解密失败与线下人工汇款真实到账状态**。

---

## 4. 更新流程

1. 审阅 `git log <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`，确认所有变更未削弱模型守卫；
2. 跑 `./scripts/with-node.sh node scripts/formal/check-payout-settlement.mjs --allow-drift` 获取全量 TLC 结果与最新 `covered files SHA-256`；
3. 如有语义变化，同步更新 `formal/payout-settlement/PayoutSettlement.tla`、`mutants/` 与 `formal/payout-settlement/view.mjs`（并重跑 `view.mjs --write`）；
4. 同步更新本文件与 `scripts/formal/check-payout-settlement.mjs` 中的 `SYNC_COMMIT`、`SYNC_COVERED_SHA256`、`COVERED_FILES` 与 `TIER2_SHELL_GUARDS`，再跑完整校验与 `npm run verify`。
