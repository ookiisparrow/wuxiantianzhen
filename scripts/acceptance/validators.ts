import assert from "node:assert/strict";
import { sha256Hex } from "./redaction.ts";
import { isRecord, type ModalSpySnapshot } from "./types.ts";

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
