import assert from "node:assert/strict";
import { formatCstWeekKey } from "@wxtz/shared";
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

export const MAX_STEP10_ACCRUE_LAG_MS = 300_000;
export const MAX_STEP10_PROBE_SKEW_MS = 120_000;

const EXACT_ONE_CLAIM_RE = /(?:^|[^\d])1 笔/;
const EXACT_ZERO_CLAIM_RE = /(?:^|[^\d])0 笔/;

export const normalizeWeekKey = (raw: string): string => raw.trim().toUpperCase().replace(/-/g, "");

export function formatCstCompactYmd(utcMs: number): string {
  const cst = new Date(utcMs + 8 * 3600_000);
  return `${cst.getUTCFullYear()}${String(cst.getUTCMonth() + 1).padStart(2, "0")}${String(cst.getUTCDate()).padStart(2, "0")}`;
}

export function deriveP105Step10WeekKey(step10AnchorUtcMs: number): string {
  assert(
    typeof step10AnchorUtcMs === "number" && Number.isSafeInteger(step10AnchorUtcMs) && step10AnchorUtcMs > 0,
    `Invalid Step 10 anchor timestamp: ${String(step10AnchorUtcMs)}`,
  );
  return formatCstWeekKey(step10AnchorUtcMs);
}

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

export function extractP105SupplierAudits(snap: PersistedDbSnapshot): Array<Record<string, unknown>> {
  return (snap.collections.auditLog ?? [])
    .filter((a) => a.action === "exportSupplierYarnCsv" || a.action === "redownloadSupplierYarnCsv")
    .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0) || String(a._id ?? "").localeCompare(String(b._id ?? "")));
}

export function assertP105SupplierExportAudits(params: {
  audits: ReadonlyArray<Record<string, unknown>>;
  exportBatchId: string;
  normWeek: string;
  claimCreatedAt: number;
  manifestCreatedAt: number;
  receivedConfirmedAt?: number;
  label: string;
}): Array<Record<string, unknown>> {
  const { audits, exportBatchId, normWeek, claimCreatedAt, manifestCreatedAt, receivedConfirmedAt, label } = params;
  const batchRe = new RegExp(`^YARN_${normWeek}_(\\d{8})(?:_([2-9]\\d*))?$`);
  const firstMatch = batchRe.exec(exportBatchId);
  assert(firstMatch, `${label}: invalid exportBatchId "${exportBatchId}" for week ${normWeek}`);
  const firstYmd = firstMatch[1]!;
  const firstSeq = firstMatch[2] ? Number(firstMatch[2]) : 1;
  assert.equal(firstYmd, formatCstCompactYmd(manifestCreatedAt), `${label}: exportBatchId date must match manifest.createdAt CST date`);

  const expAuds = audits
    .filter((a) => a.action === "exportSupplierYarnCsv")
    .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
  const redAuds = audits.filter((a) => a.action === "redownloadSupplierYarnCsv");
  assert.equal(expAuds.length, 2, `${label}: expected exactly 2 exportSupplierYarnCsv audits (1 claim + 0 repeat), got ${expAuds.length}`);
  assert.equal(redAuds.length, 1, `${label}: expected exactly 1 redownloadSupplierYarnCsv audit, got ${redAuds.length}`);

  const [expFirst, expRepeat] = expAuds as [Record<string, unknown>, Record<string, unknown>];
  const redAud = redAuds[0]!;
  assert(
    expFirst.targetId === exportBatchId && EXACT_ONE_CLAIM_RE.test(String(expFirst.summary ?? "")),
    `${label}: first exportSupplierYarnCsv audit must match ${exportBatchId} with 1 claim`,
  );
  assert(
    redAud.targetId === exportBatchId && EXACT_ONE_CLAIM_RE.test(String(redAud.summary ?? "")),
    `${label}: redownloadSupplierYarnCsv audit must match ${exportBatchId} with 1 claim`,
  );
  assert(
    EXACT_ZERO_CLAIM_RE.test(String(expRepeat.summary ?? "")),
    `${label}: repeat exportSupplierYarnCsv audit must record 0 claims, got "${String(expRepeat.summary ?? "")}"`,
  );

  const firstTs = expFirst.createdAt;
  const redTs = redAud.createdAt;
  const repeatTs = expRepeat.createdAt;
  assert(
    typeof firstTs === "number" && Number.isSafeInteger(firstTs) &&
      typeof redTs === "number" && Number.isSafeInteger(redTs) &&
      typeof repeatTs === "number" && Number.isSafeInteger(repeatTs),
    `${label}: supplier audit timestamps must be safe integers`,
  );
  assert.equal(formatCstCompactYmd(firstTs), firstYmd, `${label}: first export audit CST date must match ${exportBatchId}`);
  assert(
    claimCreatedAt < firstTs && firstTs <= redTs && redTs <= repeatTs,
    `${label}: supplier audit timestamp order invalid (claim=${claimCreatedAt}, first=${firstTs}, redownload=${redTs}, repeat=${repeatTs})`,
  );
  if (receivedConfirmedAt !== undefined) {
    assert(
      repeatTs < receivedConfirmedAt,
      `${label}: repeat export timestamp (${repeatTs}) must precede receivedConfirmedAt (${receivedConfirmedAt})`,
    );
  }

  const repeatTargetId = String(expRepeat.targetId ?? "");
  const repeatMatch = batchRe.exec(repeatTargetId);
  assert(
    repeatMatch,
    `${label}: repeat exportSupplierYarnCsv targetId "${repeatTargetId}" must belong to claim week ${normWeek}`,
  );
  const repeatYmd = repeatMatch[1]!;
  const repeatSeq = repeatMatch[2] ? Number(repeatMatch[2]) : 1;
  const expectedRepeatYmd = formatCstCompactYmd(repeatTs);
  assert.equal(
    repeatYmd,
    expectedRepeatYmd,
    `${label}: repeat exportSupplierYarnCsv targetId date ${repeatYmd} must match createdAt CST date ${expectedRepeatYmd}`,
  );
  assert.notEqual(
    repeatTargetId,
    exportBatchId,
    `${label}: repeat exportSupplierYarnCsv targetId must not collide with ${exportBatchId}`,
  );
  if (repeatYmd === firstYmd) {
    assert(
      repeatSeq > firstSeq,
      `${label}: same-day repeat exportSupplierYarnCsv targetId "${repeatTargetId}" must increment batch sequence past ${firstSeq}`,
    );
  } else {
    assert(repeatYmd > firstYmd, `${label}: repeat export date ${repeatYmd} cannot precede first export date ${firstYmd}`);
  }

  return [expFirst, redAud, expRepeat].sort(
    (a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0) || String(a._id ?? "").localeCompare(String(b._id ?? "")),
  );
}

export function assertP105Step10WeekAndClockParity(params: {
  claimWeekKey: string;
  claimCreatedAt: number;
  receivedConfirmedAt: number;
  externalSignMs: number;
  nextWeekKey: string;
  step10ProbeAtMs?: number;
  f4ProbeAtUtcMs?: unknown;
  snap10: PersistedDbSnapshot;
  branchPackageIds: ReadonlyArray<string>;
}): void {
  const {
    claimWeekKey,
    claimCreatedAt,
    receivedConfirmedAt,
    externalSignMs,
    nextWeekKey,
    step10ProbeAtMs,
    f4ProbeAtUtcMs,
    snap10,
    branchPackageIds,
  } = params;
  assert.equal(
    claimWeekKey,
    formatCstWeekKey(claimCreatedAt),
    `step06: yarnClaim.weekKey (${claimWeekKey}) must match claim.createdAt CST week (${formatCstWeekKey(claimCreatedAt)})`,
  );
  assert(
    Number.isSafeInteger(externalSignMs) && externalSignMs > claimCreatedAt && receivedConfirmedAt > claimCreatedAt,
    `step09: externalSignMs (${externalSignMs}) and receivedConfirmedAt (${receivedConfirmedAt}) must be > claim.createdAt (${claimCreatedAt})`,
  );

  const settleEligibleAt = externalSignMs + 7 * 86_400_000;
  const snap10Ledger = snap10.collections.ledgerEntries ?? [];
  const accrueTimes: number[] = [];
  for (const pkgId of branchPackageIds) {
    const acc = snap10Ledger.find((e) => e._id === `accrue:${pkgId}`);
    assert(
      acc && typeof acc.createdAt === "number" && Number.isSafeInteger(acc.createdAt),
      `step10: missing integer createdAt on accrue:${pkgId}`,
    );
    assert(
      acc.createdAt >= settleEligibleAt,
      `step10: accrue:${pkgId} createdAt (${acc.createdAt}) precedes settleEligibleAt (${settleEligibleAt})`,
    );
    assert(
      acc.createdAt <= settleEligibleAt + MAX_STEP10_ACCRUE_LAG_MS,
      `step10: accrue:${pkgId} createdAt (${acc.createdAt}) exceeds settleEligibleAt + ${MAX_STEP10_ACCRUE_LAG_MS}ms`,
    );
    accrueTimes.push(acc.createdAt);
  }
  const minAccrueMs = Math.min(...accrueTimes);
  const maxAccrueMs = Math.max(...accrueTimes);
  assert(
    maxAccrueMs - minAccrueMs <= 60_000,
    `step10: branch accrue timestamps diverged by ${maxAccrueMs - minAccrueMs}ms`,
  );
  assert.equal(
    formatCstWeekKey(minAccrueMs),
    formatCstWeekKey(maxAccrueMs),
    `step10: branch accrue entries straddle different CST weeks`,
  );

  const packProbeAudits = (snap10.collections.auditLog ?? []).filter(
    (a) => a.action === "upsertYarn" && a.targetId === "PACK-F4-PROBE",
  );
  let maxPackProbeAuditMs: number | undefined;
  for (const a of packProbeAudits) {
    assert(
      typeof a.createdAt === "number" && Number.isSafeInteger(a.createdAt),
      `step10: PACK-F4-PROBE audit missing integer createdAt`,
    );
    assert(
      a.createdAt >= minAccrueMs && a.createdAt <= maxAccrueMs + MAX_STEP10_PROBE_SKEW_MS,
      `step10: PACK-F4-PROBE audit timestamp (${a.createdAt}) outside Step 10 accrue window [${minAccrueMs}, ${maxAccrueMs + MAX_STEP10_PROBE_SKEW_MS}]`,
    );
    if (maxPackProbeAuditMs === undefined || a.createdAt > maxPackProbeAuditMs) {
      maxPackProbeAuditMs = a.createdAt;
    }
  }

  let explicitProbeMs: number | undefined;
  if (step10ProbeAtMs !== undefined) {
    assert(
      typeof step10ProbeAtMs === "number" && Number.isSafeInteger(step10ProbeAtMs) && step10ProbeAtMs > 0,
      `step10: invalid summary.yarnClaim.step10ProbeAtMs (${String(step10ProbeAtMs)})`,
    );
    explicitProbeMs = step10ProbeAtMs;
  }
  if (f4ProbeAtUtcMs !== undefined) {
    assert(
      typeof f4ProbeAtUtcMs === "number" && Number.isSafeInteger(f4ProbeAtUtcMs) && f4ProbeAtUtcMs > 0,
      `step10: invalid f4-negative-yarn-controls.json probeAtUtcMs (${String(f4ProbeAtUtcMs)})`,
    );
    if (explicitProbeMs !== undefined) {
      assert.equal(
        f4ProbeAtUtcMs,
        explicitProbeMs,
        `step10: f4 probeAtUtcMs (${f4ProbeAtUtcMs}) disagrees with summary.yarnClaim.step10ProbeAtMs (${explicitProbeMs})`,
      );
    } else {
      explicitProbeMs = f4ProbeAtUtcMs;
    }
  }
  if (explicitProbeMs !== undefined) {
    assert(
      explicitProbeMs >= settleEligibleAt,
      `step10: step10ProbeAtMs (${explicitProbeMs}) precedes settleEligibleAt (${settleEligibleAt})`,
    );
    assert(
      Math.abs(explicitProbeMs - maxAccrueMs) <= MAX_STEP10_PROBE_SKEW_MS,
      `step10: step10ProbeAtMs (${explicitProbeMs}) diverges from Step 10 accrue (${maxAccrueMs}) by > ${MAX_STEP10_PROBE_SKEW_MS}ms`,
    );
    if (maxPackProbeAuditMs !== undefined) {
      assert(
        Math.abs(maxPackProbeAuditMs - explicitProbeMs) <= 30_000,
        `step10: step10ProbeAtMs (${explicitProbeMs}) diverges from PACK-F4-PROBE audit (${maxPackProbeAuditMs})`,
      );
    }
  }

  const anchorMs = explicitProbeMs ?? maxAccrueMs;
  assert(anchorMs > claimCreatedAt, `step10: anchorMs (${anchorMs}) must be > claim.createdAt (${claimCreatedAt})`);
  const expectedNextWeek = deriveP105Step10WeekKey(anchorMs);
  assert.notEqual(
    normalizeWeekKey(expectedNextWeek),
    normalizeWeekKey(claimWeekKey),
    `step10: Step 10 D+7 probe week (${expectedNextWeek}) must differ from claim week (${claimWeekKey})`,
  );
  assert.equal(
    nextWeekKey,
    expectedNextWeek,
    `step10: yarnClaim.nextWeekKey (${nextWeekKey}) must match Step 10 D+7 probe CST week (${expectedNextWeek})`,
  );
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

  for (const [snapLabel, snap] of allSnapshots) {
    const snapOrders = snap.collections.orders ?? [];
    const snapPkgs = snap.collections.orderPackages ?? [];
    const snapIndices = snap.collections.externalOrderIndex ?? [];
    const snapOffers = snap.collections.dispatchOffers ?? [];
    const snapStickers = snap.collections.bagStickers ?? [];
    const snapShips = snap.collections.shipments ?? [];

    for (const [label, br] of branchEntries) {
      const tag = `${snapLabel}:${label}`;
      const ordMatches = snapOrders.filter((o) => o._id === br.orderId || o.externalOrderId === br.externalOrderId);
      assert.equal(ordMatches.length, 1, `${tag}: expected 1 unique order for (${br.orderId}, ${br.externalOrderId}), got ${ordMatches.length}`);
      const ord = ordMatches[0]!;
      assert.equal(ord._id, br.orderId, `${tag}: order._id mismatch`);
      assert.equal(ord.externalOrderId, br.externalOrderId, `${tag}: order.externalOrderId mismatch`);
      assert.equal(Number(ord.qty), br.qty, `${tag}: order.qty mismatch (${String(ord.qty)} != ${br.qty})`);
      assert.equal(Number(ord.totalPaidFen), br.qty * 5800, `${tag}: order.totalPaidFen mismatch`);

      const pkgMatches = snapPkgs.filter(
        (p) =>
          p._id === br.packageId ||
          (Array.isArray(p.orderIds) && p.orderIds.map(String).includes(br.orderId)) ||
          (Array.isArray(p.externalOrderIds) && p.externalOrderIds.map(String).includes(br.externalOrderId)),
      );
      assert.equal(pkgMatches.length, 1, `${tag}: expected 1 unique package for (${br.packageId}, ${br.orderId}, ${br.externalOrderId}), got ${pkgMatches.length}`);
      const pkg = pkgMatches[0]!;
      assert.equal(pkg._id, br.packageId, `${tag}: package._id mismatch`);
      assert.deepEqual(Array.isArray(pkg.orderIds) ? pkg.orderIds.map(String) : [], [br.orderId], `${tag}: package.orderIds mismatch`);
      assert.deepEqual(Array.isArray(pkg.externalOrderIds) ? pkg.externalOrderIds.map(String) : [], [br.externalOrderId], `${tag}: package.externalOrderIds mismatch`);
      assert.equal(pkg.assignedWeaverId, br.fulfillWeaverId, `${tag}: package.assignedWeaverId mismatch`);
      const snapItems = Array.isArray(pkg.itemsSnapshot) ? pkg.itemsSnapshot.filter(isRecord) : [];
      const totalSnapQty = snapItems.reduce((sum, it) => sum + Number(it.qty ?? 0), 0);
      assert.equal(totalSnapQty, br.qty, `${tag}: package.itemsSnapshot qty sum (${totalSnapQty}) != ${br.qty}`);

      const extIdx = snapIndices.find((idx) => idx._id === `douyin_online:${br.externalOrderId}`);
      assert(extIdx, `${tag}: missing externalOrderIndex douyin_online:${br.externalOrderId}`);
      assert.equal(extIdx.orderId, br.orderId, `${tag}: externalOrderIndex.orderId mismatch`);
      assert.equal(extIdx.packageId, br.packageId, `${tag}: externalOrderIndex.packageId mismatch`);

      const offs = snapOffers.filter((o) => o.packageId === br.packageId);
      assert.equal(offs.length, 1, `${tag}: expected 1 dispatchOffer, got ${offs.length}`);
      assert.equal(offs[0]?.attemptNo, 1, `${tag}: dispatchOffer.attemptNo mismatch`);
      assert.equal(offs[0]?.status, "accepted", `${tag}: dispatchOffer.status mismatch`);
      assert.equal(offs[0]?.weaverId, br.fulfillWeaverId, `${tag}: dispatchOffer.weaverId mismatch`);

      const boundStks = snapStickers.filter((s) => s.boundPackageId === br.packageId);
      const ships = snapShips.filter((s) => s.packageId === br.packageId);
      if (snapLabel === "step05" && label === "claimBatchB") {
        assert.equal(boundStks.length, 0, `${tag}: claimBatchB must have 0 bound bagStickers before step06`);
      } else {
        assert.equal(boundStks.length, 1, `${tag}: expected 1 bound bagSticker, got ${boundStks.length}`);
        assert.equal(boundStks[0]?.code, br.bagCode, `${tag}: bagSticker.code mismatch`);
        assert.equal(boundStks[0]?.weaverId, br.fulfillWeaverId, `${tag}: bagSticker.weaverId mismatch`);
        assert.equal(boundStks[0]?.status, "bound", `${tag}: bagSticker.status mismatch`);
        assert.equal(ships.length, 1, `${tag}: expected 1 shipment, got ${ships.length}`);
        assert.equal(ships[0]?.trackingNo, br.trackingNo, `${tag}: shipment.trackingNo mismatch`);
      }
    }
  }

  const finalPkgs = snapFinal.collections.orderPackages ?? [];
  const finalShips = snapFinal.collections.shipments ?? [];
  const finalLedger = snapFinal.collections.ledgerEntries ?? [];
  const snap10Ledger = snap10.collections.ledgerEntries ?? [];

  for (const [label, br] of branchEntries) {
    const pkg = finalPkgs.find((p) => p._id === br.packageId)!;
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
