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

export interface P1ReassignValidationResult {
  financialSummary: ReceiptFinancialSummary;
  checksPassed: string[];
  bankNegativeControlsRejected: number;
  consoleProbesVerified: string[];
}

interface BranchRef {
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaverId: string;
  reviewId: string;
  trackingNo: string;
  bagCode: string;
}

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  assert(isRecord(parsed), `Expected JSON object at ${filePath}`);
  return parsed;
}

function requireFiniteTimestamp(value: unknown, label: string): number {
  assert(
    typeof value === "number" && Number.isFinite(value) && value > 0,
    `${label} must be a positive finite timestamp, got ${String(value)}`,
  );
  return value;
}

function assertAcceptedOfferWindowAndPackageBinding(params: {
  offer: Record<string, unknown> | undefined;
  attemptNo: number;
  label: string;
  packageId: string;
  fulfillWeaverId: string;
  snapFinal: PersistedDbSnapshot;
}): { offeredAt: number; expireAt: number; respondedAt: number } {
  const { offer, attemptNo, label, packageId, fulfillWeaverId, snapFinal } = params;
  assert(offer, `${label}: missing accepted offer${attemptNo}`);
  assert.equal(offer.attemptNo, attemptNo, `${label}: offer${attemptNo}.attemptNo mismatch`);
  assert.equal(offer.weaverId, fulfillWeaverId, `${label}: offer${attemptNo}.weaverId mismatch`);
  assert.equal(offer.status, "accepted", `${label}: offer${attemptNo}.status must be accepted`);
  const offeredAt = requireFiniteTimestamp(offer.offeredAt, `${label}: offer${attemptNo}.offeredAt`);
  const expireAt = requireFiniteTimestamp(offer.expireAt, `${label}: offer${attemptNo}.expireAt`);
  const respondedAt = requireFiniteTimestamp(offer.respondedAt, `${label}: offer${attemptNo}.respondedAt`);
  assert(expireAt > offeredAt, `${label}: offer${attemptNo}.expireAt (${expireAt}) must be > offeredAt (${offeredAt})`);
  assert(
    respondedAt >= offeredAt && respondedAt <= expireAt,
    `${label}: offer${attemptNo}.respondedAt (${respondedAt}) must be within [${offeredAt}, ${expireAt}]`,
  );
  const pkgDoc = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === packageId);
  assert(pkgDoc, `${label}: missing orderPackage ${packageId}`);
  assert.equal(pkgDoc.attemptCount, attemptNo, `${label}: package.attemptCount must equal ${attemptNo}`);
  const acceptedAt = requireFiniteTimestamp(pkgDoc.acceptedAt, `${label}: package.acceptedAt`);
  assert.equal(
    acceptedAt,
    respondedAt,
    `${label}: package.acceptedAt (${acceptedAt}) must equal offer${attemptNo}.respondedAt (${respondedAt})`,
  );
  return { offeredAt, expireAt, respondedAt };
}

function parseBranchRef(raw: unknown, label: string): BranchRef {
  assert(isRecord(raw), `Missing P1-01 branch summary "${label}"`);
  const externalOrderId = String(raw.externalOrderId ?? "");
  const orderId = String(raw.orderId ?? "");
  const packageId = String(raw.packageId ?? "");
  const fulfillWeaverId = String(raw.fulfillWeaverId ?? "");
  const reviewId = String(raw.reviewId ?? "");
  const trackingNo = String(raw.trackingNo ?? "");
  const bagCode = String(raw.bagCode ?? "");
  assert(/^\d{16,19}$/.test(externalOrderId), `Invalid ${label}.externalOrderId: "${externalOrderId}"`);
  assert(orderId && packageId && fulfillWeaverId && reviewId && trackingNo && bagCode, `Incomplete ${label} IDs`);
  return { externalOrderId, orderId, packageId, fulfillWeaverId, reviewId, trackingNo, bagCode };
}

function assertSingleFulfillmentAndLedger(params: {
  branch: BranchRef;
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
  assert.equal(pkgDoc.reviewMode, "required", `${label}: expected reviewMode=required for rookie takeover/control weaver, got ${String(pkgDoc.reviewMode)}`);

  const reviews = (snapFinal.collections.photoReviews ?? []).filter((r) => r.targetId === branch.packageId);
  assert.equal(reviews.length, 1, `${label}: expected 1 photoReview, got ${reviews.length}`);
  assert.equal(reviews[0]?._id, branch.reviewId, `${label}: reviewId mismatch`);
  assert.equal(reviews[0]?.status, "approved", `${label}: expected blind QC approved (not archived_skip), got ${String(reviews[0]?.status)}`);
  assert.equal(
    reviews[0]?.weaverId,
    branch.fulfillWeaverId,
    `${label}: photoReview.weaverId mismatch (expected ${branch.fulfillWeaverId}, got ${String(reviews[0]?.weaverId)})`,
  );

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

function assertZeroActivityForOriginalWeaver(params: {
  weaverId: string;
  label: string;
  snapFinal: PersistedDbSnapshot;
  batchDoc: Record<string, unknown>;
}): void {
  const { weaverId, label, snapFinal, batchDoc } = params;
  const assignedPkgs = (snapFinal.collections.orderPackages ?? []).filter((p) => p.assignedWeaverId === weaverId);
  assert.equal(assignedPkgs.length, 0, `${label}: original weaver ${weaverId} must hold 0 assigned packages`);

  const boundStickers = (snapFinal.collections.bagStickers ?? []).filter((s) => s.weaverId === weaverId && s.status === "bound");
  assert.equal(boundStickers.length, 0, `${label}: original weaver ${weaverId} must hold 0 bound stickers`);

  const weaverReviews = (snapFinal.collections.photoReviews ?? []).filter((r) => r.weaverId === weaverId);
  assert.equal(weaverReviews.length, 0, `${label}: original weaver ${weaverId} must hold 0 photoReviews`);

  const acc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === weaverId);
  if (acc) {
    assert.equal(Number(acc.payableBalanceFen ?? 0), 0, `${label}: original weaver payableBalanceFen must be 0`);
    assert.equal(Number(acc.yarnPoolBalanceFen ?? 0), 0, `${label}: original weaver yarnPoolBalanceFen must be 0`);
  }

  const ledgerHits = (snapFinal.collections.ledgerEntries ?? []).filter(
    (e) =>
      e.payeeId === weaverId ||
      (Array.isArray(e.lines) && (e.lines as Array<Record<string, unknown>>).some((l) => l.subAccountId === weaverId)),
  );
  assert.equal(ledgerHits.length, 0, `${label}: original weaver ${weaverId} must have 0 ledger entries, got ${ledgerHits.length}`);

  const batchItems = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  assert(!batchItems.some((it) => it.weaverId === weaverId), `${label}: original weaver ${weaverId} must not appear in settlement batch`);
}

export function validateP1ReassignArtifacts(params: {
  runDir: string;
  summary: Record<string, unknown>;
}): P1ReassignValidationResult {
  const { runDir, summary } = params;
  const checksPassed: string[] = [];

  const finalDbPath = path.join(runDir, "db-snapshot-final.json");
  const step10DbPath = path.join(runDir, "db-snapshot-step10-unsign-control.json");
  const redactedCsvPath = path.join(runDir, "bank-payout-redacted.csv");
  const bankControlsPath = path.join(runDir, "bank-receipt-controls.json");
  const bankReceiptPath = path.join(runDir, "bank-return-receipt-redacted.json");
  const mpConsolePath = path.join(runDir, "mp-console.log");
  for (const reqFile of [finalDbPath, step10DbPath, redactedCsvPath, bankControlsPath, bankReceiptPath, mpConsolePath]) {
    assert(fs.existsSync(reqFile), `Missing required P1-01 artifact: ${path.basename(reqFile)}`);
  }

  const snapFinal = readJsonObject(finalDbPath) as unknown as PersistedDbSnapshot;
  const snapStep10Ctrl = readJsonObject(step10DbPath) as unknown as PersistedDbSnapshot;
  const bankControlsDoc = readJsonObject(bankControlsPath);
  const bankReceiptDoc = readJsonObject(bankReceiptPath);

  const branches = isRecord(summary.branches) ? summary.branches : null;
  assert(branches, "summary.json missing branches object");
  const control = parseBranchRef(branches.control, "branches.control");
  const rejectBranch = parseBranchRef(branches.rejectBranch, "branches.rejectBranch");
  const timeoutBranch = parseBranchRef(branches.timeoutBranch, "branches.timeoutBranch");
  assert.equal(
    new Set([control.externalOrderId, rejectBranch.externalOrderId, timeoutBranch.externalOrderId]).size,
    3,
    "P1-01 requires 3 distinct externalOrderIds",
  );
  assert.equal(
    new Set([control.packageId, rejectBranch.packageId, timeoutBranch.packageId]).size,
    3,
    "P1-01 requires 3 distinct packageIds",
  );

  const rejectMeta = isRecord(branches.rejectBranch) ? branches.rejectBranch : {};
  const timeoutMeta = isRecord(branches.timeoutBranch) ? branches.timeoutBranch : {};
  const rejectedWeaverId = String(rejectMeta.originalWeaverId ?? "");
  const timedOutWeaverId = String(timeoutMeta.originalWeaverId ?? "");
  assert(rejectedWeaverId && timedOutWeaverId, "Missing originalWeaverId on rejectBranch / timeoutBranch");

  const allWeavers = [
    control.fulfillWeaverId,
    rejectedWeaverId,
    rejectBranch.fulfillWeaverId,
    timedOutWeaverId,
    timeoutBranch.fulfillWeaverId,
  ];
  assert.equal(new Set(allWeavers).size, 5, "P1-01 requires 5 distinct test weaver IDs");

  const chain = isRecord(summary.chain) ? summary.chain : {};
  const batchId = String(chain.settlementBatchId ?? "");
  const returnedWeaverId = String(chain.returnedPayeeWeaverId ?? "usr_w_live_01");
  const returnedRetainedFen = Number(chain.returnedPayeeRetainedFen ?? 6000);
  assert(batchId, "summary.json missing chain.settlementBatchId");

  const offers = snapFinal.collections.dispatchOffers ?? [];
  const controlOffers = offers.filter((o) => o.packageId === control.packageId).sort((a, b) => Number(a.attemptNo) - Number(b.attemptNo));
  assert.equal(controlOffers.length, 1, `control: expected 1 dispatchOffer, got ${controlOffers.length}`);
  assertAcceptedOfferWindowAndPackageBinding({
    offer: controlOffers[0],
    attemptNo: 1,
    label: "control",
    packageId: control.packageId,
    fulfillWeaverId: control.fulfillWeaverId,
    snapFinal,
  });
  checksPassed.push("p1_01_normal_control_single_offer");

  const rejectOffers = offers.filter((o) => o.packageId === rejectBranch.packageId).sort((a, b) => Number(a.attemptNo) - Number(b.attemptNo));
  assert.equal(rejectOffers.length, 2, `rejectBranch: expected 2 dispatchOffers, got ${rejectOffers.length}`);
  assert.equal(rejectOffers[0]?.attemptNo, 1);
  assert.equal(rejectOffers[0]?.weaverId, rejectedWeaverId);
  assert.equal(rejectOffers[0]?.status, "rejected");
  const rejectOffer1OfferedAt = requireFiniteTimestamp(rejectOffers[0]?.offeredAt, "rejectBranch: offer1.offeredAt");
  const rejectOffer1ExpireAt = requireFiniteTimestamp(rejectOffers[0]?.expireAt, "rejectBranch: offer1.expireAt");
  const rejectOffer1RespondedAt = requireFiniteTimestamp(rejectOffers[0]?.respondedAt, "rejectBranch: offer1.respondedAt");
  assert(
    rejectOffer1ExpireAt > rejectOffer1OfferedAt,
    `rejectBranch: offer1.expireAt (${rejectOffer1ExpireAt}) must be > offeredAt (${rejectOffer1OfferedAt})`,
  );
  assert(
    rejectOffer1RespondedAt >= rejectOffer1OfferedAt && rejectOffer1RespondedAt <= rejectOffer1ExpireAt,
    `rejectBranch: offer1.respondedAt (${rejectOffer1RespondedAt}) must be within [${rejectOffer1OfferedAt}, ${rejectOffer1ExpireAt}]`,
  );
  const rejectOffer2 = assertAcceptedOfferWindowAndPackageBinding({
    offer: rejectOffers[1],
    attemptNo: 2,
    label: "rejectBranch",
    packageId: rejectBranch.packageId,
    fulfillWeaverId: rejectBranch.fulfillWeaverId,
    snapFinal,
  });
  assert(
    rejectOffer2.offeredAt >= rejectOffer1RespondedAt,
    `rejectBranch: offer2.offeredAt must be >= offer1.respondedAt (got ${rejectOffer2.offeredAt} < ${rejectOffer1RespondedAt})`,
  );

  const staleOfferChecks = isRecord(summary.staleOfferChecks) ? summary.staleOfferChecks : {};
  const idempotencyChecks = isRecord(summary.idempotencyChecks) ? summary.idempotencyChecks : {};
  assert.equal(staleOfferChecks.rejectWeaverLateAcceptCode, "FORBIDDEN", "rejectBranch: stale late accept must fail with FORBIDDEN");
  assert.equal(idempotencyChecks.rejectRedispatchSecondTickDispatched, 0, "rejectBranch: second dispatchTick must dispatch 0 duplicates");
  checksPassed.push("p1_01_reject_auto_reassign_verified");

  const timeoutOffers = offers.filter((o) => o.packageId === timeoutBranch.packageId).sort((a, b) => Number(a.attemptNo) - Number(b.attemptNo));
  assert.equal(timeoutOffers.length, 2, `timeoutBranch: expected 2 dispatchOffers, got ${timeoutOffers.length}`);
  assert.equal(timeoutOffers[0]?.attemptNo, 1);
  assert.equal(timeoutOffers[0]?.weaverId, timedOutWeaverId);
  assert.equal(timeoutOffers[0]?.status, "timeout");
  const timeoutOffer1OfferedAt = requireFiniteTimestamp(timeoutOffers[0]?.offeredAt, "timeoutBranch: offer1.offeredAt");
  const timeoutOffer1ExpireAt = requireFiniteTimestamp(timeoutOffers[0]?.expireAt, "timeoutBranch: offer1.expireAt");
  const timeoutOffer1RespondedAt = requireFiniteTimestamp(timeoutOffers[0]?.respondedAt, "timeoutBranch: offer1.respondedAt");
  assert.equal(timeoutOffer1ExpireAt - timeoutOffer1OfferedAt, 3_600_000, "timeoutBranch: offer1 window must be 60m");
  assert(
    timeoutOffer1RespondedAt >= timeoutOffer1ExpireAt,
    `timeoutBranch: offer1.respondedAt (${timeoutOffer1RespondedAt}) must be >= offer1.expireAt (${timeoutOffer1ExpireAt})`,
  );
  const timeoutOffer2 = assertAcceptedOfferWindowAndPackageBinding({
    offer: timeoutOffers[1],
    attemptNo: 2,
    label: "timeoutBranch",
    packageId: timeoutBranch.packageId,
    fulfillWeaverId: timeoutBranch.fulfillWeaverId,
    snapFinal,
  });
  assert(
    timeoutOffer2.offeredAt >= timeoutOffer1RespondedAt,
    `timeoutBranch: offer2.offeredAt must be >= offer1.respondedAt (got ${timeoutOffer2.offeredAt} < ${timeoutOffer1RespondedAt})`,
  );

  const timeoutBoundaryChecks = isRecord(summary.timeoutBoundaryChecks) ? summary.timeoutBoundaryChecks : {};
  assert.equal(timeoutBoundaryChecks.at59mTimedOutOffers, 0, "timeoutBranch: 59m watchdog boundary must time out 0 offers");
  assert.equal(staleOfferChecks.timeoutWeaverExpiredAcceptCode, "CAS_CONFLICT", "timeoutBranch: expired accept before sweep must fail with CAS_CONFLICT");
  assert.equal(staleOfferChecks.timeoutWeaverPostReassignAcceptCode, "FORBIDDEN", "timeoutBranch: post-reassign accept must fail with FORBIDDEN");

  const timedOutUser = (snapFinal.collections.users ?? []).find((u) => u._id === timedOutWeaverId);
  assert(timedOutUser && Number(timedOutUser.consecutiveTimeouts ?? 0) >= 1, "timeoutBranch: timed-out weaver consecutiveTimeouts must be >= 1");

  const auditLog = snapFinal.collections.auditLog ?? [];
  assert(
    auditLog.some((e) => e.action === "holdPackage" && e.targetId === timeoutBranch.packageId),
    "timeoutBranch: auditLog missing holdPackage entry",
  );
  assert(
    auditLog.some((e) => e.action === "reassignManualHold" && e.targetId === timeoutBranch.packageId),
    "timeoutBranch: auditLog missing reassignManualHold entry",
  );
  const takeoverBUser = (snapFinal.collections.users ?? []).find((u) => u._id === timeoutBranch.fulfillWeaverId);
  assert(takeoverBUser && Number(takeoverBUser.creditScore ?? 0) >= 120, "timeoutBranch: takeoverB must have creditScore >= 120 to guard #341");
  checksPassed.push("p1_01_timeout_60m_reassign_and_qc_tier_verified");

  const clockChecks = isRecord(summary.clockChecks) ? summary.clockChecks : {};
  assert(
    typeof clockChecks.clockSamplingDeltaMs === "number" && clockChecks.clockSamplingDeltaMs >= 0 && clockChecks.clockSamplingDeltaMs < 5000,
    `Clock sampling delta out of bounds: ${String(clockChecks.clockSamplingDeltaMs)}`,
  );
  const externalSignMs = Number(clockChecks.externalSignMs);
  const reconcileNowMs = Number(clockChecks.reconcileNowMs);

  for (const br of [control, rejectBranch, timeoutBranch]) {
    const unsignPkg = (snapStep10Ctrl.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    const unsignShip = (snapStep10Ctrl.collections.shipments ?? []).find((s) => s.packageId === br.packageId);
    const finalPkg = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    assert.equal(unsignPkg?.status, "shipped", `Step 10 zero-sign control expected shipped for ${br.packageId}`);
    assert.equal(unsignPkg?.signedAt, undefined, `Step 10 zero-sign control expected signedAt=undefined for ${br.packageId}`);
    if (unsignPkg?.acceptedAt !== undefined) {
      assert.equal(
        unsignPkg.acceptedAt,
        finalPkg?.acceptedAt,
        `Step 10 zero-sign control acceptedAt mismatch for ${br.packageId}`,
      );
    }
    assert.equal(unsignShip?.status, "in_transit", `Step 10 zero-sign control expected in_transit for ${br.packageId}`);
  }

  let totalOrderPaidFen = 0;
  let totalYarnFen = 0;
  let totalFreightFen = 0;
  let totalCraftFen = 0;
  for (const [label, br] of [
    ["control", control],
    ["rejectBranch", rejectBranch],
    ["timeoutBranch", timeoutBranch],
  ] as const) {
    const res = assertSingleFulfillmentAndLedger({ branch: br, label, snapFinal, batchId, externalSignMs, reconcileNowMs });
    totalOrderPaidFen += res.orderPaidFen;
    totalYarnFen += res.yarnFen;
    totalFreightFen += res.freightFen;
    totalCraftFen += res.craftFen;
  }

  const batchDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchDoc && batchDoc.status === "paid", `Paid settlement batch ${batchId} missing`);
  assertZeroActivityForOriginalWeaver({ weaverId: rejectedWeaverId, label: "rejectBranch", snapFinal, batchDoc });
  assertZeroActivityForOriginalWeaver({ weaverId: timedOutWeaverId, label: "timeoutBranch", snapFinal, batchDoc });
  checksPassed.push("p1_01_single_fulfillment_and_zero_original_weaver_leak");

  const previewAudit = isRecord(summary.previewAudit) ? summary.previewAudit : {};
  const previewSpy = isRecord(previewAudit.spy) ? previewAudit.spy : {};
  const previewCalls = Array.isArray(previewSpy.calls) ? (previewSpy.calls as Array<Record<string, unknown>>) : [];
  const firstCallUrls = Array.isArray(previewCalls[0]?.urls) ? previewCalls[0].urls.map(String) : [];
  assert(firstCallUrls.length >= 2 && firstCallUrls[0] && firstCallUrls[1], "Missing preview URLs in previewAudit");
  assertRealPreviewSpyAndShots({
    spy: previewSpy,
    expectedUrls: [firstCallUrls[0], firstCallUrls[1]],
    cardShotBytes: fs.readFileSync(path.join(runDir, "08a-step05-reviewer-card.jpg")),
    frontPreviewShotBytes: fs.readFileSync(path.join(runDir, "08b-step05-preview-front.jpg")),
    sidePreviewShotBytes: fs.readFileSync(path.join(runDir, "08c-step05-preview-side.jpg")),
  });
  assertRealModalSpy(summary.modalAudit, 1);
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
