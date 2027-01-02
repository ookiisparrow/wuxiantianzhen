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

export interface P1ReturnResaleValidationResult {
  financialSummary: ReceiptFinancialSummary;
  checksPassed: string[];
  bankNegativeControlsRejected: number;
  consoleProbesVerified: string[];
}

interface ControlBranchRef {
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaverId: string;
  reviewId: string;
  bagCode: string;
  trackingNo: string;
}

interface ReturnResaleBranchRef extends ControlBranchRef {
  returnTrackingNo: string;
  refundId: string;
  resaleExternalOrderId: string;
  resaleOrderId: string;
  resaleCancelledPackageId: string;
}

const CRAFT_D7_MS = 7 * 86_400_000;
const APPROVED_REVIEW_VERDICTS = new Set(["pass", "exquisite"]);
const OPEN_TICKET_STATUSES = new Set(["open", "in_progress", "processing"]);
const UNRESOLVED_AFTERSALE_STATES = new Set([
  "pending_review",
  "cancel_pickup_pending",
  "in_transit_intercept",
  "signed_return_pending",
]);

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

function parseControlBranchRef(raw: unknown, label = "branches.control"): ControlBranchRef {
  assert(isRecord(raw), `Missing P1-04 branch summary "${label}"`);
  const externalOrderId = String(raw.externalOrderId ?? "");
  const orderId = String(raw.orderId ?? "");
  const packageId = String(raw.packageId ?? "");
  const fulfillWeaverId = String(raw.fulfillWeaverId ?? "");
  const reviewId = String(raw.reviewId ?? "");
  const bagCode = String(raw.bagCode ?? "");
  const trackingNo = String(raw.trackingNo ?? "");
  assert(/^\d{19}$/.test(externalOrderId), `Invalid ${label}.externalOrderId: "${externalOrderId}"`);
  assert(orderId && packageId && fulfillWeaverId && reviewId && bagCode && trackingNo, `Incomplete ${label} IDs`);
  return { externalOrderId, orderId, packageId, fulfillWeaverId, reviewId, bagCode, trackingNo };
}

function parseReturnResaleBranchRef(raw: unknown): ReturnResaleBranchRef {
  const base = parseControlBranchRef(raw, "branches.returnResaleBranch");
  const r = raw as Record<string, unknown>;
  const returnTrackingNo = String(r.returnTrackingNo ?? "").trim();
  const refundId = String(r.refundId ?? "");
  const resaleExternalOrderId = String(r.resaleExternalOrderId ?? "");
  const resaleOrderId = String(r.resaleOrderId ?? "");
  const resaleCancelledPackageId = String(r.resaleCancelledPackageId ?? "");
  assert(/^\d{19}$/.test(resaleExternalOrderId), `Invalid returnResaleBranch.resaleExternalOrderId: "${resaleExternalOrderId}"`);
  assert(returnTrackingNo && refundId && resaleOrderId && resaleCancelledPackageId, "Incomplete branches.returnResaleBranch IDs");
  return { ...base, returnTrackingNo, refundId, resaleExternalOrderId, resaleOrderId, resaleCancelledPackageId };
}

function isCraftAccrualEntry(entry: Record<string, unknown>, pkgId: string, weaverId: string): boolean {
  const id = String(entry._id ?? "");
  if (id === `accrue:${pkgId}` || id.startsWith(`accrue:${pkgId}:`) || id === `loss_comp:${pkgId}`) return true;
  if (entry.bizId === pkgId && (entry.eventType === "pkg_accrue" || entry.eventType === "craft_accrue" || entry.eventType === "loss_comp")) {
    return true;
  }
  const lines = Array.isArray(entry.lines) ? entry.lines.filter(isRecord) : [];
  const touches = entry.bizId === pkgId || entry.payeeId === weaverId || lines.some((l) => l.subAccountId === weaverId);
  return touches && lines.some((l) => l.accountCode === "EXP_CRAFT_COST" || (l.accountCode === "LIAB_WEAVER_PAYABLE" && Number(l.creditFen ?? 0) > 0));
}

function readExcessStock(snap: PersistedDbSnapshot, label: string): { weaverExcessQty: number; returnStationQty: number; totalQty: number } {
  const doc = (snap.collections.config ?? []).find((c) => c._id === "analyticsSnapshot");
  const val = isRecord(doc?.value) ? doc.value : null;
  const ex = isRecord(val?.excessStock) ? val.excessStock : null;
  assert(ex, `${label}: missing config.analyticsSnapshot.value.excessStock`);
  return {
    weaverExcessQty: Number(ex.weaverExcessQty),
    returnStationQty: Number(ex.returnStationQty),
    totalQty: Number(ex.totalQty),
  };
}

function sumWeaverStockAvailableQty(snap: PersistedDbSnapshot): number {
  let total = 0;
  for (const st of snap.collections.weaverStock ?? []) {
    total += Number(st.availableQty ?? 0);
  }
  return total;
}

function assertZeroWeaverStockItems(
  snap: PersistedDbSnapshot,
  trackedWeaverIds: ReadonlySet<string>,
  trackedPkgIds: ReadonlySet<string>,
  label: string,
): void {
  for (const st of snap.collections.weaverStock ?? []) {
    const items = Array.isArray(st.items) ? (st.items as Array<Record<string, unknown>>) : [];
    const active = items.filter((it) => !it.clearedAt);
    const touchesTrackedWeaver = trackedWeaverIds.has(String(st.weaverId ?? ""));
    const touchesTrackedPkg = items.some((it) => trackedPkgIds.has(String(it.sourcePkgId ?? "")));
    if (!touchesTrackedWeaver && !touchesTrackedPkg) continue;
    assert.equal(active.length, 0, `${label}: unexpected active weaverStock item(s) in ${String(st._id)}`);
    assert.equal(Number(st.availableQty ?? 0), 0, `${label}: unexpected availableQty=${String(st.availableQty)} in ${String(st._id)}`);
  }
}

function readSettlementPolicyAdvanceBp(snap: PersistedDbSnapshot, label: string): void {
  const docs = (snap.collections.config ?? []).filter((c) => c._id === "settlementPolicy");
  assert(docs.length <= 1, `${label}: expected <= 1 settlementPolicy config doc, got ${docs.length}`);
  const doc = docs[0];
  if (!doc) return;
  const valObj = isRecord(doc.value) ? doc.value : undefined;
  const rawBp = "douyinReturnAdvanceBp" in doc && doc.douyinReturnAdvanceBp !== undefined
    ? doc.douyinReturnAdvanceBp
    : valObj?.douyinReturnAdvanceBp;
  assert(
    rawBp === undefined || rawBp === 5000,
    `${label}: F-3 default violation: settlementPolicy.douyinReturnAdvanceBp expected undefined or 5000, got ${String(rawBp)}`,
  );
}

function assertZeroUnlinkedPayouts(entries: ReadonlyArray<Record<string, unknown>>, label: string): void {
  for (const e of entries) {
    const lines = Array.isArray(e.lines) ? (e.lines as Array<Record<string, unknown>>) : [];
    for (const l of lines) {
      if (l.accountCode === "LIAB_WEAVER_PAYABLE" || l.accountCode === "LIAB_YARN_POOL" || l.accountCode === "LIAB_YARN_PREPAID_RETURN") {
        assert(
          typeof l.subAccountId === "string" && l.subAccountId.trim().length > 0,
          `${label}: ledger entry ${String(e._id)} has ${String(l.accountCode)} line missing subAccountId`,
        );
      }
    }
  }
}

function assertBalancedLedgerEntries(entries: ReadonlyArray<Record<string, unknown>>, label: string): void {
  for (const e of entries) {
    const lines = Array.isArray(e.lines) ? e.lines.filter(isRecord) : [];
    assert(lines.length >= 2, `${label}: ledger entry ${String(e._id)} must have >= 2 lines`);
    let dr = 0;
    let cr = 0;
    for (const l of lines) {
      const d = Number(l.debitFen ?? 0);
      const c = Number(l.creditFen ?? 0);
      assert(Number.isSafeInteger(d) && d >= 0 && Number.isSafeInteger(c) && c >= 0, `${label}: invalid amounts on ${String(e._id)}`);
      dr += d;
      cr += c;
    }
    assert(dr > 0 && dr === cr, `${label}: unbalanced ledger entry ${String(e._id)} (dr=${dr}, cr=${cr})`);
  }
}

function sumSubAccountCreditNetFen(
  entries: ReadonlyArray<Record<string, unknown>>,
  accountCode: string,
  subAccountId: string,
): number {
  let sum = 0;
  for (const e of entries) {
    const lines = Array.isArray(e.lines) ? e.lines.filter(isRecord) : [];
    for (const l of lines) {
      if (l.accountCode === accountCode && l.subAccountId === subAccountId) {
        sum += Number(l.creditFen ?? 0) - Number(l.debitFen ?? 0);
      }
    }
  }
  return sum;
}

function assertP1ReturnResaleTwinShipments(params: {
  twinChaos: Record<string, unknown>;
  control: ControlBranchRef;
  ret: ReturnResaleBranchRef;
}): void {
  const { twinChaos, control, ret } = params;
  const rawPosts = twinChaos.submittedOnlinePosts;
  assert(Array.isArray(rawPosts), "twin-chaos-state-final.json missing submittedOnlinePosts array");
  const posts = rawPosts.filter(isRecord);
  assert.equal(
    posts.length,
    2,
    `twin-chaos-state-final.json: expected exactly 2 submittedOnlinePosts (control + original return order), got ${posts.length}`,
  );
  assert(
    !posts.some((p) => Array.isArray(p.orderIds) && p.orderIds.map(String).includes(ret.resaleExternalOrderId)),
    `twin-chaos-state-final.json: resale order ${ret.resaleExternalOrderId} must never trigger Doudian online shipment booking`,
  );
  for (const [label, br] of [["control", control], ["returnResaleBranch", ret]] as const) {
    const hits = posts.filter((p) => Array.isArray(p.orderIds) && p.orderIds.map(String).includes(br.externalOrderId));
    assert.equal(hits.length, 1, `twin-chaos-state-final.json: expected 1 submittedOnlinePosts entry for ${label} (${br.externalOrderId}), got ${hits.length}`);
    const hit = hits[0]!;
    const orderIds = Array.isArray(hit.orderIds) ? hit.orderIds.map(String) : [];
    const trackingNos = Array.isArray(hit.trackingNos) ? hit.trackingNos.map(String) : [];
    assert.deepEqual(orderIds, [br.externalOrderId], `twin-chaos-state-final.json: ${label} orderIds mismatch`);
    assert.deepEqual(trackingNos, [br.trackingNo], `twin-chaos-state-final.json: ${label} trackingNos mismatch`);
  }
  const cancelledTrackingNos = Array.isArray(twinChaos.cancelledTrackingNos)
    ? twinChaos.cancelledTrackingNos.map(String)
    : [];
  assert.equal(
    cancelledTrackingNos.length,
    0,
    `twin-chaos-state-final.json: expected 0 cancelledTrackingNos in P1-04, got ${JSON.stringify(cancelledTrackingNos)}`,
  );
  if (Array.isArray(twinChaos.auditLog) && twinChaos.auditLog.length > 0) {
    const bookedAudits = twinChaos.auditLog.filter(
      (a): a is Record<string, unknown> =>
        isRecord(a) && a.pathname === "/api/order/create_online_send_track_nos_and_deliver_goods",
    );
    assert.equal(
      bookedAudits.length,
      2,
      `twin-chaos-state-final.json: expected 2 create_online_send_track_nos_and_deliver_goods audit entries, got ${bookedAudits.length}`,
    );
    const bookedNotes = new Set(bookedAudits.map((a) => String(a.note ?? "")));
    assert.deepEqual(
      bookedNotes,
      new Set([`booked=${control.trackingNo}`, `booked=${ret.trackingNo}`]),
      `twin-chaos-state-final.json: booked audit notes mismatch: ${JSON.stringify([...bookedNotes])}`,
    );
  }
}

export function validateP1ReturnResaleArtifacts(params: {
  runDir: string;
  summary: Record<string, unknown>;
}): P1ReturnResaleValidationResult {
  const { runDir, summary } = params;
  const checksPassed: string[] = [];

  const p = (f: string) => {
    const full = path.join(runDir, f);
    assert(fs.existsSync(full), `Missing required P1-04 artifact: ${f}`);
    return full;
  };
  const finalDbPath = p("db-snapshot-final.json");
  const snapFinal = readJsonObject(finalDbPath) as unknown as PersistedDbSnapshot;
  const snapStep06 = readJsonObject(p("db-snapshot-step06-unsign-control.json")) as unknown as PersistedDbSnapshot;
  const snapStep07 = readJsonObject(p("db-snapshot-step07-signed-return-pending.json")) as unknown as PersistedDbSnapshot;
  const snapStep08 = readJsonObject(p("db-snapshot-step08-return-at-station.json")) as unknown as PersistedDbSnapshot;
  const twinChaos = readJsonObject(p("twin-chaos-state-final.json"));
  const redactedCsvPath = p("bank-payout-redacted.csv");
  const bankControlsDoc = readJsonObject(p("bank-receipt-controls.json"));
  const bankReceiptDoc = readJsonObject(p("bank-return-receipt-redacted.json"));
  const mpConsolePath = p("mp-console.log");
  const cardShotPath = p("08a-step03-reviewer-card.jpg");
  const frontPreviewPath = p("08b-step03-preview-front.jpg");
  const sidePreviewPath = p("08c-step03-preview-side.jpg");

  const branches = isRecord(summary.branches) ? summary.branches : null;
  assert(branches, "summary.json missing branches object");
  const control = parseControlBranchRef(branches.control);
  const ret = parseReturnResaleBranchRef(branches.returnResaleBranch);

  assert.equal(new Set([control.externalOrderId, ret.externalOrderId, ret.resaleExternalOrderId]).size, 3, "P1-04 requires 3 distinct externalOrderIds");
  assert.equal(new Set([control.orderId, ret.orderId, ret.resaleOrderId]).size, 3, "P1-04 requires 3 distinct orderIds");
  assert.equal(new Set([control.packageId, ret.packageId, ret.resaleCancelledPackageId]).size, 3, "P1-04 requires 3 distinct packageIds");
  assert.equal(new Set([control.fulfillWeaverId, ret.fulfillWeaverId]).size, 2, "P1-04 requires 2 distinct fulfillWeaverIds");
  assert.equal(new Set([control.reviewId, ret.reviewId]).size, 2, "P1-04 requires 2 distinct reviewIds");
  assert.equal(new Set([control.bagCode, ret.bagCode]).size, 2, "P1-04 requires 2 distinct bagCodes");
  assert.equal(new Set([control.trackingNo, ret.trackingNo, ret.returnTrackingNo]).size, 3, "P1-04 requires returnTrackingNo distinct from outbound trackingNos");

  const chain = isRecord(summary.chain) ? summary.chain : {};
  const batchId = String(chain.settlementBatchId ?? "");
  const returnedWeaverId = String(chain.returnedPayeeWeaverId ?? "usr_w_live_01");
  const returnedRetainedFen = Number(chain.returnedPayeeRetainedFen ?? 6000);
  assert(batchId, "summary.json missing chain.settlementBatchId");

  readSettlementPolicyAdvanceBp(snapStep08, "step08");
  readSettlementPolicyAdvanceBp(snapFinal, "final");

  const allReviews = snapFinal.collections.photoReviews ?? [];
  const allDecisions = snapFinal.collections.reviewDecisions ?? [];
  const allOffers = snapFinal.collections.dispatchOffers ?? [];
  const allReviewers = (snapFinal.collections.reviewers ?? []).filter(isRecord);
  const revAccDocs = allReviewers.filter((r) => r._id === "revacc_rev_01");
  assert.equal(revAccDocs.length, 1, `final: expected 1 active reviewer account revacc_rev_01, got ${revAccDocs.length}`);
  assert.equal(revAccDocs[0]!.status, "active", `final: reviewer revacc_rev_01 must be active, got ${String(revAccDocs[0]!.status)}`);
  const assertNotBoundSelf = (actorId: string, weaverId: string, msg: string) => {
    assert.notEqual(actorId, weaverId, msg);
    for (const r of allReviewers.filter((doc) => doc._id === actorId || doc.username === actorId)) {
      assert.notEqual(String(r.boundUserId ?? "").trim(), weaverId, msg);
    }
  };
  for (const [label, br] of [["control", control], ["returnResaleBranch", ret]] as const) {
    const revs = allReviews.filter((r) => r.targetId === br.packageId);
    assert.equal(revs.length, 1, `${label}: expected 1 photoReview, got ${revs.length}`);
    const rev = revs[0]!;
    assert.equal(rev._id, br.reviewId, `${label}: reviewId mismatch`);
    assert.equal(rev.status, "approved", `${label}: expected approved`);
    assert.equal(rev.scene, "shipment_qc", `${label}: photoReview.scene must be shipment_qc, got ${String(rev.scene)}`);
    assert.equal(rev.duplicateFlag, false, `${label}: photoReview.duplicateFlag must be false, got ${String(rev.duplicateFlag)}`);
    assert.equal(rev.weaverId, br.fulfillWeaverId, `${label}: photoReview.weaverId mismatch`);
    assert.equal(rev.finalDecisionBy, "revacc_rev_01", `${label}: expected finalDecisionBy=revacc_rev_01`);
    assertNotBoundSelf(rev.finalDecisionBy, br.fulfillWeaverId, `${label}: self-review via reviewer boundUserId forbidden`);
    if (rev.claimedBy !== undefined && rev.claimedBy !== null) {
      assertNotBoundSelf(String(rev.claimedBy).trim(), br.fulfillWeaverId, `${label}: self-review via claimedBy forbidden`);
    }
    const revVerdict = String(rev.verdict ?? "");
    assert(APPROVED_REVIEW_VERDICTS.has(revVerdict), `${label}: photoReview.verdict must be pass or exquisite, got ${revVerdict}`);
    const decs = allDecisions.filter((d) => d.reviewId === br.reviewId);
    assert.equal(decs.length, 1, `${label}: expected 1 reviewDecision`);
    const dec = decs[0]!;
    assert.equal(dec.reviewerId, rev.finalDecisionBy, `${label}: reviewDecision.reviewerId must match finalDecisionBy`);
    assert.notEqual(dec.reviewerId, br.fulfillWeaverId, `${label}: reviewDecision self-review forbidden`);
    const decVerdict = String(dec.verdict ?? "");
    assert(APPROVED_REVIEW_VERDICTS.has(decVerdict), `${label}: reviewDecision.verdict must be pass or exquisite, got ${decVerdict}`);
    assert.equal(decVerdict, revVerdict, `${label}: reviewDecision.verdict (${decVerdict}) != photoReview.verdict (${revVerdict})`);
    const brOffers = allOffers.filter((o) => o.packageId === br.packageId);
    assert.equal(brOffers.length, 1, `${label}: expected 1 dispatchOffer, got ${brOffers.length}`);
    assert.equal(brOffers[0]?.attemptNo, 1, `${label}: dispatchOffer attemptNo mismatch`);
    assert.equal(brOffers[0]?.weaverId, br.fulfillWeaverId, `${label}: dispatchOffer weaverId mismatch`);
    assert.equal(brOffers[0]?.status, "accepted", `${label}: dispatchOffer status mismatch`);
  }
  assert.equal(
    allReviews.filter((r) => r.targetId === ret.resaleCancelledPackageId).length,
    0,
    "resaleCancelledPackageId must have 0 photoReviews",
  );
  assert.equal(
    allOffers.filter((o) => o.packageId === ret.resaleCancelledPackageId).length,
    0,
    "resaleCancelledPackageId must have 0 dispatchOffers",
  );
  assert.equal(
    (snapFinal.collections.shipments ?? []).filter((s) => s.packageId === ret.resaleCancelledPackageId).length,
    0,
    "resaleCancelledPackageId must have 0 shipments",
  );
  assertP1ReturnResaleTwinShipments({ twinChaos, control, ret });
  checksPassed.push("p1_04_distinct_entities_f3_default_and_blind_qc");

  const clockChecks = isRecord(summary.clockChecks) ? summary.clockChecks : {};
  assert(
    typeof clockChecks.clockSamplingDeltaMs === "number" && clockChecks.clockSamplingDeltaMs >= 0 && clockChecks.clockSamplingDeltaMs < 5000,
    `Clock sampling delta out of bounds: ${String(clockChecks.clockSamplingDeltaMs)}`,
  );
  const externalSignMs = requirePositiveEpochMs(clockChecks.externalSignMs, "clockChecks.externalSignMs");
  const reconcileNowMs = requirePositiveEpochMs(clockChecks.reconcileNowMs, "clockChecks.reconcileNowMs");

  const ledger06 = snapStep06.collections.ledgerEntries ?? [];
  for (const br of [control, ret]) {
    const pkg06 = (snapStep06.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    const ship06 = (snapStep06.collections.shipments ?? []).find((s) => s.packageId === br.packageId);
    assert.equal(pkg06?.status, "shipped", `step06 zero-sign control expected shipped for ${br.packageId}`);
    assert.equal(pkg06?.assignedWeaverId, br.fulfillWeaverId, `step06 assignedWeaverId mismatch for ${br.packageId}`);
    assert.equal(pkg06?.signedAt, undefined, `step06 zero-sign control expected signedAt=undefined for ${br.packageId}`);
    assert.equal(pkg06?.settleEligibleAt, undefined, `step06 zero-sign control expected settleEligibleAt=undefined for ${br.packageId}`);
    assert.equal(pkg06?.settledBatchId, undefined, `step06 zero-sign control expected settledBatchId=undefined for ${br.packageId}`);
    assert.equal(ship06?.status, "in_transit", `step06 zero-sign control expected in_transit for ${br.packageId}`);
    assert.equal(
      ledger06.filter((e) => isCraftAccrualEntry(e, br.packageId, br.fulfillWeaverId)).length,
      0,
      `step06: expected 0 craft accrual entries for ${br.packageId} before sign`,
    );
    const acc06 = (snapStep06.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaverId);
    if (acc06) assert.equal(Number(acc06.payableBalanceFen ?? 0), 0, `step06: expected payableBalanceFen=0 for ${br.fulfillWeaverId}`);
  }

  const ctrlPkg07 = (snapStep07.collections.orderPackages ?? []).find((p) => p._id === control.packageId);
  const retPkg07 = (snapStep07.collections.orderPackages ?? []).find((p) => p._id === ret.packageId);
  const retTicketId = `tkt_dy_postship_ref_${ret.externalOrderId}`;
  const retTicket07 = (snapStep07.collections.tickets ?? []).find((t) => t._id === retTicketId);
  const ledger07 = snapStep07.collections.ledgerEntries ?? [];
  assert.equal((snapStep07.collections.settlementBatches ?? []).length, 0, "step07: expected 0 settlementBatches before Day 14");
  assert.equal(ledger07.filter((e) => e.eventType === "payout" || String(e._id ?? "").startsWith("payout:")).length, 0, "step07: expected 0 payout ledger entries");
  assert.equal(ctrlPkg07?.status, "settled_ready", "step07: control must reach settled_ready after D+7");
  assert.equal(ctrlPkg07?.assignedWeaverId, control.fulfillWeaverId, "step07: control assignedWeaverId mismatch");
  assert.equal(ctrlPkg07?.signedAt, externalSignMs, "step07: control signedAt mismatch");
  assert.equal(ctrlPkg07?.settleEligibleAt, externalSignMs + CRAFT_D7_MS, "step07: control settleEligibleAt mismatch");
  assert.equal(
    ledger07.filter((e) => isCraftAccrualEntry(e, control.packageId, control.fulfillWeaverId)).length,
    1,
    "step07: control must have exactly 1 craft accrual entry",
  );
  const ctrlAccrue07 = assertLedgerPair(ledger07, `accrue:${control.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, control.fulfillWeaverId, "cr", "step07 control");
  const ctrlAccrue07At = requirePositiveEpochMs(ctrlAccrue07.createdAt, `step07: accrue:${control.packageId}.createdAt`);
  assert(
    ctrlAccrue07At >= externalSignMs + CRAFT_D7_MS,
    `step07: D+7 violation — accrue:${control.packageId}.createdAt (${ctrlAccrue07At}) < settleEligibleAt (${externalSignMs + CRAFT_D7_MS})`,
  );
  const ctrlAcc07 = (snapStep07.collections.weaverAccounts ?? []).find((a) => a.userId === control.fulfillWeaverId);
  assert(ctrlAcc07 && Number(ctrlAcc07.payableBalanceFen) === 2800, "step07: control weaver payableBalanceFen must be 2800");
  assert.equal(retPkg07?.status, "signed", `step07: returnResaleBranch must stay signed while frozen, got ${String(retPkg07?.status)}`);
  assert.equal(retPkg07?.assignedWeaverId, ret.fulfillWeaverId, "step07: returnResaleBranch assignedWeaverId mismatch");
  assert.equal(retPkg07?.aftersaleState, "signed_return_pending", "step07: returnResaleBranch must carry signed_return_pending");
  assert.equal(retPkg07?.signedAt, externalSignMs, "step07: returnResaleBranch signedAt mismatch");
  assert.equal(retPkg07?.settleEligibleAt, externalSignMs + CRAFT_D7_MS, "step07: returnResaleBranch settleEligibleAt mismatch");
  const retAftersaleReqAt07 = requirePositiveEpochMs(retPkg07?.aftersaleRequestedAt, "step07: aftersaleRequestedAt");
  assert(retAftersaleReqAt07 > externalSignMs, `step07: aftersaleRequestedAt (${retAftersaleReqAt07}) must be > signedAt (${externalSignMs})`);
  assert.equal(retPkg07?.aftersaleReturnTrackingNo, ret.returnTrackingNo, "step07: aftersaleReturnTrackingNo mismatch");
  assert(retTicket07 && retTicket07.status === "open", `step07: ticket ${retTicketId} must exist and be open`);
  assert.equal(
    ledger07.filter((e) => isCraftAccrualEntry(e, ret.packageId, ret.fulfillWeaverId) || e.eventType === "return_advance" || e.eventType === "return_resale_balance").length,
    0,
    "step07: frozen signed_return_pending package must have 0 craft/return accrual entries",
  );
  const retAcc07 = (snapStep07.collections.weaverAccounts ?? []).find((a) => a.userId === ret.fulfillWeaverId);
  assert.equal(Number(retAcc07?.payableBalanceFen ?? 0), 0, "step07: frozen returnResale weaver payableBalanceFen must be 0");
  checksPassed.push("p1_04_zero_sign_control_and_d7_return_freeze");

  const retOrd08 = (snapStep08.collections.orders ?? []).find((o) => o._id === ret.orderId);
  const ctrlPkgs08 = (snapStep08.collections.orderPackages ?? []).filter((p) => p._id === control.packageId);
  assert.equal(ctrlPkgs08.length, 1, `step08: expected 1 control orderPackage, got ${ctrlPkgs08.length}`);
  const ctrlPkg08 = ctrlPkgs08[0]!;
  assert.equal(ctrlPkg08.status, "settled_ready", `step08: control expected settled_ready, got ${String(ctrlPkg08.status)}`);
  assert.equal(ctrlPkg08.assignedWeaverId, control.fulfillWeaverId, "step08: control assignedWeaverId mismatch");
  assert.equal(ctrlPkg08.signedAt, externalSignMs, "step08: control signedAt mismatch");
  assert.equal(ctrlPkg08.settleEligibleAt, externalSignMs + CRAFT_D7_MS, "step08: control settleEligibleAt mismatch");
  assert.equal(
    (snapStep08.collections.refunds ?? []).filter((r) => r.packageId === control.packageId || r.orderId === control.orderId).length,
    0,
    "step08: control branch must have 0 refund docs",
  );
  const retPkg08 = (snapStep08.collections.orderPackages ?? []).find((p) => p._id === ret.packageId);
  const retRefunds08 = (snapStep08.collections.refunds ?? []).filter((r) => r.packageId === ret.packageId || r.orderId === ret.orderId);
  assert.equal(retRefunds08.length, 1, `step08: expected 1 refund doc for return package/order, got ${retRefunds08.length}`);
  const retRef08 = retRefunds08[0]!;
  assert.equal(retRef08._id, ret.refundId, `step08: refund _id mismatch: ${String(retRef08._id)} vs ${ret.refundId}`);
  assert.equal(retOrd08?.status, "refunded", "step08: original order must be refunded");
  assert.equal(Number(retOrd08?.totalPaidFen), 5800, "step08: original order totalPaidFen must be 5800");
  assert.equal(retOrd08?.skuCode, "TZ-SASA-01", `step08: original order skuCode mismatch: ${String(retOrd08?.skuCode)}`);
  assert.equal(Number(retOrd08?.qty), 1, `step08: original order qty mismatch: ${String(retOrd08?.qty)}`);
  assert.equal(retPkg08?.status, "returned", "step08: package must be returned");
  const retPkg08Item = readSinglePackageItemSkuQty(retPkg08, "step08 retPkg");
  assert.equal(retPkg08Item.skuCode, retOrd08?.skuCode, "step08: retPkg skuCode mismatch against original order");
  assert.equal(retPkg08Item.qty, Number(retOrd08?.qty), "step08: retPkg qty mismatch against original order");
  assert.equal(retPkg08?.assignedWeaverId, ret.fulfillWeaverId, "step08: return package assignedWeaverId mismatch");
  assert.equal(retPkg08?.aftersaleState, "resolved", "step08: package aftersaleState must be resolved");
  assert.equal(retPkg08?.aftersaleReturnTrackingNo, ret.returnTrackingNo, "step08: aftersaleReturnTrackingNo mismatch");
  assert.equal(retRef08.orderId, ret.orderId, "step08: refund.orderId mismatch");
  assert.equal(retRef08.packageId, ret.packageId, "step08: refund.packageId mismatch");
  assert.equal(retRef08.channel, "douyin_online", "step08: refund.channel mismatch");
  assert.equal(retRef08.trigger, "buyer_return_7d", "step08: refund.trigger mismatch");
  assert.equal(retRef08.weaverCraftPolicy, "keep_paid", "step08: refund.weaverCraftPolicy mismatch");
  assert.equal(retRef08.status, "succeeded", "step08: refund.status mismatch");
  assert.equal(retRef08.returnStationStatus, "received_at_station", "step08: refund.returnStationStatus must be received_at_station");
  assert.equal(Number(retRef08.returnAdvanceFen), 1400, "step08: refund.returnAdvanceFen must be 1400");
  assert.equal(Number(retRef08.returnBalanceFen), 1400, "step08: refund.returnBalanceFen must be 1400");
  assert.equal(Number(retRef08.amountFen), 5800, "step08: refund.amountFen must be 5800");
  assert.equal(retRef08.resaleOrderId, undefined, "step08: refund.resaleOrderId must be undefined before resale");
  assert.equal(retRef08.resoldAt, undefined, "step08: refund.resoldAt must be undefined before resale");
  const trackedWeaverIds = new Set([control.fulfillWeaverId, ret.fulfillWeaverId]);
  const trackedPkgIds = new Set([control.packageId, ret.packageId, ret.resaleCancelledPackageId]);
  assertZeroWeaverStockItems(snapStep08, trackedWeaverIds, trackedPkgIds, "step08");
  const expectedWeaverQty08 = sumWeaverStockAvailableQty(snapStep08);
  assert.deepEqual(
    readExcessStock(snapStep08, "step08"),
    { weaverExcessQty: expectedWeaverQty08, returnStationQty: 1, totalQty: expectedWeaverQty08 + 1 },
    "step08: excessStock must reflect exactly 1 return-station item and match weaverStock",
  );
  const ledger08 = snapStep08.collections.ledgerEntries ?? [];
  assertZeroUnlinkedPayouts(ledger08, "step08");
  assertBalancedLedgerEntries(ledger08, "step08");
  assert.equal(
    ledger08.filter((e) => isCraftAccrualEntry(e, control.packageId, control.fulfillWeaverId)).length,
    1,
    "step08: control must retain exactly 1 craft accrual entry",
  );
  const ctrlAccrue08 = assertLedgerPair(ledger08, `accrue:${control.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, control.fulfillWeaverId, "cr", "step08 control");
  assert.deepEqual(ctrlAccrue08, ctrlAccrue07, "step08: control accrue entry diverged from step07");
  assert.equal(
    ledger08.filter((e) => e._id === `ret_bal:${ret.packageId}` || e.eventType === "return_resale_balance").length,
    0,
    "step08: return_resale_balance must not exist yet",
  );
  assert.equal(ledger08.filter((e) => e._id === `accrue:${ret.packageId}`).length, 0, "step08: accrue must not exist on returned pkg");
  const retRelatedLedger08 = ledger08.filter(
    (e) =>
      e.bizId === ret.packageId ||
      e.bizId === ret.resaleCancelledPackageId ||
      e.payeeId === ret.fulfillWeaverId ||
      String(e._id ?? "").startsWith(`ret_adv:${ret.packageId}`) ||
      String(e._id ?? "").startsWith(`ret_bal:${ret.packageId}`) ||
      (Array.isArray(e.lines) && e.lines.some((l) => isRecord(l) && l.subAccountId === ret.fulfillWeaverId)),
  );
  assert.equal(
    retRelatedLedger08.length,
    3,
    `step08: expected exactly 3 returnResale ledger entries (accrue_yarn + ship_fee + ret_adv), got ${retRelatedLedger08.length}`,
  );
  assert.equal(
    ledger08.filter((e) => e.eventType === "return_advance" && (e.bizId === ret.packageId || e.payeeId === ret.fulfillWeaverId)).length,
    1,
    "step08: expected exactly 1 return_advance entry for return package/weaver",
  );
  assertLedgerPair(retRelatedLedger08, `accrue_yarn:${ret.packageId}`, "EXP_MATERIAL_COST", "LIAB_YARN_POOL", 400, ret.fulfillWeaverId, "cr", "step08");
  assertLedgerPair(retRelatedLedger08, `ship_fee:${ret.packageId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350, undefined, undefined, "step08");
  const advEntry08 = assertLedgerPair(retRelatedLedger08, `ret_adv:${ret.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 1400, ret.fulfillWeaverId, "cr", "step08");
  assert.equal(advEntry08.eventType, "return_advance", "step08: ret_adv eventType mismatch");
  assert.equal(advEntry08.bizId, ret.packageId, "step08: ret_adv bizId mismatch");
  assert.equal(advEntry08.payeeId, ret.fulfillWeaverId, "step08: ret_adv payeeId mismatch");
  assert(
    typeof retRef08.createdAt === "number" &&
      Number.isSafeInteger(retRef08.createdAt) &&
      retRef08.createdAt >= ctrlAccrue07At &&
      retRef08.createdAt >= retAftersaleReqAt07,
    `step08: refund.createdAt (${String(retRef08.createdAt)}) must be >= step07 D+7 (${ctrlAccrue07At}) and aftersaleRequestedAt (${retAftersaleReqAt07})`,
  );
  assert(
    typeof advEntry08.createdAt === "number" &&
      Number.isSafeInteger(advEntry08.createdAt) &&
      advEntry08.createdAt >= retRef08.createdAt,
    `step08: return_advance createdAt (${String(advEntry08.createdAt)}) must be >= refund.createdAt (${retRef08.createdAt})`,
  );
  const retAcc08 = (snapStep08.collections.weaverAccounts ?? []).find((a) => a.userId === ret.fulfillWeaverId);
  assert(retAcc08, "step08: missing return weaver account");
  assert.equal(Number(retAcc08.payableBalanceFen), 1400, "step08: payableBalanceFen must be 1400");
  assert.equal(Number(retAcc08.yarnPoolBalanceFen), 400, "step08: yarnPoolBalanceFen must be 400");
  assert.equal(Number(retAcc08.prepaidYarnBalanceFen ?? 0), 0, "step08: prepaidYarnBalanceFen must be 0");
  assert.equal(
    sumSubAccountCreditNetFen(ledger08, "LIAB_WEAVER_PAYABLE", ret.fulfillWeaverId),
    Number(retAcc08.payableBalanceFen),
    "step08: ledger LIAB_WEAVER_PAYABLE net must equal weaverAccount.payableBalanceFen",
  );
  assert.equal(
    sumSubAccountCreditNetFen(ledger08, "LIAB_YARN_POOL", ret.fulfillWeaverId),
    Number(retAcc08.yarnPoolBalanceFen),
    "step08: ledger LIAB_YARN_POOL net must equal weaverAccount.yarnPoolBalanceFen",
  );
  checksPassed.push("p1_04_station_arrival_advance_1400_and_stock_1");

  const finalLedger = snapFinal.collections.ledgerEntries ?? [];
  const finalOrders = snapFinal.collections.orders ?? [];
  const finalPkgs = snapFinal.collections.orderPackages ?? [];
  const finalShips = snapFinal.collections.shipments ?? [];
  const finalIndices = snapFinal.collections.externalOrderIndex ?? [];

  const retOrdFinal = finalOrders.find((o) => o._id === ret.orderId);
  const retPkgFinal = finalPkgs.find((p) => p._id === ret.packageId);
  const retShipFinal = finalShips.find((s) => s.packageId === ret.packageId);
  const retStickerFinal = (snapFinal.collections.bagStickers ?? []).find((s) => s.code === ret.bagCode);
  const origExtIdx = finalIndices.find((i) => i._id === `douyin_online:${ret.externalOrderId}`);

  assert(retOrdFinal && retOrdFinal.externalOrderId === ret.externalOrderId && retOrdFinal.status === "refunded" && Number(retOrdFinal.totalPaidFen) === 5800, "link1: original refunded order mismatch");
  assert.equal(retOrdFinal.skuCode, "TZ-SASA-01", `link1: original refunded order skuCode mismatch: ${String(retOrdFinal.skuCode)}`);
  assert.equal(Number(retOrdFinal.qty), 1, `link1: original refunded order qty mismatch: ${String(retOrdFinal.qty)}`);
  assert(
    typeof retOrdFinal.createdAt === "number" && Number.isSafeInteger(retOrdFinal.createdAt) && retOrdFinal.createdAt > 0,
    "link1: original refunded order missing valid createdAt",
  );
  assert(externalSignMs > retOrdFinal.createdAt, `link1: externalSignMs (${externalSignMs}) must be > original order createdAt (${retOrdFinal.createdAt})`);
  assert(retPkgFinal && retPkgFinal.status === "returned" && retPkgFinal.aftersaleState === "resolved" && retPkgFinal.settledBatchId === undefined, "link1: original returned package mismatch");
  const retPkgFinalItem = readSinglePackageItemSkuQty(retPkgFinal, "link1 retPkg");
  assert.equal(retPkgFinalItem.skuCode, retOrdFinal.skuCode, "link1: original returned package skuCode mismatch");
  assert.equal(retPkgFinalItem.qty, Number(retOrdFinal.qty), "link1: original returned package qty mismatch");
  assert.equal(retPkgFinal.assignedWeaverId, ret.fulfillWeaverId, "link1: original returned package assignedWeaverId mismatch");
  assert.deepEqual(retPkgFinal.orderIds, [ret.orderId], "link1: original pkg orderIds mismatch");
  assert.deepEqual(retPkgFinal.externalOrderIds, [ret.externalOrderId], "link1: original pkg externalOrderIds mismatch");
  assert.equal(retPkgFinal.aftersaleReturnTrackingNo, ret.returnTrackingNo, "link1: aftersaleReturnTrackingNo mismatch");
  assert(retShipFinal && retShipFinal.status === "signed" && retShipFinal.trackingNo === ret.trackingNo && Number(retShipFinal.shippingCostFen) === 350, "link1: original shipment mismatch");
  const retLabelVerifiedAt = requirePositiveEpochMs(retShipFinal.labelVerifiedAt, "link1: ship.labelVerifiedAt");
  const retPickedUpAt = requirePositiveEpochMs(retShipFinal.pickedUpAt, "link1: ship.pickedUpAt");
  assert(retPickedUpAt > retLabelVerifiedAt, `link1: ship.pickedUpAt (${retPickedUpAt}) must be > labelVerifiedAt (${retLabelVerifiedAt})`);
  assert(externalSignMs > retPickedUpAt, `link1: externalSignMs (${externalSignMs}) must be > ship.pickedUpAt (${retPickedUpAt})`);
  assert(
    retStickerFinal && retStickerFinal.status === "bound" && retStickerFinal.boundPackageId === ret.packageId && retStickerFinal.weaverId === ret.fulfillWeaverId,
    "link1: bagSticker mismatch",
  );
  assert(origExtIdx && origExtIdx.orderId === ret.orderId && origExtIdx.packageId === ret.packageId, "link1: original externalOrderIndex mismatch");
  assert(
    origExtIdx.indexPurpose !== "resale_dedup" && origExtIdx.returnStationResale !== true && origExtIdx.resaleRefundId === undefined,
    "link1: original externalOrderIndex must stay fulfillment without resaleRefundId",
  );
  assertExternalSignBackPropagated({
    pkgDoc: retPkgFinal,
    shipDoc: retShipFinal,
    orderDoc: retOrdFinal,
    auditLog: snapFinal.collections.auditLog ?? [],
    externalSignMs,
    reconcileNowMs,
    pkgId: ret.packageId,
    allowedPackageStatuses: ["returned"],
    allowedOrderStatuses: ["refunded"],
  });

  const pkgRefunds = (snapFinal.collections.refunds ?? []).filter(
    (r) => r.packageId === ret.packageId || r.orderId === ret.orderId || r.resaleOrderId === ret.resaleExternalOrderId,
  );
  assert.equal(pkgRefunds.length, 1, `link2: expected 1 refund doc across package/order/resaleOrderId, got ${pkgRefunds.length}`);
  const refFinal = pkgRefunds[0]!;
  assert.equal(refFinal._id, ret.refundId, "link2: refund._id mismatch");
  assert.equal(refFinal.orderId, ret.orderId, "link2: refund.orderId mismatch");
  assert.equal(refFinal.packageId, ret.packageId, "link2: refund.packageId mismatch");
  assert.equal(
    (snapFinal.collections.refunds ?? []).filter((r) => r.packageId === control.packageId || r.orderId === control.orderId).length,
    0,
    "link2: control branch must have 0 refund docs in final",
  );
  assert.equal(refFinal.channel, "douyin_online", "link2: refund.channel mismatch");
  assert.equal(refFinal.trigger, "buyer_return_7d", "link2: refund.trigger mismatch");
  assert.equal(refFinal.weaverCraftPolicy, "keep_paid", "link2: refund.weaverCraftPolicy mismatch");
  assert.equal(refFinal.status, "succeeded", "link2: refund.status mismatch");
  assert.equal(Number(refFinal.amountFen), 5800, "link2: refund.amountFen must be 5800");
  assert.equal(refFinal.returnStationStatus, "resold", "link2: refund.returnStationStatus must be resold");
  assert.equal(Number(refFinal.returnAdvanceFen), 1400, "link2: refund.returnAdvanceFen must be 1400");
  assert.equal(Number(refFinal.returnBalanceFen), 1400, "link2: refund.returnBalanceFen must be 1400");
  assert.equal(Number(refFinal.returnAdvanceFen) + Number(refFinal.returnBalanceFen), 2800, "link2: advance + balance must equal 2800");
  assert.equal(refFinal.resaleOrderId, ret.resaleExternalOrderId, "link2: refund.resaleOrderId must equal resaleExternalOrderId");
  assert(
    typeof refFinal.resoldAt === "number" && refFinal.resoldAt >= Number(refFinal.createdAt),
    "link2: refund.resoldAt must be numeric >= createdAt",
  );

  assertZeroWeaverStockItems(snapFinal, trackedWeaverIds, trackedPkgIds, "final");
  const expectedWeaverQtyFinal = sumWeaverStockAvailableQty(snapFinal);
  assert.deepEqual(
    readExcessStock(snapFinal, "final"),
    { weaverExcessQty: expectedWeaverQtyFinal, returnStationQty: 0, totalQty: expectedWeaverQtyFinal },
    "link3: final excessStock must have 0 return-station items and match weaverStock",
  );
  const retTicketFinal = (snapFinal.collections.tickets ?? []).find((t) => t._id === retTicketId);
  assert(retTicketFinal && retTicketFinal.status === "resolved", `link3: ticket ${retTicketId} must be resolved`);
  const watchTicketId = `tkt_watch_aftersale_signed_return_pending_${ret.packageId}`;
  const watchTicketFinal = (snapFinal.collections.tickets ?? []).find((t) => t._id === watchTicketId);
  if (watchTicketFinal) {
    assert.equal(watchTicketFinal.status, "resolved", `link3: watchdog ticket ${watchTicketId} must be resolved`);
  }
  const openAftersaleTickets = (snapFinal.collections.tickets ?? []).filter((t) => {
    const id = String(t._id ?? "");
    const rel = String(t.relatedId ?? "");
    return (id.startsWith("tkt_dy_postship_ref_") || trackedPkgIds.has(rel)) && OPEN_TICKET_STATUSES.has(String(t.status ?? ""));
  });
  assert.equal(openAftersaleTickets.length, 0, "link3: expected 0 open aftersale tickets in final");
  const unresolvedTrackedPkgs = finalPkgs.filter(
    (p) => trackedPkgIds.has(String(p._id ?? "")) && UNRESOLVED_AFTERSALE_STATES.has(String(p.aftersaleState ?? "")),
  );
  assert.equal(unresolvedTrackedPkgs.length, 0, "link3: expected 0 unresolved aftersaleState packages");

  const resaleOrders = finalOrders.filter((o) => o.externalOrderId === ret.resaleExternalOrderId);
  assert.equal(resaleOrders.length, 1, `link4: expected 1 OrderDoc for resaleExternalOrderId, got ${resaleOrders.length}`);
  const ordResale = resaleOrders[0]!;
  assert.equal(ordResale._id, ret.resaleOrderId, "link4: resaleOrderId mismatch");
  assert.equal(ordResale.status, "fulfilled", "link4: resale order status must be fulfilled");
  assert.equal(Number(ordResale.totalPaidFen), 5800, "link4: resale order totalPaidFen must be 5800");
  assert.equal(ordResale.skuCode, retOrdFinal.skuCode, `link4: resale order skuCode mismatch (${String(ordResale.skuCode)} != ${String(retOrdFinal.skuCode)})`);
  assert.equal(Number(ordResale.qty), Number(retOrdFinal.qty), `link4: resale order qty mismatch (${String(ordResale.qty)} != ${String(retOrdFinal.qty)})`);
  assert(
    typeof ordResale.createdAt === "number" && Number.isSafeInteger(ordResale.createdAt) && ordResale.createdAt > 0,
    "link4: resale order missing valid createdAt",
  );
  if (ordResale.paidAt !== undefined) {
    assert(
      typeof ordResale.paidAt === "number" && Number.isSafeInteger(ordResale.paidAt) && ordResale.paidAt >= ordResale.createdAt,
      `link4: resale order paidAt (${String(ordResale.paidAt)}) must be >= createdAt (${ordResale.createdAt})`,
    );
  }
  const resaleAnchorMs = typeof ordResale.paidAt === "number" ? Math.max(ordResale.createdAt, ordResale.paidAt) : ordResale.createdAt;

  const pkgsWithResale = finalPkgs.filter(
    (p) =>
      (Array.isArray(p.externalOrderIds) && p.externalOrderIds.includes(ret.resaleExternalOrderId)) ||
      (Array.isArray(p.orderIds) && p.orderIds.includes(ret.resaleOrderId)),
  );
  assert.equal(pkgsWithResale.length, 1, `link4: expected 1 package carrying resale order, got ${pkgsWithResale.length}`);
  const pkgResaleCancelled = pkgsWithResale[0]!;
  assert.equal(pkgResaleCancelled._id, ret.resaleCancelledPackageId, "link4: resaleCancelledPackageId mismatch");
  assert.deepEqual(pkgResaleCancelled.orderIds, [ret.resaleOrderId], "link4: resale dup package orderIds mismatch");
  assert.deepEqual(pkgResaleCancelled.externalOrderIds, [ret.resaleExternalOrderId], "link4: resale dup package externalOrderIds mismatch");
  assert.equal(pkgResaleCancelled.status, "cancelled_full", `link4: resale dup package must be cancelled_full, got ${String(pkgResaleCancelled.status)}`);
  const resalePkgItem = readSinglePackageItemSkuQty(pkgResaleCancelled, "link4 resaleDupPkg");
  assert.equal(resalePkgItem.skuCode, retOrdFinal.skuCode, `link4: resale dup package skuCode mismatch (${resalePkgItem.skuCode} != ${String(retOrdFinal.skuCode)})`);
  assert.equal(resalePkgItem.qty, Number(retOrdFinal.qty), `link4: resale dup package qty mismatch (${resalePkgItem.qty} != ${Number(retOrdFinal.qty)})`);
  assert.equal(pkgResaleCancelled.assignedWeaverId, undefined, "link4: resale dup package must have no assignedWeaverId");
  assert.equal(pkgResaleCancelled.bagQrCode, undefined, "link4: resale dup package must have no bagQrCode");
  assert.equal(pkgResaleCancelled.settledBatchId, undefined, "link4: resale dup package must have no settledBatchId");
  assert.equal(pkgResaleCancelled.aftersaleState, "resolved", "link4: resale dup package aftersaleState must be resolved");
  const dupNote = String(pkgResaleCancelled.aftersaleNote ?? "");
  assert(
    dupNote.includes(ret.refundId) && dupNote.includes(ret.resaleExternalOrderId),
    `link4: resale dup package aftersaleNote must reference ${ret.refundId} and ${ret.resaleExternalOrderId}`,
  );

  const resaleExtIdx = finalIndices.find((i) => i._id === `douyin_online:${ret.resaleExternalOrderId}`);
  assert(resaleExtIdx, `link4: missing externalOrderIndex for douyin_online:${ret.resaleExternalOrderId}`);
  assert.equal(resaleExtIdx.indexPurpose, "resale_dedup", "link4: resale indexPurpose must be resale_dedup");
  assert.equal(resaleExtIdx.returnStationResale, true, "link4: resale returnStationResale must be true");
  assert.equal(resaleExtIdx.resaleRefundId, ret.refundId, "link4: resale resaleRefundId mismatch");
  assert.equal(resaleExtIdx.parentExternalOrderId, undefined, "link4: resale externalOrderIndex must not carry parentExternalOrderId");
  assert.equal(resaleExtIdx.orderId, ret.orderId, "link4: resale externalOrderIndex.orderId must trace to original order");
  assert.equal(resaleExtIdx.packageId, ret.packageId, "link4: resale externalOrderIndex.packageId must trace to original package");
  checksPassed.push("p1_04_four_way_traceability_verified");

  assertZeroUnlinkedPayouts(finalLedger, "final");
  const retRelatedLedger = finalLedger.filter(
    (e) =>
      e.bizId === ret.packageId ||
      e.bizId === ret.resaleCancelledPackageId ||
      e.payeeId === ret.fulfillWeaverId ||
      (Array.isArray(e.lines) && (e.lines as Array<Record<string, unknown>>).some((l) => l.subAccountId === ret.fulfillWeaverId)),
  );
  assert.equal(retRelatedLedger.length, 5, `returnResale final: expected exactly 5 ledger entries, got ${retRelatedLedger.length}`);
  assert.equal(retRelatedLedger.filter((e) => String(e._id ?? "").startsWith("accrue:")).length, 0, "returnResale final: forbidden accrue: entry");
  assert.equal(retRelatedLedger.filter((e) => String(e._id ?? "").startsWith("yarn_prepaid_ret:")).length, 0, "returnResale final: forbidden yarn_prepaid_ret: entry");
  assertLedgerPair(retRelatedLedger, `accrue_yarn:${ret.packageId}`, "EXP_MATERIAL_COST", "LIAB_YARN_POOL", 400, ret.fulfillWeaverId, "cr", "returnResale final");
  assertLedgerPair(retRelatedLedger, `ship_fee:${ret.packageId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350, undefined, undefined, "returnResale final");
  const advEntry = assertLedgerPair(retRelatedLedger, `ret_adv:${ret.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 1400, ret.fulfillWeaverId, "cr", "returnResale final");
  const balEntry = assertLedgerPair(retRelatedLedger, `ret_bal:${ret.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 1400, ret.fulfillWeaverId, "cr", "returnResale final");
  const retPayEntry = assertLedgerPair(retRelatedLedger, `payout:${batchId}:${ret.fulfillWeaverId}`, "LIAB_WEAVER_PAYABLE", "ASSET_BANK_CASH", 2800, ret.fulfillWeaverId, "dr", "returnResale final");
  assert.equal(advEntry.eventType, "return_advance", "return_advance eventType mismatch");
  assert.equal(advEntry.bizId, ret.packageId, "return_advance bizId mismatch");
  assert.equal(advEntry.payeeId, ret.fulfillWeaverId, "return_advance payeeId mismatch");
  assert.equal(balEntry.eventType, "return_resale_balance", "return_resale_balance eventType mismatch");
  assert.equal(balEntry.bizId, ret.packageId, "return_resale_balance bizId mismatch");
  assert.equal(balEntry.payeeId, ret.fulfillWeaverId, "return_resale_balance payeeId mismatch");
  assert.equal(retPayEntry.eventType, "payout", "returnResale payout eventType mismatch");
  assert.equal(retPayEntry.settlementBatchId, batchId, "returnResale payout settlementBatchId mismatch");
  assert.equal(retPayEntry.bizId, batchId, "returnResale payout bizId mismatch");
  assert.equal(retPayEntry.payeeId, ret.fulfillWeaverId, "returnResale payout payeeId mismatch");
  assert.equal(refFinal.createdAt, retRef08.createdAt, "link2: refund.createdAt must remain immutable from step08 to final");
  assert.deepEqual(advEntry, advEntry08, "return_advance entry must remain immutable from step08 to final");
  assert.equal(
    advEntry.createdAt,
    refFinal.createdAt,
    `return_advance createdAt (${String(advEntry.createdAt)}) must equal refund.createdAt (${String(refFinal.createdAt)})`,
  );
  assert(
    typeof refFinal.createdAt === "number" &&
      Number.isSafeInteger(refFinal.createdAt) &&
      refFinal.createdAt >= Number(retPkg07.aftersaleRequestedAt),
    `refund.createdAt (${String(refFinal.createdAt)}) must be >= aftersaleRequestedAt (${String(retPkg07.aftersaleRequestedAt)})`,
  );
  assert(
    Number(advEntry.createdAt) >= refFinal.createdAt &&
      Number(advEntry.createdAt) >= Number(retPkg07.aftersaleRequestedAt) &&
      Number(retPkg07.aftersaleRequestedAt) > externalSignMs,
    "return_advance createdAt must be >= refund.createdAt >= aftersaleRequestedAt > externalSignMs",
  );
  assert(
    ordResale.createdAt > Number(advEntry.createdAt) && ordResale.createdAt > refFinal.createdAt,
    `resale order createdAt (${ordResale.createdAt}) must be strictly after return_advance (${String(advEntry.createdAt)}) and refund.createdAt (${refFinal.createdAt})`,
  );
  const balCreatedAt = requirePositiveEpochMs(balEntry.createdAt, "final: return_resale_balance.createdAt");
  const resoldAt = requirePositiveEpochMs(refFinal.resoldAt, "final: refund.resoldAt");
  assert(
    balCreatedAt >= resaleAnchorMs,
    `return_resale_balance createdAt (${balCreatedAt}) cannot precede resale order createdAt/paidAt (${resaleAnchorMs})`,
  );
  assert(
    resoldAt >= resaleAnchorMs,
    `refund.resoldAt (${resoldAt}) cannot precede resale order createdAt/paidAt (${resaleAnchorMs})`,
  );
  assert(balCreatedAt > Number(advEntry.createdAt), "return_resale_balance must be posted after return_advance");
  assert(Number(retPayEntry.createdAt) > balCreatedAt, "returnResale payout must be posted after return_resale_balance");

  assertFreightReconciliationDelta({
    externalNetFreightFen: 350,
    shipmentShippingCostFen: Number(retShipFinal.shippingCostFen ?? 0),
    ledgerEntries: finalLedger,
    pkgId: ret.packageId,
  });

  const retAccFinal = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === ret.fulfillWeaverId);
  assert(retAccFinal, "returnResale final: missing weaverAccount");
  assert.equal(Number(retAccFinal.payableBalanceFen), 0, "returnResale final: payableBalanceFen must be 0");
  assert.equal(Number(retAccFinal.yarnPoolBalanceFen), 400, "returnResale final: yarnPoolBalanceFen must be 400");
  assert.equal(Number(retAccFinal.prepaidYarnBalanceFen ?? 0), 0, "returnResale final: prepaidYarnBalanceFen must be 0");

  const rChecks = isRecord(summary.returnResaleChecks) ? summary.returnResaleChecks : {};
  assert.equal(rChecks.d7FrozenPayableBeforeStationFen, 0, "returnResaleChecks.d7FrozenPayableBeforeStationFen must be 0");
  assert.equal(rChecks.duplicateRecordStationCode, "INVALID_STATE_TRANSITION", "returnResaleChecks.duplicateRecordStationCode mismatch");
  assert.equal(rChecks.sameOrderResaleRejectedCode, "VALIDATION_ERROR", "returnResaleChecks.sameOrderResaleRejectedCode mismatch");
  assert.equal(rChecks.duplicateCompleteResaleCode, "INVALID_STATE_TRANSITION", "returnResaleChecks.duplicateCompleteResaleCode mismatch");
  assert.equal(rChecks.resaleLookupDedupFlag, true, "returnResaleChecks.resaleLookupDedupFlag must be true");
  assert.equal(rChecks.postResaleSyncCreatedPackages, 0, "returnResaleChecks.postResaleSyncCreatedPackages must be 0");
  assert.equal(rChecks.postResaleDispatchCount, 0, "returnResaleChecks.postResaleDispatchCount must be 0");
  assert.equal(rChecks.mpStage1PayableYuan, "14.00", "returnResaleChecks.mpStage1PayableYuan must be 14.00");
  assert.equal(rChecks.mpStage2PayableYuan, "28.00", "returnResaleChecks.mpStage2PayableYuan must be 28.00");
  assert.equal(rChecks.adminReturnTrackingSavedToastVerified, true, "returnResaleChecks.adminReturnTrackingSavedToastVerified must be true");
  assert.equal(rChecks.adminReturnStationRecordedToastVerified, true, "returnResaleChecks.adminReturnStationRecordedToastVerified must be true");
  assert.equal(rChecks.adminResaleSettledToastVerified, true, "returnResaleChecks.adminResaleSettledToastVerified must be true");
  assert.equal(rChecks.adminOpenAftersaleCountAfterResale, 0, "returnResaleChecks.adminOpenAftersaleCountAfterResale must be 0");
  checksPassed.push("p1_04_two_stage_unique_payout_and_dedup_guards");

  const ctrlOrdFinal = finalOrders.find((o) => o._id === control.orderId);
  const ctrlPkgFinal = finalPkgs.find((p) => p._id === control.packageId);
  const ctrlShipFinal = finalShips.find((s) => s.packageId === control.packageId);
  const ctrlSticker = (snapFinal.collections.bagStickers ?? []).find((s) => s.code === control.bagCode);
  const ctrlExtIdx = finalIndices.find((i) => i._id === `douyin_online:${control.externalOrderId}`);
  assert(ctrlOrdFinal && ctrlOrdFinal.externalOrderId === control.externalOrderId && ctrlOrdFinal.status === "fulfilled" && Number(ctrlOrdFinal.totalPaidFen) === 5800, "control final: expected fulfilled order (5800)");
  assert.equal(ctrlOrdFinal.skuCode, "TZ-SASA-01", `control final: order.skuCode mismatch (${String(ctrlOrdFinal.skuCode)})`);
  assert(typeof ctrlOrdFinal.qty === "number" && Number.isSafeInteger(ctrlOrdFinal.qty) && ctrlOrdFinal.qty === 1, `control final: order.qty must be 1, got ${String(ctrlOrdFinal.qty)}`);
  assert(ctrlPkgFinal && ctrlPkgFinal.status === "settled" && ctrlPkgFinal.settledBatchId === batchId, "control final: expected settled pkg in batch");
  const ctrlPkgItem = readSinglePackageItemSkuQty(ctrlPkgFinal, "control final pkg");
  assert.equal(ctrlPkgItem.skuCode, ctrlOrdFinal.skuCode, "control final: pkg skuCode mismatch");
  assert.equal(ctrlPkgItem.qty, ctrlOrdFinal.qty, "control final: pkg qty mismatch");
  assert.deepEqual(ctrlPkgFinal.orderIds, [control.orderId], "control final: pkg.orderIds mismatch");
  assert.deepEqual(ctrlPkgFinal.externalOrderIds, [control.externalOrderId], "control final: pkg.externalOrderIds mismatch");
  assert.equal(ctrlPkgFinal.assignedWeaverId, control.fulfillWeaverId, "control final: assignedWeaverId mismatch");
  assert(ctrlExtIdx && ctrlExtIdx.orderId === control.orderId && ctrlExtIdx.packageId === control.packageId && ctrlExtIdx.indexPurpose !== "resale_dedup", "control final: externalOrderIndex mismatch");
  assert(
    ctrlSticker && ctrlSticker.status === "bound" && ctrlSticker.boundPackageId === control.packageId && ctrlSticker.weaverId === control.fulfillWeaverId,
    "control final: expected bound bagSticker",
  );
  assert(ctrlShipFinal && ctrlShipFinal.trackingNo === control.trackingNo, "control final: trackingNo mismatch");
  const ctrlLabelVerifiedAt = requirePositiveEpochMs(ctrlShipFinal.labelVerifiedAt, "control final: ship.labelVerifiedAt");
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
  const ctrlAccrueFinal = assertLedgerPair(ctrlRelatedLedger, `accrue:${control.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, control.fulfillWeaverId, "cr", "control final");
  const ctrlPayEntry = assertLedgerPair(ctrlRelatedLedger, `payout:${batchId}:${control.fulfillWeaverId}`, "LIAB_WEAVER_PAYABLE", "ASSET_BANK_CASH", 2800, control.fulfillWeaverId, "dr", "control final");
  assert.equal(ctrlAccrueFinal.eventType, "pkg_accrue", "control final: accrue eventType mismatch");
  assert.equal(ctrlAccrueFinal.bizId, control.packageId, "control final: accrue bizId mismatch");
  assert.equal(ctrlPayEntry.eventType, "payout", "control final: payout eventType mismatch");
  assert.equal(ctrlPayEntry.settlementBatchId, batchId, "control final: payout settlementBatchId mismatch");
  assert.equal(ctrlPayEntry.bizId, batchId, "control final: payout bizId mismatch");
  assert.equal(ctrlPayEntry.payeeId, control.fulfillWeaverId, "control final: payout payeeId mismatch");
  const ctrlPickedUpAt = requirePositiveEpochMs(ctrlShipFinal.pickedUpAt, "control final: ship.pickedUpAt");
  assert(ctrlPickedUpAt > ctrlLabelVerifiedAt, `control final: ship.pickedUpAt (${ctrlPickedUpAt}) must be > labelVerifiedAt (${ctrlLabelVerifiedAt})`);
  assert(externalSignMs > ctrlPickedUpAt, `control final: externalSignMs (${externalSignMs}) must be > ship.pickedUpAt (${ctrlPickedUpAt})`);
  const ctrlSettleEligibleAt = requirePositiveEpochMs(ctrlPkgFinal.settleEligibleAt, "control final: pkg.settleEligibleAt");
  assert.equal(ctrlSettleEligibleAt, externalSignMs + CRAFT_D7_MS, "control final: settleEligibleAt must equal externalSignMs + 7d");
  const ctrlAccrueFinalAt = requirePositiveEpochMs(ctrlAccrueFinal.createdAt, `control final: accrue:${control.packageId}.createdAt`);
  assert(
    ctrlAccrueFinalAt >= ctrlSettleEligibleAt,
    `control final: D+7 violation — accrue:${control.packageId}.createdAt (${ctrlAccrueFinalAt}) < settleEligibleAt (${ctrlSettleEligibleAt})`,
  );
  assert.deepEqual(ctrlAccrueFinal, ctrlAccrue07, "control accrue entry must remain immutable from step07 to final");

  const ctrlAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === control.fulfillWeaverId);
  assert(ctrlAcc, "control final: missing weaverAccount");
  assert.equal(Number(ctrlAcc.payableBalanceFen), 0, "control final: payableBalanceFen must be 0");
  assert.equal(Number(ctrlAcc.yarnPoolBalanceFen), 400, "control final: yarnPoolBalanceFen must be 400");
  assert.equal(Number(ctrlAcc.prepaidYarnBalanceFen ?? 0), 0, "control final: prepaidYarnBalanceFen must be 0");

  const allBatches = snapFinal.collections.settlementBatches ?? [];
  const otherPaidBatches = allBatches.filter(
    (b) =>
      b._id !== batchId &&
      b.status !== "voided" &&
      Array.isArray(b.items) &&
      (b.items as Array<Record<string, unknown>>).some(
        (it) => it.weaverId === control.fulfillWeaverId || it.weaverId === ret.fulfillWeaverId || it.weaverId === returnedWeaverId,
      ),
  );
  assert.equal(otherPaidBatches.length, 0, `Unexpected duplicate settlement batch(es) referencing test weavers: ${otherPaidBatches.map((b) => String(b._id)).join(",")}`);
  const matchingBatches = allBatches.filter((b) => b._id === batchId);
  assert.equal(matchingBatches.length, 1, `Expected exactly 1 settlement batch with _id=${batchId}, got ${matchingBatches.length}`);
  const batchDoc = matchingBatches[0]!;
  assert(batchDoc.status === "paid", `Paid settlement batch ${batchId} missing`);
  const batchCreatedAt = requirePositiveEpochMs(batchDoc.createdAt, "final: batch.createdAt");
  const batchPaidAt = requirePositiveEpochMs(batchDoc.paidAt, "final: batch.paidAt");
  assert.equal(Number(batchDoc.totalAmountFen), 11600, `Expected batch totalAmountFen=11600, got ${String(batchDoc.totalAmountFen)}`);
  const batchItems = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  assert.equal(batchItems.length, 3, `Expected exactly 3 batch items (seed returned + control paid + returnResale paid), got ${batchItems.length}`);
  const seedItem = batchItems.find((i) => i.weaverId === returnedWeaverId);
  const ctrlItem = batchItems.find((i) => i.weaverId === control.fulfillWeaverId);
  const retItem = batchItems.find((i) => i.weaverId === ret.fulfillWeaverId);
  assert(seedItem && seedItem.status === "failed" && Number(seedItem.amountFen) === returnedRetainedFen, "seed batch item mismatch");
  const seedPkgIds = Array.isArray(seedItem.packageIds) ? (seedItem.packageIds as string[]) : [];
  assert(seedPkgIds.length > 0, "seed batch item must have >= 1 packageId");
  for (const spid of seedPkgIds) {
    const spkg = finalPkgs.find((p) => p._id === spid);
    assert(spkg && spkg.status === "settled_ready" && spkg.settledBatchId === undefined, `seed returned package ${spid} must stay settled_ready without settledBatchId`);
  }
  assert(ctrlItem && ctrlItem.status === "paid" && Number(ctrlItem.amountFen) === 2800, "control batch item mismatch");
  assert.deepEqual(ctrlItem.packageIds, [control.packageId], "control batch item packageIds mismatch");
  const ctrlItemPaidAt = requirePositiveEpochMs(ctrlItem.paidAt, "control batch item paidAt");
  const ctrlPayAt = requirePositiveEpochMs(ctrlPayEntry.createdAt, "control payout ledger createdAt");
  assert.equal(ctrlItemPaidAt, batchPaidAt, "control batch item paidAt must equal batch.paidAt");
  assert.equal(ctrlPayAt, ctrlItemPaidAt, "control payout ledger createdAt must match batch item paidAt");
  assert(batchCreatedAt >= ctrlAccrueFinalAt, "settlement batch must be created at or after control accrue.createdAt");
  assert(ctrlPayAt > ctrlAccrueFinalAt, "control payout must occur after control accrue");
  assert(retItem && retItem.status === "paid" && Number(retItem.amountFen) === 2800, "returnResale batch item mismatch");
  assert.equal(retItem.weaverId, retPkgFinal.assignedWeaverId, "returnResale batch item weaverId must match package assignedWeaverId");
  assert.deepEqual(retItem.packageIds, [], "returnResale batch item packageIds must be []");
  const retItemPaidAt = requirePositiveEpochMs(retItem.paidAt, "returnResale batch item paidAt");
  const retPayAt = requirePositiveEpochMs(retPayEntry.createdAt, "returnResale payout ledger createdAt");
  assert.equal(retItemPaidAt, batchPaidAt, "returnResale batch item paidAt must equal batch.paidAt");
  assert.equal(retPayAt, retItemPaidAt, "returnResale payout ledger createdAt must match batch item paidAt");
  assert(batchCreatedAt > balCreatedAt, "settlement batch must be created after return_resale_balance");
  assert(resoldAt <= batchPaidAt, "refund.resoldAt must be <= batch.paidAt");
  assert(batchCreatedAt >= resoldAt, "settlement batch must be created at or after refund.resoldAt");
  assert.equal(
    balCreatedAt,
    resoldAt,
    `return_resale_balance createdAt (${balCreatedAt}) must equal refund.resoldAt (${resoldAt})`,
  );
  assert(retPayAt > batchCreatedAt, "returnResale payout must occur after batch.createdAt");
  checksPassed.push("p1_04_control_and_batch_settlement_verified");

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
  const retSeedAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === returnedWeaverId);
  assert(retSeedAcc && Number(retSeedAcc.payableBalanceFen) === returnedRetainedFen, "Returned seed weaver balance mismatch");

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
      orderPaidFen: 11600,
      yarnAccrualFen: 800,
      freightNetFen: 700,
      craftFeeFen: 5600,
      settledPaidFen: 5600,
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
