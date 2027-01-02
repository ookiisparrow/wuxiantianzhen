import assert from "node:assert/strict";
import { decryptBankCard } from "../../packages/cloud/src/kit/crypto.ts";
import {
  parseCsvText,
  verifyPersistedDoubleEntryLedger,
  type PersistedDbSnapshot,
} from "../sim/_lib/cloudSim.ts";
import { sha256Hex } from "./redaction.ts";
import {
  KNOWN_SEED_FIXTURE_CARDS,
  isRecord,
  type BankReceiptReconcileOutcome,
  type SimulatedBankReceiptItem,
} from "./types.ts";

const UTF8_BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const EXPECTED_BANK_CSV_HEADER = ["收款户名", "收款银行账号", "金额(元)", "备注(附订单台账批次)"] as const;

function parseStrictCsvRows(csvBody: string, label: string): string[][] {
  let rows: string[][];
  try {
    rows = parseCsvText(csvBody);
  } catch (err) {
    assert.fail(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function assertExactSingleUtf8Bom(rawCsv: string | Uint8Array, label: string): string {
  assert(
    typeof rawCsv === "string" || rawCsv instanceof Uint8Array,
    `${label}: CSV payload must be a string or Buffer/Uint8Array`,
  );
  let buf: Buffer;
  let text: string;
  if (typeof rawCsv === "string") {
    assert(rawCsv.length > 0, `${label}: CSV content is empty`);
    assert(!hasLoneSurrogate(rawCsv), `${label}: CSV string contains lone UTF-16 surrogate`);
    buf = Buffer.from(rawCsv, "utf8");
    text = rawCsv;
  } else {
    try {
      buf = Buffer.isBuffer(rawCsv)
        ? rawCsv
        : Buffer.from(rawCsv.buffer, rawCsv.byteOffset, rawCsv.byteLength);
    } catch {
      assert.fail(`${label}: CSV Uint8Array buffer is detached or unreadable`);
    }
    assert(buf.length > 3, `${label}: CSV buffer is empty or truncated`);
    assert(buf.subarray(0, 3).equals(UTF8_BOM_BYTES), `${label}: missing leading UTF-8 BOM (EF BB BF)`);
    assert(!buf.subarray(3, 6).equals(UTF8_BOM_BYTES), `${label}: double UTF-8 BOM (EF BB BF EF BB BF) detected`);
    try {
      text = STRICT_UTF8_DECODER.decode(buf);
    } catch {
      assert.fail(`${label}: CSV bytes are not valid UTF-8`);
    }
  }
  assert(text.startsWith("\uFEFF"), `${label}: missing leading UTF-8 BOM (EF BB BF)`);
  assert(!text.startsWith("\uFEFF\uFEFF"), `${label}: double UTF-8 BOM (EF BB BF EF BB BF) detected`);
  assert(buf.length > 3, `${label}: CSV body after UTF-8 BOM is empty`);
  assert(buf.subarray(0, 3).equals(UTF8_BOM_BYTES), `${label}: missing leading UTF-8 BOM (EF BB BF)`);
  assert(!buf.subarray(3, 6).equals(UTF8_BOM_BYTES), `${label}: double UTF-8 BOM (EF BB BF EF BB BF) detected`);
  const body = text.slice(1);
  assert(!body.includes("\uFEFF"), `${label}: unexpected extra UTF-8 BOM (\\uFEFF) inside CSV body`);
  assert(body.trim().length > 0, `${label}: CSV body after UTF-8 BOM is empty`);
  return body;
}

export function assertLedgerPair(
  entries: ReadonlyArray<Record<string, unknown>>,
  id: string,
  drCode: string,
  crCode: string,
  fen: number,
  subAccountId?: string,
  subSide?: "dr" | "cr",
  label = "",
): Record<string, unknown> {
  const prefix = label ? `${label}: ` : "";
  assert(Array.isArray(entries) && entries.every(isRecord), `${prefix}ledger entries must be an array of objects`);
  assert(Number.isSafeInteger(fen) && fen > 0, `${prefix}invalid expected ledger amount (${String(fen)}) on ${id}`);
  if (subSide !== undefined || subAccountId !== undefined) {
    assert(
      subSide === "dr" || subSide === "cr",
      `${prefix}invalid or missing subSide (${String(subSide)}) when subAccountId is specified on ${id}`,
    );
    assert(
      typeof subAccountId === "string" && subAccountId.trim().length > 0,
      `${prefix}missing subAccountId for ${subSide} side on ${id}`,
    );
  }
  const matches = entries.filter((e) => e._id === id);
  assert.equal(matches.length, 1, `${prefix}expected 1 ledger entry ${id}, got ${matches.length}`);
  const entry = matches[0]!;
  const rawLines = Array.isArray(entry.lines) ? entry.lines : [];
  assert(rawLines.every(isRecord), `${prefix}ledger entry ${id} contains non-object line`);
  assert.deepEqual(
    rawLines.map((l) => [l.accountCode, l.debitFen, l.creditFen, l.subAccountId]),
    [
      [drCode, fen, 0, subSide === "dr" ? subAccountId : undefined],
      [crCode, 0, fen, subSide === "cr" ? subAccountId : undefined],
    ],
    `${prefix}ledger lines mismatch on ${id}`,
  );
  return entry;
}

export function assertReceiptTimestampOrder(params: {
  batchCreatedAt: number;
  reconciledAtUtcMs: number;
  batchPaidAt: number;
}): void {
  const { batchCreatedAt, reconciledAtUtcMs, batchPaidAt } = params;
  assert(
    Number.isSafeInteger(batchCreatedAt) && Number.isSafeInteger(reconciledAtUtcMs) && Number.isSafeInteger(batchPaidAt),
    `Invalid timestamp inputs: batchCreatedAt=${String(batchCreatedAt)}, reconciledAtUtcMs=${String(reconciledAtUtcMs)}, batchPaidAt=${String(batchPaidAt)}`,
  );
  assert(
    batchCreatedAt < reconciledAtUtcMs,
    `Bank receipt reconciledAt (${reconciledAtUtcMs}) must be strictly after batch.createdAt (${batchCreatedAt})`,
  );
  assert(
    reconciledAtUtcMs < batchPaidAt,
    `Bank receipt reconciledAt (${reconciledAtUtcMs}) must be strictly before batch.paidAt (${batchPaidAt})`,
  );
}

export function assertFreightReconciliationDelta(params: {
  externalNetFreightFen: number;
  shipmentShippingCostFen: number;
  ledgerEntries: ReadonlyArray<Record<string, unknown>>;
  pkgId: string;
}): { ledgerShipNetFen: number } {
  const { externalNetFreightFen, shipmentShippingCostFen, ledgerEntries, pkgId } = params;
  const shipEntries = ledgerEntries.filter(
    (e) => String(e._id).startsWith(`ship_fee:${pkgId}`) || String(e._id).startsWith(`ship_fee_adj:${pkgId}`),
  );
  let ledgerShipNetFen = 0;
  for (const e of shipEntries) {
    const lines = Array.isArray(e.lines) ? (e.lines as Array<Record<string, unknown>>) : [];
    for (const l of lines) {
      if (l.accountCode === "EXP_SHIPPING_PLATFORM") {
        ledgerShipNetFen += Number(l.debitFen ?? 0) - Number(l.creditFen ?? 0);
      }
    }
  }
  assert.equal(
    shipmentShippingCostFen,
    externalNetFreightFen,
    `FREIGHT_DELTA: shipment.shippingCostFen (${shipmentShippingCostFen}) != external net bill (${externalNetFreightFen}) for ${pkgId}`,
  );
  assert.equal(
    ledgerShipNetFen,
    externalNetFreightFen,
    `FREIGHT_DELTA: ledger ship_fee net (${ledgerShipNetFen}) != external net bill (${externalNetFreightFen}) for ${pkgId}`,
  );
  return { ledgerShipNetFen };
}

function deriveExpectedBatchPeriodLabel(batchDoc: Record<string, unknown>, expectedBatchId: string): string {
  const createdAt = batchDoc.createdAt;
  assert(
    typeof createdAt === "number" && Number.isSafeInteger(createdAt) && createdAt > 0,
    `Batch ${expectedBatchId} missing valid positive createdAt`,
  );
  const cst = new Date(createdAt + 8 * 3600_000);
  const createdYmd = `${cst.getUTCFullYear()}${String(cst.getUTCMonth() + 1).padStart(2, "0")}${String(cst.getUTCDate()).padStart(2, "0")}`;
  if (typeof batchDoc.batchDate === "string" && batchDoc.batchDate.trim().length > 0) {
    assert(/^\d{8}$/.test(batchDoc.batchDate), `Invalid batchDoc.batchDate "${batchDoc.batchDate}"`);
    assert.equal(
      batchDoc.batchDate,
      createdYmd,
      `Batch ${expectedBatchId} batchDate (${batchDoc.batchDate}) != createdAt CST date (${createdYmd})`,
    );
  }
  const idMatch = /^batch_(\d{8})(?:_\d+)?$/.exec(expectedBatchId);
  assert(idMatch !== null, `Invalid settlement batchId format: "${expectedBatchId}"`);
  assert.equal(
    idMatch[1],
    createdYmd,
    `Batch ID date (${String(idMatch[1])}) != batch createdAt CST date (${createdYmd})`,
  );
  return `${createdYmd.slice(0, 6)}${Number(createdYmd.slice(6, 8)) <= 15 ? "上" : "下"}`;
}

function assertMemoSegments(params: {
  rowMemo: string;
  weaverNo: string;
  expectedPeriodLabel: string;
  expectedBatchId: string;
  pkgCount: number;
  expectedBankName: string;
}): void {
  const { rowMemo, weaverNo, expectedPeriodLabel, expectedBatchId, pkgCount, expectedBankName } = params;
  const memoParts = rowMemo.split("·");
  assert.equal(
    memoParts.length,
    expectedBankName ? 5 : 4,
    `Unexpected CSV memo segment count for ${weaverNo}: "${rowMemo}"`,
  );
  assert.equal(
    memoParts[0],
    `${weaverNo.trim().toUpperCase()}-${expectedPeriodLabel}`,
    `CSV memo prefix segment mismatch for ${weaverNo}: expected ${weaverNo.trim().toUpperCase()}-${expectedPeriodLabel}, got ${String(memoParts[0])}`,
  );
  assert.equal(memoParts[1], "无限天真委托加工费", `CSV memo description segment mismatch for ${weaverNo}: got ${String(memoParts[1])}`);
  assert.equal(
    memoParts[2],
    expectedBatchId,
    `CSV memo batchId exact mismatch for ${weaverNo}: expected ${expectedBatchId}, got ${String(memoParts[2])} ("${rowMemo}")`,
  );
  assert.equal(memoParts[3], `共${pkgCount}包`, `CSV memo package count mismatch for ${weaverNo}: expected 共${pkgCount}包, got ${String(memoParts[3])}`);
  if (expectedBankName) {
    assert.equal(memoParts[4], expectedBankName, `CSV memo bankName mismatch for ${weaverNo}: expected ${expectedBankName}, got ${String(memoParts[4])}`);
  }
}

function sumPayableLineDelta(entry: Record<string, unknown>, weaverId: string): number {
  const lines = Array.isArray(entry.lines) ? (entry.lines as Array<Record<string, unknown>>) : [];
  let sum = 0;
  for (const l of lines) {
    if (l.accountCode === "LIAB_WEAVER_PAYABLE" && l.subAccountId === weaverId) {
      sum += Number(l.creditFen ?? 0) - Number(l.debitFen ?? 0);
    }
  }
  return sum;
}

function matchesScopeEntity(docEntityId: unknown, scopeEntity: string | undefined): boolean {
  const scope = scopeEntity?.trim();
  if (!scope) return true;
  const val = typeof docEntityId === "string" && docEntityId.trim() ? docEntityId.trim() : undefined;
  return scope === "sole_prop" ? val === "sole_prop" || val === undefined : val === scope;
}

function computeWeaverBatchPayableBreakdown(params: {
  weaverId: string;
  pkgIds: readonly string[];
  amountFen: number;
  batchCreatedAt?: number;
  batchLegalEntityId?: string;
  batchId: string;
  ledgerEntries: ReadonlyArray<Record<string, unknown>>;
}): {
  accruedPkgSumFen: number;
  returnStationSumFen: number;
  returnStationPkgCount: number;
  totalPkgCount: number;
  totalPayableFen: number;
} {
  const { weaverId, pkgIds, amountFen, batchCreatedAt, batchLegalEntityId, batchId, ledgerEntries } = params;
  const uniquePkgIds = [...new Set(pkgIds)];
  assert.equal(uniquePkgIds.length, pkgIds.length, `Duplicate packageIds detected in settlement batch item for ${weaverId}`);
  assert(
    batchCreatedAt !== undefined && Number.isSafeInteger(batchCreatedAt) && batchCreatedAt > 0,
    `Settlement batch ${batchId} requires valid positive numeric createdAt for payout breakdown`,
  );

  let accruedPkgSumFen = 0;
  for (const pid of uniquePkgIds) {
    const accrueEntry =
      ledgerEntries.find((e) => e._id === `accrue:${pid}`) ??
      ledgerEntries.find((e) => e._id === `loss_comp:${pid}`);
    assert(accrueEntry, `Missing accrue:${pid} ledger entry for batch item ${weaverId}`);
    const net = sumPayableLineDelta(accrueEntry, weaverId);
    assert(net > 0, `Invalid non-positive net payable (${net}) on ${String(accrueEntry._id)} for ${weaverId}`);
    accruedPkgSumFen += net;
  }

  let lastPayoutAt = -1;
  const retEntries: Array<{ pkgId: string; amountFen: number; createdAt: number }> = [];
  for (const entry of ledgerEntries) {
    if (!matchesScopeEntity(entry.legalEntityId, batchLegalEntityId)) continue;
    if (entry.settlementBatchId === batchId) continue;
    const rawCreatedAt = entry.createdAt;
    const delta = sumPayableLineDelta(entry, weaverId);
    if (entry.eventType === "payout" && delta < 0) {
      if (typeof rawCreatedAt === "number" && Number.isFinite(rawCreatedAt) && rawCreatedAt <= batchCreatedAt) {
        if (rawCreatedAt > lastPayoutAt) lastPayoutAt = rawCreatedAt;
      }
      continue;
    }
    if (
      (entry.eventType === "return_advance" || entry.eventType === "return_resale_balance") &&
      delta > 0 &&
      typeof entry.bizId === "string" &&
      entry.bizId.length > 0
    ) {
      assert(
        typeof rawCreatedAt === "number" && Number.isSafeInteger(rawCreatedAt) && rawCreatedAt > 0,
        `Ledger entry ${String(entry._id)} requires valid positive numeric createdAt`,
      );
      if (rawCreatedAt > batchCreatedAt) continue;
      retEntries.push({ pkgId: entry.bizId, amountFen: delta, createdAt: rawCreatedAt });
    }
  }

  const countedSet = new Set<string>(uniquePkgIds);
  let remaining = Math.max(0, amountFen - accruedPkgSumFen);
  let returnStationPkgCount = 0;
  let returnStationSumFen = 0;
  const takeEntries = (
    entries: ReadonlyArray<{ pkgId: string; amountFen: number; createdAt: number }>,
    newestFirst: boolean,
  ) => {
    const byPkg = new Map<string, { amountFen: number; sortAt: number }>();
    for (const e of entries) {
      if (countedSet.has(e.pkgId)) continue;
      const prev = byPkg.get(e.pkgId);
      byPkg.set(e.pkgId, {
        amountFen: (prev?.amountFen ?? 0) + e.amountFen,
        sortAt: prev ? (newestFirst ? Math.max(prev.sortAt, e.createdAt) : Math.min(prev.sortAt, e.createdAt)) : e.createdAt,
      });
    }
    const ordered = [...byPkg.entries()].sort(
      (a, b) => (newestFirst ? b[1].sortAt - a[1].sortAt : a[1].sortAt - b[1].sortAt) || a[0].localeCompare(b[0]),
    );
    for (const [pkgId, info] of ordered) {
      if (info.amountFen <= remaining) {
        countedSet.add(pkgId);
        remaining -= info.amountFen;
        returnStationPkgCount++;
        returnStationSumFen += info.amountFen;
      }
    }
  };
  if (remaining > 0) {
    takeEntries(retEntries.filter((e) => e.createdAt > lastPayoutAt), false);
    if (remaining > 0 && lastPayoutAt >= 0) {
      const priorPayable = ledgerEntries
        .filter(
          (e) =>
            matchesScopeEntity(e.legalEntityId, batchLegalEntityId) &&
            e.settlementBatchId !== batchId &&
            typeof e.createdAt === "number" &&
            e.createdAt <= batchCreatedAt,
        )
        .reduce((s, e) => s + sumPayableLineDelta(e, weaverId), 0);
      assert(
        priorPayable >= amountFen,
        `Unpaid ledger balance (${priorPayable}) < batch item amount (${amountFen}) for ${weaverId}`,
      );
      takeEntries(retEntries.filter((e) => e.createdAt <= lastPayoutAt), true);
    }
  }
  return {
    accruedPkgSumFen,
    returnStationSumFen,
    returnStationPkgCount,
    totalPkgCount: uniquePkgIds.length + returnStationPkgCount,
    totalPayableFen: accruedPkgSumFen + returnStationSumFen,
  };
}

export function assertExportedBankCsvAndRedownload(params: {
  rawCsvBuf: Buffer;
  redownloadCsvContent: string;
  excelSafeCsvContent?: string;
  batchDoc: Record<string, unknown> | undefined;
  snap: PersistedDbSnapshot;
  targetWeaver: { userId: string; weaverNo: string; realName: string; fullCardNo: string };
  targetPkgId: string;
  expectedBatchId: string;
  expectedPeriodLabel: string;
  expectedCardsByWeaverId?: Readonly<Record<string, string>>;
  bankCryptoSecret?: string;
}): { dataRows: string[][]; rawCsvSha256: string; batchTotalFen: number } {
  const { rawCsvBuf, redownloadCsvContent, batchDoc, snap, targetWeaver, targetPkgId, expectedBatchId, expectedPeriodLabel } = params;
  assert(Buffer.isBuffer(rawCsvBuf) && rawCsvBuf.length > 3, "Exported raw CSV buffer is empty");
  const csvText = assertExactSingleUtf8Bom(rawCsvBuf, "Exported raw bank payout CSV");
  assert(typeof redownloadCsvContent === "string", "Redownloaded bank payout CSV content must be a string");
  assertExactSingleUtf8Bom(redownloadCsvContent, "Redownloaded bank payout CSV");
  const redownBuf = Buffer.from(redownloadCsvContent, "utf8");
  assert(redownBuf.equals(rawCsvBuf), `Redownloaded CSV raw bytes (${redownBuf.length}B) differ from first browser export (${rawCsvBuf.length}B)`);

  assert(isRecord(batchDoc), `Settlement batch ${expectedBatchId} missing from DB`);
  assert.equal(batchDoc._id, expectedBatchId, `Batch ID mismatch: ${String(batchDoc._id)} vs ${expectedBatchId}`);
  assert.equal(batchDoc.status, "exported", `Expected batch status=exported, got ${String(batchDoc.status)}`);
  const items = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  assert(items.length >= 1, "Settlement batch items cannot be empty");

  const csvRows = parseStrictCsvRows(csvText, "Exported raw bank payout CSV");
  assert(csvRows.length >= 2, `Expected header + >=1 data row in CSV, got ${csvRows.length}`);
  assert.deepEqual(csvRows[0], [...EXPECTED_BANK_CSV_HEADER], `Unexpected CSV header: ${JSON.stringify(csvRows[0])}`);
  const rawDataRows = csvRows.slice(1);
  for (let i = 0; i < rawDataRows.length; i++) {
    const rawRow = rawDataRows[i]!;
    assert.equal(rawRow.length, 4, `Expected 4 columns per CSV row, got ${JSON.stringify(rawRow)}`);
    assert(/^\d{16,19}$/.test(rawRow[1] ?? ""), `Standard CSV row ${i + 1} bank card cell must be raw 16-19 digits without tab prefix`);
  }
  const dataRows = rawDataRows.map((r) => r.map((c) => c.trim()));
  if (params.excelSafeCsvContent !== undefined) {
    const excelSafeText = assertExactSingleUtf8Bom(params.excelSafeCsvContent, "Excel-safe bank payout CSV");
    const excelSafeRows = parseStrictCsvRows(excelSafeText, "Excel-safe bank payout CSV");
    assert.deepEqual(excelSafeRows[0], [...EXPECTED_BANK_CSV_HEADER], `Unexpected Excel-safe CSV header: ${JSON.stringify(excelSafeRows[0])}`);
    const excelSafeRawDataRows = excelSafeRows.slice(1);
    assert.equal(excelSafeRawDataRows.length, dataRows.length, `Excel-safe CSV row count (${excelSafeRawDataRows.length}) != standard CSV (${dataRows.length})`);
    for (let i = 0; i < excelSafeRawDataRows.length; i++) {
      const rawExcelRow = excelSafeRawDataRows[i]!;
      const rawStdRow = rawDataRows[i]!;
      assert.equal(rawExcelRow.length, 4, `Expected 4 columns per Excel-safe CSV row, got ${JSON.stringify(rawExcelRow)}`);
      assert.equal(rawExcelRow[1], `\t${rawStdRow[1] ?? ""}`, `Excel-safe CSV row ${i + 1} bank card cell must equal leading tab + standard card`);
      assert.deepEqual([rawExcelRow[0], rawExcelRow[2], rawExcelRow[3]], [rawStdRow[0], rawStdRow[2], rawStdRow[3]], `Excel-safe CSV row ${i + 1} differs from standard CSV`);
    }
  }
  assert.equal(dataRows.length, items.length, `CSV row count (${dataRows.length}) must equal settlementBatch.items.length (${items.length})`);
  assert.equal(dataRows.length, Number(batchDoc.payeeCount), `CSV row count (${dataRows.length}) must equal settlementBatch.payeeCount (${String(batchDoc.payeeCount)})`);

  const seenCards = new Set<string>();
  const seenMemos = new Set<string>();
  let csvTotalFen = 0;
  for (const r of dataRows) {
    assert.equal(r.length, 4, `Expected 4 columns per CSV row, got ${JSON.stringify(r)}`);
    const cardCell = r[1] ?? "";
    const yuanCell = r[2] ?? "";
    const memoCell = r[3] ?? "";
    assert(!seenCards.has(cardCell), "Duplicate bank card detected in CSV");
    assert(!seenMemos.has(memoCell), `Duplicate memo detected in CSV: ${memoCell}`);
    seenCards.add(cardCell);
    seenMemos.add(memoCell);
    assert(/^\d+\.\d{2}$/.test(yuanCell), `Invalid yuan amount format in CSV: ${yuanCell}`);
    csvTotalFen += Math.round(Number(yuanCell) * 100);
  }
  const batchTotalFen = Number(batchDoc.totalAmountFen);
  assert.equal(csvTotalFen, batchTotalFen, `CSV sum (${csvTotalFen}) != batch.totalAmountFen (${batchTotalFen})`);

  const users = snap.collections.users ?? [];
  const ledgerEntries = snap.collections.ledgerEntries ?? [];
  const resolvedCards: Record<string, string> = {
    ...KNOWN_SEED_FIXTURE_CARDS,
    ...(params.expectedCardsByWeaverId ?? {}),
    [targetWeaver.userId]: targetWeaver.fullCardNo,
  };
  const snapRecord = snap as unknown as Record<string, unknown>;
  const snapRunId = typeof snapRecord.runId === "string" ? snapRecord.runId : "";
  const candidateSecret = params.bankCryptoSecret ?? (snapRunId ? `wxtz-${snapRunId}-bank-key-2026-min32chars` : undefined);
  let matchedTarget = false;

  const batchCreatedAtTop = typeof batchDoc.createdAt === "number" ? Number(batchDoc.createdAt) : undefined;
  const batchLegalEntityIdTop = typeof batchDoc.legalEntityId === "string" ? batchDoc.legalEntityId : undefined;

  for (const it of items) {
    const weaverId = String(it.weaverId ?? "");
    const weaverNo = String(it.weaverNo ?? "");
    const realName = String(it.realName ?? "");
    const amountFen = Number(it.amountFen);
    const pkgIds = Array.isArray(it.packageIds) ? (it.packageIds as string[]) : [];
    const breakdown = computeWeaverBatchPayableBreakdown({
      weaverId,
      pkgIds,
      amountFen,
      batchCreatedAt: batchCreatedAtTop,
      batchLegalEntityId: batchLegalEntityIdTop,
      batchId: expectedBatchId,
      ledgerEntries,
    });
    assert(weaverId && weaverNo && realName && Number.isSafeInteger(amountFen) && amountFen > 0 && breakdown.totalPkgCount > 0, `Invalid settlement batch item: ${JSON.stringify(it)}`);

    const matchingRows = dataRows.filter((r) => (r[3] ?? "").startsWith(`${weaverNo}-`));
    assert.equal(matchingRows.length, 1, `Expected unique CSV row for ${weaverNo}, got ${matchingRows.length}`);
    const row = matchingRows[0];
    assert(row, `Missing CSV row for ${weaverNo}`);
    const [rowName = "", rowCard = "", rowYuan = "", rowMemo = ""] = row;
    const userDoc = users.find((u) => u._id === weaverId);
    assert(userDoc, `User ${weaverId} missing from DB snapshot`);
    assert.equal(rowName, realName, `CSV payee name mismatch for ${weaverNo}: ${rowName} vs ${realName}`);
    assert(/^\d{16,19}$/.test(rowCard), `CSV bank card for ${weaverNo} must be full unmasked digits`);

    let expectedFullCard = resolvedCards[weaverId];
    if (typeof userDoc.bankCardEncrypted === "string" && userDoc.bankCardEncrypted.length > 0 && candidateSecret) {
      let decryptedCard: string | undefined;
      try {
        decryptedCard = decryptBankCard(userDoc.bankCardEncrypted, candidateSecret);
      } catch (_decryptErr) {
        decryptedCard = undefined;
      }
      if (decryptedCard) {
        if (expectedFullCard !== undefined) {
          assert.equal(decryptedCard, expectedFullCard, `Preset card mismatch against decrypted bankCardEncrypted for ${weaverNo}`);
        } else {
          expectedFullCard = decryptedCard;
        }
      }
    }
    assert(
      typeof expectedFullCard === "string" && /^\d{16,19}$/.test(expectedFullCard),
      `Missing full expected bank card for ${weaverNo} (${weaverId}); last4-only comparison is forbidden`,
    );
    assert.equal(rowCard, expectedFullCard, `CSV full bank card mismatch for ${weaverNo}`);
    assert.equal(rowCard.slice(-4), String(userDoc.bankCardLast4 ?? ""), `CSV card last4 mismatch for ${weaverNo}`);
    if (weaverId === targetWeaver.userId) {
      assert.equal(rowCard, targetWeaver.fullCardNo, "Target weaver full bank card mismatch in exported CSV");
      assert.equal(amountFen, 2800, `Target weaver batch amount mismatch: expected 2800, got ${amountFen}`);
      assert.deepEqual(pkgIds, [targetPkgId], `Target weaver packageIds mismatch: ${JSON.stringify(pkgIds)}`);
      matchedTarget = true;
    }
    assert.equal(rowYuan, (amountFen / 100).toFixed(2), `CSV amount mismatch for ${weaverNo}`);

    assertMemoSegments({
      rowMemo,
      weaverNo,
      expectedPeriodLabel,
      expectedBatchId,
      pkgCount: breakdown.totalPkgCount,
      expectedBankName: typeof userDoc.bankName === "string" ? userDoc.bankName.trim() : "",
    });

    assert.equal(breakdown.totalPayableFen, amountFen, `Accrued ledger sum (${breakdown.totalPayableFen}) != batch item amount (${amountFen}) for ${weaverNo}`);
  }
  assert(matchedTarget, `Target weaver ${targetWeaver.userId} missing from batch ${expectedBatchId}`);
  return { dataRows, rawCsvSha256: sha256Hex(rawCsvBuf), batchTotalFen };
}

export function assertRedactedBankCsvMatchesBatch(params: {
  redactedCsvText: string | Uint8Array;
  batchDoc: Record<string, unknown> | undefined;
  snap: PersistedDbSnapshot;
  expectedBatchId: string;
}): { rowCount: number; totalFen: number } {
  const { redactedCsvText, batchDoc, snap, expectedBatchId } = params;
  assert(isRecord(batchDoc), `Batch ${expectedBatchId} missing from snapshot`);
  assert.notEqual(batchDoc.status, "voided", `Batch ${expectedBatchId} must not be voided`);
  const items = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  assert(items.length >= 1, "Batch items cannot be empty");
  if (batchDoc.payeeCount !== undefined) {
    assert.equal(items.length, Number(batchDoc.payeeCount), `Batch payeeCount (${String(batchDoc.payeeCount)}) != items.length (${items.length})`);
  }

  const csvBody = assertExactSingleUtf8Bom(redactedCsvText, "bank-payout-redacted.csv");
  const csvRows = parseStrictCsvRows(csvBody, "bank-payout-redacted.csv");
  assert(csvRows.length >= 2, "Redacted CSV missing data rows");
  assert.deepEqual(csvRows[0], [...EXPECTED_BANK_CSV_HEADER]);
  const dataRows = csvRows.slice(1).map((r) => r.map((c) => c.trim()));
  assert.equal(dataRows.length, items.length, `Redacted CSV row count (${dataRows.length}) != batch items (${items.length})`);

  const seenCards = new Set<string>();
  const seenMemos = new Set<string>();
  for (const r of dataRows) {
    assert.equal(r.length, 4, `Expected 4 columns per redacted CSV row, got ${JSON.stringify(r)}`);
    const cardCell = r[1] ?? "";
    const memoCell = r[3] ?? "";
    assert(!seenCards.has(cardCell), `Duplicate masked bank card detected in redacted CSV: ${cardCell}`);
    assert(!seenMemos.has(memoCell), `Duplicate memo detected in redacted CSV: ${memoCell}`);
    seenCards.add(cardCell);
    seenMemos.add(memoCell);
  }

  const users = snap.collections.users ?? [];
  const ledgerEntries = snap.collections.ledgerEntries ?? [];
  const expectedPeriodLabel = deriveExpectedBatchPeriodLabel(batchDoc, expectedBatchId);
  let totalFen = 0;

  for (const it of items) {
    const weaverId = String(it.weaverId ?? "");
    const weaverNo = String(it.weaverNo ?? "");
    const realName = String(it.realName ?? "");
    const amountFen = Number(it.amountFen);
    const pkgIds = Array.isArray(it.packageIds) ? (it.packageIds as string[]) : [];
    const shortCode = weaverNo.trim().toUpperCase();
    const matches = dataRows.filter((r) => (r[3] ?? "").startsWith(`${shortCode}-`));
    assert.equal(matches.length, 1, `Expected 1 redacted CSV row for ${weaverNo}, got ${matches.length}`);
    const [rowName = "", rowCard = "", rowYuan = "", rowMemo = ""] = matches[0] ?? [];
    const userDoc = users.find((u) => u._id === weaverId);
    assert(userDoc, `User ${weaverId} missing from snapshot`);
    assert.equal(rowName, realName, `Redacted CSV payee name mismatch for ${weaverNo}`);
    assert(/^\d{6}\*{6}\d{4}$/.test(rowCard), `Redacted CSV card must be masked (6+6*+4) for ${weaverNo}, got "${rowCard}"`);
    assert.equal(rowCard.slice(-4), String(userDoc.bankCardLast4 ?? ""), `Redacted CSV card last4 mismatch for ${weaverNo}`);
    assert.equal(rowYuan, (amountFen / 100).toFixed(2), `Redacted CSV yuan mismatch for ${weaverNo}`);

    const batchCreatedAt = typeof batchDoc.createdAt === "number" ? Number(batchDoc.createdAt) : undefined;
    const batchLegalEntityId = typeof batchDoc.legalEntityId === "string" ? batchDoc.legalEntityId : undefined;
    const breakdown = computeWeaverBatchPayableBreakdown({
      weaverId,
      pkgIds,
      amountFen,
      batchCreatedAt,
      batchLegalEntityId,
      batchId: expectedBatchId,
      ledgerEntries,
    });
    assert(breakdown.totalPkgCount > 0, `Redacted CSV batch item ${weaverNo} has 0 linked packages`);
    const expectedBankName = typeof userDoc.bankName === "string" ? userDoc.bankName.trim() : "";
    assertMemoSegments({
      rowMemo,
      weaverNo,
      expectedPeriodLabel,
      expectedBatchId,
      pkgCount: breakdown.totalPkgCount,
      expectedBankName,
    });
    totalFen += amountFen;

    assert.equal(breakdown.totalPayableFen, amountFen, `Redacted CSV accrued ledger mismatch for ${weaverNo}`);
  }
  assert.equal(totalFen, Number(batchDoc.totalAmountFen), "Redacted CSV total != batch.totalAmountFen");
  return { rowCount: dataRows.length, totalFen };
}

export function assertRedactedBankReturnReceiptMatchesBatch(params: {
  bankReceiptDoc: unknown;
  redactedCsvText: string | Uint8Array;
  batchDoc: Record<string, unknown> | undefined;
  snap: PersistedDbSnapshot;
  expectedBatchId: string;
}): { paidCount: number; paidFen: number; returnedCount: number; returnedFen: number } {
  const { bankReceiptDoc, redactedCsvText, batchDoc, snap, expectedBatchId } = params;
  assert(isRecord(bankReceiptDoc), "bank-return-receipt-redacted.json must be an object");
  assert(isRecord(batchDoc), `Batch ${expectedBatchId} missing from snapshot`);
  assert.equal(batchDoc._id, expectedBatchId, `Batch _id mismatch: ${String(batchDoc._id)} vs ${expectedBatchId}`);
  assert.equal(batchDoc.status, "paid", `Expected paid batch ${expectedBatchId}, got ${String(batchDoc.status)}`);

  assertReceiptTimestampOrder({
    batchCreatedAt: Number(batchDoc.createdAt),
    reconciledAtUtcMs: Number(bankReceiptDoc.reconciledAtUtcMs),
    batchPaidAt: Number(batchDoc.paidAt),
  });

  assert.equal(
    bankReceiptDoc.batchId,
    expectedBatchId,
    `BANK_RECEIPT_BATCH_ID_MISMATCH: ${String(bankReceiptDoc.batchId)} vs ${expectedBatchId}`,
  );
  const batchTotalFen = Number(batchDoc.totalAmountFen);
  assert.equal(
    Number(bankReceiptDoc.exportedTotalFen),
    batchTotalFen,
    `BANK_RECEIPT_EXPORTED_TOTAL_MISMATCH: ${String(bankReceiptDoc.exportedTotalFen)} vs ${batchTotalFen}`,
  );
  if (bankReceiptDoc.batchCreatedAtUtcMs !== undefined) {
    assert.equal(
      Number(bankReceiptDoc.batchCreatedAtUtcMs),
      Number(batchDoc.createdAt),
      `BANK_RECEIPT_CREATED_AT_MISMATCH: ${String(bankReceiptDoc.batchCreatedAtUtcMs)} vs ${String(batchDoc.createdAt)}`,
    );
  }

  const items = Array.isArray(batchDoc.items) ? batchDoc.items.filter(isRecord) : [];
  assert(items.length >= 1, "Batch items cannot be empty");
  const rawReceipts = bankReceiptDoc.receipts;
  assert(
    Array.isArray(rawReceipts) && rawReceipts.length > 0,
    "BANK_RECEIPT_MISSING: redacted bank return receipt list is empty",
  );
  const receipts: ReadonlyArray<Record<string, unknown>> = rawReceipts.filter(isRecord);
  assert.equal(
    receipts.length,
    rawReceipts.length,
    "BANK_RECEIPT_INVALID_ROW: every receipt entry must be a JSON object",
  );
  assert.equal(
    receipts.length,
    items.length,
    `BANK_RECEIPT_COUNT_MISMATCH: expected ${items.length} receipts, got ${receipts.length}`,
  );

  const csvBody = assertExactSingleUtf8Bom(redactedCsvText, "bank-payout-redacted.csv");
  const csvAllRows = parseStrictCsvRows(csvBody, "bank-payout-redacted.csv");
  assert(csvAllRows.length >= 2, "Redacted CSV missing data rows");
  assert.deepEqual(csvAllRows[0], [...EXPECTED_BANK_CSV_HEADER], `Unexpected redacted CSV header: ${JSON.stringify(csvAllRows[0])}`);
  const csvRows = csvAllRows.slice(1).map((r) => r.map((c) => c.trim()));
  assert.equal(csvRows.length, items.length, `Redacted CSV row count (${csvRows.length}) != batch items (${items.length})`);

  const users = snap.collections.users ?? [];
  const ledgerEntries = snap.collections.ledgerEntries ?? [];
  const seenWeavers = new Set<string>();
  let paidCount = 0;
  let paidFen = 0;
  let returnedCount = 0;
  let returnedFen = 0;

  for (const it of items) {
    const weaverId = String(it.weaverId ?? "");
    const weaverNo = String(it.weaverNo ?? "");
    const realName = String(it.realName ?? "");
    const itemFen = Number(it.amountFen);
    assert(weaverId && weaverNo && realName && Number.isSafeInteger(itemFen) && itemFen > 0, `Invalid batch item: ${JSON.stringify(it)}`);

    const recMatches = receipts.filter((r) => r.weaverId === weaverId);
    assert.equal(recMatches.length, 1, `BANK_RECEIPT_MISSING_ROW: expected 1 receipt for ${weaverId}, got ${recMatches.length}`);
    assert(!seenWeavers.has(weaverId), `Duplicate bank receipt for ${weaverId}`);
    seenWeavers.add(weaverId);
    const rec = recMatches[0]!;

    const shortCode = weaverNo.trim().toUpperCase();
    const csvMatches = csvRows.filter((r) => (r[3] ?? "").startsWith(`${shortCode}-`));
    assert.equal(csvMatches.length, 1, `Expected 1 redacted CSV row for ${weaverNo}, got ${csvMatches.length}`);
    const [csvName = "", csvCard = "", csvYuan = ""] = csvMatches[0] ?? [];
    const csvFen = Math.round(Number(csvYuan) * 100);

    const userDoc = users.find((u) => u._id === weaverId);
    assert(userDoc, `User ${weaverId} missing from snapshot`);

    assert.equal(rec.payeeName, realName, `BANK_RECEIPT_PAYEE_MISMATCH: ${String(rec.payeeName)} vs ${realName}`);
    assert.equal(rec.payeeName, csvName, `BANK_RECEIPT_CSV_PAYEE_MISMATCH: ${String(rec.payeeName)} vs ${csvName}`);
    assert(
      typeof rec.cardNoOrMask === "string" && /^\d{6}\*{6}\d{4}$/.test(rec.cardNoOrMask),
      `BANK_RECEIPT_MASKED_CARD_INVALID for ${weaverId}: "${String(rec.cardNoOrMask)}"`,
    );
    assert.equal(rec.cardNoOrMask, csvCard, `BANK_RECEIPT_MASKED_CARD_MISMATCH for ${weaverId}`);
    assert.equal(rec.cardNoOrMask.slice(-4), String(userDoc.bankCardLast4 ?? ""), `BANK_RECEIPT_CARD_LAST4_MISMATCH for ${weaverId}`);
    assert.equal(rec.amountFen, itemFen, `BANK_RECEIPT_AMOUNT_MISMATCH: receipt=${String(rec.amountFen)} vs batch=${itemFen}`);
    assert.equal(rec.amountFen, csvFen, `BANK_RECEIPT_CSV_AMOUNT_MISMATCH: receipt=${String(rec.amountFen)} vs csv=${csvFen}`);

    const payouts = ledgerEntries.filter(
      (e) =>
        e._id === `payout:${expectedBatchId}:${weaverId}` ||
        (e.eventType === "payout" &&
          e.settlementBatchId === expectedBatchId &&
          (e.payeeId === weaverId ||
            (Array.isArray(e.lines) && e.lines.some((l) => isRecord(l) && l.subAccountId === weaverId)))),
    );

    if (rec.status === "SUCCESS") {
      assert(
        typeof rec.bankTxnNo === "string" && rec.bankTxnNo.trim().length >= 6,
        `BANK_RECEIPT_MISSING_TXN_NO: SUCCESS receipt for ${weaverId} requires bankTxnNo`,
      );
      assert.equal(
        it.status,
        "paid",
        `BANK_RECEIPT_STATUS_MISMATCH: receipt SUCCESS but batch item status=${String(it.status)} for ${weaverId}`,
      );
      assert.equal(it.paidAt, batchDoc.paidAt, `Batch item paidAt mismatch for ${weaverId}`);
      assert.equal(payouts.length, 1, `BANK_RECEIPT_PAYOUT_LEDGER_MISSING: expected 1 payout ledger for ${weaverId}, got ${payouts.length}`);
      const pay = payouts[0]!;
      assert.equal(pay._id, `payout:${expectedBatchId}:${weaverId}`, `Unexpected payout ledger _id: ${String(pay._id)}`);
      const rawPayLines = Array.isArray(pay.lines) ? pay.lines : [];
      assert(rawPayLines.every(isRecord), `BANK_RECEIPT_PAYOUT_LEDGER_INVALID_LINE for ${weaverId}`);
      assert.deepEqual(
        rawPayLines.map((l) => [l.accountCode, l.debitFen, l.creditFen, l.subAccountId]),
        [
          ["LIAB_WEAVER_PAYABLE", itemFen, 0, weaverId],
          ["ASSET_BANK_CASH", 0, itemFen, undefined],
        ],
        `BANK_RECEIPT_PAYOUT_LEDGER_LINES_MISMATCH for ${weaverId}`,
      );
      paidCount++;
      paidFen += itemFen;
    } else if (rec.status === "RETURNED") {
      assert(
        typeof rec.returnReason === "string" && rec.returnReason.trim().length > 0,
        `BANK_RECEIPT_MISSING_RETURN_REASON: RETURNED receipt for ${weaverId} requires returnReason`,
      );
      assert.equal(
        it.status,
        "failed",
        `BANK_RECEIPT_STATUS_MISMATCH: receipt RETURNED but batch item status=${String(it.status)} for ${weaverId}`,
      );
      assert.equal(payouts.length, 0, `BANK_RECEIPT_RETURNED_HAS_PAYOUT: returned weaver ${weaverId} has ${payouts.length} payout ledger(s)`);
      returnedCount++;
      returnedFen += itemFen;
    } else {
      assert.fail(`BANK_RECEIPT_UNSUPPORTED_STATUS: ${String(rec.status)}`);
    }
  }

  assert(paidCount >= 1, "BANK_RECEIPT_NO_PAID_ROWS: expected >= 1 paid receipt in settled batch");
  assert.equal(
    paidFen + returnedFen,
    batchTotalFen,
    `BANK_RECEIPT_TOTAL_MISMATCH: paid(${paidFen}) + returned(${returnedFen}) != batch(${batchTotalFen})`,
  );
  return { paidCount, paidFen, returnedCount, returnedFen };
}

export function reconcileBankReturnReceipt(params: {
  rawCsvBuf: Buffer;
  batchDoc: Record<string, unknown>;
  receipts: readonly SimulatedBankReceiptItem[];
  expectedCardsByWeaverId?: Readonly<Record<string, string>>;
  expectedBatchId?: string;
  reconciledAtUtcMs?: number;
}): BankReceiptReconcileOutcome {
  const { rawCsvBuf, batchDoc, receipts } = params;
  const items = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  assert(items.length >= 1, "Batch items cannot be empty during bank receipt reconciliation");
  assert(Array.isArray(receipts) && receipts.length > 0, "BANK_RECEIPT_MISSING: Bank return receipt list is empty");

  const batchId = params.expectedBatchId ?? String(batchDoc._id ?? "");
  assert(batchId.length > 0 && String(batchDoc._id) === batchId, `BANK_RECEIPT_BATCH_ID_MISMATCH: ${String(batchDoc._id)} vs ${batchId}`);
  if (params.reconciledAtUtcMs !== undefined) {
    assert(typeof batchDoc.createdAt === "number" && Number.isFinite(batchDoc.createdAt), `Batch ${batchId} missing numeric createdAt`);
    assert(
      params.reconciledAtUtcMs >= Number(batchDoc.createdAt),
      `BANK_RECEIPT_TIMESTAMP_BEFORE_BATCH_CREATED: reconciledAtUtcMs (${params.reconciledAtUtcMs}) < batch.createdAt (${String(batchDoc.createdAt)})`,
    );
  }

  const csvBody = assertExactSingleUtf8Bom(rawCsvBuf, "Bank return reconciliation raw CSV");
  const csvAllRows = parseStrictCsvRows(csvBody, "Bank return reconciliation raw CSV");
  assert(csvAllRows.length >= 2, `Expected header + >=1 data row in reconciliation CSV, got ${csvAllRows.length}`);
  assert.deepEqual(csvAllRows[0], [...EXPECTED_BANK_CSV_HEADER], `Unexpected reconciliation CSV header: ${JSON.stringify(csvAllRows[0])}`);
  const rawCsvDataRows = csvAllRows.slice(1);
  for (let i = 0; i < rawCsvDataRows.length; i++) {
    const rawRow = rawCsvDataRows[i]!;
    assert.equal(rawRow.length, 4, `Expected 4 columns per reconciliation CSV row, got ${JSON.stringify(rawRow)}`);
    assert(/^\d{16,19}$/.test(rawRow[1] ?? ""), `BANK_RECEIPT_CSV_CARD_NOT_UNMASKED at row ${i + 1}`);
  }
  const csvRows = rawCsvDataRows.map((r) => r.map((c) => c.trim()));
  assert.equal(receipts.length, items.length, `BANK_RECEIPT_COUNT_MISMATCH: expected ${items.length} receipts, got ${receipts.length}`);
  assert.equal(csvRows.length, items.length, `CSV row count (${csvRows.length}) != batch items (${items.length})`);

  const seenReceiptWeavers = new Set<string>();
  const failedWeaverIds: string[] = [];
  const failReasons: Record<string, string> = {};
  let expectedPaidFen = 0;
  let expectedPaidCount = 0;

  for (const it of items) {
    const weaverId = String(it.weaverId ?? "");
    const weaverNo = String(it.weaverNo ?? "");
    const realName = String(it.realName ?? "");
    const itemFen = Number(it.amountFen);
    const matches: SimulatedBankReceiptItem[] = receipts.filter((r) => r.weaverId === weaverId);
    assert.equal(matches.length, 1, `BANK_RECEIPT_MISSING_ROW: expected 1 receipt for ${weaverId}, got ${matches.length}`);
    assert(!seenReceiptWeavers.has(weaverId), `Duplicate bank receipt for ${weaverId}`);
    seenReceiptWeavers.add(weaverId);

    const rec = matches[0];
    assert(rec, `Missing receipt object for ${weaverId}`);
    const csvMatches = csvRows.filter((r) => (r[3] ?? "").startsWith(`${weaverNo}-`));
    assert.equal(csvMatches.length, 1, `Expected 1 CSV row for ${weaverNo}`);
    const csvRow = csvMatches[0];
    assert(csvRow, `Missing CSV row for ${weaverNo}`);
    const csvCard = csvRow[1] ?? "";
    const csvYuan = csvRow[2] ?? "";
    const csvMemo = csvRow[3] ?? "";
    const csvFen = Math.round(Number(csvYuan) * 100);
    assert(/^\d{16,19}$/.test(csvCard), `BANK_RECEIPT_CSV_CARD_NOT_UNMASKED for ${weaverNo}`);
    const csvMemoParts = csvMemo.split("·");
    assert.equal(csvMemoParts[2], batchId, `BANK_RECEIPT_CSV_BATCH_MISMATCH: expected exact batchId=${batchId}, got ${String(csvMemoParts[2])} in "${csvMemo}"`);

    const expectedCard = params.expectedCardsByWeaverId?.[weaverId] ?? KNOWN_SEED_FIXTURE_CARDS[weaverId];
    if (expectedCard !== undefined) {
      assert.equal(csvCard, expectedCard, `BANK_RECEIPT_CSV_FULL_CARD_MISMATCH for ${weaverNo}`);
    }

    assert.equal(rec.payeeName, realName, `BANK_RECEIPT_PAYEE_MISMATCH: ${rec.payeeName} vs ${realName}`);
    assert.equal(rec.payeeName, csvRow[0], `BANK_RECEIPT_CSV_PAYEE_MISMATCH: ${rec.payeeName} vs ${String(csvRow[0])}`);
    if (rec.status === "SUCCESS" || params.expectedCardsByWeaverId !== undefined) {
      assert(/^\d{16,19}$/.test(rec.cardNoOrMask), `BANK_RECEIPT_CARD_NOT_UNMASKED: live reconciliation requires full unmasked card digits for ${weaverId}`);
      assert.equal(rec.cardNoOrMask, csvCard, `BANK_RECEIPT_FULL_CARD_MISMATCH for ${weaverId}`);
      if (expectedCard !== undefined) {
        assert.equal(rec.cardNoOrMask, expectedCard, `BANK_RECEIPT_EXPECTED_CARD_MISMATCH for ${weaverId}`);
      }
    } else if (/^\d{16,19}$/.test(rec.cardNoOrMask)) {
      assert.equal(rec.cardNoOrMask, csvCard, `BANK_RECEIPT_FULL_CARD_MISMATCH for ${weaverId}`);
    } else {
      assert.equal(rec.cardNoOrMask, `${csvCard.slice(0, 6)}******${csvCard.slice(-4)}`, `BANK_RECEIPT_MASKED_CARD_MISMATCH for ${weaverId}`);
    }
    assert.equal(rec.amountFen, itemFen, `BANK_RECEIPT_AMOUNT_MISMATCH: receipt=${rec.amountFen} vs batch=${itemFen}`);
    assert.equal(rec.amountFen, csvFen, `BANK_RECEIPT_CSV_AMOUNT_MISMATCH: receipt=${rec.amountFen} vs csv=${csvFen}`);

    if (rec.status === "SUCCESS") {
      assert(typeof rec.bankTxnNo === "string" && rec.bankTxnNo.trim().length >= 6, `BANK_RECEIPT_MISSING_TXN_NO: SUCCESS receipt for ${weaverId} requires bankTxnNo`);
      expectedPaidFen += rec.amountFen;
      expectedPaidCount++;
    } else if (rec.status === "RETURNED") {
      assert(typeof rec.returnReason === "string" && rec.returnReason.trim().length > 0, `BANK_RECEIPT_MISSING_RETURN_REASON: RETURNED receipt for ${weaverId} requires returnReason`);
      failedWeaverIds.push(weaverId);
      failReasons[weaverId] = rec.returnReason.trim();
    } else {
      assert.fail(`Unsupported bank receipt status: ${String(rec.status)}`);
    }
  }
  return { expectedPaidFen, expectedPaidCount, failedWeaverIds, failReasons };
}

export function assertBankNegativeControlsAllRejected(controlsDoc: unknown): number {
  assert(isRecord(controlsDoc), "bank-receipt-controls.json must be an object");
  const neg = controlsDoc.negativeControls;
  assert(isRecord(neg), "bank-receipt-controls.json missing negativeControls object");
  const requiredControls = [
    "missingReceiptRow",
    "amountMismatch",
    "wrongTargetCardSameLast4",
    "wrongReturnedCardSameLast4",
    "sameDayOtherBatchInMemo",
  ];
  for (const name of requiredControls) {
    const val: string = String(neg[name] ?? "");
    assert(val.startsWith("rejected:"), `Required bank receipt negative control "${name}" was not rejected (got "${val}")`);
  }
  return requiredControls.length;
}

export function assertFinalReconcileResponse(finalReconcileResp: unknown, minWeavers = 2): void {
  assert(isRecord(finalReconcileResp), `Expected object from cron.dailySettleAndReconcile, got ${JSON.stringify(finalReconcileResp)}`);
  if ("ok" in finalReconcileResp && finalReconcileResp.ok !== undefined) {
    assert.equal(finalReconcileResp.ok, true, `Expected finalReconcileResp.ok === true, got ${JSON.stringify(finalReconcileResp.ok)}`);
  }
  if ("mismatchCount" in finalReconcileResp && finalReconcileResp.mismatchCount !== undefined) {
    assert.equal(finalReconcileResp.mismatchCount, 0, `Expected finalReconcileResp.mismatchCount === 0, got ${JSON.stringify(finalReconcileResp.mismatchCount)}`);
  }
  assert.equal(finalReconcileResp.failedCount, 0, `Expected failedCount===0, got ${JSON.stringify(finalReconcileResp.failedCount)}`);
  assert(
    typeof finalReconcileResp.settledReadyCount === "number" && Number.isSafeInteger(finalReconcileResp.settledReadyCount),
    `Missing numeric settledReadyCount in reconcile response: ${JSON.stringify(finalReconcileResp)}`,
  );
  assert(
    typeof finalReconcileResp.reconciledWeavers === "number" && finalReconcileResp.reconciledWeavers >= minWeavers,
    `Expected reconciledWeavers >= ${minWeavers}, got ${JSON.stringify(finalReconcileResp.reconciledWeavers)}`,
  );
  assert(
    Array.isArray(finalReconcileResp.mismatches) && finalReconcileResp.mismatches.length === 0,
    `Expected empty mismatches array, got ${JSON.stringify(finalReconcileResp.mismatches)}`,
  );
  assert(!finalReconcileResp.analyticsError, `Unexpected analyticsError: ${String(finalReconcileResp.analyticsError)}`);
}

export function assertFinalSettlementAndLedger(params: {
  snapFinal: PersistedDbSnapshot;
  cloudDbFile: string;
  finalReconcileResp: unknown;
  batchId: string;
  pkgId: string;
  targetWeaverId: string;
  returnedWeaverId?: string;
  expectedReturnedPayableFen?: number;
}) {
  const { snapFinal, cloudDbFile, finalReconcileResp, batchId, pkgId, targetWeaverId, returnedWeaverId, expectedReturnedPayableFen } = params;
  assertFinalReconcileResponse(finalReconcileResp, 2);

  const batches = snapFinal.collections.settlementBatches ?? [];
  const batchDoc = batches.find((b) => b._id === batchId);
  assert(batchDoc, `Paid settlement batch ${batchId} missing from final DB snapshot`);
  assert.equal(batchDoc.status, "paid", `Expected final batch status=paid, got ${String(batchDoc.status)}`);
  const batchItems = Array.isArray(batchDoc.items) ? (batchDoc.items as Array<Record<string, unknown>>) : [];
  const targetItem = batchItems.find((i) => i.weaverId === targetWeaverId);
  assert(targetItem, `Target weaver ${targetWeaverId} missing from paid batch ${batchId}`);
  assert.equal(targetItem.status, "paid", `Expected target batch item status=paid, got ${String(targetItem.status)}`);
  assert.equal(targetItem.amountFen, 2800, `Expected target batch item amountFen=2800, got ${String(targetItem.amountFen)}`);
  assert.deepEqual(targetItem.packageIds, [pkgId], `Expected target batch item packageIds=[${pkgId}]`);
  assert(typeof targetItem.paidAt === "number" && targetItem.paidAt > 0, "Target batch item missing paidAt");

  const pkgs = snapFinal.collections.orderPackages ?? [];
  const pkgFinal = pkgs.find((p) => p._id === pkgId);
  assert(pkgFinal, `Target package ${pkgId} missing from final DB`);
  assert.equal(pkgFinal.status, "settled", `Expected target package status=settled, got ${String(pkgFinal.status)}`);
  assert.equal(pkgFinal.settledBatchId, batchId, `Expected settledBatchId=${batchId}, got ${String(pkgFinal.settledBatchId)}`);

  const accounts = snapFinal.collections.weaverAccounts ?? [];
  const targetAcc = accounts.find((a) => a.userId === targetWeaverId);
  assert(targetAcc, `Target weaver account ${targetWeaverId} missing`);
  assert.equal(Number(targetAcc.payableBalanceFen), 0, `Expected target payableBalanceFen=0, got ${String(targetAcc.payableBalanceFen)}`);
  assert.equal(Number(targetAcc.yarnPoolBalanceFen), 400, `Expected target yarnPoolBalanceFen=400, got ${String(targetAcc.yarnPoolBalanceFen)}`);

  const ledgerEntries = snapFinal.collections.ledgerEntries ?? [];
  if (returnedWeaverId) {
    const retItem = batchItems.find((i) => i.weaverId === returnedWeaverId);
    assert(retItem, `Returned weaver ${returnedWeaverId} missing from batch ${batchId}`);
    assert.equal(retItem.status, "failed", `Expected returned weaver batch item status=failed, got ${String(retItem.status)}`);
    const retAcc = accounts.find((a) => a.userId === returnedWeaverId);
    assert(retAcc, `Returned weaver account ${returnedWeaverId} missing`);
    if (expectedReturnedPayableFen !== undefined) {
      assert.equal(Number(retAcc.payableBalanceFen), expectedReturnedPayableFen, `Returned weaver payableBalanceFen mismatch`);
    }
    const retPkgIds = Array.isArray(retItem.packageIds) ? (retItem.packageIds as string[]) : [];
    assert(retPkgIds.length > 0, "Returned weaver item must have >= 1 packageId");
    for (const rpid of retPkgIds) {
      const rpkg = pkgs.find((p) => p._id === rpid);
      assert(rpkg, `Returned weaver package ${rpid} missing`);
      assert.equal(rpkg.status, "settled_ready", `Returned weaver package ${rpid} must remain settled_ready`);
      assert.equal(rpkg.settledBatchId, undefined, `Returned weaver package ${rpid} must NOT have settledBatchId`);
    }
    const retPayouts = ledgerEntries.filter(
      (e) => e.eventType === "payout" && e.settlementBatchId === batchId && (e.payeeId === returnedWeaverId || String(e._id).includes(returnedWeaverId)),
    );
    assert.equal(retPayouts.length, 0, `Returned weaver ${returnedWeaverId} must have 0 payout ledger entries in ${batchId}`);
  }

  const targetLedger = ledgerEntries.filter(
    (e) =>
      e.bizId === pkgId ||
      e.payeeId === targetWeaverId ||
      (Array.isArray(e.lines) && (e.lines as Array<Record<string, unknown>>).some((l) => l.subAccountId === targetWeaverId)),
  );
  assert.equal(targetLedger.length, 4, `Expected exactly 4 target ledger entries, got ${targetLedger.length}`);

  const yarnEntry = assertLedgerPair(targetLedger, `accrue_yarn:${pkgId}`, "EXP_MATERIAL_COST", "LIAB_YARN_POOL", 400, targetWeaverId, "cr");
  const shipEntry = assertLedgerPair(targetLedger, `ship_fee:${pkgId}`, "EXP_SHIPPING_PLATFORM", "ASSET_DOUYIN_AR", 350);
  const craftEntry = assertLedgerPair(targetLedger, `accrue:${pkgId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, targetWeaverId, "cr");
  const payEntry = assertLedgerPair(targetLedger, `payout:${batchId}:${targetWeaverId}`, "LIAB_WEAVER_PAYABLE", "ASSET_BANK_CASH", 2800, targetWeaverId, "dr");
  assert.equal(payEntry.createdAt, targetItem.paidAt, "payout ledger createdAt must match batch item paidAt");
  assert(Number(payEntry.createdAt) > Number(craftEntry.createdAt), "payout must occur after craft accrual");

  const readDebitFen = (entry: Record<string, unknown>): number => {
    const lines = Array.isArray(entry.lines) ? (entry.lines as Array<Record<string, unknown>>) : [];
    const fen = Number(lines[0]?.debitFen);
    assert(Number.isSafeInteger(fen) && fen > 0, `Invalid positive debitFen on ledger entry ${String(entry._id)}`);
    return fen;
  };
  const retAccForSummary = returnedWeaverId ? accounts.find((a) => a.userId === returnedWeaverId) : undefined;
  const derivedAmounts = {
    yarnAccrualFen: readDebitFen(yarnEntry),
    shippingFeeFen: readDebitFen(shipEntry),
    craftFeeFen: readDebitFen(craftEntry),
    settledPaidFen: Number(targetItem.amountFen),
    returnedRetainedFen: retAccForSummary ? Number(retAccForSummary.payableBalanceFen) : 0,
  };

  const configDocs = snapFinal.collections.config ?? [];
  const dailyRecDoc = configDocs.find((c) => c._id === "dailyReconcile");
  const dailyRecVal = isRecord(dailyRecDoc?.value) ? dailyRecDoc.value : null;
  assert(dailyRecVal, "config.dailyReconcile.value missing from final DB snapshot");
  assert.equal(dailyRecVal.ok, true, `Expected config.dailyReconcile.value.ok === true`);
  assert.equal(dailyRecVal.failedCount, 0, `Expected dailyReconcile.failedCount === 0`);
  assert.equal(dailyRecVal.mismatchCount, 0, `Expected dailyReconcile.mismatchCount === 0`);
  assert.deepEqual(dailyRecVal.mismatches, [], `Expected dailyReconcile.mismatches === []`);
  assert(Number(dailyRecVal.reconciledWeavers) >= 2, `Expected reconciledWeavers >= 2`);
  assert(Number(dailyRecVal.reconciledAt) >= Number(payEntry.createdAt), `Expected dailyReconcile.reconciledAt >= payout createdAt`);

  const cronJobDoc = configDocs.find((c) => c._id === "cronJob_dailySettleAndReconcile");
  assert.equal(cronJobDoc?.status, "succeeded", `Expected cronJob_dailySettleAndReconcile.status === "succeeded"`);

  const ledgerAudit = verifyPersistedDoubleEntryLedger(cloudDbFile);
  assert.equal(ledgerAudit.unbalancedEntryIds.length, 0, `Unbalanced entries: ${JSON.stringify(ledgerAudit.unbalancedEntryIds)}`);
  assert.equal(ledgerAudit.accountDrifts.length, 0, `Account drifts: ${JSON.stringify(ledgerAudit.accountDrifts)}`);
  assert.equal(ledgerAudit.negativeWalletCount, 0, "Negative wallet detected");
  assert.equal(ledgerAudit.totalDebitFen, ledgerAudit.totalCreditFen, `Ledger debit ${ledgerAudit.totalDebitFen} != credit ${ledgerAudit.totalCreditFen}`);

  return { ledgerAudit, dailyReconcile: dailyRecVal, derivedAmounts };
}
