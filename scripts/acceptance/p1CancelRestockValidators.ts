import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { verifyPersistedDoubleEntryLedger, type PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import {
  assertBankNegativeControlsAllRejected,
  assertFinalReconcileResponse,
  assertFreightReconciliationDelta,
  assertLedgerPair,
  assertRedactedBankCsvMatchesBatch,
  assertRedactedBankReturnReceiptMatchesBatch,
} from "./financeValidators.ts";
import { isRecord, type ReceiptFinancialSummary } from "./types.ts";
import {
  assertCleanVerifiedMpConsole,
  assertExternalSignBackPropagated,
  assertRealModalSpy,
  assertRealPreviewSpyAndShots,
  readJsonObject,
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
const FIXED_ORDER_QTY = 1;
const FIXED_ORDER_PAID_FEN = 5800;
const CRAFT_D7_MS = 7 * 86_400_000;
const APPROVED_REVIEW_VERDICTS = new Set(["pass", "exquisite"]);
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

function requirePositiveEpochMs(value: unknown, label: string): number {
  assert(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    `${label} must be a positive safe-integer epoch timestamp, got ${String(value)}`,
  );
  return value;
}

function readSinglePackageItemSkuQty(pkg: Record<string, unknown>, label: string): { skuCode: string; qty: number } {
  const items = Array.isArray(pkg.itemsSnapshot) ? pkg.itemsSnapshot.filter(isRecord) : [];
  assert.equal(items.length, 1, `${label}: expected single-item itemsSnapshot, got ${items.length}`);
  const skuCode = String(items[0]?.skuCode ?? "").trim();
  const qty = Number(items[0]?.qty);
  assert(skuCode.length > 0, `${label}: missing itemsSnapshot[0].skuCode`);
  assert(Number.isSafeInteger(qty) && qty > 0, `${label}: invalid itemsSnapshot[0].qty (${String(items[0]?.qty)})`);
  return { skuCode, qty };
}

function assertBranchOrderPackageSnapshot(
  snap: PersistedDbSnapshot,
  br: CancelBranchRef,
  expected: { orderStatus: string; pkgStatus: string },
  label: string,
): { skuCode: string; qty: number } {
  const ords = (snap.collections.orders ?? []).filter((o) => o._id === br.orderId);
  assert.equal(ords.length, 1, `${label}: expected 1 order doc ${br.orderId}, got ${ords.length}`);
  const ord = ords[0]!;
  assert.equal(ord.externalOrderId, br.externalOrderId, `${label}: order.externalOrderId mismatch`);
  assert.equal(ord.status, expected.orderStatus, `${label}: expected order.status=${expected.orderStatus}, got ${String(ord.status)}`);
  assert(
    typeof ord.totalPaidFen === "number" && Number.isSafeInteger(ord.totalPaidFen) && ord.totalPaidFen === FIXED_ORDER_PAID_FEN,
    `${label}: order.totalPaidFen must be ${FIXED_ORDER_PAID_FEN}, got ${String(ord.totalPaidFen)}`,
  );
  assert.equal(ord.skuCode, SKU_SASA, `${label}: order.skuCode must be ${SKU_SASA}, got ${String(ord.skuCode)}`);
  assert(
    typeof ord.qty === "number" && Number.isSafeInteger(ord.qty) && ord.qty === FIXED_ORDER_QTY,
    `${label}: order.qty must be ${FIXED_ORDER_QTY}, got ${String(ord.qty)}`,
  );

  const pkgs = (snap.collections.orderPackages ?? []).filter((p) => p._id === br.packageId);
  assert.equal(pkgs.length, 1, `${label}: expected 1 orderPackage doc ${br.packageId}, got ${pkgs.length}`);
  const pkg = pkgs[0]!;
  assert.equal(pkg.status, expected.pkgStatus, `${label}: expected pkg.status=${expected.pkgStatus}, got ${String(pkg.status)}`);
  assert.equal(pkg.assignedWeaverId, br.fulfillWeaverId, `${label}: pkg.assignedWeaverId mismatch`);
  const item = readSinglePackageItemSkuQty(pkg, label);
  assert.equal(item.skuCode, ord.skuCode, `${label}: pkg itemsSnapshot[0].skuCode (${item.skuCode}) != order.skuCode (${String(ord.skuCode)})`);
  assert.equal(item.qty, ord.qty, `${label}: pkg itemsSnapshot[0].qty (${item.qty}) != order.qty (${String(ord.qty)})`);
  return item;
}

function assertPostInterceptRefundDoc(
  snap: PersistedDbSnapshot,
  postIntercept: CancelBranchRef,
  label: string,
): Record<string, unknown> {
  const refs = (snap.collections.refunds ?? []).filter(
    (r) => r.packageId === postIntercept.packageId || r.orderId === postIntercept.orderId,
  );
  assert.equal(refs.length, 1, `${label}: expected 1 refund doc, got ${refs.length}`);
  const ref = refs[0]!;
  assert.equal(ref.orderId, postIntercept.orderId, `${label}: refund.orderId mismatch`);
  assert.equal(ref.packageId, postIntercept.packageId, `${label}: refund.packageId mismatch`);
  assert.equal(ref.channel, "douyin_online", `${label}: refund.channel mismatch`);
  assert(
    typeof ref.amountFen === "number" && Number.isSafeInteger(ref.amountFen) && ref.amountFen === FIXED_ORDER_PAID_FEN,
    `${label}: refund.amountFen must be ${FIXED_ORDER_PAID_FEN}, got ${String(ref.amountFen)}`,
  );
  assert.equal(ref.trigger, "in_transit_intercept", `${label}: refund.trigger mismatch`);
  assert.equal(ref.weaverCraftPolicy, "keep_as_stock", `${label}: refund.weaverCraftPolicy mismatch`);
  assert.equal(ref.status, "succeeded", `${label}: refund.status must be succeeded`);
  return ref;
}

function assertZeroRefundsForBranches(
  snap: PersistedDbSnapshot,
  branches: readonly CancelBranchRef[],
  label: string,
): void {
  const pkgIds = new Set(branches.map((b) => b.packageId));
  const orderIds = new Set(branches.map((b) => b.orderId));
  const matches = (snap.collections.refunds ?? []).filter(
    (r) => pkgIds.has(String(r.packageId ?? "")) || orderIds.has(String(r.orderId ?? "")),
  );
  assert.equal(matches.length, 0, `${label}: expected 0 refund docs, got ${matches.length}`);
}

function assertZeroCraftAccrual(snap: PersistedDbSnapshot, pkgId: string, label: string): void {
  const matches = (snap.collections.ledgerEntries ?? []).filter(
    (e) =>
      e._id === `accrue:${pkgId}` ||
      ((e.eventType === "pkg_accrue" || e.eventType === "craft_accrue") && e.bizId === pkgId),
  );
  assert.equal(matches.length, 0, `${label}: expected 0 craft accrual entries for ${pkgId} before D+7, got ${matches.length}`);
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

function assertGlobalExactRestocks(
  snap: PersistedDbSnapshot,
  expectedByWeaver: ReadonlyMap<string, { packageId: string; skuCode: string; qty: number }>,
  zeroStockWeavers: ReadonlySet<string>,
  forbiddenPkgIds: ReadonlySet<string>,
  label: string,
): void {
  const allStocks = snap.collections.weaverStock ?? [];
  const expectedOwnerByPkg = new Map<string, { weaverId: string; skuCode: string; qty: number }>();
  for (const [wid, exp] of expectedByWeaver.entries()) {
    expectedOwnerByPkg.set(exp.packageId, { weaverId: wid, skuCode: exp.skuCode, qty: exp.qty });
  }
  const itemCountByPkg = new Map<string, number>();
  const creditSumByPkg = new Map<string, number>();
  for (const st of allStocks) {
    const wid = String(st.weaverId ?? "");
    const skuCode = String(st.skuCode ?? "");
    const avail = Number(st.availableQty ?? 0);
    const resv = Number(st.reservedQty ?? 0);
    const items = Array.isArray(st.items) ? (st.items as Array<Record<string, unknown>>) : [];
    const creditedMap = readNumMap(st.creditedByPkg);
    const creditedEntries = Object.entries(creditedMap).filter(([, n]) => n > 0);
    for (const it of items) {
      const src = String(it.sourcePkgId ?? "");
      if (!src) continue;
      assert(!forbiddenPkgIds.has(src), `${label}: forbidden package ${src} restocked in ${String(st._id)}`);
      const owner = expectedOwnerByPkg.get(src);
      if (owner) {
        assert.equal(wid, owner.weaverId, `${label}: package ${src} unexpectedly restocked on weaver ${wid} (expected ${owner.weaverId})`);
        assert.equal(skuCode, owner.skuCode, `${label}: package ${src} unexpectedly restocked under skuCode ${skuCode} (expected ${owner.skuCode})`);
        itemCountByPkg.set(src, (itemCountByPkg.get(src) ?? 0) + 1);
      }
    }
    for (const [pid, n] of creditedEntries) {
      assert(!forbiddenPkgIds.has(pid), `${label}: forbidden package ${pid} credited in ${String(st._id)}`);
      const owner = expectedOwnerByPkg.get(pid);
      if (owner) {
        assert.equal(wid, owner.weaverId, `${label}: package ${pid} unexpectedly credited on weaver ${wid} (expected ${owner.weaverId})`);
        assert.equal(skuCode, owner.skuCode, `${label}: package ${pid} unexpectedly credited under skuCode ${skuCode} (expected ${owner.skuCode})`);
        creditSumByPkg.set(pid, (creditSumByPkg.get(pid) ?? 0) + n);
      }
    }
    const hasActivity = avail > 0 || resv > 0 || items.length > 0 || creditedEntries.length > 0;
    if (zeroStockWeavers.has(wid)) {
      assert(!hasActivity, `${label}: unexpected weaverStock activity on (${wid}, ${skuCode}) in ${String(st._id)}`);
      continue;
    }
    const expected = expectedByWeaver.get(wid);
    if (!expected) continue;
    if (skuCode !== expected.skuCode) {
      assert(!hasActivity, `${label}: unexpected weaverStock activity on (${wid}, ${skuCode}) in ${String(st._id)}`);
      continue;
    }
    assert.equal(avail, expected.qty, `${label}: expected availableQty=${expected.qty} for ${wid}, got ${String(st.availableQty)}`);
    assert.equal(resv, 0, `${label}: expected reservedQty=0 for ${wid}, got ${String(st.reservedQty)}`);
    assert.equal(items.length, expected.qty, `${label}: expected items.length=${expected.qty} for ${wid}, got ${items.length}`);
    for (const it of items) {
      assert(!it.clearedAt, `${label}: expected active restock item without clearedAt for ${wid}`);
      assert.equal(it.sourceType, "cancelled_order", `${label}: expected item.sourceType=cancelled_order for ${wid}`);
      assert.equal(it.sourcePkgId, expected.packageId, `${label}: expected item.sourcePkgId=${expected.packageId} for ${wid}`);
    }
    assert.deepEqual(
      creditedEntries,
      [[expected.packageId, expected.qty]],
      `${label}: expected creditedByPkg={${expected.packageId}:${expected.qty}} for ${wid}`,
    );
  }
  for (const [wid, exp] of expectedByWeaver.entries()) {
    assert.equal(
      itemCountByPkg.get(exp.packageId) ?? 0,
      exp.qty,
      `${label}: expected exactly ${exp.qty} restock item for (${wid}, ${exp.packageId}), got ${itemCountByPkg.get(exp.packageId) ?? 0}`,
    );
    assert.equal(
      creditSumByPkg.get(exp.packageId) ?? 0,
      exp.qty,
      `${label}: expected creditedByPkg sum=${exp.qty} for (${wid}, ${exp.packageId}), got ${creditSumByPkg.get(exp.packageId) ?? 0}`,
    );
  }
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
    assert.equal(rev.weaverId, br.fulfillWeaverId, `${label}: photoReview.weaverId mismatch`);
    assert.equal(rev.finalDecisionBy, "revacc_rev_01", `${label}: expected finalDecisionBy=revacc_rev_01, got ${String(rev.finalDecisionBy)}`);
    assert.notEqual(rev.finalDecisionBy, br.fulfillWeaverId, `${label}: self-review forbidden`);
    const revVerdict = String(rev.verdict ?? "");
    assert(APPROVED_REVIEW_VERDICTS.has(revVerdict), `${label}: photoReview.verdict must be pass or exquisite, got ${revVerdict}`);
    const decs = allDecisions.filter((d) => d.reviewId === rev._id);
    assert.equal(decs.length, 1, `${label}: expected 1 reviewDecision, got ${decs.length}`);
    const dec = decs[0]!;
    assert.equal(dec.reviewerId, rev.finalDecisionBy, `${label}: reviewDecision.reviewerId must match finalDecisionBy`);
    assert.notEqual(dec.reviewerId, br.fulfillWeaverId, `${label}: reviewDecision self-review forbidden`);
    const decVerdict = String(dec.verdict ?? "");
    assert(APPROVED_REVIEW_VERDICTS.has(decVerdict), `${label}: reviewDecision.verdict must be pass or exquisite, got ${decVerdict}`);
    assert.equal(decVerdict, revVerdict, `${label}: reviewDecision.verdict (${decVerdict}) != photoReview.verdict (${revVerdict})`);
  }
  checksPassed.push("p1_03_three_branches_distinct_and_blind_qc_approved");

  const branchPkgWeaverMap = new Map<string, string>(allBranches.map((b) => [b.packageId, b.fulfillWeaverId]));
  assertNeverInTransitAndSellable(snapStep07, branchPkgWeaverMap, "step07");
  assertNeverInTransitAndSellable(snapStep08, branchPkgWeaverMap, "step08");
  assertNeverInTransitAndSellable(snapStep10, branchPkgWeaverMap, "step10");
  assertNeverInTransitAndSellable(snapFinal, branchPkgWeaverMap, "final");
  checksPassed.push("p1_03_never_in_transit_and_sellable_all_snapshots");

  for (const [label, br] of [
    ["control", control],
    ["preCancel", preCancel],
    ["postIntercept", postIntercept],
  ] as const) {
    assertBranchOrderPackageSnapshot(snapStep07, br, { orderStatus: "paid", pkgStatus: "ready_to_ship" }, `${label} step07`);
    const ship07 = (snapStep07.collections.shipments ?? []).find((s) => s.packageId === br.packageId);
    assert.equal(ship07?.status, "pickup_scheduled", `${label} step07: expected pickup_scheduled, got ${String(ship07?.status)}`);
    assert.equal(Number(ship07?.shippingCostFen), 350, `${label} step07: expected shippingCostFen=350, got ${String(ship07?.shippingCostFen)}`);
    assertLedgerPair(
      snapStep07.collections.ledgerEntries ?? [],
      `ship_fee:${br.packageId}`,
      "EXP_SHIPPING_PLATFORM",
      "ASSET_DOUYIN_AR",
      350,
      undefined,
      undefined,
      `${label} step07`,
    );
  }
  assertGlobalExactRestocks(
    snapStep07,
    new Map(),
    new Set([control.fulfillWeaverId, preCancel.fulfillWeaverId, postIntercept.fulfillWeaverId]),
    new Set([control.packageId, preCancel.packageId, postIntercept.packageId]),
    "step07 global restock",
  );
  assertZeroRefundsForBranches(snapStep07, allBranches, "step07");
  assertZeroCraftAccrual(snapStep07, control.packageId, "step07");

  const posts = Array.isArray(twinChaos.submittedOnlinePosts)
    ? twinChaos.submittedOnlinePosts.filter(isRecord)
    : [];
  assert.equal(
    posts.length,
    3,
    `twin-chaos-state-final.json: expected exactly 3 submittedOnlinePosts (1 per branch), got ${posts.length}`,
  );
  for (const [label, br] of [
    ["control", control],
    ["preCancel", preCancel],
    ["postIntercept", postIntercept],
  ] as const) {
    const hits = posts.filter((p) => Array.isArray(p.orderIds) && p.orderIds.map(String).includes(br.externalOrderId));
    assert.equal(hits.length, 1, `twin-chaos-state-final.json: expected 1 submittedOnlinePosts entry for ${label} (${br.externalOrderId}), got ${hits.length}`);
    const orderIds = Array.isArray(hits[0]!.orderIds) ? hits[0]!.orderIds.map(String) : [];
    const trackingNos = Array.isArray(hits[0]!.trackingNos) ? hits[0]!.trackingNos.map(String) : [];
    assert.deepEqual(orderIds, [br.externalOrderId], `twin-chaos-state-final.json: ${label} orderIds mismatch`);
    assert.deepEqual(trackingNos, [br.trackingNo], `twin-chaos-state-final.json: ${label} trackingNos mismatch`);
  }
  const cancelledTrackingNos = Array.isArray(twinChaos.cancelledTrackingNos)
    ? twinChaos.cancelledTrackingNos.map(String)
    : [];
  assert.deepEqual(
    cancelledTrackingNos,
    [preCancel.trackingNo],
    `twin-chaos-state-final.json: cancelledTrackingNos must equal [${preCancel.trackingNo}], got ${JSON.stringify(cancelledTrackingNos)}`,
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

  const preItemFinal = assertBranchOrderPackageSnapshot(snapFinal, preCancel, { orderStatus: "refunded", pkgStatus: "cancelled_made" }, "preCancel final");
  const postItemFinal = assertBranchOrderPackageSnapshot(snapFinal, postIntercept, { orderStatus: "refunded", pkgStatus: "cancelled_made" }, "postIntercept final");
  assertBranchOrderPackageSnapshot(snapFinal, control, { orderStatus: "fulfilled", pkgStatus: "settled" }, "control final");
  assertGlobalExactRestocks(
    snapFinal,
    new Map([
      [preCancel.fulfillWeaverId, { packageId: preCancel.packageId, ...preItemFinal }],
      [postIntercept.fulfillWeaverId, { packageId: postIntercept.packageId, ...postItemFinal }],
    ]),
    new Set([control.fulfillWeaverId]),
    new Set([control.packageId]),
    "final global restock",
  );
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

  assertBranchOrderPackageSnapshot(snapStep08, control, { orderStatus: "paid", pkgStatus: "shipped" }, "control step08");
  const preItem08 = assertBranchOrderPackageSnapshot(snapStep08, preCancel, { orderStatus: "refunded", pkgStatus: "cancelled_made" }, "preCancel step08");
  assertBranchOrderPackageSnapshot(snapStep08, postIntercept, { orderStatus: "paid", pkgStatus: "shipped" }, "postIntercept step08");
  assertGlobalExactRestocks(
    snapStep08,
    new Map([[preCancel.fulfillWeaverId, { packageId: preCancel.packageId, ...preItem08 }]]),
    new Set([control.fulfillWeaverId, postIntercept.fulfillWeaverId]),
    new Set([control.packageId, postIntercept.packageId]),
    "step08 global restock",
  );
  assertZeroRefundsForBranches(snapStep08, allBranches, "step08");
  assertZeroCraftAccrual(snapStep08, control.packageId, "step08");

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

  const postRefFinal = assertPostInterceptRefundDoc(snapFinal, postIntercept, "postIntercept final");
  assertZeroRefundsForBranches(snapFinal, [control, preCancel], "final non-intercept branches");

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
  const externalSignMs = requirePositiveEpochMs(clockChecks.externalSignMs, "clockChecks.externalSignMs");
  const reconcileNowMs = requirePositiveEpochMs(clockChecks.reconcileNowMs, "clockChecks.reconcileNowMs");

  assertBranchOrderPackageSnapshot(snapStep10, control, { orderStatus: "paid", pkgStatus: "shipped" }, "control step10");
  const preItem10 = assertBranchOrderPackageSnapshot(snapStep10, preCancel, { orderStatus: "refunded", pkgStatus: "cancelled_made" }, "preCancel step10");
  const postItem10 = assertBranchOrderPackageSnapshot(snapStep10, postIntercept, { orderStatus: "refunded", pkgStatus: "cancelled_made" }, "postIntercept step10");
  assertGlobalExactRestocks(
    snapStep10,
    new Map([
      [preCancel.fulfillWeaverId, { packageId: preCancel.packageId, ...preItem10 }],
      [postIntercept.fulfillWeaverId, { packageId: postIntercept.packageId, ...postItem10 }],
    ]),
    new Set([control.fulfillWeaverId]),
    new Set([control.packageId]),
    "step10 global restock",
  );
  const postRef10 = assertPostInterceptRefundDoc(snapStep10, postIntercept, "postIntercept step10");
  assert.equal(postRefFinal._id, postRef10._id, "postIntercept final: refund._id diverged from step10");
  if (postRef10.createdAt !== undefined) {
    assert.equal(postRefFinal.createdAt, postRef10.createdAt, "postIntercept final: refund.createdAt diverged from step10");
  }
  assertZeroRefundsForBranches(snapStep10, [control, preCancel], "step10 non-intercept branches");
  assertZeroCraftAccrual(snapStep10, control.packageId, "step10");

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
  const ctrlAccrueEntry = assertLedgerPair(ctrlRelatedLedger, `accrue:${control.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, control.fulfillWeaverId, "cr", "control final");
  const ctrlPayEntry = assertLedgerPair(ctrlRelatedLedger, `payout:${batchId}:${control.fulfillWeaverId}`, "LIAB_WEAVER_PAYABLE", "ASSET_BANK_CASH", 2800, control.fulfillWeaverId, "dr", "control final");
  const ctrlPickedUpAt = requirePositiveEpochMs(ctrlShipFinal.pickedUpAt, "control final: ship.pickedUpAt");
  assert(externalSignMs > ctrlPickedUpAt, `control final: externalSignMs (${externalSignMs}) must be > ship.pickedUpAt (${ctrlPickedUpAt})`);
  const ctrlSettleEligibleAt = requirePositiveEpochMs(ctrlPkgFinal.settleEligibleAt, "control final: pkg.settleEligibleAt");
  assert.equal(ctrlSettleEligibleAt, externalSignMs + CRAFT_D7_MS, "control final: settleEligibleAt must equal externalSignMs + 7d");
  const ctrlAccrueAt = requirePositiveEpochMs(ctrlAccrueEntry.createdAt, `control final: accrue:${control.packageId}.createdAt`);
  assert(
    ctrlAccrueAt >= ctrlSettleEligibleAt,
    `control final: D+7 violation — accrue:${control.packageId}.createdAt (${ctrlAccrueAt}) < settleEligibleAt (${ctrlSettleEligibleAt})`,
  );

  const ctrlAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === control.fulfillWeaverId);
  assert(ctrlAcc, "control final: missing weaverAccount");
  assert.equal(Number(ctrlAcc.payableBalanceFen), 0, "control final: payableBalanceFen must be 0");
  assert.equal(Number(ctrlAcc.yarnPoolBalanceFen), 400, "control final: yarnPoolBalanceFen must be 400");
  assert.equal(Number(ctrlAcc.prepaidYarnBalanceFen ?? 0), 0, "control final: prepaidYarnBalanceFen must be 0");

  const batchDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchDoc && batchDoc.status === "paid", `Paid settlement batch ${batchId} missing`);
  const batchCreatedAt = requirePositiveEpochMs(batchDoc.createdAt, "control final: batch.createdAt");
  const batchPaidAt = requirePositiveEpochMs(batchDoc.paidAt, "control final: batch.paidAt");
  assert(batchCreatedAt >= ctrlAccrueAt, `control final: batch.createdAt (${batchCreatedAt}) < accrue.createdAt (${ctrlAccrueAt})`);
  const ctrlPayAt = requirePositiveEpochMs(ctrlPayEntry.createdAt, `control final: payout:${batchId}:${control.fulfillWeaverId}.createdAt`);
  assert(ctrlPayAt > ctrlAccrueAt, `control final: payout.createdAt (${ctrlPayAt}) must be > accrue.createdAt (${ctrlAccrueAt})`);
  assert.equal(ctrlPayAt, batchPaidAt, `control final: payout.createdAt (${ctrlPayAt}) must equal batch.paidAt (${batchPaidAt})`);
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
