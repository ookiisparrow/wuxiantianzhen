---
name: verify-blind-qc-sla-formal
description: "对「成品盲审质检 × 防自审隔离 × 审核 SLA 告警不自动通过 × 审照单 CAS 锁 × 取消包裹防并发回退」交互状态机执行 TLA+/TLC 形式化模型检验。凡修改 submitReviewerDecision / sweepPhotoReviewSla / adminArbitratePhotoReview / loadPendingReviewForReviewer（packages/cloud/src/services/fulfillment/photoReviewOps.ts）、submitFinishedWork / sealAndSubmitShipment（packages/cloud/src/services/fulfillment.ts）、留货入库质检（keptStock.ts）或订单生命周期守卫（packages/cloud/src/kit/orderLifecycle.ts）时，必须读取并运行本技能。"
---

# 成品盲审质检 × SLA 告警 × 审照单 CAS × 取消并发防护 — 形式化验证技能

本技能用 **TLA+ / TLC** 穷举单包裹成品提交（常规/疑重/免审）、留货入库质检、绑定织女的自审账号与两名独立审核员并发读快照/落锤/版本冲突重试、管理员仲裁、审核 SLA 超时幂等告警与取消包裹并发竞态的全部可达状态。

- **SYNC_COMMIT**：`069b58a`（基线祖先提交；`--drift-only` 同时校验非模型源码自该提交起无新提交，与 `SYNC_COVERED_SHA256` 共同校验）。
- **SYNC_COVERED_SHA256**：`6828bb6e8f5e46ea42f7f1d94ddd00756ef1e2f4be5ad888ddc7a509c47a31d0`（仅在确认 `formal/blind-qc-sla/BlindQcSla.tla` 与当前受覆盖源码一致并跑通全量 TLC 检验后，同步更新本字段与 [scripts/formal/check-blind-qc-sla.mjs](../../../scripts/formal/check-blind-qc-sla.mjs) 中的 `SYNC_COVERED_SHA256` 与 `SYNC_COMMIT`）。
- **结果解读约定**：凡读取任意一次 TLC 检验结果（主配置违例反例、突变体反例或状态转移图），**必须使用 `/statechart` 技能解读**。

---

## 1. 触发范围与一键命令

漂移校验、SANY 语法校验与 `SKILL.md` 一致性（`SYNC_COMMIT`、`SYNC_COVERED_SHA256` 与全部 `COVERED_FILES` 根文件）由 [scripts/formal/check-blind-qc-sla.mjs](../../../scripts/formal/check-blind-qc-sla.mjs) 作为唯一代码真源：

**根覆盖文件（`COVERED_FILES`）**：
- `packages/cloud/src/services/fulfillment/photoReviewOps.ts`
- `packages/cloud/src/services/fulfillment.ts`
- `packages/cloud/src/kit/orderLifecycle.ts`
- `formal/blind-qc-sla/BlindQcSla.tla`
- `formal/blind-qc-sla/BlindQcSla.cfg`
- `formal/blind-qc-sla/mutants/allow_self_review.cfg`
- `formal/blind-qc-sla/mutants/cancelled_pkg_to_ready_to_ship.cfg`
- `formal/blind-qc-sla/mutants/drop_photo_review_cas.cfg`
- `formal/blind-qc-sla/mutants/sla_timeout_auto_approves.cfg`

`--drift-only` 同时执行 `git rev-list <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`（过滤 `.tla` / `.cfg` / `.mmd` / `README.md`）。

完整模型检验命令：

```bash
./scripts/with-node.sh node scripts/formal/check-blind-qc-sla.mjs
```

常用调试参数：
- `node scripts/formal/check-blind-qc-sla.mjs --bootstrap-only`：下载并校验固定版本 JDK 与 `tla2tools.jar`。
- `node scripts/formal/check-blind-qc-sla.mjs --drift-only`：仅跑传递文件哈希、配置/突变体完整性、`SKILL.md` 一致性、`SYNC_COMMIT` 新鲜度与 SANY 语法检查。
- `node scripts/formal/check-blind-qc-sla.mjs --cfg-only`：仅校验 `BlindQcSla.cfg` 与 `mutants/*.cfg`（及突变体 `.tla` 结束分隔符）。
- `node scripts/formal/check-blind-qc-sla.mjs --allow-drift`：仅在本地迭代修改模型期间临时忽略漂移。
- `node scripts/formal/check-blind-qc-sla.mjs --main-only --trace` / `--mutant <name> --trace`：打印原始反例轨迹。

---

## 2. 安全性质与突变体

模型 [formal/blind-qc-sla/BlindQcSla.tla](../../../formal/blind-qc-sla/BlindQcSla.tla) 检验 5 条核心不变式（另含 `CHECK_DEADLOCK TRUE`）：

1. **`TypeOK`**：全部状态变量落入定义域。
2. **`SingleFinalDecisionPerReview`**：每张审照单最多产生 1 次终审决定；审核员决定记录数、`voteCount`、`totalCount` 与三类结果计数（`exquisite` / `pass` / `reject`）严格一致；因包裹取消系统关闭或仍待审的审照单零决定记录。
3. **`NoSelfReviewEverDecides`**：与目标织女绑定的审核账号（`r_self`）绝不产生任何审照决定记录或计数增长。
4. **`SlaTimeoutNeverAutoApproves`**：审核超时巡检仅对非取消包裹（及留货待入库质检包裹）发出一次幂等工单与系统告警，并保持 `pending` 队列开放，绝不自动通过。
5. **`CancelledPackageNeverEntersReadyToShip`**：包裹一旦进入 `cancelled_full` 或 `cancelled_made`，并发审核通过或管理员仲裁绝不能将其推回 `awaiting_seal` 或 `ready_to_ship`。

**主配置与 4 个突变体**（见 `formal/blind-qc-sla/BlindQcSla.cfg` 与 `mutants/`）：
- 主配置开启全部 4 个守卫布尔常量（`G_BlockSelfReview`、`G_SlaAlertOnlyNeverAutoApprove`、`G_PhotoReviewCas`、`G_BlockCancelledPkgApproval`），**5 条不变式必须全绿 PASS 且 0 死锁**。
- 4 个突变体必须各自触发预期违例：
  - `allow_self_review` → `NoSelfReviewEverDecides`
  - `sla_timeout_auto_approves` → `SlaTimeoutNeverAutoApproves`
  - `drop_photo_review_cas` → `SingleFinalDecisionPerReview`
  - `cancelled_pkg_to_ready_to_ship` → `CancelledPackageNeverEntersReadyToShip`

---

## 3. 建模边界与明确未覆盖范围

**建模边界**：1 个包裹（织女 `w1`）、1 张审照单槽位、3 个审核员账号（`r_self` 绑定 `w1`，`r1` / `r2` 为独立审核员）、1 个管理员仲裁进程、3 种审核结论（`exquisite` / `pass` / `reject`）、离散 SLA 时钟 `0..1`、`MaxVersion = 6`。

**明确未覆盖（通过本检验不代表以下场景无竞态）**：
- **前置鉴权与事务提交之间的审核账号变更**：真实实现 `photoReviewOps.ts:200` 在 `db.transaction` 之外读取 `reviewer` 快照检查 `status` 与 `boundUserId`，事务内仅用 `() => true` 递增计数（依赖管理员停用/重绑账号的低频操作边界）。
- **留货待入库质检并发双提交**：`keptStock.ts:33` 非免审分支在事务内直接插入新审照单而未复核 `freshPkg.pendingStockQcAt`，并发双提交可能插入多张待审单，但首个通过会清除 `pendingStockQcAt`，后续审批在 `photoReviewOps.ts:140-144` 安全空退。
- **退回返工后的第 2 轮及以上审照单 ID 生命周期与 `recruit_funnel` 试织/作品集场景**。
- **最小停留时长（`MIN_REVIEWER_DWELL_MS = 2000`）、EXIF 剥离、订阅消息发送与快递预约外部副作用**。

---

## 4. 更新流程

1. 审阅 `git log <SYNC_COMMIT>..HEAD -- <sourceCoveredFiles>`，确认所有变更未削弱模型守卫；
2. 跑 `./scripts/with-node.sh node scripts/formal/check-blind-qc-sla.mjs --allow-drift` 获取全量 TLC 结果与最新 `covered files SHA-256`；
3. 如有语义变化，同步更新 `formal/blind-qc-sla/BlindQcSla.tla`、`mutants/` 与 `formal/blind-qc-sla/view.mjs`（并重跑 `view.mjs --write`）；
4. 同步更新本文件与 `scripts/formal/check-blind-qc-sla.mjs` 中的 `SYNC_COMMIT` 与 `SYNC_COVERED_SHA256`（以及 `COVERED_FILES`），再跑完整校验与 `npm run verify`。
