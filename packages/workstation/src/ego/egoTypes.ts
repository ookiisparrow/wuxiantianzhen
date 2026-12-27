import {
  DOUDIAN_ORIGIN,
  classifyWorkstationFault,
  evaluateFourDispatchGates,
  hasSyntheticChildSuffix,
  isCancelledShippedWaybillText,
  normalizeCarrierCode,
  stripSyntheticChildSuffix,
  validateDoubleSnapshotEqual,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianListingDraftSpec,
  type DoudianListingReadback,
  type DoudianOutboundOrderId,
  type DoudianShopProfile,
  type EnvStage,
  type ExpectedSenderAddress,
  type FrontierPushEvent,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { BrowserLockToken, BrowserSession } from "../browserSession.ts";
import { isRecord } from "../fsUtils.ts";
import type { Outcome } from "../outcome.ts";
import {
  processRpcBookingResult,
  type CancelPickupOutcomeValue,
  type DispatchBookingOutcomeValue,
  type StockWriteOutcomeValue,
} from "./bookingOutcome.ts";
import { extractCaptureItemTimeBoundsShared, parseDoudianTimestampToSecShared } from "./inPageSnippets.ts";
import type { OutboundRateBudgetConfig, RiskForensicsStore } from "./riskForensics.ts";

export const DEFAULT_DOUDIAN_ORIGIN = DOUDIAN_ORIGIN;
export const EGO_SIDECAR_SESSIONS_EXPR = "globalThis.__wxtzSessions";
const SKU_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const MOBILE_NUMBER_RE = /^1[3-9]\d{9}$/;
const EPOCH_MS_RE = /^1[6-9]\d{11}$/;
const TRACKING_VALUE_RE = /^(?:SF|JT|YT|ZT|YD|JD[A-Z]{0,2}|STO|EMS|DPK)?\d{10,18}$/i;
const TRACKING_KEY_RE = /^(?:track_?nos?|tracking_?nos?|waybill_?nos?|waybill_?codes?|logistics_?codes?|logistics_?nos?|mail_?nos?|express_?nos?)$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/;

export function matchesExactSkuToken(text: string, skuCode: string): boolean {
  const cleanSku = String(skuCode ?? "").trim().toUpperCase();
  if (!cleanSku) return false;
  return new RegExp(`(?<![A-Z0-9_-])${cleanSku.replace(SKU_ESCAPE_RE, "\\$&")}(?![A-Z0-9_-])`).test(String(text ?? "").toUpperCase());
}

export function harvestTrackingNumbersFromJson(val: unknown, targetOrderIds: readonly string[] = []): string[] {
  const targetSet = new Set(targetOrderIds.map((s) => String(s).trim()).filter(Boolean));
  const out = new Set<string>();
  const walk = (node: unknown, depth: number, fromKey: boolean): void => {
    if (!node || depth > 6) return;
    if (typeof node === "string") {
      if (!fromKey) return;
      const clean = node.trim();
      if (TRACKING_VALUE_RE.test(clean) && !MOBILE_NUMBER_RE.test(clean) && !EPOCH_MS_RE.test(clean) && !targetSet.has(clean)) out.add(clean);
      return;
    }
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1, fromKey && typeof item === "string"); return; }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (TRACKING_KEY_RE.test(k)) walk(v, depth + 1, true);
        else if (v && typeof v === "object") walk(v, depth + 1, false);
      }
    }
  };
  walk(val, 0, false);
  return [...out];
}

export function verifyOnlinePostSnapshotsBeforeSubmit(
  input: DispatchGroupExecutionInput,
  firstSnapshot: DispatchPageSnapshot,
  secondSnapshot: DispatchPageSnapshot,
): { passed: boolean; reason?: string } {
  const evalSnap = (snap: DispatchPageSnapshot) => evaluateFourDispatchGates({
    targetOrderIds: input.targetOrderIds, selectedOrderIds: snap.selectedOrderIds, weaverNo: input.weaverNo,
    matchedAddressOptions: snap.matchedAddressOptions, duplicateAddressDetected: snap.duplicateAddressDetected,
    verifiedUniqueCount: snap.verifiedUniqueAddressCount, selectedAddressText: snap.selectedAddressText,
    ...(input.expectedSenderAddress ? { expectedSenderAddress: input.expectedSenderAddress } : {}),
    selectedCarrierText: snap.selectedCarrierText, primaryCarrier: input.primaryCarrier, fallbackCarrier: input.fallbackCarrier,
    blockedCarriers: input.blockedCarriers, excludedCarriers: input.excludedCarriers,
    ...(snap.unavailableCarriers?.length ? { unavailableCarriers: snap.unavailableCarriers } : {}),
    preferJdUrgentRelay: input.preferJdUrgentRelay,
    estimatedFreightFen: snap.estimatedFreightFen, perPackageFreightFen: snap.perPackageFreightFen, maxFreightFen: input.maxFreightFen,
    blockingAlerts: snap.blockingAlerts, knownRefundedOrderIds: input.knownRefundedOrderIds, rowRefundedOrderIds: snap.rowRefundedOrderIds,
    ...(input.parentOrderIdByTarget ? { parentOrderIdByTarget: input.parentOrderIdByTarget } : {}),
  });
  const gate1 = evalSnap(firstSnapshot);
  if (!gate1.allGreen) {
    const failed = gate1.gates.find((g) => !g.passed);
    return { passed: false, reason: failed ? `${failed.label}：${failed.detail}` : "首次快照未通过 5 重安全锁" };
  }
  const gate2 = evalSnap(secondSnapshot);
  if (!gate2.allGreen) {
    const failed = gate2.gates.find((g) => !g.passed);
    return { passed: false, reason: failed ? `${failed.label}：${failed.detail}` : "二次快照未通过 5 重安全锁" };
  }
  const dbl = validateDoubleSnapshotEqual(gate1, gate2);
  return dbl.valid ? { passed: true } : { passed: false, reason: dbl.reason };
}

export const filterActiveShippedWaybillTexts = (rows: readonly string[]): string[] => rows.filter((t) => !isCancelledShippedWaybillText(t));
export const parseDoudianTimestampToSec = (v: unknown): number | null => parseDoudianTimestampToSecShared(v);
export const extractCaptureItemTimeBounds = (body: unknown, kind?: string) => extractCaptureItemTimeBoundsShared(body, kind);
export const isBrowserNetworkHangError = (err: unknown): boolean => {
  const { code } = classifyWorkstationFault(err);
  switch (code) {
    case "CDP_BROWSER_DISCONNECTED":
    case "CDP_EVAL_TIMEOUT":
      return true;
    case "DOUDIAN_AUTH_EXPIRED":
    case "DOUDIAN_RISK_CHALLENGE":
    case "DOUDIAN_RATE_LIMITED":
    case "CLOUD_AUTH_EXPIRED":
    case "WRITE_FIREWALL_BLOCKED":
    case "WORKSTATION_BUSY":
    case "ABORTED":
    case "BIZ_VALIDATION":
    case "TRANSIENT_OR_UNKNOWN":
      return false;
    default: {
      const _exhaustive: never = code;
      return _exhaustive;
    }
  }
};

export function resolveAllowedDoudianOrigin(raw?: string): string {
  const clean = String(raw ?? "").trim().replace(/\/+$/, "");
  if (process.env.WXTZ_SIM_ONLY === "1") {
    if (!clean || !LOOPBACK_ORIGIN_RE.test(clean)) {
      throw new Error("WXTZ_SIM_ONLY=1 仿真隔离模式禁止回退生产抖店域名，必须显式配置本机回环地址 WXTZ_DOUDIAN_ORIGIN（当前值：" + (clean || "<未设置>") + "）");
    }
    return clean;
  }
  if (!clean || clean === DEFAULT_DOUDIAN_ORIGIN) return DEFAULT_DOUDIAN_ORIGIN;
  if (LOOPBACK_ORIGIN_RE.test(clean)) return clean;
  throw new Error(`不允许的抖店来源地址（仅允许官方域名或本机回环仿真地址）：${clean}`);
}

export function extractDomWaybillsFromCdpAndRows(params: {
  targetOrderIds: readonly string[];
  parentOrderIdByTarget?: Record<string, string>;
  cdpJsonBodies?: readonly unknown[];
  scrapedRows?: ReadonlyArray<{ orderIds: readonly string[]; trackingNos: readonly string[]; carrierCode?: string }>;
  scrapedTrackingNos?: readonly string[];
  fallbackCarrierCode?: string;
}): {
  capturedTrackingNos: string[];
  capturedWaybills: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string }>;
  failedOrderIds?: string[];
} {
  const cleanTargets = params.targetOrderIds.map((s) => String(s).trim()).filter(Boolean);
  const targetSet = new Set(cleanTargets);
  const defaultCarrier = normalizeCarrierCode(params.fallbackCarrierCode);
  const shopOrderToTargetIds: Record<string, string[]> = {};
  const addParentLink = (parentId: string, tid: string) => {
    const p = parentId.trim();
    if (!p) return;
    const arr = shopOrderToTargetIds[p] ?? [];
    if (!arr.includes(tid)) arr.push(tid);
    shopOrderToTargetIds[p] = arr;
  };
  for (const tid of cleanTargets) {
    const mapped = String(params.parentOrderIdByTarget?.[tid] ?? "").trim();
    if (mapped && mapped !== tid) addParentLink(mapped, tid);
    if (hasSyntheticChildSuffix(tid)) addParentLink(stripSyntheticChildSuffix(tid), tid);
  }
  const trackNos = new Set<string>();
  const waybillByOrderId = new Map<string, { trackingNo: string; carrierCode?: string }>();
  const failedIdSet = new Set<string>();
  const recordWaybill = (oid: string, tn: string, carrier?: string, overwrite = true) => {
    const cleanTn = tn.trim();
    if (!cleanTn || !TRACKING_VALUE_RE.test(cleanTn) || MOBILE_NUMBER_RE.test(cleanTn) || EPOCH_MS_RE.test(cleanTn) || targetSet.has(cleanTn)) return;
    if (!overwrite && waybillByOrderId.has(oid)) return;
    const effCarrier = normalizeCarrierCode(carrier) ?? waybillByOrderId.get(oid)?.carrierCode ?? defaultCarrier;
    waybillByOrderId.set(oid, { trackingNo: cleanTn, ...(effCarrier ? { carrierCode: effCarrier } : {}) });
    trackNos.add(cleanTn);
  };
  const bookBodies: Record<string, unknown>[] = [];
  const verifyBodies: Record<string, unknown>[] = [];
  for (const body of params.cdpJsonBodies ?? []) {
    if (!isRecord(body)) continue;
    if (Array.isArray(body.data)) {
      const looksLikeSearchList = body.data.some((x) => isRecord(x) && ("product_item" in x || "order_status_info" in x) && !("tracking_no" in x || "track_no" in x || "online_send_track_status" in x));
      if (!looksLikeSearchList) verifyBodies.push(body);
    } else {
      bookBodies.push(body);
    }
  }
  for (const body of bookBodies) {
    const parsed = processRpcBookingResult(cleanTargets, shopOrderToTargetIds, { ok: true, body }, undefined, defaultCarrier);
    for (const w of parsed.capturedWaybills) recordWaybill(w.externalOrderId, w.trackingNo, w.carrierCode, true);
    for (const tn of parsed.capturedTrackingNos) trackNos.add(tn);
    for (const fid of parsed.failedOrderIds ?? []) failedIdSet.add(fid);
  }
  for (const body of verifyBodies) {
    const parsed = processRpcBookingResult(cleanTargets, shopOrderToTargetIds, { ok: true, body: {} }, { ok: true, body }, defaultCarrier);
    for (const w of parsed.capturedWaybills) recordWaybill(w.externalOrderId, w.trackingNo, w.carrierCode, false);
    for (const tn of parsed.capturedTrackingNos) trackNos.add(tn);
    for (const fid of parsed.failedOrderIds ?? []) failedIdSet.add(fid);
  }
  for (const row of params.scrapedRows ?? []) {
    const validTracks = (row.trackingNos ?? [])
      .map((s) => String(s ?? "").trim())
      .filter((t) => Boolean(t) && TRACKING_VALUE_RE.test(t) && !MOBILE_NUMBER_RE.test(t) && !EPOCH_MS_RE.test(t) && !targetSet.has(t));
    if (validTracks.length === 0) continue;
    const primaryTrack = validTracks[0]!;
    for (const t of validTracks) trackNos.add(t);
    const rowIds = (row.orderIds ?? []).map((s) => String(s ?? "").trim()).filter(Boolean);
    const directHits = rowIds.filter((id) => targetSet.has(id));
    const matchedTargets = directHits.length > 0
      ? directHits
      : [...new Set(rowIds.flatMap((id) => shopOrderToTargetIds[id] ?? shopOrderToTargetIds[stripSyntheticChildSuffix(id)] ?? []))];
    for (const tid of matchedTargets) {
      if (!waybillByOrderId.has(tid)) recordWaybill(tid, primaryTrack, row.carrierCode);
    }
  }
  for (const tn of params.scrapedTrackingNos ?? []) {
    const cleanTn = String(tn ?? "").trim();
    if (cleanTn && TRACKING_VALUE_RE.test(cleanTn) && !MOBILE_NUMBER_RE.test(cleanTn) && !EPOCH_MS_RE.test(cleanTn) && !targetSet.has(cleanTn)) {
      trackNos.add(cleanTn);
    }
  }
  return {
    capturedTrackingNos: [...trackNos],
    capturedWaybills: [...waybillByOrderId.entries()].map(([externalOrderId, v]) => ({
      externalOrderId,
      trackingNo: v.trackingNo,
      ...(v.carrierCode ? { carrierCode: v.carrierCode } : {}),
    })),
    ...(failedIdSet.size > 0 ? { failedOrderIds: [...failedIdSet] } : {}),
  };
}

export interface CapturedJsonResponse { url: string; status: number; headers?: Record<string, string>; body: unknown; }
export type CaptureStopReason = "completed" | "watermark_reached" | "max_pages_reached" | "next_button_missing" | "empty_page";
export type DirectFetchEndpointKind = "goodsList" | "orderList" | "aftersaleList" | "parcelCenter" | "addressList" | "shippingBill";
export interface PassiveCaptureResult {
  pageUrl: string; finalUrl: string; authRedirected: boolean; captchaDetected: boolean;
  captureMethod?: "direct_fetch" | "passive_cdp"; responses: CapturedJsonResponse[];
  pagesCaptured?: number; truncated?: boolean; stopReason?: CaptureStopReason;
  pageSizeObserved?: number; totalReported?: number; newestItemEpochSec?: number;
  oldestItemEpochSec?: number; overflowSuggestedCsv?: boolean;
}
export interface CloneListingExecutionResult {
  ok: boolean; mode: "SaveDraft" | "ReadyForHumanPublish" | "SubmittedForReview"; productId?: string;
  readback: DoudianListingReadback; checkPassed: boolean; checkMessages: string[];
  warnings?: string[]; screenshotPath?: string; error?: string; ariaSnapshot?: string;
}
export interface StockDrawerExecutionResult {
  ok: boolean; skuCode: string; productId?: string; previousStock?: number; readbackStock?: number;
  error?: string; ariaSnapshot?: string;
  outcome?: Outcome<StockWriteOutcomeValue>;
}
export interface DispatchGroupExecutionInput {
  weaverId: string; weaverNo: string; doudianAddressAlias: string; targetOrderIds: readonly DoudianOutboundOrderId[];
  outboundOrderIds?: readonly DoudianOutboundOrderId[]; parentOrderIdByTarget?: Record<string, string>;
  expectedSenderAddress?: ExpectedSenderAddress;
  primaryCarrier: string; fallbackCarrier: string; blockedCarriers?: string[]; excludedCarriers?: string[];
  preferJdUrgentRelay?: boolean; maxFreightFen: number; knownRefundedOrderIds: string[];
  mode: "assist_fill" | "confirm_once" | "full_auto"; dryRunReset?: boolean; reuseCurrentPage?: boolean; preferDirectRpc?: boolean;
}
export interface DispatchPageSnapshot {
  selectedOrderIds: string[]; matchedAddressOptions: string[]; duplicateAddressDetected?: boolean;
  verifiedUniqueAddressCount?: number; selectedAddressText: string; selectedCarrierText: string;
  unavailableCarriers?: string[];
  estimatedFreightFen: number | null; perPackageFreightFen?: number[]; blockingAlerts: string[]; rowRefundedOrderIds: string[];
}
export interface DispatchGroupExecutionResult {
  ok: boolean; firstSnapshot: DispatchPageSnapshot; secondSnapshot?: DispatchPageSnapshot;
  submitted: boolean; ambiguous?: boolean; awaitingHumanConfirm?: boolean;
  authRedirected?: boolean; captchaDetected?: boolean;
  capturedTrackingNos: string[];
  capturedWaybills?: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string }>;
  failedOrderIds?: string[];
  steps?: string[]; resetDone?: boolean; error?: string;
  outcome?: Outcome<DispatchBookingOutcomeValue>;
}
export interface BrowserRecoveryResult { recovered: boolean; stage: "network_service" | "app_restart" | "skipped"; detail: string; }
export interface CancelPickupExecutionResult {
  outcome: "cancelled" | "already_picked_up" | "cancel_failed";
  trackingNo?: string;
  detail: string;
  writeOutcome?: Outcome<CancelPickupOutcomeValue>;
}
export interface OnlinePostDomProbeResult {
  ok: boolean; finalUrl: string; authRedirected: boolean; captchaDetected: boolean;
  foundSelectors: string[]; missingSelectors: string[]; visibleRowCount: number; error?: string;
}
export interface AddressPrefillExecutionInput {
  alias: string; contactPhone: string; province: string; city: string; district: string;
  detail: string; smartFillLine: string; dryRunCloseModal?: boolean;
}
export interface AddressPrefillExecutionResult {
  ok: boolean; readyForSmsInput: boolean;
  readback?: { alias: string; contactPhone: string; detail: string; aftersaleRemark: string; hasSmsCodeInput: boolean; smartFillClicked: boolean };
  error?: string; ariaSnapshot?: string;
}

export interface DeltaProbeOptions { forceRevalidateAuth?: boolean; }

export interface EgoBrowserTransport {
  capturePassiveJson(params: {
    pageUrl: string; urlPatterns: readonly string[]; waitMs?: number; paginate?: boolean; maxPages?: number;
    noAutoRecover?: boolean; preferMaxPageSize?: boolean; pageSizeTarget?: number; stopBeforeEpochSec?: number;
    minPagesBeforeWatermarkStop?: number; directFetchKind?: DirectFetchEndpointKind; packageState?: string;
    searchOrderIds?: readonly string[]; applyTimeStartSec?: number;
  }): Promise<PassiveCaptureResult>;
  runDeltaProbe?(opts?: DeltaProbeOptions): Promise<DoudianDeltaProbeSnapshot>;
  captureMultiplexedSweep?(params: { lookbackDays?: number; parcelSignedLookbackDays?: number }): Promise<{
    authRedirected: boolean; captchaDetected: boolean; durationMs: number;
    goods: PassiveCaptureResult; orders: PassiveCaptureResult; aftersales: PassiveCaptureResult;
    parcels: PassiveCaptureResult; addresses: PassiveCaptureResult; bills: PassiveCaptureResult;
  }>;
  queryAftersalesByOrderIds?(orderIds: readonly DoudianOutboundOrderId[]): Promise<PassiveCaptureResult>;
  fetchProductSkuPreview?(productId: string): Promise<{
    ok: boolean; productId: string; body?: unknown; authRedirected?: boolean; captchaDetected?: boolean; error?: string;
  }>;
  executeDirectStockUpdate?(params: {
    productId: string; skuId: string; skuCode: string; specDetailIds: string;
    stepStockNum: number; currentStock: number; targetStock: number; reqToken: string;
    lockToken: BrowserLockToken;
  }): Promise<StockDrawerExecutionResult>;
  drainFrontierEvents?(): Promise<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[]; authRedirected?: boolean }>;
  triggerExportReport?(params: { reportKind: DoudianExportReportKind; startSec: number; endSec: number; saveDir: string; resumeTaskId?: string; lockToken: BrowserLockToken }): Promise<DoudianExportTriggerResult>;
  executeCloneListing(params: {
    cloneUrl: string; spec: DoudianListingDraftSpec; locators: DoudianLocatorsConfig["writers"]["productClone"];
    screenshotPath?: string; verifySelectorOnly?: { fieldKey: string; candidateSelector: string }; lockToken: BrowserLockToken;
  }): Promise<CloneListingExecutionResult>;
  executeStockDrawerUpdate(params: {
    skuCode: string; productId?: string; targetStock: number; locators: DoudianLocatorsConfig["writers"]["stockDrawer"];
    lockToken: BrowserLockToken;
  }): Promise<StockDrawerExecutionResult>;
  readonly supportsPipelinedSubmitHook?: boolean;
  executeOnlinePostGroup(params: {
    input: DispatchGroupExecutionInput; locators: DoudianLocatorsConfig["writers"]["onlinePost"];
    beforeSubmitClick?: () => Promise<void>; shouldAbort?: () => boolean;
    lockToken: BrowserLockToken;
  }): Promise<DispatchGroupExecutionResult>;
  executeAddressModalPrefill(params: {
    input: AddressPrefillExecutionInput; locators: DoudianLocatorsConfig["writers"]["addressModal"]; lockToken: BrowserLockToken;
  }): Promise<AddressPrefillExecutionResult>;
  probeOnlinePostDom?(params: { locators: DoudianLocatorsConfig["writers"]["onlinePost"] }): Promise<OnlinePostDomProbeResult>;
  recoverBrowserNetwork?(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult>;
  cancelOnlinePostPickup?(params: {
    externalOrderId: DoudianOutboundOrderId; trackingNo?: string; weaverNo?: string; locators: DoudianLocatorsConfig["writers"]["onlinePost"];
    lockToken: BrowserLockToken;
  }): Promise<CancelPickupExecutionResult>;
  close?(): Promise<void>;
}

export interface EgoScriptClockOptions {
  now?: () => number;
  tickMs?: number;
  sleepJumpThresholdMs?: number;
  postWakeGraceMs?: number;
  wakeRetryDelayMs?: number;
}

export interface TransportForensicsPayload {
  flightLog?: Array<Record<string, unknown>>; rateDelta?: { timestamps?: number[]; heavyTimestamps?: number[] };
  triggerPath?: string; pageUrl?: string; verifyType?: string; screenshotPath?: string;
}

export interface EgoCliTransportOptions {
  egoBinPath?: string; spaceName?: string; keepSpaceOpen?: boolean; persistentSession?: boolean;
  doudianOrigin?: string; forensics?: RiskForensicsStore; incidentsDir?: string | null;
  browserSession?: BrowserSession;
  getCloudEndpointUrl?: () => string; getSourceCloudEndpointUrl?: () => string | undefined;
  getCloudEnvStage?: () => EnvStage | undefined; getSourceEnvStage?: () => EnvStage | undefined;
  getLogicalShopId?: () => string | undefined;
  getShopProfiles?: () => Readonly<Record<string, DoudianShopProfile>> | undefined;
  getShopBindings?: () => Readonly<Record<string, string>> | undefined;
  getObservedShopId?: () => string | undefined;
  getPendingCancelWeaverNo?: () => string | undefined;
  shouldAbort?: () => boolean;
  rateBudget?: Partial<OutboundRateBudgetConfig>;
  clock?: EgoScriptClockOptions;
}

export class AbortedBeforeSubmitError extends Error {
  readonly faultCode = "ABORTED" as const;

  constructor(message = "ABORTED_BEFORE_SUBMIT: 收到停止指令，Phase 3 下单前已中止") {
    super(message);
    this.name = "AbortedBeforeSubmitError";
  }
}

export class SystemSleepInterruptError extends Error {
  constructor(timeoutMs: number) {
    super(`SYSTEM_SLEEP_INTERRUPTED: 系统休眠唤醒中断，ego-browser 脚本未完成 (${timeoutMs}ms)`);
    this.name = "SystemSleepInterruptError";
  }
}
