import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  COLLECTIONS,
  DAY_MS,
  asAddressId,
  asFen,
  asOrderId,
  asPackageId,
  asPatternId,
  asProductId,
  asSkuCode,
  asTrackingNo,
  asUserId,
  asYarnCode,
  formatCstCompactYmd,
  toCstDate,
  type AddressDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PackageItemSnapshot,
  type PatternDoc,
  type PaymentDoc,
  type ProductDoc,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import { paymentId, shipmentId, weaverAccountId, type ApiResponse, type InMemoryDb } from "@wxtz/cloud";
import { verifyPersistedDoubleEntryLedger, type PersistedDbSnapshot } from "./cloudSim.ts";
import { isRecord } from "../../acceptance/types.ts";
import { assertNoNegativeYarnFloorOverride, readJsonObject } from "../../acceptance/validators.ts";

export const SOAK_T0_UTC_MS = Date.UTC(2026, 11, 13, 16, 0, 0);
export const SOAK_TOTAL_HOURS = 72;
export const SOAK_FIVE_MIN_TICKS = (SOAK_TOTAL_HOURS * 60) / 5;
export const SOAK_OUTAGE_START_MS = SOAK_T0_UTC_MS + 2 * 3600_000;
export const SOAK_OUTAGE_END_MS = SOAK_T0_UTC_MS + 5 * 3600_000;
export const SOAK_EXPECTED_MISMATCH_USER_ID = "usr_w_mismatch";
export const SOAK_EXPECTED_MISMATCH_PAYABLE_FEN = 500;
export const SOAK_REFUND_ORDER_IDS = ["ord_soak_refund", "ord_soak_refund_wh"] as const;

export interface WebhookAttempt {
  simNowUtcMs: number;
  cstHour: number;
  kind: string;
  severity: string;
  title: string;
  delivered: boolean;
  httpStatus: number;
  inOutageWindow: boolean;
}

export interface ExternalBookingRecord {
  packageId: string;
  thirdOrderId: string;
  taskId: string;
  bookedAt: number;
}

export interface InvariantResult {
  passed: boolean;
  details: Record<string, unknown>;
}

export interface WatchdogTickErrorRecord {
  tick: number;
  simNowUtcMs: number;
  inOutageWindow: boolean;
  failedKeys: string[];
  errorSummary: string;
  reason: "outage_webhook_503" | "unexpected";
}

export interface DispatchTickFailureRecord {
  tick: number;
  simNowUtcMs: number;
  code: string | null;
  message: string;
  inFaultWindow: boolean;
  faultReason: string | null;
}

export interface DailyReconcileRunRecord {
  label: string;
  simNowUtcMs: number;
  ymd: string;
  ok: boolean;
  failedCount: number;
  code: string | null;
  message: string | null;
  mismatches: string[];
  unexpectedMismatches: string[];
}

export interface StuckLeaseRecord {
  id: string;
  status: string;
  holderId: string;
  expiresAt: number;
  source: "top" | "value" | "both";
}

export interface SoakLeaseInspectionResult {
  checkedLeaseDocs: number;
  expiredStuckLeaseCount: number;
  stuckLeases: StuckLeaseRecord[];
  validActiveLeaseCount: number;
}

export interface SoakPersistedDbAudit {
  orphanShipmentCount: number;
  orphanPackageCount: number;
  duplicateBookingCount: number;
  negativeStockCount: number;
  negativePayableCount: number;
  defaultNegativeYarnCount: number;
  unbalancedEntryCount: number;
  expectedMismatchDriftCount: number;
  unexpectedAccountDriftCount: number;
  expiredStuckLeaseCount: number;
  unsettledRefundCount: number;
  ledgerEntryCount: number;
  totalDebitFen: number;
  totalCreditFen: number;
  checkedUsersCount: number;
}

export function makeSignedWxPayRefundEvent(params: {
  eventId?: string;
  payload: Record<string, unknown>;
  platformPrivateKeyPem: string;
  apiV3Key: string;
  nowUtcMs: number;
}): { headers: Record<string, string>; rawBody: string } {
  const nonce = "1234567890ab";
  const aad = "refund";
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(params.apiV3Key, "utf8"), Buffer.from(nonce, "utf8"));
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(params.payload), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
  const rawBody = JSON.stringify({
    id: params.eventId ?? `EV_SOAK_REFUND_${params.nowUtcMs}`,
    event_type: "REFUND.SUCCESS",
    resource_type: "encrypt-resource",
    resource: {
      algorithm: "AEAD_AES_256_GCM",
      ciphertext,
      nonce,
      associated_data: aad,
    },
  });
  const ts = String(Math.floor(params.nowUtcMs / 1000));
  const hdrNonce = "hdr_nonce_soak_wxpay";
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${ts}\n${hdrNonce}\n${rawBody}\n`, "utf8");
  signer.end();
  return {
    headers: {
      "Wechatpay-Timestamp": ts,
      "Wechatpay-Nonce": hdrNonce,
      "Wechatpay-Signature": signer.sign(params.platformPrivateKeyPem, "base64"),
    },
    rawBody,
  };
}

function readPositiveFinite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

function isLeaseDocId(id: string): boolean {
  return id === "settlementBatchLock" || id === "dispatchTickLock" || id.startsWith("cronJob_");
}

function inspectLeaseScope(scope: Record<string, unknown>, nowUtcMs: number): {
  active: boolean;
  stuckExp: number | null;
  status: string;
  holderId: string;
} {
  const status = typeof scope.status === "string" ? scope.status : "";
  const holderId = typeof scope.holderId === "string" ? scope.holderId.trim() : "";
  const active = status === "running" || holderId.length > 0;
  const exp = readPositiveFinite(scope.leaseExpiresAt) ?? readPositiveFinite(scope.expiresAt);
  return {
    active,
    stuckExp: active && exp !== null && exp < nowUtcMs ? exp : null,
    status,
    holderId,
  };
}

export function inspectConfigLeases(
  configDocs: ReadonlyArray<Record<string, unknown>>,
  nowUtcMs: number,
): SoakLeaseInspectionResult {
  let checkedLeaseDocs = 0;
  let validActiveLeaseCount = 0;
  const stuckLeases: StuckLeaseRecord[] = [];
  for (const doc of configDocs) {
    const id = String(doc._id ?? "");
    if (!isLeaseDocId(id)) continue;
    checkedLeaseDocs += 1;
    const valObj = isRecord(doc.value) ? doc.value : null;
    const topCheck = inspectLeaseScope(doc, nowUtcMs);
    const valCheck = valObj ? inspectLeaseScope(valObj, nowUtcMs) : null;
    const combinedStatus = typeof doc.status === "string" ? doc.status : (valObj && typeof valObj.status === "string" ? valObj.status : "");
    const combinedHolder = typeof doc.holderId === "string" ? doc.holderId.trim() : (valObj && typeof valObj.holderId === "string" ? valObj.holderId.trim() : "");
    const combinedExp =
      readPositiveFinite(doc.leaseExpiresAt)
      ?? readPositiveFinite(doc.expiresAt)
      ?? (valObj ? (readPositiveFinite(valObj.leaseExpiresAt) ?? readPositiveFinite(valObj.expiresAt)) : null);
    const combinedActive = combinedStatus === "running" || combinedHolder.length > 0;
    const combinedStuckExp = combinedActive && combinedExp !== null && combinedExp < nowUtcMs ? combinedExp : null;

    const topStuck = topCheck.stuckExp !== null;
    const valStuck = valCheck !== null && valCheck.stuckExp !== null;
    if (topStuck || valStuck || combinedStuckExp !== null) {
      const source: StuckLeaseRecord["source"] = topStuck && valStuck ? "both" : valStuck ? "value" : "top";
      stuckLeases.push({
        id,
        status: topStuck ? topCheck.status : valStuck ? valCheck!.status : combinedStatus,
        holderId: topStuck ? topCheck.holderId : valStuck ? valCheck!.holderId : combinedHolder,
        expiresAt: topCheck.stuckExp ?? valCheck?.stuckExp ?? combinedStuckExp ?? 0,
        source,
      });
    } else if (combinedActive && combinedExp !== null && combinedExp >= nowUtcMs) {
      validActiveLeaseCount += 1;
    }
  }
  return {
    checkedLeaseDocs,
    expiredStuckLeaseCount: stuckLeases.length,
    stuckLeases,
    validActiveLeaseCount,
  };
}

function isAllowedOutageWatchdogKey(key: string): boolean {
  return (
    key === "criticalTicketAlerts"
    || key === "pendingAlertWebhooks"
    || key === "watchdogSubtaskAlert"
    || key === "workstationHeartbeatAlert"
    || key === "dispatchTickStaleAlert"
    || key.startsWith("cronExhausted_")
  );
}

const OUTAGE_503_MSG_RE = /HTTP 503|\b503\b|simulated_3h_webhook_outage/i;

export function classifyWatchdogTickError(
  wdRes: ApiResponse,
  tick: number,
  simNowUtcMs: number,
  outageStartMs: number,
  outageEndMs: number,
): WatchdogTickErrorRecord | null {
  const inOutageWindow = simNowUtcMs >= outageStartMs && simNowUtcMs < outageEndMs;
  if (!wdRes.ok) {
    return {
      tick,
      simNowUtcMs,
      inOutageWindow,
      failedKeys: ["rpc"],
      errorSummary: `${wdRes.code}: ${wdRes.message}`.slice(0, 300),
      reason: "unexpected",
    };
  }
  const dataObj = isRecord(wdRes.data) ? wdRes.data : null;
  const errObj = dataObj && isRecord(dataObj.errors) ? dataObj.errors : null;
  if (!errObj) return null;
  const entries = Object.entries(errObj);
  if (entries.length === 0) return null;
  const failedKeys = entries.map(([k]) => k).sort();
  const errorSummary = entries.map(([k, v]) => `${k}: ${String(v)}`).join("; ").slice(0, 400);
  const allAllowed =
    inOutageWindow
    && entries.every(([k, v]) => isAllowedOutageWatchdogKey(k) && OUTAGE_503_MSG_RE.test(String(v)));
  return {
    tick,
    simNowUtcMs,
    inOutageWindow,
    failedKeys,
    errorSummary,
    reason: allAllowed ? "outage_webhook_503" : "unexpected",
  };
}

export function recordDispatchTickFailure(
  dtRes: ApiResponse,
  tick: number,
  simNowUtcMs: number,
): DispatchTickFailureRecord | null {
  if (dtRes.ok) return null;
  return {
    tick,
    simNowUtcMs,
    code: dtRes.code,
    message: dtRes.message.slice(0, 300),
    inFaultWindow: false,
    faultReason: null,
  };
}

export function recordDailyReconcileRun(
  res: ApiResponse,
  label: string,
  simNowUtcMs: number,
): DailyReconcileRunRecord {
  const ymd = formatCstCompactYmd(simNowUtcMs);
  if (!res.ok) {
    return {
      label,
      simNowUtcMs,
      ymd,
      ok: false,
      failedCount: 0,
      code: res.code,
      message: res.message.slice(0, 300),
      mismatches: [],
      unexpectedMismatches: [],
    };
  }
  const data = isRecord(res.data) ? res.data : {};
  const failedCount = typeof data.failedCount === "number" && Number.isSafeInteger(data.failedCount) ? data.failedCount : -1;
  const mismatches = Array.isArray(data.mismatches) ? data.mismatches.map(String) : [];
  const unexpectedMismatches = mismatches.filter((m) => !m.includes(SOAK_EXPECTED_MISMATCH_USER_ID));
  return {
    label,
    simNowUtcMs,
    ymd,
    ok: true,
    failedCount,
    code: null,
    message: null,
    mismatches,
    unexpectedMismatches,
  };
}

const SCRUBBED_SECRET_KEYS = new Set([
  "bankCardEncrypted",
  "passwordHash",
  "refreshTokenHash",
  "salt",
  "accessToken",
  "token",
  "refreshToken",
]);

export function sanitizeSoakDbSnapshot(
  rawCollections: Record<string, unknown>,
  opts: { runId: string; gitHead: string; endNowUtcMs: number },
): { runId: string; gitHead: string; endNowUtcMs: number; collections: Record<string, unknown> } {
  const orderIdMap = new Map<string, string>();
  const mapExt = (val: string): string => {
    const hit = orderIdMap.get(val);
    if (hit) return hit;
    const tok = `DY_SOAK_${crypto.createHash("sha256").update(val).digest("hex").slice(0, 10)}`;
    orderIdMap.set(val, tok);
    return tok;
  };
  const scrubString = (s: string): string =>
    s
      .replace(/(?<!\d)(\d{16,19})(?!\d)/g, (full) => mapExt(full))
      .replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, "$1****$2")
      .replace(/(?<!\d)(62\d{4})\d{6,9}(\d{4})(?!\d)/g, "$1******$2");
  const scrubValue = (v: unknown): unknown => {
    if (typeof v === "string") return scrubString(v);
    if (Array.isArray(v)) return v.map(scrubValue);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (SCRUBBED_SECRET_KEYS.has(k)) continue;
        const safeKey = scrubString(k);
        if (k === "bankCardNo" && typeof child === "string") {
          out[safeKey] = child.length >= 10 ? `${child.slice(0, 6)}******${child.slice(-4)}` : "***";
          continue;
        }
        out[safeKey] = scrubValue(child);
      }
      return out;
    }
    return v;
  };
  return {
    runId: opts.runId,
    gitHead: opts.gitHead,
    endNowUtcMs: opts.endNowUtcMs,
    collections: scrubValue(rawCollections) as Record<string, unknown>,
  };
}

export function writeRedactedSoakDbSnapshot(
  outPath: string,
  rawCollections: Record<string, unknown>,
  opts: { runId: string; gitHead: string; endNowUtcMs: number },
): void {
  const sanitized = sanitizeSoakDbSnapshot(rawCollections, opts);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(sanitized)}\n`, "utf8");
}

function assertGitHeadMatch(actual: unknown, expected: string, label: string): void {
  const act = typeof actual === "string" ? actual.trim().toLowerCase() : "";
  const exp = expected.trim().toLowerCase();
  assert(/^[0-9a-f]{7,40}$/.test(act), `${label}: invalid gitHead "${act}"`);
  assert(
    act.startsWith(exp) || exp.startsWith(act),
    `${label}: gitHead "${act}" does not match expected "${exp}"`,
  );
}

export function computeSoakPersistedDbAudit(
  dbFilePath: string,
  label: string,
  opts?: { expectedRunId?: string; expectedGitHead?: string; expectedEndNowUtcMs?: number },
): SoakPersistedDbAudit {
  const snap = readJsonObject(dbFilePath) as unknown as PersistedDbSnapshot & {
    runId?: unknown;
    gitHead?: unknown;
    endNowUtcMs?: unknown;
  };
  if (opts?.expectedRunId !== undefined) {
    assert.equal(snap.runId, opts.expectedRunId, `${label}: runId mismatch`);
  }
  if (opts?.expectedGitHead !== undefined) {
    assertGitHeadMatch(snap.gitHead, opts.expectedGitHead, label);
  }
  const endNowUtcMs = Number(snap.endNowUtcMs);
  assert(Number.isSafeInteger(endNowUtcMs) && endNowUtcMs > 0, `${label}: invalid endNowUtcMs`);
  if (opts?.expectedEndNowUtcMs !== undefined) {
    assert.equal(endNowUtcMs, opts.expectedEndNowUtcMs, `${label}: endNowUtcMs mismatch`);
  }

  const cols = isRecord(snap.collections) ? snap.collections : {};
  const orders = Array.isArray(cols.orders) ? cols.orders.filter(isRecord) : [];
  const orderPackages = Array.isArray(cols.orderPackages) ? cols.orderPackages.filter(isRecord) : [];
  const shipments = Array.isArray(cols.shipments) ? cols.shipments.filter(isRecord) : [];
  const refunds = Array.isArray(cols.refunds) ? cols.refunds.filter(isRecord) : [];
  const weaverAccounts = Array.isArray(cols.weaverAccounts) ? cols.weaverAccounts.filter(isRecord) : [];
  const weaverStock = Array.isArray(cols.weaverStock) ? cols.weaverStock.filter(isRecord) : [];
  const configDocs = Array.isArray(cols.config) ? cols.config : [];
  assertNoNegativeYarnFloorOverride(configDocs, label, "config");

  const ledgerCheck = verifyPersistedDoubleEntryLedger(dbFilePath);
  const orderIdSet = new Set(orders.map((o) => String(o._id ?? "")).filter(Boolean));
  const pkgIdSet = new Set(orderPackages.map((p) => String(p._id ?? "")).filter(Boolean));

  let orphanShipmentCount = 0;
  let duplicateBookingCount = 0;
  const seenShipPkgs = new Set<string>();
  const seenTracks = new Set<string>();
  for (const sh of shipments) {
    const pid = String(sh.packageId ?? "");
    if (!pid || !pkgIdSet.has(pid)) orphanShipmentCount += 1;
    if (seenShipPkgs.has(pid)) duplicateBookingCount += 1;
    seenShipPkgs.add(pid);
    const trk = typeof sh.trackingNo === "string" ? sh.trackingNo.trim() : "";
    if (trk) {
      if (seenTracks.has(trk)) duplicateBookingCount += 1;
      seenTracks.add(trk);
    }
  }

  let orphanPackageCount = 0;
  for (const pkg of orderPackages) {
    const oids = Array.isArray(pkg.orderIds) ? pkg.orderIds.map(String) : [];
    if (oids.length === 0 || oids.some((id) => !orderIdSet.has(id))) orphanPackageCount += 1;
  }

  const negativeStockCount = weaverStock.filter(
    (s) => Number(s.availableQty ?? 0) < 0 || Number(s.reservedQty ?? 0) < 0,
  ).length;
  const negativePayableCount = weaverAccounts.filter((a) => Number(a.payableBalanceFen ?? 0) < 0).length;
  const defaultNegativeYarnCount = weaverAccounts.filter((a) => Number(a.yarnPoolBalanceFen ?? 0) < 0).length;

  let expectedMismatchDriftCount = 0;
  let unexpectedAccountDriftCount = 0;
  for (const drift of ledgerCheck.accountDrifts) {
    if (
      drift.userId === SOAK_EXPECTED_MISMATCH_USER_ID
      && drift.field === "payableBalanceFen"
      && drift.snapshot === SOAK_EXPECTED_MISMATCH_PAYABLE_FEN
      && drift.computed === 0
    ) {
      expectedMismatchDriftCount += 1;
    } else {
      unexpectedAccountDriftCount += 1;
    }
  }

  const leaseCheck = inspectConfigLeases(configDocs.filter(isRecord), endNowUtcMs);
  let unsettledRefundCount = 0;
  for (const oid of SOAK_REFUND_ORDER_IDS) {
    const matches = refunds.filter((r) => r.orderId === oid);
    if (matches.length === 0 || matches.some((r) => r.status !== "succeeded")) {
      unsettledRefundCount += 1;
    }
  }
  for (const r of refunds) {
    if (r.status !== "succeeded") unsettledRefundCount += 1;
  }

  return {
    orphanShipmentCount,
    orphanPackageCount,
    duplicateBookingCount,
    negativeStockCount,
    negativePayableCount,
    defaultNegativeYarnCount,
    unbalancedEntryCount: ledgerCheck.unbalancedEntryIds.length,
    expectedMismatchDriftCount,
    unexpectedAccountDriftCount,
    expiredStuckLeaseCount: leaseCheck.expiredStuckLeaseCount,
    unsettledRefundCount,
    ledgerEntryCount: ledgerCheck.ledgerEntryCount,
    totalDebitFen: ledgerCheck.totalDebitFen,
    totalCreditFen: ledgerCheck.totalCreditFen,
    checkedUsersCount: ledgerCheck.checkedUsersCount,
  };
}

export function assertSoak72hReportAndDb(params: {
  soak: Record<string, unknown>;
  soakDbPath: string;
  expectedRunId: string;
  expectedGitHead: string;
  soakInvariants: readonly string[];
  recordedSoak72hAudit: unknown;
}): SoakPersistedDbAudit {
  const { soak, soakDbPath, expectedRunId, expectedGitHead, soakInvariants, recordedSoak72hAudit } = params;
  assert.equal(soak.ok, true, "02-soak-72h.json ok must be true");
  const sim = isRecord(soak.simulation) ? soak.simulation : {};
  assert.equal(Number(sim.simulatedHours), SOAK_TOTAL_HOURS, "02-soak-72h.json simulatedHours must be 72");
  assert.equal(Number(sim.fiveMinuteWatchdogTicks), SOAK_FIVE_MIN_TICKS, "02-soak-72h.json fiveMinuteWatchdogTicks must be 864");
  assert.equal(Number(sim.hourlyDispatchTicks), SOAK_TOTAL_HOURS, "02-soak-72h.json hourlyDispatchTicks must be 72");

  const dtOk = sim.hourlyDispatchSucceededTicks;
  const dtFails = Array.isArray(sim.dispatchTickFailures) ? sim.dispatchTickFailures : null;
  assert(dtFails !== null, "02-soak-72h.json dispatchTickFailures must be an array");
  assert(
    typeof dtOk === "number" && Number.isSafeInteger(dtOk) && dtOk >= 0 && dtOk <= SOAK_TOTAL_HOURS,
    `02-soak-72h.json hourlyDispatchSucceededTicks invalid: ${String(dtOk)}`,
  );
  assert.equal(dtOk + dtFails.length, SOAK_TOTAL_HOURS, "02-soak-72h.json hourlyDispatchSucceededTicks + dispatchTickFailures.length must equal 72");
  assert.equal(Number(sim.unexpectedDispatchTickFailures), 0, "02-soak-72h.json unexpectedDispatchTickFailures must be 0");
  assert.equal(dtFails.length, 0, `02-soak-72h.json dispatchTickFailures outside fault window: ${dtFails.length}`);

  const errTicks = Number(sim.watchdogErrorTicks);
  assert(Number.isSafeInteger(errTicks) && errTicks >= 0 && errTicks <= SOAK_TOTAL_HOURS, `02-soak-72h.json watchdogErrorTicks out of bounds: ${String(sim.watchdogErrorTicks)}`);
  assert.equal(Number(sim.unexpectedWatchdogErrorTicks), 0, "02-soak-72h.json unexpectedWatchdogErrorTicks must be 0");
  const wdRecords = Array.isArray(sim.watchdogErrorRecords) ? sim.watchdogErrorRecords : null;
  assert(wdRecords !== null && wdRecords.length === errTicks, `02-soak-72h.json watchdogErrorRecords length must equal watchdogErrorTicks (${errTicks})`);
  const faultWindows = isRecord(sim.faultWindows) && isRecord(sim.faultWindows.webhookOutage) ? sim.faultWindows.webhookOutage : null;
  assert(faultWindows, "02-soak-72h.json missing simulation.faultWindows.webhookOutage");
  const outageStart = Number(faultWindows.startUtcMs);
  const outageEnd = Number(faultWindows.endUtcMs);
  assert(Number.isSafeInteger(outageStart) && Number.isSafeInteger(outageEnd) && outageEnd > outageStart && outageEnd - outageStart <= 4 * 3600_000, "02-soak-72h.json invalid webhookOutage window");
  for (const rec of wdRecords) {
    assert(isRecord(rec), "02-soak-72h.json watchdogErrorRecords entry must be object");
    const ts = Number(rec.simNowUtcMs);
    assert(rec.inOutageWindow === true && ts >= outageStart && ts < outageEnd, "02-soak-72h.json watchdog error outside outage window");
    assert.equal(rec.reason, "outage_webhook_503", "02-soak-72h.json unexpected watchdog error reason");
    assert(OUTAGE_503_MSG_RE.test(String(rec.errorSummary ?? "")), "02-soak-72h.json watchdog errorSummary missing 503 reason");
    const keys = Array.isArray(rec.failedKeys) ? rec.failedKeys.map(String) : [];
    assert(keys.length > 0 && keys.every(isAllowedOutageWatchdogKey), "02-soak-72h.json watchdog error contains disallowed failedKey");
  }

  assert.equal(sim.dailyReconcileOk, true, "02-soak-72h.json dailyReconcileOk must be true");
  const dailyRuns = Array.isArray(sim.dailyReconcileRuns) ? sim.dailyReconcileRuns : null;
  assert(dailyRuns !== null && dailyRuns.length === 3, `02-soak-72h.json dailyReconcileRuns must have 3 entries, got ${dailyRuns?.length ?? 0}`);
  const seenYmds = new Set<string>();
  for (const r of dailyRuns) {
    assert(isRecord(r), "02-soak-72h.json dailyReconcileRuns entry must be object");
    assert.equal(r.ok, true, `02-soak-72h.json dailyReconcile run "${String(r.label)}" ok must be true`);
    assert.equal(Number(r.failedCount), 0, `02-soak-72h.json dailyReconcile run "${String(r.label)}" failedCount must be 0`);
    const ymd = String(r.ymd ?? "").trim();
    assert(/^\d{8}$/.test(ymd) && !seenYmds.has(ymd), `02-soak-72h.json dailyReconcile duplicate or invalid ymd "${ymd}"`);
    seenYmds.add(ymd);
    const mm = Array.isArray(r.mismatches) ? r.mismatches.map(String) : [];
    const unexpectedMm = Array.isArray(r.unexpectedMismatches) ? r.unexpectedMismatches.map(String) : [];
    assert.equal(unexpectedMm.length, 0, "02-soak-72h.json dailyReconcile unexpectedMismatches must be empty");
    assert.equal(mm.filter((m) => !m.includes(SOAK_EXPECTED_MISMATCH_USER_ID)).length, 0, "02-soak-72h.json dailyReconcile contains unexpected mismatch");
  }

  assert.equal(Number(sim.uncaughtExceptions), 0, "02-soak-72h.json uncaughtExceptions must be 0");
  assert.equal(Number(sim.unexpectedLedgerDriftCount), 0, "02-soak-72h.json unexpectedLedgerDriftCount must be 0");
  assert.equal(Number(sim.unexpectedDailyReconcileMismatches), 0, "02-soak-72h.json unexpectedDailyReconcileMismatches must be 0");
  assert.equal(Number(sim.expiredStuckLeaseCount), 0, "02-soak-72h.json expiredStuckLeaseCount must be 0");
  assert(Array.isArray(sim.stuckLeases) && sim.stuckLeases.length === 0, "02-soak-72h.json stuckLeases must be empty");

  const soakInvs = isRecord(soak.invariants) ? soak.invariants : {};
  for (const invName of soakInvariants) {
    const inv = isRecord(soakInvs[invName]) ? soakInvs[invName] : null;
    assert(inv && inv.passed === true, `02-soak-72h.json invariant "${invName}" did not pass`);
  }

  const refDetails = isRecord(soakInvs.no_dropped_succeeded_refund) && isRecord(soakInvs.no_dropped_succeeded_refund.details)
    ? soakInvs.no_dropped_succeeded_refund.details
    : null;
  assert(refDetails, "02-soak-72h.json missing no_dropped_succeeded_refund.details");
  assert(Number(refDetails.gatewaySucceededCount) >= 2, "02-soak-72h.json gatewaySucceededCount must be >= 2");
  assert(Array.isArray(refDetails.droppedRefunds) && refDetails.droppedRefunds.length === 0, "02-soak-72h.json droppedRefunds must be empty");
  assert.equal(refDetails.fallbackResolvedBeforeWebhook, true, "02-soak-72h.json fallbackResolvedBeforeWebhook must be true");
  assert(isRecord(refDetails.fallbackReplayWebhookResponse) && refDetails.fallbackReplayWebhookResponse.ok === true, "02-soak-72h.json fallbackReplayWebhookResponse.ok must be true");
  assert.equal(refDetails.webhookTargetWasRefundingBeforeCallback, true, "02-soak-72h.json webhookTargetWasRefundingBeforeCallback must be true");
  assert.equal(refDetails.unsignedWebhookRejected, true, "02-soak-72h.json unsignedWebhookRejected must be true");
  assert(isRecord(refDetails.unsignedWebhookResponse) && refDetails.unsignedWebhookResponse.ok === false, "02-soak-72h.json unsignedWebhookResponse.ok must be false");
  const whRes = isRecord(refDetails.webhookResponse) ? refDetails.webhookResponse : null;
  assert(whRes && whRes.ok === true, "02-soak-72h.json webhookResponse.ok must be true");
  const whHandled = isRecord(whRes.data) && isRecord(whRes.data.refundHandled) ? whRes.data.refundHandled : null;
  assert(whHandled && whHandled.refundStatus === "succeeded", "02-soak-72h.json webhookResponse.data.refundHandled.refundStatus must be succeeded");

  const expectedEndNow = typeof sim.endUtcIso === "string" ? Date.parse(sim.endUtcIso) : NaN;
  assert(Number.isSafeInteger(expectedEndNow) && expectedEndNow > 0, "02-soak-72h.json invalid simulation.endUtcIso");

  const audit = computeSoakPersistedDbAudit(soakDbPath, "soak-72h-persisted-db.json", {
    expectedRunId,
    expectedGitHead,
    expectedEndNowUtcMs: expectedEndNow,
  });
  assert.equal(audit.expiredStuckLeaseCount, 0, `soak-72h-persisted-db.json expiredStuckLeaseCount must be 0, got ${audit.expiredStuckLeaseCount}`);
  assert.equal(audit.unbalancedEntryCount, 0, `soak-72h-persisted-db.json unbalancedEntryCount must be 0, got ${audit.unbalancedEntryCount}`);
  assert.equal(audit.totalDebitFen, audit.totalCreditFen, `soak-72h-persisted-db.json ledger debit (${audit.totalDebitFen}) != credit (${audit.totalCreditFen})`);
  assert.equal(audit.orphanShipmentCount, 0, `soak-72h-persisted-db.json orphanShipmentCount must be 0, got ${audit.orphanShipmentCount}`);
  assert.equal(audit.orphanPackageCount, 0, `soak-72h-persisted-db.json orphanPackageCount must be 0, got ${audit.orphanPackageCount}`);
  assert.equal(audit.duplicateBookingCount, 0, `soak-72h-persisted-db.json duplicateBookingCount must be 0, got ${audit.duplicateBookingCount}`);
  assert.equal(audit.negativeStockCount, 0, `soak-72h-persisted-db.json negativeStockCount must be 0, got ${audit.negativeStockCount}`);
  assert.equal(audit.negativePayableCount, 0, `soak-72h-persisted-db.json negativePayableCount must be 0, got ${audit.negativePayableCount}`);
  assert.equal(audit.defaultNegativeYarnCount, 0, `soak-72h-persisted-db.json defaultNegativeYarnCount must be 0, got ${audit.defaultNegativeYarnCount}`);
  assert.equal(audit.unexpectedAccountDriftCount, 0, `soak-72h-persisted-db.json unexpectedAccountDriftCount must be 0, got ${audit.unexpectedAccountDriftCount}`);
  assert.equal(audit.unsettledRefundCount, 0, `soak-72h-persisted-db.json unsettledRefundCount must be 0, got ${audit.unsettledRefundCount}`);
  assert.deepEqual(recordedSoak72hAudit, audit, "05-ledger-stock-invariants.json soak72hAudit mismatch against recomputed DB audit");
  return audit;
}

export function getCstHour(utcMs: number): number {
  return toCstDate(utcMs).getUTCHours();
}

function makeSoakItemSnapshot(): PackageItemSnapshot {
  return {
    skuCode: asSkuCode("TZ-SOAK-01"), skuName: "天真宝宝·仿真款", qty: 1, standardMin: 90, yarnBomSnapshot: [],
    materialCostFen: asFen(176), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510), weaverShipShareFen: asFen(300), saleType: "made_to_order",
  };
}

function makeRefundSeed(orderId: string, pkgId: string, txId: string, t0: number): { order: OrderDoc; payment: PaymentDoc; pkg: OrderPackageDoc } {
  return {
    order: {
      _id: asOrderId(orderId), channel: "mp_wechat", buyerUserId: asUserId("usr_soak_buyer"), receiverAddrId: asAddressId("addr_b_soak_1"),
      skuCode: asSkuCode("TZ-SOAK-01"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0), status: "paid", paidAt: t0, createdAt: t0, updatedAt: t0,
    },
    payment: {
      _id: paymentId(orderId), orderId: asOrderId(orderId), buyerUserId: asUserId("usr_soak_buyer"), mchId: "MCH_01",
      outTradeNo: `WXTZ_${orderId}`, wxTransactionId: txId, amountFen: asFen(5800), status: "paid", paidAt: t0,
    },
    pkg: {
      _id: asPackageId(pkgId), channel: "mp_wechat", poolTarget: "mp", orderIds: [asOrderId(orderId)], externalOrderIds: [orderId],
      buyerUserId: asUserId("usr_soak_buyer"), buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [makeSoakItemSnapshot()],
      totalMin: 90, status: "waiting_dispatch", isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: t0 + 10 * DAY_MS, version: 1, updatedAt: t0,
    },
  };
}

export async function seedSoakWorld(db: InMemoryDb, t0: number): Promise<void> {
  const item = makeSoakItemSnapshot();
  const yarn: YarnCatalogDoc = {
    _id: asYarnCode("YARN-SOAK-01"), name: "奶白4股棉", brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false,
    unitWeightG: 50, unitCostFen: asFen(400), supplierId: "SUP_SOAK_01", supplierSkuCode: "SOAK-4P-001", status: "active",
  };
  const pattern: PatternDoc = {
    _id: asPatternId("pat_soak_01"), skuCode: asSkuCode("TZ-SOAK-01"), version: 1,
    parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6 }] }], authorUserId: "usr_admin_soak", status: "approved", updatedAt: t0,
  };
  const style: StyleDoc = {
    _id: asSkuCode("TZ-SOAK-01"), name: "天真宝宝·仿真款", riskClass: "core", standardMin: 90, patternId: asPatternId("pat_soak_01"),
    yarnBom: [{ yarnCode: "YARN-SOAK-01", netWeightG: 20 }], wasteRateBp: 1000, extraAccessoryCostFen: asFen(0),
    materialCostFen: asFen(176), yarnPoolAccrualFen: asFen(510), craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300),
    ownerType: "platform", qcOwner: "reviewer_or_admin", royaltyFen: asFen(0), creatorQcFeeFen: asFen(0), trafficCommissionBp: 0, requiresEnrollment: false, status: "active",
  };
  const product: ProductDoc = {
    _id: asProductId("prod_soak_01"), skuCode: asSkuCode("TZ-SOAK-01"), saleType: "made_to_order", title: "天真宝宝·仿真款",
    coverFileIds: ["c1"], detailFileIds: ["d1"], priceFen: asFen(5800), buyerShipFeeFen: asFen(0), etaText: "3-5天", sortOrder: 1, isOnSale: true, updatedAt: t0,
  };
  const weaver1: UserDoc = {
    _id: asUserId("usr_w_soak_1"), roles: ["weaver"], weaverOpenid: "oid_w_soak_1", phone: "13800001001", nickname: "织女仿真1", realName: "林芳",
    weaverNo: "ZJ26101", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", pool: "mp", funnelStage: "approved", verifyLevel: "payee", tags: [],
    acceptingOrders: true, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {},
    consecutiveTimeouts: 0, shippingMode: "auto_pickup", defaultSendAddrId: asAddressId("addr_w_soak_1"), exitStatus: "active", createdAt: t0, updatedAt: t0,
  };
  const weaverMismatch: UserDoc = {
    ...weaver1, _id: asUserId(SOAK_EXPECTED_MISMATCH_USER_ID), weaverOpenid: "oid_w_mismatch", phone: "13800001002", nickname: "织女对账异常", weaverNo: "ZJ26102", acceptingOrders: false,
  };
  const buyer1: UserDoc = {
    _id: asUserId("usr_soak_buyer"), roles: ["buyer"], buyerOpenid: "oid_soak_buyer", phone: "13900001001", nickname: "买家仿真1",
    funnelStage: "none", verifyLevel: "phone", tags: [], acceptingOrders: false, acceptsTrial: false, restDays: [], dailyCapacityMin: 0,
    speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, shippingMode: "auto_pickup", createdAt: t0, updatedAt: t0,
  };
  const weaverAddr: AddressDoc = {
    _id: asAddressId("addr_w_soak_1"), ownerUserId: asUserId("usr_w_soak_1"), type: "weaver_send", contactName: "林芳", contactPhone: "13800001001",
    province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路88号", isDefault: true, createdAt: t0, updatedAt: t0,
  };
  const buyerAddr: AddressDoc = {
    _id: asAddressId("addr_b_soak_1"), ownerUserId: asUserId("usr_soak_buyer"), type: "buyer_recv", contactName: "陈买家", contactPhone: "13900001001",
    province: "浙江省", city: "杭州市", district: "拱墅区", detail: "湖墅南路10号", isDefault: true, createdAt: t0, updatedAt: t0,
  };
  const mismatchAccount: WeaverAccountDoc = {
    _id: weaverAccountId(SOAK_EXPECTED_MISMATCH_USER_ID), userId: asUserId(SOAK_EXPECTED_MISMATCH_USER_ID),
    yarnPoolBalanceFen: asFen(0), payableBalanceFen: asFen(SOAK_EXPECTED_MISMATCH_PAYABLE_FEN), depositFen: asFen(0), version: 1, updatedAt: t0,
  };
  const kdOrder: OrderDoc = {
    _id: asOrderId("ord_soak_kd"), channel: "mp_wechat", buyerUserId: asUserId("usr_soak_buyer"), receiverAddrId: asAddressId("addr_b_soak_1"),
    skuCode: asSkuCode("TZ-SOAK-01"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0), status: "paid", paidAt: t0, createdAt: t0, updatedAt: t0,
  };
  const kdPkg: OrderPackageDoc = {
    _id: asPackageId("pkg_soak_kd"), channel: "mp_wechat", poolTarget: "mp", orderIds: [asOrderId("ord_soak_kd")], externalOrderIds: ["ord_soak_kd"],
    buyerUserId: asUserId("usr_soak_buyer"), buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [item], totalMin: 90,
    status: "ready_to_ship", assignedWeaverId: asUserId("usr_w_soak_1"), isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: t0, version: 1, updatedAt: t0,
  };
  const kdShip: ShipmentDoc = {
    _id: shipmentId("pkg_soak_kd"), packageId: asPackageId("pkg_soak_kd"), fulfillMode: "kuaidi100_pickup",
    senderAddrId: asAddressId("addr_w_soak_1"), receiverAddrId: asAddressId("addr_b_soak_1"), pickupRetryCount: 0, status: "ready_to_ship", version: 1, updatedAt: t0,
  };
  const refFallback = makeRefundSeed("ord_soak_refund", "pkg_soak_refund", "wx_tx_soak_refund_1", t0);
  const refWebhook = makeRefundSeed("ord_soak_refund_wh", "pkg_soak_refund_wh", "wx_tx_soak_refund_wh_1", t0);
  const agedMhOrd: OrderDoc = {
    _id: asOrderId("ord_aged_mh"), channel: "douyin_online", externalOrderId: "6948000000000001001", buyerUserId: asUserId("usr_soak_buyer"),
    skuCode: asSkuCode("TZ-SOAK-01"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0), status: "paid", paidAt: t0, createdAt: t0, updatedAt: t0,
  };
  const agedMhPkg: OrderPackageDoc = {
    _id: asPackageId("pkg_aged_manual_hold"), channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
    orderIds: [asOrderId("ord_aged_mh")], externalOrderIds: ["6948000000000001001"], buyerProvince: "浙江省", buyerCity: "杭州市",
    itemsSnapshot: [item], totalMin: 90, status: "manual_hold", preHoldStatus: "waiting_dispatch", isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: t0, version: 1, updatedAt: t0,
  };
  const agedShipOrd: OrderDoc = {
    _id: asOrderId("ord_aged_shipped"), channel: "mp_wechat", buyerUserId: asUserId("usr_soak_buyer"), receiverAddrId: asAddressId("addr_b_soak_1"),
    skuCode: asSkuCode("TZ-SOAK-01"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0), status: "paid",
    paidAt: t0 - 11 * DAY_MS, createdAt: t0 - 11 * DAY_MS, updatedAt: t0 - 10 * DAY_MS,
  };
  const agedShipPkg: OrderPackageDoc = {
    _id: asPackageId("pkg_aged_shipped"), channel: "mp_wechat", poolTarget: "mp", orderIds: [asOrderId("ord_aged_shipped")], externalOrderIds: ["ord_aged_shipped"],
    buyerUserId: asUserId("usr_soak_buyer"), buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [item], totalMin: 90,
    status: "shipped", assignedWeaverId: asUserId("usr_w_soak_1"), isReadyStockReuse: false, attemptCount: 1, reviewMode: "required",
    dispatchableAt: t0 - 11 * DAY_MS, shippedAt: t0 - 10 * DAY_MS, version: 1, updatedAt: t0 - 10 * DAY_MS,
  };
  const agedShip: ShipmentDoc = {
    _id: shipmentId("pkg_aged_shipped"), packageId: asPackageId("pkg_aged_shipped"), fulfillMode: "weaver_self_ship",
    carrierCode: "yunda", trackingNo: asTrackingNo("YD777000111222"), pickupRetryCount: 0, status: "in_transit", pickedUpAt: t0 - 10 * DAY_MS, version: 1, updatedAt: t0 - 10 * DAY_MS,
  };
  const agedPrOrd: OrderDoc = {
    _id: asOrderId("ord_aged_pr"), channel: "douyin_online", externalOrderId: "6948000000000001002", buyerUserId: asUserId("usr_soak_buyer"),
    skuCode: asSkuCode("TZ-SOAK-01"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0), status: "paid", paidAt: t0, createdAt: t0, updatedAt: t0,
  };
  const agedPrPkg: OrderPackageDoc = {
    _id: asPackageId("pkg_aged_pending_review"), channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
    orderIds: [asOrderId("ord_aged_pr")], externalOrderIds: ["6948000000000001002"], buyerProvince: "浙江省", buyerCity: "杭州市",
    itemsSnapshot: [item], totalMin: 90, status: "waiting_dispatch", aftersaleState: "pending_review", aftersaleRequestedAt: t0,
    isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: t0, version: 1, updatedAt: t0,
  };

  await db.put(COLLECTIONS.YARN_CATALOG, yarn);
  await db.put(COLLECTIONS.PATTERNS, pattern);
  await db.put(COLLECTIONS.STYLES, style);
  await db.put(COLLECTIONS.PRODUCTS, product);
  await db.put(COLLECTIONS.USERS, weaver1);
  await db.put(COLLECTIONS.USERS, weaverMismatch);
  await db.put(COLLECTIONS.USERS, buyer1);
  await db.put(COLLECTIONS.ADDRESSES, weaverAddr);
  await db.put(COLLECTIONS.ADDRESSES, buyerAddr);
  await db.put(COLLECTIONS.WEAVER_ACCOUNTS, mismatchAccount);
  await db.transaction(async (tx) => {
    if (!(await tx.insert(COLLECTIONS.ORDERS, kdOrder)).inserted) throw new Error(`Failed to insert ${kdOrder._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, kdPkg)).inserted) throw new Error(`Failed to insert ${kdPkg._id}`);
    if (!(await tx.insert(COLLECTIONS.SHIPMENTS, kdShip)).inserted) throw new Error(`Failed to insert ${kdShip._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDERS, refFallback.order)).inserted) throw new Error(`Failed to insert ${refFallback.order._id}`);
    if (!(await tx.insert(COLLECTIONS.PAYMENTS, refFallback.payment)).inserted) throw new Error(`Failed to insert ${refFallback.payment._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, refFallback.pkg)).inserted) throw new Error(`Failed to insert ${refFallback.pkg._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDERS, refWebhook.order)).inserted) throw new Error(`Failed to insert ${refWebhook.order._id}`);
    if (!(await tx.insert(COLLECTIONS.PAYMENTS, refWebhook.payment)).inserted) throw new Error(`Failed to insert ${refWebhook.payment._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, refWebhook.pkg)).inserted) throw new Error(`Failed to insert ${refWebhook.pkg._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDERS, agedMhOrd)).inserted) throw new Error(`Failed to insert ${agedMhOrd._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, agedMhPkg)).inserted) throw new Error(`Failed to insert ${agedMhPkg._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDERS, agedShipOrd)).inserted) throw new Error(`Failed to insert ${agedShipOrd._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, agedShipPkg)).inserted) throw new Error(`Failed to insert ${agedShipPkg._id}`);
    if (!(await tx.insert(COLLECTIONS.SHIPMENTS, agedShip)).inserted) throw new Error(`Failed to insert ${agedShip._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDERS, agedPrOrd)).inserted) throw new Error(`Failed to insert ${agedPrOrd._id}`);
    if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, agedPrPkg)).inserted) throw new Error(`Failed to insert ${agedPrPkg._id}`);
  });
}
