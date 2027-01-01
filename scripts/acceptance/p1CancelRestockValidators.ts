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

export interface P1CancelRestockValidationResult {
  financialSummary: ReceiptFinancialSummary;
  checksPassed: string[];
  bankNegativeControlsRejected: number;
  consoleProbesVerified: string[];
}

interface CancelBranchRef {
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaverId: string;
  reviewId: string;
  bagCode: string;
  trackingNo: string;
  returnTrackingNo?: string;
}

const SKU_SASA = "TZ-SASA-01";
const OPEN_TICKET_STATUSES = new Set(["open", "in_progress", "processing"]);
const UNRESOLVED_AFTERSALE_STATES = new Set([
  "pending_review",
  "cancel_pickup_pending",
  "in_transit_intercept",
  "signed_return_pending",
]);
const FORBIDDEN_PRE_CANCEL_LEDGER_PREFIXES = [
  "accrue_yarn:",
  "accrue:",
  "payout:",
  "yarn_prepaid_ret:",
  "prepaid_yarn_ret:",
] as const;

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  assert(isRecord(parsed), `Expected JSON object at ${filePath}`);
  return parsed;
}

function parseBranchRef(raw: unknown, label: string, requireReturnTracking: boolean): CancelBranchRef {
  assert(isRecord(raw), `Missing P1-03 branch summary "${label}"`);
  const externalOrderId = String(raw.externalOrderId ?? "");
  const orderId = String(raw.orderId ?? "");
  const packageId = String(raw.packageId ?? "");
  const fulfillWeaverId = String(raw.fulfillWeaverId ?? "");
  const reviewId = String(raw.reviewId ?? "");
  const bagCode = String(raw.bagCode ?? "");
  const trackingNo = String(raw.trackingNo ?? "");
  const returnTrackingNo =
    typeof raw.returnTrackingNo === "string" && raw.returnTrackingNo.trim()
      ? raw.returnTrackingNo.trim()
      : undefined;
  assert(/^\d{19}$/.test(externalOrderId), `Invalid ${label}.externalOrderId (must be 19 digits): "${externalOrderId}"`);
  assert(orderId && packageId && fulfillWeaverId && reviewId && bagCode && trackingNo, `Incomplete ${label} IDs`);
  if (requireReturnTracking) {
    assert(returnTrackingNo, `${label}: missing non-empty returnTrackingNo`);
  }
  return {
    externalOrderId,
    orderId,
    packageId,
    fulfillWeaverId,
    reviewId,
    bagCode,
    trackingNo,
    ...(returnTrackingNo ? { returnTrackingNo } : {}),
  };
}

function assertLedgerPair(
  entries: ReadonlyArray<Record<string, unknown>>,
  id: string,
  drCode: string,
  crCode: string,
  fen: number,
  subAccountId?: string,
  subSide?: "dr" | "cr",
  label = "",
): Record<string, unknown> {
  const matches = entries.filter((e) => e._id === id);
  assert.equal(matches.length, 1, `${label}: expected 1 ledger entry ${id}, got ${matches.length}`);
  const entry = matches[0]!;
  const lines = Array.isArray(entry.lines) ? (entry.lines as Array<Record<string, unknown>>) : [];
  assert.deepEqual(
    lines.map((l) => [l.accountCode, l.debitFen, l.creditFen, l.subAccountId]),
    [
      [drCode, fen, 0, subSide === "dr" ? subAccountId : undefined],
      [crCode, 0, fen, subSide === "cr" ? subAccountId : undefined],
    ],
    `${label}: ledger lines mismatch on ${id}`,
  );
  return entry;
}

function readNumMap(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = Number(v ?? 0);
  return out;
}

function assertNeverInTransitAndSellable(
  snap: PersistedDbSnapshot,
  branchPkgWeaverMap: ReadonlyMap<string, string>,
  label: string,
): void {
  const shipments = snap.collections.shipments ?? [];
  const stocks = snap.collections.weaverStock ?? [];
  const shipByPkg = new Map<string, Record<string, unknown>>();
  for (const s of shipments) {
    if (typeof s.packageId === "string" && !shipByPkg.has(s.packageId)) shipByPkg.set(s.packageId, s);
  }

  for (const p of snap.collections.orderPackages ?? []) {
    const pkgId = String(p._id ?? "");
    const ship = shipByPkg.get(pkgId);
    const isInTransit = p.status === "shipped" || ship?.status === "in_transit";
    if (!isInTransit) continue;

    for (const st of stocks) {
      const items = Array.isArray(st.items) ? (st.items as Array<Record<string, unknown>>) : [];
      const activeForPkg = items.filter((it) => !it.clearedAt && it.sourcePkgId === pkgId);
      assert.equal(
        activeForPkg.length,
        0,
        `${label}: in-transit package ${pkgId} has active sellable stock item(s) in ${String(st._id)}`,
      );
      const credited = readNumMap(st.creditedByPkg)[pkgId] ?? 0;
      const clawed = readNumMap(st.clawedBackByPkg)[pkgId] ?? 0;
      assert(
        credited - clawed <= 0,
        `${label}: in-transit package ${pkgId} has net credited stock (${credited} - ${clawed}) in ${String(st._id)}`,
      );
    }

    const mappedWeaver = branchPkgWeaverMap.get(pkgId);
    if (mappedWeaver) {
      const wStock = stocks.find((st) => st.weaverId === mappedWeaver && st.skuCode === SKU_SASA);
      if (wStock) {
        assert.equal(
          Number(wStock.availableQty ?? 0),
          0,
          `${label}: in-transit branch package ${pkgId} weaver ${mappedWeaver} has availableQty=${String(wStock.availableQty)}`,
        );
      }
    }
  }
}

function assertSingleRestock(
  snap: PersistedDbSnapshot,
  weaverId: string,
  pkgId: string,
  label: string,
): void {
  const docs = (snap.collections.weaverStock ?? []).filter((st) => st.weaverId === weaverId && st.skuCode === SKU_SASA);
  assert.equal(docs.length, 1, `${label}: expected 1 weaverStock doc for (${weaverId}, ${SKU_SASA}), got ${docs.length}`);
  const st = docs[0]!;
  assert.equal(Number(st.availableQty), 1, `${label}: expected availableQty=1, got ${String(st.availableQty)}`);
  assert.equal(Number(st.reservedQty ?? 0), 0, `${label}: expected reservedQty=0, got ${String(st.reservedQty)}`);
  const items = Array.isArray(st.items) ? (st.items as Array<Record<string, unknown>>) : [];
  assert.equal(items.length, 1, `${label}: expected items.length=1, got ${items.length}`);
  assert.equal(items[0]?.sourceType, "cancelled_order", `${label}: expected items[0].sourceType=cancelled_order`);
  assert.equal(items[0]?.sourcePkgId, pkgId, `${label}: expected items[0].sourcePkgId=${pkgId}`);
  const credited = readNumMap(st.creditedByPkg)[pkgId] ?? 0;
  assert.equal(credited, 1, `${label}: expected creditedByPkg[${pkgId}]=1, got ${credited}`);
}

export function validateP1CancelRestockArtifacts(params: {
  runDir: string;
  summary: Record<string, unknown>;
}): P1CancelRestockValidationResult {
  const { runDir, summary } = params;
  const checksPassed: string[] = [];

  const finalDbPath = path.join(runDir, "db-snapshot-final.json");
  const step07DbPath = path.join(runDir, "db-snapshot-step07-pre-cancel-freight.json");
  const step08DbPath = path.join(runDir, "db-snapshot-step08-in-transit-intercept.json");
  const step10DbPath = path.join(runDir, "db-snapshot-step10-unsign-control.json");
  const twinChaosPath = path.join(runDir, "twin-chaos-state-final.json");
  const redactedCsvPath = path.join(runDir, "bank-payout-redacted.csv");
  const bankControlsPath = path.join(runDir, "bank-receipt-controls.json");
  const bankReceiptPath = path.join(runDir, "bank-return-receipt-redacted.json");
  const mpConsolePath = path.join(runDir, "mp-console.log");
  const cardShotPath = path.join(runDir, "08a-step03-reviewer-card.jpg");
  const frontPreviewPath = path.join(runDir, "08b-step03-preview-front.jpg");
  const sidePreviewPath = path.join(runDir, "08c-step03-preview-side.jpg");

  for (const reqFile of [
    finalDbPath,
    step07DbPath,
    step08DbPath,
    step10DbPath,
    twinChaosPath,
    redactedCsvPath,
    bankControlsPath,
    bankReceiptPath,
    mpConsolePath,
    cardShotPath,
    frontPreviewPath,
    sidePreviewPath,
  ]) {
    assert(fs.existsSync(reqFile), `Missing required P1-03 artifact: ${path.basename(reqFile)}`);
  }

  const snapFinal = readJsonObject(finalDbPath) as unknown as PersistedDbSnapshot;
  const snapStep07 = readJsonObject(step07DbPath) as unknown as PersistedDbSnapshot;
  const snapStep08 = readJsonObject(step08DbPath) as unknown as PersistedDbSnapshot;
  const snapStep10 = readJsonObject(step10DbPath) as unknown as PersistedDbSnapshot;
  const twinChaos = readJsonObject(twinChaosPath);
  const bankControlsDoc = readJsonObject(bankControlsPath);
  const bankReceiptDoc = readJsonObject(bankReceiptPath);

  const branches = isRecord(summary.branches) ? summary.branches : null;
  assert(branches, "summary.json missing branches object");
  const control = parseBranchRef(branches.control, "branches.control", false);
  const preCancel = parseBranchRef(branches.prePickupCancelBranch, "branches.prePickupCancelBranch", false);
  const postIntercept = parseBranchRef(branches.postPickupInterceptBranch, "branches.postPickupInterceptBranch", true);
  const allBranches = [control, preCancel, postIntercept] as const;

  assert.equal(new Set(allBranches.map((b) => b.externalOrderId)).size, 3, "P1-03 requires 3 distinct externalOrderIds");
  assert.equal(new Set(allBranches.map((b) => b.orderId)).size, 3, "P1-03 requires 3 distinct orderIds");
  assert.equal(new Set(allBranches.map((b) => b.packageId)).size, 3, "P1-03 requires 3 distinct packageIds");
  assert.equal(new Set(allBranches.map((b) => b.fulfillWeaverId)).size, 3, "P1-03 requires 3 distinct fulfillWeaverIds");
  assert.equal(new Set(allBranches.map((b) => b.reviewId)).size, 3, "P1-03 requires 3 distinct reviewIds");
  assert.equal(new Set(allBranches.map((b) => b.bagCode)).size, 3, "P1-03 requires 3 distinct bagCodes");
  assert.equal(new Set(allBranches.map((b) => b.trackingNo)).size, 3, "P1-03 requires 3 distinct trackingNos");

  const chain = isRecord(summary.chain) ? summary.chain : {};
  const batchId = String(chain.settlementBatchId ?? "");
  const returnedWeaverId = String(chain.returnedPayeeWeaverId ?? "usr_w_live_01");
  const returnedRetainedFen = Number(chain.returnedPayeeRetainedFen ?? 6000);
  assert(batchId, "summary.json missing chain.settlementBatchId");

  const allReviews = snapFinal.collections.photoReviews ?? [];
  const allDecisions = snapFinal.collections.reviewDecisions ?? [];
  for (const [label, br] of [
    ["control", control],
    ["prePickupCancelBranch", preCancel],
    ["postPickupInterceptBranch", postIntercept],
  ] as const) {
    const revs = allReviews.filter((r) => r.targetId === br.packageId);
    assert.equal(revs.length, 1, `${label}: expected 1 photoReview, got ${revs.length}`);
    const rev = revs[0]!;
    assert.equal(rev._id, br.reviewId, `${label}: reviewId mismatch`);
    assert.equal(rev.status, "approved", `${label}: expected approved, got ${String(rev.status)}`);
    assert.equal(rev.finalDecisionBy, "revacc_rev_01", `${label}: expected finalDecisionBy=revacc_rev_01, got ${String(rev.finalDecisionBy)}`);
    const decs = allDecisions.filter((d) => d.reviewId === rev._id);
    assert.equal(decs.length, 1, `${label}: expected 1 reviewDecision, got ${decs.length}`);
  }
  checksPassed.push("p1_03_three_branches_distinct_and_blind_qc_approved");

  const branchPkgWeaverMap = new Map<string, string>(allBranches.map((b) => [b.packageId, b.fulfillWeaverId]));
  assertNeverInTransitAndSellable(snapStep07, branchPkgWeaverMap, "step07");
  assertNeverInTransitAndSellable(snapStep08, branchPkgWeaverMap, "step08");
  assertNeverInTransitAndSellable(snapStep10, branchPkgWeaverMap, "step10");
  assertNeverInTransitAndSellable(snapFinal, branchPkgWeaverMap, "final");
  checksPassed.push("p1_03_never_in_transit_and_sellable_all_snapshots");

  const prePkg07 = (snapStep07.collections.orderPackages ?? []).find((p) => p._id === preCancel.packageId);
  const preShip07 = (snapStep07.collections.shipments ?? []).find((s) => s.packageId === preCancel.packageId);
  assert.equal(prePkg07?.status, "ready_to_ship", `preCancel step07: expected ready_to_ship, got ${String(prePkg07?.status)}`);
  assert.equal(preShip07?.status, "pickup_scheduled", `preCancel step07: expected pickup_scheduled, got ${String(preShip07?.status)}`);
  assert.equal(Number(preShip07?.shippingCostFen), 350, `preCancel step07: expected shippingCostFen=350`);
  assertLedgerPair(
    snapStep07.collections.ledgerEntries ?? [],
    `ship_fee:${preCancel.packageId}`,
    "EXP_SHIPPING_PLATFORM",
    "ASSET_DOUYIN_AR",
    350,
    undefined,
    undefined,
    "preCancel step07",
  );

  const cancelledTrackingNos = Array.isArray(twinChaos.cancelledTrackingNos)
    ? twinChaos.cancelledTrackingNos.map(String)
    : [];
  assert.equal(
    cancelledTrackingNos.filter((t) => t === preCancel.trackingNo).length,
    1,
    `twin-chaos-state-final.json: cancelledTrackingNos must include ${preCancel.trackingNo} exactly once`,
  );
  assert(
    !cancelledTrackingNos.includes(control.trackingNo),
    `twin-chaos-state-final.json: control trackingNo ${control.trackingNo} must NOT be cancelled`,
  );
  assert(
    !cancelledTrackingNos.includes(postIntercept.trackingNo),
    `twin-chaos-state-final.json: postIntercept trackingNo ${postIntercept.trackingNo} must NOT be cancelled`,
  );

  const preOrdFinal = (snapFinal.collections.orders ?? []).find((o) => o._id === preCancel.orderId);
  const prePkgFinal = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === preCancel.packageId);
  const preShipFinal = (snapFinal.collections.shipments ?? []).find((s) => s.packageId === preCancel.packageId);
  const preSticker = (snapFinal.collections.bagStickers ?? []).find((s) => s.code === preCancel.bagCode);
  assert.equal(preOrdFinal?.status, "refunded", "preCancel final: order.status must be refunded");
  assert.equal(Number(preOrdFinal?.totalPaidFen), 5800, "preCancel final: order.totalPaidFen must be 5800");
  assert.equal(prePkgFinal?.status, "cancelled_made", "preCancel final: pkg.status must be cancelled_made");
  assert.equal(prePkgFinal?.aftersaleState, "resolved", "preCancel final: pkg.aftersaleState must be resolved");
  assert.equal(prePkgFinal?.settledBatchId, undefined, "preCancel final: pkg.settledBatchId must be undefined");
  assert.equal(preShipFinal?.status, "cancelled", "preCancel final: ship.status must be cancelled");
  assert.equal(preShipFinal?.pickedUpAt, undefined, "preCancel final: ship.pickedUpAt must be undefined");
  assert(
    typeof preShipFinal?.labelVerifiedAt === "number" && preShipFinal.labelVerifiedAt > 0,
    "preCancel final: ship.labelVerifiedAt must be > 0",
  );
  assert.equal(Number(preShipFinal?.shippingCostFen), 0, "preCancel final: ship.shippingCostFen must be 0");
  assert.equal(Number(preShipFinal?.shipFeeLedgerNetFen), 0, "preCancel final: ship.shipFeeLedgerNetFen must be 0");
  assert.equal(Number(preShipFinal?.reconciledWaybillNetFen), 0, "preCancel final: ship.reconciledWaybillNetFen must be 0");
  assert.equal(preSticker?.status, "void", "preCancel final: bagSticker.status must be void");

  const finalLedger = snapFinal.collections.ledgerEntries ?? [];
  assertLedgerPair(finalLedger, `ship_fee:${preCancel.packageId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350, undefined, undefined, "preCancel final");
  assertLedgerPair(finalLedger, `ship_fee_adj:${preCancel.packageId}:0`, "ASSET_DOUYIN_AR", "EXP_SHIPPING_PLATFORM", 350, undefined, undefined, "preCancel final");
  assertFreightReconciliationDelta({
    externalNetFreightFen: 0,
    shipmentShippingCostFen: 0,
    ledgerEntries: finalLedger,
    pkgId: preCancel.packageId,
  });

  const preRelatedLedger = finalLedger.filter(
    (e) =>
      e.bizId === preCancel.packageId ||
      e.payeeId === preCancel.fulfillWeaverId ||
      (Array.isArray(e.lines) && (e.lines as Array<Record<string, unknown>>).some((l) => l.subAccountId === preCancel.fulfillWeaverId)),
  );
  for (const e of preRelatedLedger) {
    const id = String(e._id ?? "");
    for (const prefix of FORBIDDEN_PRE_CANCEL_LEDGER_PREFIXES) {
      assert(!id.startsWith(prefix), `preCancel final: forbidden ledger entry ${id}`);
    }
  }
  assert.equal(preRelatedLedger.length, 2, `preCancel final: expected exactly 2 ledger entries (ship_fee + reversal), got ${preRelatedLedger.length}`);

  assertSingleRestock(snapFinal, preCancel.fulfillWeaverId, preCancel.packageId, "preCancel final");
  const preAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === preCancel.fulfillWeaverId);
  if (preAcc) {
    assert.equal(Number(preAcc.yarnPoolBalanceFen ?? 0), 0, "preCancel final: yarnPoolBalanceFen must be 0");
    assert.equal(Number(preAcc.payableBalanceFen ?? 0), 0, "preCancel final: payableBalanceFen must be 0");
    assert.equal(Number(preAcc.prepaidYarnBalanceFen ?? 0), 0, "preCancel final: prepaidYarnBalanceFen must be 0");
  }

  const preCancelChecks = isRecord(summary.preCancelChecks) ? summary.preCancelChecks : {};
  assert.equal(preCancelChecks.duplicateConfirmCancelCode, "INVALID_STATE_TRANSITION", "preCancelChecks.duplicateConfirmCancelCode mismatch");
  assert.equal(preCancelChecks.secondPostCancelReconcileUpdatedBills, 0, "preCancelChecks.secondPostCancelReconcileUpdatedBills must be 0");
  assert.equal(preCancelChecks.weaverWorkClearedVerified, true, "preCancelChecks.weaverWorkClearedVerified must be true");
  assert.equal(preCancelChecks.f4OverdrawClaimRejectedCode, "INSUFFICIENT_YARN_POOL", "preCancelChecks.f4OverdrawClaimRejectedCode mismatch");
  checksPassed.push("p1_03_pre_pickup_cancel_reversal_restock_and_f4_guard");

  const postPkg08 = (snapStep08.collections.orderPackages ?? []).find((p) => p._id === postIntercept.packageId);
  const postShip08 = (snapStep08.collections.shipments ?? []).find((s) => s.packageId === postIntercept.packageId);
  const postTicketId = `tkt_dy_postship_ref_${postIntercept.externalOrderId}`;
  const postTicket08 = (snapStep08.collections.tickets ?? []).find((t) => t._id === postTicketId);
  assert.equal(postPkg08?.status, "shipped", `postIntercept step08: expected shipped, got ${String(postPkg08?.status)}`);
  assert.equal(postPkg08?.aftersaleState, "in_transit_intercept", `postIntercept step08: expected in_transit_intercept, got ${String(postPkg08?.aftersaleState)}`);
  assert.equal(postShip08?.status, "in_transit", `postIntercept step08: expected in_transit, got ${String(postShip08?.status)}`);
  assert(typeof postShip08?.pickedUpAt === "number" && postShip08.pickedUpAt > 0, "postIntercept step08: ship.pickedUpAt must be > 0");
  assert(
    typeof postPkg08?.aftersaleRequestedAt === "number" && postPkg08.aftersaleRequestedAt > postShip08.pickedUpAt,
    `postIntercept step08: aftersaleRequestedAt (${String(postPkg08?.aftersaleRequestedAt)}) must be > pickedUpAt (${String(postShip08.pickedUpAt)})`,
  );
  assert(postTicket08 && postTicket08.status === "open", `postIntercept step08: ticket ${postTicketId} must exist and be open`);
  const postStock08 = (snapStep08.collections.weaverStock ?? []).find(
    (st) => st.weaverId === postIntercept.fulfillWeaverId && st.skuCode === SKU_SASA,
  );
  if (postStock08) {
    assert.equal(Number(postStock08.availableQty ?? 0), 0, "postIntercept step08: availableQty must be 0 while in transit");
    const items08 = Array.isArray(postStock08.items) ? postStock08.items : [];
    assert.equal(items08.length, 0, "postIntercept step08: items must be empty while in transit");
  }

  const postOrdFinal = (snapFinal.collections.orders ?? []).find((o) => o._id === postIntercept.orderId);
  const postPkgFinal = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === postIntercept.packageId);
  const postShipFinal = (snapFinal.collections.shipments ?? []).find((s) => s.packageId === postIntercept.packageId);
  assert.equal(postOrdFinal?.status, "refunded", "postIntercept final: order.status must be refunded");
  assert.equal(Number(postOrdFinal?.totalPaidFen), 5800, "postIntercept final: order.totalPaidFen must be 5800");
  assert.equal(postPkgFinal?.status, "cancelled_made", "postIntercept final: pkg.status must be cancelled_made");
  assert.equal(postPkgFinal?.aftersaleState, "resolved", "postIntercept final: pkg.aftersaleState must be resolved");
  assert.equal(
    postPkgFinal?.aftersaleReturnTrackingNo,
    postIntercept.returnTrackingNo,
    "postIntercept final: aftersaleReturnTrackingNo mismatch",
  );
  assert.equal(postPkgFinal?.settledBatchId, undefined, "postIntercept final: pkg.settledBatchId must be undefined");
  assert.equal(postShipFinal?.status, "cancelled", "postIntercept final: ship.status must be cancelled");
  assert(typeof postShipFinal?.pickedUpAt === "number" && postShipFinal.pickedUpAt > 0, "postIntercept final: ship.pickedUpAt must be > 0");
  assert(typeof postShipFinal?.labelVerifiedAt === "number" && postShipFinal.labelVerifiedAt > 0, "postIntercept final: ship.labelVerifiedAt must be > 0");
  assert.equal(Number(postShipFinal?.shippingCostFen), 350, "postIntercept final: ship.shippingCostFen must be 350");
  assertFreightReconciliationDelta({
    externalNetFreightFen: 350,
    shipmentShippingCostFen: Number(postShipFinal?.shippingCostFen ?? 0),
    ledgerEntries: finalLedger,
    pkgId: postIntercept.packageId,
  });

  const postRefs = (snapFinal.collections.refunds ?? []).filter((r) => r.packageId === postIntercept.packageId);
  assert.equal(postRefs.length, 1, `postIntercept final: expected 1 refund doc, got ${postRefs.length}`);
  assert.equal(postRefs[0]?.trigger, "in_transit_intercept", "postIntercept final: refund.trigger mismatch");
  assert.equal(postRefs[0]?.weaverCraftPolicy, "keep_as_stock", "postIntercept final: refund.weaverCraftPolicy mismatch");
  assert.equal(postRefs[0]?.status, "succeeded", "postIntercept final: refund.status must be succeeded");

  const postTicketFinal = (snapFinal.collections.tickets ?? []).find((t) => t._id === postTicketId);
  assert(postTicketFinal && postTicketFinal.status === "resolved", `postIntercept final: ticket ${postTicketId} must be resolved`);
  const branchPkgIds = new Set(allBranches.map((b) => b.packageId));
  const openAftersaleTickets = (snapFinal.collections.tickets ?? []).filter((t) => {
    const id = String(t._id ?? "");
    const rel = String(t.relatedId ?? "");
    return (id.startsWith("tkt_dy_postship_ref_") || branchPkgIds.has(rel)) && OPEN_TICKET_STATUSES.has(String(t.status ?? ""));
  });
  assert.equal(openAftersaleTickets.length, 0, `final: expected 0 open aftersale tickets, got ${openAftersaleTickets.length}`);
  const unresolvedBranchPkgs = (snapFinal.collections.orderPackages ?? []).filter(
    (p) => branchPkgIds.has(String(p._id ?? "")) && UNRESOLVED_AFTERSALE_STATES.has(String(p.aftersaleState ?? "")),
  );
  assert.equal(unresolvedBranchPkgs.length, 0, `final: expected 0 branch packages with unresolved aftersaleState`);

  assertSingleRestock(snapFinal, postIntercept.fulfillWeaverId, postIntercept.packageId, "postIntercept final");

  const postRelatedLedger = finalLedger.filter(
    (e) =>
      e.bizId === postIntercept.packageId ||
      e.payeeId === postIntercept.fulfillWeaverId ||
      (Array.isArray(e.lines) && (e.lines as Array<Record<string, unknown>>).some((l) => l.subAccountId === postIntercept.fulfillWeaverId)),
  );
  assert.equal(postRelatedLedger.length, 3, `postIntercept final: expected exactly 3 ledger entries, got ${postRelatedLedger.length}`);
  assertLedgerPair(postRelatedLedger, `ship_fee:${postIntercept.packageId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350, undefined, undefined, "postIntercept final");
  assertLedgerPair(postRelatedLedger, `accrue_yarn:${postIntercept.packageId}`, "EXP_MATERIAL_COST", "LIAB_YARN_POOL", 400, postIntercept.fulfillWeaverId, "cr", "postIntercept final");
  assertLedgerPair(postRelatedLedger, `yarn_prepaid_ret:${postIntercept.packageId}`, "LIAB_YARN_PREPAID_RETURN", "EXP_MATERIAL_COST", 400, postIntercept.fulfillWeaverId, "dr", "postIntercept final");

  const postAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === postIntercept.fulfillWeaverId);
  assert(postAcc, `postIntercept final: missing weaverAccount for ${postIntercept.fulfillWeaverId}`);
  assert.equal(Number(postAcc.yarnPoolBalanceFen), 400, "postIntercept final: yarnPoolBalanceFen must be 400");
  assert.equal(Number(postAcc.prepaidYarnBalanceFen), 400, "postIntercept final: prepaidYarnBalanceFen must be 400");
  assert.equal(Number(postAcc.payableBalanceFen), 0, "postIntercept final: payableBalanceFen must be 0");

  const postInterceptChecks = isRecord(summary.postInterceptChecks) ? summary.postInterceptChecks : {};
  assert.equal(postInterceptChecks.duplicateAlreadyPickedUpCode, "CAS_CONFLICT", "postInterceptChecks.duplicateAlreadyPickedUpCode mismatch");
  assert.equal(postInterceptChecks.duplicateResolveInterceptCode, "INVALID_STATE_TRANSITION", "postInterceptChecks.duplicateResolveInterceptCode mismatch");
  assert.equal(postInterceptChecks.adminReturnTrackingSavedToastVerified, true, "postInterceptChecks.adminReturnTrackingSavedToastVerified must be true");
  assert.equal(postInterceptChecks.adminInterceptResolvedToastVerified, true, "postInterceptChecks.adminInterceptResolvedToastVerified must be true");
  assert.equal(postInterceptChecks.adminOpenAftersaleCountAfterResolve, 0, "postInterceptChecks.adminOpenAftersaleCountAfterResolve must be 0");
  checksPassed.push("p1_03_post_pickup_intercept_restock_and_prepaid_yarn");

  const clockChecks = isRecord(summary.clockChecks) ? summary.clockChecks : {};
  assert(
    typeof clockChecks.clockSamplingDeltaMs === "number" && clockChecks.clockSamplingDeltaMs >= 0 && clockChecks.clockSamplingDeltaMs < 5000,
    `Clock sampling delta out of bounds: ${String(clockChecks.clockSamplingDeltaMs)}`,
  );
  const externalSignMs = Number(clockChecks.externalSignMs);
  const reconcileNowMs = Number(clockChecks.reconcileNowMs);

  const ctrlPkg10 = (snapStep10.collections.orderPackages ?? []).find((p) => p._id === control.packageId);
  const ctrlShip10 = (snapStep10.collections.shipments ?? []).find((s) => s.packageId === control.packageId);
  assert.equal(ctrlPkg10?.status, "shipped", "step10 control: expected shipped");
  assert.equal(ctrlPkg10?.signedAt, undefined, "step10 control: expected signedAt=undefined");
  assert.equal(ctrlShip10?.status, "in_transit", "step10 control: expected in_transit");

  const ctrlOrdFinal = (snapFinal.collections.orders ?? []).find((o) => o._id === control.orderId);
  const ctrlPkgFinal = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === control.packageId);
  const ctrlShipFinal = (snapFinal.collections.shipments ?? []).find((s) => s.packageId === control.packageId);
  const ctrlSticker = (snapFinal.collections.bagStickers ?? []).find((s) => s.code === control.bagCode);
  assert(ctrlOrdFinal && ctrlOrdFinal.status === "fulfilled" && Number(ctrlOrdFinal.totalPaidFen) === 5800, "control final: expected fulfilled order (5800)");
  assert(ctrlPkgFinal && ctrlPkgFinal.status === "settled" && ctrlPkgFinal.settledBatchId === batchId, "control final: expected settled pkg in batch");
  assert(ctrlSticker && ctrlSticker.status === "bound" && ctrlSticker.boundPackageId === control.packageId, "control final: expected bound bagSticker");
  assert(ctrlShipFinal && ctrlShipFinal.trackingNo === control.trackingNo, "control final: trackingNo mismatch");
  assertExternalSignBackPropagated({
    pkgDoc: ctrlPkgFinal,
    shipDoc: ctrlShipFinal,
    orderDoc: ctrlOrdFinal,
    auditLog: snapFinal.collections.auditLog ?? [],
    externalSignMs,
    reconcileNowMs,
    pkgId: control.packageId,
    allowedPackageStatuses: ["settled"],
  });
  assertFreightReconciliationDelta({
    externalNetFreightFen: 350,
    shipmentShippingCostFen: Number(ctrlShipFinal.shippingCostFen ?? 0),
    ledgerEntries: finalLedger,
    pkgId: control.packageId,
  });

  const ctrlRelatedLedger = finalLedger.filter(
    (e) =>
      e.bizId === control.packageId ||
      e.payeeId === control.fulfillWeaverId ||
      (Array.isArray(e.lines) && (e.lines as Array<Record<string, unknown>>).some((l) => l.subAccountId === control.fulfillWeaverId)),
  );
  assert.equal(ctrlRelatedLedger.length, 4, `control final: expected 4 ledger entries, got ${ctrlRelatedLedger.length}`);
  assertLedgerPair(ctrlRelatedLedger, `accrue_yarn:${control.packageId}`, "EXP_MATERIAL_COST", "LIAB_YARN_POOL", 400, control.fulfillWeaverId, "cr", "control final");
  assertLedgerPair(ctrlRelatedLedger, `ship_fee:${control.packageId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350, undefined, undefined, "control final");
  assertLedgerPair(ctrlRelatedLedger, `accrue:${control.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, control.fulfillWeaverId, "cr", "control final");
  assertLedgerPair(ctrlRelatedLedger, `payout:${batchId}:${control.fulfillWeaverId}`, "LIAB_WEAVER_PAYABLE", "ASSET_BANK_CASH", 2800, control.fulfillWeaverId, "dr", "control final");

  const ctrlAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === control.fulfillWeaverId);
  assert(ctrlAcc, "control final: missing weaverAccount");
  assert.equal(Number(ctrlAcc.payableBalanceFen), 0, "control final: payableBalanceFen must be 0");
  assert.equal(Number(ctrlAcc.yarnPoolBalanceFen), 400, "control final: yarnPoolBalanceFen must be 400");
  assert.equal(Number(ctrlAcc.prepaidYarnBalanceFen ?? 0), 0, "control final: prepaidYarnBalanceFen must be 0");

  const batchDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchDoc && batchDoc.status === "paid", `Paid settlement batch ${batchId} missing`);
  const batchItems = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  assert.equal(batchItems.length, 2, `Expected exactly 2 batch items (seed returned + control paid), got ${batchItems.length}`);
  const seedItem = batchItems.find((i) => i.weaverId === returnedWeaverId);
  const ctrlItem = batchItems.find((i) => i.weaverId === control.fulfillWeaverId);
  assert(seedItem && seedItem.status === "failed" && Number(seedItem.amountFen) === returnedRetainedFen, "seed batch item mismatch");
  assert(ctrlItem && ctrlItem.status === "paid" && Number(ctrlItem.amountFen) === 2800, "control batch item mismatch");
  assert(!batchItems.some((i) => i.weaverId === preCancel.fulfillWeaverId), "preCancel weaver leaked into settlement batch");
  assert(!batchItems.some((i) => i.weaverId === postIntercept.fulfillWeaverId), "postIntercept weaver leaked into settlement batch");
  checksPassed.push("p1_03_control_settlement_excludes_cancelled_branches");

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
  const modalAudit = assertRealModalSpy(summary.modalAudit, 1);
  assert(
    modalAudit.titles.every((t) => t === "退出审核"),
    `Expected reviewer exit modal title "退出审核", got ${JSON.stringify(modalAudit.titles)}`,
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

  assertFinalReconcileResponse(summary.dailyReconcile, 3);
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
      orderPaidFen: 5800,
      yarnAccrualFen: 800,
      freightNetFen: 700,
      craftFeeFen: 2800,
      settledPaidFen: 2800,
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
