import assert from "node:assert/strict";
import fs from "node:fs";
import type { PersistedDbSnapshot } from "../sim/_lib/cloudSim.ts";
import { sha256Hex } from "./redaction.ts";
import { isRecord, type ModalSpySnapshot } from "./types.ts";

const P0_FIXED_SKU_CODE = "TZ-SASA-01";
const P0_FIXED_ORDER_QTY = 1;
const P0_FIXED_ORDER_PAID_FEN = 5800;
const P0_FIXED_CRAFT_FEE_FEN = 2800;
const P0_OFFER_WINDOW_MS = 3_600_000;
const P0_CRAFT_D7_MS = 7 * 86_400_000;
const P0_FIXED_RETURNED_RETAINED_FEN = 6000;
const APPROVED_REVIEW_VERDICTS = new Set(["pass", "exquisite"]);

export function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  assert(isRecord(parsed), `Expected JSON object at ${filePath}`);
  return parsed;
}

export function assertNoNegativeYarnFloorOverride(
  node: unknown,
  label: string,
  loc: string,
  seen: WeakSet<object> = new WeakSet(),
): void {
  if (node === null || typeof node !== "object") return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      assertNoNegativeYarnFloorOverride(node[i], label, `${loc}[${i}]`, seen);
    }
    return;
  }
  if (!isRecord(node)) return;
  for (const [k, v] of Object.entries(node)) {
    if (k === "allowNegativeYarnFloorFen" && v !== undefined) {
      assert.equal(v, 0, `${label}: F-4 config override detected at ${loc}.${k}=${String(v)}`);
    } else if (v !== null && typeof v === "object") {
      assertNoNegativeYarnFloorOverride(v, label, `${loc}.${k}`, seen);
    }
  }
}

function requirePositiveEpochMs(value: unknown, label: string): number {
  assert(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    `${label} must be a positive safe-integer epoch timestamp, got ${String(value)}`,
  );
  return value;
}

function requireOptionalTrimmedString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  assert(typeof value === "string" && value.trim().length > 0 && value.trim() === value, `${label} must be a non-empty trimmed string`);
  return value;
}

export function assertUnifiedOfferCountdown(remainMin: unknown): number {
  assert(
    typeof remainMin === "number" && Number.isFinite(remainMin),
    `Expected finite numeric remainMin, got ${JSON.stringify(remainMin)}`,
  );
  assert(
    remainMin >= 55 && remainMin <= 60,
    `Clock skew detected on offer-detail countdown: expected 55..60 min, got ${remainMin}`,
  );
  return remainMin;
}

export function expectedPickupEtaForCst(utcMs: number): { client: string; server: string; windowKeyword: string } {
  assert(typeof utcMs === "number" && Number.isFinite(utcMs) && utcMs > 0, `Invalid sealUtcMs: ${String(utcMs)}`);
  const cst = new Date(utcMs + 8 * 3600_000);
  const mins = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  if (mins < 8 * 60 + 30) {
    return {
      client: "预计今天上午 9 点后上门取件",
      server: "预计今天上午 9 点后快递员上门取件",
      windowKeyword: "今天上午",
    };
  }
  if (mins <= 15 * 60 + 25) {
    return {
      client: "预计今天下午 5 点前上门取件",
      server: "预计今天下午 5 点前快递员上门取件",
      windowKeyword: "今天下午",
    };
  }
  return {
    client: "已过今天取件时间，明天上午上门取件",
    server: "今天快递已下班，已为您约好明天上午上门取件",
    windowKeyword: "明天上午",
  };
}

export function assertConsistentPickupEta(step6Eta: unknown, step8Eta: unknown, sealUtcMs: number): void {
  const expected = expectedPickupEtaForCst(sealUtcMs);
  const s6 = String(step6Eta ?? "").trim();
  const s8 = String(step8Eta ?? "").trim();
  assert.equal(s6, expected.client, `Step 6 seal pickup ETA mismatch: expected "${expected.client}", got "${s6}"`);
  assert.equal(s8, expected.server, `Step 8 waybill pickup ETA mismatch: expected "${expected.server}", got "${s8}"`);
  assert(
    s6.includes(expected.windowKeyword) && s8.includes(expected.windowKeyword),
    `Step 6 ("${s6}") and Step 8 ("${s8}") disagree on pickup window "${expected.windowKeyword}"`,
  );
}

export function assertExactPatternLoaded(params: {
  pageData: Record<string, unknown>;
  headPatternResp: Record<string, unknown>;
  dbPatternDoc: Record<string, unknown> | undefined;
  walkedSteps?: number;
}): { totalSteps: number; partNames: string[] } {
  const { pageData, headPatternResp, dbPatternDoc, walkedSteps } = params;
  assert(isRecord(dbPatternDoc), "Persisted pat_sasa_01 document missing from DB");
  assert.equal(dbPatternDoc._id, "pat_sasa_01", `Expected db pattern _id=pat_sasa_01, got ${String(dbPatternDoc._id)}`);
  assert.equal(dbPatternDoc.skuCode, "TZ-SASA-01", `Expected db pattern skuCode=TZ-SASA-01, got ${String(dbPatternDoc.skuCode)}`);

  const headPattern = isRecord(headPatternResp.pattern) ? headPatternResp.pattern : null;
  assert(headPattern, `weaver.getHeadPattern response missing pattern: ${JSON.stringify(headPatternResp)}`);
  assert.equal(headPattern._id, "pat_sasa_01", `Expected headPattern._id=pat_sasa_01, got ${String(headPattern._id)}`);
  assert.equal(headPattern.skuCode, "TZ-SASA-01", `Expected headPattern.skuCode=TZ-SASA-01, got ${String(headPattern.skuCode)}`);
  assert.equal(
    String(pageData.styleTitle ?? "").trim(),
    "TZ-SASA-01",
    `Wrong pattern styleTitle on pages/pattern/index: expected "TZ-SASA-01", got "${String(pageData.styleTitle ?? "")}"`,
  );

  const dbParts = Array.isArray(dbPatternDoc.parts) ? (dbPatternDoc.parts as Array<Record<string, unknown>>) : [];
  const headParts = Array.isArray(headPattern.parts) ? (headPattern.parts as Array<Record<string, unknown>>) : [];
  assert(dbParts.length >= 1, "Persisted pat_sasa_01 must contain >= 1 part");
  assert.equal(headParts.length, dbParts.length, `Pattern part count mismatch: ${headParts.length} vs ${dbParts.length}`);

  let totalSteps = 0;
  const partNames: string[] = [];
  for (let i = 0; i < dbParts.length; i++) {
    const dp = dbParts[i];
    const hp = headParts[i];
    assert(dp && hp, `Pattern part[${i}] missing`);
    const dName = String(dp.partName ?? "");
    const hName = String(hp.partName ?? "");
    assert.equal(hName, dName, `Pattern part[${i}] name mismatch: ${hName} vs ${dName}`);
    partNames.push(dName);
    const dSteps = Array.isArray(dp.steps) ? (dp.steps as Array<Record<string, unknown>>) : [];
    const hSteps = Array.isArray(hp.steps) ? (hp.steps as Array<Record<string, unknown>>) : [];
    assert(dSteps.length >= 1, `Pattern part[${i}] has no steps`);
    assert.equal(hSteps.length, dSteps.length, `Pattern part[${i}] step count mismatch: ${hSteps.length} vs ${dSteps.length}`);
    for (let j = 0; j < dSteps.length; j++) {
      assert.equal(
        String(hSteps[j]?.text ?? ""),
        String(dSteps[j]?.text ?? ""),
        `Pattern part[${i}].step[${j}] text mismatch`,
      );
    }
    totalSteps += dSteps.length;
  }

  assert.equal(
    String(pageData.currentPartName ?? ""),
    partNames[0],
    `Initial currentPartName mismatch: expected ${String(partNames[0])}, got ${String(pageData.currentPartName ?? "")}`,
  );
  const firstPartSteps = Array.isArray(dbParts[0]?.steps) ? (dbParts[0].steps as Array<Record<string, unknown>>) : [];
  const firstStepText = String(firstPartSteps[0]?.text ?? "");
  const currStep = isRecord(pageData.currStep) ? pageData.currStep : null;
  assert(currStep, "pages/pattern/index missing currStep");
  assert.equal(
    String(currStep.text ?? ""),
    firstStepText,
    `Initial currStep.text mismatch: expected "${firstStepText}", got "${String(currStep.text ?? "")}"`,
  );
  if (walkedSteps !== undefined) {
    assert.equal(walkedSteps, totalSteps - 1, `Expected walkedSteps=${totalSteps - 1}, got ${walkedSteps}`);
  }
  return { totalSteps, partNames };
}

export function assertDistinctThreePhotos(files: {
  frontBytes: Buffer;
  sideBytes: Buffer;
  sealBytes: Buffer;
}): { frontSha: string; sideSha: string; sealSha: string; sizes: [number, number, number] } {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const entries: Array<[string, Buffer]> = [
    ["front", files.frontBytes],
    ["side", files.sideBytes],
    ["seal", files.sealBytes],
  ];
  for (const [label, buf] of entries) {
    assert(Buffer.isBuffer(buf) && buf.length > 32, `Photo ${label} bytes empty or invalid`);
    assert(buf.subarray(0, 8).equals(pngSig), `Photo ${label} is not a valid PNG file`);
  }
  const frontSha = sha256Hex(files.frontBytes);
  const sideSha = sha256Hex(files.sideBytes);
  const sealSha = sha256Hex(files.sealBytes);
  assert.equal(
    new Set([frontSha, sideSha, sealSha]).size,
    3,
    `Front, side, and seal photos must have 3 distinct SHA-256 digests (got front=${frontSha.slice(0, 8)}, side=${sideSha.slice(0, 8)}, seal=${sealSha.slice(0, 8)})`,
  );
  const sizes: [number, number, number] = [files.frontBytes.length, files.sideBytes.length, files.sealBytes.length];
  assert.equal(
    new Set(sizes).size,
    3,
    `Front, side, and seal photos must have 3 distinct byte lengths (got ${sizes.join(", ")})`,
  );
  return { frontSha, sideSha, sealSha, sizes };
}

export function assertRealPreviewSpyAndShots(params: {
  spy: unknown;
  expectedUrls: [string, string];
  cardShotBytes: Buffer;
  frontPreviewShotBytes: Buffer;
  sidePreviewShotBytes: Buffer;
}): { shotHashes: [string, string, string] } {
  const { spy, expectedUrls, cardShotBytes, frontPreviewShotBytes, sidePreviewShotBytes } = params;
  assert(isRecord(spy), `Missing preview spy object: ${JSON.stringify(spy)}`);
  assert.equal(spy.isMocked, false, "wx.previewImage must NOT be mocked; pass-through real native call is required");
  assert.equal(spy.callCount, 2, `Expected 2 real wx.previewImage calls, got ${String(spy.callCount)}`);
  assert.equal(spy.successCount, 2, `Expected 2 successful wx.previewImage callbacks, got ${String(spy.successCount)}`);
  assert.equal(spy.failCount, 0, `Expected 0 failed wx.previewImage callbacks, got ${String(spy.failCount)}`);
  const calls = Array.isArray(spy.calls) ? (spy.calls as Array<Record<string, unknown>>) : [];
  assert.equal(calls.length, 2, `Expected 2 recorded preview calls, got ${calls.length}`);
  assert.equal(calls[0]?.current, expectedUrls[0], `First preview current URL mismatch: ${String(calls[0]?.current)}`);
  assert.equal(calls[1]?.current, expectedUrls[1], `Second preview current URL mismatch: ${String(calls[1]?.current)}`);
  assert.deepEqual(calls[0]?.urls, expectedUrls, "First preview urls list mismatch");
  assert.deepEqual(calls[1]?.urls, expectedUrls, "Second preview urls list mismatch");

  for (const [lbl, buf] of [
    ["cardShot", cardShotBytes],
    ["frontPreviewShot", frontPreviewShotBytes],
    ["sidePreviewShot", sidePreviewShotBytes],
  ] as const) {
    assert(Buffer.isBuffer(buf) && buf.length > 512, `${lbl} screenshot is empty or missing`);
  }
  const hCard = sha256Hex(cardShotBytes);
  const hFront = sha256Hex(frontPreviewShotBytes);
  const hSide = sha256Hex(sidePreviewShotBytes);
  assert.equal(
    new Set([hCard, hFront, hSide]).size,
    3,
    `Reviewer card, front preview, and side preview screenshots must be 3 distinct images (${hCard.slice(0, 8)}, ${hFront.slice(0, 8)}, ${hSide.slice(0, 8)})`,
  );
  return { shotHashes: [hCard, hFront, hSide] };
}

export function assertDeepBlindQcRedacted(rawPayloads: unknown[], forbiddenTokens: readonly string[]): void {
  const serialized = JSON.stringify(rawPayloads);
  assert(serialized.length > 2, "Blind QC payloads cannot be empty");
  for (const rawTok of forbiddenTokens) {
    const tok = String(rawTok ?? "").trim();
    if (!tok) continue;
    assert(
      !serialized.includes(tok),
      `Blind QC leak detected: forbidden identifier "${tok}" appeared in reviewer payload`,
    );
  }
}

export function assertStrictBagBindingAndAdminReadyCount(params: {
  stickerDoc: Record<string, unknown> | undefined;
  pkgId: string;
  weaverId: string;
  readyBtnText: string;
  expectedCount: number;
}): void {
  const { stickerDoc, pkgId, weaverId, readyBtnText, expectedCount } = params;
  assert(isRecord(stickerDoc), "Bag sticker document missing");
  assert.equal(stickerDoc.status, "bound", `Expected bag sticker status=bound, got ${String(stickerDoc.status)}`);
  assert.equal(
    stickerDoc.boundPackageId,
    pkgId,
    `Expected bagStickers.boundPackageId === ${pkgId}, got ${JSON.stringify(stickerDoc.boundPackageId)}`,
  );
  assert.equal(
    stickerDoc.weaverId,
    weaverId,
    `Expected bagStickers.weaverId === ${weaverId}, got ${JSON.stringify(stickerDoc.weaverId)}`,
  );
  assert(
    typeof stickerDoc.boundAt === "number" && Number.isFinite(stickerDoc.boundAt) && stickerDoc.boundAt > 0,
    `Expected numeric positive bagStickers.boundAt, got ${JSON.stringify(stickerDoc.boundAt)}`,
  );

  const trimmed = String(readyBtnText ?? "").trim();
  const match = /^现在发件（(\d+)）$/.exec(trimmed);
  assert(match, `Unexpected Admin dispatch button format: "${trimmed}"`);
  assert.equal(
    Number(match[1]),
    expectedCount,
    `Admin ready-to-ship count mismatch: expected ${expectedCount}, got ${String(match[1])} ("${trimmed}")`,
  );
}

export function assertExternalSignBackPropagated(params: {
  pkgDoc: Record<string, unknown> | undefined;
  shipDoc: Record<string, unknown> | undefined;
  orderDoc: Record<string, unknown> | undefined;
  auditLog: Array<Record<string, unknown>>;
  externalSignMs: number;
  reconcileNowMs: number;
  pkgId: string;
  allowedPackageStatuses?: readonly string[];
  allowedOrderStatuses?: readonly string[];
}): void {
  const {
    pkgDoc,
    shipDoc,
    orderDoc,
    auditLog,
    externalSignMs,
    reconcileNowMs,
    pkgId,
    allowedPackageStatuses = ["signed"],
    allowedOrderStatuses = ["fulfilled"],
  } = params;
  const DAY_MS = 86_400_000;
  assert(isRecord(pkgDoc), "Target package missing after external sign-back");
  assert(isRecord(shipDoc), "Target shipment missing after external sign-back");
  assert(isRecord(orderDoc), "Target order missing after external sign-back");
  assert(
    allowedPackageStatuses.includes(String(pkgDoc.status)),
    `Expected package status in [${allowedPackageStatuses.join(", ")}], got ${String(pkgDoc.status)}`,
  );
  assert.equal(shipDoc.status, "signed", `Expected shipment status=signed, got ${String(shipDoc.status)}`);
  assert(
    allowedOrderStatuses.includes(String(orderDoc.status)),
    `Expected order status in [${allowedOrderStatuses.join(", ")}], got ${String(orderDoc.status)}`,
  );
  assert.equal(
    pkgDoc.signedAt,
    externalSignMs,
    `Package signedAt (${String(pkgDoc.signedAt)}) must equal external Doudian signTime (${externalSignMs}), not manual confirm now (${reconcileNowMs})`,
  );
  assert(
    Math.abs(reconcileNowMs - externalSignMs) >= 300_000,
    `Reconcile clock (${reconcileNowMs}) must be >= 5 min after externalSignMs (${externalSignMs}) to distinguish external propagation from server now`,
  );
  assert.equal(
    pkgDoc.settleEligibleAt,
    externalSignMs + 7 * DAY_MS,
    `settleEligibleAt (${String(pkgDoc.settleEligibleAt)}) must equal externalSignMs + 7d (${externalSignMs + 7 * DAY_MS})`,
  );
  assert(
    auditLog.some((e) => e.action === "importDouyinLogistics"),
    "Expected auditLog to record importDouyinLogistics for workstation sign-back",
  );
  assert(
    !auditLog.some((e) => e.action === "confirmPackageSigned" && e.targetId === pkgId),
    `Unexpected manual confirmPackageSigned audit entry for ${pkgId}; Step 10 must use workstation external sign-back`,
  );
}

export function assertRealModalSpy(spy: unknown, expectedCalls = 1): ModalSpySnapshot {
  assert(isRecord(spy), `Missing modal spy object: ${JSON.stringify(spy)}`);
  assert.equal(spy.isMocked, false, "wx.showModal must NOT be mocked; real native dialog confirmation is required");
  assert.equal(spy.callCount, expectedCalls, `Expected ${expectedCalls} real wx.showModal call(s), got ${String(spy.callCount)}`);
  assert.equal(spy.confirmCount, expectedCalls, `Expected ${expectedCalls} confirmed wx.showModal callback(s), got ${String(spy.confirmCount)}`);
  assert.equal(spy.cancelCount, 0, `Expected 0 canceled wx.showModal callbacks, got ${String(spy.cancelCount)}`);
  const titles = Array.isArray(spy.titles) ? spy.titles.map(String) : [];
  assert.equal(titles.length, expectedCalls, `Expected ${expectedCalls} recorded modal title(s), got ${titles.length}`);
  assert.equal(titles[0], "退出审核", `Expected exit-reviewer modal title "退出审核", got "${String(titles[0] ?? "")}"`);
  return {
    isMocked: false,
    callCount: expectedCalls,
    confirmCount: expectedCalls,
    cancelCount: 0,
    titles,
  };
}

export function assertStep10IndependentZeroSignControl(params: {
  step9AuditLen: number;
  finalAuditLog: Array<Record<string, unknown>>;
  unsignControlPkg: Record<string, unknown> | undefined;
  unsignControlShip: Record<string, unknown> | undefined;
}): { zeroSignImport: Record<string, unknown>; positiveSignImport: Record<string, unknown> } {
  const { step9AuditLen, finalAuditLog, unsignControlPkg, unsignControlShip } = params;
  assert(Number.isSafeInteger(step9AuditLen) && step9AuditLen >= 0, `Invalid step9AuditLen: ${String(step9AuditLen)}`);
  assert(Array.isArray(finalAuditLog) && finalAuditLog.length > step9AuditLen, "Final auditLog must extend beyond Step 9 snapshot");
  assert(isRecord(unsignControlPkg), "Step 10 zero-sign control package snapshot missing");
  assert(isRecord(unsignControlShip), "Step 10 zero-sign control shipment snapshot missing");
  assert.equal(unsignControlPkg.status, "shipped", `Step 10 zero-sign control expected pkg.status=shipped, got ${String(unsignControlPkg.status)}`);
  assert.equal(unsignControlPkg.signedAt, undefined, `Step 10 zero-sign control expected pkg.signedAt=undefined, got ${String(unsignControlPkg.signedAt)}`);
  assert.equal(unsignControlShip.status, "in_transit", `Step 10 zero-sign control expected ship.status=in_transit, got ${String(unsignControlShip.status)}`);

  const postStep9Audits = finalAuditLog.slice(step9AuditLen);
  const logisticsImports = postStep9Audits.filter((e) => e.action === "importDouyinLogistics");
  assert(
    logisticsImports.length >= 2,
    `Expected >= 2 independent importDouyinLogistics audits after Step 9 (zero-sign control + positive sign), got ${logisticsImports.length}`,
  );
  const zeroSignIdx = logisticsImports.findIndex((e) => {
    const s = String(e.summary ?? "");
    return s.includes("实揽发货 0 单") && s.includes("签收 0 单");
  });
  const posSignIdx = logisticsImports.findIndex((e) => String(e.summary ?? "").includes("签收 1 单"));
  assert(zeroSignIdx >= 0, "Missing independent Step 10 zero-sign importDouyinLogistics audit entry after Step 9");
  assert(posSignIdx >= 0, "Missing Step 10 positive 1-sign importDouyinLogistics audit entry after Step 9");
  assert(
    posSignIdx > zeroSignIdx,
    `Step 10 zero-sign control (idx=${zeroSignIdx}) must complete strictly BEFORE positive sign-back (idx=${posSignIdx})`,
  );
  const zeroSignImport = logisticsImports[zeroSignIdx];
  const positiveSignImport = logisticsImports[posSignIdx];
  assert(zeroSignImport && positiveSignImport, "Missing logistics import audit objects");
  assert(
    Number(zeroSignImport.createdAt) < Number(positiveSignImport.createdAt),
    `Step 10 zero-sign import timestamp (${String(zeroSignImport.createdAt)}) must be strictly before positive sign import (${String(positiveSignImport.createdAt)})`,
  );
  return { zeroSignImport, positiveSignImport };
}

export function normalizeWechatConsoleOutput(rawResult: unknown): string {
  if (typeof rawResult === "string") return rawResult;
  if (Array.isArray(rawResult)) {
    assert(
      rawResult.every((line) => typeof line === "string"),
      `Unexpected non-string entry in simulator console array: ${JSON.stringify(rawResult).slice(0, 200)}`,
    );
    return rawResult.join("\n");
  }
  if (isRecord(rawResult)) {
    if (typeof rawResult.output === "string") return rawResult.output;
    if (typeof rawResult.logs === "string") return rawResult.logs;
  }
  assert.fail(`Missing or invalid get_simulator_console result payload: ${JSON.stringify(rawResult)}`);
}

export function assertCleanVerifiedMpConsole(params: {
  rawResults: readonly unknown[];
  requiredProbeMarkers: readonly string[];
}): { combinedText: string } {
  assert(params.rawResults.length > 0, "Expected >= 1 simulator console capture result");
  const combinedText = params.rawResults.map((r) => normalizeWechatConsoleOutput(r)).join("\n");
  for (const marker of params.requiredProbeMarkers) {
    assert(
      combinedText.includes(marker),
      `Simulator console capture did not contain required positive probe "${marker}" (capture may be empty or broken)`,
    );
  }
  const errorLines = combinedText
    .split(/\r?\n/)
    .filter((line) => /(?:TypeError|ReferenceError|SyntaxError|Unhandled|\[error\])/i.test(line));
  assert.equal(errorLines.length, 0, `Uncaught mp-weaver console errors detected:\n${errorLines.join("\n")}`);
  return { combinedText };
}

interface P0CoreSnapshotProof {
  offerId: string;
  offeredAt: number;
  expireAt: number;
  respondedAt: number;
  acceptedAt: number;
  reviewId: string;
  verdict: string;
  finalDecisionBy: string;
  reviewCreatedAt: number;
  reviewDecidedAt: number;
  stickerId: string;
  bagCode: string;
  boundAt: number;
  shipmentId: string;
  trackingNo: string;
  labelVerifiedAt: number;
  pickedUpAt: number;
}

function validateP0SnapshotCoreInvariants(params: {
  snap: PersistedDbSnapshot;
  label: string;
  externalOrderId: string;
  orderId: string;
  pkgId: string;
  targetWeaverId: string;
  expectedReviewId?: string;
  expectedBagCode?: string;
  expectedTrackingNo?: string;
}): {
  proof: P0CoreSnapshotProof;
  orderDoc: Record<string, unknown>;
  pkgDoc: Record<string, unknown>;
  shipDoc: Record<string, unknown>;
} {
  const { snap, label, externalOrderId, orderId, pkgId, targetWeaverId, expectedReviewId, expectedBagCode, expectedTrackingNo } = params;

  const orders = (snap.collections.orders ?? []).filter((o) => o._id === orderId || o.externalOrderId === externalOrderId);
  assert.equal(orders.length, 1, `${label}: expected 1 unique order for (${orderId}, ${externalOrderId}), got ${orders.length}`);
  const orderDoc = orders[0]!;
  assert.equal(orderDoc._id, orderId, `${label}: order._id mismatch`);
  assert.equal(orderDoc.externalOrderId, externalOrderId, `${label}: order.externalOrderId mismatch`);
  assert.equal(orderDoc.skuCode, P0_FIXED_SKU_CODE, `${label}: expected fixed P0 skuCode=${P0_FIXED_SKU_CODE}, got ${String(orderDoc.skuCode)}`);
  assert.equal(orderDoc.qty, P0_FIXED_ORDER_QTY, `${label}: expected fixed P0 qty=${P0_FIXED_ORDER_QTY}, got ${String(orderDoc.qty)}`);
  assert.equal(
    orderDoc.totalPaidFen,
    P0_FIXED_ORDER_PAID_FEN,
    `${label}: expected fixed P0 order.totalPaidFen=${P0_FIXED_ORDER_PAID_FEN}, got ${String(orderDoc.totalPaidFen)}`,
  );

  const pkgs = (snap.collections.orderPackages ?? []).filter((p) => p._id === pkgId);
  assert.equal(pkgs.length, 1, `${label}: expected 1 unique orderPackage for ${pkgId}, got ${pkgs.length}`);
  const pkgDoc = pkgs[0]!;
  assert.equal(pkgDoc.assignedWeaverId, targetWeaverId, `${label}: package.assignedWeaverId mismatch`);
  assert.equal(pkgDoc.reviewMode, "required", `${label}: expected package.reviewMode=required, got ${String(pkgDoc.reviewMode)}`);
  assert.equal(pkgDoc.attemptCount, 1, `${label}: expected package.attemptCount=1, got ${String(pkgDoc.attemptCount)}`);

  const offers = (snap.collections.dispatchOffers ?? []).filter((o) => o.packageId === pkgId);
  assert.equal(offers.length, 1, `${label}: expected 1 unique accepted dispatchOffer for ${pkgId}, got ${offers.length}`);
  const offer = offers[0]!;
  assert.equal(offer.attemptNo, 1, `${label}: dispatchOffer.attemptNo must be 1, got ${String(offer.attemptNo)}`);
  assert.equal(offer.weaverId, targetWeaverId, `${label}: dispatchOffer.weaverId mismatch`);
  assert.equal(offer.status, "accepted", `${label}: dispatchOffer.status must be accepted, got ${String(offer.status)}`);
  const offeredAt = requirePositiveEpochMs(offer.offeredAt, `${label}: dispatchOffer.offeredAt`);
  const expireAt = requirePositiveEpochMs(offer.expireAt, `${label}: dispatchOffer.expireAt`);
  const respondedAt = requirePositiveEpochMs(offer.respondedAt, `${label}: dispatchOffer.respondedAt`);
  assert.equal(expireAt - offeredAt, P0_OFFER_WINDOW_MS, `${label}: dispatchOffer window must be 60m (${P0_OFFER_WINDOW_MS}ms)`);
  assert(
    respondedAt >= offeredAt && respondedAt <= expireAt,
    `${label}: dispatchOffer.respondedAt (${respondedAt}) must be within [${offeredAt}, ${expireAt}]`,
  );
  const acceptedAt = requirePositiveEpochMs(pkgDoc.acceptedAt, `${label}: package.acceptedAt`);
  assert.equal(acceptedAt, respondedAt, `${label}: package.acceptedAt (${acceptedAt}) must equal dispatchOffer.respondedAt (${respondedAt})`);

  const reviews = (snap.collections.photoReviews ?? []).filter((r) => r.targetId === pkgId);
  assert.equal(reviews.length, 1, `${label}: expected 1 unique approved photoReview for ${pkgId}, got ${reviews.length}`);
  const rev = reviews[0]!;
  const reviewId = String(rev._id ?? "").trim();
  assert(reviewId.length > 0, `${label}: photoReview missing _id`);
  if (expectedReviewId) {
    assert.equal(reviewId, expectedReviewId, `${label}: photoReview._id mismatch`);
  }
  assert.equal(
    rev.status,
    "approved",
    `${label}: photoReview.status must be approved (archived_skip and non-approved states forbidden), got ${String(rev.status)}`,
  );
  assert.equal(rev.scene, "shipment_qc", `${label}: photoReview.scene must be shipment_qc, got ${String(rev.scene)}`);
  assert.equal(rev.duplicateFlag, false, `${label}: photoReview.duplicateFlag must be false, got ${String(rev.duplicateFlag)}`);
  assert.equal(rev.weaverId, targetWeaverId, `${label}: photoReview.weaverId mismatch`);
  const verdict = String(rev.verdict ?? "");
  assert(APPROVED_REVIEW_VERDICTS.has(verdict), `${label}: photoReview.verdict must be pass or exquisite, got ${verdict}`);

  const finalDecisionBy = typeof rev.finalDecisionBy === "string" ? rev.finalDecisionBy.trim() : "";
  assert(finalDecisionBy.length > 0, `${label}: photoReview.finalDecisionBy must be non-empty`);
  assert.notEqual(finalDecisionBy, "system_skip_archive", `${label}: photoReview.finalDecisionBy cannot be system_skip_archive`);
  assert.notEqual(finalDecisionBy, targetWeaverId, `${label}: self-review forbidden (photoReview.finalDecisionBy === ${targetWeaverId})`);
  const allReviewers = (snap.collections.reviewers ?? []).filter(isRecord);
  const exactReviewers = allReviewers.filter((r) => r._id === finalDecisionBy);
  assert.equal(
    exactReviewers.length,
    1,
    `${label}: expected 1 active reviewer account for finalDecisionBy=${finalDecisionBy}, got ${exactReviewers.length}`,
  );
  assert.equal(
    exactReviewers[0]!.status,
    "active",
    `${label}: reviewer account ${finalDecisionBy} must be active, got ${String(exactReviewers[0]!.status)}`,
  );
  for (const r of allReviewers.filter((doc) => doc._id === finalDecisionBy || doc.username === finalDecisionBy)) {
    const bound = typeof r.boundUserId === "string" ? r.boundUserId.trim() : "";
    assert.notEqual(
      bound,
      targetWeaverId,
      `${label}: self-review forbidden (reviewer ${finalDecisionBy} boundUserId === ${targetWeaverId})`,
    );
  }
  if (rev.claimedBy !== undefined && rev.claimedBy !== null) {
    const claimedBy = String(rev.claimedBy).trim();
    assert.notEqual(claimedBy, targetWeaverId, `${label}: self-review forbidden (photoReview.claimedBy === ${targetWeaverId})`);
    for (const r of allReviewers.filter((doc) => doc._id === claimedBy || doc.username === claimedBy)) {
      const bound = typeof r.boundUserId === "string" ? r.boundUserId.trim() : "";
      assert.notEqual(
        bound,
        targetWeaverId,
        `${label}: self-review forbidden (claimedBy reviewer ${claimedBy} boundUserId === ${targetWeaverId})`,
      );
    }
  }
  const imageHashes = Array.isArray(rev.imageHashes) ? rev.imageHashes.map((h) => String(h ?? "").trim()).filter(Boolean) : [];
  assert(new Set(imageHashes).size >= 2, `${label}: photoReview must contain >= 2 distinct imageHashes`);
  const reviewCreatedAt = requirePositiveEpochMs(rev.createdAt, `${label}: photoReview.createdAt`);
  const reviewDecidedAt = requirePositiveEpochMs(rev.decidedAt, `${label}: photoReview.decidedAt`);
  assert(reviewCreatedAt >= acceptedAt, `${label}: photoReview.createdAt (${reviewCreatedAt}) must be >= package.acceptedAt (${acceptedAt})`);
  assert(reviewDecidedAt >= reviewCreatedAt, `${label}: photoReview.decidedAt (${reviewDecidedAt}) must be >= photoReview.createdAt (${reviewCreatedAt})`);

  const decisions = (snap.collections.reviewDecisions ?? []).filter((d) => d.reviewId === reviewId);
  assert.equal(decisions.length, 1, `${label}: expected 1 unique reviewDecision for ${reviewId}, got ${decisions.length}`);
  const dec = decisions[0]!;
  assert.equal(dec.reviewerId, finalDecisionBy, `${label}: reviewDecision.reviewerId must match photoReview.finalDecisionBy`);
  assert.notEqual(dec.reviewerId, targetWeaverId, `${label}: self-review forbidden (reviewDecision.reviewerId === ${targetWeaverId})`);
  assert.equal(dec.verdict, verdict, `${label}: reviewDecision.verdict must match photoReview.verdict`);
  const decisionCreatedAt = requirePositiveEpochMs(dec.createdAt, `${label}: reviewDecision.createdAt`);
  assert(
    decisionCreatedAt >= reviewCreatedAt && decisionCreatedAt <= reviewDecidedAt,
    `${label}: reviewDecision.createdAt (${decisionCreatedAt}) must be within [${reviewCreatedAt}, ${reviewDecidedAt}]`,
  );

  const stickers = (snap.collections.bagStickers ?? []).filter((b) => b.boundPackageId === pkgId);
  assert.equal(stickers.length, 1, `${label}: expected 1 unique bound bagSticker for ${pkgId}, got ${stickers.length}`);
  const sticker = stickers[0]!;
  assert.equal(sticker.status, "bound", `${label}: bagSticker.status must be bound, got ${String(sticker.status)}`);
  assert.equal(sticker.weaverId, targetWeaverId, `${label}: bagSticker.weaverId mismatch`);
  const bagCode = String(sticker.code ?? "").trim();
  assert(bagCode.length > 0, `${label}: bagSticker.code must be non-empty`);
  if (expectedBagCode) {
    assert.equal(bagCode, expectedBagCode, `${label}: bagSticker.code mismatch`);
  }
  assert.equal(pkgDoc.bagQrCode, bagCode, `${label}: package.bagQrCode must match bound bagSticker.code`);
  const boundAt = requirePositiveEpochMs(sticker.boundAt, `${label}: bagSticker.boundAt`);
  assert(boundAt >= reviewDecidedAt, `${label}: bagSticker.boundAt (${boundAt}) must be >= photoReview.decidedAt (${reviewDecidedAt})`);

  const ships = (snap.collections.shipments ?? []).filter((s) => s.packageId === pkgId);
  assert.equal(ships.length, 1, `${label}: expected 1 unique shipment for ${pkgId}, got ${ships.length}`);
  const shipDoc = ships[0]!;
  const trackingNo = String(shipDoc.trackingNo ?? "").trim();
  assert(trackingNo.length > 0, `${label}: shipment.trackingNo must be non-empty`);
  if (expectedTrackingNo) {
    assert.equal(trackingNo, expectedTrackingNo, `${label}: shipment.trackingNo mismatch`);
  }
  const labelVerifiedAt = requirePositiveEpochMs(shipDoc.labelVerifiedAt, `${label}: shipment.labelVerifiedAt`);
  assert(labelVerifiedAt >= reviewDecidedAt, `${label}: shipment.labelVerifiedAt (${labelVerifiedAt}) must be >= photoReview.decidedAt (${reviewDecidedAt})`);
  assert(labelVerifiedAt >= boundAt, `${label}: shipment.labelVerifiedAt (${labelVerifiedAt}) must be >= bagSticker.boundAt (${boundAt})`);
  const pickedUpAt = requirePositiveEpochMs(shipDoc.pickedUpAt, `${label}: shipment.pickedUpAt`);
  assert(pickedUpAt > labelVerifiedAt, `${label}: shipment.pickedUpAt (${pickedUpAt}) must be > shipment.labelVerifiedAt (${labelVerifiedAt})`);
  const shippedAt = requirePositiveEpochMs(pkgDoc.shippedAt, `${label}: package.shippedAt`);
  assert.equal(shippedAt, pickedUpAt, `${label}: package.shippedAt (${shippedAt}) must equal shipment.pickedUpAt (${pickedUpAt})`);

  return {
    proof: {
      offerId: String(offer._id ?? ""),
      offeredAt,
      expireAt,
      respondedAt,
      acceptedAt,
      reviewId,
      verdict,
      finalDecisionBy,
      reviewCreatedAt,
      reviewDecidedAt,
      stickerId: String(sticker._id ?? ""),
      bagCode,
      boundAt,
      shipmentId: String(shipDoc._id ?? ""),
      trackingNo,
      labelVerifiedAt,
      pickedUpAt,
    },
    orderDoc,
    pkgDoc,
    shipDoc,
  };
}

function isPackageCraftAccrualEntry(entry: Record<string, unknown>, pkgId: string): boolean {
  if (entry._id === `accrue:${pkgId}`) return true;
  if ((entry.eventType === "pkg_accrue" || entry.eventType === "craft_accrue") && entry.bizId === pkgId) return true;
  if (entry.bizId !== pkgId || !Array.isArray(entry.lines)) return false;
  return entry.lines.some(
    (l) =>
      isRecord(l) &&
      (l.accountCode === "EXP_CRAFT_COST" || (l.accountCode === "LIAB_WEAVER_PAYABLE" && Number(l.creditFen ?? 0) > 0)),
  );
}

function assertExactSafeInt(value: unknown, expected: number, label: string): void {
  assert(
    typeof value === "number" && Number.isSafeInteger(value) && value === expected,
    `${label}: expected integer ${expected}, got ${JSON.stringify(value)}`,
  );
}

function assertExactBalancedTwoLineEntry(
  entry: Record<string, unknown>,
  expectedLines: readonly [
    readonly [string, number, number, string | undefined],
    readonly [string, number, number, string | undefined],
  ],
  label: string,
): void {
  const rawLines = Array.isArray(entry.lines) ? entry.lines : [];
  assert(rawLines.length === 2 && rawLines.every(isRecord), `${label}: expected 2 object ledger lines on ${String(entry._id)}`);
  assert.deepEqual(
    rawLines.map((l) => [l.accountCode, l.debitFen, l.creditFen, l.subAccountId]),
    expectedLines.map((row) => [row[0], row[1], row[2], row[3]]),
    `${label}: ledger lines mismatch on ${String(entry._id)}`,
  );
}

function assertP0PreSignSnapshotState(params: {
  snap: PersistedDbSnapshot;
  label: string;
  orderDoc: Record<string, unknown>;
  pkgDoc: Record<string, unknown>;
  shipDoc: Record<string, unknown>;
  pkgId: string;
  targetWeaverId: string;
  pickedUpAt: number;
}): void {
  const { snap, label, orderDoc, pkgDoc, shipDoc, pkgId, targetWeaverId, pickedUpAt } = params;
  assert.equal(orderDoc.status, "paid", `${label}: expected order.status=paid before sign-back, got ${String(orderDoc.status)}`);
  assert.equal(pkgDoc.status, "shipped", `${label}: expected package.status=shipped, got ${String(pkgDoc.status)}`);
  assert.equal(pkgDoc.signedAt, undefined, `${label}: expected package.signedAt=undefined, got ${String(pkgDoc.signedAt)}`);
  assert.equal(pkgDoc.settleEligibleAt, undefined, `${label}: expected package.settleEligibleAt=undefined, got ${String(pkgDoc.settleEligibleAt)}`);
  assert.equal(pkgDoc.settledBatchId, undefined, `${label}: expected package.settledBatchId=undefined, got ${String(pkgDoc.settledBatchId)}`);
  assert.equal(shipDoc.status, "in_transit", `${label}: expected shipment.status=in_transit, got ${String(shipDoc.status)}`);
  assertExactSafeInt(shipDoc.shippingCostFen, 350, `${label}: shipment.shippingCostFen`);
  assert.equal((snap.collections.settlementBatches ?? []).length, 0, `${label}: expected 0 settlementBatches before Step 12`);

  const entries = (snap.collections.ledgerEntries ?? []).filter(isRecord);
  const yarnAccruals = entries.filter((e) => e._id === `accrue_yarn:${pkgId}` || (e.eventType === "yarn_accrue_ship" && e.bizId === pkgId));
  assert.equal(yarnAccruals.length, 1, `${label}: expected 1 yarn accrual entry for ${pkgId}, got ${yarnAccruals.length}`);
  assert.equal(yarnAccruals[0]!._id, `accrue_yarn:${pkgId}`, `${label}: unexpected yarn accrual _id ${String(yarnAccruals[0]!._id)}`);
  assertExactBalancedTwoLineEntry(
    yarnAccruals[0]!,
    [
      ["EXP_MATERIAL_COST", 400, 0, undefined],
      ["LIAB_YARN_POOL", 0, 400, targetWeaverId],
    ],
    label,
  );
  const yarnCreatedAt = requirePositiveEpochMs(yarnAccruals[0]!.createdAt, `${label}: accrue_yarn:${pkgId}.createdAt`);
  assert(
    yarnCreatedAt >= pickedUpAt,
    `${label}: accrue_yarn:${pkgId}.createdAt (${yarnCreatedAt}) must be >= shipment.pickedUpAt (${pickedUpAt})`,
  );

  const shipFees = entries.filter((e) => e._id === `ship_fee:${pkgId}` || String(e._id).startsWith(`ship_fee:${pkgId}:`));
  assert.equal(shipFees.length, 1, `${label}: expected 1 ship_fee entry for ${pkgId}, got ${shipFees.length}`);
  assert.equal(shipFees[0]!._id, `ship_fee:${pkgId}`, `${label}: unexpected ship_fee _id ${String(shipFees[0]!._id)}`);
  assertExactBalancedTwoLineEntry(
    shipFees[0]!,
    [
      ["EXP_SHIPPING_PLATFORM", 350, 0, undefined],
      ["ASSET_DOUYIN_AR", 0, 350, undefined],
    ],
    label,
  );

  const craftAccruals = entries.filter((e) => isPackageCraftAccrualEntry(e, pkgId));
  assert.equal(craftAccruals.length, 0, `${label}: expected 0 craft accrual entries before D+7, got ${craftAccruals.length}`);
  const payoutEntries = entries.filter((e) => e.eventType === "payout" || String(e._id ?? "").startsWith("payout:"));
  assert.equal(payoutEntries.length, 0, `${label}: expected 0 payout entries before Step 12, got ${payoutEntries.length}`);

  const accMatches = (snap.collections.weaverAccounts ?? []).filter((a) => a.userId === targetWeaverId);
  assert.equal(accMatches.length, 1, `${label}: expected 1 weaverAccount for ${targetWeaverId}, got ${accMatches.length}`);
  assertExactSafeInt(accMatches[0]!.yarnPoolBalanceFen, 400, `${label}: weaverAccount.yarnPoolBalanceFen`);
  assertExactSafeInt(accMatches[0]!.payableBalanceFen, 0, `${label}: weaverAccount.payableBalanceFen`);
}

export function assertP0TwelveStepHardInvariants(params: {
  snapStep9: PersistedDbSnapshot;
  snapStep10Ctrl: PersistedDbSnapshot;
  snapFinal: PersistedDbSnapshot;
  externalOrderId: string;
  orderId: string;
  pkgId: string;
  targetWeaverId: string;
  batchId: string;
  chain: Record<string, unknown>;
  externalSignMs: number;
  bankReceiptSummary?: { paidFen: number; returnedFen: number };
}): {
  orderPaidFen: number;
  returnedWeaverId: string | undefined;
  expectedReturnedPayableFen: number;
} {
  const { snapStep9, snapStep10Ctrl, snapFinal, externalOrderId, orderId, pkgId, targetWeaverId, batchId, chain, externalSignMs, bankReceiptSummary } = params;
  const expectedReviewId = requireOptionalTrimmedString(chain.reviewId, "summary.chain.reviewId");
  const expectedBagCode = requireOptionalTrimmedString(chain.bagCode, "summary.chain.bagCode");
  const expectedTrackingNo = requireOptionalTrimmedString(chain.trackingNo, "summary.chain.trackingNo");

  const step9 = validateP0SnapshotCoreInvariants({
    snap: snapStep9,
    label: "step09",
    externalOrderId,
    orderId,
    pkgId,
    targetWeaverId,
    ...(expectedReviewId ? { expectedReviewId } : {}),
    ...(expectedBagCode ? { expectedBagCode } : {}),
    ...(expectedTrackingNo ? { expectedTrackingNo } : {}),
  });
  const step10 = validateP0SnapshotCoreInvariants({
    snap: snapStep10Ctrl,
    label: "step10",
    externalOrderId,
    orderId,
    pkgId,
    targetWeaverId,
    ...(expectedReviewId ? { expectedReviewId } : {}),
    ...(expectedBagCode ? { expectedBagCode } : {}),
    ...(expectedTrackingNo ? { expectedTrackingNo } : {}),
  });
  const finalSnap = validateP0SnapshotCoreInvariants({
    snap: snapFinal,
    label: "final",
    externalOrderId,
    orderId,
    pkgId,
    targetWeaverId,
    ...(expectedReviewId ? { expectedReviewId } : {}),
    ...(expectedBagCode ? { expectedBagCode } : {}),
    ...(expectedTrackingNo ? { expectedTrackingNo } : {}),
  });

  assert.deepEqual(step10.proof, step9.proof, "step10 core fulfillment proof diverges from step09 snapshot");
  assert.deepEqual(finalSnap.proof, step9.proof, "final core fulfillment proof diverges from step09 snapshot");

  assertP0PreSignSnapshotState({
    snap: snapStep9,
    label: "step09",
    orderDoc: step9.orderDoc,
    pkgDoc: step9.pkgDoc,
    shipDoc: step9.shipDoc,
    pkgId,
    targetWeaverId,
    pickedUpAt: step9.proof.pickedUpAt,
  });
  assertP0PreSignSnapshotState({
    snap: snapStep10Ctrl,
    label: "step10",
    orderDoc: step10.orderDoc,
    pkgDoc: step10.pkgDoc,
    shipDoc: step10.shipDoc,
    pkgId,
    targetWeaverId,
    pickedUpAt: step10.proof.pickedUpAt,
  });

  const validExternalSignMs = requirePositiveEpochMs(externalSignMs, "clockChecks.externalSignMs");
  assert(
    validExternalSignMs > finalSnap.proof.pickedUpAt,
    `final: externalSignMs (${validExternalSignMs}) must be strictly after shipment.pickedUpAt (${finalSnap.proof.pickedUpAt})`,
  );

  const signedAt = requirePositiveEpochMs(finalSnap.pkgDoc.signedAt, "final: package.signedAt");
  const settleEligibleAt = requirePositiveEpochMs(finalSnap.pkgDoc.settleEligibleAt, "final: package.settleEligibleAt");
  assert.equal(signedAt, validExternalSignMs, "final: package.signedAt must equal externalSignMs");
  assert.equal(settleEligibleAt, signedAt + P0_CRAFT_D7_MS, "final: package.settleEligibleAt must equal signedAt + 7d");
  const finalLedgerEntries = (snapFinal.collections.ledgerEntries ?? []).filter(isRecord);
  const finalCraftAccruals = finalLedgerEntries.filter((e) => isPackageCraftAccrualEntry(e, pkgId));
  assert.equal(finalCraftAccruals.length, 1, `final: expected 1 craft accrual entry accrue:${pkgId}, got ${finalCraftAccruals.length}`);
  assert.equal(finalCraftAccruals[0]!._id, `accrue:${pkgId}`, `final: unexpected craft accrual entry _id ${String(finalCraftAccruals[0]!._id)}`);
  const accrueCreatedAt = requirePositiveEpochMs(finalCraftAccruals[0]!.createdAt, `final: accrue:${pkgId}.createdAt`);
  assert(
    accrueCreatedAt >= settleEligibleAt,
    `final: D+7 violation — accrue:${pkgId}.createdAt (${accrueCreatedAt}) < settleEligibleAt (${settleEligibleAt})`,
  );

  const allBatches = (snapFinal.collections.settlementBatches ?? []).filter(isRecord);
  assert.equal(allBatches.length, 1, `final: expected exactly 1 settlementBatch in P0 snapshot, got ${allBatches.length}`);
  const batchDoc = allBatches[0]!;
  assert.equal(batchDoc._id, batchId, `final: unexpected settlementBatch _id ${String(batchDoc._id)} (expected ${batchId})`);
  const batchCreatedAt = requirePositiveEpochMs(batchDoc.createdAt, `final: settlementBatch.${batchId}.createdAt`);
  assert(
    batchCreatedAt >= accrueCreatedAt,
    `final: D+7 chronology violation — settlementBatch.createdAt (${batchCreatedAt}) < accrue:${pkgId}.createdAt (${accrueCreatedAt})`,
  );

  const batchItems = Array.isArray(batchDoc.items) ? batchDoc.items.filter(isRecord) : [];
  assert(batchItems.length >= 1, `final: settlementBatch.${batchId}.items cannot be empty`);
  for (const it of batchItems) {
    assert(
      it.status === "paid" || it.status === "failed",
      `final: unexpected settlementBatch item status ${String(it.status)} for ${String(it.weaverId)}`,
    );
  }
  const paidItems = batchItems.filter((it) => it.status === "paid");
  assert.equal(paidItems.length, 1, `P0 expected exactly 1 paid settlement batch item (${targetWeaverId}), got ${paidItems.length}`);
  assert.equal(paidItems[0]!.weaverId, targetWeaverId, `P0 paid settlement batch item must belong to ${targetWeaverId}`);
  assertExactSafeInt(paidItems[0]!.amountFen, P0_FIXED_CRAFT_FEE_FEN, "P0 paid settlement batch item amountFen");
  if (bankReceiptSummary) {
    assertExactSafeInt(bankReceiptSummary.paidFen, P0_FIXED_CRAFT_FEE_FEN, "P0 bankReceiptSummary.paidFen");
  }

  const failedItems = batchItems.filter((it) => it.status === "failed");
  if (failedItems.length > 0) {
    assert(
      typeof chain.returnedPayeeWeaverId === "string" &&
        chain.returnedPayeeWeaverId.trim().length > 0 &&
        chain.returnedPayeeWeaverId === chain.returnedPayeeWeaverId.trim(),
      "P0 summary.chain.returnedPayeeWeaverId is required when settlement batch contains failed payout item(s)",
    );
    const returnedWeaverId = chain.returnedPayeeWeaverId;
    assert.equal(failedItems.length, 1, `P0 expected 1 failed settlement batch item, got ${failedItems.length}`);
    assert.equal(
      failedItems[0]!.weaverId,
      returnedWeaverId,
      `P0 summary.chain.returnedPayeeWeaverId (${returnedWeaverId}) must match failed batch item weaverId (${String(failedItems[0]!.weaverId)})`,
    );
    assertExactSafeInt(failedItems[0]!.amountFen, P0_FIXED_RETURNED_RETAINED_FEN, "P0 failed batch item amountFen");
    assertExactSafeInt(chain.returnedPayeeRetainedFen, P0_FIXED_RETURNED_RETAINED_FEN, "P0 summary.chain.returnedPayeeRetainedFen");
    if (bankReceiptSummary) {
      assertExactSafeInt(bankReceiptSummary.returnedFen, P0_FIXED_RETURNED_RETAINED_FEN, "P0 bankReceiptSummary.returnedFen");
    }
    const retPayoutsAnyBatch = finalLedgerEntries.filter(
      (e) =>
        (e.eventType === "payout" || String(e._id ?? "").startsWith("payout:")) &&
        (e.payeeId === returnedWeaverId ||
          (Array.isArray(e.lines) && e.lines.some((l) => isRecord(l) && l.subAccountId === returnedWeaverId))),
    );
    assert.equal(
      retPayoutsAnyBatch.length,
      0,
      `P0 returned weaver ${returnedWeaverId} must have 0 payout ledger entries across all batches, got ${retPayoutsAnyBatch.length}`,
    );
    return {
      orderPaidFen: P0_FIXED_ORDER_PAID_FEN,
      returnedWeaverId,
      expectedReturnedPayableFen: P0_FIXED_RETURNED_RETAINED_FEN,
    };
  }

  assert.equal(
    chain.returnedPayeeWeaverId,
    undefined,
    `P0 summary.chain.returnedPayeeWeaverId must be omitted when settlement batch has 0 failed items`,
  );
  assert(
    chain.returnedPayeeRetainedFen === undefined || chain.returnedPayeeRetainedFen === 0,
    `P0 summary.chain.returnedPayeeRetainedFen must be 0 or omitted when settlement batch has 0 failed items`,
  );
  if (bankReceiptSummary) {
    assertExactSafeInt(bankReceiptSummary.returnedFen, 0, "P0 bankReceiptSummary.returnedFen");
  }
  return {
    orderPaidFen: P0_FIXED_ORDER_PAID_FEN,
    returnedWeaverId: undefined,
    expectedReturnedPayableFen: 0,
  };
}
