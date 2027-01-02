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

interface ParsedReviewMedia {
  photoPair: [string, string];
  imageHashes: string[];
  createdAt: number;
  decidedAt: number;
}

const QC_ALERT_TICKET_PREFIXES = ["tkt_qc_dup_", "tkt_qc_sla_", "tkt_watch_qc_needs_admin_"] as const;
const OPEN_TICKET_STATUSES = new Set(["open", "in_progress", "processing"]);
const APPROVED_REVIEW_VERDICTS = new Set(["pass", "exquisite"]);
const ALLOWED_TWIN_CARRIERS = new Set(["yunda", "zhongtong"]);
const BLIND_REVIEWER_ID = "revacc_rev_01";
const CRAFT_D7_MS = 7 * 86_400_000;

function requirePositiveEpochMs(value: unknown, label: string): number {
  assert(typeof value === "number" && Number.isSafeInteger(value) && value > 0, `${label} must be a positive safe-integer epoch timestamp, got ${String(value)}`);
  return value;
}

function assertExactSafeInt(value: unknown, expected: number, label: string): void {
  assert(typeof value === "number" && Number.isSafeInteger(value) && value === expected, `${label}: expected integer ${expected}, got ${JSON.stringify(value)}`);
}

function requireStrictTrimmedString(value: unknown, label: string): string {
  assert(typeof value === "string", `${label} must be a string`);
  const trimmed = value.trim();
  assert(trimmed.length > 0 && trimmed === value, `${label} must be a non-empty trimmed string`);
  return value;
}

function requireStrictStringArray(value: unknown, label: string): string[] {
  assert(Array.isArray(value), `${label} must be an array`);
  return value.map((item, idx) => requireStrictTrimmedString(item, `${label}[${idx}]`));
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
  if (requireReworkReview) assert(reworkReviewId && reworkReviewId !== initialReviewId, `${label}: missing distinct reworkReviewId`);
  return { externalOrderId, orderId, packageId, fulfillWeaverId, initialReviewId, ...(reworkReviewId ? { reworkReviewId } : {}), bagCode, trackingNo };
}

function collectReviewStringsLoose(v: unknown): string[] {
  return Array.isArray(v) ? v.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean) : [];
}

function getReviewSlotMedia(rev: Record<string, unknown>): string[] {
  const slots = isRecord(rev.photoSlots) ? rev.photoSlots : null;
  return slots ? [slots.frontOnScaleCard, slots.sidePlumpness].map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean) : [];
}

function assertDisjointStrings(a: readonly string[], b: readonly string[], label: string): void {
  const setA = new Set(a);
  for (const item of b) assert(!setA.has(item), `${label}: expected disjoint sets, found shared item "${item}"`);
}

function assertReviewOwnershipAndMedia(rev: Record<string, unknown>, branch: ReworkBranchRef, label: string): ParsedReviewMedia {
  assert.equal(rev.scene, "shipment_qc", `${label}: photoReview.scene must be shipment_qc, got ${String(rev.scene)}`);
  assert.equal(rev.targetId, branch.packageId, `${label}: photoReview.targetId mismatch`);
  assert.equal(rev.weaverId, branch.fulfillWeaverId, `${label}: photoReview.weaverId mismatch (expected ${branch.fulfillWeaverId}, got ${String(rev.weaverId)})`);

  assert(isRecord(rev.photoSlots), `${label}: photoReview missing photoSlots object`);
  const front = requireStrictTrimmedString(rev.photoSlots.frontOnScaleCard, `${label}: photoSlots.frontOnScaleCard`);
  const side = requireStrictTrimmedString(rev.photoSlots.sidePlumpness, `${label}: photoSlots.sidePlumpness`);
  assert.notEqual(front, side, `${label}: photoSlots frontOnScaleCard and sidePlumpness must be distinct`);

  const photoFileIds = requireStrictStringArray(rev.photoFileIds, `${label}: photoFileIds`);
  assert.equal(photoFileIds.length, 2, `${label}: photoFileIds must have exactly 2 entries, got ${photoFileIds.length}`);
  assert.deepEqual(photoFileIds, [front, side], `${label}: photoSlots [frontOnScaleCard, sidePlumpness] must exactly match photoFileIds`);

  const imageHashes = requireStrictStringArray(rev.imageHashes, `${label}: imageHashes`);
  assert(imageHashes.length >= 2, `${label}: photoReview requires >= 2 non-empty imageHashes`);
  assert.equal(new Set(imageHashes).size, imageHashes.length, `${label}: photoReview imageHashes must be distinct within a single submission`);

  const createdAt = requirePositiveEpochMs(rev.createdAt, `${label}: photoReview.createdAt`);
  const decidedAt = requirePositiveEpochMs(rev.decidedAt, `${label}: photoReview.decidedAt`);
  assert(decidedAt >= createdAt, `${label}: photoReview.decidedAt (${decidedAt}) must be >= createdAt (${createdAt})`);
  return { photoPair: [front, side], imageHashes, createdAt, decidedAt };
}

function assertPhotosDisjointFromOthers(rev: Record<string, unknown>, media: ParsedReviewMedia, others: ReadonlyArray<Record<string, unknown>>, label: string): void {
  for (const other of others) {
    if (other._id === rev._id) continue;
    const otherId = String(other._id ?? "unknown");
    assertDisjointStrings(getReviewSlotMedia(other), media.photoPair, `${label} vs ${otherId} photoSlots`);
    assertDisjointStrings(collectReviewStringsLoose(other.photoFileIds), media.photoPair, `${label} vs ${otherId} photoSlots/photoFileIds`);
    assertDisjointStrings(collectReviewStringsLoose(other.imageHashes), media.imageHashes, `${label} vs ${otherId} imageHashes`);
  }
}

function assertBlindDecision(
  allDecisions: ReadonlyArray<Record<string, unknown>>,
  rev: Record<string, unknown>,
  mode: "approved" | "reject",
  label: string,
): void {
  const decs = allDecisions.filter((d) => d.reviewId === rev._id);
  assert.equal(decs.length, 1, `${label}: expected 1 reviewDecision, got ${decs.length}`);
  assert.equal(decs[0]?.reviewerId, BLIND_REVIEWER_ID, `${label}: decision reviewerId mismatch: ${String(decs[0]?.reviewerId)}`);
  if (mode === "reject") {
    assert.equal(decs[0]?.verdict, "reject", `${label}: decision verdict must be reject`);
  } else {
    assert(APPROVED_REVIEW_VERDICTS.has(String(decs[0]?.verdict ?? "")), `${label}: decision verdict must be pass or exquisite, got ${String(decs[0]?.verdict)}`);
    if (rev.verdict !== undefined) assert.equal(decs[0]?.verdict, rev.verdict, `${label}: decision verdict must match photoReview.verdict`);
  }
}

function assertBlindReviewerEligible(
  snap: PersistedDbSnapshot,
  branchWeaverIds: ReadonlySet<string>,
  reviews: ReadonlyArray<Record<string, unknown>>,
): void {
  assert(!branchWeaverIds.has(BLIND_REVIEWER_ID), `Blind reviewer ${BLIND_REVIEWER_ID} cannot be a branch weaver`);
  const allReviewers = (snap.collections.reviewers ?? []).filter(isRecord);
  const exact = allReviewers.filter((r) => r._id === BLIND_REVIEWER_ID);
  assert.equal(exact.length, 1, `Expected 1 active reviewer account ${BLIND_REVIEWER_ID}, got ${exact.length}`);
  assert.equal(exact[0]!.status, "active", `Reviewer ${BLIND_REVIEWER_ID} must be active, got ${String(exact[0]!.status)}`);
  for (const r of allReviewers.filter((doc) => doc._id === BLIND_REVIEWER_ID || doc.username === BLIND_REVIEWER_ID)) {
    const bound = typeof r.boundUserId === "string" ? r.boundUserId.trim() : "";
    assert(!branchWeaverIds.has(bound), `Self-review forbidden: reviewer ${BLIND_REVIEWER_ID} boundUserId=${bound}`);
  }
  for (const rev of reviews) {
    if (rev.claimedBy === undefined || rev.claimedBy === null) continue;
    const claimedBy = String(rev.claimedBy).trim();
    assert(!branchWeaverIds.has(claimedBy), `Self-review forbidden: photoReview ${String(rev._id)} claimedBy=${claimedBy}`);
    for (const r of allReviewers.filter((doc) => doc._id === claimedBy || doc.username === claimedBy)) {
      const bound = typeof r.boundUserId === "string" ? r.boundUserId.trim() : "";
      assert(!branchWeaverIds.has(bound), `Self-review forbidden: claimedBy reviewer ${claimedBy} boundUserId=${bound}`);
    }
  }
}

function assertAdminArbitrationAudit(params: {
  snap: PersistedDbSnapshot;
  dupRev1: Record<string, unknown>;
  dupRev1CreatedAt: number;
  dupRev1DecidedAt: number;
  dupRev2CreatedAt: number;
  branchWeaverIds: ReadonlySet<string>;
}): void {
  const { snap, dupRev1, dupRev1CreatedAt, dupRev1DecidedAt, dupRev2CreatedAt, branchWeaverIds } = params;
  const dup1Decider = typeof dupRev1.finalDecisionBy === "string" ? dupRev1.finalDecisionBy.trim() : "";
  assert(
    dup1Decider.length > 0 && !dup1Decider.startsWith("rev_") && !dup1Decider.startsWith("revacc_") && !dup1Decider.startsWith("system_"),
    `duplicatePhotoBranch: rev1 must be arbitrated by admin operator (not reviewer or system_*), got "${dup1Decider}"`,
  );
  const disallowedAdminIds = new Set<string>(branchWeaverIds);
  for (const acc of (snap.collections.weaverAccounts ?? []).filter(isRecord)) {
    if (typeof acc.userId === "string" && acc.userId.trim()) disallowedAdminIds.add(acc.userId.trim());
  }
  for (const u of (snap.collections.users ?? []).filter(isRecord)) {
    const uid = typeof u._id === "string" ? u._id.trim() : "";
    if (uid && (Boolean(u.weaverNo) || (Array.isArray(u.roles) && u.roles.includes("weaver")))) disallowedAdminIds.add(uid);
  }
  for (const r of (snap.collections.reviewers ?? []).filter(isRecord)) {
    for (const k of [r._id, r.username, r.boundUserId]) {
      if (typeof k === "string" && k.trim()) disallowedAdminIds.add(k.trim());
    }
  }
  assert(!disallowedAdminIds.has(dup1Decider), `duplicatePhotoBranch: rev1 finalDecisionBy ("${dup1Decider}") cannot be a weaver or blind reviewer account`);

  const dupRev1Id = String(dupRev1._id ?? "");
  const arbAudits = (snap.collections.auditLog ?? []).filter(isRecord).filter((a) => a.action === "arbitratePhotoReview" && a.targetId === dupRev1Id);
  assert.equal(arbAudits.length, 1, `duplicatePhotoBranch: expected exactly 1 auditLog(arbitratePhotoReview) for ${dupRev1Id}, got ${arbAudits.length}`);
  const arb = arbAudits[0]!;
  const arbActor = requireStrictTrimmedString(arb.actorUserId, "duplicatePhotoBranch: arbitratePhotoReview.actorUserId");
  assert.equal(arbActor, dup1Decider, `duplicatePhotoBranch: arbitratePhotoReview audit actorUserId ("${arbActor}") must match rev1.finalDecisionBy ("${dup1Decider}")`);
  const arbSummary = String(arb.summary ?? "");
  assert(
    arbSummary.includes(dupRev1Id) && arbSummary.includes("-> rejected") && !arbSummary.toLowerCase().includes("approved"),
    `duplicatePhotoBranch: arbitratePhotoReview audit summary must prove rejection of ${dupRev1Id}, got "${arbSummary}"`,
  );
  const arbCreatedAt = requirePositiveEpochMs(arb.createdAt, "duplicatePhotoBranch: arbitratePhotoReview.createdAt");
  assert(
    arbCreatedAt >= dupRev1CreatedAt && arbCreatedAt <= dupRev2CreatedAt,
    `duplicatePhotoBranch: arbitratePhotoReview.createdAt (${arbCreatedAt}) must be within [${dupRev1CreatedAt}, ${dupRev2CreatedAt}]`,
  );
  assert.equal(arbCreatedAt, dupRev1DecidedAt, `duplicatePhotoBranch: arbitratePhotoReview.createdAt (${arbCreatedAt}) must match rev1.decidedAt (${dupRev1DecidedAt})`);
}

function assertNoStaleQcTodosInSnapshot(snap: PersistedDbSnapshot, branchPkgIds: ReadonlySet<string>, label: string): void {
  const openReviews = (snap.collections.photoReviews ?? []).filter((r) => r.status === "pending" || r.status === "needs_admin");
  assert.equal(openReviews.length, 0, `${label}: expected 0 pending/needs_admin photoReviews, got ${openReviews.length}`);
  const openQcTickets = (snap.collections.tickets ?? []).filter((t) => {
    const id = String(t._id ?? "");
    const related = String(t.relatedId ?? "");
    return (QC_ALERT_TICKET_PREFIXES.some((prefix) => id.startsWith(prefix)) || branchPkgIds.has(related)) && OPEN_TICKET_STATUSES.has(String(t.status ?? ""));
  });
  assert.equal(openQcTickets.length, 0, `${label}: expected 0 open/in_progress QC tickets, got ${openQcTickets.map((t) => `${String(t._id)}:${String(t.status)}`).join(", ")}`);
  const stuckPkgs = (snap.collections.orderPackages ?? []).filter(
    (p) => branchPkgIds.has(String(p._id ?? "")) && (p.status === "manual_hold" || p.status === "photo_review" || p.status === "awaiting_seal"),
  );
  assert.equal(stuckPkgs.length, 0, `${label}: expected 0 branch packages stuck in manual_hold/photo_review/awaiting_seal, got ${stuckPkgs.length}`);
}

function assertResolvedDuplicateTicketInSnapshot(snap: PersistedDbSnapshot, dupTicketId: string, label: string): void {
  const matches = (snap.collections.tickets ?? []).filter((t) => t._id === dupTicketId);
  assert.equal(matches.length, 1, `${label}: expected 1 duplicate alert ticket ${dupTicketId}, got ${matches.length}`);
  assert.equal(matches[0]!.status, "resolved", `${label}: ${dupTicketId} must be resolved, got ${String(matches[0]!.status)}`);
}

function assertSnapshotQcConsistentWithFinal(params: {
  snap: PersistedDbSnapshot;
  snapFinal: PersistedDbSnapshot;
  branchPkgIdSet: ReadonlySet<string>;
  branchReviewIdSet: ReadonlySet<string>;
  dupRev1Id: string;
  label: string;
  requireAuditLog: boolean;
}): void {
  const { snap, snapFinal, branchPkgIdSet, branchReviewIdSet, dupRev1Id, label, requireAuditLog } = params;
  const sortById = (rows: ReadonlyArray<Record<string, unknown>>) => [...rows].sort((a, b) => String(a._id ?? "").localeCompare(String(b._id ?? "")));
  assert.deepEqual(
    sortById((snap.collections.photoReviews ?? []).filter((r) => branchPkgIdSet.has(String(r.targetId ?? "")))),
    sortById((snapFinal.collections.photoReviews ?? []).filter((r) => branchPkgIdSet.has(String(r.targetId ?? "")))),
    `${label}: branch photoReviews diverge from final snapshot`,
  );
  if (requireAuditLog || Array.isArray(snap.collections.reviewDecisions)) {
    assert.deepEqual(
      sortById((snap.collections.reviewDecisions ?? []).filter((d) => branchReviewIdSet.has(String(d.reviewId ?? "")))),
      sortById((snapFinal.collections.reviewDecisions ?? []).filter((d) => branchReviewIdSet.has(String(d.reviewId ?? "")))),
      `${label}: branch reviewDecisions diverge from final snapshot`,
    );
  }
  if (requireAuditLog || Array.isArray(snap.collections.auditLog)) {
    assert.deepEqual(
      sortById((snap.collections.auditLog ?? []).filter((a) => a.action === "arbitratePhotoReview" && a.targetId === dupRev1Id)),
      sortById((snapFinal.collections.auditLog ?? []).filter((a) => a.action === "arbitratePhotoReview" && a.targetId === dupRev1Id)),
      `${label}: arbitratePhotoReview audit diverges from final snapshot`,
    );
  }
}

function assertTwinThreeOnlineBookings(twinChaos: Record<string, unknown>, branches: readonly [string, ReworkBranchRef][], snapFinal: PersistedDbSnapshot): void {
  const rawPosts = twinChaos.submittedOnlinePosts;
  assert(Array.isArray(rawPosts), "twin-chaos-state-final.json missing submittedOnlinePosts array");
  const posts = rawPosts.filter(isRecord);
  assert.equal(posts.length, rawPosts.length, "twin-chaos-state-final.json submittedOnlinePosts contains non-object entry");
  assert.equal(posts.length, 3, `twin-chaos-state-final.json: expected exactly 3 submittedOnlinePosts (1 per branch), got ${posts.length}`);
  const users = snapFinal.collections.users ?? [];
  for (const [label, br] of branches) {
    const hits = posts.filter((p) => Array.isArray(p.orderIds) && p.orderIds.map(String).includes(br.externalOrderId));
    assert.equal(hits.length, 1, `twin-chaos-state-final.json: expected 1 submittedOnlinePosts booking for ${label} (${br.externalOrderId}), got ${hits.length}`);
    const hit = hits[0]!;
    assert.deepEqual(requireStrictStringArray(hit.orderIds, `twin-chaos-state-final.json: ${label} orderIds`), [br.externalOrderId], `twin-chaos-state-final.json: ${label} orderIds mismatch`);
    assert.deepEqual(requireStrictStringArray(hit.trackingNos, `twin-chaos-state-final.json: ${label} trackingNos`), [br.trackingNo], `twin-chaos-state-final.json: ${label} trackingNos mismatch`);
    requirePositiveEpochMs(hit.ts, `twin-chaos-state-final.json: ${label} submittedOnlinePosts.ts`);
    const carrierCode = requireStrictTrimmedString(hit.carrierCode, `twin-chaos-state-final.json: ${label} carrierCode`);
    assert(ALLOWED_TWIN_CARRIERS.has(carrierCode), `twin-chaos-state-final.json: ${label} unexpected carrierCode "${carrierCode}"`);
    const addrUser = requireStrictTrimmedString(hit.addressUserName, `twin-chaos-state-final.json: ${label} addressUserName`);
    const expectedName = typeof users.find((u) => u._id === br.fulfillWeaverId)?.realName === "string"
      ? String(users.find((u) => u._id === br.fulfillWeaverId)?.realName).trim()
      : "";
    assert(expectedName.length > 0 && addrUser.includes(expectedName), `twin-chaos-state-final.json: ${label} addressUserName ("${addrUser}") must reference fulfilling weaver "${expectedName}"`);
  }
  assert(Array.isArray(twinChaos.cancelledTrackingNos), "twin-chaos-state-final.json missing cancelledTrackingNos array");
  assert.equal(twinChaos.cancelledTrackingNos.length, 0, `twin-chaos-state-final.json: expected 0 cancelledTrackingNos in P1-02, got ${JSON.stringify(twinChaos.cancelledTrackingNos)}`);
  assert(Array.isArray(twinChaos.auditLog) && twinChaos.auditLog.length > 0, "twin-chaos-state-final.json missing non-empty auditLog array");
  const twinAudits = twinChaos.auditLog.filter(isRecord);
  const cancelAudits = twinAudits.filter((a) => a.pathname === "/api/order/cancel_online_send_track_nos");
  assert.equal(cancelAudits.length, 0, `twin-chaos-state-final.json: expected 0 cancel_online_send_track_nos audits, got ${cancelAudits.length}`);
  const booked = twinAudits.filter((a) => a.pathname === "/api/order/create_online_send_track_nos_and_deliver_goods");
  assert.equal(booked.length, 3, `twin-chaos-state-final.json: expected 3 booked audits, got ${booked.length}`);
  for (const b of booked) {
    assert.equal(b.method, "POST", `twin-chaos-state-final.json: booked audit method must be POST, got ${String(b.method)}`);
    assertExactSafeInt(b.status, 200, "twin-chaos-state-final.json: booked audit status");
  }
  assert.deepEqual(new Set(booked.map((a) => String(a.note ?? ""))), new Set(branches.map(([, br]) => `booked=${br.trackingNo}`)), "twin-chaos-state-final.json: booked audit notes mismatch");
}

function isPackageCraftAccrualEntry(entry: Record<string, unknown>, pkgId: string): boolean {
  if (entry._id === `accrue:${pkgId}`) return true;
  if ((entry.eventType === "pkg_accrue" || entry.eventType === "craft_accrue") && entry.bizId === pkgId) return true;
  return entry.bizId === pkgId && Array.isArray(entry.lines) && entry.lines.some(
    (l) => isRecord(l) && (l.accountCode === "EXP_CRAFT_COST" || (l.accountCode === "LIAB_WEAVER_PAYABLE" && Number(l.creditFen ?? 0) > 0)),
  );
}

function isPrematurePayoutOrDisbursementEntry(entry: Record<string, unknown>): boolean {
  if (entry.eventType === "payout" || String(entry._id ?? "").startsWith("payout:")) return true;
  return Array.isArray(entry.lines) && entry.lines.some(
    (l) => isRecord(l) && ((l.accountCode === "ASSET_BANK_CASH" && Number(l.creditFen ?? 0) > 0) || (l.accountCode === "LIAB_WEAVER_PAYABLE" && Number(l.debitFen ?? 0) > 0)),
  );
}

function filterBranchLedgerEntries(entries: ReadonlyArray<Record<string, unknown>>, branch: ReworkBranchRef): Array<Record<string, unknown>> {
  return entries.filter(
    (e) => e.bizId === branch.packageId || e.payeeId === branch.fulfillWeaverId || (Array.isArray(e.lines) && e.lines.some((l) => isRecord(l) && l.subAccountId === branch.fulfillWeaverId)),
  );
}

function assertSingleFulfillmentAndLedger(params: {
  branch: ReworkBranchRef;
  label: string;
  snapFinal: PersistedDbSnapshot;
  batchId: string;
  batchCreatedAt: number;
  batchPaidAt: number;
  finalReviewDecidedAt: number;
  externalSignMs: number;
  reconcileNowMs: number;
}): { orderPaidFen: number; yarnFen: number; freightFen: number; craftFen: number; accrueCreatedAt: number } {
  const { branch, label, snapFinal, batchId, batchCreatedAt, batchPaidAt, finalReviewDecidedAt, externalSignMs, reconcileNowMs } = params;
  const orders = (snapFinal.collections.orders ?? []).filter((o) => o.externalOrderId === branch.externalOrderId);
  assert.equal(orders.length, 1, `${label}: expected 1 order for ${branch.externalOrderId}, got ${orders.length}`);
  const orderDoc = orders[0];
  assert(orderDoc && orderDoc._id === branch.orderId, `${label}: orderId mismatch`);
  assertExactSafeInt(orderDoc.totalPaidFen, 5800, `${label}: order.totalPaidFen`);

  const pkgs = (snapFinal.collections.orderPackages ?? []).filter((p) => Array.isArray(p.externalOrderIds) && p.externalOrderIds.includes(branch.externalOrderId));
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
  const labelVerifiedAt = requirePositiveEpochMs(shipDoc.labelVerifiedAt, `${label}: shipment.labelVerifiedAt`);
  assert(labelVerifiedAt >= finalReviewDecidedAt && labelVerifiedAt <= externalSignMs, `${label}: shipment.labelVerifiedAt (${labelVerifiedAt}) must be within [${finalReviewDecidedAt}, ${externalSignMs}]`);
  assertExactSafeInt(shipDoc.shippingCostFen, 350, `${label}: shipment.shippingCostFen`);

  assertExternalSignBackPropagated({ pkgDoc, shipDoc, orderDoc, auditLog: snapFinal.collections.auditLog ?? [], externalSignMs, reconcileNowMs, pkgId: branch.packageId, allowedPackageStatuses: ["settled"] });

  const ledgerEntries = snapFinal.collections.ledgerEntries ?? [];
  assertFreightReconciliationDelta({ externalNetFreightFen: 350, shipmentShippingCostFen: 350, ledgerEntries, pkgId: branch.packageId });
  const targetLedger = filterBranchLedgerEntries(ledgerEntries, branch);
  assert.equal(targetLedger.length, 4, `${label}: expected exactly 4 ledger entries, got ${targetLedger.length}`);

  assertLedgerPair(targetLedger, `accrue_yarn:${branch.packageId}`, "EXP_MATERIAL_COST", "LIAB_YARN_POOL", 400, branch.fulfillWeaverId, "cr", label);
  assertLedgerPair(targetLedger, `ship_fee:${branch.packageId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350, undefined, undefined, label);
  const accrueEntry = assertLedgerPair(targetLedger, `accrue:${branch.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, branch.fulfillWeaverId, "cr", label);
  const expectedSettleEligibleAt = externalSignMs + CRAFT_D7_MS;
  const accrueCreatedAt = requirePositiveEpochMs(accrueEntry.createdAt, `${label}: final accrue:${branch.packageId}.createdAt`);
  assert(accrueCreatedAt >= expectedSettleEligibleAt, `${label}: final accrue:${branch.packageId}.createdAt (${accrueCreatedAt}) must be >= D+7 settleEligibleAt (${expectedSettleEligibleAt})`);
  assert(batchCreatedAt >= accrueCreatedAt, `${label}: settlementBatch.createdAt (${batchCreatedAt}) must be >= accrue:${branch.packageId}.createdAt (${accrueCreatedAt})`);
  const payoutEntry = assertLedgerPair(targetLedger, `payout:${batchId}:${branch.fulfillWeaverId}`, "LIAB_WEAVER_PAYABLE", "ASSET_BANK_CASH", 2800, branch.fulfillWeaverId, "dr", label);
  const payoutCreatedAt = requirePositiveEpochMs(payoutEntry.createdAt, `${label}: final payout.createdAt`);
  assert(payoutCreatedAt >= batchCreatedAt && payoutCreatedAt <= batchPaidAt, `${label}: final payout.createdAt (${payoutCreatedAt}) must be within [${batchCreatedAt}, ${batchPaidAt}]`);

  const accMatches = (snapFinal.collections.weaverAccounts ?? []).filter((a) => a.userId === branch.fulfillWeaverId);
  assert.equal(accMatches.length, 1, `${label}: expected 1 weaverAccount for ${branch.fulfillWeaverId}, got ${accMatches.length}`);
  assertExactSafeInt(accMatches[0]!.payableBalanceFen, 0, `${label}: final payableBalanceFen`);
  assertExactSafeInt(accMatches[0]!.yarnPoolBalanceFen, 400, `${label}: final yarnPoolBalanceFen`);
  const userDoc = (snapFinal.collections.users ?? []).find((u) => u._id === branch.fulfillWeaverId);
  assert(userDoc, `${label}: missing userDoc for ${branch.fulfillWeaverId}`);
  assertExactSafeInt(userDoc.completedOrderCount, 1, `${label}: completedOrderCount`);
  return { orderPaidFen: 5800, yarnFen: 400, freightFen: 350, craftFen: 2800, accrueCreatedAt };
}

function assertStep09D7AccrualSnapshot(params: {
  step09Path: string;
  snapStep09: PersistedDbSnapshot;
  snapFinal: PersistedDbSnapshot;
  labeledBranches: readonly [string, ReworkBranchRef][];
  branchPkgIdSet: ReadonlySet<string>;
  branchReviewIdSet: ReadonlySet<string>;
  dupRev1Id: string;
  dupTicketId: string;
  externalSignMs: number;
  finalAccrueCreatedAtByPkg: ReadonlyMap<string, number>;
  returnedWeaverId: string;
  returnedRetainedFen: number;
  seedPkgIds: readonly string[];
}): void {
  const { step09Path, snapStep09, snapFinal, labeledBranches, branchPkgIdSet, branchReviewIdSet, dupRev1Id, dupTicketId, externalSignMs, finalAccrueCreatedAtByPkg, returnedWeaverId, returnedRetainedFen, seedPkgIds } = params;
  const expectedSettleEligibleAt = externalSignMs + CRAFT_D7_MS;

  assertNoStaleQcTodosInSnapshot(snapStep09, branchPkgIdSet, "step09_d7_accrued_todos");
  assertResolvedDuplicateTicketInSnapshot(snapStep09, dupTicketId, "step09_d7_accrued");
  assertSnapshotQcConsistentWithFinal({ snap: snapStep09, snapFinal, branchPkgIdSet, branchReviewIdSet, dupRev1Id, label: "step09", requireAuditLog: true });

  assert.equal((snapStep09.collections.settlementBatches ?? []).length, 0, "step09: expected 0 settlementBatches before Day 14 payout");
  const step09Entries = (snapStep09.collections.ledgerEntries ?? []).filter(isRecord);
  const prematurePayouts = step09Entries.filter(isPrematurePayoutOrDisbursementEntry);
  assert.equal(prematurePayouts.length, 0, `step09: expected 0 payout/disbursement ledger entries before Step 10, got ${prematurePayouts.length}`);

  for (const [label, br] of labeledBranches) {
    const tag = `step09:${label}`;
    const orders = (snapStep09.collections.orders ?? []).filter((o) => o.externalOrderId === br.externalOrderId);
    assert.equal(orders.length, 1, `${tag}: expected 1 order for ${br.externalOrderId}, got ${orders.length}`);
    assert.equal(orders[0]!._id, br.orderId, `${tag}: orderId mismatch`);
    assert.equal(orders[0]!.status, "fulfilled", `${tag}: order.status must be fulfilled, got ${String(orders[0]!.status)}`);
    assertExactSafeInt(orders[0]!.totalPaidFen, 5800, `${tag}: order.totalPaidFen`);

    const pkgs = (snapStep09.collections.orderPackages ?? []).filter((p) => p._id === br.packageId);
    assert.equal(pkgs.length, 1, `${tag}: expected 1 package ${br.packageId}, got ${pkgs.length}`);
    const pkg = pkgs[0]!;
    assert.equal(pkg.status, "settled_ready", `${tag}: ${br.packageId} must be settled_ready, got ${String(pkg.status)}`);
    assert.equal(pkg.assignedWeaverId, br.fulfillWeaverId, `${tag}: assignedWeaverId mismatch`);
    assert.equal(pkg.signedAt, externalSignMs, `${tag}: signedAt must equal externalSignMs (${externalSignMs})`);
    assert.equal(pkg.settleEligibleAt, expectedSettleEligibleAt, `${tag}: settleEligibleAt must equal D+7 (${expectedSettleEligibleAt})`);
    assert.equal(pkg.settledBatchId, undefined, `${tag}: settledBatchId must remain undefined before Step 10`);

    const ships = (snapStep09.collections.shipments ?? []).filter((s) => s.packageId === br.packageId);
    assert.equal(ships.length, 1, `${tag}: expected 1 shipment for ${br.packageId}, got ${ships.length}`);
    assert.equal(ships[0]!.trackingNo, br.trackingNo, `${tag}: shipment.trackingNo mismatch`);
    assert.equal(ships[0]!.status, "signed", `${tag}: shipment.status must be signed, got ${String(ships[0]!.status)}`);
    assertExactSafeInt(ships[0]!.shippingCostFen, 350, `${tag}: shipment.shippingCostFen`);
    requirePositiveEpochMs(ships[0]!.labelVerifiedAt, `${tag}: shipment.labelVerifiedAt`);

    const accMatches = (snapStep09.collections.weaverAccounts ?? []).filter((a) => a.userId === br.fulfillWeaverId);
    assert.equal(accMatches.length, 1, `${tag}: expected 1 weaverAccount for ${br.fulfillWeaverId}, got ${accMatches.length}`);
    assertExactSafeInt(accMatches[0]!.payableBalanceFen, 2800, `${tag}: payableBalanceFen`);
    assertExactSafeInt(accMatches[0]!.yarnPoolBalanceFen, 400, `${tag}: yarnPoolBalanceFen`);

    const branchStep09Ledger = filterBranchLedgerEntries(step09Entries, br);
    assert.equal(branchStep09Ledger.length, 3, `${tag}: expected exactly 3 ledger entries in Step 9, got ${branchStep09Ledger.length}`);
    assert.equal(branchStep09Ledger.filter((e) => isPackageCraftAccrualEntry(e, br.packageId)).length, 1, `${tag}: expected exactly 1 craft accrual entry for ${br.packageId}`);
    assertLedgerPair(branchStep09Ledger, `accrue_yarn:${br.packageId}`, "EXP_MATERIAL_COST", "LIAB_YARN_POOL", 400, br.fulfillWeaverId, "cr", tag);
    assertLedgerPair(branchStep09Ledger, `ship_fee:${br.packageId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350, undefined, undefined, tag);
    const step09Accrue = assertLedgerPair(branchStep09Ledger, `accrue:${br.packageId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, br.fulfillWeaverId, "cr", tag);
    const step09AccrueCreatedAt = requirePositiveEpochMs(step09Accrue.createdAt, `${tag}: accrue:${br.packageId}.createdAt`);
    assert(step09AccrueCreatedAt >= expectedSettleEligibleAt, `${tag}: accrue:${br.packageId}.createdAt (${step09AccrueCreatedAt}) must be >= D+7 settleEligibleAt (${expectedSettleEligibleAt})`);
    assert.equal(step09AccrueCreatedAt, finalAccrueCreatedAtByPkg.get(br.packageId), `${tag}: accrue:${br.packageId}.createdAt must match final snapshot`);
  }

  for (const pid of seedPkgIds) {
    const seedPkg = (snapStep09.collections.orderPackages ?? []).find((p) => p._id === pid);
    assert(seedPkg, `step09: returned seed package ${pid} missing`);
    assert.equal(seedPkg.assignedWeaverId, returnedWeaverId, `step09: returned seed package ${pid} assignedWeaverId mismatch`);
    assert.equal(seedPkg.status, "settled_ready", `step09: returned seed package ${pid} must stay settled_ready`);
    assert.equal(seedPkg.settledBatchId, undefined, `step09: returned seed package ${pid} settledBatchId must remain undefined`);
  }
  const step09RetAcc = (snapStep09.collections.weaverAccounts ?? []).find((a) => a.userId === returnedWeaverId);
  assert(step09RetAcc, `step09: missing weaverAccount for returned weaver ${returnedWeaverId}`);
  assertExactSafeInt(step09RetAcc.payableBalanceFen, returnedRetainedFen, "step09: returned weaver payableBalanceFen");

  const step09LedgerAudit = verifyPersistedDoubleEntryLedger(step09Path);
  assert.equal(step09LedgerAudit.unbalancedEntryIds.length, 0, `step09: unbalanced ledger entries: ${JSON.stringify(step09LedgerAudit.unbalancedEntryIds)}`);
  assert.equal(step09LedgerAudit.accountDrifts.length, 0, `step09: account drifts: ${JSON.stringify(step09LedgerAudit.accountDrifts)}`);
  assert.equal(step09LedgerAudit.negativeWalletCount, 0, "step09: negative wallet detected");
  assert.equal(step09LedgerAudit.totalDebitFen, step09LedgerAudit.totalCreditFen, "step09: ledger debit != credit");
}

export function validateP1ReworkArtifacts(params: { runDir: string; summary: Record<string, unknown> }): P1ReworkValidationResult {
  const { runDir, summary } = params;
  const checksPassed: string[] = [];

  const finalDbPath = path.join(runDir, "db-snapshot-final.json");
  const step06TodosPath = path.join(runDir, "db-snapshot-step06-post-ship-todos.json");
  const step09Path = path.join(runDir, "db-snapshot-step09-d7-accrued.json");
  const step10DbPath = path.join(runDir, "db-snapshot-step10-unsign-control.json");
  const twinChaosPath = path.join(runDir, "twin-chaos-state-final.json");
  const redactedCsvPath = path.join(runDir, "bank-payout-redacted.csv");
  const bankControlsPath = path.join(runDir, "bank-receipt-controls.json");
  const bankReceiptPath = path.join(runDir, "bank-return-receipt-redacted.json");
  const mpConsolePath = path.join(runDir, "mp-console.log");
  const cardShotPath = path.join(runDir, "08a-step03-reviewer-card.jpg");
  const frontPreviewPath = path.join(runDir, "08b-step03-preview-front.jpg");
  const sidePreviewPath = path.join(runDir, "08c-step03-preview-side.jpg");
  for (const reqFile of [finalDbPath, step06TodosPath, step09Path, step10DbPath, twinChaosPath, redactedCsvPath, bankControlsPath, bankReceiptPath, mpConsolePath, cardShotPath, frontPreviewPath, sidePreviewPath]) {
    assert(fs.existsSync(reqFile), `Missing required P1-02 artifact: ${path.basename(reqFile)}`);
  }

  const snapFinal = readJsonObject(finalDbPath) as unknown as PersistedDbSnapshot;
  const snapStep06Todos = readJsonObject(step06TodosPath) as unknown as PersistedDbSnapshot;
  const snapStep09 = readJsonObject(step09Path) as unknown as PersistedDbSnapshot;
  const snapStep10Ctrl = readJsonObject(step10DbPath) as unknown as PersistedDbSnapshot;
  const twinChaos = readJsonObject(twinChaosPath);
  const bankControlsDoc = readJsonObject(bankControlsPath);
  const bankReceiptDoc = readJsonObject(bankReceiptPath);

  const branches = isRecord(summary.branches) ? summary.branches : null;
  assert(branches, "summary.json missing branches object");
  const control = parseReworkBranchRef(branches.control, "branches.control", false);
  const reworkBranch = parseReworkBranchRef(branches.rejectReworkBranch, "branches.rejectReworkBranch", true);
  const dupBranch = parseReworkBranchRef(branches.duplicatePhotoBranch, "branches.duplicatePhotoBranch", true);
  const allBranches = [control, reworkBranch, dupBranch] as const;
  const labeledBranches: readonly [string, ReworkBranchRef][] = [["control", control], ["rejectReworkBranch", reworkBranch], ["duplicatePhotoBranch", dupBranch]];

  assert.equal(new Set(allBranches.map((b) => b.externalOrderId)).size, 3, "P1-02 requires 3 distinct externalOrderIds");
  assert.equal(new Set(allBranches.map((b) => b.packageId)).size, 3, "P1-02 requires 3 distinct packageIds");
  assert.equal(new Set(allBranches.map((b) => b.fulfillWeaverId)).size, 3, "P1-02 requires 3 distinct fulfilling weavers");
  const branchWeaverIds = new Set(allBranches.map((b) => b.fulfillWeaverId));
  const branchPkgIdSet = new Set(allBranches.map((b) => b.packageId));

  const chain = isRecord(summary.chain) ? summary.chain : null;
  assert(chain, "summary.json missing chain object");
  const batchId = requireStrictTrimmedString(chain.settlementBatchId, "summary.chain.settlementBatchId");
  const returnedWeaverId = requireStrictTrimmedString(chain.returnedPayeeWeaverId, "summary.chain.returnedPayeeWeaverId");
  assertExactSafeInt(chain.returnedPayeeRetainedFen, 6000, "summary.chain.returnedPayeeRetainedFen");
  const returnedRetainedFen = 6000;

  const allReviews = snapFinal.collections.photoReviews ?? [];
  const allDecisions = snapFinal.collections.reviewDecisions ?? [];
  assertBlindReviewerEligible(snapFinal, branchWeaverIds, allReviews);

  const ctrlReviews = allReviews.filter((r) => r.targetId === control.packageId);
  assert.equal(ctrlReviews.length, 1, `control: expected 1 photoReview, got ${ctrlReviews.length}`);
  const ctrlRev = ctrlReviews[0]!;
  assert.equal(ctrlRev._id, control.initialReviewId, "control: reviewId mismatch");
  assert.equal(ctrlRev.status, "approved", `control: expected approved, got ${String(ctrlRev.status)}`);
  assert.equal(ctrlRev.duplicateFlag, false, "control: expected duplicateFlag === false");
  assert.equal(ctrlRev.finalDecisionBy, BLIND_REVIEWER_ID, `control: expected finalDecisionBy=${BLIND_REVIEWER_ID}, got ${String(ctrlRev.finalDecisionBy)}`);
  const ctrlMedia = assertReviewOwnershipAndMedia(ctrlRev, control, "control.rev1");
  assertBlindDecision(allDecisions, ctrlRev, "approved", "control");
  checksPassed.push("p1_02_normal_control_single_blind_qc");

  const rewReviews = allReviews.filter((r) => r.targetId === reworkBranch.packageId);
  assert.equal(rewReviews.length, 2, `rejectReworkBranch: expected 2 photoReviews, got ${rewReviews.length}`);
  const rewRev1 = rewReviews.find((r) => r._id === reworkBranch.initialReviewId);
  const rewRev2 = rewReviews.find((r) => r._id === reworkBranch.reworkReviewId);
  assert(rewRev1 && rewRev2, "rejectReworkBranch: missing initialReviewId or reworkReviewId in photoReviews");
  assert.equal(rewRev1.status, "rejected", `rejectReworkBranch: rev1 expected rejected, got ${String(rewRev1.status)}`);
  assert.equal(rewRev1.verdict, "reject", `rejectReworkBranch: rev1 expected verdict=reject, got ${String(rewRev1.verdict)}`);
  assert.equal(rewRev1.duplicateFlag, false, "rejectReworkBranch: rev1 expected duplicateFlag === false");
  assert.equal(rewRev1.finalDecisionBy, BLIND_REVIEWER_ID, `rejectReworkBranch: rev1 expected blind reviewer ${BLIND_REVIEWER_ID}`);
  const rew1Media = assertReviewOwnershipAndMedia(rewRev1, reworkBranch, "rejectReworkBranch.rev1");
  assertPhotosDisjointFromOthers(rewRev1, rew1Media, [ctrlRev], "rejectReworkBranch.rev1");
  assert(requireStrictStringArray(rewRev1.rejectPartTags, "rejectReworkBranch: rev1 rejectPartTags").length >= 1, "rejectReworkBranch: rev1 must record >= 1 rejectPartTags");
  assert(typeof rewRev1.rejectReason === "string" && rewRev1.rejectReason.trim().length > 0, "rejectReworkBranch: rev1 missing non-empty rejectReason");
  assertBlindDecision(allDecisions, rewRev1, "reject", "rejectReworkBranch: rev1");

  assert.equal(rewRev2.status, "approved", `rejectReworkBranch: rev2 expected approved, got ${String(rewRev2.status)}`);
  assert.equal(rewRev2.finalDecisionBy, BLIND_REVIEWER_ID, `rejectReworkBranch: rev2 expected blind reviewer ${BLIND_REVIEWER_ID}, got ${String(rewRev2.finalDecisionBy)}`);
  assert.equal(rewRev2.duplicateFlag, false, "rejectReworkBranch: rev2 expected duplicateFlag === false");
  const rew2Media = assertReviewOwnershipAndMedia(rewRev2, reworkBranch, "rejectReworkBranch.rev2");
  assert(rew2Media.createdAt >= rew1Media.decidedAt, "rejectReworkBranch: rev2.createdAt must be >= rev1.decidedAt");
  assertPhotosDisjointFromOthers(rewRev2, rew2Media, allReviews, "rejectReworkBranch.rev2");
  assertBlindDecision(allDecisions, rewRev2, "approved", "rejectReworkBranch: rev2");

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
  assert(dupRev1.verdict === undefined || dupRev1.verdict === "reject", `duplicatePhotoBranch: rev1 verdict must be undefined or reject, got ${String(dupRev1.verdict)}`);
  const dup1Media = assertReviewOwnershipAndMedia(dupRev1, dupBranch, "duplicatePhotoBranch.rev1");
  const priorOtherPackageHashes = new Set<string>(
    allReviews
      .filter((r) =>
        r.scene === "shipment_qc" && typeof r.targetId === "string" && branchPkgIdSet.has(r.targetId) && r.targetId !== dupBranch.packageId
        && r.weaverId !== dupBranch.fulfillWeaverId && typeof r.createdAt === "number" && Number.isSafeInteger(r.createdAt) && r.createdAt > 0 && r.createdAt <= dup1Media.createdAt,
      )
      .flatMap((r) => collectReviewStringsLoose(r.imageHashes)),
  );
  assert(dup1Media.imageHashes.some((h) => priorOtherPackageHashes.has(h)), "duplicatePhotoBranch: rev1 imageHashes must collide cross-package with a prior shipment_qc review from another branch order");

  assert.equal(allDecisions.filter((d) => d.reviewId === dupRev1._id).length, 0, "duplicatePhotoBranch: rev1 (needs_admin) must have 0 blind reviewDecisions");
  assert(typeof dupRev1.rejectReason === "string" && dupRev1.rejectReason.trim().length > 0, "duplicatePhotoBranch: rev1 missing non-empty rejectReason");

  const dupRev1Id = String(dupRev1._id);
  const dupTicketId = `tkt_qc_dup_${dupRev1Id}`;
  assertResolvedDuplicateTicketInSnapshot(snapFinal, dupTicketId, "duplicatePhotoBranch");

  assert.equal(dupRev2.status, "approved", `duplicatePhotoBranch: rev2 expected approved, got ${String(dupRev2.status)}`);
  assert.equal(dupRev2.duplicateFlag, false, "duplicatePhotoBranch: rev2 must have duplicateFlag === false");
  const dup2Media = assertReviewOwnershipAndMedia(dupRev2, dupBranch, "duplicatePhotoBranch.rev2");
  assert(dup2Media.createdAt >= dup1Media.decidedAt, "duplicatePhotoBranch: rev2.createdAt must be >= rev1.decidedAt");
  assertAdminArbitrationAudit({ snap: snapFinal, dupRev1, dupRev1CreatedAt: dup1Media.createdAt, dupRev1DecidedAt: dup1Media.decidedAt, dupRev2CreatedAt: dup2Media.createdAt, branchWeaverIds });
  assertPhotosDisjointFromOthers(dupRev2, dup2Media, allReviews, "duplicatePhotoBranch.rev2");
  assertBlindDecision(allDecisions, dupRev2, "approved", "duplicatePhotoBranch: rev2");
  assert.equal(dupRev2.finalDecisionBy, BLIND_REVIEWER_ID, `duplicatePhotoBranch: rev2 must be approved by blind reviewer ${BLIND_REVIEWER_ID}`);

  const dupChecks = isRecord(summary.duplicateChecks) ? summary.duplicateChecks : {};
  assert.equal(dupChecks.blindQueueExcludedNeedsAdmin, true, "duplicatePhotoBranch: blindQueueExcludedNeedsAdmin must be true");
  assert.equal(dupChecks.weaverManualCheckUiVerified, true, "duplicatePhotoBranch: weaverManualCheckUiVerified must be true");
  assert.equal(dupChecks.emptyRejectArbitrationCode, "VALIDATION_ERROR", "duplicatePhotoBranch: emptyRejectArbitrationCode must be VALIDATION_ERROR");
  assert.equal(dupChecks.adminRetakeToastVerified, true, "duplicatePhotoBranch: adminRetakeToastVerified must be true");
  checksPassed.push("p1_02_duplicate_photo_admin_arbitration_and_rework_reapproved");

  const branchReviewIdSet = new Set([control.initialReviewId, reworkBranch.initialReviewId, reworkBranch.reworkReviewId!, dupBranch.initialReviewId, dupBranch.reworkReviewId!]);
  const finalReviewDecidedAtByPkg = new Map<string, number>([[control.packageId, ctrlMedia.decidedAt], [reworkBranch.packageId, rew2Media.decidedAt], [dupBranch.packageId, dup2Media.decidedAt]]);

  assertNoStaleQcTodosInSnapshot(snapStep06Todos, branchPkgIdSet, "step06_post_ship_todos");
  assertResolvedDuplicateTicketInSnapshot(snapStep06Todos, dupTicketId, "step06_post_ship_todos");
  assertSnapshotQcConsistentWithFinal({ snap: snapStep06Todos, snapFinal, branchPkgIdSet, branchReviewIdSet, dupRev1Id, label: "step06", requireAuditLog: false });
  assertNoStaleQcTodosInSnapshot(snapFinal, branchPkgIdSet, "final_db_todos");
  const todoChecks = isRecord(summary.todoClearanceChecks) ? summary.todoClearanceChecks : {};
  assert.equal(todoChecks.adminOverviewEscalatedReviewsCount, 0, "todoClearanceChecks.adminOverviewEscalatedReviewsCount must be 0");
  assert.equal(todoChecks.adminOverviewOpenQcTicketsCount, 0, "todoClearanceChecks.adminOverviewOpenQcTicketsCount must be 0");
  assert.equal(todoChecks.adminInboxPendingQcCardsCount, 0, "todoClearanceChecks.adminInboxPendingQcCardsCount must be 0");
  checksPassed.push("p1_02_old_todos_cleared_after_rework_ship");

  assertTwinThreeOnlineBookings(twinChaos, labeledBranches, snapFinal);
  checksPassed.push("p1_02_twin_unique_online_bookings");

  const clockChecks = isRecord(summary.clockChecks) ? summary.clockChecks : {};
  assert(typeof clockChecks.clockSamplingDeltaMs === "number" && clockChecks.clockSamplingDeltaMs >= 0 && clockChecks.clockSamplingDeltaMs < 5000, `Clock sampling delta out of bounds: ${String(clockChecks.clockSamplingDeltaMs)}`);
  const externalSignMs = requirePositiveEpochMs(clockChecks.externalSignMs, "clockChecks.externalSignMs");
  const reconcileNowMs = requirePositiveEpochMs(clockChecks.reconcileNowMs, "clockChecks.reconcileNowMs");

  assertNoStaleQcTodosInSnapshot(snapStep10Ctrl, branchPkgIdSet, "step10_unsign_control_todos");
  assertResolvedDuplicateTicketInSnapshot(snapStep10Ctrl, dupTicketId, "step10_unsign_control");
  assertSnapshotQcConsistentWithFinal({ snap: snapStep10Ctrl, snapFinal, branchPkgIdSet, branchReviewIdSet, dupRev1Id, label: "step10", requireAuditLog: false });
  assert.equal((snapStep10Ctrl.collections.settlementBatches ?? []).length, 0, "step10: expected 0 settlementBatches before sign-back");
  const step10Ledger = (snapStep10Ctrl.collections.ledgerEntries ?? []).filter(isRecord);
  assert.equal(step10Ledger.filter(isPrematurePayoutOrDisbursementEntry).length, 0, "step10: expected 0 payout/disbursement entries");
  for (const br of allBranches) {
    const unsignPkg = (snapStep10Ctrl.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    const unsignShip = (snapStep10Ctrl.collections.shipments ?? []).find((s) => s.packageId === br.packageId);
    assert.equal(unsignPkg?.status, "shipped", `Step 10 zero-sign control expected shipped for ${br.packageId}`);
    assert.equal(unsignPkg?.signedAt, undefined, `Step 10 zero-sign control expected signedAt=undefined for ${br.packageId}`);
    assert.equal(unsignPkg?.settleEligibleAt, undefined, `Step 10 zero-sign control expected settleEligibleAt=undefined for ${br.packageId}`);
    assert.equal(unsignPkg?.settledBatchId, undefined, `Step 10 zero-sign control expected settledBatchId=undefined for ${br.packageId}`);
    assert.equal(unsignShip?.status, "in_transit", `Step 10 zero-sign control expected in_transit for ${br.packageId}`);
    const unsignAcc = (snapStep10Ctrl.collections.weaverAccounts ?? []).find((a) => a.userId === br.fulfillWeaverId);
    assert(unsignAcc, `Step 10 zero-sign control missing weaverAccount for ${br.fulfillWeaverId}`);
    assertExactSafeInt(unsignAcc.payableBalanceFen, 0, `step10:${br.fulfillWeaverId} payableBalanceFen`);
    assertExactSafeInt(unsignAcc.yarnPoolBalanceFen, 400, `step10:${br.fulfillWeaverId} yarnPoolBalanceFen`);
    assert.equal(step10Ledger.filter((e) => isPackageCraftAccrualEntry(e, br.packageId)).length, 0, `Step 10 zero-sign control expected 0 craft accrual entries for ${br.packageId}`);
  }

  const allBatches = snapFinal.collections.settlementBatches ?? [];
  assert.equal(allBatches.length, 1, `Expected exactly 1 settlementBatch in final snapshot, got ${allBatches.length}`);
  const batchDoc = allBatches.find((b) => b._id === batchId);
  assert(batchDoc && batchDoc.status === "paid", `Paid settlement batch ${batchId} missing`);
  const batchCreatedAt = requirePositiveEpochMs(batchDoc.createdAt, `settlementBatch ${batchId}.createdAt`);
  const batchPaidAt = requirePositiveEpochMs(batchDoc.paidAt, `settlementBatch ${batchId}.paidAt`);
  assertExactSafeInt(batchDoc.totalAmountFen, 14400, `settlementBatch ${batchId}.totalAmountFen`);
  requirePositiveEpochMs(bankReceiptDoc.reconciledAtUtcMs, "bank-return-receipt-redacted.json reconciledAtUtcMs");

  let totalOrderPaidFen = 0;
  let totalYarnFen = 0;
  let totalFreightFen = 0;
  let totalCraftFen = 0;
  const finalAccrueCreatedAtByPkg = new Map<string, number>();
  for (const [label, br] of labeledBranches) {
    const res = assertSingleFulfillmentAndLedger({ branch: br, label, snapFinal, batchId, batchCreatedAt, batchPaidAt, finalReviewDecidedAt: finalReviewDecidedAtByPkg.get(br.packageId)!, externalSignMs, reconcileNowMs });
    totalOrderPaidFen += res.orderPaidFen;
    totalYarnFen += res.yarnFen;
    totalFreightFen += res.freightFen;
    totalCraftFen += res.craftFen;
    finalAccrueCreatedAtByPkg.set(br.packageId, res.accrueCreatedAt);
  }

  const batchItems = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  assert.equal(batchItems.length, 4, `Expected 4 settlementBatch items (3 paid + 1 failed seed), got ${batchItems.length}`);
  for (const item of batchItems) {
    assert(typeof item.amountFen === "number" && Number.isSafeInteger(item.amountFen) && item.amountFen > 0, `settlementBatch item for ${String(item.weaverId)} must have safe-integer amountFen`);
    if (item.status === "paid") assertExactSafeInt(item.paidAt, batchPaidAt, `settlementBatch item ${String(item.weaverId)}.paidAt`);
  }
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
  checksPassed.push("p1_02_single_fulfillment_and_ledger_integrity");

  assertStep09D7AccrualSnapshot({ step09Path, snapStep09, snapFinal, labeledBranches, branchPkgIdSet, branchReviewIdSet, dupRev1Id, dupTicketId, externalSignMs, finalAccrueCreatedAtByPkg, returnedWeaverId, returnedRetainedFen, seedPkgIds });
  checksPassed.push("p1_02_step09_d7_accrual_verified");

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
  assert(modalAudit.titles.every((t) => t === "退出审核"), `Expected all reviewer exit modal titles to be "退出审核", got ${JSON.stringify(modalAudit.titles)}`);
  checksPassed.push("unmocked_preview_and_modal");

  const redactedCsvText = fs.readFileSync(redactedCsvPath, "utf8");
  assertRedactedBankCsvMatchesBatch({ redactedCsvText, batchDoc, snap: snapFinal, expectedBatchId: batchId });
  const bankNegativeControlsRejected = assertBankNegativeControlsAllRejected(bankControlsDoc);
  assertRedactedBankReturnReceiptMatchesBatch({ bankReceiptDoc, redactedCsvText, batchDoc, snap: snapFinal, expectedBatchId: batchId });
  checksPassed.push("bank_csv_controls_and_timestamps");

  assertFinalReconcileResponse(summary.dailyReconcile, 4);
  const retAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === returnedWeaverId);
  assert(retAcc, `Returned seed weaver account missing for ${returnedWeaverId}`);
  assertExactSafeInt(retAcc.payableBalanceFen, returnedRetainedFen, "Returned seed weaver balance");

  const ledgerAudit = verifyPersistedDoubleEntryLedger(finalDbPath);
  assert.equal(ledgerAudit.unbalancedEntryIds.length, 0, `Unbalanced entries: ${JSON.stringify(ledgerAudit.unbalancedEntryIds)}`);
  assert.equal(ledgerAudit.accountDrifts.length, 0, `Account drifts: ${JSON.stringify(ledgerAudit.accountDrifts)}`);
  assert.equal(ledgerAudit.negativeWalletCount, 0, "Negative wallet detected");
  assert.equal(ledgerAudit.totalDebitFen, ledgerAudit.totalCreditFen, "Ledger debit != credit");
  checksPassed.push("double_entry_ledger_and_partial_return");

  const consoleProbesVerified = Array.isArray(summary.consoleProbesVerified) ? summary.consoleProbesVerified.map(String).filter(Boolean) : [];
  assert(consoleProbesVerified.length >= 2, `Expected >=2 consoleProbesVerified, got ${consoleProbesVerified.length}`);
  assertCleanVerifiedMpConsole({ rawResults: [fs.readFileSync(mpConsolePath, "utf8")], requiredProbeMarkers: consoleProbesVerified });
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
