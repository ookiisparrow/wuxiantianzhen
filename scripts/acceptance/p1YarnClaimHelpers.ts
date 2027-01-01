import assert from "node:assert/strict";
import { parseCsvText, type PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import { isRecord } from "./types.ts";

export interface P105BranchRefLike {
  externalOrderId: string;
  orderId: string;
  packageId: string;
  fulfillWeaverId: string;
  reviewId: string;
  bagCode: string;
  trackingNo: string;
  qty: number;
}

export const EXPECTED_SUPPLIER_CSV_HEADER = [
  "批次号", "申领单号", "收件人", "手机号", "省份", "城市", "区县", "详细地址", "供应商标准编码", "数量", "备注",
] as const;

export const EXPECTED_P105_CLAIM_ITEMS = [
  { yarnCode: "YARN-WHITE-01", supplierSkuCode: "JZH-4P-001", qty: 2, unitWeightG: 50, unitCostFen: 400 },
  { yarnCode: "YARN-PINK-02", supplierSkuCode: "JZH-4P-002", qty: 1, unitWeightG: 50, unitCostFen: 420 },
] as const;

export function assertRawSupplierYarnCsvMatchesAddress(params: {
  exportCsvBuf: Buffer;
  redownloadCsvBuf: Buffer;
  exportBatchId: string;
  claimId: string;
  addrDoc: Record<string, unknown>;
  weaverNo: string;
  expectedRawPhone: string;
}): void {
  const { exportCsvBuf, redownloadCsvBuf, exportBatchId, claimId, addrDoc, weaverNo, expectedRawPhone } = params;
  assert(
    exportCsvBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) &&
      !exportCsvBuf.subarray(3, 6).equals(Buffer.from([0xef, 0xbb, 0xbf])),
    "Raw supplier CSV must carry exactly one UTF-8 BOM",
  );
  assert(exportCsvBuf.equals(redownloadCsvBuf), "Raw supplier redownloaded CSV bytes differ from first export");
  assert(/^1[3-9]\d{9}$/.test(expectedRawPhone), `expectedRawPhone must be unmasked 11-digit mobile, got "${expectedRawPhone}"`);
  assert.equal(
    String(addrDoc.contactPhone ?? ""),
    expectedRawPhone,
    `Raw address contactPhone mismatch against expectedRawPhone`,
  );
  const rows = parseCsvText(exportCsvBuf.toString("utf8").replace(/^\uFEFF/, "")).filter((r) => r.some((c) => c.trim() !== ""));
  assert.equal(rows.length, 3, `Raw supplier CSV: expected header + 2 rows, got ${rows.length}`);
  assert.deepEqual(rows[0], [...EXPECTED_SUPPLIER_CSV_HEADER], `Raw supplier CSV: unexpected header ${JSON.stringify(rows[0])}`);
  const expectedMemo = `无限天真代发·${weaverNo}`;
  for (let i = 0; i < EXPECTED_P105_CLAIM_ITEMS.length; i++) {
    const exp = EXPECTED_P105_CLAIM_ITEMS[i]!;
    const row = rows[i + 1]!.map((c) => c.trim());
    assert.equal(row.length, 11, `Raw supplier CSV row ${i + 1} must have 11 columns`);
    assert.equal(row[0], exportBatchId, `Raw supplier CSV row ${i + 1} batchId mismatch`);
    assert.equal(row[1], claimId, `Raw supplier CSV row ${i + 1} claimId mismatch`);
    assert.equal(row[2], String(addrDoc.contactName ?? ""), `Raw supplier CSV row ${i + 1} contactName mismatch`);
    assert(/^1[3-9]\d{9}$/.test(row[3] ?? ""), `Raw supplier CSV row ${i + 1} phone must be unmasked 11-digit mobile`);
    assert.equal(row[3], expectedRawPhone, `Raw supplier CSV row ${i + 1} raw phone mismatch against weaver address`);
    assert.equal(row[4], String(addrDoc.province ?? ""), `Raw supplier CSV row ${i + 1} province mismatch`);
    assert.equal(row[5], String(addrDoc.city ?? ""), `Raw supplier CSV row ${i + 1} city mismatch`);
    assert.equal(row[6], String(addrDoc.district ?? ""), `Raw supplier CSV row ${i + 1} district mismatch`);
    assert.equal(row[7], String(addrDoc.detail ?? ""), `Raw supplier CSV row ${i + 1} detail mismatch`);
    assert.equal(row[8], exp.supplierSkuCode, `Raw supplier CSV row ${i + 1} supplierSkuCode mismatch`);
    assert.equal(row[9], String(exp.qty), `Raw supplier CSV row ${i + 1} qty mismatch`);
    assert.equal(row[10], expectedMemo, `Raw supplier CSV row ${i + 1} memo mismatch`);
  }
}

function assertHexGitHeadPrefixMatch(actual: unknown, expected: string, label: string): void {
  const act = typeof actual === "string" ? actual.trim().toLowerCase() : "";
  const exp = expected.trim().toLowerCase();
  assert(/^[0-9a-f]{7,40}$/.test(act), `${label}: invalid gitHead "${act}"`);
  assert(
    act.startsWith(exp) || exp.startsWith(act),
    `${label}: gitHead "${act}" does not match summary.gitHead "${exp}"`,
  );
}

export function assertP105Provenance(params: {
  doctorDoc: Record<string, unknown>;
  summary: Record<string, unknown>;
  allSnapshots: ReadonlyArray<readonly [string, PersistedDbSnapshot]>;
}): void {
  const { doctorDoc, summary, allSnapshots } = params;
  const runId = typeof summary.runId === "string" ? summary.runId.trim() : "";
  const gitHead = typeof summary.gitHead === "string" ? summary.gitHead.trim() : "";
  assert(runId.length > 0 && !runId.includes(".."), `summary.json missing valid runId: "${runId}"`);
  assert(/^[0-9a-f]{7,40}$/i.test(gitHead), `summary.json missing valid gitHead: "${gitHead}"`);

  assert.equal(doctorDoc.strictAuth, true, `00-doctor.json: strictAuth must be true, got ${String(doctorDoc.strictAuth)}`);
  assert.equal(doctorDoc.runId, runId, `00-doctor.json: runId mismatch (${String(doctorDoc.runId)} != ${runId})`);
  assertHexGitHeadPrefixMatch(doctorDoc.gitHead, gitHead, "00-doctor.json");

  const sumAllowed = Array.isArray(summary.allowedOrderIds) ? summary.allowedOrderIds.map(String) : [];
  const docAllowed = Array.isArray(doctorDoc.allowedOrderIds) ? doctorDoc.allowedOrderIds.map(String) : [];
  assert.deepEqual(
    [...new Set(docAllowed)].sort(),
    [...new Set(sumAllowed)].sort(),
    "00-doctor.json: allowedOrderIds mismatch against summary.allowedOrderIds",
  );

  for (const [label, snap] of allSnapshots) {
    const rec = snap as unknown as Record<string, unknown>;
    assert.equal(rec.runId, runId, `${label}: snapshot runId mismatch (${String(rec.runId)} != ${runId})`);
    assertHexGitHeadPrefixMatch(rec.gitHead, gitHead, `${label} snapshot`);
  }
}

export function assertP105BranchOwnershipAndChronology(params: {
  summary: Record<string, unknown>;
  branchEntries: ReadonlyArray<readonly [string, P105BranchRefLike]>;
  allSnapshots: ReadonlyArray<readonly [string, PersistedDbSnapshot]>;
  snap05: PersistedDbSnapshot;
  snap06: PersistedDbSnapshot;
  snap10: PersistedDbSnapshot;
  snapFinal: PersistedDbSnapshot;
  claimCreatedAt: number;
  batchId: string;
}): void {
  const { summary, branchEntries, allSnapshots, snap05, snap06, snap10, snapFinal, claimCreatedAt, batchId } = params;
  const control = branchEntries[0]![1];
  const chain = isRecord(summary.chain) ? summary.chain : {};
  assert.equal(summary.externalOrderId, control.externalOrderId, "summary.externalOrderId must equal branches.control.externalOrderId");
  assert.equal(chain.orderId, control.orderId, "summary.chain.orderId must equal branches.control.orderId");
  assert.equal(chain.packageId, control.packageId, "summary.chain.packageId must equal branches.control.packageId");

  const finalOrders = snapFinal.collections.orders ?? [];
  const finalPkgs = snapFinal.collections.orderPackages ?? [];
  const finalIndices = snapFinal.collections.externalOrderIndex ?? [];
  const finalShips = snapFinal.collections.shipments ?? [];
  const finalLedger = snapFinal.collections.ledgerEntries ?? [];
  const snap10Ledger = snap10.collections.ledgerEntries ?? [];

  for (const [label, br] of branchEntries) {
    const ordMatches = finalOrders.filter((o) => o._id === br.orderId || o.externalOrderId === br.externalOrderId);
    assert.equal(ordMatches.length, 1, `${label}: expected 1 unique order for (${br.orderId}, ${br.externalOrderId}), got ${ordMatches.length}`);
    const ord = ordMatches[0]!;
    assert.equal(ord._id, br.orderId, `${label}: order._id mismatch`);
    assert.equal(ord.externalOrderId, br.externalOrderId, `${label}: order.externalOrderId mismatch`);
    assert.equal(Number(ord.qty), br.qty, `${label}: order.qty mismatch (${String(ord.qty)} != ${br.qty})`);
    assert.equal(Number(ord.totalPaidFen), br.qty * 5800, `${label}: order.totalPaidFen mismatch`);

    const pkgMatches = finalPkgs.filter(
      (p) =>
        p._id === br.packageId ||
        (Array.isArray(p.orderIds) && p.orderIds.map(String).includes(br.orderId)) ||
        (Array.isArray(p.externalOrderIds) && p.externalOrderIds.map(String).includes(br.externalOrderId)),
    );
    assert.equal(pkgMatches.length, 1, `${label}: expected 1 unique package for (${br.packageId}, ${br.orderId}, ${br.externalOrderId}), got ${pkgMatches.length}`);
    const pkg = pkgMatches[0]!;
    assert.equal(pkg._id, br.packageId, `${label}: package._id mismatch`);
    assert.deepEqual(Array.isArray(pkg.orderIds) ? pkg.orderIds.map(String) : [], [br.orderId], `${label}: package.orderIds mismatch`);
    assert.deepEqual(Array.isArray(pkg.externalOrderIds) ? pkg.externalOrderIds.map(String) : [], [br.externalOrderId], `${label}: package.externalOrderIds mismatch`);
    assert.equal(pkg.assignedWeaverId, br.fulfillWeaverId, `${label}: package.assignedWeaverId mismatch`);
    const snapItems = Array.isArray(pkg.itemsSnapshot) ? pkg.itemsSnapshot.filter(isRecord) : [];
    const totalSnapQty = snapItems.reduce((sum, it) => sum + Number(it.qty ?? 0), 0);
    assert.equal(totalSnapQty, br.qty, `${label}: package.itemsSnapshot qty sum (${totalSnapQty}) != ${br.qty}`);

    const extIdx = finalIndices.find((idx) => idx._id === `douyin_online:${br.externalOrderId}`);
    assert(extIdx, `${label}: missing externalOrderIndex douyin_online:${br.externalOrderId}`);
    assert.equal(extIdx.orderId, br.orderId, `${label}: externalOrderIndex.orderId mismatch`);
    assert.equal(extIdx.packageId, br.packageId, `${label}: externalOrderIndex.packageId mismatch`);

    const shipFinal = finalShips.find((s) => s.packageId === br.packageId);
    assert(
      shipFinal && typeof shipFinal.pickedUpAt === "number" && Number.isSafeInteger(shipFinal.pickedUpAt) && shipFinal.pickedUpAt > 0,
      `${label}: final shipment missing positive integer pickedUpAt`,
    );
    const pickedUpAt = shipFinal.pickedUpAt;

    const firstYarnIdx = label === "claimBatchB" ? 1 : 0;
    const yarnId = `accrue_yarn:${br.packageId}`;
    const firstSnap = allSnapshots[firstYarnIdx]![1];
    const firstYarnEntry = (firstSnap.collections.ledgerEntries ?? []).find((e) => e._id === yarnId);
    assert(
      firstYarnEntry && typeof firstYarnEntry.createdAt === "number" && Number.isSafeInteger(firstYarnEntry.createdAt),
      `${label}: missing integer createdAt on ${yarnId}`,
    );
    assert(
      firstYarnEntry.createdAt >= pickedUpAt,
      `${label}: ${yarnId} createdAt (${firstYarnEntry.createdAt}) precedes shipment pickedUpAt (${pickedUpAt})`,
    );
    if (label === "claimBatchA" || label === "claimBatchB") {
      assert(
        firstYarnEntry.createdAt <= claimCreatedAt,
        `${label}: ${yarnId} createdAt (${firstYarnEntry.createdAt}) must be <= claim.createdAt (${claimCreatedAt})`,
      );
    }
    const earlierShip = (label === "claimBatchB" ? snap06 : snap05).collections.shipments?.find((s) => s.packageId === br.packageId);
    if (earlierShip && earlierShip.pickedUpAt !== undefined) {
      assert.equal(earlierShip.pickedUpAt, pickedUpAt, `${label}: shipment pickedUpAt mutated before final`);
    }
    for (const [sLabel, snap] of allSnapshots.slice(firstYarnIdx + 1)) {
      const curYarn = (snap.collections.ledgerEntries ?? []).find((e) => e._id === yarnId);
      assert.deepEqual(curYarn, firstYarnEntry, `${sLabel}: ${yarnId} mutated across snapshots`);
    }

    const accrueId = `accrue:${br.packageId}`;
    for (const [sLabel, snap] of allSnapshots.slice(0, 5)) {
      assert.equal(
        (snap.collections.ledgerEntries ?? []).filter((e) => e._id === accrueId).length,
        0,
        `${sLabel}: premature ${accrueId} before step10`,
      );
    }
    assert(
      typeof pkg.signedAt === "number" && Number.isSafeInteger(pkg.signedAt) && pkg.signedAt > 0,
      `${label}: final package missing positive signedAt`,
    );
    const expectedEligibleAt = pkg.signedAt + 7 * 86_400_000;
    assert.equal(pkg.settleEligibleAt, expectedEligibleAt, `${label}: settleEligibleAt must equal signedAt + 7d`);
    const acc10 = snap10Ledger.find((e) => e._id === accrueId);
    const accFin = finalLedger.find((e) => e._id === accrueId);
    assert(
      acc10 && typeof acc10.createdAt === "number" && Number.isSafeInteger(acc10.createdAt),
      `${label}: step10 missing integer createdAt on ${accrueId}`,
    );
    assert(
      acc10.createdAt >= expectedEligibleAt,
      `${label}: ${accrueId} createdAt (${acc10.createdAt}) precedes settleEligibleAt (${expectedEligibleAt})`,
    );
    assert.deepEqual(accFin, acc10, `${label}: ${accrueId} mutated between step10 and final`);
    const payEntry = finalLedger.find((e) => e._id === `payout:${batchId}:${br.fulfillWeaverId}`);
    assert(
      payEntry && typeof payEntry.createdAt === "number" && Number.isSafeInteger(payEntry.createdAt) && acc10.createdAt < payEntry.createdAt,
      `${label}: ${accrueId} createdAt (${acc10.createdAt}) must be < payout createdAt (${String(payEntry?.createdAt)})`,
    );
  }
}
