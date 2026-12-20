---
name: verify-payout-settlement-formal
description: "对「14 天网银结款批次 × 5 分钟核销租约 × 作废/部分退票重结 × 复式账本」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改结款建批、5 分钟核销租约与超时接管、整批作废、退票保留余额或复式记账逻辑（packages/cloud/src/services/supplyAndPayout.ts / packages/cloud/src/kit/ledger.ts）时，必须读取并运行本技能。"
---

# 14 天批量结款 × 5 分钟核销租约 × 作废/部分退票 × 复式账本 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举两织女两批次结款、两管理员进程并发领租约/崩溃释放/超时接管、未打款批次作废、部分退票重入下批与复式记账借贷校验的全部可达状态。

- **SYNC_COMMIT**：`6c29c08`（基线祖先提交；`--drift-only` 同时校验非模型源码自该提交起无新提交，与 `SYNC_COVERED_SHA256` 共同校验）。
- **SYNC_COVERED_SHA256**：`a2e34e8a75672d0a9b25f13f5dcae363d9660e0cd866e723bead790d3461c240`（仅在确认 `formal/payout-settlement/PayoutSettlement.tla` 与当前受覆盖源码一致并跑通全量 TLC 检验后，同步更新本字段与 [scripts/formal/check-payout-settlement.mjs](../../../scripts/formal/check-payout-settlement.mjs) 中的 `SYNC_COVERED_SHA256` 与 `SYNC_COMMIT`）。
- **结果解读约定**：凡读取任意一次 TLC 检验结果（主配置违例反例、突变体反例或状态转移图），**必须使用 `/statechart` 技能解读**。

---

## 1. 触发范围与一键命令

漂移校验、SANY 语法校验与 `SKILL.md` 一致性（`SYNC_COMMIT`、`SYNC_COVERED_SHA256` 与全部 `COVERED_FILES` 根文件）由 [scripts/formal/check-payout-settlement.mjs](../../../scripts/formal/check-payout-settlement.mjs) 作为唯一代码真源：

**根覆盖文件（`COVERED_FILES`）**：
- `packages/cloud/src/services/supplyAndPayout.ts`
- `packages/cloud/src/kit/ledger.ts`
- `formal/payout-settlement/PayoutSettlement.tla`
- `formal/payout-settlement/PayoutSettlement.cfg`
- `formal/payout-settlement/mutants/allow_bounce_after_payout.cfg`
- `formal/payout-settlement/mutants/no_balanced_bounce_ledger.cfg`
- `formal/payout-settlement/mutants/no_idempotent_payout_key.cfg`
- `formal/payout-settlement/mutants/no_lease_fence_on_commit.cfg`
- `formal/payout-settlement/mutants/no_void_payout_guard.cfg`
- `formal/payout-settlement/mutants/no_void_payout_guard.tla`

`--drift-only` 同时执行 `git rev-list <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`（过滤 `.tla` / `.cfg` / `.mmd` / `README.md`）。

完整模型检验命令：

```bash
./scripts/with-node.sh node scripts/formal/check-payout-settlement.mjs
```

常用调试参数：
- `node scripts/formal/check-payout-settlement.mjs --bootstrap-only`：下载并校验固定版本 JDK 与 `tla2tools.jar`。
- `node scripts/formal/check-payout-settlement.mjs --drift-only`：仅跑传递文件哈希、配置/突变体完整性、`SKILL.md` 一致性、`SYNC_COMMIT` 新鲜度与 SANY 语法检查。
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
4. 同步更新本文件与 `scripts/formal/check-payout-settlement.mjs` 中的 `SYNC_COMMIT` 与 `SYNC_COVERED_SHA256`（以及 `COVERED_FILES`），再跑完整校验与 `npm run verify`。
