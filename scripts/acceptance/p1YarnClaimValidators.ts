import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  asFen,
  asLedgerEntryId,
  asUserId,
  formatCstWeekKey,
  type LedgerEntryDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import { InMemoryDb } from "../../packages/cloud/src/index.ts";
import { postLedgerPair } from "../../packages/cloud/src/kit/ledger.ts";
import { weaverAccountId } from "../../packages/cloud/src/kit/ids.ts";
import { parseCsvText, verifyPersistedDoubleEntryLedger, type PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import {
  assertBankNegativeControlsAllRejected,
  assertFinalReconcileResponse,
  assertFreightReconciliationDelta,
  assertRedactedBankCsvMatchesBatch,
  assertRedactedBankReturnReceiptMatchesBatch,
} from "./financeValidators.ts";
import { isRecord, type ReceiptFinancialSummary } from "./types.ts";
import {
  assertP105BranchOwnershipAndChronology,
  assertP105Provenance,
  assertRawSupplierYarnCsvMatchesAddress,
} from "./p1YarnClaimHelpers.ts";
export { assertRawSupplierYarnCsvMatchesAddress };
import {
  assertCleanVerifiedMpConsole,
  assertExternalSignBackPropagated,
  assertRealModalSpy,
  assertRealPreviewSpyAndShots,
} from "./validators.ts";

export interface P1YarnClaimValidationResult {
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
  bagCode: string;
  trackingNo: string;
  qty: number;
}

interface YarnClaimRef {
  claimId: string;
  weekKey: string;
  nextWeekKey: string;
  exportBatchId: string;
  sendAddrId: string;
  fulfillWeaverId: string;
}

const EXPECTED_SUPPLIER_HEADER = [
  "批次号", "申领单号", "收件人", "手机号", "省份", "城市", "区县", "详细地址", "供应商标准编码", "数量", "备注",
] as const;

const SEED_YARN_CLAIM_ID = "claim_usr_w_live_01_2026W48";
const SEED_YARN_OUT_ID = "yarn_out:claim_usr_w_live_01_2026W48";
const ISO_WEEK_RE = /^\d{4}W(?:0[1-9]|[1-4]\d|5[0-3])$/;
const EXACT_ONE_CLAIM_RE = /(?:^|[^\d])1 笔/;
const EXACT_ZERO_CLAIM_RE = /(?:^|[^\d])0 笔/;
const EXACT_ZERO_PICKUP_RE = /实揽发货 0 单/;
const EXACT_ZERO_SIGN_RE = /签收 0 单/;
const EXACT_THREE_SIGN_RE = /签收 3 单/;

const EXPECTED_CLAIM_ITEMS = [
  { yarnCode: "YARN-WHITE-01", supplierSkuCode: "JZH-4P-001", qty: 2, unitWeightG: 50, unitCostFen: 400 },
  { yarnCode: "YARN-PINK-02", supplierSkuCode: "JZH-4P-002", qty: 1, unitWeightG: 50, unitCostFen: 420 },
] as const;

const EXPECTED_F4_CONTROL_CODES: Readonly<Record<string, string | number>> = {
  preThresholdClaim3Rejected: "INSUFFICIENT_YARN_POOL",
  preThresholdDraft3Rejected: "INSUFFICIENT_YARN_POOL",
  belowMinQtyClaim2Rejected: "YARN_CLAIM_MIN_QTY",
  atThresholdClaim4Rejected: "INSUFFICIENT_YARN_POOL",
  sameWeekDuplicateClaimRejected: "DUPLICATE_IDEMPOTENCY_KEY",
  secondSupplierExportClaimCountZero: 0,
  cancelDispatchedClaimRejected: "INVALID_STATE_TRANSITION",
  duplicateConfirmReceivedRejected: "FORBIDDEN",
  postClaimNextWeekSkeinOverdrawRejected: "INSUFFICIENT_YARN_POOL",
  postClaimNextWeekPackOverdebitLedgerDefaultRejected: "INSUFFICIENT_YARN_POOL",
  qualityRefundYarnClawback400ToNeg330Rejected: "INSUFFICIENT_YARN_POOL",
  qualityRefundYarnClawback71ToNeg1Rejected: "INSUFFICIENT_YARN_POOL",
  invalidPositiveFloorOptionRejected: "VALIDATION_ERROR",
};

const normalizeWeekKey = (raw: string): string => raw.trim().toUpperCase().replace(/-/g, "");

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  assert(isRecord(parsed), `Expected JSON object at ${filePath}`);
  return parsed;
}

function formatCstCompactYmd(utcMs: number): string {
  const cst = new Date(utcMs + 8 * 3600_000);
  return `${cst.getUTCFullYear()}${String(cst.getUTCMonth() + 1).padStart(2, "0")}${String(cst.getUTCDate()).padStart(2, "0")}`;
}

function parseBranchRef(raw: unknown, label: string, expectedQty: number): BranchRef {
  assert(isRecord(raw), `Missing P1-05 branch summary "${label}"`);
  const externalOrderId = String(raw.externalOrderId ?? "");
  const orderId = String(raw.orderId ?? "");
  const packageId = String(raw.packageId ?? "");
  const fulfillWeaverId = String(raw.fulfillWeaverId ?? "");
  const reviewId = String(raw.reviewId ?? "");
  const bagCode = String(raw.bagCode ?? "");
  const trackingNo = String(raw.trackingNo ?? "");
  const qty = Number(raw.qty);
  assert(/^\d{19}$/.test(externalOrderId), `Invalid ${label}.externalOrderId: "${externalOrderId}"`);
  assert(orderId && packageId && fulfillWeaverId && reviewId && bagCode && trackingNo, `Incomplete ${label} IDs`);
  assert.equal(qty, expectedQty, `${label}.qty must be ${expectedQty}, got ${String(raw.qty)}`);
  return { externalOrderId, orderId, packageId, fulfillWeaverId, reviewId, bagCode, trackingNo, qty };
}

function parseYarnClaimRef(raw: unknown): YarnClaimRef {
  assert(isRecord(raw), "summary.json missing yarnClaim object");
  const claimId = String(raw.claimId ?? "");
  const weekKey = String(raw.weekKey ?? "");
  const nextWeekKey = String(raw.nextWeekKey ?? "");
  const exportBatchId = String(raw.exportBatchId ?? "");
  const sendAddrId = String(raw.sendAddrId ?? "");
  const fulfillWeaverId = String(raw.fulfillWeaverId ?? "");
  assert(claimId && weekKey && nextWeekKey && exportBatchId && sendAddrId && fulfillWeaverId, "Incomplete summary.yarnClaim metadata");
  assert(ISO_WEEK_RE.test(weekKey), `Invalid yarnClaim.weekKey format: "${weekKey}"`);
  assert(ISO_WEEK_RE.test(nextWeekKey), `Invalid yarnClaim.nextWeekKey format: "${nextWeekKey}"`);
  assert.notEqual(normalizeWeekKey(nextWeekKey), normalizeWeekKey(weekKey), "nextWeekKey must differ from claim weekKey");
  assert.equal(claimId, `claim_${fulfillWeaverId}_${weekKey}`, `yarnClaim.claimId mismatch: ${claimId}`);
  return { claimId, weekKey, nextWeekKey, exportBatchId, sendAddrId, fulfillWeaverId };
}

function assertLedgerLines(
  entries: ReadonlyArray<Record<string, unknown>>,
  id: string,
  expectedLines: ReadonlyArray<readonly [string, number, number, string | undefined]>,
  label: string,
): Record<string, unknown> {
  const matches = entries.filter((e) => e._id === id);
  assert.equal(matches.length, 1, `${label}: expected 1 ledger entry ${id}, got ${matches.length}`);
  const entry = matches[0]!;
  const lines = Array.isArray(entry.lines) ? entry.lines.filter(isRecord) : [];
  assert.deepEqual(
    lines.map((l) => [l.accountCode, l.debitFen, l.creditFen, l.subAccountId]),
    expectedLines.map((row) => [row[0], row[1], row[2], row[3]]),
    `${label}: ledger lines mismatch on ${id}`,
  );
  return entry;
}

function assertZeroUnlinkedLiabilityAndBalanced(entries: ReadonlyArray<Record<string, unknown>>, label: string): void {
  for (const e of entries) {
    const lines = Array.isArray(e.lines) ? e.lines.filter(isRecord) : [];
    assert(lines.length >= 2, `${label}: ledger entry ${String(e._id)} must have >= 2 lines`);
    let dr = 0;
    let cr = 0;
    for (const l of lines) {
      const code = String(l.accountCode ?? "");
      if (code === "LIAB_WEAVER_PAYABLE" || code === "LIAB_YARN_POOL" || code === "LIAB_YARN_PREPAID_RETURN") {
        assert(
          typeof l.subAccountId === "string" && l.subAccountId.trim().length > 0,
          `${label}: ledger entry ${String(e._id)} has ${code} line missing subAccountId`,
        );
      }
      const d = Number(l.debitFen ?? 0);
      const c = Number(l.creditFen ?? 0);
      assert(Number.isSafeInteger(d) && d >= 0 && Number.isSafeInteger(c) && c >= 0, `${label}: invalid amounts on ${String(e._id)}`);
      dr += d;
      cr += c;
    }
    assert(dr > 0 && dr === cr, `${label}: unbalanced ledger entry ${String(e._id)} (dr=${dr}, cr=${cr})`);
  }
}

function assertNoNegativeYarnFloorOverride(node: unknown, label: string, loc: string): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      assertNoNegativeYarnFloorOverride(node[i], label, `${loc}[${i}]`);
    }
    return;
  }
  if (!isRecord(node)) return;
  for (const [k, v] of Object.entries(node)) {
    if (k === "allowNegativeYarnFloorFen" && v !== undefined) {
      assert.equal(v, 0, `${label}: F-4 config override detected at ${loc}.${k}=${String(v)}`);
    } else if (v !== null && typeof v === "object") {
      assertNoNegativeYarnFloorOverride(v, label, `${loc}.${k}`);
    }
  }
}

function getYarnPoolEntriesForUser(snap: PersistedDbSnapshot, userId: string): Array<Record<string, unknown>> {
  return (snap.collections.ledgerEntries ?? []).filter(
    (e) =>
      Array.isArray(e.lines) &&
      e.lines.some((l) => isRecord(l) && l.accountCode === "LIAB_YARN_POOL" && l.subAccountId === userId && Number(l.debitFen ?? 0) > 0),
  );
}

function getNonSeedYarnClaims(snap: PersistedDbSnapshot): Array<Record<string, unknown>> {
  return (snap.collections.yarnClaims ?? []).filter((c) => c._id !== SEED_YARN_CLAIM_ID);
}

function getNonSeedYarnEntries(snap: PersistedDbSnapshot): Array<Record<string, unknown>> {
  return (snap.collections.ledgerEntries ?? []).filter(
    (e) =>
      e._id !== SEED_YARN_OUT_ID &&
      (e.eventType === "yarn_out" ||
        e.eventType === "yarn_refund" ||
        (Array.isArray(e.lines) && e.lines.some((l) => isRecord(l) && l.accountCode === "LIAB_YARN_POOL" && Number(l.debitFen ?? 0) > 0))),
  );
}

function assertClaimCoreImmutable(
  claim: Record<string, unknown>,
  expected: { claimId: string; weaverId: string; weekKey: string; sendAddrId: string; createdAt: number },
  label: string,
): void {
  assert.equal(claim._id, expected.claimId, `${label}: claimId mismatch`);
  assert.equal(claim.weaverId, expected.weaverId, `${label}: weaverId mismatch`);
  assert.equal(claim.weekKey, expected.weekKey, `${label}: weekKey mismatch`);
  assert.equal(claim.sendAddrId, expected.sendAddrId, `${label}: sendAddrId mismatch`);
  assert.equal(Number(claim.totalQty), 3, `${label}: totalQty must be 3`);
  assert.equal(Number(claim.materialsCostFen), 1220, `${label}: materialsCostFen must be 1220`);
  assert.equal(Number(claim.shippingFeeFen), 250, `${label}: shippingFeeFen must be 250`);
  assert.equal(Number(claim.poolDebitFen), 1530, `${label}: poolDebitFen must be 1530`);
  assert(typeof claim.createdAt === "number" && Number.isSafeInteger(claim.createdAt) && claim.createdAt === expected.createdAt, `${label}: createdAt drifted`);
  assertClaimItemsExact(claim, label);
}

function assertNonNegativeYarnPoolAcrossAllSnapshots(
  snapshots: ReadonlyArray<readonly [string, PersistedDbSnapshot]>,
  returnedWeaverId: string,
): void {
  const seedWeaverEntries05 = getYarnPoolEntriesForUser(snapshots[0]![1], returnedWeaverId);
  for (const [label, snap] of snapshots) {
    for (const acc of snap.collections.weaverAccounts ?? []) {
      const bal = acc.yarnPoolBalanceFen;
      assert(
        typeof bal === "number" && Number.isSafeInteger(bal) && bal >= 0,
        `${label}: F-4 violation negative or invalid yarnPoolBalanceFen=${String(bal)} for ${String(acc.userId)}`,
      );
    }
    assertNoNegativeYarnFloorOverride(snap.collections.config ?? [], label, "config");
    for (const e of snap.collections.ledgerEntries ?? []) {
      assert(
        typeof e.createdAt === "number" && Number.isSafeInteger(e.createdAt),
        `${label}: ledger entry ${String(e._id)} missing numeric createdAt`,
      );
    }
    if (label !== "step05") {
      assert.deepEqual(
        getYarnPoolEntriesForUser(snap, returnedWeaverId),
        seedWeaverEntries05,
        `${label}: returnedWeaverId ${returnedWeaverId} LIAB_YARN_POOL entries mutated after step05`,
      );
    }
    const entries = [...(snap.collections.ledgerEntries ?? [])].sort(
      (a, b) => Number(a.createdAt) - Number(b.createdAt) || String(a._id ?? "").localeCompare(String(b._id ?? "")),
    );
    const running = new Map<string, number>();
    for (const e of entries) {
      const lines = Array.isArray(e.lines) ? e.lines.filter(isRecord) : [];
      for (const l of lines) {
        if (l.accountCode !== "LIAB_YARN_POOL") continue;
        const subId = String(l.subAccountId ?? "");
        assert(subId.length > 0, `${label}: LIAB_YARN_POOL line missing subAccountId on ${String(e._id)}`);
        if (subId === returnedWeaverId) continue;
        const next = (running.get(subId) ?? 0) + Number(l.creditFen ?? 0) - Number(l.debitFen ?? 0);
        assert(next >= 0, `${label}: F-4 running LIAB_YARN_POOL dipped negative (${next}) for ${subId} at ${String(e._id)}`);
        running.set(subId, next);
      }
    }
  }
}

function assertSavedDraftEquals(userDoc: Record<string, unknown> | undefined, expected: Record<string, number>, label: string): void {
  assert(isRecord(userDoc), `${label}: missing user document`);
  const draft = isRecord(userDoc.savedYarnDraft) ? userDoc.savedYarnDraft : {};
  assert.deepEqual(draft, expected, `${label}: savedYarnDraft mismatch`);
}

function assertClaimItemsExact(claimDoc: Record<string, unknown>, label: string): void {
  const items = Array.isArray(claimDoc.items) ? claimDoc.items.filter(isRecord) : [];
  assert.deepEqual(
    items.map((it) => ({
      yarnCode: String(it.yarnCode ?? ""),
      supplierSkuCode: String(it.supplierSkuCode ?? ""),
      qty: Number(it.qty),
      unitWeightG: Number(it.unitWeightG),
      unitCostFen: Number(it.unitCostFen),
    })),
    EXPECTED_CLAIM_ITEMS,
    `${label}: yarnClaim.items mismatch`,
  );
}

function assertTwinThreeBookings(params: {
  twinChaos: Record<string, unknown>;
  branches: readonly [string, BranchRef][];
}): void {
  const { twinChaos, branches } = params;
  const posts = Array.isArray(twinChaos.submittedOnlinePosts) ? twinChaos.submittedOnlinePosts.filter(isRecord) : null;
  assert(posts, "twin-chaos-state-final.json missing submittedOnlinePosts array");
  assert.equal(posts.length, 3, `twin-chaos-state-final.json: expected exactly 3 submittedOnlinePosts, got ${posts.length}`);
  for (const [label, br] of branches) {
    const hits: Array<Record<string, unknown>> = posts.filter((p) => Array.isArray(p.orderIds) && p.orderIds.map(String).includes(br.externalOrderId));
    assert.equal(hits.length, 1, `twin-chaos-state-final.json: expected 1 booking for ${label}, got ${hits.length}`);
    const hit = hits[0]!;
    assert.deepEqual(Array.isArray(hit.orderIds) ? hit.orderIds.map(String) : [], [br.externalOrderId], `${label} orderIds mismatch`);
    assert.deepEqual(Array.isArray(hit.trackingNos) ? hit.trackingNos.map(String) : [], [br.trackingNo], `${label} trackingNos mismatch`);
  }
  const cancelled = Array.isArray(twinChaos.cancelledTrackingNos) ? twinChaos.cancelledTrackingNos.map(String) : [];
  assert.equal(cancelled.length, 0, `twin-chaos-state-final.json: expected 0 cancelledTrackingNos, got ${JSON.stringify(cancelled)}`);
  if (Array.isArray(twinChaos.auditLog) && twinChaos.auditLog.length > 0) {
    const booked = twinChaos.auditLog.filter(
      (a): a is Record<string, unknown> => isRecord(a) && a.pathname === "/api/order/create_online_send_track_nos_and_deliver_goods",
    );
    assert.equal(booked.length, 3, `twin-chaos-state-final.json: expected 3 booked audits, got ${booked.length}`);
    assert.deepEqual(
      new Set(booked.map((a) => String(a.note ?? ""))),
      new Set(branches.map(([, br]) => `booked=${br.trackingNo}`)),
      "twin-chaos-state-final.json: booked audit notes mismatch",
    );
  }
}

function assertBlindQcAndOffers(
  snapFinal: PersistedDbSnapshot,
  branches: readonly [string, BranchRef][],
): void {
  const allReviews = snapFinal.collections.photoReviews ?? [];
  const allDecisions = snapFinal.collections.reviewDecisions ?? [];
  const allOffers = snapFinal.collections.dispatchOffers ?? [];
  const seenPhotoKeys = new Set<string>();
  const seenPhotoHashes = new Set<string>();
  for (const [label, br] of branches) {
    const revs = allReviews.filter((r) => r.targetId === br.packageId);
    assert.equal(revs.length, 1, `${label}: expected 1 photoReview, got ${revs.length}`);
    const rev = revs[0]!;
    assert.equal(rev._id, br.reviewId, `${label}: reviewId mismatch`);
    assert.equal(rev.status, "approved", `${label}: photoReview must be approved`);
    assert.equal(rev.finalDecisionBy, "revacc_rev_01", `${label}: photoReview.finalDecisionBy must be revacc_rev_01`);
    const decs = allDecisions.filter((d) => d.reviewId === br.reviewId);
    assert.equal(decs.length, 1, `${label}: expected 1 reviewDecision, got ${decs.length}`);
    assert.equal(decs[0]?.reviewerId, "revacc_rev_01", `${label}: reviewDecision.reviewerId mismatch`);
    assert(decs[0]?.verdict === "pass" || decs[0]?.verdict === "exquisite", `${label}: reviewDecision.verdict must be pass/exquisite`);

    const slots = isRecord(rev.photoSlots) ? rev.photoSlots : {};
    const fKey = String(slots.frontOnScaleCard ?? "").trim();
    const sKey = String(slots.sidePlumpness ?? "").trim();
    assert(fKey && sKey, `${label}: missing photoSlots`);
    assert(!seenPhotoKeys.has(fKey) && !seenPhotoKeys.has(sKey) && fKey !== sKey, `${label}: duplicate photoSlot fileId across packages`);
    seenPhotoKeys.add(fKey);
    seenPhotoKeys.add(sKey);

    const hashes = Array.isArray(rev.imageHashes) ? rev.imageHashes.map(String).filter(Boolean) : [];
    assert(hashes.length >= 2 && hashes[0] !== hashes[1], `${label}: photoReview must carry >= 2 distinct imageHashes`);
    for (const h of hashes) {
      assert(!seenPhotoHashes.has(h), `${label}: duplicate imageHash across packages: ${h}`);
      seenPhotoHashes.add(h);
    }

    const offs = allOffers.filter((o) => o.packageId === br.packageId);
    assert.equal(offs.length, 1, `${label}: expected 1 dispatchOffer, got ${offs.length}`);
    assert.equal(offs[0]?.attemptNo, 1, `${label}: dispatchOffer.attemptNo mismatch`);
    assert.equal(offs[0]?.status, "accepted", `${label}: dispatchOffer.status mismatch`);
    assert.equal(offs[0]?.weaverId, br.fulfillWeaverId, `${label}: dispatchOffer.weaverId mismatch`);
  }
}

function assertSupplierYarnCsvRedacted(params: {
  csvText: string;
  exportBatchId: string;
  claimId: string;
  addrDoc: Record<string, unknown>;
  weaverNo: string;
}): void {
  const { csvText, exportBatchId, claimId, addrDoc, weaverNo } = params;
  assert(!csvText.startsWith("\uFEFF\uFEFF"), "supplier-yarn-batch-redacted.csv: double UTF-8 BOM detected");
  const rows = parseCsvText(csvText.replace(/^\uFEFF/, "")).filter((r) => r.some((c) => c.trim() !== ""));
  assert.equal(rows.length, 3, `supplier-yarn-batch-redacted.csv: expected header + 2 rows, got ${rows.length}`);
  assert.deepEqual(rows[0], [...EXPECTED_SUPPLIER_HEADER], `supplier-yarn-batch-redacted.csv: unexpected header ${JSON.stringify(rows[0])}`);
  const expectedMemo = `无限天真代发·${weaverNo}`;
  for (let i = 0; i < EXPECTED_CLAIM_ITEMS.length; i++) {
    const exp = EXPECTED_CLAIM_ITEMS[i]!;
    const row = rows[i + 1]!.map((c) => c.trim());
    assert.equal(row.length, 11, `supplier CSV row ${i + 1} must have 11 columns`);
    assert.equal(row[0], exportBatchId, `supplier CSV row ${i + 1} batchId mismatch`);
    assert.equal(row[1], claimId, `supplier CSV row ${i + 1} claimId mismatch`);
    assert.equal(row[2], String(addrDoc.contactName ?? ""), `supplier CSV row ${i + 1} contactName mismatch`);
    assert(/^1[3-9]\d\*{4}\d{4}$/.test(row[3] ?? ""), `supplier CSV row ${i + 1} phone must be redacted, got ${String(row[3])}`);
    assert.equal(row[3], String(addrDoc.contactPhone ?? ""), `supplier CSV row ${i + 1} phone mismatch against address doc`);
    assert.equal(row[4], String(addrDoc.province ?? ""), `supplier CSV row ${i + 1} province mismatch`);
    assert.equal(row[5], String(addrDoc.city ?? ""), `supplier CSV row ${i + 1} city mismatch`);
    assert.equal(row[6], String(addrDoc.district ?? ""), `supplier CSV row ${i + 1} district mismatch`);
    assert.equal(row[7], String(addrDoc.detail ?? ""), `supplier CSV row ${i + 1} detail mismatch`);
    assert.equal(row[8], exp.supplierSkuCode, `supplier CSV row ${i + 1} supplierSkuCode mismatch`);
    assert.equal(row[9], String(exp.qty), `supplier CSV row ${i + 1} qty mismatch`);
    assert.equal(row[10], expectedMemo, `supplier CSV row ${i + 1} memo mismatch`);
  }
}

async function replayDefaultF4ClawbackRejection(
  snapStep08: PersistedDbSnapshot,
  wClaimId: string,
  claimBatchBPkgId: string,
): Promise<void> {
  const db = new InMemoryDb();
  const accounts = (snapStep08.collections.weaverAccounts ?? []) as unknown as WeaverAccountDoc[];
  const entries = (snapStep08.collections.ledgerEntries ?? []) as unknown as LedgerEntryDoc[];
  await db.seedBatch(async () => {
    for (const acc of accounts) {
      await db.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, structuredClone(acc));
    }
    for (const entry of entries) {
      await db.insert<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, structuredClone(entry));
    }
  });
  const preAcc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wClaimId));
  assert.equal(Number(preAcc?.yarnPoolBalanceFen), 70, `F-4 replay precondition: expected wClaim yarnPoolBalanceFen=70, got ${String(preAcc?.yarnPoolBalanceFen)}`);
  for (const [amountFen, expectedCode, options] of [
    [400, ERROR_CODES.INSUFFICIENT_YARN_POOL, undefined],
    [71, ERROR_CODES.INSUFFICIENT_YARN_POOL, undefined],
    [10, ERROR_CODES.VALIDATION_ERROR, { allowNegativeYarnFloorFen: 1 }],
  ] as const) {
    await assert.rejects(
      () =>
        postLedgerPair(db, {
          _id: asLedgerEntryId(`f4_replay_qual_ref:${claimBatchBPkgId}:${amountFen}`),
          eventType: "quality_refund",
          bizId: claimBatchBPkgId,
          payeeId: wClaimId,
          debitAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
          debitSubAccountId: asUserId(wClaimId),
          creditAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
          amountFen: asFen(amountFen),
          memo: "F-4 default floor replay: quality refund clawback must fail",
          createdAt: Date.now(),
          ...(options ? { options } : {}),
        }),
      (err: unknown) => err instanceof AppError && err.code === expectedCode,
      `F-4 replay (${amountFen}) must reject with ${expectedCode}`,
    );
    const postAcc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wClaimId));
    assert.equal(Number(postAcc?.yarnPoolBalanceFen), 70, `F-4 replay (${amountFen}) must leave yarnPoolBalanceFen unchanged at 70`);
  }
}

function assertF4ControlsDoc(doc: Record<string, unknown>): void {
  const controls = isRecord(doc.controls) ? doc.controls : null;
  assert(controls, "f4-negative-yarn-controls.json missing controls object");
  assert.equal(doc.policyAssumption, "F-4:allowNegativeYarnFloorFen=0(pending-final-decision)", "f4 policyAssumption mismatch");
  assert.equal(doc.sourceRef, "packages/cloud/src/kit/ledger.ts:133", "f4 sourceRef mismatch");
  assert.equal(doc.wClaimPoolBeforeClawbackFen, 70, "f4 wClaimPoolBeforeClawbackFen must be 70");
  for (const [key, expected] of Object.entries(EXPECTED_F4_CONTROL_CODES)) {
    assert(Object.hasOwn(controls, key), `f4-negative-yarn-controls.json missing "${key}"`);
    assert.equal(controls[key], expected, `f4 control "${key}" expected ${String(expected)}, got ${String(controls[key])}`);
  }
}

export async function validateP1YarnClaimArtifacts(params: {
  runDir: string;
  summary: Record<string, unknown>;
}): Promise<P1YarnClaimValidationResult> {
  const { runDir, summary } = params;
  const checksPassed: string[] = [];

  const paths = {
    doctor: path.join(runDir, "00-doctor.json"),
    step05: path.join(runDir, "db-snapshot-step05-pre-threshold-2skeins.json"),
    step06: path.join(runDir, "db-snapshot-step06-yarn-claimed-confirmed.json"),
    step07: path.join(runDir, "db-snapshot-step07-supplier-batch-dispatched.json"),
    step08: path.join(runDir, "db-snapshot-step08-yarn-received.json"),
    step09: path.join(runDir, "db-snapshot-step09-unsign-control.json"),
    step10: path.join(runDir, "db-snapshot-step10-d7-accrued.json"),
    final: path.join(runDir, "db-snapshot-final.json"),
    supplierCsv: path.join(runDir, "supplier-yarn-batch-redacted.csv"),
    f4Controls: path.join(runDir, "f4-negative-yarn-controls.json"),
    twinChaos: path.join(runDir, "twin-chaos-state-final.json"),
    redactedCsv: path.join(runDir, "bank-payout-redacted.csv"),
    bankControls: path.join(runDir, "bank-receipt-controls.json"),
    bankReceipt: path.join(runDir, "bank-return-receipt-redacted.json"),
    mpConsole: path.join(runDir, "mp-console.log"),
    cardShot: path.join(runDir, "08a-step03-reviewer-card.jpg"),
    frontPreview: path.join(runDir, "08b-step03-preview-front.jpg"),
    sidePreview: path.join(runDir, "08c-step03-preview-side.jpg"),
  };
  for (const reqFile of Object.values(paths)) {
    assert(fs.existsSync(reqFile), `Missing required P1-05 artifact: ${path.basename(reqFile)}`);
  }

  const doctorDoc = readJsonObject(paths.doctor);
  const snap05 = readJsonObject(paths.step05) as unknown as PersistedDbSnapshot;
  const snap06 = readJsonObject(paths.step06) as unknown as PersistedDbSnapshot;
  const snap07 = readJsonObject(paths.step07) as unknown as PersistedDbSnapshot;
  const snap08 = readJsonObject(paths.step08) as unknown as PersistedDbSnapshot;
  const snap09 = readJsonObject(paths.step09) as unknown as PersistedDbSnapshot;
  const snap10 = readJsonObject(paths.step10) as unknown as PersistedDbSnapshot;
  const snapFinal = readJsonObject(paths.final) as unknown as PersistedDbSnapshot;
  const twinChaos = readJsonObject(paths.twinChaos);
  const f4Doc = readJsonObject(paths.f4Controls);
  const bankControlsDoc = readJsonObject(paths.bankControls);
  const bankReceiptDoc = readJsonObject(paths.bankReceipt);

  const branchesObj = isRecord(summary.branches) ? summary.branches : null;
  assert(branchesObj, "summary.json missing branches object");
  const control = parseBranchRef(branchesObj.control, "branches.control", 1);
  const claimA = parseBranchRef(branchesObj.claimBatchA, "branches.claimBatchA", 3);
  const claimB = parseBranchRef(branchesObj.claimBatchB, "branches.claimBatchB", 1);
  const claimRef = parseYarnClaimRef(summary.yarnClaim);

  assert.equal(new Set([control.externalOrderId, claimA.externalOrderId, claimB.externalOrderId]).size, 3, "P1-05 requires 3 distinct externalOrderIds");
  assert.equal(new Set([control.orderId, claimA.orderId, claimB.orderId]).size, 3, "P1-05 requires 3 distinct orderIds");
  assert.equal(new Set([control.packageId, claimA.packageId, claimB.packageId]).size, 3, "P1-05 requires 3 distinct packageIds");
  assert.equal(new Set([control.reviewId, claimA.reviewId, claimB.reviewId]).size, 3, "P1-05 requires 3 distinct reviewIds");
  assert.equal(new Set([control.bagCode, claimA.bagCode, claimB.bagCode]).size, 3, "P1-05 requires 3 distinct bagCodes");
  assert.equal(new Set([control.trackingNo, claimA.trackingNo, claimB.trackingNo]).size, 3, "P1-05 requires 3 distinct trackingNos");
  assert.notEqual(control.fulfillWeaverId, claimA.fulfillWeaverId, "control and claimBatchA must use distinct weavers");
  assert.equal(claimA.fulfillWeaverId, claimB.fulfillWeaverId, "claimBatchA and claimBatchB must share wClaim weaver");
  assert.equal(claimRef.fulfillWeaverId, claimA.fulfillWeaverId, "yarnClaim.fulfillWeaverId must equal wClaim weaver");

  const wCtrlId = control.fulfillWeaverId;
  const wClaimId = claimA.fulfillWeaverId;
  const branchEntries: ReadonlyArray<[string, BranchRef]> = [
    ["control", control],
    ["claimBatchA", claimA],
    ["claimBatchB", claimB],
  ];

  const chain = isRecord(summary.chain) ? summary.chain : {};
  const batchId = String(chain.settlementBatchId ?? "");
  const returnedWeaverId = String(chain.returnedPayeeWeaverId ?? "usr_w_live_01");
  const returnedRetainedFen = Number(chain.returnedPayeeRetainedFen ?? 6000);
  assert(batchId, "summary.json missing chain.settlementBatchId");

  assertBlindQcAndOffers(snapFinal, branchEntries);
  assertTwinThreeBookings({ twinChaos, branches: branchEntries });
  checksPassed.push("p1_05_distinct_entities_blind_qc_and_twin_bookings");

  const allSnapshots: ReadonlyArray<readonly [string, PersistedDbSnapshot]> = [
    ["step05", snap05],
    ["step06", snap06],
    ["step07", snap07],
    ["step08", snap08],
    ["step09", snap09],
    ["step10", snap10],
    ["final", snapFinal],
  ];
  assertP105Provenance({ doctorDoc, summary, allSnapshots });
  assertNonNegativeYarnPoolAcrossAllSnapshots(allSnapshots, returnedWeaverId);
  for (const [label, snap] of allSnapshots) {
    assertZeroUnlinkedLiabilityAndBalanced(snap.collections.ledgerEntries ?? [], label);
    assert.equal(
      (snap.collections.ledgerEntries ?? []).filter((e) => e.eventType === "quality_refund").length,
      0,
      `${label}: unexpected quality_refund entry`,
    );
  }
  for (const [label, filePath] of [
    ["step05", paths.step05],
    ["step06", paths.step06],
    ["step07", paths.step07],
    ["step08", paths.step08],
    ["step09", paths.step09],
    ["step10", paths.step10],
  ] as const) {
    const snapAudit = verifyPersistedDoubleEntryLedger(filePath);
    assert.equal(snapAudit.unbalancedEntryIds.length, 0, `${label}: unbalanced entries ${JSON.stringify(snapAudit.unbalancedEntryIds)}`);
    assert.equal(snapAudit.accountDrifts.length, 0, `${label}: account drifts ${JSON.stringify(snapAudit.accountDrifts)}`);
    assert.equal(snapAudit.negativeWalletCount, 0, `${label}: negative wallet detected`);
    assert.equal(snapAudit.totalDebitFen, snapAudit.totalCreditFen, `${label}: ledger debit != credit`);
  }
  const seedClaim05 = (snap05.collections.yarnClaims ?? []).find((c) => c._id === SEED_YARN_CLAIM_ID);
  if (seedClaim05) {
    assert.equal(seedClaim05.status, "confirmed", "step05: seed yarnClaim must stay confirmed");
    assert.equal(seedClaim05.exportBatchId, undefined, "step05: seed yarnClaim must have no exportBatchId");
    for (const [label, snap] of allSnapshots.slice(1)) {
      const seedCur = (snap.collections.yarnClaims ?? []).find((c) => c._id === SEED_YARN_CLAIM_ID);
      assert.deepEqual(seedCur, seedClaim05, `${label}: seed yarnClaim mutated after step05`);
    }
  }

  assert.equal((snap05.collections.orderPackages ?? []).find((p) => p._id === control.packageId)?.status, "shipped", "step05: control must be shipped");
  assert.equal((snap05.collections.orderPackages ?? []).find((p) => p._id === claimA.packageId)?.status, "shipped", "step05: claimBatchA must be shipped");
  assert.equal((snap05.collections.orderPackages ?? []).find((p) => p._id === claimB.packageId)?.status, "making", "step05: claimBatchB must stay making");
  assert(
    (snap05.collections.shipments ?? []).every((s) => s.packageId !== claimB.packageId || s.pickedUpAt === undefined),
    "step05: claimBatchB must not have pickedUpAt yet",
  );
  assert.equal((snap05.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue_yarn:${claimB.packageId}`).length, 0, "step05: claimBatchB must have no yarn accrual yet");
  assert.equal(Number((snap05.collections.weaverAccounts ?? []).find((a) => a.userId === wCtrlId)?.yarnPoolBalanceFen), 400, "step05: wControl yarnPoolBalanceFen must be 400");
  assert.equal(Number((snap05.collections.weaverAccounts ?? []).find((a) => a.userId === wCtrlId)?.payableBalanceFen ?? 0), 0, "step05: wControl payableBalanceFen must be 0");
  assert.equal(Number((snap05.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId)?.yarnPoolBalanceFen), 1200, "step05: wClaim yarnPoolBalanceFen must be 1200");
  assert.equal(Number((snap05.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId)?.payableBalanceFen ?? 0), 0, "step05: wClaim payableBalanceFen must be 0");
  assertSavedDraftEquals((snap05.collections.users ?? []).find((u) => u._id === wClaimId), { "YARN-WHITE-01": 2 }, "step05");
  assert.equal(getNonSeedYarnClaims(snap05).length, 0, "step05: expected 0 non-seed yarnClaims");
  assert.equal(getNonSeedYarnEntries(snap05).length, 0, "step05: expected 0 non-seed yarn_out entries");
  checksPassed.push("p1_05_pre_threshold_2skeins_and_draft");

  const claimBShip06 = (snap06.collections.shipments ?? []).find((s) => s.packageId === claimB.packageId);
  assert.equal((snap06.collections.orderPackages ?? []).find((p) => p._id === claimB.packageId)?.status, "shipped", "step06: claimBatchB must be shipped");
  assert(claimBShip06 && typeof claimBShip06.pickedUpAt === "number" && claimBShip06.pickedUpAt > 0, "step06: claimBatchB missing pickedUpAt");
  const claims06 = getNonSeedYarnClaims(snap06);
  assert.equal(claims06.length, 1, `step06: expected 1 non-seed yarnClaim, got ${claims06.length}`);
  const claim06 = claims06[0]!;
  assert(typeof claim06.createdAt === "number" && Number.isSafeInteger(claim06.createdAt), "step06: claim.createdAt must be integer");
  assert.equal(
    claimRef.weekKey,
    formatCstWeekKey(claim06.createdAt),
    `step06: yarnClaim.weekKey (${claimRef.weekKey}) must match claim.createdAt CST week (${formatCstWeekKey(claim06.createdAt)})`,
  );
  assert.equal(
    claimRef.nextWeekKey,
    formatCstWeekKey(claim06.createdAt + 7 * 86_400_000),
    `step06: yarnClaim.nextWeekKey (${claimRef.nextWeekKey}) must match claim.createdAt + 7d CST week (${formatCstWeekKey(claim06.createdAt + 7 * 86_400_000)})`,
  );
  const claimExpectedCore = {
    claimId: claimRef.claimId,
    weaverId: wClaimId,
    weekKey: claimRef.weekKey,
    sendAddrId: claimRef.sendAddrId,
    createdAt: claim06.createdAt,
  };
  assertClaimCoreImmutable(claim06, claimExpectedCore, "step06");
  assert.equal(claim06.status, "confirmed", "step06: status must be confirmed");
  assert.equal(claim06.version, 1, "step06: version must be 1");
  assert.equal(claim06.exportBatchId, undefined, "step06: exportBatchId must be undefined");
  assert.equal(claim06.receivedConfirmedAt, undefined, "step06: receivedConfirmedAt must be undefined");
  assert.equal(
    (snap06.collections.yarnClaims ?? []).filter((c) => c.exportBatchId === claimRef.exportBatchId).length,
    0,
    "step06: no yarnClaim may carry exportBatchId before export",
  );
  assertSavedDraftEquals((snap06.collections.users ?? []).find((u) => u._id === wClaimId), {}, "step06");
  assert.equal(Number((snap06.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId)?.yarnPoolBalanceFen), 70, "step06: wClaim yarnPoolBalanceFen must be 70");
  assert.equal(Number((snap06.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId)?.payableBalanceFen ?? 0), 0, "step06: wClaim payableBalanceFen must be 0");
  assert(claim06.createdAt >= Number(claimBShip06.pickedUpAt), "step06: claim.createdAt must be >= claimBatchB pickedUpAt");
  const yarnOutKey = `yarn_out:${claimRef.claimId}`;
  const yarnOut06 = assertLedgerLines(
    snap06.collections.ledgerEntries ?? [],
    yarnOutKey,
    [
      ["LIAB_YARN_POOL", 1530, 0, wClaimId],
      ["LIAB_SUPPLIER_PAYABLE", 0, 1470, undefined],
      ["EXP_MATERIAL_COST", 0, 60, undefined],
    ],
    "step06",
  );
  assert.equal(yarnOut06.eventType, "yarn_out", "step06: yarn_out eventType mismatch");
  assert.equal(yarnOut06.bizId, claimRef.claimId, "step06: yarn_out bizId mismatch");
  assert.equal(yarnOut06.payeeId, wClaimId, "step06: yarn_out payeeId mismatch");
  assert.equal(yarnOut06.createdAt, claim06.createdAt, "step06: yarn_out.createdAt must equal claim.createdAt");
  assert.equal(getNonSeedYarnEntries(snap06).length, 1, "step06: expected exactly 1 non-seed yarn entry");

  const normWeek = normalizeWeekKey(claimRef.weekKey);
  const claims07 = getNonSeedYarnClaims(snap07);
  assert.equal(claims07.length, 1, "step07: expected 1 non-seed yarnClaim");
  const claim07 = claims07[0]!;
  assertClaimCoreImmutable(claim07, claimExpectedCore, "step07");
  assert.equal(claim07.status, "dispatched", "step07: status must be dispatched");
  assert.equal(claim07.version, 2, "step07: version must be 2");
  assert.equal(claim07.exportBatchId, claimRef.exportBatchId, "step07: exportBatchId mismatch");
  assert.equal(claim07.receivedConfirmedAt, undefined, "step07: receivedConfirmedAt must be undefined");
  const batchMatch = new RegExp(`^YARN_${normWeek}_(\\d{8})(?:_\\d+)?$`).exec(claimRef.exportBatchId);
  assert(batchMatch, `step07: invalid exportBatchId format "${claimRef.exportBatchId}" for week ${normWeek}`);
  const manifests07 = (snap07.collections.config ?? []).filter(
    (c) => c.kind === "yarn_export_manifest" || String(c._id ?? "").startsWith("yarnExport_"),
  );
  assert.equal(manifests07.length, 1, `step07: expected exactly 1 yarn_export_manifest, got ${manifests07.length}`);
  const manifestDoc = manifests07[0]!;
  assert.equal(manifestDoc._id, `yarnExport_${claimRef.exportBatchId}`, `step07: missing config yarnExport_${claimRef.exportBatchId}`);
  const manifestVal = isRecord(manifestDoc.value) ? manifestDoc.value : manifestDoc;
  assert.equal(manifestDoc.kind, "yarn_export_manifest", "step07: manifest kind mismatch");
  assert.equal(manifestVal.exportBatchId, claimRef.exportBatchId, "step07: manifest exportBatchId mismatch");
  assert.equal(manifestVal.weekKey, normWeek, "step07: manifest weekKey mismatch");
  assert.deepEqual(manifestVal.claimIds, [claimRef.claimId], "step07: manifest claimIds mismatch");
  assert.deepEqual(manifestVal.skippedMissingAddressClaimIds, [], "step07: manifest skippedMissingAddressClaimIds must be empty");
  const manifestCreatedAt = manifestVal.createdAt;
  assert(typeof manifestCreatedAt === "number" && Number.isSafeInteger(manifestCreatedAt) && manifestCreatedAt > claim06.createdAt, "step07: manifest.createdAt must be > claim.createdAt");
  assert.equal(batchMatch[1], formatCstCompactYmd(manifestCreatedAt), "step07: exportBatchId date must match manifest.createdAt CST date");
  for (const key of ["exportBatchId", "weekKey", "claimIds", "skippedMissingAddressClaimIds", "createdAt"] as const) {
    if (key in manifestDoc && manifestDoc[key] !== undefined) {
      assert.deepEqual(manifestDoc[key], manifestVal[key], `step07: manifest top-level ${key} contradicts value.${key}`);
    }
  }
  const assertSupplierAudits = (audits: ReadonlyArray<Record<string, unknown>>, label: string) => {
    const expAuds = audits
      .filter((a) => a.action === "exportSupplierYarnCsv")
      .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
    const redAuds = audits.filter((a) => a.action === "redownloadSupplierYarnCsv");
    assert.equal(expAuds.length, 2, `${label}: expected exactly 2 exportSupplierYarnCsv audits (1 claim + 0 repeat), got ${expAuds.length}`);
    assert.equal(redAuds.length, 1, `${label}: expected exactly 1 redownloadSupplierYarnCsv audit, got ${redAuds.length}`);
    const [expFirst, expRepeat] = expAuds as [Record<string, unknown>, Record<string, unknown>];
    const redAud = redAuds[0]!;
    assert(
      expFirst.targetId === claimRef.exportBatchId && EXACT_ONE_CLAIM_RE.test(String(expFirst.summary ?? "")),
      `${label}: first exportSupplierYarnCsv audit must match ${claimRef.exportBatchId} with 1 claim`,
    );
    assert(
      EXACT_ZERO_CLAIM_RE.test(String(expRepeat.summary ?? "")),
      `${label}: repeat exportSupplierYarnCsv audit must record 0 claims, got "${String(expRepeat.summary ?? "")}"`,
    );
    assert(
      redAud.targetId === claimRef.exportBatchId && EXACT_ONE_CLAIM_RE.test(String(redAud.summary ?? "")),
      `${label}: redownloadSupplierYarnCsv audit must match ${claimRef.exportBatchId} with 1 claim`,
    );
    assert(
      typeof expFirst.createdAt === "number" && typeof redAud.createdAt === "number" && typeof expRepeat.createdAt === "number" &&
        claimExpectedCore.createdAt < expFirst.createdAt && expFirst.createdAt <= redAud.createdAt && expFirst.createdAt <= expRepeat.createdAt,
      `${label}: supplier audit timestamp order invalid`,
    );
  };
  assertSupplierAudits(snap07.collections.auditLog ?? [], "step07");
  assertSupplierAudits(snapFinal.collections.auditLog ?? [], "final");
  const wClaimUser07 = (snap07.collections.users ?? []).find((u) => u._id === wClaimId);
  const addrDoc07 = (snap07.collections.addresses ?? []).find((a) => a._id === claimRef.sendAddrId && a.ownerUserId === wClaimId);
  assert(wClaimUser07 && typeof wClaimUser07.weaverNo === "string", "step07: missing wClaim user doc");
  assert(addrDoc07, `step07: missing sendAddrId ${claimRef.sendAddrId}`);
  const addrDocFinal = (snapFinal.collections.addresses ?? []).find((a) => a._id === claimRef.sendAddrId && a.ownerUserId === wClaimId);
  assert.deepEqual(addrDocFinal, addrDoc07, "final: sendAddrId missing or mutated after step07");
  assertSupplierYarnCsvRedacted({
    csvText: fs.readFileSync(paths.supplierCsv, "utf8"),
    exportBatchId: claimRef.exportBatchId,
    claimId: claimRef.claimId,
    addrDoc: addrDoc07,
    weaverNo: wClaimUser07.weaverNo,
  });
  assert.equal(Number((snap07.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId)?.yarnPoolBalanceFen), 70, "step07: export must not double-debit yarn pool");

  const claims08 = getNonSeedYarnClaims(snap08);
  assert.equal(claims08.length, 1, "step08: expected 1 non-seed yarnClaim");
  const claim08 = claims08[0]!;
  assertClaimCoreImmutable(claim08, claimExpectedCore, "step08");
  assert.equal(claim08.status, "received", "step08: status must be received");
  assert.equal(claim08.version, 3, "step08: version must be 3");
  assert.equal(claim08.exportBatchId, claimRef.exportBatchId, "step08: exportBatchId mismatch");
  assert(
    typeof claim08.receivedConfirmedAt === "number" && Number.isSafeInteger(claim08.receivedConfirmedAt) && claim08.receivedConfirmedAt > manifestCreatedAt,
    "step08: receivedConfirmedAt must be numeric integer > manifest.createdAt",
  );
  const receivedConfirmedAt: number = claim08.receivedConfirmedAt;
  assert.equal(Number((snap08.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId)?.yarnPoolBalanceFen), 70, "step08: receive confirm must not double-debit yarn pool");
  checksPassed.push("p1_05_three_way_claim_supplier_csv_and_receive_parity");

  assertP105BranchOwnershipAndChronology({
    summary,
    branchEntries,
    allSnapshots,
    snap05,
    snap06,
    snap10,
    snapFinal,
    claimCreatedAt: claim06.createdAt,
    batchId,
  });

  for (const [label, br] of branchEntries) {
    assert.equal((snap09.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "shipped", `step09: ${label} must stay shipped`);
    assert.equal((snap09.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.signedAt, undefined, `step09: ${label} signedAt must be undefined`);
    assert.equal((snap09.collections.shipments ?? []).find((s) => s.packageId === br.packageId)?.status, "in_transit", `step09: ${label} ship must stay in_transit`);
  }
  const zero09 = (snap09.collections.auditLog ?? []).find(
    (e) =>
      e.action === "importDouyinLogistics" &&
      EXACT_ZERO_PICKUP_RE.test(String(e.summary ?? "")) &&
      EXACT_ZERO_SIGN_RE.test(String(e.summary ?? "")) &&
      typeof e.createdAt === "number" &&
      Number.isSafeInteger(e.createdAt) &&
      e.createdAt >= receivedConfirmedAt,
  );
  assert(zero09, "step09: missing independent zero-sign audit entry with timestamp >= step08 receivedConfirmedAt");
  const logImports = (snapFinal.collections.auditLog ?? []).filter((e) => e.action === "importDouyinLogistics");
  const zeroAfter08 = logImports.find(
    (e) =>
      EXACT_ZERO_PICKUP_RE.test(String(e.summary ?? "")) &&
      EXACT_ZERO_SIGN_RE.test(String(e.summary ?? "")) &&
      typeof e.createdAt === "number" &&
      e.createdAt >= receivedConfirmedAt,
  );
  const posImport = logImports.find((e) => EXACT_THREE_SIGN_RE.test(String(e.summary ?? "")));
  assert(
    zeroAfter08 && posImport && typeof zeroAfter08.createdAt === "number" && typeof posImport.createdAt === "number" &&
      zeroAfter08.createdAt < posImport.createdAt,
    "Missing independent Step 9 zero-sign control strictly after receivedConfirmedAt and before 3-sign import",
  );

  assertP105BranchOwnershipAndChronology({
    summary,
    branchEntries,
    allSnapshots,
    snap05,
    snap06,
    snap10,
    snapFinal,
    claimCreatedAt: claim06.createdAt,
    batchId,
  });

  for (const [label, br] of branchEntries) {
    assert.equal((snap10.collections.orderPackages ?? []).find((p) => p._id === br.packageId)?.status, "settled_ready", `step10: ${label} must be settled_ready`);
    assert.equal((snap10.collections.ledgerEntries ?? []).filter((e) => e._id === `accrue:${br.packageId}`).length, 1, `step10: ${label} must have 1 accrue entry`);
  }
  assert.equal(Number((snap10.collections.weaverAccounts ?? []).find((a) => a.userId === wCtrlId)?.payableBalanceFen), 2800, "step10: wControl payable must be 2800");
  assert.equal(Number((snap10.collections.weaverAccounts ?? []).find((a) => a.userId === wCtrlId)?.yarnPoolBalanceFen), 400, "step10: wControl yarnPool must be 400");
  assert.equal(Number((snap10.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId)?.payableBalanceFen), 11200, "step10: wClaim payable must be 11200 (unaffected by yarn claim)");
  assert.equal(Number((snap10.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId)?.yarnPoolBalanceFen), 70, "step10: wClaim yarnPool must remain 70");

  for (const [lbl, snap] of [["step07", snap07], ["step08", snap08], ["step09", snap09], ["step10", snap10], ["final", snapFinal]] as const) {
    const yo = (snap.collections.ledgerEntries ?? []).find((e) => e._id === yarnOutKey);
    assert.deepEqual(yo, yarnOut06, `${lbl}: yarn_out entry mutated across snapshots`);
    assert.equal(getNonSeedYarnEntries(snap).length, 1, `${lbl}: expected exactly 1 non-seed yarn entry (no double yarn_out or yarn_refund)`);
    const sameBatch = (snap.collections.yarnClaims ?? []).filter((c) => c.exportBatchId === claimRef.exportBatchId);
    assert.equal(sameBatch.length, 1, `${lbl}: expected exactly 1 yarnClaim with exportBatchId ${claimRef.exportBatchId}`);
    assert.equal(sameBatch[0]?._id, claimRef.claimId, `${lbl}: unexpected claim sharing exportBatchId`);
    const manifests = (snap.collections.config ?? []).filter(
      (c) => c.kind === "yarn_export_manifest" || String(c._id ?? "").startsWith("yarnExport_"),
    );
    assert.equal(manifests.length, 1, `${lbl}: expected exactly 1 yarn_export_manifest`);
    assert.deepEqual(manifests[0], manifestDoc, `${lbl}: yarn_export_manifest mutated after step07`);
  }
  for (const [lbl, snap] of [["step09", snap09], ["step10", snap10], ["final", snapFinal]] as const) {
    const claims = getNonSeedYarnClaims(snap);
    assert.equal(claims.length, 1, `${lbl}: expected exactly 1 non-seed yarnClaim`);
    assert.deepEqual(claims[0], claim08, `${lbl}: yarnClaim mutated after step08 receipt`);
  }

  assertF4ControlsDoc(f4Doc);
  await replayDefaultF4ClawbackRejection(snap08, wClaimId, claimB.packageId);
  checksPassed.push("p1_05_f4_negative_floor_and_quality_refund_clawback_rejected");

  const clockChecks = isRecord(summary.clockChecks) ? summary.clockChecks : {};
  assert(
    typeof clockChecks.clockSamplingDeltaMs === "number" && clockChecks.clockSamplingDeltaMs >= 0 && clockChecks.clockSamplingDeltaMs < 5000,
    `Clock sampling delta out of bounds: ${String(clockChecks.clockSamplingDeltaMs)}`,
  );
  const externalSignMs = Number(clockChecks.externalSignMs);
  const reconcileNowMs = Number(clockChecks.reconcileNowMs);

  const finalLedger = snapFinal.collections.ledgerEntries ?? [];
  const batchDoc = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchDoc && batchDoc.status === "paid", `Paid settlement batch ${batchId} missing`);
  assert.equal(Number(batchDoc.totalAmountFen), 20000, "final batch totalAmountFen must be 20000");
  assert(Number(claim08.receivedConfirmedAt) <= Number(batchDoc.paidAt), "receivedConfirmedAt must be <= batch.paidAt");
  const batchItems = Array.isArray(batchDoc.items) ? batchDoc.items.filter(isRecord) : [];
  assert.equal(batchItems.length, 3, `Expected 3 batch items, got ${batchItems.length}`);
  const seedItem = batchItems.find((i) => i.weaverId === returnedWeaverId);
  const ctrlItem = batchItems.find((i) => i.weaverId === wCtrlId);
  const claimItem = batchItems.find((i) => i.weaverId === wClaimId);
  assert(seedItem && seedItem.status === "failed" && Number(seedItem.amountFen) === returnedRetainedFen, "seed batch item mismatch");
  assert(ctrlItem && ctrlItem.status === "paid" && Number(ctrlItem.amountFen) === 2800 && JSON.stringify(ctrlItem.packageIds) === JSON.stringify([control.packageId]), "control batch item mismatch");
  assert(
    claimItem && claimItem.status === "paid" && Number(claimItem.amountFen) === 11200 &&
      Array.isArray(claimItem.packageIds) &&
      JSON.stringify([...claimItem.packageIds].map(String).sort()) === JSON.stringify([claimA.packageId, claimB.packageId].sort()),
    "wClaim batch item mismatch",
  );

  assertP105BranchOwnershipAndChronology({
    summary,
    branchEntries,
    allSnapshots,
    snap05,
    snap06,
    snap10,
    snapFinal,
    claimCreatedAt: claim06.createdAt,
    batchId,
  });

  for (const [label, br] of branchEntries) {
    const ord = (snapFinal.collections.orders ?? []).find((o) => o._id === br.orderId);
    const pkg = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === br.packageId);
    const ship = (snapFinal.collections.shipments ?? []).find((s) => s.packageId === br.packageId);
    const stk = (snapFinal.collections.bagStickers ?? []).find((s) => s.code === br.bagCode);
    assert(ord && ord.status === "fulfilled" && Number(ord.totalPaidFen) === br.qty * 5800, `${label}: order mismatch`);
    assert(pkg && pkg.status === "settled" && pkg.settledBatchId === batchId && pkg.assignedWeaverId === br.fulfillWeaverId, `${label}: pkg mismatch`);
    assert(ship && ship.trackingNo === br.trackingNo && ship.status === "signed" && Number(ship.labelVerifiedAt) > 0, `${label}: ship mismatch`);
    assert(stk && stk.status === "bound" && stk.boundPackageId === br.packageId && stk.weaverId === br.fulfillWeaverId, `${label}: bagSticker mismatch`);
    assertFreightReconciliationDelta({ externalNetFreightFen: 350, shipmentShippingCostFen: Number(ship.shippingCostFen ?? 0), ledgerEntries: finalLedger, pkgId: br.packageId });
    assertExternalSignBackPropagated({
      pkgDoc: pkg,
      shipDoc: ship,
      orderDoc: ord,
      auditLog: snapFinal.collections.auditLog ?? [],
      externalSignMs,
      reconcileNowMs,
      pkgId: br.packageId,
      allowedPackageStatuses: ["settled"],
      allowedOrderStatuses: ["fulfilled"],
    });
  }

  const wCtrlEntries = finalLedger.filter((e) => e.bizId === control.packageId || e.payeeId === wCtrlId || (Array.isArray(e.lines) && e.lines.some((l) => isRecord(l) && l.subAccountId === wCtrlId)));
  assert.equal(wCtrlEntries.length, 4, `Expected 4 ledger entries for wControl, got ${wCtrlEntries.length}`);
  assertLedgerLines(wCtrlEntries, `accrue_yarn:${control.packageId}`, [["EXP_MATERIAL_COST", 400, 0, undefined], ["LIAB_YARN_POOL", 0, 400, wCtrlId]], "control");
  assertLedgerLines(wCtrlEntries, `ship_fee:${control.packageId}`, [["EXP_SHIPPING_PLATFORM", 350, 0, undefined], ["ASSET_DOUYIN_AR", 0, 350, undefined]], "control");
  assertLedgerLines(wCtrlEntries, `accrue:${control.packageId}`, [["EXP_CRAFT_COST", 2800, 0, undefined], ["LIAB_WEAVER_PAYABLE", 0, 2800, wCtrlId]], "control");
  assertLedgerLines(wCtrlEntries, `payout:${batchId}:${wCtrlId}`, [["LIAB_WEAVER_PAYABLE", 2800, 0, wCtrlId], ["ASSET_BANK_CASH", 0, 2800, undefined]], "control");

  const wClaimEntries = finalLedger.filter((e) => e.bizId === claimA.packageId || e.bizId === claimB.packageId || e.bizId === claimRef.claimId || e.payeeId === wClaimId || (Array.isArray(e.lines) && e.lines.some((l) => isRecord(l) && l.subAccountId === wClaimId)));
  assert.equal(wClaimEntries.length, 8, `Expected 8 ledger entries for wClaim, got ${wClaimEntries.length}`);
  assertLedgerLines(wClaimEntries, `accrue_yarn:${claimA.packageId}`, [["EXP_MATERIAL_COST", 1200, 0, undefined], ["LIAB_YARN_POOL", 0, 1200, wClaimId]], "claimA");
  assertLedgerLines(wClaimEntries, `ship_fee:${claimA.packageId}`, [["EXP_SHIPPING_PLATFORM", 350, 0, undefined], ["ASSET_DOUYIN_AR", 0, 350, undefined]], "claimA");
  assertLedgerLines(wClaimEntries, `accrue_yarn:${claimB.packageId}`, [["EXP_MATERIAL_COST", 400, 0, undefined], ["LIAB_YARN_POOL", 0, 400, wClaimId]], "claimB");
  assertLedgerLines(wClaimEntries, `ship_fee:${claimB.packageId}`, [["EXP_SHIPPING_PLATFORM", 350, 0, undefined], ["ASSET_DOUYIN_AR", 0, 350, undefined]], "claimB");
  assertLedgerLines(wClaimEntries, yarnOutKey, [["LIAB_YARN_POOL", 1530, 0, wClaimId], ["LIAB_SUPPLIER_PAYABLE", 0, 1470, undefined], ["EXP_MATERIAL_COST", 0, 60, undefined]], "claim");
  assertLedgerLines(wClaimEntries, `accrue:${claimA.packageId}`, [["EXP_CRAFT_COST", 8400, 0, undefined], ["LIAB_WEAVER_PAYABLE", 0, 8400, wClaimId]], "claimA");
  assertLedgerLines(wClaimEntries, `accrue:${claimB.packageId}`, [["EXP_CRAFT_COST", 2800, 0, undefined], ["LIAB_WEAVER_PAYABLE", 0, 2800, wClaimId]], "claimB");
  assertLedgerLines(wClaimEntries, `payout:${batchId}:${wClaimId}`, [["LIAB_WEAVER_PAYABLE", 11200, 0, wClaimId], ["ASSET_BANK_CASH", 0, 11200, undefined]], "claim");

  const finalCtrlAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === wCtrlId);
  const finalClaimAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === wClaimId);
  assert.equal(Number(finalCtrlAcc?.payableBalanceFen), 0, "final: wControl payable must be 0");
  assert.equal(Number(finalCtrlAcc?.yarnPoolBalanceFen), 400, "final: wControl yarnPool must be 400");
  assert.equal(Number(finalClaimAcc?.payableBalanceFen), 0, "final: wClaim payable must be 0");
  assert.equal(Number(finalClaimAcc?.yarnPoolBalanceFen), 70, "final: wClaim yarnPool must be 70");
  const retAcc = (snapFinal.collections.weaverAccounts ?? []).find((a) => a.userId === returnedWeaverId);
  assert(retAcc && Number(retAcc.payableBalanceFen) === returnedRetainedFen, "Returned seed weaver balance mismatch");
  const seedPkgIds = Array.isArray(seedItem.packageIds) ? seedItem.packageIds.map(String).filter(Boolean) : [];
  assert(seedPkgIds.length >= 1, "Returned seed batch item must reference >= 1 packageId");
  for (const pid of seedPkgIds) {
    const rpkg = (snapFinal.collections.orderPackages ?? []).find((p) => p._id === pid);
    assert(rpkg, `Returned seed package ${pid} missing in final orderPackages`);
    assert.equal(rpkg.assignedWeaverId, returnedWeaverId, `Returned seed package ${pid} assignedWeaverId mismatch`);
    assert.equal(rpkg.status, "settled_ready", `Returned seed package ${pid} must stay settled_ready`);
    assert.equal(rpkg.settledBatchId, undefined, `Returned seed package ${pid} must not carry settledBatchId`);
  }
  assert.equal(
    (snapFinal.collections.orderPackages ?? []).filter((p) => p.settledBatchId === batchId && p.assignedWeaverId === returnedWeaverId).length,
    0,
    `Returned seed weaver ${returnedWeaverId} must have 0 packages settled in ${batchId}`,
  );
  assert.equal(
    finalLedger.filter((e) => e.eventType === "payout" && e.payeeId === returnedWeaverId && e.settlementBatchId === batchId).length,
    0,
    `Returned seed weaver ${returnedWeaverId} must have 0 payout ledger entries for ${batchId}`,
  );
  const activeBatches = (snapFinal.collections.settlementBatches ?? []).filter((b) => b.status !== "voided");
  assert.equal(activeBatches.length, 1, `Expected 1 active settlementBatch, got ${activeBatches.length}`);

  const previewAudit = isRecord(summary.previewAudit) ? summary.previewAudit : {};
  const previewSpy = isRecord(previewAudit.spy) ? previewAudit.spy : {};
  const previewCalls = Array.isArray(previewSpy.calls) ? previewSpy.calls.filter(isRecord) : [];
  const firstUrls = Array.isArray(previewCalls[0]?.urls) ? previewCalls[0].urls.map(String) : [];
  assert(firstUrls.length >= 2 && firstUrls[0] && firstUrls[1], "Missing preview URLs in previewAudit");
  assertRealPreviewSpyAndShots({
    spy: previewSpy,
    expectedUrls: [firstUrls[0], firstUrls[1]],
    cardShotBytes: fs.readFileSync(paths.cardShot),
    frontPreviewShotBytes: fs.readFileSync(paths.frontPreview),
    sidePreviewShotBytes: fs.readFileSync(paths.sidePreview),
  });
  const modalAudit = assertRealModalSpy(summary.modalAudit, 2);
  assert(modalAudit.titles.every((t) => t === "退出审核"), `Expected reviewer exit modal title "退出审核", got ${JSON.stringify(modalAudit.titles)}`);
  checksPassed.push("unmocked_preview_and_modal");

  const redactedCsvText = fs.readFileSync(paths.redactedCsv, "utf8");
  assertRedactedBankCsvMatchesBatch({ redactedCsvText, batchDoc, snap: snapFinal, expectedBatchId: batchId });
  const bankNegativeControlsRejected = assertBankNegativeControlsAllRejected(bankControlsDoc);
  assertRedactedBankReturnReceiptMatchesBatch({ bankReceiptDoc, redactedCsvText, batchDoc, snap: snapFinal, expectedBatchId: batchId });
  checksPassed.push("bank_csv_controls_and_timestamps");

  assertFinalReconcileResponse(summary.dailyReconcile, 3);
  const ledgerAudit = verifyPersistedDoubleEntryLedger(paths.final);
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
    rawResults: [fs.readFileSync(paths.mpConsole, "utf8")],
    requiredProbeMarkers: consoleProbesVerified,
  });
  checksPassed.push("mp_console_verified_clean");

  return {
    financialSummary: {
      orderPaidFen: 29000,
      yarnAccrualFen: 2000,
      freightNetFen: 1050,
      craftFeeFen: 14000,
      settledPaidFen: 14000,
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
