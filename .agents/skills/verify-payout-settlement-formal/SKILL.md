---
name: verify-payout-settlement-formal
description: "对「14 天网银结款批次 × 5 分钟核销租约 × 作废/部分退票重结 × 复式账本」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改结款建批、5 分钟核销租约与超时接管、整批作废、退票保留余额或复式记账逻辑（packages/cloud/src/services/supplyAndPayout.ts / packages/cloud/src/kit/ledger.ts）时，必须读取并运行本技能。"
disable-model-invocation: true
---

# 14 天批量结款 × 5 分钟核销租约 × 作废/部分退票 × 复式账本 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举两织女两批次结款、两管理员进程并发领租约/崩溃释放/超时接管、未打款批次作废、部分退票重入下批与复式记账借贷校验的全部可达状态。

- **结果解读约定**：凡读取任意一次 TLC 检验结果（主配置违例反例、突变体反例或状态转移图），**必须使用 `/statechart` 技能解读**。

---

## 1. 触发范围与一键命令

结构化边界漂移校验（`COVERED_FILES` 磁盘存在性、`TIER1_ALLOWED_SUPPORT_IMPORTS` 与 `@wxtz/shared` barrel AST 导入守卫、主配置/突变体完整性）、SANY 语法校验与 `SKILL.md` `COVERED_FILES` 一致性由 [scripts/formal/check-payout-settlement.mjs](../../../scripts/formal/check-payout-settlement.mjs) 作为唯一代码真源并已接入 `npm run verify`（`--drift-only`）：

**根覆盖文件（`COVERED_FILES`）**：
- `packages/cloud/src/services/supplyAndPayout.ts`
- `packages/cloud/src/kit/ledger.ts`
- `formal/payout-settlement/PayoutSettlement.tla`
- `formal/payout-settlement/PayoutSettlement.cfg`

任何受覆盖文件新增未列出的本地相对 import（含 `.js -> .ts`、裸 `.` / `..`、跨工作区非 `@wxtz/shared` 包、未授权 `@wxtz/shared` 符号或不可解析的动态 `import()`）都会立即触发 fail-closed 漂移阻断。

完整模型检验命令：

```bash
./scripts/with-node.sh node scripts/formal/check-payout-settlement.mjs
```

常用调试参数：
- `node scripts/formal/check-payout-settlement.mjs --bootstrap-only`：优先离线复用主工作树 JDK 与 `tla2tools.jar`，缺失时下载并校验固定版本工具链。
- `node scripts/formal/check-payout-settlement.mjs --drift-only`：仅跑 `COVERED_FILES` 存在性、AST sidecar/barrel 导入守卫、配置/突变体完整性、`SKILL.md` 一致性与 SANY 语法检查。
- `node scripts/formal/check-payout-settlement.mjs --cfg-only`：仅校验 `PayoutSettlement.cfg` 与 `mutants/*.cfg`（及突变体 `.tla` 结束分隔符）。
- `node scripts/formal/check-payout-settlement.mjs --allow-drift`：仅在本地迭代修改模型期间临时忽略结构漂移。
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
- **纯墙钟超时但尚未被新进程接管/作废的旧进程提交**：真实实现 `supplyAndPayout.ts:723` 通过服务端事务内的 `status === "confirming" && confirmLeaseOwner === leaseOwner` 围栏与幂等键 `payout:<batchId>:<weaverId>` 保证互斥；若无接管且未作废，旧进程仍可原子完成并被后续接管的 `hasPayoutLedgerEntryTx` 识别。
- **多法人主体拆分凭证（`entityAmounts`）的逐主体对账与单主体限定导出（`legalEntityId`）**。
- **3 个及以上顺序结款批次或 3 名以上并发管理员进程**。
- **下游网银 CSV 导出、银行卡密文解密失败与线下人工汇款真实到账状态**。

---

## 4. 更新流程

1. 核对受覆盖源码变更，确认所有改动未削弱模型守卫；
2. 如有语义或依赖边界变化，同步更新 `formal/payout-settlement/PayoutSettlement.tla`、`mutants/`、`formal/payout-settlement/view.mjs`（并重跑 `view.mjs --write`）、`COVERED_FILES` / `TIER1_ALLOWED_SUPPORT_IMPORTS` 与本文件；
3. 运行 `./scripts/with-node.sh npm run formal:payout-settlement`、`./scripts/with-node.sh node formal/payout-settlement/view.mjs --check` 与 `npm run verify`。
