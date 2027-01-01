import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { verifyPersistedDoubleEntryLedger, type PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import {
  assertBankNegativeControlsAllRejected,
  assertFinalReconcileResponse,
  assertFreightReconciliationDelta,
  assertRedactedBankCsvMatchesBatch,
  assertRedactedBankReturnReceiptMatchesBatch,
} from "./financeValidators.ts";
import { isRecord, type ReceiptFinancialSummary } from "./types.ts";
import {
  assertCleanVerifiedMpConsole,
  assertExternalSignBackPropagated,
  assertRealModalSpy,
  assertRealPreviewSpyAndShots,
} from "./validators.ts";

export interface P1ReworkValidationResult {
  financialSummary: ReceiptFinancialSummary;
  checksPassed: string[];
  bankNegativeControlsRejected: number;
  consoleProbesVerified: string[];
}

interface ReworkBranchRef {
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaverId: string;
  initialReviewId: string;
  reworkReviewId?: string;
  bagCode: string;
  trackingNo: string;
}

const QC_ALERT_TICKET_PREFIXES = ["tkt_qc_dup_", "tkt_qc_sla_", "tkt_watch_qc_needs_admin_"] as const;
const OPEN_TICKET_STATUSES = new Set(["open", "in_progress", "processing"]);

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  assert(isRecord(parsed), `Expected JSON object at ${filePath}`);
  return parsed;
}

function parseReworkBranchRef(raw: unknown, label: string, requireReworkReview: boolean): ReworkBranchRef {
  assert(isRecord(raw), `Missing P1-02 branch summary "${label}"`);
  const externalOrderId = String(raw.externalOrderId ?? "");
  const orderId = String(raw.orderId ?? "");
  const packageId = String(raw.packageId ?? "");
  const fulfillWeaverId = String(raw.fulfillWeaverId ?? "");
  const initialReviewId = String(raw.initialReviewId ?? "");
  const reworkReviewId = typeof raw.reworkReviewId === "string" && raw.reworkReviewId.trim() ? raw.reworkReviewId.trim() : undefined;
  const bagCode = String(raw.bagCode ?? "");
  const trackingNo = String(raw.trackingNo ?? "");
  assert(/^\d{16,19}$/.test(externalOrderId), `Invalid ${label}.externalOrderId: "${externalOrderId}"`);
  assert(orderId && packageId && fulfillWeaverId && initialReviewId && bagCode && trackingNo, `Incomplete ${label} IDs`);
  if (requireReworkReview) {
    assert(reworkReviewId && reworkReviewId !== initialReviewId, `${label}: missing distinct reworkReviewId`);
  }
  return { externalOrderId, orderId, packageId, fulfillWeaverId, initialReviewId, ...(reworkReviewId ? { reworkReviewId } : {}), bagCode, trackingNo };
}

function toStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String).filter(Boolean) : [];
}

function assertDisjointStrings(a: readonly string[], b: readonly string[], label: string): void {
  const setA = new Set(a);
  for (const item of b) {
    assert(!setA.has(item), `${label}: expected disjoint sets, found shared item "${item}"`);
  }
}

function assertNoStaleQcTodosInSnapshot(snap: PersistedDbSnapshot, branchPkgIds: ReadonlySet<string>, label: string): void {
  const openReviews = (snap.collections.photoReviews ?? []).filter((r) => r.status === "pending" || r.status === "needs_admin");
  assert.equal(openReviews.length, 0, `${label}: expected 0 pending/needs_admin photoReviews, got ${openReviews.length}`);

  const openQcTickets = (snap.collections.tickets ?? []).filter((t) => {
    const id = String(t._id ?? "");
    const related = String(t.relatedId ?? "");
    const isQcAlert = QC_ALERT_TICKET_PREFIXES.some((prefix) => id.startsWith(prefix)) || branchPkgIds.has(related);
    return isQcAlert && OPEN_TICKET_STATUSES.has(String(t.status ?? ""));
  });
  assert.equal(
    openQcTickets.length,
    0,
    `${label}: expected 0 open/in_progress QC tickets, got ${openQcTickets.map((t) => `${String(t._id)}:${String(t.status)}`).join(", ")}`,
  );

  const stuckPkgs = (snap.collections.orderPackages ?? []).filter(
    (p) => branchPkgIds.has(String(p._id ?? "")) && (p.status === "manual_hold" || p.status === "photo_review" || p.status === "awaiting_seal"),
  );
  assert.equal(stuckPkgs.length, 0, `${label}: expected 0 branch packages stuck in manual_hold/photo_review/awaiting_seal, got ${stuckPkgs.length}`);
}

function assertSingleFulfillmentAndLedger(params: {
  branch: ReworkBranchRef;
  label: string;
  snapFinal: PersistedDbSnapshot;
  batchId: string;
  externalSignMs: number;
  reconcileNowMs: number;
}): { orderPaidFen: number; yarnFen: number; freightFen: number; craftFen: number } {
  const { branch, label, snapFinal, batchId, externalSignMs, reconcileNowMs } = params;
  const orders = (snapFinal.collections.orders ?? []).filter((o) => o.externalOrderId === branch.externalOrderId);
  assert.equal(orders.length, 1, `${label}: expected 1 order for ${branch.externalOrderId}, got ${orders.length}`);
  const orderDoc = orders[0];
  assert(orderDoc && orderDoc._id === branch.orderId, `${label}: orderId mismatch`);
  const orderPaidFen = Number(orderDoc.totalPaidFen);
  assert.equal(orderPaidFen, 5800, `${label}: expected totalPaidFen=5800, got ${String(orderDoc.totalPaidFen)}`);

  const pkgs = (snapFinal.collections.orderPackages ?? []).filter(
    (p) => Array.isArray(p.externalOrderIds) && p.externalOrderIds.includes(branch.externalOrderId),
  );
  assert.equal(pkgs.length, 1, `${label}: expected 1 package, got ${pkgs.length}`);
  const pkgDoc = pkgs[0];
  assert(pkgDoc && pkgDoc._id === branch.packageId, `${label}: packageId mismatch`);
  assert.equal(pkgDoc.status, "settled", `${label}: expected package status=settled, got ${String(pkgDoc.status)}`);
  assert.equal(pkgDoc.assignedWeaverId, branch.fulfillWeaverId, `${label}: assignedWeaverId mismatch`);
  assert.equal(pkgDoc.settledBatchId, batchId, `${label}: settledBatchId mismatch`);
  assert.equal(pkgDoc.reviewMode, "required", `${label}: expected reviewMode=required, got ${String(pkgDoc.reviewMode)}`);

  const stickers = (snapFinal.collections.bagStickers ?? []).filter((s) => s.boundPackageId === branch.packageId);
  assert.equal(stickers.length, 1, `${label}: expected 1 bound bagSticker, got ${stickers.length}`);
  assert.equal(stickers[0]?.status, "bound");
  assert.equal(stickers[0]?.code, branch.bagCode);
  assert.equal(stickers[0]?.weaverId, branch.fulfillWeaverId);

  const ships = (snapFinal.collections.shipments ?? []).filter((s) => s.packageId === branch.packageId);
  assert.equal(ships.length, 1, `${label}: expected 1 shipment, got ${ships.length}`);
  const shipDoc = ships[0];
  assert(shipDoc && shipDoc.trackingNo === branch.trackingNo, `${label}: trackingNo mismatch`);
  assert(
    typeof shipDoc.labelVerifiedAt === "number" && Number.isFinite(shipDoc.labelVerifiedAt) && shipDoc.labelVerifiedAt > 0,
    `${label}: shipment.labelVerifiedAt must be positive timestamp`,
  );

  assertExternalSignBackPropagated({
    pkgDoc,
    shipDoc,
    orderDoc,
    auditLog: snapFinal.collections.auditLog ?? [],
    externalSignMs,
    reconcileNowMs,
    pkgId: branch.packageId,
    allowedPackageStatuses: ["settled"],
  });

  const ledgerEntries = snapFinal.collections.ledgerEntries ?? [];
  assertFreightReconciliationDelta({
    externalNetFreightFen: 350,
    shipmentShippingCostFen: Number(shipDoc.shippingCostFen ?? 0),
    ledgerEntries,
    pkgId: branch.packageId,
  });

  const targetLedger = ledgerEntries.filter(
    (e) =>
      e.bizId === branch.packageId ||
      e.payeeId === branch.fulfillWeaverId ||
      (Array.isArray(e.lines) && (e.lines as Array<Record<string, unknown>>).some((l) => l.subAccountId === branch.fulfillWeaverId)),
  );
  assert.equal(targetLedger.length, 4, `${label}: expected exactly 4 ledger entries, got ${targetLedger.length}`);

  const assertPair = (id: string, drCode: string, crCode: string, fen: number, subSide?: "dr" | "cr") => {
    const matches = targetLedger.filter((e) => e._id === id);
    assert.equal(matches.length, 1, `${label}: expected 1 ledger entry ${id}, got ${matches.length}`);
    const lines = Array.isArray(matches[0]?.lines) ? (matches[0].lines as Array<Record<string, unknown>>) : [];
    assert.deepEqual(
      lines.map((l) => [l.accountCode, l.debitFen, l.creditFen, l.subAccountId]),
      [
        [drCode, fen, 0, subSide === "dr" ? branch.fulfillWeaverId : undefined],
        [crCode, 0, fen, subSide === "cr" ? branch.fulfillWeaverId : undefined],
      ],
      `${label}: ledger lines mismatch on ${id}`,
    );
  };
  assertPair(`accrue_yarn:${branch.packageId}`, "EXP_MATERIAL_COST", "LIAB_YARN_POOL", 400, "cr");
  assertPair(`ship_fee:${branch.packageId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350);
  assertPair(`accrue:${branch.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, "cr");
  assertPair(`payout:${batchId}:${branch.fulfillWeaverId}`, "LIAB_WEAVER_PAYABLE", "ASSET_BANK_CASH", 2800, "dr");

  const acc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === branch.fulfillWeaverId);
  assert(acc, `${label}: missing weaverAccount for ${branch.fulfillWeaverId}`);
  assert.equal(Number(acc.payableBalanceFen), 0, `${label}: final payableBalanceFen must be 0`);
  assert.equal(Number(acc.yarnPoolBalanceFen), 400, `${label}: final yarnPoolBalanceFen must be 400`);

  const userDoc = (snapFinal.collections.users ?? []).find((u) => u._id === branch.fulfillWeaverId);
  assert(userDoc, `${label}: missing userDoc for ${branch.fulfillWeaverId}`);
  assert.equal(Number(userDoc.completedOrderCount ?? 0), 1, `${label}: expected completedOrderCount=1 after shipping`);

  return { orderPaidFen, yarnFen: 400, freightFen: 350, craftFen: 2800 };
}

export function validateP1ReworkArtifacts(params: {
  runDir: string;
  summary: Record<string, unknown>;
}): P1ReworkValidationResult {
  const { runDir, summary } = params;
  const checksPassed: string[] = [];

  const finalDbPath = path.join(runDir, "db-snapshot-final.json");
  const step06TodosPath = path.join(runDir, "db-snapshot-step06-post-ship-todos.json");
  const step10DbPath = path.join(runDir, "db-snapshot-step10-unsign-control.json");
  const redactedCsvPath = path.join(runDir, "bank-payout-redacted.csv");
  const bankControlsPath = path.join(runDir, "bank-receipt-controls.json");
  const bankReceiptPath = path.join(runDir, "bank-return-receipt-redacted.json");
  const mpConsolePath = path.join(runDir, "mp-console.log");
  const cardShotPath = path.join(runDir, "08a-step03-reviewer-card.jpg");
  const frontPreviewPath = path.join(runDir, "08b-step03-preview-front.jpg");
  const sidePreviewPath = path.join(runDir, "08c-step03-preview-side.jpg");
  for (const reqFile of [
    finalDbPath,
    step06TodosPath,
    step10DbPath,
    redactedCsvPath,
    bankControlsPath,
    bankReceiptPath,
    mpConsolePath,
    cardShotPath,
    frontPreviewPath,
    sidePreviewPath,
  ]) {
    assert(fs.existsSync(reqFile), `Missing required P1-02 artifact: ${path.basename(reqFile)}`);
  }

  const snapFinal = readJsonObject(finalDbPath) as unknown as PersistedDbSnapshot;
  const snapStep06Todos = readJsonObject(step06TodosPath) as unknown as PersistedDbSnapshot;
  const snapStep10Ctrl = readJsonObject(step10DbPath) as unknown as PersistedDbSnapshot;
  const bankControlsDoc = readJsonObject(bankControlsPath);
  const bankReceiptDoc = readJsonObject(bankReceiptPath);

  const branches = isRecord(summary.branches) ? summary.branches : null;
  assert(branches, "summary.json missing branches object");
  const control = parseReworkBranchRef(branches.control, "branches.control", false);
  const reworkBranch = parseReworkBranchRef(branches.rejectReworkBranch, "branches.rejectReworkBranch", true);
  const dupBranch = parseReworkBranchRef(branches.duplicatePhotoBranch, "branches.duplicatePhotoBranch", true);
  const allBranches = [control, reworkBranch, dupBranch] as const;

  assert.equal(new Set(allBranches.map((b) => b.externalOrderId)).size, 3, "P1-02 requires 3 distinct externalOrderIds");
  assert.equal(new Set(allBranches.map((b) => b.packageId)).size, 3, "P1-02 requires 3 distinct packageIds");
  assert.equal(new Set(allBranches.map((b) => b.fulfillWeaverId)).size, 3, "P1-02 requires 3 distinct fulfilling weavers");

  const chain = isRecord(summary.chain) ? summary.chain : {};
  const batchId = String(chain.settlementBatchId ?? "");
  const returnedWeaverId = String(chain.returnedPayeeWeaverId ?? "usr_w_live_01");
  const returnedRetainedFen = Number(chain.returnedPayeeRetainedFen ?? 6000);
  assert(batchId, "summary.json missing chain.settlementBatchId");

  const allReviews = snapFinal.collections.photoReviews ?? [];
  const allDecisions = snapFinal.collections.reviewDecisions ?? [];

  const ctrlReviews = allReviews.filter((r) => r.targetId === control.packageId);
  assert.equal(ctrlReviews.length, 1, `control: expected 1 photoReview, got ${ctrlReviews.length}`);
  const ctrlRev = ctrlReviews[0]!;
  assert.equal(ctrlRev._id, control.initialReviewId, "control: reviewId mismatch");
  assert.equal(ctrlRev.status, "approved", `control: expected approved, got ${String(ctrlRev.status)}`);
  assert.notEqual(ctrlRev.duplicateFlag, true, "control: expected duplicateFlag !== true");
  assert.equal(ctrlRev.finalDecisionBy, "revacc_rev_01", `control: expected finalDecisionBy=revacc_rev_01, got ${String(ctrlRev.finalDecisionBy)}`);
  const ctrlDecs = allDecisions.filter((d) => d.reviewId === ctrlRev._id);
  assert.equal(ctrlDecs.length, 1, `control: expected 1 reviewDecision, got ${ctrlDecs.length}`);
  assert.equal(ctrlDecs[0]?.reviewerId, "revacc_rev_01", `control: decision reviewerId mismatch: ${String(ctrlDecs[0]?.reviewerId)}`);
  assert(ctrlDecs[0]?.verdict === "pass" || ctrlDecs[0]?.verdict === "exquisite", `control: decision verdict must be pass or exquisite, got ${String(ctrlDecs[0]?.verdict)}`);
  if (ctrlRev.verdict !== undefined) {
    assert.equal(ctrlDecs[0]?.verdict, ctrlRev.verdict, "control: decision verdict must match photoReview.verdict");
  }
  checksPassed.push("p1_02_normal_control_single_blind_qc");

  const rewReviews = allReviews.filter((r) => r.targetId === reworkBranch.packageId);
  assert.equal(rewReviews.length, 2, `rejectReworkBranch: expected 2 photoReviews, got ${rewReviews.length}`);
  const rewRev1 = rewReviews.find((r) => r._id === reworkBranch.initialReviewId);
  const rewRev2 = rewReviews.find((r) => r._id === reworkBranch.reworkReviewId);
  assert(rewRev1 && rewRev2, "rejectReworkBranch: missing initialReviewId or reworkReviewId in photoReviews");
  assert.equal(rewRev1.status, "rejected", `rejectReworkBranch: rev1 expected rejected, got ${String(rewRev1.status)}`);
  assert.equal(rewRev1.verdict, "reject", `rejectReworkBranch: rev1 expected verdict=reject, got ${String(rewRev1.verdict)}`);
  assert.equal(rewRev1.finalDecisionBy, "revacc_rev_01", `rejectReworkBranch: rev1 expected blind reviewer revacc_rev_01`);
  const rew1Tags = toStringList(rewRev1.rejectPartTags);
  assert(rew1Tags.length >= 1, "rejectReworkBranch: rev1 must record >= 1 rejectPartTags");
  assert(typeof rewRev1.rejectReason === "string" && rewRev1.rejectReason.trim().length > 0, "rejectReworkBranch: rev1 missing non-empty rejectReason");
  const rew1Decs = allDecisions.filter((d) => d.reviewId === rewRev1._id);
  assert.equal(rew1Decs.length, 1, `rejectReworkBranch: rev1 expected 1 reviewDecision, got ${rew1Decs.length}`);
  assert.equal(rew1Decs[0]?.reviewerId, "revacc_rev_01", `rejectReworkBranch: rev1 decision reviewerId mismatch: ${String(rew1Decs[0]?.reviewerId)}`);
  assert.equal(rew1Decs[0]?.verdict, "reject", "rejectReworkBranch: rev1 decision verdict must be reject");

  assert.equal(rewRev2.status, "approved", `rejectReworkBranch: rev2 expected approved, got ${String(rewRev2.status)}`);
  assert.equal(rewRev2.finalDecisionBy, "revacc_rev_01", `rejectReworkBranch: rev2 expected blind reviewer revacc_rev_01, got ${String(rewRev2.finalDecisionBy)}`);
  assert.notEqual(rewRev2.duplicateFlag, true, "rejectReworkBranch: rev2 expected duplicateFlag !== true");
  assert(Number(rewRev2.createdAt) >= Number(rewRev1.decidedAt ?? 0), "rejectReworkBranch: rev2.createdAt must be >= rev1.decidedAt");
  const rew1Files = toStringList(rewRev1.photoFileIds);
  const rew2Files = toStringList(rewRev2.photoFileIds);
  const rew1Hashes = toStringList(rewRev1.imageHashes);
  const rew2Hashes = toStringList(rewRev2.imageHashes);
  assert(rew1Files.length >= 2 && rew2Files.length >= 2, "rejectReworkBranch: both reviews require >= 2 photoFileIds");
  assert(rew1Hashes.length >= 2 && rew2Hashes.length >= 2, "rejectReworkBranch: both reviews require >= 2 imageHashes");
  assert.equal(new Set(rew2Hashes).size, rew2Hashes.length, "rejectReworkBranch: rev2 imageHashes must be unique");
  assert.equal(new Set(rew2Files).size, rew2Files.length, "rejectReworkBranch: rev2 photoFileIds must be unique");
  for (const other of allReviews) {
    if (other._id === rewRev2._id) continue;
    assertDisjointStrings(toStringList(other.photoFileIds), rew2Files, `rejectReworkBranch.rev2 vs ${String(other._id)} photoFileIds`);
    assertDisjointStrings(toStringList(other.imageHashes), rew2Hashes, `rejectReworkBranch.rev2 vs ${String(other._id)} imageHashes`);
  }
  const rew2Decs = allDecisions.filter((d) => d.reviewId === rewRev2._id);
  assert.equal(rew2Decs.length, 1, `rejectReworkBranch: rev2 expected 1 reviewDecision, got ${rew2Decs.length}`);
  assert.equal(rew2Decs[0]?.reviewerId, "revacc_rev_01", `rejectReworkBranch: rev2 decision reviewerId mismatch: ${String(rew2Decs[0]?.reviewerId)}`);
  assert(rew2Decs[0]?.verdict === "pass" || rew2Decs[0]?.verdict === "exquisite", "rejectReworkBranch: rev2 decision must be pass or exquisite");
  if (rewRev2.verdict !== undefined) {
    assert.equal(rew2Decs[0]?.verdict, rewRev2.verdict, "rejectReworkBranch: rev2 decision verdict must match photoReview.verdict");
  }

  const reworkChecks = isRecord(summary.reworkChecks) ? summary.reworkChecks : {};
  assert.equal(reworkChecks.weaverWorkRejectBannerVerified, true, "rejectReworkBranch: weaverWorkRejectBannerVerified must be true");
  assert.equal(reworkChecks.weaverSubmitRejectStateVerified, true, "rejectReworkBranch: weaverSubmitRejectStateVerified must be true");
  checksPassed.push("p1_02_blind_qc_reject_and_rework_reapproved");

  const dupReviews = allReviews.filter((r) => r.targetId === dupBranch.packageId);
  assert.equal(dupReviews.length, 2, `duplicatePhotoBranch: expected 2 photoReviews, got ${dupReviews.length}`);
  const dupRev1 = dupReviews.find((r) => r._id === dupBranch.initialReviewId);
  const dupRev2 = dupReviews.find((r) => r._id === dupBranch.reworkReviewId);
  assert(dupRev1 && dupRev2, "duplicatePhotoBranch: missing initialReviewId or reworkReviewId in photoReviews");
  assert.equal(dupRev1.status, "rejected", `duplicatePhotoBranch: rev1 expected rejected, got ${String(dupRev1.status)}`);
  assert.equal(dupRev1.duplicateFlag, true, "duplicatePhotoBranch: rev1 must have duplicateFlag === true");
  const dup1Hashes = toStringList(dupRev1.imageHashes);
  assert(dup1Hashes.length >= 2, "duplicatePhotoBranch: rev1 requires >= 2 imageHashes");
  const otherOrderHashes = new Set<string>(
    allReviews
      .filter((r) => r.targetId !== dupBranch.packageId)
      .flatMap((r) => toStringList(r.imageHashes)),
  );
  const hasIntraDup = new Set(dup1Hashes).size < dup1Hashes.length;
  const hasCrossDup = dup1Hashes.some((h) => otherOrderHashes.has(h));
  assert(hasIntraDup || hasCrossDup, "duplicatePhotoBranch: rev1 imageHashes must actually collide with another order or within submission");

  const dup1Decs = allDecisions.filter((d) => d.reviewId === dupRev1._id);
  assert.equal(dup1Decs.length, 0, `duplicatePhotoBranch: rev1 (needs_admin) must have 0 blind reviewDecisions, got ${dup1Decs.length}`);
  const dup1Decider = String(dupRev1.finalDecisionBy ?? "");
  assert(
    dup1Decider.length > 0 && !dup1Decider.startsWith("rev_") && !dup1Decider.startsWith("revacc_"),
    `duplicatePhotoBranch: rev1 must be arbitrated by admin operator, got "${dup1Decider}"`,
  );
  assert(typeof dupRev1.rejectReason === "string" && dupRev1.rejectReason.trim().length > 0, "duplicatePhotoBranch: rev1 missing non-empty rejectReason");

  const dupTicketId = `tkt_qc_dup_${dupRev1._id}`;
  const dupTicket = (snapFinal.collections.tickets ?? []).find((t) => t._id === dupTicketId);
  assert(dupTicket, `duplicatePhotoBranch: missing duplicate alert ticket ${dupTicketId}`);
  assert.equal(dupTicket.status, "resolved", `duplicatePhotoBranch: ${dupTicketId} must be resolved, got ${String(dupTicket.status)}`);

  assert.equal(dupRev2.status, "approved", `duplicatePhotoBranch: rev2 expected approved, got ${String(dupRev2.status)}`);
  assert.equal(dupRev2.duplicateFlag, false, "duplicatePhotoBranch: rev2 must have duplicateFlag === false");
  assert(Number(dupRev2.createdAt) >= Number(dupRev1.decidedAt ?? 0), "duplicatePhotoBranch: rev2.createdAt must be >= rev1.decidedAt");
  const dup2Hashes = toStringList(dupRev2.imageHashes);
  const dup2Files = toStringList(dupRev2.photoFileIds);
  assert(dup2Hashes.length >= 2 && new Set(dup2Hashes).size === dup2Hashes.length, "duplicatePhotoBranch: rev2 must have distinct fresh imageHashes");
  assert(dup2Files.length >= 2 && new Set(dup2Files).size === dup2Files.length, "duplicatePhotoBranch: rev2 must have distinct fresh photoFileIds");
  for (const other of allReviews) {
    if (other._id === dupRev2._id) continue;
    assertDisjointStrings(toStringList(other.imageHashes), dup2Hashes, `duplicatePhotoBranch.rev2 vs ${String(other._id)} imageHashes`);
    assertDisjointStrings(toStringList(other.photoFileIds), dup2Files, `duplicatePhotoBranch.rev2 vs ${String(other._id)} photoFileIds`);
  }
  const dup2Decs = allDecisions.filter((d) => d.reviewId === dupRev2._id);
  assert.equal(dup2Decs.length, 1, `duplicatePhotoBranch: rev2 expected 1 blind reviewDecision, got ${dup2Decs.length}`);
  assert.equal(dup2Decs[0]?.reviewerId, "revacc_rev_01", `duplicatePhotoBranch: rev2 decision reviewerId mismatch: ${String(dup2Decs[0]?.reviewerId)}`);
  assert(dup2Decs[0]?.verdict === "pass" || dup2Decs[0]?.verdict === "exquisite", `duplicatePhotoBranch: rev2 decision verdict must be pass or exquisite, got ${String(dup2Decs[0]?.verdict)}`);
  if (dupRev2.verdict !== undefined) {
    assert.equal(dup2Decs[0]?.verdict, dupRev2.verdict, "duplicatePhotoBranch: rev2 decision verdict must match photoReview.verdict");
  }
  assert.equal(dupRev2.finalDecisionBy, "revacc_rev_01", "duplicatePhotoBranch: rev2 must be approved by blind reviewer revacc_rev_01");

  const dupChecks = isRecord(summary.duplicateChecks) ? summary.duplicateChecks : {};
  assert.equal(dupChecks.blindQueueExcludedNeedsAdmin, true, "duplicatePhotoBranch: blindQueueExcludedNeedsAdmin must be true");
  assert.equal(dupChecks.weaverManualCheckUiVerified, true, "duplicatePhotoBranch: weaverManualCheckUiVerified must be true");
  assert.equal(dupChecks.emptyRejectArbitrationCode, "VALIDATION_ERROR", "duplicatePhotoBranch: emptyRejectArbitrationCode must be VALIDATION_ERROR");
  assert.equal(dupChecks.adminRetakeToastVerified, true, "duplicatePhotoBranch: adminRetakeToastVerified must be true");
  checksPassed.push("p1_02_duplicate_photo_admin_arbitration_and_rework_reapproved");

  const branchPkgIdSet = new Set(allBranches.map((b) => b.packageId));
  assertNoStaleQcTodosInSnapshot(snapStep06Todos, branchPkgIdSet, "step06_post_ship_todos");
  assertNoStaleQcTodosInSnapshot(snapFinal, branchPkgIdSet, "final_db_todos");
  const todoChecks = isRecord(summary.todoClearanceChecks) ? summary.todoClearanceChecks : {};
  assert.equal(todoChecks.adminOverviewEscalatedReviewsCount, 0, "todoClearanceChecks.adminOverviewEscalatedReviewsCount must be 0");
  assert.equal(todoChecks.adminOverviewOpenQcTicketsCount, 0, "todoClearanceChecks.adminOverviewOpenQcTicketsCount must be 0");
  assert.equal(todoChecks.adminInboxPendingQcCardsCount, 0, "todoClearanceChecks.adminInboxPendingQcCardsCount must be 0");
  checksPassed.push("p1_02_old_todos_cleared_after_rework_ship");

  const clockChecks = isRecord(summary.clockChecks) ? summary.clockChecks : {};
  assert(
    typeof clockChecks.clockSamplingDeltaMs === "number" && clockChecks.clockSamplingDeltaMs >= 0 && clockChecks.clockSamplingDeltaMs < 5000,
    `Clock sampling delta out of bounds: ${String(clockChecks.clockSamplingDeltaMs)}`,
  );
  const externalSignMs = Number(clockChecks.externalSignMs);
  const reconcileNowMs = Number(clockChecks.reconcileNowMs);

  for (const br of allBranches) {
    const unsignPkg = (snapStep10Ctrl.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    const unsignShip = (snapStep10Ctrl.collections.shipments ?? []).find((s) => s.packageId === br.packageId);
    assert.equal(unsignPkg?.status, "shipped", `Step 10 zero-sign control expected shipped for ${br.packageId}`);
    assert.equal(unsignPkg?.signedAt, undefined, `Step 10 zero-sign control expected signedAt=undefined for ${br.packageId}`);
    assert.equal(unsignShip?.status, "in_transit", `Step 10 zero-sign control expected in_transit for ${br.packageId}`);
  }

  let totalOrderPaidFen = 0;
  let totalYarnFen = 0;
  let totalFreightFen = 0;
  let totalCraftFen = 0;
  for (const [label, br] of [
    ["control", control],
    ["rejectReworkBranch", reworkBranch],
    ["duplicatePhotoBranch", dupBranch],
  ] as const) {
    const res = assertSingleFulfillmentAndLedger({ branch: br, label, snapFinal, batchId, externalSignMs, reconcileNowMs });
    totalOrderPaidFen += res.orderPaidFen;
    totalYarnFen += res.yarnFen;
    totalFreightFen += res.freightFen;
    totalCraftFen += res.craftFen;
  }

  const batchDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchDoc && batchDoc.status === "paid", `Paid settlement batch ${batchId} missing`);
  const batchItems = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  const seedItem = batchItems.find((i) => i.weaverId === returnedWeaverId);
  assert(seedItem && seedItem.status === "failed", `Returned seed batch item missing for ${returnedWeaverId}`);
  const seedPkgIds = Array.isArray(seedItem.packageIds) ? seedItem.packageIds.map(String).filter(Boolean) : [];
  assert(seedPkgIds.length >= 1, `Returned seed batch item for ${returnedWeaverId} must list >= 1 packageId`);
  for (const pid of seedPkgIds) {
    const seedPkg = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === pid);
    assert(seedPkg, `Returned seed package ${pid} missing in final orderPackages`);
    assert.equal(seedPkg.assignedWeaverId, returnedWeaverId, `Returned seed package ${pid} assignedWeaverId mismatch`);
    assert.equal(seedPkg.status, "settled_ready", `Returned seed package ${pid} must stay settled_ready`);
    assert.equal(seedPkg.settledBatchId, undefined, `Returned seed package ${pid} settledBatchId must remain undefined`);
  }
  const step09Path = path.join(runDir, "db-snapshot-step09-d7-accrued.json");
  const step09Listed = Array.isArray(summary.steps) && summary.steps.some((s) => isRecord(s) && String(s.evidence ?? "").includes("db-snapshot-step09-d7-accrued.json"));
  if (fs.existsSync(step09Path) || step09Listed) {
    assert(fs.existsSync(step09Path), "Missing declared db-snapshot-step09-d7-accrued.json");
    const snapStep09 = readJsonObject(step09Path) as unknown as PersistedDbSnapshot;
    for (const br of allBranches) {
      assert.equal((snapStep09.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "settled_ready", `step09: ${br.packageId} must be settled_ready`);
      assert.equal(Number((snapStep09.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaverId)?.payableBalanceFen ?? 0), 2800, `step09: ${br.fulfillWeaverId} payableBalanceFen must be 2800`);
      assert.equal((snapStep09.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue:${br.packageId}`).length, 1, `step09: expected 1 accrue:${br.packageId}`);
    }
  }
  checksPassed.push("p1_02_single_fulfillment_and_ledger_integrity");

  const previewAudit = isRecord(summary.previewAudit) ? summary.previewAudit : {};
  const previewSpy = isRecord(previewAudit.spy) ? previewAudit.spy : {};
  const previewCalls = Array.isArray(previewSpy.calls) ? (previewSpy.calls as Array<Record<string, unknown>>) : [];
  const firstCallUrls = Array.isArray(previewCalls[0]?.urls) ? previewCalls[0].urls.map(String) : [];
  assert(firstCallUrls.length >= 2 && firstCallUrls[0] && firstCallUrls[1], "Missing preview URLs in previewAudit");
  assertRealPreviewSpyAndShots({
    spy: previewSpy,
    expectedUrls: [firstCallUrls[0], firstCallUrls[1]],
    cardShotBytes: fs.readFileSync(cardShotPath),
    frontPreviewShotBytes: fs.readFileSync(frontPreviewPath),
    sidePreviewShotBytes: fs.readFileSync(sidePreviewPath),
  });
  const modalAudit = assertRealModalSpy(summary.modalAudit, 2);
  assert(
    modalAudit.titles.every((t) => t === "退出审核"),
    `Expected all reviewer exit modal titles to be "退出审核", got ${JSON.stringify(modalAudit.titles)}`,
  );
  checksPassed.push("unmocked_preview_and_modal");

  const redactedCsvText = fs.readFileSync(redactedCsvPath, "utf8");
  assertRedactedBankCsvMatchesBatch({
    redactedCsvText,
    batchDoc,
    snap: snapFinal,
    expectedBatchId: batchId,
  });
  const bankNegativeControlsRejected = assertBankNegativeControlsAllRejected(bankControlsDoc);
  assertRedactedBankReturnReceiptMatchesBatch({
    bankReceiptDoc,
    redactedCsvText,
    batchDoc,
    snap: snapFinal,
    expectedBatchId: batchId,
  });
  checksPassed.push("bank_csv_controls_and_timestamps");

  assertFinalReconcileResponse(summary.dailyReconcile, 4);
  const retAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === returnedWeaverId);
  assert(retAcc && Number(retAcc.payableBalanceFen) === returnedRetainedFen, "Returned seed weaver balance mismatch");

  const ledgerAudit = verifyPersistedDoubleEntryLedger(finalDbPath);
  assert.equal(ledgerAudit.unbalancedEntryIds.length, 0, `Unbalanced entries: ${JSON.stringify(ledgerAudit.unbalancedEntryIds)}`);
  assert.equal(ledgerAudit.accountDrifts.length, 0, `Account drifts: ${JSON.stringify(ledgerAudit.accountDrifts)}`);
  assert.equal(ledgerAudit.negativeWalletCount, 0, "Negative wallet detected");
  assert.equal(ledgerAudit.totalDebitFen, ledgerAudit.totalCreditFen, "Ledger debit != credit");
  checksPassed.push("double_entry_ledger_and_partial_return");

  const consoleProbesVerified = Array.isArray(summary.consoleProbesVerified)
    ? summary.consoleProbesVerified.map(String).filter(Boolean)
    : [];
  assert(consoleProbesVerified.length >= 2, `Expected >=2 consoleProbesVerified, got ${consoleProbesVerified.length}`);
  assertCleanVerifiedMpConsole({
    rawResults: [fs.readFileSync(mpConsolePath, "utf8")],
    requiredProbeMarkers: consoleProbesVerified,
  });
  checksPassed.push("mp_console_verified_clean");

  return {
    financialSummary: {
      orderPaidFen: totalOrderPaidFen,
      yarnAccrualFen: totalYarnFen,
      freightNetFen: totalFreightFen,
      craftFeeFen: totalCraftFen,
      settledPaidFen: totalCraftFen,
      returnedRetainedFen,
      ledgerTotalDebitFen: ledgerAudit.totalDebitFen,
      ledgerTotalCreditFen: ledgerAudit.totalCreditFen,
      reconcileOk: true,
    },
    checksPassed,
    bankNegativeControlsRejected,
    consoleProbesVerified,
  };
}
