#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { encryptBankCard } from "../../packages/cloud/src/kit/crypto.ts";
import type { PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import {
  assertExportedBankCsvAndRedownload,
  assertFinalReconcileResponse,
  assertFinalSettlementAndLedger,
  assertFreightReconciliationDelta,
  assertReceiptTimestampOrder,
  assertRedactedBankCsvMatchesBatch,
  assertRedactedBankReturnReceiptMatchesBatch,
  reconcileBankReturnReceipt,
} from "./financeValidators.ts";
import { makeSolidPng, redactText } from "./redaction.ts";
import {
  KNOWN_SEED_FIXTURE_CARDS,
  TARGET_TEST_BANK_NAME,
  TARGET_TEST_CARD_NO,
  type ModalSpySnapshot,
  type PreviewSpySnapshot,
  type ProbeReport,
  type SimulatedBankReceiptItem,
} from "./types.ts";
import {
  assertCleanVerifiedMpConsole,
  assertConsistentPickupEta,
  assertDeepBlindQcRedacted,
  assertDistinctThreePhotos,
  assertExactPatternLoaded,
  assertExternalSignBackPropagated,
  assertRealModalSpy,
  assertRealPreviewSpyAndShots,
  assertStep10IndependentZeroSignControl,
  assertStrictBagBindingAndAdminReadyCount,
  assertUnifiedOfferCountdown,
} from "./validators.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GUIDES_DIR = path.join(REPO_ROOT, "packages/mp-weaver/assets/guides");
const SEED_LIVE_CARD_NO = KNOWN_SEED_FIXTURE_CARDS.usr_w_live_01 ?? "6214830012348821";
const SYNTHETIC_CRYPTO_SECRET = "wxtz-synthetic-counterexample-bank-key-2026-min32chars";

export interface CounterexampleFixtureBundle {
  sourceLabel: string;
  snapFinal: PersistedDbSnapshot;
  pkgId: string;
  targetWeaverId: string;
  targetWeaverNo: string;
  targetRealName: string;
  targetCardNo: string;
  seedWeaverId: string;
  seedCardNo: string;
  batchId: string;
  expectedPeriodLabel: string;
  batchExported: Record<string, unknown>;
  batchFinal: Record<string, unknown>;
  dbPattern: Record<string, unknown>;
  rawCsvBuf: Buffer;
  redactedCsvText: string;
  expectedCardsByWeaverId: Record<string, string>;
  bankCryptoSecret?: string;
  frontPng: Buffer;
  sidePng: Buffer;
  sealPng: Buffer;
  isReturnedSeedInBase: boolean;
}

class ProbeSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeSetupError";
  }
}

function mutateMiddleDigit(card: string): string {
  return `${card.slice(0, 6)}${card[6] === "9" ? "8" : "9"}${card.slice(7)}`;
}

function replaceRequired(source: string, search: string, replacement: string): string {
  if (!source.includes(search)) {
    throw new ProbeSetupError(`PROBE_SETUP_ERROR: expected substring "${search}" not found`);
  }
  return source.replace(search, replacement);
}

function replaceAllRequired(source: string, search: string, replacement: string): string {
  if (!source.includes(search)) {
    throw new ProbeSetupError(`PROBE_SETUP_ERROR: expected substring "${search}" not found`);
  }
  return source.replaceAll(search, replacement);
}

function runProbe(fn: () => void): "accepted" | "rejected" {
  try {
    fn();
    return "accepted";
  } catch (err) {
    if (err instanceof ProbeSetupError) throw err;
    if (err instanceof assert.AssertionError || (err as { code?: string })?.code === "ERR_ASSERTION") {
      return "rejected";
    }
    throw err;
  }
}

export function buildSyntheticAcceptanceFixture(): CounterexampleFixtureBundle {
  const pkgId = "pkg_syn_01";
  const orderId = "ord_syn_01";
  const extOrderId = "6926123287248621582";
  const targetWeaverId = "usr_so_w1";
  const targetWeaverNo = "ZJ26201";
  const targetRealName = "陈清织";
  const seedWeaverId = "usr_w_live_01";
  const seedWeaverNo = "WV-JZH-001";
  const seedRealName = "林织巧";
  const batchId = "batch_20270114";
  const expectedPeriodLabel = "202701上";
  const batchCreatedAt = 1799933503190;
  const batchPaidAt = 1799933504041;
  const craftAccruedAt = 1799333529000;
  const signMs = 1798728714000;

  const dbPattern: Record<string, unknown> = {
    _id: "pat_sasa_01",
    skuCode: "TZ-SASA-01",
    version: 1,
    status: "approved",
    parts: [
      {
        partName: "主体",
        steps: [
          { rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 },
          { rowNo: 2, text: "奶白 6V", stitchCount: 12 },
          { rowNo: 3, text: "奶白 (X, V)*6", stitchCount: 18 },
        ],
      },
      {
        partName: "腮红与挂绳",
        steps: [
          { rowNo: 4, text: "浅粉 环起 6X", stitchCount: 6 },
          { rowNo: 5, text: "锁针 18CH 挂绳", stitchCount: 18 },
          { rowNo: 6, text: "缝合收尾", stitchCount: 1 },
        ],
      },
    ],
  };

  const batchItems: Array<Record<string, unknown>> = [
    {
      weaverId: seedWeaverId,
      weaverNo: seedWeaverNo,
      realName: seedRealName,
      amountFen: 6000,
      packageIds: ["pkg_seed_01", "pkg_seed_02"],
      status: "failed",
      failReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET",
    },
    {
      weaverId: targetWeaverId,
      weaverNo: targetWeaverNo,
      realName: targetRealName,
      amountFen: 2800,
      packageIds: [pkgId],
      status: "paid",
      paidAt: batchPaidAt,
    },
  ];

  const batchFinal: Record<string, unknown> = {
    _id: batchId,
    status: "paid",
    payeeCount: 2,
    totalAmountFen: 8800,
    createdAt: batchCreatedAt,
    paidAt: batchPaidAt,
    items: batchItems,
  };
  const batchExported: Record<string, unknown> = {
    ...structuredClone(batchFinal),
    status: "exported",
    items: batchItems.map((it) => ({ ...it, status: "pending" })),
  };

  const snapFinal: PersistedDbSnapshot = {
    collections: {
      patterns: [dbPattern],
      users: [
        {
          _id: targetWeaverId,
          weaverNo: targetWeaverNo,
          realName: targetRealName,
          bankCardLast4: TARGET_TEST_CARD_NO.slice(-4),
          bankCardEncrypted: encryptBankCard(TARGET_TEST_CARD_NO, SYNTHETIC_CRYPTO_SECRET),
          bankName: TARGET_TEST_BANK_NAME,
        },
        {
          _id: seedWeaverId,
          weaverNo: seedWeaverNo,
          realName: seedRealName,
          bankCardLast4: SEED_LIVE_CARD_NO.slice(-4),
          bankCardEncrypted: encryptBankCard(SEED_LIVE_CARD_NO, SYNTHETIC_CRYPTO_SECRET),
          bankName: TARGET_TEST_BANK_NAME,
        },
      ],
      orders: [{ _id: orderId, externalOrderId: extOrderId, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "fulfilled" }],
      orderPackages: [
        {
          _id: pkgId,
          externalOrderIds: [extOrderId],
          assignedWeaverId: targetWeaverId,
          status: "settled",
          signedAt: signMs,
          settleEligibleAt: signMs + 7 * 86_400_000,
          settledBatchId: batchId,
        },
        { _id: "pkg_seed_01", assignedWeaverId: seedWeaverId, status: "settled_ready" },
        { _id: "pkg_seed_02", assignedWeaverId: seedWeaverId, status: "settled_ready" },
      ],
      shipments: [{ _id: `ship_${pkgId}`, packageId: pkgId, status: "signed", shippingCostFen: 350 }],
      weaverAccounts: [
        { _id: targetWeaverId, userId: targetWeaverId, payableBalanceFen: 0, yarnPoolBalanceFen: 400 },
        { _id: seedWeaverId, userId: seedWeaverId, payableBalanceFen: 6000, yarnPoolBalanceFen: 0 },
      ],
      settlementBatches: [batchFinal],
      ledgerEntries: [
        {
          _id: "accrue:pkg_seed_01",
          eventType: "craft_accrue",
          bizId: "pkg_seed_01",
          createdAt: craftAccruedAt - 20_000,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 3000, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 3000, subAccountId: seedWeaverId },
          ],
        },
        {
          _id: "accrue:pkg_seed_02",
          eventType: "craft_accrue",
          bizId: "pkg_seed_02",
          createdAt: craftAccruedAt - 10_000,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 3000, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 3000, subAccountId: seedWeaverId },
          ],
        },
        {
          _id: `accrue_yarn:${pkgId}`,
          eventType: "yarn_accrue_ship",
          bizId: pkgId,
          createdAt: signMs - 3_600_000,
          lines: [
            { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
            { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: targetWeaverId },
          ],
        },
        {
          _id: `ship_fee:${pkgId}`,
          eventType: "shipping_fee_reconcile",
          bizId: pkgId,
          createdAt: signMs - 3_500_000,
          lines: [
            { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
            { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
          ],
        },
        {
          _id: `accrue:${pkgId}`,
          eventType: "craft_accrue",
          bizId: pkgId,
          createdAt: craftAccruedAt,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: targetWeaverId },
          ],
        },
        {
          _id: `payout:${batchId}:${targetWeaverId}`,
          eventType: "payout",
          settlementBatchId: batchId,
          payeeId: targetWeaverId,
          createdAt: batchPaidAt,
          lines: [
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: targetWeaverId },
            { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 },
          ],
        },
      ],
      config: [
        {
          _id: "dailyReconcile",
          value: {
            ymd: "20270114",
            reconciledAt: batchPaidAt + 500,
            ok: true,
            settledReadyCount: 0,
            failedCount: 0,
            reconciledWeavers: 2,
            mismatchCount: 0,
            mismatches: [],
          },
        },
        { _id: "cronJob_dailySettleAndReconcile", status: "succeeded" },
      ],
    },
  };

  const csvBody = [
    "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
    `${seedRealName},${SEED_LIVE_CARD_NO},60.00,${seedWeaverNo}-${expectedPeriodLabel}·无限天真委托加工费·${batchId}·共2包·${TARGET_TEST_BANK_NAME}`,
    `${targetRealName},${TARGET_TEST_CARD_NO},28.00,${targetWeaverNo}-${expectedPeriodLabel}·无限天真委托加工费·${batchId}·共1包·${TARGET_TEST_BANK_NAME}`,
  ].join("\r\n");
  const rawCsvBuf = Buffer.from(`\uFEFF${csvBody}`, "utf8");
  const redactedCsvText = redactText(rawCsvBuf.toString("utf8"), extOrderId);

  return {
    sourceLabel: "synthetic-in-memory",
    snapFinal,
    pkgId,
    targetWeaverId,
    targetWeaverNo,
    targetRealName,
    targetCardNo: TARGET_TEST_CARD_NO,
    seedWeaverId,
    seedCardNo: SEED_LIVE_CARD_NO,
    batchId,
    expectedPeriodLabel,
    batchExported,
    batchFinal,
    dbPattern,
    rawCsvBuf,
    redactedCsvText,
    expectedCardsByWeaverId: {
      [targetWeaverId]: TARGET_TEST_CARD_NO,
      [seedWeaverId]: SEED_LIVE_CARD_NO,
    },
    bankCryptoSecret: SYNTHETIC_CRYPTO_SECRET,
    frontPng: fs.readFileSync(path.join(GUIDES_DIR, "front-ok.png")),
    sidePng: fs.readFileSync(path.join(GUIDES_DIR, "side-ok.png")),
    sealPng: makeSolidPng(24, 24, [45, 138, 92]),
    isReturnedSeedInBase: true,
  };
}

export function loadRunDirAcceptanceFixture(runDir: string): CounterexampleFixtureBundle {
  const baseSummary = JSON.parse(fs.readFileSync(path.join(runDir, "summary.json"), "utf8")) as {
    externalOrderId: string;
  };
  const snapFinal = JSON.parse(fs.readFileSync(path.join(runDir, "db-snapshot-final.json"), "utf8")) as PersistedDbSnapshot;
  const baseExt = String(baseSummary.externalOrderId);
  const pkg = (snapFinal.collections.orderPackages ?? []).find(
    (p) => Array.isArray(p.externalOrderIds) && p.externalOrderIds.includes(baseExt),
  );
  assert(pkg, `Missing target orderPackage for externalOrderId=${baseExt}`);
  const pkgId = String(pkg._id);
  const uid = String(pkg.assignedWeaverId);
  const user = (snapFinal.collections.users ?? []).find((u) => u._id === uid);
  assert(user, `Missing target user ${uid}`);
  const batchId = String(pkg.settledBatchId);
  const batchFinal = (snapFinal.collections.settlementBatches ?? []).find((b) => b._id === batchId);
  assert(batchFinal, `Missing settlementBatch ${batchId}`);
  const dbPattern = (snapFinal.collections.patterns ?? []).find((p) => p._id === "pat_sasa_01");
  assert(dbPattern, "Missing pat_sasa_01 in snapshot");

  const redactedCsvText = fs.readFileSync(path.join(runDir, "bank-payout-redacted.csv"), "utf8");
  const rawCsvStr = redactedCsvText
    .replace(/621483\*{6}7761/g, TARGET_TEST_CARD_NO)
    .replace(/621483\*{6}8821/g, SEED_LIVE_CARD_NO);
  const rawCsvBuf = Buffer.from(`\uFEFF${rawCsvStr.replace(/^\uFEFF/, "")}`, "utf8");
  const batchExported = { ...structuredClone(batchFinal), status: "exported" };
  const periodMatch = /(\d{6}[上下])·无限天真委托加工费/.exec(redactedCsvText);
  const expectedPeriodLabel = periodMatch?.[1] ?? "202701上";
  const isReturnedSeedInBase = ((batchFinal.items as Array<Record<string, unknown>>) ?? []).some(
    (i) => i.weaverId === "usr_w_live_01" && i.status === "failed",
  );

  return {
    sourceLabel: path.basename(runDir),
    snapFinal,
    pkgId,
    targetWeaverId: uid,
    targetWeaverNo: String(user.weaverNo),
    targetRealName: String(user.realName),
    targetCardNo: TARGET_TEST_CARD_NO,
    seedWeaverId: "usr_w_live_01",
    seedCardNo: SEED_LIVE_CARD_NO,
    batchId,
    expectedPeriodLabel,
    batchExported,
    batchFinal,
    dbPattern,
    rawCsvBuf,
    redactedCsvText,
    expectedCardsByWeaverId: {
      [uid]: TARGET_TEST_CARD_NO,
      usr_w_live_01: SEED_LIVE_CARD_NO,
    },
    frontPng: fs.readFileSync(path.join(GUIDES_DIR, "front-ok.png")),
    sidePng: fs.readFileSync(path.join(GUIDES_DIR, "side-ok.png")),
    sealPng: makeSolidPng(24, 24, [45, 138, 92]),
    isReturnedSeedInBase,
  };
}

export function runAllCounterexampleProbes(fixture: CounterexampleFixtureBundle): ProbeReport {
  const {
    snapFinal,
    pkgId,
    targetWeaverId: uid,
    targetWeaverNo,
    targetRealName,
    targetCardNo,
    seedWeaverId,
    seedCardNo,
    batchId,
    expectedPeriodLabel,
    batchExported,
    batchFinal,
    dbPattern,
    rawCsvBuf,
    redactedCsvText,
    expectedCardsByWeaverId,
    bankCryptoSecret,
    frontPng,
    sidePng,
    sealPng,
    isReturnedSeedInBase,
  } = fixture;

  const parts = dbPattern.parts as Array<{ partName: string; steps: Array<Record<string, unknown>> }>;
  const validPatternArgs = () => ({
    pageData: {
      styleTitle: "TZ-SASA-01",
      currentPartName: String(parts[0]?.partName ?? ""),
      currStep: structuredClone(parts[0]?.steps[0]),
    },
    headPatternResp: { pattern: structuredClone(dbPattern) },
    dbPatternDoc: structuredClone(dbPattern),
    walkedSteps: parts.reduce((s, p) => s + p.steps.length, 0) - 1,
  });

  const validCsvArgs = () => ({
    rawCsvBuf,
    redownloadCsvContent: rawCsvBuf.toString("utf8"),
    batchDoc: structuredClone(batchExported),
    snap: snapFinal,
    targetWeaver: { userId: uid, weaverNo: targetWeaverNo, realName: targetRealName, fullCardNo: targetCardNo },
    targetPkgId: pkgId,
    expectedBatchId: batchId,
    expectedPeriodLabel,
    expectedCardsByWeaverId,
    ...(bankCryptoSecret ? { bankCryptoSecret } : {}),
  });

  const validFinalReconcile = { settledReadyCount: 0, failedCount: 0, reconciledWeavers: 2, mismatches: [] as unknown[] };

  const execFinalCheck = (
    mutate: (snap: PersistedDbSnapshot) => void,
    recResp: unknown = validFinalReconcile,
    opts: { returnedWeaverId?: string; expectedReturnedPayableFen?: number } = isReturnedSeedInBase
      ? { returnedWeaverId: seedWeaverId, expectedReturnedPayableFen: 6000 }
      : {},
  ): void => {
    const copy = structuredClone(snapFinal);
    mutate(copy);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-v2-probe-"));
    try {
      const dbFile = path.join(tmp, "db.json");
      fs.writeFileSync(dbFile, JSON.stringify(copy), { mode: 0o600 });
      assertFinalSettlementAndLedger({
        snapFinal: copy,
        cloudDbFile: dbFile,
        finalReconcileResp: recResp,
        batchId,
        pkgId,
        targetWeaverId: uid,
        ...(opts.returnedWeaverId ? { returnedWeaverId: opts.returnedWeaverId, expectedReturnedPayableFen: opts.expectedReturnedPayableFen } : {}),
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  const validReceipts: SimulatedBankReceiptItem[] = [
    {
      weaverId: seedWeaverId,
      payeeName: "林织巧",
      cardNoOrMask: seedCardNo,
      amountFen: 6000,
      status: "RETURNED",
      returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET",
    },
    {
      weaverId: uid,
      payeeName: targetRealName,
      cardNoOrMask: targetCardNo,
      amountFen: 2800,
      status: "SUCCESS",
      bankTxnNo: "CMB202701150001",
    },
  ];

  const probes: Record<string, { expected: "accepted" | "rejected"; actual: "accepted" | "rejected" }> = {};
  const check = (name: string, expected: "accepted" | "rejected", fn: () => void) => {
    const actual = runProbe(fn);
    probes[name] = { expected, actual };
    assert.equal(actual, expected, `Probe "${name}" expected ${expected}, got ${actual}`);
  };

  check("controlValidPattern", "accepted", () => { assertExactPatternLoaded(validPatternArgs()); });
  check("wrongPatternWithGenericPart", "rejected", () => {
    const a = validPatternArgs();
    a.pageData.styleTitle = "TZ-PAPA-01";
    a.pageData.currentPartName = "主体";
    assertExactPatternLoaded(a);
  });
  check("controlWrongPattern", "rejected", () => {
    const a = validPatternArgs();
    a.pageData.styleTitle = "TZ-PAPA-01";
    a.pageData.currentPartName = "挂绳";
    assertExactPatternLoaded(a);
  });
  check("bagWithoutTarget", "rejected", () => {
    assertStrictBagBindingAndAdminReadyCount({
      stickerDoc: { status: "bound", weaverId: uid, boundAt: Date.now() },
      pkgId,
      weaverId: uid,
      readyBtnText: "现在发件（1）",
      expectedCount: 1,
    });
  });
  check("adminOtherCount", "rejected", () => {
    assertStrictBagBindingAndAdminReadyCount({
      stickerDoc: { status: "bound", boundPackageId: pkgId, weaverId: uid, boundAt: Date.now() },
      pkgId,
      weaverId: uid,
      readyBtnText: "现在发件（10）",
      expectedCount: 1,
    });
  });
  check("failedCronNoMismatches", "rejected", () => {
    assertFinalReconcileResponse({ settledReadyCount: 0, failedCount: 1, reconciledWeavers: 2, mismatches: [] });
  });
  check("missingReconcileData", "rejected", () => { assertFinalReconcileResponse({}); });
  check("controlMismatch", "rejected", () => {
    assertFinalReconcileResponse({ settledReadyCount: 0, failedCount: 0, reconciledWeavers: 2, mismatches: [{ delta: 1 }] });
  });
  check("missingConsoleResult", "rejected", () => {
    assertCleanVerifiedMpConsole({ rawResults: [{}], requiredProbeMarkers: ["[PROBE]"] });
  });
  check("controlConsoleError", "rejected", () => {
    assertCleanVerifiedMpConsole({ rawResults: [["[info]", "[PROBE]", "[error]", "TypeError: boom"]], requiredProbeMarkers: ["[PROBE]"] });
  });
  check("controlCsv", "accepted", () => { assertExportedBankCsvAndRedownload(validCsvArgs()); });
  check("wrongTargetAmount", "rejected", () => {
    const a = validCsvArgs();
    a.rawCsvBuf = Buffer.from(replaceRequired(a.rawCsvBuf.toString("utf8"), ",28.00,", ",28.01,"), "utf8");
    a.redownloadCsvContent = a.rawCsvBuf.toString("utf8");
    assertExportedBankCsvAndRedownload(a);
  });
  check("wrongOtherAmount", "rejected", () => {
    const a = validCsvArgs();
    a.rawCsvBuf = Buffer.from(replaceRequired(a.rawCsvBuf.toString("utf8"), ",60.00,", ",60.01,"), "utf8");
    a.redownloadCsvContent = a.rawCsvBuf.toString("utf8");
    assertExportedBankCsvAndRedownload(a);
  });
  check("extraRecipient", "rejected", () => {
    const a = validCsvArgs();
    a.rawCsvBuf = Buffer.from(`${a.rawCsvBuf.toString("utf8")}\r\n其他人,000000******9999,1.00,无关附言`, "utf8");
    a.redownloadCsvContent = a.rawCsvBuf.toString("utf8");
    assertExportedBankCsvAndRedownload(a);
  });
  check("wrongTargetBatchMemo", "rejected", () => {
    const a = validCsvArgs();
    a.rawCsvBuf = Buffer.from(replaceAllRequired(a.rawCsvBuf.toString("utf8"), batchId, "batch_20270116"), "utf8");
    a.redownloadCsvContent = a.rawCsvBuf.toString("utf8");
    assertExportedBankCsvAndRedownload(a);
  });
  check("swappedTwoPayeeCardsInCsv", "rejected", () => {
    const a = validCsvArgs();
    const step1 = replaceRequired(a.rawCsvBuf.toString("utf8"), targetCardNo, "__SWAP_TMP__");
    const step2 = replaceRequired(step1, seedCardNo, targetCardNo);
    const swapped = replaceRequired(step2, "__SWAP_TMP__", seedCardNo);
    a.rawCsvBuf = Buffer.from(swapped, "utf8");
    a.redownloadCsvContent = a.rawCsvBuf.toString("utf8");
    assertExportedBankCsvAndRedownload(a);
  });
  check("controlRedactedCsvMatchesBatch", "accepted", () => {
    assertRedactedBankCsvMatchesBatch({ redactedCsvText, batchDoc: batchFinal, snap: snapFinal, expectedBatchId: batchId });
  });
  check("redactedCsvWrongPeriodLabel", "rejected", () => {
    const mutatedCsv = replaceAllRequired(redactedCsvText, `-${expectedPeriodLabel}·`, "-200001下·");
    assertRedactedBankCsvMatchesBatch({ redactedCsvText: mutatedCsv, batchDoc: batchFinal, snap: snapFinal, expectedBatchId: batchId });
  });
  const validRedactedReceiptDoc = {
    batchId,
    exportedTotalFen: Number(batchFinal.totalAmountFen),
    batchCreatedAtUtcMs: Number(batchFinal.createdAt),
    reconciledAtUtcMs:
      Number(batchFinal.createdAt) +
      Math.max(1, Math.floor((Number(batchFinal.paidAt) - Number(batchFinal.createdAt)) / 2)),
    receipts: [
      {
        weaverId: seedWeaverId,
        payeeName: "林织巧",
        cardNoOrMask: `${seedCardNo.slice(0, 6)}******${seedCardNo.slice(-4)}`,
        amountFen: 6000,
        status: "RETURNED" as const,
        returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET",
      },
      {
        weaverId: uid,
        payeeName: targetRealName,
        cardNoOrMask: `${targetCardNo.slice(0, 6)}******${targetCardNo.slice(-4)}`,
        amountFen: 2800,
        status: "SUCCESS" as const,
        bankTxnNo: "CMB202701150001",
      },
    ],
  };
  check("controlRedactedBankReturnReceipt", "accepted", () => {
    assertRedactedBankReturnReceiptMatchesBatch({
      bankReceiptDoc: structuredClone(validRedactedReceiptDoc),
      redactedCsvText,
      batchDoc: batchFinal,
      snap: snapFinal,
      expectedBatchId: batchId,
    });
  });
  check("redactedBankReceiptEmptyList", "rejected", () => {
    const mutated = structuredClone(validRedactedReceiptDoc);
    mutated.receipts = [];
    assertRedactedBankReturnReceiptMatchesBatch({
      bankReceiptDoc: mutated,
      redactedCsvText,
      batchDoc: batchFinal,
      snap: snapFinal,
      expectedBatchId: batchId,
    });
  });
  check("redactedBankReceiptPaidMutatedToReturned1Fen", "rejected", () => {
    const mutated = structuredClone(validRedactedReceiptDoc);
    const paidRow = mutated.receipts.find((r) => r.weaverId === uid);
    if (!paidRow) throw new ProbeSetupError("PROBE_SETUP_ERROR: missing paid receipt row");
    Object.assign(paidRow, { amountFen: 1, status: "RETURNED", returnReason: "FAKE" });
    assertRedactedBankReturnReceiptMatchesBatch({
      bankReceiptDoc: mutated,
      redactedCsvText,
      batchDoc: batchFinal,
      snap: snapFinal,
      expectedBatchId: batchId,
    });
  });
  check("redactedBankReceiptReturnedMutatedToSuccess", "rejected", () => {
    const mutated = structuredClone(validRedactedReceiptDoc);
    const retRow = mutated.receipts.find((r) => r.weaverId === seedWeaverId);
    if (!retRow) throw new ProbeSetupError("PROBE_SETUP_ERROR: missing returned receipt row");
    Object.assign(retRow, { status: "SUCCESS", bankTxnNo: "CMBFAKE01" });
    assertRedactedBankReturnReceiptMatchesBatch({
      bankReceiptDoc: mutated,
      redactedCsvText,
      batchDoc: batchFinal,
      snap: snapFinal,
      expectedBatchId: batchId,
    });
  });
  check("controlFinal", "accepted", () => { execFinalCheck(() => {}); });
  check("wrongPayoutCreditAccount", "rejected", () => {
    execFinalCheck((s) => {
      const pay = (s.collections.ledgerEntries ?? []).find((e) => e._id === `payout:${batchId}:${uid}`);
      if (!pay) throw new ProbeSetupError("PROBE_SETUP_ERROR: missing payout ledger entry");
      const lines = pay.lines as Array<Record<string, unknown>>;
      lines[1]!.accountCode = "ASSET_DOUYIN_AR";
    });
  });
  check("missingPaidBatch", "rejected", () => {
    execFinalCheck((s) => { s.collections.settlementBatches = []; });
  });
  check("controlUnbalancedLedger", "rejected", () => {
    execFinalCheck((s) => {
      const pay = (s.collections.ledgerEntries ?? []).find((e) => e._id === `payout:${batchId}:${uid}`);
      if (!pay) throw new ProbeSetupError("PROBE_SETUP_ERROR: missing payout ledger entry");
      const lines = pay.lines as Array<Record<string, unknown>>;
      lines[1]!.creditFen = Number(lines[1]!.creditFen) + 1;
    });
  });
  check("balancedFreightDelta1Fen", "rejected", () => {
    const mutatedLedger = structuredClone(snapFinal.collections.ledgerEntries ?? []);
    const shipFee = mutatedLedger.find((e) => e._id === `ship_fee:${pkgId}`);
    if (!shipFee) throw new ProbeSetupError("PROBE_SETUP_ERROR: missing ship_fee ledger entry");
    const lines = shipFee.lines as Array<Record<string, unknown>>;
    lines[0]!.debitFen = Number(lines[0]!.debitFen) + 1;
    lines[1]!.creditFen = Number(lines[1]!.creditFen) + 1;
    assertFreightReconciliationDelta({
      externalNetFreightFen: 350,
      shipmentShippingCostFen: 350,
      ledgerEntries: mutatedLedger,
      pkgId,
    });
  });
  check("clockSkewOfferCountdown", "rejected", () => { assertUnifiedOfferCountdown(964); });
  check("pickupEtaMismatchAcrossSteps", "rejected", () => {
    const daytime10Cst = Date.UTC(2026, 11, 31, 2, 0, 0);
    assertConsistentPickupEta("已过今天取件时间，明天上午上门取件", "预计今天下午 5 点前快递员上门取件", daytime10Cst);
  });
  check("controlConsistentPickupEtaAfterCutoff", "accepted", () => {
    const evening20Cst = Date.UTC(2026, 11, 31, 12, 10, 0);
    assertConsistentPickupEta("已过今天取件时间，明天上午上门取件", "今天快递已下班，已为您约好明天上午上门取件", evening20Cst);
  });
  check("mockedPreviewImage", "rejected", () => {
    const spy: PreviewSpySnapshot = {
      isMocked: true,
      callCount: 2,
      successCount: 2,
      failCount: 0,
      calls: [
        { current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] },
        { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] },
      ],
    };
    assertRealPreviewSpyAndShots({
      spy,
      expectedUrls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"],
      cardShotBytes: Buffer.alloc(1024, 1),
      frontPreviewShotBytes: Buffer.alloc(1024, 2),
      sidePreviewShotBytes: Buffer.alloc(1024, 3),
    });
  });
  check("reusedSealPhotoBytes", "rejected", () => {
    assertDistinctThreePhotos({ frontBytes: frontPng, sideBytes: sidePng, sealBytes: frontPng });
  });
  check("controlDistinctThreePhotos", "accepted", () => {
    assertDistinctThreePhotos({ frontBytes: frontPng, sideBytes: sidePng, sealBytes: sealPng });
  });
  check("blindQcLeakyToken", "rejected", () => {
    assertDeepBlindQcRedacted([{ _id: "rev_1", note: `leak:${uid}` }], [uid, pkgId]);
  });
  check("manualSignTimestampInsteadOfExternal", "rejected", () => {
    const extSign = 1798773578000;
    const manualNow = extSign + 361_911;
    assertExternalSignBackPropagated({
      pkgDoc: { status: "signed", signedAt: manualNow, settleEligibleAt: manualNow + 7 * 86_400_000 },
      shipDoc: { status: "signed" },
      orderDoc: { status: "fulfilled" },
      auditLog: [{ action: "confirmPackageSigned", targetId: pkgId }],
      externalSignMs: extSign,
      reconcileNowMs: manualNow,
      pkgId,
    });
  });
  check("bankReceiptMissingRow", "rejected", () => {
    reconcileBankReturnReceipt({ rawCsvBuf, batchDoc: batchExported, receipts: [validReceipts[1]!], expectedCardsByWeaverId, expectedBatchId: batchId });
  });
  check("bankReceiptAmountMismatch", "rejected", () => {
    const mutated = structuredClone(validReceipts);
    mutated[1]!.amountFen = 2799;
    reconcileBankReturnReceipt({ rawCsvBuf, batchDoc: batchExported, receipts: mutated, expectedCardsByWeaverId, expectedBatchId: batchId });
  });
  check("controlValidBankReceiptPartialReturn", "accepted", () => {
    const out = reconcileBankReturnReceipt({
      rawCsvBuf,
      batchDoc: batchExported,
      receipts: validReceipts,
      expectedCardsByWeaverId,
      expectedBatchId: batchId,
      reconciledAtUtcMs: Number(batchExported.createdAt) + 50,
    });
    assert.equal(out.expectedPaidFen, 2800);
    assert.deepEqual(out.failedWeaverIds, [seedWeaverId]);
  });
  check("bankPartialReturnSettledWrongly", "rejected", () => {
    execFinalCheck((s) => {
      const b = (s.collections.settlementBatches ?? []).find((x) => x._id === batchId);
      if (!b) throw new ProbeSetupError("PROBE_SETUP_ERROR: missing settlement batch");
      const retIt = (b.items as Array<Record<string, unknown>>).find((i) => i.weaverId === seedWeaverId);
      if (!retIt) throw new ProbeSetupError("PROBE_SETUP_ERROR: missing returned weaver batch item");
      retIt.status = "paid";
    }, validFinalReconcile, { returnedWeaverId: seedWeaverId, expectedReturnedPayableFen: 6000 });
  });
  check("wrongTargetCardSameLast4InCsv", "rejected", () => {
    const a = validCsvArgs();
    a.rawCsvBuf = Buffer.from(replaceRequired(a.rawCsvBuf.toString("utf8"), targetCardNo, mutateMiddleDigit(targetCardNo)), "utf8");
    a.redownloadCsvContent = a.rawCsvBuf.toString("utf8");
    assertExportedBankCsvAndRedownload(a);
  });
  check("wrongSeedCardSameLast4InCsv", "rejected", () => {
    const a = validCsvArgs();
    a.rawCsvBuf = Buffer.from(replaceRequired(a.rawCsvBuf.toString("utf8"), seedCardNo, mutateMiddleDigit(seedCardNo)), "utf8");
    a.redownloadCsvContent = a.rawCsvBuf.toString("utf8");
    assertExportedBankCsvAndRedownload(a);
  });
  check("wrongSeedCardSameLast4InReceiptCsv", "rejected", () => {
    const mutatedCsv = Buffer.from(replaceRequired(rawCsvBuf.toString("utf8"), seedCardNo, mutateMiddleDigit(seedCardNo)), "utf8");
    reconcileBankReturnReceipt({ rawCsvBuf: mutatedCsv, batchDoc: batchExported, receipts: validReceipts, expectedCardsByWeaverId, expectedBatchId: batchId });
  });
  check("wrongReceiptTargetCardSameLast4", "rejected", () => {
    const mutated = structuredClone(validReceipts);
    mutated[1]!.cardNoOrMask = mutateMiddleDigit(targetCardNo);
    reconcileBankReturnReceipt({ rawCsvBuf, batchDoc: batchExported, receipts: mutated, expectedCardsByWeaverId, expectedBatchId: batchId });
  });
  check("wrongReceiptReturnedCardSameLast4", "rejected", () => {
    const mutated = structuredClone(validReceipts);
    mutated[0]!.cardNoOrMask = mutateMiddleDigit(seedCardNo);
    reconcileBankReturnReceipt({ rawCsvBuf, batchDoc: batchExported, receipts: mutated, expectedCardsByWeaverId, expectedBatchId: batchId });
  });
  check("maskedCardInLiveReceiptValidation", "rejected", () => {
    const mutated = structuredClone(validReceipts);
    mutated[0]!.cardNoOrMask = "621483******8821";
    reconcileBankReturnReceipt({ rawCsvBuf, batchDoc: batchExported, receipts: mutated, expectedCardsByWeaverId, expectedBatchId: batchId });
  });
  check("sameDayOtherBatchInMemoCsv", "rejected", () => {
    const a = validCsvArgs();
    a.rawCsvBuf = Buffer.from(replaceAllRequired(a.rawCsvBuf.toString("utf8"), batchId, `${batchId}_2`), "utf8");
    a.redownloadCsvContent = a.rawCsvBuf.toString("utf8");
    assertExportedBankCsvAndRedownload(a);
  });
  check("sameDayOtherBatchInMemoReceipt", "rejected", () => {
    const mutatedCsv = Buffer.from(replaceAllRequired(rawCsvBuf.toString("utf8"), batchId, `${batchId}_2`), "utf8");
    reconcileBankReturnReceipt({ rawCsvBuf: mutatedCsv, batchDoc: batchExported, receipts: validReceipts, expectedCardsByWeaverId, expectedBatchId: batchId });
  });
  check("explicitFalseTaskFlag", "rejected", () => {
    assertFinalReconcileResponse({ ...validFinalReconcile, ok: false, mismatchCount: 1 });
  });
  check("receiptTimestampBeforeBatchCreated", "rejected", () => {
    const createdAt = Number(batchExported.createdAt);
    assertReceiptTimestampOrder({
      batchCreatedAt: createdAt,
      reconciledAtUtcMs: createdAt - 1964,
      batchPaidAt: Number(batchFinal.paidAt),
    });
  });
  check("controlReceiptTimestampOrder", "accepted", () => {
    const createdAt = Number(batchExported.createdAt);
    assertReceiptTimestampOrder({
      batchCreatedAt: createdAt,
      reconciledAtUtcMs: createdAt + 50,
      batchPaidAt: createdAt + 100,
    });
  });
  check("missingStep10ZeroSignAuditBeforePositiveSign", "rejected", () => {
    assertStep10IndependentZeroSignControl({
      step9AuditLen: 1,
      finalAuditLog: [
        { action: "importDouyinLogistics", createdAt: 1000, summary: "回导抖店物流：待揽收单号 0 单，实揽发货 0 单，签收 0 单（去重 0 行）" },
        { action: "importDouyinLogistics", createdAt: 2000, summary: "回导抖店物流：待揽收单号 0 单，实揽发货 0 单，签收 1 单（去重 0 行）" },
        { action: "importDouyinLogistics", createdAt: 2880, summary: "回导抖店物流：待揽收单号 0 单，实揽发货 0 单，签收 0 单（去重 0 行）" },
      ],
      unsignControlPkg: { status: "shipped", signedAt: undefined },
      unsignControlShip: { status: "in_transit" },
    });
  });
  check("controlStep10ZeroSignAuditBeforePositiveSign", "accepted", () => {
    assertStep10IndependentZeroSignControl({
      step9AuditLen: 1,
      finalAuditLog: [
        { action: "importDouyinLogistics", createdAt: 1000, summary: "回导抖店物流：待揽收单号 0 单，实揽发货 0 单，签收 0 单（去重 0 行）" },
        { action: "importDouyinLogistics", createdAt: 1500, summary: "回导抖店物流：待揽收单号 0 单，实揽发货 0 单，签收 0 单（去重 0 行）" },
        { action: "importDouyinLogistics", createdAt: 2000, summary: "回导抖店物流：待揽收单号 0 单，实揽发货 0 单，签收 1 单（去重 0 行）" },
      ],
      unsignControlPkg: { status: "shipped", signedAt: undefined },
      unsignControlShip: { status: "in_transit" },
    });
  });
  check("mockedExitReviewerModal", "rejected", () => {
    const spy: ModalSpySnapshot = { isMocked: true, callCount: 1, confirmCount: 1, cancelCount: 0, titles: ["退出审核"] };
    assertRealModalSpy(spy, 1);
  });
  check("controlRealExitReviewerModal", "accepted", () => {
    const spy: ModalSpySnapshot = { isMocked: false, callCount: 1, confirmCount: 1, cancelCount: 0, titles: ["退出审核"] };
    assertRealModalSpy(spy, 1);
  });

  const probeEntries = Object.values(probes);
  return {
    ok: probeEntries.every((p) => p.actual === p.expected),
    source: fixture.sourceLabel,
    checkedAt: new Date().toISOString(),
    totalProbes: probeEntries.length,
    negativeRejected: probeEntries.filter((p) => p.expected === "rejected" && p.actual === "rejected").length,
    positiveAccepted: probeEntries.filter((p) => p.expected === "accepted" && p.actual === "accepted").length,
    probes,
  };
}

function main(): void {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      "run-dir": { type: "string" },
      out: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const runDirArg = parsed.values["run-dir"];
  const fixture = runDirArg
    ? loadRunDirAcceptanceFixture(path.isAbsolute(runDirArg) ? runDirArg : path.resolve(REPO_ROOT, runDirArg))
    : buildSyntheticAcceptanceFixture();
  const report = runAllCounterexampleProbes(fixture);
  if (parsed.values.out) {
    const outPath = path.isAbsolute(parsed.values.out) ? parsed.values.out : path.resolve(REPO_ROOT, parsed.values.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
