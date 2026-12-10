import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateFourDispatchGates,
  isCancelledShippedWaybillText,
  validateDoubleSnapshotEqual,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianListingDraftSpec,
  type DoudianListingReadback,
  type FrontierPushEvent,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "./ariaHealer.ts";
import { buildExportTriggerScriptSnippet, classifyExportVerifyGate } from "./ego/exportCenterDriver.ts";
import { buildFrontierInstallAndDrainSnippet, classifyFrontierPayload } from "./ego/frontierListener.ts";
import {
  assertLiveDoudianWriteAllowed,
  DEFAULT_OUTBOUND_RATE_BUDGET,
  DoudianOutboundLimiter,
  type DoudianOutboundWriteAction,
  type OutboundRateBudgetConfig,
  type RiskForensicsStore,
} from "./ego/riskForensics.ts";
import { buildInPageRiskFetchSnippet, classifyDoudianApiRisk, type InPageRiskFetchOptions } from "./ego/riskGuard.ts";

export {
  buildExportTriggerScriptSnippet,
  buildFrontierInstallAndDrainSnippet,
  buildInPageRiskFetchSnippet,
  classifyDoudianApiRisk,
  classifyExportVerifyGate,
  classifyFrontierPayload,
};

const SKU_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const MOBILE_NUMBER_RE = /^1[3-9]\d{9}$/;
const EPOCH_MS_RE = /^1[6-9]\d{11}$/;
const TRACKING_VALUE_RE = /^(?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\d{10,18}$/i;
const TRACKING_KEY_RE =
  /^(?:track_?nos?|tracking_?nos?|waybill_?nos?|waybill_?codes?|logistics_?codes?|logistics_?nos?|mail_?nos?|express_?nos?)$/i;

/** F-01: Exact SKU token boundary matcher so `"TZ-MOMO-01"` never matches `"TZ-MOMO-01-CUST"`. */
export function matchesExactSkuToken(text: string, skuCode: string): boolean {
  const cleanSku = String(skuCode ?? "").trim().toUpperCase();
  if (!cleanSku) return false;
  const esc = cleanSku.replace(SKU_ESCAPE_RE, "\\$&");
  return new RegExp(`(?<![A-Z0-9_-])${esc}(?![A-Z0-9_-])`).test(String(text ?? "").toUpperCase());
}

/** S-10: Extracts tracking numbers strictly from known waybill/tracking response keys — never from arbitrary numeric/timestamp arrays. */
export function harvestTrackingNumbersFromJson(val: unknown, targetOrderIds: readonly string[] = []): string[] {
  const targetSet = new Set(targetOrderIds.map((s) => String(s).trim()).filter(Boolean));
  const out = new Set<string>();
  const walk = (node: unknown, depth: number, fromTrackingKey: boolean): void => {
    if (!node || depth > 6) return;
    if (typeof node === "string") {
      if (!fromTrackingKey) return;
      const clean = node.trim();
      if (
        TRACKING_VALUE_RE.test(clean) &&
        !MOBILE_NUMBER_RE.test(clean) &&
        !EPOCH_MS_RE.test(clean) &&
        !targetSet.has(clean)
      ) {
        out.add(clean);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1, fromTrackingKey && typeof item === "string");
      }
      return;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        const isTrackKey = TRACKING_KEY_RE.test(k);
        if (isTrackKey) {
          walk(v, depth + 1, true);
        } else if (v && typeof v === "object") {
          walk(v, depth + 1, false);
        }
      }
    }
  };
  walk(val, 0, false);
  return [...out];
}

/** S-07: Canonical Node-side 5-gate + double-snapshot verification using `@wxtz/shared` before clicking submit. */
export function verifyOnlinePostSnapshotsBeforeSubmit(
  input: DispatchGroupExecutionInput,
  firstSnapshot: DispatchPageSnapshot,
  secondSnapshot: DispatchPageSnapshot,
): { passed: boolean; reason?: string } {
  const evalSnap = (snap: DispatchPageSnapshot) =>
    evaluateFourDispatchGates({
      targetOrderIds: input.targetOrderIds,
      selectedOrderIds: snap.selectedOrderIds,
      weaverNo: input.weaverNo,
      matchedAddressOptions: snap.matchedAddressOptions,
      duplicateAddressDetected: snap.duplicateAddressDetected,
      verifiedUniqueCount: snap.verifiedUniqueAddressCount,
      selectedAddressText: snap.selectedAddressText,
      selectedCarrierText: snap.selectedCarrierText,
      primaryCarrier: input.primaryCarrier,
      fallbackCarrier: input.fallbackCarrier,
      blockedCarriers: input.blockedCarriers,
      excludedCarriers: input.excludedCarriers,
      preferJdUrgentRelay: input.preferJdUrgentRelay,
      estimatedFreightFen: snap.estimatedFreightFen,
      perPackageFreightFen: snap.perPackageFreightFen,
      maxFreightFen: input.maxFreightFen,
      blockingAlerts: snap.blockingAlerts,
      knownRefundedOrderIds: input.knownRefundedOrderIds,
      rowRefundedOrderIds: snap.rowRefundedOrderIds,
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
  if (!dbl.valid) return { passed: false, reason: dbl.reason };
  return { passed: true };
}

/** S-10: Strict post-cancel state verifier preventing loading-skeleton false positives. */
export function evaluateCancelPickupAfterState(obs: {
  afterRowText?: string;
  pageCancelledText?: boolean;
  isLoading: boolean;
  hasExplicitEmptyState: boolean;
  renderedRowCount: number;
}): { outcome: "cancelled" | "already_picked_up" | "cancel_failed"; detail: string } {
  const rowTxt = String(obs.afterRowText ?? "").trim();
  if (obs.pageCancelledText || (rowTxt && /已取消|取消成功|取消寄件成功/.test(rowTxt))) {
    return { outcome: "cancelled", detail: "已在抖店「已寄件」确认取消预约快递单" };
  }
  if (rowTxt && /已揽收|运输中|派送中|派件中|已签收|已发出/.test(rowTxt)) {
    return { outcome: "already_picked_up", detail: "取消时发现快递已被揽收，自动升格在途拦截" };
  }
  if (!rowTxt) {
    if (obs.isLoading) {
      return { outcome: "cancel_failed", detail: "取消后列表仍在加载骨架/转圈，无法确认取消结果，请人工核对" };
    }
    if (obs.hasExplicitEmptyState || obs.renderedRowCount > 0) {
      return { outcome: "cancelled", detail: "抖店「已寄件」列表已加载完成且目标单已移出，确认取消成功" };
    }
    return { outcome: "cancel_failed", detail: "取消后列表既无明确空态也无已渲染行，无法确认取消结果，请人工核对" };
  }
  return { outcome: "cancel_failed", detail: "点击取消寄件后状态未变为已取消，请人工核对" };
}

export function filterActiveShippedWaybillTexts(rows: readonly string[]): string[] {
  return rows.filter((t) => !isCancelledShippedWaybillText(t));
}

export interface CapturedJsonResponse {
  url: string;
  status: number;
  body: unknown;
}

export type CaptureStopReason =
  | "completed"
  | "watermark_reached"
  | "max_pages_reached"
  | "next_button_missing"
  | "empty_page";

export type DirectFetchEndpointKind =
  | "goodsList"
  | "orderList"
  | "aftersaleList"
  | "parcelCenter"
  | "addressList"
  | "shippingBill";

export interface PassiveCaptureResult {
  pageUrl: string;
  finalUrl: string;
  authRedirected: boolean;
  captchaDetected: boolean;
  captureMethod?: "direct_fetch" | "passive_cdp";
  responses: CapturedJsonResponse[];
  pagesCaptured?: number;
  truncated?: boolean;
  stopReason?: CaptureStopReason;
  pageSizeObserved?: number;
  totalReported?: number;
  newestItemEpochSec?: number;
  oldestItemEpochSec?: number;
  overflowSuggestedCsv?: boolean;
}

/**
 * Pure parser normalizing Doudian epoch timestamps (seconds or milliseconds) AND CST formatted date strings
 * (`"YYYY-MM-DD HH:mm:ss"`, `"YYYY/MM/DD HH:mm:ss"`, `"YYYY-MM-DD"`, or explicit ISO timezone) into whole UTC seconds.
 */
export function parseDoudianTimestampToSec(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return null;
    return v >= 1e12 ? Math.floor(v / 1000) : Math.floor(v);
  }
  const raw = String(v).trim();
  if (!raw || raw === "-" || raw === "--") return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n >= 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  }
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(raw);
  if (!m) return null;
  const mo = Number.parseInt(m[2]!, 10);
  const day = Number.parseInt(m[3]!, 10);
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const pad2 = (val: string | number) => String(val).padStart(2, "0");
  const ms = Date.parse(
    `${m[1]}-${pad2(mo)}-${pad2(day)}T${pad2(m[4] ?? "00")}:${pad2(m[5] ?? "00")}:${pad2(m[6] ?? "00")}+08:00`,
  );
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

/** Extracts total count and monotonic item timestamp bounds (UTC seconds) from a passive Doudian list response. */
export function extractCaptureItemTimeBounds(body: unknown): {
  total: number;
  count: number;
  parsedCount: number;
  minSec: number | null;
  maxSec: number | null;
} {
  if (!body || typeof body !== "object") return { total: 0, count: 0, parsedCount: 0, minSec: null, maxSec: null };
  const rec = body as Record<string, unknown>;
  const d = rec.data && typeof rec.data === "object" && !Array.isArray(rec.data) ? (rec.data as Record<string, unknown>) : rec;
  const list = Array.isArray(d.address_list)
    ? d.address_list
    : Array.isArray(d.items)
      ? d.items
      : Array.isArray(d.list)
        ? d.list
        : Array.isArray(rec.data)
          ? rec.data
          : null;
  if (!list) return { total: 0, count: 0, parsedCount: 0, minSec: null, maxSec: null };
  const addrSum =
    d.normal_address_count !== undefined || d.abnormal_address_count !== undefined
      ? Number(d.normal_address_count ?? 0) + Number(d.abnormal_address_count ?? 0)
      : undefined;
  const rawTotal = Number(rec.total ?? d.total ?? d.count ?? rec.count ?? addrSum ?? 0);
  const total = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0;

  let parsedCount = 0;
  let minSec: number | null = null;
  let maxSec: number | null = null;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const asInfo = it.after_sale_info && typeof it.after_sale_info === "object" ? (it.after_sale_info as Record<string, unknown>) : undefined;
    const ordInfo = it.order_info && typeof it.order_info === "object" ? (it.order_info as Record<string, unknown>) : undefined;
    const candidates = [
      asInfo?.update_time,
      asInfo?.apply_time,
      asInfo?.create_time,
      ordInfo?.update_time,
      ordInfo?.create_time,
      it.update_time,
      it.create_time,
      it.pay_time,
      it.audit_time,
      it.deliveryTime,
      it.collectTime,
      it.signTime,
      it.createTime,
      it.settleTime,
      it.bizTime,
      it.billTime,
      it.settlementTime,
    ];
    let itemBestSec: number | null = null;
    for (const c of candidates) {
      const sec = parseDoudianTimestampToSec(c);
      if (sec !== null && (itemBestSec === null || sec > itemBestSec)) itemBestSec = sec;
    }
    if (itemBestSec !== null) {
      parsedCount++;
      if (minSec === null || itemBestSec < minSec) minSec = itemBestSec;
      if (maxSec === null || itemBestSec > maxSec) maxSec = itemBestSec;
    }
  }
  return { total, count: list.length, parsedCount, minSec, maxSec };
}

export interface CloneListingExecutionResult {
  ok: boolean;
  mode: "SaveDraft" | "ReadyForHumanPublish" | "SubmittedForReview";
  productId?: string;
  readback: DoudianListingReadback;
  checkPassed: boolean;
  checkMessages: string[];
  warnings?: string[];
  screenshotPath?: string;
  error?: string;
  ariaSnapshot?: string;
}

export interface StockDrawerExecutionResult {
  ok: boolean;
  skuCode: string;
  productId?: string;
  previousStock?: number;
  readbackStock?: number;
  error?: string;
  ariaSnapshot?: string;
}

export interface DispatchGroupExecutionInput {
  weaverId: string;
  weaverNo: string;
  doudianAddressAlias: string;
  targetOrderIds: string[];
  primaryCarrier: string;
  fallbackCarrier: string;
  blockedCarriers?: string[];
  excludedCarriers?: string[];
  preferJdUrgentRelay?: boolean;
  maxFreightFen: number;
  knownRefundedOrderIds: string[];
  mode: "assist_fill" | "confirm_once" | "full_auto";
  /** Self-check dry-run flag: fills & reads back with assist_fill (never submits), then closes drawer & resets page. */
  dryRunReset?: boolean;
  /** Same-page session reuse: skip page.goto when already on online-post with search input ready. Defaults to true. */
  reuseCurrentPage?: boolean;
  /** Prefer same-origin in-page direct RPC track when mode === "full_auto" (default true). */
  preferDirectRpc?: boolean;
}

export interface DispatchPageSnapshot {
  selectedOrderIds: string[];
  matchedAddressOptions: string[];
  duplicateAddressDetected?: boolean;
  verifiedUniqueAddressCount?: number;
  selectedAddressText: string;
  selectedCarrierText: string;
  estimatedFreightFen: number | null;
  perPackageFreightFen?: number[];
  blockingAlerts: string[];
  rowRefundedOrderIds: string[];
}

export interface DispatchGroupExecutionResult {
  ok: boolean;
  firstSnapshot: DispatchPageSnapshot;
  secondSnapshot?: DispatchPageSnapshot;
  submitted: boolean;
  ambiguous?: boolean;
  awaitingHumanConfirm?: boolean;
  capturedTrackingNos: string[];
  /** Authoritative per-order waybill pairs from Doudian RPC/readback (never positionally zipped). */
  capturedWaybills?: Array<{ externalOrderId: string; trackingNo: string }>;
  steps?: string[];
  resetDone?: boolean;
  error?: string;
}

export interface BrowserRecoveryResult {
  recovered: boolean;
  stage: "network_service" | "app_restart" | "skipped";
  detail: string;
}

export function isBrowserNetworkHangError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /PageNavigationTimeoutError|PageEvaluationTimeoutError|had not committed|脚本执行超时|ERR_TIMED_OUT|ERR_NETWORK_CHANGED|ECONNREFUSED|Target closed|session closed/i.test(
    msg,
  );
}

export interface CancelPickupExecutionResult {
  outcome: "cancelled" | "already_picked_up" | "cancel_failed";
  trackingNo?: string;
  detail: string;
}

export interface OnlinePostDomProbeResult {
  ok: boolean;
  finalUrl: string;
  authRedirected: boolean;
  captchaDetected: boolean;
  foundSelectors: string[];
  missingSelectors: string[];
  visibleRowCount: number;
  error?: string;
}

export interface AddressPrefillExecutionInput {
  alias: string;
  contactPhone: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  smartFillLine: string;
  /** Smoke-test safe flag: fills & reads back inside real modal, then clicks Cancel without saving. */
  dryRunCloseModal?: boolean;
}

export interface AddressPrefillExecutionResult {
  ok: boolean;
  readyForSmsInput: boolean;
  readback?: {
    alias: string;
    contactPhone: string;
    detail: string;
    aftersaleRemark: string;
    hasSmsCodeInput: boolean;
    smartFillClicked: boolean;
  };
  error?: string;
  ariaSnapshot?: string;
}

export interface EgoBrowserTransport {
  /** Passively visits a Doudian menu page (or uses in-page direct large-page fetch with passive fallback) to capture JSON. */
  capturePassiveJson(params: {
    pageUrl: string;
    urlPatterns: readonly string[];
    waitMs?: number;
    paginate?: boolean;
    maxPages?: number;
    noAutoRecover?: boolean;
    preferMaxPageSize?: boolean;
    pageSizeTarget?: number;
    stopBeforeEpochSec?: number;
    minPagesBeforeWatermarkStop?: number;
    directFetchKind?: DirectFetchEndpointKind;
    packageState?: string;
    searchOrderIds?: readonly string[];
    applyTimeStartSec?: number;
  }): Promise<PassiveCaptureResult>;

  /** 171ms lightweight 3-endpoint delta probe (`order/tabcnt`, `aftersale/counts`, `getPackageFastTagInfo` + `getExceptionPackageAggr`). */
  runDeltaProbe?(): Promise<DoudianDeltaProbeSnapshot>;

  /** Single-session multiplexed `Promise.all` capture across all 6 Doudian domains with zero `page.goto` when already on `fxg.jinritemai.com`. */
  captureMultiplexedSweep?(params: {
    lookbackDays?: number;
    parcelSignedLookbackDays?: number;
  }): Promise<{
    authRedirected: boolean;
    captchaDetected: boolean;
    durationMs: number;
    goods: PassiveCaptureResult;
    orders: PassiveCaptureResult;
    aftersales: PassiveCaptureResult;
    parcels: PassiveCaptureResult;
    addresses: PassiveCaptureResult;
    bills: PassiveCaptureResult;
  }>;

  /** Exact batch aftersale collision query (`POST /after_sale/pc/list` with `search_id` comma chunks of 80). */
  queryAftersalesByOrderIds?(orderIds: readonly string[]): Promise<PassiveCaptureResult>;

  /** Direct same-origin `GET /product/tproduct/previewOnline` returning SKU ERP codes, stocks, locks, and `req_token`. */
  fetchProductSkuPreview?(productId: string): Promise<{
    ok: boolean;
    productId: string;
    body?: unknown;
    authRedirected?: boolean;
    captchaDetected?: boolean;
    error?: string;
  }>;

  /** Direct CAS stock calibration via `POST /product/tproduct/updateStock` + async `checkReqComplete` + `previewOnline` readback. */
  executeDirectStockUpdate?(params: {
    productId: string;
    skuId: string;
    skuCode: string;
    specDetailIds: string;
    stepStockNum: number;
    currentStock: number;
    targetStock: number;
    reqToken: string;
  }): Promise<StockDrawerExecutionResult>;

  /** Idempotently attaches passive Frontier WebSocket tap (`fws.addEventListener("message")`) and drains queued push events. */
  drainFrontierEvents?(): Promise<{
    installed: boolean;
    wsReadyState: number | null;
    events: FrontierPushEvent[];
  }>;

  /** Zero-DOM-click Export Center driver across orders/aftersales/parcels/shipping_bills (Fail-Closed on verify/cooldown). */
  triggerExportReport?(params: {
    reportKind: DoudianExportReportKind;
    startSec: number;
    endSec: number;
    saveDir: string;
  }): Promise<DoudianExportTriggerResult>;

  /** Executes direct template-clone listing fill, image upload, 3-point readback, check & draft/publish action. */
  executeCloneListing(params: {
    cloneUrl: string;
    spec: DoudianListingDraftSpec;
    locators: DoudianLocatorsConfig["writers"]["productClone"];
    screenshotPath?: string;
    verifySelectorOnly?: { fieldKey: string; candidateSelector: string };
  }): Promise<CloneListingExecutionResult>;

  /** Executes review-free stock drawer edit on /ffa/g/list and reads back the updated stock_num. */
  executeStockDrawerUpdate(params: {
    skuCode: string;
    productId?: string;
    targetStock: number;
    locators: DoudianLocatorsConfig["writers"]["stockDrawer"];
  }): Promise<StockDrawerExecutionResult>;

  /** Whether `executeOnlinePostGroup` honors `beforeSubmitClick` right before clicking submit (enabling 1-stage pipelined uploads). */
  readonly supportsPipelinedSubmitHook?: boolean;

  /** Executes online-post form fill + 500ms double-snapshot + optional submit & waybill readback. */
  executeOnlinePostGroup(params: {
    input: DispatchGroupExecutionInput;
    locators: DoudianLocatorsConfig["writers"]["onlinePost"];
    /** Optional pre-submit gate executed right before Phase 3 clicks submit (e.g. flush prior weaver's upload + write submitting WAL). */
    beforeSubmitClick?: () => Promise<void>;
  }): Promise<DispatchGroupExecutionResult>;

  /** Opens new-address modal, prefills weaver address (leaving aftersaleRemark blank), stops for SMS code. */
  executeAddressModalPrefill(params: {
    input: AddressPrefillExecutionInput;
    locators: DoudianLocatorsConfig["writers"]["addressModal"];
  }): Promise<AddressPrefillExecutionResult>;

  /** Read-only DOM contract check on Doudian online-post page (verifies key selectors without submitting). */
  probeOnlinePostDom?(params: {
    locators: DoudianLocatorsConfig["writers"]["onlinePost"];
  }): Promise<OnlinePostDomProbeResult>;

  /** Auto-heals a wedged ego lite Chromium NetworkService (Stage 1) or restarts the app in background (Stage 2). */
  recoverBrowserNetwork?(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult>;

  /** Automatically cancels an un-picked-up Doudian online-post courier booking on the 「已寄件」 tab with exact order verification. */
  cancelOnlinePostPickup?(params: {
    externalOrderId: string;
    trackingNo?: string;
    locators: DoudianLocatorsConfig["writers"]["onlinePost"];
  }): Promise<CancelPickupExecutionResult>;

  /** Optional graceful teardown for persistent browser worker sessions. */
  close?(): Promise<void>;
}

const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");

function resolveEgoBin(explicit?: string): string {
  if (explicit && fs.existsSync(explicit)) return explicit;
  if (process.env.WXTZ_EGO_BROWSER_BIN && fs.existsSync(process.env.WXTZ_EGO_BROWSER_BIN)) {
    return process.env.WXTZ_EGO_BROWSER_BIN;
  }
  return fs.existsSync(DEFAULT_EGO_BIN) ? DEFAULT_EGO_BIN : "ego-browser";
}

function sanitizeSessionId(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return /^[a-z0-9]/.test(clean) ? clean : `wxtz-${clean || "session"}`;
}

const egoSessionExecutionQueues = new Map<string, Promise<unknown>>();

function runEgoNodeScript<T>(
  buildScript: (outFile: string) => string,
  opts: { egoBin: string; timeoutMs?: number; sessionId?: string; beforeInvoke?: () => Promise<void> },
): Promise<T> {
  const timeoutMs = Math.max(1000, Math.min(600_000, opts.timeoutMs ?? 90_000));
  const invoke = (useSession: boolean): { promise: Promise<T>; waitForExit: Promise<void> } => {
    const outFile = path.join(os.tmpdir(), `wxtz-ego-res-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
    const body = buildScript(outFile);
    // Wrap in a lexical block so top-level const/let/function bindings never collide across persistent `--session` runs
    // while staying 100% compatible with one-shot `ego-browser nodejs` top-level await wrapping
    const script = `;{\n${body}\n}\n`;
    const args = useSession && opts.sessionId
      ? ["nodejs", "--session", opts.sessionId, "--timeout-ms", String(timeoutMs)]
      : ["nodejs"];
    let resolveExit!: () => void;
    let exitResolved = false;
    const markExited = () => {
      if (exitResolved) return;
      exitResolved = true;
      resolveExit();
    };
    const waitForExit = new Promise<void>((res) => {
      resolveExit = res;
    });

    const promise = new Promise<T>((resolve, reject) => {
      const child = spawn(opts.egoBin, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      const clearTimers = () => {
        clearTimeout(timer);
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
      };
      const cleanup = () => {
        try { fs.rmSync(outFile, { force: true }); } catch {}
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill("SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          killTimer = null;
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch {}
          }
        }, 1500);
        killTimer.unref?.();
        graceTimer = setTimeout(() => {
          graceTimer = null;
          markExited();
        }, 2000);
        graceTimer.unref?.();
        cleanup();
        reject(new Error(`ego-browser 脚本执行超时 (${timeoutMs}ms)`));
      }, timeoutMs + 5000);

      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.on("error", (err) => {
        clearTimers();
        cleanup();
        markExited();
        if (settled) return;
        settled = true;
        reject(new Error(`无法启动 ego-browser (${opts.egoBin})：${err.message}`));
      });
      child.on("close", (code) => {
        clearTimers();
        markExited();
        if (settled) {
          cleanup();
          return;
        }
        settled = true;
        try {
          if (fs.existsSync(outFile)) {
            const raw = fs.readFileSync(outFile, "utf8");
            cleanup();
            resolve(JSON.parse(raw) as T);
            return;
          }
        } catch (parseErr) {
          cleanup();
          reject(new Error(`ego-browser 返回 JSON 解析失败：${parseErr instanceof Error ? parseErr.message : String(parseErr)}`));
          return;
        }
        cleanup();
        reject(new Error(`ego-browser 退出码 ${code ?? -1}：${(stderr || stdout).trim().slice(0, 400)}`));
      });
      child.stdin?.on("error", () => {});
      child.stdin.end(script, "utf8");
    });
    return { promise, waitForExit };
  };

  if (!opts.sessionId) {
    return Promise.resolve()
      .then(() => opts.beforeInvoke?.())
      .then(() => invoke(false).promise);
  }
  const queueKey = opts.sessionId;
  const prev = egoSessionExecutionQueues.get(queueKey) ?? Promise.resolve();
  let activeExitWait: Promise<void> = Promise.resolve();
  const runSerialized = prev
    .catch(() => {})
    .then(async () => {
      await opts.beforeInvoke?.();
      const first = invoke(true);
      activeExitWait = first.waitForExit;
      return first.promise.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (/unknown option|--session|unexpected argument/i.test(msg)) {
          return first.waitForExit.then(() => {
            const fallback = invoke(false);
            activeExitWait = fallback.waitForExit;
            return fallback.promise;
          });
        }
        throw err;
      });
    });
  const tail = runSerialized.then(
    () => activeExitWait,
    () => activeExitWait,
  );
  egoSessionExecutionQueues.set(queueKey, tail);
  void tail.finally(() => {
    if (egoSessionExecutionQueues.get(queueKey) === tail) {
      egoSessionExecutionQueues.delete(queueKey);
    }
  });
  return runSerialized;
}

function buildOpenSpaceSnippet(spaceName: string, persistentSession = true): string {
  if (!persistentSession) {
    return `
const SPACE_NAME = ${JSON.stringify(spaceName)};
const existingSpaces = await listTaskSpaces();
const found = existingSpaces.find((s) => s.name === SPACE_NAME);
const task = !found
  ? await taskSpace(SPACE_NAME)
  : found.ownership === "user"
    ? await claimTaskSpace(found.id)
    : found.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(found.id)
      : await taskSpace(found.id);
const existingPages = await task.pages();
const page = existingPages[0] ?? (await task.adopt((await task.tabs())[0].page));
`;
  }
  return `
const SPACE_NAME = ${JSON.stringify(spaceName)};
globalThis.__wxtzSessions = globalThis.__wxtzSessions || {};
let cached = globalThis.__wxtzSessions[SPACE_NAME];
let task = cached?.task || null;
let page = cached?.page || null;
if (task && page) {
  try {
    await page.evaluate(() => 1);
  } catch {
    task = null;
    page = null;
  }
}
if (!task || !page) {
  const existingSpaces = await listTaskSpaces();
  const found = existingSpaces.find((s) => s.name === SPACE_NAME);
  task = !found
    ? await taskSpace(SPACE_NAME)
    : found.ownership === "user"
      ? await claimTaskSpace(found.id)
      : found.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(found.id)
        : await taskSpace(found.id);
  const existingPages = await task.pages();
  page = existingPages[0] ?? (await task.adopt((await task.tabs())[0].page));
  globalThis.__wxtzSessions[SPACE_NAME] = { task, page };
}
`;
}

const ALL_PARCEL_EXCEPTION_SUBTYPES = [
  "GOT_PRE_TIMEOUT",
  "GOT_EXCEPTION",
  "GOT_SERIOUS_EXCEPTION",
  "DISPATCH_PRE_TRANS_EXCEPTION",
  "DISPATCH_TRANS_EXCEPTION",
  "DISPATCH_PRE_SERIOUS_EXCEPTION",
  "DISPATCH_SERIOUS_EXCEPTION",
  "TRANS_PRE_EXCEPTION",
  "TRANS_EXCEPTION",
  "DELIVERY_EXCEPTION",
  "DISTRIBUTION_EXCEPTION",
  "SUSPECTED_LOST_SELF",
  "AUTO_BACK_EXCEPTION",
].join(",");

function buildInPageMetaParserSnippet(): string {
  return `
const toSec = (v) => {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return null;
    return v >= 1e12 ? Math.floor(v / 1000) : Math.floor(v);
  }
  const raw = String(v).trim();
  if (!raw || raw === "-" || raw === "--") return null;
  if (/^\\d+(?:\\.\\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n >= 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  }
  if (/(?:Z|[+-]\\d{2}:?\\d{2})$/i.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
  }
  const m = /^(\\d{4})[-/](\\d{1,2})[-/](\\d{1,2})(?:[T\\s]+(\\d{1,2}):(\\d{1,2})(?::(\\d{1,2}))?)?$/.exec(raw);
  if (!m) return null;
  const mo = Number.parseInt(m[2], 10);
  const day = Number.parseInt(m[3], 10);
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const p2 = (s) => String(s).padStart(2, "0");
  const ms = Date.parse(m[1] + "-" + p2(mo) + "-" + p2(day) + "T" + p2(m[4] || "00") + ":" + p2(m[5] || "00") + ":" + p2(m[6] || "00") + "+08:00");
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
};

const parseMeta = (body) => {
  if (!body || typeof body !== "object") return { total: 0, count: 0, parsedCount: 0, minSec: null, maxSec: null, hasMore: null, isList: false };
  const d = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : body;
  const list = Array.isArray(d.address_list)
    ? d.address_list
    : Array.isArray(d.items)
      ? d.items
      : Array.isArray(d.list)
        ? d.list
        : Array.isArray(d.data)
          ? d.data
          : Array.isArray(body.data)
            ? body.data
            : null;
  if (!list) return { total: 0, count: 0, parsedCount: 0, minSec: null, maxSec: null, hasMore: null, isList: false };
  const addrSum =
    d.normal_address_count !== undefined || d.abnormal_address_count !== undefined
      ? Number(d.normal_address_count ?? 0) + Number(d.abnormal_address_count ?? 0)
      : undefined;
  const rawTotal = Number(body.total ?? d.total ?? d.count ?? body.count ?? addrSum ?? 0);
  const hasMore = typeof d.has_more === "boolean" ? d.has_more : typeof body.has_more === "boolean" ? body.has_more : null;
  let parsedCount = 0;
  let minSec = null;
  let maxSec = null;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const asInfo = item.after_sale_info && typeof item.after_sale_info === "object" ? item.after_sale_info : null;
    const ordInfo = item.order_info && typeof item.order_info === "object" ? item.order_info : null;
    const cands = [
      asInfo?.update_time, asInfo?.apply_time, asInfo?.create_time,
      ordInfo?.update_time, ordInfo?.create_time,
      item.update_time, item.create_time, item.pay_time, item.audit_time,
      item.deliveryTime, item.collectTime, item.signTime, item.createTime,
      item.settleTime, item.bizTime, item.billTime, item.settlementTime,
    ];
    let best = null;
    for (const c of cands) {
      const s = toSec(c);
      if (s !== null && (best === null || s > best)) best = s;
    }
    if (best !== null) {
      parsedCount++;
      if (minSec === null || best < minSec) minSec = best;
      if (maxSec === null || best > maxSec) maxSec = best;
    }
  }
  return {
    total: Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0,
    count: list.length,
    parsedCount,
    minSec,
    maxSec,
    hasMore,
    isList: true,
  };
};
`;
}

const DEFAULT_DOUDIAN_ORIGIN = "https://fxg.jinritemai.com";
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/;

export function resolveAllowedDoudianOrigin(raw?: string): string {
  const clean = String(raw ?? "").trim().replace(/\/+$/, "");
  if (process.env.WXTZ_SIM_ONLY === "1") {
    if (!clean || !LOOPBACK_ORIGIN_RE.test(clean)) {
      throw new Error(
        `WXTZ_SIM_ONLY=1 仿真隔离模式禁止回退生产抖店域名，必须显式配置本机回环地址 WXTZ_DOUDIAN_ORIGIN（当前值：${clean || "<未设置>"}）`,
      );
    }
    return clean;
  }
  if (!clean || clean === DEFAULT_DOUDIAN_ORIGIN) return DEFAULT_DOUDIAN_ORIGIN;
  if (LOOPBACK_ORIGIN_RE.test(clean)) return clean;
  throw new Error(`不允许的抖店来源地址（仅允许官方域名或本机回环仿真地址）：${clean}`);
}

interface TransportForensicsPayload {
  flightLog?: Array<Record<string, unknown>>;
  rateDelta?: { timestamps?: number[]; heavyTimestamps?: number[] };
  triggerPath?: string;
  pageUrl?: string;
  verifyType?: string;
  screenshotPath?: string;
}

function resolveInPageRateBudget(explicit?: Partial<OutboundRateBudgetConfig>): InPageRiskFetchOptions {
  const parseEnvPos = (raw?: string): number | undefined => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  };
  const env10 = parseEnvPos(process.env.WXTZ_OUTBOUND_MAX_PER_10S);
  const env60 = parseEnvPos(process.env.WXTZ_OUTBOUND_MAX_PER_60S);
  const envHeavy = parseEnvPos(process.env.WXTZ_OUTBOUND_MAX_HEAVY_60S);

  return {
    maxPer10s: explicit?.maxPer10s ?? env10 ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer10s,
    maxPer60s: explicit?.maxPer60s ?? env60 ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer60s,
    maxHeavyGoodsPer60s:
      explicit?.maxHeavyGoodsPer60s ?? envHeavy ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxHeavyGoodsPer60s,
    ...(explicit?.heavyPathPrefixes ? { heavyPathPrefixes: explicit.heavyPathPrefixes } : {}),
  };
}

function buildForensicsDrainAndScreenshotSnippet(
  incidentsDir: string | null | undefined,
  captchaCondExpr: string,
): string {
  const cleanDir = incidentsDir && incidentsDir.trim() ? incidentsDir.trim() : "";
  return `
const _wxtzForensics = await (async () => {
  let flightLog = [];
  let rateDelta = { timestamps: [], heavyTimestamps: [] };
  let pageUrl = "";
  let triggerPath = "";
  let verifyType = "";
  let screenshotPath = "";
  try {
    const drained = await page.evaluate(() => {
      const log = Array.isArray(window.__wxtzFlightLog) ? window.__wxtzFlightLog.slice(-60) : [];
      const deltaObj = window.__wxtzRateLimiterDelta && typeof window.__wxtzRateLimiterDelta === "object" ? window.__wxtzRateLimiterDelta : null;
      const delta = {
        timestamps: Array.isArray(deltaObj?.timestamps) ? deltaObj.timestamps.slice(-60) : [],
        heavyTimestamps: Array.isArray(deltaObj?.heavyTimestamps) ? deltaObj.heavyTimestamps.slice(-60) : [],
      };
      let lastRisk = null;
      for (let i = log.length - 1; i >= 0; i--) {
        if (log[i] && (log[i].riskKind === "captcha" || log[i].riskKind === "auth_expired")) {
          lastRisk = log[i];
          break;
        }
      }
      return {
        flightLog: log,
        rateDelta: delta,
        pageUrl: String(location.href || ""),
        triggerPath: lastRisk?.path ? String(lastRisk.path) : "",
        verifyType: lastRisk?.verifyType ? String(lastRisk.verifyType) : "",
      };
    });
    if (drained && typeof drained === "object") {
      if (Array.isArray(drained.flightLog)) flightLog = drained.flightLog;
      if (drained.rateDelta && typeof drained.rateDelta === "object") rateDelta = drained.rateDelta;
      if (typeof drained.pageUrl === "string") pageUrl = drained.pageUrl;
      if (typeof drained.triggerPath === "string") triggerPath = drained.triggerPath;
      if (typeof drained.verifyType === "string") verifyType = drained.verifyType;
    }
  } catch {}
  if (${JSON.stringify(Boolean(cleanDir))} && (${captchaCondExpr})) {
    try {
      const pathMod = await import("node:path");
      const tsNow = Date.now();
      const dateFolder = new Date(tsNow + 8 * 3600_000).toISOString().slice(0, 10);
      const shotDir = pathMod.join(${JSON.stringify(cleanDir)}, dateFolder);
      fs.mkdirSync(shotDir, { recursive: true });
      const shotFile = pathMod.join(shotDir, "cap_" + tsNow + ".png");
      if (typeof page.screenshot === "function") {
        await page.screenshot({ path: shotFile, timeout: 4000 });
        if (fs.existsSync(shotFile)) screenshotPath = shotFile;
      }
    } catch {}
  }
  return {
    flightLog,
    rateDelta,
    ...(pageUrl ? { pageUrl } : {}),
    ...(triggerPath ? { triggerPath } : {}),
    ...(verifyType ? { verifyType } : {}),
    ...(screenshotPath ? { screenshotPath } : {}),
  };
})();
`;
}

/**
 * 真实 `ego lite`（`ego-browser nodejs --session`）常驻长连接 CDP 驱动实现。
 * 复用同一热 VM 与任务空间页面（零冷启动与重复握手），窗口在后台桌面仍零冻结、零抢焦点，直接穿透字节 Garfish 沙箱读取明文 JSON。
 */
export function createEgoCliTransport(opts: {
  egoBinPath?: string;
  spaceName?: string;
  keepSpaceOpen?: boolean;
  /** Keep persistent `ego-browser nodejs --session` runtime & tab warm across calls (default true). */
  persistentSession?: boolean;
  /** Loopback-only origin override for local Digital Twin simulation (defaults to `https://fxg.jinritemai.com`). */
  doudianOrigin?: string;
  /** Optional risk forensics blackbox store for sanitized flight log & captcha screenshot context. */
  forensics?: RiskForensicsStore;
  /** Optional directory for zero-reload captcha PNG screenshots (mirrors forensics incidentsDir). */
  incidentsDir?: string | null;
  /** Live accessor for configured cloud endpoint URL (enforces Local-DB-to-Live-Doudian write firewall). */
  getCloudEndpointUrl?: () => string;
  /** Optional override for sliding-window outbound Doudian request budgets. */
  rateBudget?: Partial<OutboundRateBudgetConfig>;
} = {}): EgoBrowserTransport {
  const egoBin = resolveEgoBin(opts.egoBinPath);
  const spaceName = opts.spaceName ?? "wxtz-doudian-workstation";
  const persistent = opts.persistentSession !== false;
  const sessionId = persistent ? sanitizeSessionId(spaceName) : undefined;
  const doudianOrigin = resolveAllowedDoudianOrigin(opts.doudianOrigin ?? process.env.WXTZ_DOUDIAN_ORIGIN);
  const forensics = opts.forensics;
  const incidentsDir = opts.incidentsDir ?? forensics?.getIncidentsDir() ?? null;
  const inPageRateOpts = resolveInPageRateBudget(opts.rateBudget);
  const nodeLimiter = new DoudianOutboundLimiter(inPageRateOpts);

  const checkWriteAllowed = (action: DoudianOutboundWriteAction): void => {
    const cloudUrl = (opts.getCloudEndpointUrl?.() ?? process.env.WXTZ_CLOUD_API_URL ?? "").trim();
    if (!cloudUrl) return;
    assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: cloudUrl,
      doudianOrigin,
      action,
    });
  };

  const ingestTransportForensics = <T extends object>(
    triggerSource: string,
    raw: T & { _forensics?: TransportForensicsPayload },
    riskFlags?: { captchaDetected?: boolean; authRedirected?: boolean },
  ): T => {
    const meta = raw?._forensics;
    if (meta && forensics) {
      if (Array.isArray(meta.flightLog) && meta.flightLog.length > 0) {
        forensics.ingestFlightBatch(meta.flightLog);
      }
      const isCaptcha = Boolean(riskFlags?.captchaDetected);
      const isAuth = Boolean(riskFlags?.authRedirected);
      if (isCaptcha || isAuth) {
        forensics.recordLastRiskContext({
          kind: isAuth && !isCaptcha ? "auth_expired" : "captcha",
          triggerSource,
          ...(meta.triggerPath ? { triggerPath: meta.triggerPath } : {}),
          ...(meta.pageUrl ? { pageUrl: meta.pageUrl } : {}),
          ...(meta.verifyType ? { verifyType: meta.verifyType } : {}),
          ...(meta.screenshotPath ? { screenshotPath: meta.screenshotPath } : {}),
        });
      }
    }
    if (raw && typeof raw === "object" && "_forensics" in raw) {
      const copy = { ...raw };
      delete copy._forensics;
      return copy;
    }
    return raw;
  };
  let activeCallSeedState: { timestamps: number[]; heavyTimestamps: number[] } = { timestamps: [], heavyTimestamps: [] };
  const getSeededInPageRateOpts = (): InPageRiskFetchOptions => ({
    ...inPageRateOpts,
    initialTimestamps: activeCallSeedState.timestamps,
    initialHeavyTimestamps: activeCallSeedState.heavyTimestamps,
  });

  const runTransportScript = <T>(
    buildScript: (outFile: string) => string,
    scriptOpts: {
      egoBin: string;
      timeoutMs?: number;
      sessionId?: string;
      beforeInvoke?: () => Promise<{ tokenTs?: number; heavy?: boolean } | void>;
    },
  ): Promise<T> => {
    let callToken: { tokenTs?: number; heavy?: boolean } | undefined;
    return runEgoNodeScript<T>(
      (outFile) => {
        const raw = buildScript(outFile);
        return doudianOrigin === DEFAULT_DOUDIAN_ORIGIN
          ? raw
          : raw.replaceAll(DEFAULT_DOUDIAN_ORIGIN, doudianOrigin);
      },
      {
        egoBin: scriptOpts.egoBin,
        timeoutMs: scriptOpts.timeoutMs,
        sessionId: scriptOpts.sessionId,
        beforeInvoke: async () => {
          const acquired = await scriptOpts.beforeInvoke?.();
          callToken = acquired && typeof acquired === "object" ? acquired : undefined;
          const postWaitState = nodeLimiter.exportState();
          if (callToken?.tokenTs !== undefined) {
            const tsIdx = postWaitState.timestamps.lastIndexOf(callToken.tokenTs);
            if (tsIdx >= 0) postWaitState.timestamps.splice(tsIdx, 1);
            if (callToken.heavy) {
              const hIdx = postWaitState.heavyTimestamps.lastIndexOf(callToken.tokenTs);
              if (hIdx >= 0) postWaitState.heavyTimestamps.splice(hIdx, 1);
            }
          }
          activeCallSeedState = postWaitState;
        },
      },
    ).then((res) => {
      const meta =
        res && typeof res === "object" && "_forensics" in res
          ? (res as { _forensics?: TransportForensicsPayload })._forensics
          : undefined;
      if (meta?.rateDelta) {
        nodeLimiter.reconcileInPageDelta(callToken, meta.rateDelta);
      }
      return res;
    });
  };
  const finishSnippet = persistent
    ? `/* persistent session keeps tab warm */`
    : opts.keepSpaceOpen
      ? `await task.finish({ keep: [page.label] });`
      : `await task.finish({ keep: [] });`;
  let lastAppRestartAt = 0;

  async function recoverBrowserNetwork(recOpts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult> {
    if (process.env.WXTZ_DISABLE_BROWSER_PKILL === "1") {
      console.warn("[wxtz-workstation] WXTZ_DISABLE_BROWSER_PKILL=1，已跳过 ego lite 进程重启/pkill 恢复");
      return {
        recovered: false,
        stage: "skipped",
        detail: "已配置 WXTZ_DISABLE_BROWSER_PKILL=1，跳过 ego lite 进程重启与 pkill（仿真隔离保护）",
      };
    }
    if (process.platform !== "darwin") {
      return { recovered: false, stage: "skipped", detail: "当前平台暂不支持自动热重启浏览器网络进程" };
    }
    try {
      const hostRes = await fetch(`${doudianOrigin}/`, {
        method: "HEAD",
        signal: AbortSignal.timeout(4000),
      });
      if (!hostRes.ok && hostRes.status >= 500) {
        return { recovered: false, stage: "skipped", detail: `抖店服务端返回 HTTP ${hostRes.status}，非本地浏览器假死` };
      }
    } catch {
      return { recovered: false, stage: "skipped", detail: "宿主机当前无法连接抖店，请先检查本机网络" };
    }

    if (!recOpts?.allowAppRestart) {
      try {
        execFileSync("pkill", ["-f", "ego Helper.*network\\.mojom\\.NetworkService"], { stdio: "ignore" });
      } catch {}
      await new Promise((r) => setTimeout(r, 900));
      return {
        recovered: true,
        stage: "network_service",
        detail: "已自动热重启 ego lite 网络服务进程（保留所有标签页与抖店登录态）",
      };
    }

    const now = Date.now();
    if (now - lastAppRestartAt < 120_000) {
      return { recovered: false, stage: "skipped", detail: "120 秒内已重启过 ego lite，跳过重复重启" };
    }
    lastAppRestartAt = now;
    try {
      execFileSync("osascript", ["-e", 'tell application "ego lite" to quit'], { stdio: "ignore", timeout: 5000 });
    } catch {}
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        execFileSync("pgrep", ["-x", "ego lite"], { stdio: "ignore" });
      } catch {
        break;
      }
    }
    try {
      execFileSync("open", ["-g", "-a", "/Applications/ego lite.app"], { stdio: "ignore", timeout: 5000 });
    } catch (err) {
      return {
        recovered: false,
        stage: "app_restart",
        detail: `后台拉起 ego lite 失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    await new Promise((r) => setTimeout(r, 3500));
    return {
      recovered: true,
      stage: "app_restart",
      detail: "已后台重启 ego lite 浏览器恢复网络进程（保留抖店登录态）",
    };
  }

  return {
    supportsPipelinedSubmitHook: true,
    recoverBrowserNetwork,

    async close() {
      if (!sessionId) return;
      try {
        await runTransportScript<{ ok: boolean }>(
          (outFile) => `
const fs = await import("node:fs");
const cached = globalThis.__wxtzSessions?.[${JSON.stringify(spaceName)}];
if (cached?.task) {
  try { await cached.task.finish({ keep: [] }); } catch {}
  delete globalThis.__wxtzSessions[${JSON.stringify(spaceName)}];
}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");
`,
          { egoBin, timeoutMs: 8000, sessionId },
        );
      } catch {}
    },

    async capturePassiveJson({
      pageUrl,
      urlPatterns,
      waitMs = 5500,
      paginate = true,
      maxPages = 25,
      noAutoRecover = false,
      preferMaxPageSize = true,
      pageSizeTarget = 100,
      stopBeforeEpochSec,
      minPagesBeforeWatermarkStop = 1,
      directFetchKind,
      packageState,
      searchOrderIds,
      applyTimeStartSec,
    }) {
      const clampedMaxPages = Math.max(1, Math.min(60, Math.floor(maxPages)));
      const stopBeforeSec =
        typeof stopBeforeEpochSec === "number" && Number.isFinite(stopBeforeEpochSec) && stopBeforeEpochSec > 0
          ? Math.floor(stopBeforeEpochSec)
          : 0;
      const cleanPackageState = String(packageState ?? "").trim();
      const cleanSearchOrderIds = (searchOrderIds ?? []).map((s) => String(s).trim()).filter(Boolean);
      const cleanApplyTimeStartSec =
        typeof applyTimeStartSec === "number" && Number.isFinite(applyTimeStartSec) && applyTimeStartSec > 0
          ? Math.floor(applyTimeStartSec)
          : 0;
        const runOnce = async () => {
        const raw = await runTransportScript<PassiveCaptureResult & { _forensics?: TransportForensicsPayload }>(
          (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const URL_PATTERNS = ${JSON.stringify([...urlPatterns])};
const TARGET_URL = ${JSON.stringify(pageUrl)};
const WAIT_MS = ${Math.max(2000, Math.min(20_000, waitMs))};
const PAGINATE = ${Boolean(paginate)};
const MAX_PAGES = ${clampedMaxPages};
const PREFER_MAX_PAGE_SIZE = ${Boolean(preferMaxPageSize)};
const PAGE_SIZE_TARGET = ${Math.max(10, Math.min(200, Math.floor(pageSizeTarget)))};
const STOP_BEFORE_SEC = ${stopBeforeSec};
const MIN_PAGES_WATERMARK = ${Math.max(1, Math.floor(minPagesBeforeWatermarkStop))};
const DIRECT_FETCH_KIND = ${JSON.stringify(directFetchKind ?? null)};
const PACKAGE_STATE = ${JSON.stringify(cleanPackageState)};
const SEARCH_ORDER_IDS = ${JSON.stringify(cleanSearchOrderIds)};
const APPLY_TIME_START_SEC = ${cleanApplyTimeStartSec};

const matchesEndpoint = (rawUrl) => {
  try {
    const pathname = new URL(rawUrl).pathname;
    return URL_PATTERNS.some((p) => {
      if (p.startsWith("/")) return pathname === p || pathname.endsWith(p);
      return pathname.includes(p);
    });
  } catch {
    return false;
  }
};
${buildInPageMetaParserSnippet()}
const extractPageMeta = parseMeta;

let directCaptured = null;
if (DIRECT_FETCH_KIND) {
  try {
    let curHref = await page.evaluate(() => location.href).catch(() => "");
    if (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/") || /\\/login|passport/i.test(curHref)) {
      await page.goto(TARGET_URL, { timeout: 35000 });
      await page.evaluate(async () => {
        const deadline = Date.now() + 2500;
        while (document.readyState === "loading" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 60));
        }
      });
    }
    const preDiag = await page.evaluate(() => {
      const txt = (document.body?.innerText || "").slice(0, 2000);
      const hasCaptchaDom = Boolean(
        window.__vc_is_render__ === true ||
        document.querySelector("#captcha_container, #vc_captcha_wrapper, #vc_loading, iframe[src*='verifycenter']"),
      );
      return {
        finalUrl: location.href,
        authRedirected: /\\/login|passport|扫码登录|账号登录/.test(location.href + " " + txt),
        captchaDetected: hasCaptchaDom || /安全验证|滑块验证|请完成验证/.test(txt),
      };
    });
    if (preDiag.authRedirected || preDiag.captchaDetected) {
      directCaptured = {
        ok: false,
        finalUrl: preDiag.finalUrl,
        authRedirected: preDiag.authRedirected,
        captchaDetected: preDiag.captchaDetected,
        responses: [],
      };
    } else {
      directCaptured = await page.evaluate(async ({ kind, maxPages, stopBeforeSec, minPagesWatermark, paginate, pkgState, searchIds, applyStartSec }) => {
        ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
        ${buildInPageMetaParserSnippet()}
        const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
        const nowSec = Math.floor(Date.now() / 1000);
        const parcelStartSec = Math.max(nowSec - 29 * 86400, stopBeforeSec > 0 ? stopBeforeSec - 86400 : nowSec - 29 * 86400);
        const effectiveApplyStartSec = applyStartSec > 0 ? applyStartSec : (stopBeforeSec > 0 ? stopBeforeSec : nowSec - 30 * 86400);
        const pageSize = kind === "shippingBill" || kind === "addressList" ? 200 : 100;
        const pageLimit = paginate ? Math.max(1, maxPages) : 1;
        const directResponses = [];
        let accCount = 0;
        let maxTotal = 0;
        let pagesCaptured = 0;
        let newestItemEpochSec = 0;
        let oldestItemEpochSec = 0;
        let prevPageMaxSec = null;
        let descendingMonotonic = true;
        let truncated = false;
        let stopReason = "completed";

        const buildRequest = (idx) => {
          const p1 = idx + 1;
          if (kind === "goodsList") {
            return {
              reqUrl: "/product/tproduct/list?page=" + idx + "&pageSize=100&draft_status=0&tab=all&business_type=4&is_online=1&not_for_sale_search_type=1&from_mng=1&need_auto_rectify_info=true&need_pay_no_stock_skus=true&need_sku=1&order_field=audit_time&sort=desc&appid=1&_bid=ffa_goods",
              fetchInit: { credentials: "include" },
            };
          }
          if (kind === "orderList") {
            const base = searchIds.length > 0
              ? "/api/order/searchlist?page=" + idx + "&pageSize=100&tab=all&order_by=create_time&order=desc&source=shop_order_view_upgrade&order_id=" + encodeURIComponent(searchIds.join(","))
              : "/api/order/searchlist?page=" + idx + "&pageSize=100&order_status=stock_up&order_by=create_time&order=desc&tab=stock_up&source=shop_order_view_upgrade";
            return { reqUrl: base, fetchInit: { credentials: "include" } };
          }
          if (kind === "aftersaleList") {
            const bodyPayload = {
              pageSize: 100,
              page: p1,
              order_by: ["apply_time desc"],
              conf_version: "v13",
              search_receiver: "",
              after_sale_status: "",
              after_sale_type: "",
              shop_hit_gray_info: { list_v1: { hit: true } },
              ...(searchIds.length > 0
                ? { search_id: searchIds.join(",") }
                : { apply_time_start: effectiveApplyStartSec, apply_time_end: nowSec }),
            };
            return {
              reqUrl: "/after_sale/pc/list?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg&page=" + p1 + "&pageSize=100",
              fetchInit: {
                method: "POST",
                credentials: "include",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(bodyPayload),
              },
            };
          }
          if (kind === "parcelCenter") {
            const stateQs = pkgState ? "&packageState=" + encodeURIComponent(pkgState) : "";
            return {
              reqUrl: "/shopuser/power/getPackageList?deliveryTimeStart=" + parcelStartSec + "&deliveryTimeEnd=" + nowSec + "&orderColumn=delivery_time&orderType=2&queryType=0&hasCompensationAmount=0&exceptionSubType=" + stateQs + "&page=" + p1 + "&pageSize=100&appid=1",
              fetchInit: { credentials: "include", headers: { "Package-Version": "v4" } },
            };
          }
          if (kind === "addressList") {
            return {
              reqUrl: "/shopuser/tshopuser/getAfterSaleList?sort=1&page=" + p1 + "&pageSize=200&abnormal_address=0&_bid=ffa_order&aid=4272",
              fetchInit: { credentials: "include" },
            };
          }
          if (kind === "shippingBill") {
            const billWindowQs = stopBeforeSec > 0
              ? "&settleTimeStart=" + Math.max(nowSec - 90 * 86400, stopBeforeSec - 86400) + "&settleTimeEnd=" + nowSec
              : "";
            return {
              reqUrl: "/api/sc/onlinedeliver/settlement/QuerySettlementList?page=" + p1 + "&pageSize=200&bizCodes=ONLINE-DELIVER" + billWindowQs + "&_bid=settlement_fxg",
              fetchInit: { credentials: "include" },
            };
          }
          return null;
        };

        const checkBizOk = (body) => {
          if (!body || typeof body !== "object" || Array.isArray(body)) return false;
          const rawCode = body.code ?? body.st ?? body.err_no ?? body.errno;
          if (rawCode === undefined || rawCode === null) return true;
          const codeStr = String(rawCode).trim();
          return codeStr === "0" || codeStr === "";
        };

        const recordPage = (reqUrl, body, meta) => {
          directResponses.push({
            url: new URL(reqUrl, location.origin).href,
            status: 200,
            body,
          });
          pagesCaptured++;
          accCount += meta.count;
          if (meta.total > maxTotal) maxTotal = meta.total;
          if (meta.maxSec !== null && (newestItemEpochSec === 0 || meta.maxSec > newestItemEpochSec)) {
            newestItemEpochSec = meta.maxSec;
          }
          if (meta.minSec !== null && (oldestItemEpochSec === 0 || meta.minSec < oldestItemEpochSec)) {
            oldestItemEpochSec = meta.minSec;
          }
          if (meta.maxSec !== null) {
            if (prevPageMaxSec !== null && meta.maxSec > prevPageMaxSec + 300) {
              descendingMonotonic = false;
            }
            prevPageMaxSec = meta.maxSec;
          }
        };

        // Page 0 (always serial first to verify session, risk state, and total)
        const firstSpec = buildRequest(0);
        if (!firstSpec) return { ok: false, reason: "unsupported_kind", captchaDetected: false, authRedirected: false };

        const firstRes = await safeFetchJson(firstSpec.reqUrl, firstSpec.fetchInit);
        if (firstRes.captchaDetected || firstRes.authRedirected) {
          return {
            ok: false,
            finalUrl: location.href,
            captchaDetected: Boolean(firstRes.captchaDetected),
            authRedirected: Boolean(firstRes.authRedirected),
            reason: firstRes.reason || "risk_or_auth",
            responses: [],
          };
        }
        if (!firstRes.ok || !checkBizOk(firstRes.body)) {
          return { ok: false, finalUrl: location.href, captchaDetected: false, authRedirected: false, reason: firstRes.reason || "biz_error" };
        }
        const firstMeta = parseMeta(firstRes.body);
        if (!firstMeta.isList) {
          return { ok: false, finalUrl: location.href, captchaDetected: false, authRedirected: false, reason: "missing_list" };
        }
        recordPage(firstSpec.reqUrl, firstRes.body, firstMeta);

        // On addressList page 0, also capture shopAddressPreCheck for 5/day lockout visibility
        if (kind === "addressList") {
          const preCheckUrl = "/shopuser/tshopuser/shopAddressPreCheck?_bid=ffa_order&aid=4272";
          const preRes = await safeFetchJson(preCheckUrl, { credentials: "include" });
          if (preRes.captchaDetected || preRes.authRedirected) {
            return {
              ok: false,
              finalUrl: location.href,
              captchaDetected: Boolean(preRes.captchaDetected),
              authRedirected: Boolean(preRes.authRedirected),
              reason: preRes.reason || "precheck_risk",
              responses: [],
            };
          }
          if (preRes.ok && preRes.body && typeof preRes.body === "object") {
            directResponses.push({
              url: new URL(preCheckUrl, location.origin).href,
              status: 200,
              body: preRes.body,
            });
          }
        }

        const allowWatermarkEarlyStop =
          kind !== "aftersaleList" &&
          kind !== "goodsList" &&
          kind !== "addressList" &&
          !(kind === "parcelCenter" && pkgState === "3");

        const checkHitWatermark = (meta) =>
          allowWatermarkEarlyStop &&
          stopBeforeSec > 0 &&
          pagesCaptured >= minPagesWatermark &&
          descendingMonotonic &&
          meta.count > 0 &&
          meta.parsedCount === meta.count &&
          meta.maxSec !== null &&
          meta.maxSec < stopBeforeSec;

        let done = false;
        if (checkHitWatermark(firstMeta) && paginate) {
          stopReason = "watermark_reached";
          truncated = false;
          done = true;
        } else if (
          firstMeta.count === 0 ||
          (kind === "aftersaleList" && firstMeta.hasMore === false) ||
          (maxTotal > 0 && accCount >= maxTotal) ||
          (maxTotal === 0 && firstMeta.count < pageSize)
        ) {
          stopReason = "completed";
          truncated = false;
          done = true;
        } else if (pageLimit <= 1) {
          if (paginate && ((maxTotal > 0 && accCount < maxTotal) || (maxTotal === 0 && firstMeta.count >= pageSize))) {
            stopReason = "max_pages_reached";
            truncated = true;
          }
          done = true;
        }

        // Bounded parallel pagination (concurrency = 2, polite 120ms inter-batch spacing) for orderList when total > 100
        if (!done && kind === "orderList" && maxTotal > pageSize && pageLimit > 1) {
          const totalNeededPages = Math.min(pageLimit, Math.ceil(maxTotal / pageSize));
          for (let startIdx = 1; startIdx < totalNeededPages; startIdx += 2) {
            await sleepIn(120);
            const batchIndices = [];
            for (let b = startIdx; b < Math.min(totalNeededPages, startIdx + 2); b++) {
              batchIndices.push(b);
            }
            const batchSpecs = batchIndices.map((bi) => buildRequest(bi));
            const batchResults = await Promise.all(batchSpecs.map((sp) => safeFetchJson(sp.reqUrl, sp.fetchInit)));
            for (let k = 0; k < batchResults.length; k++) {
              const r = batchResults[k];
              const sp = batchSpecs[k];
              if (r.captchaDetected || r.authRedirected) {
                return {
                  ok: false,
                  finalUrl: location.href,
                  captchaDetected: Boolean(r.captchaDetected),
                  authRedirected: Boolean(r.authRedirected),
                  reason: r.reason || "mid_pagination_risk",
                  responses: [],
                };
              }
              if (!r.ok || !checkBizOk(r.body)) {
                truncated = true;
                stopReason = "empty_page";
                done = true;
                break;
              }
              const meta = parseMeta(r.body);
              if (!meta.isList) {
                truncated = true;
                stopReason = "empty_page";
                done = true;
                break;
              }
              recordPage(sp.reqUrl, r.body, meta);
              if (checkHitWatermark(meta)) {
                stopReason = "watermark_reached";
                truncated = false;
                done = true;
                break;
              }
            }
            if (done) break;
          }
          if (!done) {
            if (maxTotal > 0 && accCount < maxTotal && pagesCaptured >= pageLimit) {
              stopReason = "max_pages_reached";
              truncated = true;
            } else {
              stopReason = "completed";
              truncated = false;
            }
          }
        } else if (!done) {
          for (let idx = 1; idx < pageLimit; idx++) {
            await sleepIn(140);
            const spec = buildRequest(idx);
            if (!spec) break;
            const res = await safeFetchJson(spec.reqUrl, spec.fetchInit);
            if (res.captchaDetected || res.authRedirected) {
              return {
                ok: false,
                finalUrl: location.href,
                captchaDetected: Boolean(res.captchaDetected),
                authRedirected: Boolean(res.authRedirected),
                reason: res.reason || "mid_pagination_risk",
                responses: [],
              };
            }
            if (!res.ok || !checkBizOk(res.body)) {
              truncated = true;
              stopReason = "empty_page";
              break;
            }
            const meta = parseMeta(res.body);
            if (!meta.isList) {
              truncated = true;
              stopReason = "empty_page";
              break;
            }
            recordPage(spec.reqUrl, res.body, meta);

            if (checkHitWatermark(meta) && paginate) {
              stopReason = "watermark_reached";
              truncated = false;
              break;
            }
            if (
              meta.count === 0 ||
              (kind === "aftersaleList" && meta.hasMore === false) ||
              (maxTotal > 0 && accCount >= maxTotal) ||
              (maxTotal === 0 && meta.count < pageSize)
            ) {
              stopReason = "completed";
              truncated = false;
              break;
            }
            if (pagesCaptured >= pageLimit && paginate) {
              if ((maxTotal > 0 && accCount < maxTotal) || (maxTotal === 0 && meta.count >= pageSize)) {
                stopReason = "max_pages_reached";
                truncated = true;
              }
            }
          }
        }

        return {
          ok: true,
          finalUrl: location.href,
          captchaDetected: false,
          authRedirected: false,
          responses: directResponses,
          pagesCaptured,
          pageSizeObserved: pageSize,
          totalReported: maxTotal,
          newestItemEpochSec,
          oldestItemEpochSec,
          truncated,
          stopReason,
        };
      }, {
        kind: DIRECT_FETCH_KIND,
        maxPages: MAX_PAGES,
        stopBeforeSec: STOP_BEFORE_SEC,
        minPagesWatermark: MIN_PAGES_WATERMARK,
        paginate: PAGINATE,
        pkgState: PACKAGE_STATE,
        searchIds: SEARCH_ORDER_IDS,
        applyStartSec: APPLY_TIME_START_SEC,
      }).catch(() => null);
    }
  } catch {
    directCaptured = null;
  }
}

if (directCaptured && (directCaptured.captchaDetected || directCaptured.authRedirected)) {
  // CRITICAL FAIL-CLOSED: NEVER fall through to passive_cdp (page.goto) when a risk/auth gate is active!
  ${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(directCaptured.captchaDetected)")}
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    pageUrl: TARGET_URL,
    finalUrl: directCaptured.finalUrl || TARGET_URL,
    authRedirected: Boolean(directCaptured.authRedirected),
    captchaDetected: Boolean(directCaptured.captchaDetected),
    captureMethod: "direct_fetch",
    responses: [],
    pagesCaptured: 0,
    truncated: true,
    stopReason: "empty_page",
    overflowSuggestedCsv: false,
    _forensics: _wxtzForensics,
  }), "utf8");
} else if (directCaptured && directCaptured.ok) {
  ${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "false")}
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    pageUrl: TARGET_URL,
    finalUrl: directCaptured.finalUrl || TARGET_URL,
    authRedirected: false,
    captchaDetected: false,
    captureMethod: "direct_fetch",
    responses: directCaptured.responses,
    pagesCaptured: directCaptured.pagesCaptured,
    truncated: Boolean(directCaptured.truncated),
    stopReason: directCaptured.stopReason || "completed",
    ...(directCaptured.pageSizeObserved > 0 ? { pageSizeObserved: directCaptured.pageSizeObserved } : {}),
    ...(directCaptured.totalReported > 0 ? { totalReported: directCaptured.totalReported } : {}),
    ...(directCaptured.newestItemEpochSec > 0 ? { newestItemEpochSec: directCaptured.newestItemEpochSec } : {}),
    ...(directCaptured.oldestItemEpochSec > 0 ? { oldestItemEpochSec: directCaptured.oldestItemEpochSec } : {}),
    overflowSuggestedCsv: Boolean(directCaptured.truncated),
    _forensics: _wxtzForensics,
  }), "utf8");
} else {
await page.cdp("Network.enable", { maxTotalBufferSize: 33554432, maxResourceBufferSize: 8388608 });
await page.events(); // clear stale events
await page.goto(TARGET_URL, { timeout: 35000 });
const seenReqIds = new Set();
let responses = [];
const drainResponses = async (waitWindowMs, minNewReqs = 1) => {
  const batchReqs = new Map();
  const finishedReqIds = new Set();
  const deadline = Date.now() + waitWindowMs;
  let lastMatchedAt = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const evs = await page.events();
    for (const ev of evs) {
      if (ev && ev.method === "Network.loadingFinished" && ev.params?.requestId) {
        finishedReqIds.add(String(ev.params.requestId));
      } else if (ev && ev.method === "Network.responseReceived" && ev.params && ev.params.response) {
        const reqId = String(ev.params.requestId);
        if (seenReqIds.has(reqId)) continue;
        const u = String(ev.params.response.url || "");
        const status = Number(ev.params.response.status || 0);
        if (matchesEndpoint(u)) {
          seenReqIds.add(reqId);
          batchReqs.set(reqId, { url: u, status });
          lastMatchedAt = Date.now();
        }
      }
    }
    const allFinished = batchReqs.size > 0 && [...batchReqs.keys()].every((id) => finishedReqIds.has(id));
    if (batchReqs.size >= minNewReqs && allFinished && lastMatchedAt > 0 && Date.now() - lastMatchedAt >= 350) break;
  }
  const added = [];
  for (const [requestId, meta] of batchReqs.entries()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await page.cdp("Network.getResponseBody", { requestId }, { timeout: 6000 });
        const rawText = res && res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : String(res?.body ?? "");
        let parsed = null;
        try { parsed = JSON.parse(rawText); } catch { parsed = { raw: rawText.slice(0, 500) }; }
        const entry = { url: meta.url, status: meta.status, body: parsed };
        responses.push(entry);
        added.push(entry);
        break;
      } catch {
        if (attempt === 0) await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
  return added;
};

let currentBatch = await drainResponses(WAIT_MS, URL_PATTERNS.length);
let pagesCaptured = 1;
let truncated = false;
let stopReason = "completed";
let pageSizeObserved = 0;

let maxTotal = 0;
let accCount = 0;
for (const r of currentBatch) {
  const m = extractPageMeta(r.body);
  if (m.total > maxTotal) maxTotal = m.total;
  if (m.count > accCount) accCount = m.count;
}
if (accCount > 0) pageSizeObserved = accCount;

// Upgrade page size (e.g. 10 -> 100 条/页) when total exceeds page 1 size and pagination size-changer is present
if (PAGINATE && PREFER_MAX_PAGE_SIZE && maxTotal > accCount && accCount < PAGE_SIZE_TARGET) {
  const switchedSize = await page.evaluate(async ({ curSize, targetMax }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof HTMLElement)) return false;
      const s = window.getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const changer = [...document.querySelectorAll("[class*='pagination-options-size-changer'], [class*='page-size'], [class*='size-changer']")].find(isVis);
    if (!changer) return 0;
    changer.scrollIntoView({ block: "center" });
    await new Promise((r) => setTimeout(r, 150));
    changer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    changer.click();
    await new Promise((r) => setTimeout(r, 320));
    const opts = [...document.querySelectorAll("[class*='-select-item-option'], [role='option'], li[class*='option']")]
      .filter(isVis)
      .map((el) => {
        const m = (el.textContent || "").match(/(\\d+)\\s*条\\/页/);
        return { el, size: m ? Number(m[1]) : 0 };
      })
      .filter((x) => x.size > curSize && x.size <= targetMax)
      .sort((a, b) => b.size - a.size);
    if (!opts[0]) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return 0;
    }
    opts[0].el.click();
    return opts[0].size;
  }, { curSize: accCount, targetMax: PAGE_SIZE_TARGET });

  if (switchedSize > 0) {
    const resizedBatch = await drainResponses(4800, 1);
    let resizedListCount = 0;
    let resizedTotal = 0;
    for (const r of resizedBatch) {
      const m = extractPageMeta(r.body);
      if (m.total > resizedTotal) resizedTotal = m.total;
      if (m.count > resizedListCount) resizedListCount = m.count;
    }
    if (resizedListCount > accCount || (resizedListCount > 0 && resizedListCount >= Math.min(maxTotal, switchedSize))) {
      // Replace page-1 list responses from initial 10/page load with the new resized page-1 responses
      const resizedSet = new Set(resizedBatch);
      const nonAuxPrior = new Set(currentBatch.filter((r) => extractPageMeta(r.body).isList));
      responses = responses.filter((r) => !nonAuxPrior.has(r) || resizedSet.has(r));
      currentBatch = resizedBatch;
      accCount = resizedListCount;
      if (resizedTotal > 0) maxTotal = resizedTotal;
      pageSizeObserved = resizedListCount;
    }
  }
}

let newestItemEpochSec = 0;
let oldestItemEpochSec = 0;
let prevPageMaxSec = null;
let descendingMonotonic = true;

const inspectBatchBounds = (batch) => {
  let batchMaxSec = null;
  let batchMinSec = null;
  let batchCount = 0;
  let batchParsed = 0;
  for (const r of batch) {
    const m = extractPageMeta(r.body);
    if (!m.isList) continue;
    if (m.count > batchCount) {
      batchCount = m.count;
      batchParsed = m.parsedCount;
      batchMaxSec = m.maxSec;
      batchMinSec = m.minSec;
    }
  }
  if (batchMaxSec !== null && (newestItemEpochSec === 0 || batchMaxSec > newestItemEpochSec)) {
    newestItemEpochSec = batchMaxSec;
  }
  if (batchMinSec !== null && (oldestItemEpochSec === 0 || batchMinSec < oldestItemEpochSec)) {
    oldestItemEpochSec = batchMinSec;
  }
  if (batchMaxSec !== null) {
    if (prevPageMaxSec !== null && batchMaxSec > prevPageMaxSec + 300) {
      descendingMonotonic = false;
    }
    prevPageMaxSec = batchMaxSec;
  }
  return { batchCount, batchParsed, batchMaxSec, batchMinSec };
};

let lastBounds = inspectBatchBounds(currentBatch);

const hitWatermarkCutoff = (b) =>
  STOP_BEFORE_SEC > 0 &&
  pagesCaptured >= MIN_PAGES_WATERMARK &&
  descendingMonotonic &&
  b.batchCount > 0 &&
  b.batchParsed === b.batchCount &&
  b.batchMaxSec !== null &&
  b.batchMaxSec < STOP_BEFORE_SEC;

let paginationAuthRedirected = false;
let paginationCaptchaDetected = false;
if (PAGINATE && MAX_PAGES > 1) {
  if (maxTotal > accCount && hitWatermarkCutoff(lastBounds)) {
    stopReason = "watermark_reached";
    truncated = false;
  } else {
    while (maxTotal > accCount && pagesCaptured < MAX_PAGES) {
      const stepOutcome = await page.evaluate(() => {
        const isVis = (el) => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const s = window.getComputedStyle(el);
          if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const isVerifyCenterActive = () => {
          if (window.__vc_is_render__ === true) return true;
          const nodes = document.querySelectorAll("#captcha_container, #vc_captcha_wrapper, #vc_loading, .captcha_verify_container, iframe[src*='verifycenter']");
          for (const el of nodes) {
            if (!(el instanceof HTMLElement) || isVis(el)) return true;
          }
          return false;
        };
        if (/\\/login|passport|account\\.jinritemai/i.test(String(location.href || ""))) {
          return { clicked: false, authRedirected: true, captchaDetected: false };
        }
        if (isVerifyCenterActive()) {
          return { clicked: false, authRedirected: false, captchaDetected: true };
        }
        const isDisabled = (el) =>
          Boolean(
            el.disabled ||
            el.getAttribute("aria-disabled") === "true" ||
            /(?:^|[-_\\s])disabled(?:$|[-_\\s])/i.test(el.className || ""),
          );
        const selectors = [
          "li.ecom-g-pagination-next",
          "li.aurora-pagination-next",
          "li.ant-pagination-next",
          "button.btn-next",
          "[class*='pagination-next']",
          "button[aria-label*='下一页']",
        ];
        for (const sel of selectors) {
          for (const el of document.querySelectorAll(sel)) {
            if (!isVis(el) || isDisabled(el)) continue;
            const innerBtn = el.querySelector("button, a");
            if (innerBtn && isDisabled(innerBtn)) continue;
            (innerBtn || el).click();
            return { clicked: true, authRedirected: false, captchaDetected: false };
          }
        }
        for (const el of document.querySelectorAll("button, li, a")) {
          if (!isVis(el) || isDisabled(el)) continue;
          const txt = (el.textContent || "").replace(/\\s+/g, "").trim();
          if (txt === "下一页") {
            el.click();
            return { clicked: true, authRedirected: false, captchaDetected: false };
          }
        }
        return { clicked: false, authRedirected: false, captchaDetected: false };
      });
      if (stepOutcome.authRedirected || stepOutcome.captchaDetected) {
        if (stepOutcome.authRedirected) paginationAuthRedirected = true;
        if (stepOutcome.captchaDetected) paginationCaptchaDetected = true;
        stopReason = "empty_page";
        truncated = true;
        break;
      }
      if (!stepOutcome.clicked) {
        stopReason = "next_button_missing";
        truncated = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
      const nextBatch = await drainResponses(4000, 1);
      const postClickRisk = await page.evaluate(() => {
        const isVis = (el) => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const s = window.getComputedStyle(el);
          if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const vcActive =
          window.__vc_is_render__ === true ||
          [...document.querySelectorAll("#captcha_container, #vc_captcha_wrapper, #vc_loading, .captcha_verify_container, iframe[src*='verifycenter']")].some(
            (el) => !(el instanceof HTMLElement) || isVis(el),
          );
        return {
          authRedirected: /\\/login|passport|account\\.jinritemai/i.test(String(location.href || "")),
          captchaDetected: vcActive,
        };
      }).catch(() => ({ authRedirected: false, captchaDetected: false }));
      if (postClickRisk.authRedirected || postClickRisk.captchaDetected) {
        if (postClickRisk.authRedirected) paginationAuthRedirected = true;
        if (postClickRisk.captchaDetected) paginationCaptchaDetected = true;
        stopReason = "empty_page";
        truncated = true;
        break;
      }
      if (nextBatch.length === 0) {
        stopReason = "empty_page";
        truncated = true;
        break;
      }
      pagesCaptured++;
      let pageAdded = 0;
      for (const r of nextBatch) {
        const m = extractPageMeta(r.body);
        if (m.total > maxTotal) maxTotal = m.total;
        if (m.count > pageAdded) pageAdded = m.count;
      }
      if (pageAdded <= 0) {
        stopReason = "empty_page";
        truncated = true;
        break;
      }
      accCount += pageAdded;
      lastBounds = inspectBatchBounds(nextBatch);
      if (hitWatermarkCutoff(lastBounds)) {
        stopReason = "watermark_reached";
        truncated = false;
        break;
      }
    }
    if (!truncated && stopReason !== "watermark_reached" && maxTotal > accCount) {
      stopReason = "max_pages_reached";
      truncated = true;
    }
  }
}

const pageDiag = await page.evaluate(() => {
  const txt = (document.body?.innerText || "").slice(0, 2000);
  const hasCaptchaDom = Boolean(
    window.__vc_is_render__ === true ||
    document.querySelector("#captcha_container, #vc_captcha_wrapper, #vc_loading, iframe[src*='verifycenter']"),
  );
  return {
    finalUrl: location.href,
    authRedirected: /\\/login|passport|扫码登录|账号登录/.test(location.href + " " + txt),
    captchaDetected: hasCaptchaDom || /安全验证|滑块验证|请完成验证/.test(txt),
  };
});
const passiveCaptchaHit = Boolean(pageDiag.captchaDetected || paginationCaptchaDetected);
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "passiveCaptchaHit")}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  pageUrl: TARGET_URL,
  ...pageDiag,
  authRedirected: Boolean(pageDiag.authRedirected || paginationAuthRedirected),
  captchaDetected: passiveCaptchaHit,
  captureMethod: "passive_cdp",
  responses,
  pagesCaptured,
  truncated,
  stopReason,
  ...(pageSizeObserved > 0 ? { pageSizeObserved } : {}),
  ...(maxTotal > 0 ? { totalReported: maxTotal } : {}),
  ...(newestItemEpochSec > 0 ? { newestItemEpochSec } : {}),
  ...(oldestItemEpochSec > 0 ? { oldestItemEpochSec } : {}),
  overflowSuggestedCsv: Boolean(truncated),
  _forensics: _wxtzForensics,
}), "utf8");
}
`,
        { egoBin, timeoutMs: Math.max(75_000, clampedMaxPages * 5000), sessionId, beforeInvoke: () => nodeLimiter.acquire(pageUrl) },
      );
      return ingestTransportForensics(
        `capturePassiveJson:${directFetchKind ?? "passive"}`,
        raw,
        { captchaDetected: raw.captchaDetected, authRedirected: raw.authRedirected },
      );
      };
      try {
        return await runOnce();
      } catch (err) {
        if (noAutoRecover || !isBrowserNetworkHangError(err)) throw err;
        const rec = await recoverBrowserNetwork({ allowAppRestart: false });
        if (!rec.recovered) throw err;
        return await runOnce();
      }
    },

    async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot> {
      const startedAt = Date.now();
      const raw = await runTransportScript<DoudianDeltaProbeSnapshot & { _forensics?: TransportForensicsPayload }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const startedAt = Date.now();
const LOGIN_URL_RE = /login|passport|account\\.jinritemai/i;
let curHref = await page.evaluate(() => location.href).catch(() => "");
let authBlockedBeforeProbe = LOGIN_URL_RE.test(curHref);
if (!authBlockedBeforeProbe && (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/"))) {
  await page.goto("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", { timeout: 35000 });
  curHref = await page.evaluate(() => location.href).catch(() => "");
  authBlockedBeforeProbe = LOGIN_URL_RE.test(curHref);
}
if (authBlockedBeforeProbe) {
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    ok: false,
    checkedAt: Date.now(),
    durationMs: Date.now() - startedAt,
    authRedirected: true,
    captchaDetected: false,
    stockUpOrders: 0,
    aftersaleWaitAuditCount: 0,
    aftersalePlatformAutoCount: 0,
    aftersaleAggregateTotal: 0,
    parcelTotal: 0,
    parcelAnomalyCount: 0,
  }), "utf8");
} else {
const res = await page.evaluate(async ({ exceptionSubTypes }) => {
  ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
  const nowSec = Math.floor(Date.now() / 1000);
  const start14d = nowSec - 14 * 86400;
  // Batch 1 (2 lightweight count endpoints)
  const [tabCntRes, afCntRes] = await Promise.all([
    safeFetchJson("/api/order/tabcnt?tabcnt_version=v1&tab=stock_up", { credentials: "include" }, 10000),
    safeFetchJson("/shopuser/aftersale/counts?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg", { credentials: "include" }, 10000),
  ]);
  const b1Auth = Boolean(tabCntRes?.authRedirected || afCntRes?.authRedirected);
  const b1Captcha = Boolean(tabCntRes?.captchaDetected || afCntRes?.captchaDetected || isVerifyCenterActive());
  if (b1Auth || b1Captcha) {
    return {
      ok: false,
      checkedAt: Date.now(),
      authRedirected: b1Auth,
      captchaDetected: b1Captcha,
    };
  }
  await new Promise((r) => setTimeout(r, 120));
  if (isVerifyCenterActive() || /login|passport|account\\.jinritemai/i.test(String(location.href || ""))) {
    const authNow = /login|passport|account\\.jinritemai/i.test(String(location.href || ""));
    return {
      ok: false,
      checkedAt: Date.now(),
      authRedirected: authNow,
      captchaDetected: !authNow,
    };
  }
  // Batch 2 (3 staggered endpoints after 120ms pause)
  const [fastTagRes, excAggrRes, afPeekRes] = await Promise.all([
    safeFetchJson("/shopuser/power/getPackageFastTagInfo?action=0&deliveryTimeStart=" + start14d + "&deliveryTimeEnd=" + nowSec + "&appid=1", {
      credentials: "include",
      headers: { "Package-Version": "v4" },
    }, 10000),
    safeFetchJson("/shopuser/power/getExceptionPackageAggr?deliveryTimeStart=" + start14d + "&deliveryTimeEnd=" + nowSec +
      "&exceptionSubType=" + encodeURIComponent(exceptionSubTypes) +
      "&dealState=PENDING&exceptionStatus=work&packageState=&hasCompensationAmount=0&specialTag=0&page=1&pageSize=10&appid=1", {
      credentials: "include",
      headers: { "Package-Version": "v4" },
    }, 10000),
    safeFetchJson("/after_sale/pc/list?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg&page=1&pageSize=1", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pageSize: 1,
        page: 1,
        order_by: ["apply_time desc"],
        apply_time_start: start14d,
        apply_time_end: nowSec,
        conf_version: "v13",
        search_receiver: "",
        after_sale_status: "",
        after_sale_type: "",
        shop_hit_gray_info: { list_v1: { hit: true } },
      }),
    }, 10000),
  ]);
  const all = [tabCntRes, afCntRes, fastTagRes, excAggrRes, afPeekRes];
  const authRedirected = all.some((r) => Boolean(r?.authRedirected));
  const captchaDetected = all.some((r) => Boolean(r?.captchaDetected));
  const ok = !authRedirected && !captchaDetected && tabCntRes.ok && afCntRes.ok && fastTagRes.ok && afPeekRes.ok;

  const ordData = tabCntRes.body?.data || {};
  const afData = afCntRes.body?.data || {};
  const tagData = fastTagRes.body?.data || {};
  const excList = Array.isArray(excAggrRes.body?.data) ? excAggrRes.body.data : [];
  const afPeekItems = Array.isArray(afPeekRes.body?.data?.items)
    ? afPeekRes.body.data.items
    : Array.isArray(afPeekRes.body?.data?.list)
      ? afPeekRes.body.data.list
      : Array.isArray(afPeekRes.body?.data)
        ? afPeekRes.body.data
        : [];
  const afPeekHead = afPeekItems[0] || null;
  const afInfo = afPeekHead?.after_sale_info || afPeekHead?.aftersale_info || {};
  const headAfId = afPeekHead
    ? String(
        afInfo.after_sale_id ??
          afInfo.aftersale_id ??
          afPeekHead.after_sale_id ??
          afPeekHead.aftersale_id ??
          afPeekHead.id ??
          afPeekHead.related_id ??
          "",
      ).trim()
    : "";
  const headAfStatus = afInfo.after_sale_status ?? afInfo.aftersale_status ?? afPeekHead?.after_sale_status ?? "";
  const headAfUpdated = afInfo.update_time ?? afInfo.apply_time ?? afPeekHead?.update_time ?? "";
  const latestAftersaleId = headAfId ? [headAfId, String(headAfStatus || ""), String(headAfUpdated || "")].join(":") : "";

  const toNum = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const aftersaleListTotal = afPeekRes.ok
    ? toNum(afPeekRes.body?.total ?? afPeekRes.body?.data?.total ?? afPeekItems.length)
    : undefined;
  const waitAudit = toNum(afData.wait_shop_audit_aggregate_count ?? afData.all_audit);
  const platformAuto = toNum(afData.platform_auto_deal_aggregate_count);
  const aggParts = [
    afData.wait_shop_audit_aggregate_count,
    afData.wait_shop_receive_or_send_aggregate_count,
    afData.wait_user_deal_aggregate_count,
    afData.dispute_aggregate_count,
    afData.platform_auto_deal_aggregate_count,
  ].map((v) => Number(v || 0));
  const hasAnyAgg = [
    "wait_shop_audit_aggregate_count",
    "wait_shop_receive_or_send_aggregate_count",
    "wait_user_deal_aggregate_count",
    "dispute_aggregate_count",
    "platform_auto_deal_aggregate_count",
  ].some((k) => afData[k] !== undefined);
  const aftersaleAggregateTotal = hasAnyAgg ? aggParts.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0) : undefined;
  const parcelAnomalyCount = excAggrRes.ok
    ? excList.reduce((acc, item) => acc + (Number.isFinite(Number(item?.exceptionSubTypeCount)) ? Number(item.exceptionSubTypeCount) : 0), 0)
    : undefined;

  return {
    ok,
    checkedAt: Date.now(),
    ...(toNum(ordData.stock_up) !== undefined ? { stockUpOrders: toNum(ordData.stock_up) } : {}),
    ...(toNum(ordData.exp_ship) !== undefined ? { expShipOrders: toNum(ordData.exp_ship) } : {}),
    ...(waitAudit !== undefined ? { aftersaleWaitAuditCount: waitAudit } : {}),
    ...(platformAuto !== undefined ? { aftersalePlatformAutoCount: platformAuto } : {}),
    ...(aftersaleAggregateTotal !== undefined ? { aftersaleAggregateTotal } : {}),
    ...(aftersaleListTotal !== undefined ? { aftersaleListTotal } : {}),
    ...(afPeekRes.ok ? { latestAftersaleId } : {}),
    ...(toNum(tagData.Total) !== undefined ? { parcelTotal: toNum(tagData.Total) } : {}),
    ...(toNum(tagData.ShippedCount) !== undefined ? { parcelShippedCount: toNum(tagData.ShippedCount) } : {}),
    ...(toNum(tagData.SignedCount) !== undefined ? { parcelSignedCount: toNum(tagData.SignedCount) } : {}),
    ...(parcelAnomalyCount !== undefined ? { parcelAnomalyCount } : {}),
    authRedirected,
    captchaDetected,
  };
}, { exceptionSubTypes: ${JSON.stringify(ALL_PARCEL_EXCEPTION_SUBTYPES)} });
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(res?.captchaDetected)")}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ...res,
  durationMs: Date.now() - startedAt,
  _forensics: _wxtzForensics,
}), "utf8");
}
`,
        { egoBin, timeoutMs: 25_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/api/order/tabcnt") },
      );
      const clean = ingestTransportForensics(
        "runDeltaProbe",
        raw,
        { captchaDetected: raw.captchaDetected, authRedirected: raw.authRedirected },
      );
      return { ...clean, durationMs: clean.durationMs ?? Date.now() - startedAt };
    },

    async captureMultiplexedSweep({ lookbackDays = 14, parcelSignedLookbackDays = 14 } = {}) {
      const clampedLookback = Math.max(1, Math.min(29, Math.floor(lookbackDays)));
      const clampedSignedLookback = Math.max(0, Math.min(29, Math.floor(parcelSignedLookbackDays)));
      const raw = await runTransportScript<{
        authRedirected: boolean;
        captchaDetected: boolean;
        durationMs: number;
        goods: PassiveCaptureResult;
        orders: PassiveCaptureResult;
        aftersales: PassiveCaptureResult;
        parcels: PassiveCaptureResult;
        addresses: PassiveCaptureResult;
        bills: PassiveCaptureResult;
        _forensics?: TransportForensicsPayload;
      }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const startedAt = Date.now();
const LOGIN_URL_RE = /login|passport|account\\.jinritemai/i;
let curHref = await page.evaluate(() => location.href).catch(() => "");
let authBlockedBeforeSweep = LOGIN_URL_RE.test(curHref);
if (!authBlockedBeforeSweep && (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/"))) {
  await page.goto("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", { timeout: 35000 });
  curHref = await page.evaluate(() => location.href).catch(() => "");
  authBlockedBeforeSweep = LOGIN_URL_RE.test(curHref);
}
if (authBlockedBeforeSweep) {
  const mkAuthEmpty = (pageUrl) => ({
    pageUrl,
    finalUrl: curHref || pageUrl,
    authRedirected: true,
    captchaDetected: false,
    captureMethod: "direct_fetch",
    responses: [],
    pagesCaptured: 0,
    truncated: true,
    stopReason: "empty_page",
    overflowSuggestedCsv: false,
  });
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    authRedirected: true,
    captchaDetected: false,
    durationMs: Date.now() - startedAt,
    goods: mkAuthEmpty("https://fxg.jinritemai.com/ffa/g/list"),
    orders: mkAuthEmpty("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up"),
    aftersales: mkAuthEmpty("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list"),
    parcels: mkAuthEmpty("https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter"),
    addresses: mkAuthEmpty("https://fxg.jinritemai.com/ffa/morder/logistics/address-list"),
    bills: mkAuthEmpty("https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping"),
  }), "utf8");
} else {
const sweep = await page.evaluate(async ({ lookbackDays, signedLookbackDays }) => {
  ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
  ${buildInPageMetaParserSnippet()}
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - lookbackDays * 86400;
  const signedStartSec = signedLookbackDays > 0 ? nowSec - signedLookbackDays * 86400 : 0;
  const href = location.href;
  const sharedRiskStop = { captcha: false, auth: false };

  const checkBizOk = (body) => {
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    const rawCode = body.code ?? body.st ?? body.err_no ?? body.errno;
    if (rawCode === undefined || rawCode === null) return true;
    const codeStr = String(rawCode).trim();
    return codeStr === "0" || codeStr === "";
  };

  const makeEmpty = (pageUrl, authRedirected = false, captchaDetected = false) => ({
    pageUrl,
    finalUrl: href,
    authRedirected,
    captchaDetected,
    captureMethod: "direct_fetch",
    responses: [],
    pagesCaptured: 0,
    truncated: authRedirected || captchaDetected,
    stopReason: authRedirected || captchaDetected ? "empty_page" : "completed",
    overflowSuggestedCsv: false,
  });

  async function fetchDomain(domainUrl, pageSize, maxPages, buildPageSpec, extraPage0Url) {
    const responses = [];
    let pagesCaptured = 0;
    let accCount = 0;
    let maxTotal = 0;
    let newestItemEpochSec = 0;
    let oldestItemEpochSec = 0;
    let truncated = false;
    let stopReason = "completed";

    for (let idx = 0; idx < maxPages; idx++) {
      if (sharedRiskStop.captcha || sharedRiskStop.auth || isVerifyCenterActive()) {
        if (isVerifyCenterActive()) sharedRiskStop.captcha = true;
        return makeEmpty(domainUrl, sharedRiskStop.auth, sharedRiskStop.captcha);
      }
      if (idx > 0) await sleepIn(250);
      if (sharedRiskStop.captcha || sharedRiskStop.auth || isVerifyCenterActive()) {
        if (isVerifyCenterActive()) sharedRiskStop.captcha = true;
        return makeEmpty(domainUrl, sharedRiskStop.auth, sharedRiskStop.captcha);
      }
      const spec = buildPageSpec(idx);
      const r = await safeFetchJson(spec.url, spec.init);
      if (r.captchaDetected || r.authRedirected) {
        if (r.captchaDetected) sharedRiskStop.captcha = true;
        if (r.authRedirected) sharedRiskStop.auth = true;
        return makeEmpty(domainUrl, Boolean(r.authRedirected), Boolean(r.captchaDetected));
      }
      if (!r.ok || !checkBizOk(r.body)) {
        if (idx === 0) return makeEmpty(domainUrl, false, false);
        truncated = true;
        stopReason = "empty_page";
        break;
      }
      const meta = parseMeta(r.body);
      if (!meta.isList) {
        if (idx === 0) return makeEmpty(domainUrl, false, false);
        truncated = true;
        stopReason = "empty_page";
        break;
      }
      responses.push({ url: new URL(spec.url, location.origin).href, status: 200, body: r.body });
      pagesCaptured++;
      accCount += meta.count;
      if (meta.total > maxTotal) maxTotal = meta.total;
      if (meta.maxSec !== null && (newestItemEpochSec === 0 || meta.maxSec > newestItemEpochSec)) newestItemEpochSec = meta.maxSec;
      if (meta.minSec !== null && (oldestItemEpochSec === 0 || meta.minSec < oldestItemEpochSec)) oldestItemEpochSec = meta.minSec;

      if (idx === 0 && extraPage0Url) {
        if (sharedRiskStop.captcha || sharedRiskStop.auth || isVerifyCenterActive()) {
          if (isVerifyCenterActive()) sharedRiskStop.captcha = true;
          return makeEmpty(domainUrl, sharedRiskStop.auth, sharedRiskStop.captcha);
        }
        const extra = await safeFetchJson(extraPage0Url.url, extraPage0Url.init);
        if (extra.captchaDetected || extra.authRedirected) {
          if (extra.captchaDetected) sharedRiskStop.captcha = true;
          if (extra.authRedirected) sharedRiskStop.auth = true;
          return makeEmpty(domainUrl, Boolean(extra.authRedirected), Boolean(extra.captchaDetected));
        }
        if (extra.ok && extra.body && typeof extra.body === "object") {
          responses.push({ url: new URL(extraPage0Url.url, location.origin).href, status: 200, body: extra.body });
        }
      }

      if (meta.count === 0 || meta.hasMore === false || (maxTotal > 0 && accCount >= maxTotal) || (maxTotal === 0 && meta.count < pageSize)) {
        stopReason = "completed";
        truncated = false;
        break;
      }
      if (pagesCaptured >= maxPages) {
        if ((maxTotal > 0 && accCount < maxTotal) || (maxTotal === 0 && meta.count >= pageSize)) {
          stopReason = "max_pages_reached";
          truncated = true;
        }
      }
    }

    return {
      pageUrl: domainUrl,
      finalUrl: href,
      authRedirected: false,
      captchaDetected: false,
      captureMethod: "direct_fetch",
      responses,
      pagesCaptured,
      truncated,
      stopReason,
      pageSizeObserved: pageSize,
      ...(maxTotal > 0 ? { totalReported: maxTotal } : {}),
      ...(newestItemEpochSec > 0 ? { newestItemEpochSec } : {}),
      ...(oldestItemEpochSec > 0 ? { oldestItemEpochSec } : {}),
      overflowSuggestedCsv: Boolean(truncated),
    };
  }

  const streamTasks = [
    () =>
      fetchDomain(
        "https://fxg.jinritemai.com/ffa/g/list",
        100,
        10,
        (idx) => ({
          url: "/product/tproduct/list?page=" + idx + "&pageSize=100&draft_status=0&tab=all&business_type=4&is_online=1&not_for_sale_search_type=1&from_mng=1&need_auto_rectify_info=true&need_pay_no_stock_skus=true&need_sku=1&order_field=audit_time&sort=desc&appid=1&_bid=ffa_goods",
          init: { credentials: "include" },
        }),
        null,
      ),
    () =>
      fetchDomain(
        "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up",
        100,
        10,
        (idx) => ({
          url: "/api/order/searchlist?page=" + idx + "&pageSize=100&order_status=stock_up&order_by=create_time&order=desc&tab=stock_up&source=shop_order_view_upgrade",
          init: { credentials: "include" },
        }),
        null,
      ),
    () =>
      fetchDomain(
        "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
        100,
        10,
        (idx) => ({
          url: "/after_sale/pc/list?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg&page=" + (idx + 1) + "&pageSize=100",
          init: {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              pageSize: 100,
              page: idx + 1,
              order_by: ["apply_time desc"],
              apply_time_start: startSec,
              apply_time_end: nowSec,
              conf_version: "v13",
              search_receiver: "",
              after_sale_status: "",
              after_sale_type: "",
              shop_hit_gray_info: { list_v1: { hit: true } },
            }),
          },
        }),
        null,
      ),
    () =>
      fetchDomain(
        "https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter",
        100,
        10,
        (idx) => ({
          url: "/shopuser/power/getPackageList?deliveryTimeStart=" + startSec + "&deliveryTimeEnd=" + nowSec + "&orderColumn=delivery_time&orderType=2&queryType=0&hasCompensationAmount=0&exceptionSubType=&page=" + (idx + 1) + "&pageSize=100&appid=1",
          init: { credentials: "include", headers: { "Package-Version": "v4" } },
        }),
        null,
      ),
    () =>
      signedStartSec > 0
        ? fetchDomain(
            "https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter",
            100,
            10,
            (idx) => ({
              url: "/shopuser/power/getPackageList?deliveryTimeStart=" + signedStartSec + "&deliveryTimeEnd=" + nowSec + "&orderColumn=delivery_time&orderType=2&queryType=0&hasCompensationAmount=0&exceptionSubType=&packageState=3&page=" + (idx + 1) + "&pageSize=100&appid=1",
              init: { credentials: "include", headers: { "Package-Version": "v4" } },
            }),
            null,
          )
        : Promise.resolve(null),
    () =>
      fetchDomain(
        "https://fxg.jinritemai.com/ffa/morder/logistics/address-list",
        200,
        5,
        (idx) => ({
          url: "/shopuser/tshopuser/getAfterSaleList?sort=1&page=" + (idx + 1) + "&pageSize=200&abnormal_address=0&_bid=ffa_order&aid=4272",
          init: { credentials: "include" },
        }),
        { url: "/shopuser/tshopuser/shopAddressPreCheck?_bid=ffa_order&aid=4272", init: { credentials: "include" } },
      ),
    () =>
      fetchDomain(
        "https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping",
        200,
        10,
        (idx) => ({
          url: "/api/sc/onlinedeliver/settlement/QuerySettlementList?page=" + (idx + 1) + "&pageSize=200&bizCodes=ONLINE-DELIVER&settleTimeStart=" + startSec + "&settleTimeEnd=" + nowSec + "&_bid=settlement_fxg",
          init: { credentials: "include" },
        }),
        null,
      ),
  ];

  // Bounded concurrency worker pool (max 2 concurrent streams)
  const streamResults = new Array(streamTasks.length).fill(null);
  let nextStreamIdx = 0;
  const runStreamWorker = async () => {
    while (nextStreamIdx < streamTasks.length) {
      const idx = nextStreamIdx++;
      streamResults[idx] = await streamTasks[idx]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, streamTasks.length) }, () => runStreamWorker()));
  const [goods, orders, aftersales, parcelsBase, signedParcels, addresses, bills] = streamResults;

  const parcels = signedParcels
    ? {
        ...parcelsBase,
        authRedirected: Boolean(parcelsBase.authRedirected || signedParcels.authRedirected),
        captchaDetected: Boolean(parcelsBase.captchaDetected || signedParcels.captchaDetected),
        responses: signedParcels.responses.length > 0
          ? [...parcelsBase.responses, ...signedParcels.responses]
          : parcelsBase.responses,
        pagesCaptured: (parcelsBase.pagesCaptured || 0) + (signedParcels.pagesCaptured || 0),
        truncated: Boolean(parcelsBase.truncated || signedParcels.truncated),
      }
    : parcelsBase;

  const domains = [goods, orders, aftersales, parcels, addresses, bills];
  return {
    authRedirected: domains.some((d) => Boolean(d.authRedirected)),
    captchaDetected: domains.some((d) => Boolean(d.captchaDetected)),
    goods,
    orders,
    aftersales,
    parcels,
    addresses,
    bills,
  };
}, { lookbackDays: ${clampedLookback}, signedLookbackDays: ${clampedSignedLookback} });
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(sweep?.captchaDetected)")}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ...sweep,
  durationMs: Date.now() - startedAt,
  _forensics: _wxtzForensics,
}), "utf8");
}
`,
        { egoBin, timeoutMs: 60_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/api/order/searchlist") },
      );
      return ingestTransportForensics(
        "captureMultiplexedSweep",
        raw,
        { captchaDetected: raw.captchaDetected, authRedirected: raw.authRedirected },
      );
    },

    async queryAftersalesByOrderIds(orderIds: readonly string[]): Promise<PassiveCaptureResult> {
      const cleanIds = [...new Set(orderIds.map((s) => String(s).trim()).filter(Boolean))];
      const pageUrl = "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list";
      if (cleanIds.length === 0) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          captureMethod: "direct_fetch",
          responses: [],
          pagesCaptured: 0,
          truncated: false,
          stopReason: "completed",
        };
      }
      const raw = await runTransportScript<PassiveCaptureResult & { _forensics?: TransportForensicsPayload }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const TARGET_IDS = ${JSON.stringify(cleanIds)};
const PAGE_URL = ${JSON.stringify(pageUrl)};
let curHref = await page.evaluate(() => location.href).catch(() => "");
if (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/") || /\\/login|passport/i.test(curHref)) {
  await page.goto(PAGE_URL, { timeout: 35000 });
}
const res = await page.evaluate(async ({ ids, pageUrl }) => {
  ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
  ${buildInPageMetaParserSnippet()}
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const responses = [];
  let pagesCaptured = 0;
  let totalReported = 0;
  let truncated = false;
  let stopReason = "completed";

  for (let offset = 0; offset < ids.length; offset += 80) {
    if (offset > 0) await sleepIn(120);
    const chunk = ids.slice(offset, offset + 80);
    const searchId = chunk.join(",");
    for (let p = 1; p <= 5; p++) {
      if (p > 1) await sleepIn(100);
      const reqUrl = "/after_sale/pc/list?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg&page=" + p + "&pageSize=100";
      const r = await safeFetchJson(reqUrl, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pageSize: 100,
          page: p,
          order_by: ["apply_time desc"],
          conf_version: "v13",
          search_id: searchId,
          search_receiver: "",
          after_sale_status: "",
          after_sale_type: "",
          shop_hit_gray_info: { list_v1: { hit: true } },
        }),
      });
      if (r.captchaDetected || r.authRedirected) {
        return {
          pageUrl,
          finalUrl: location.href,
          authRedirected: Boolean(r.authRedirected),
          captchaDetected: Boolean(r.captchaDetected),
          captureMethod: "direct_fetch",
          responses: [],
          pagesCaptured: 0,
          truncated: true,
          stopReason: "empty_page",
        };
      }
      if (!r.ok || !r.body || typeof r.body !== "object") {
        truncated = true;
        stopReason = "empty_page";
        break;
      }
      const meta = parseMeta(r.body);
      if (!meta.isList) {
        truncated = true;
        stopReason = "empty_page";
        break;
      }
      responses.push({ url: new URL(reqUrl, location.origin).href, status: 200, body: r.body });
      pagesCaptured++;
      totalReported += meta.total > 0 ? meta.total : meta.count;
      if (meta.hasMore === false || meta.count < 100) break;
    }
  }
  return {
    pageUrl,
    finalUrl: location.href,
    authRedirected: false,
    captchaDetected: false,
    captureMethod: "direct_fetch",
    responses,
    pagesCaptured,
    truncated,
    stopReason,
    pageSizeObserved: 100,
    ...(totalReported > 0 ? { totalReported } : {}),
  };
}, { ids: TARGET_IDS, pageUrl: PAGE_URL });
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(res?.captchaDetected)")}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ...res, _forensics: _wxtzForensics }), "utf8");
`,
        { egoBin, timeoutMs: 45_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/after_sale/pc/list") },
      );
      return ingestTransportForensics(
        "queryAftersalesByOrderIds",
        raw,
        { captchaDetected: raw.captchaDetected, authRedirected: raw.authRedirected },
      );
    },

    async fetchProductSkuPreview(productId: string) {
      const cleanId = String(productId ?? "").trim();
      if (!cleanId) {
        return { ok: false, productId: cleanId, error: "productId 不能为空" };
      }
      const raw = await runTransportScript<{
        ok: boolean;
        productId: string;
        body?: unknown;
        authRedirected?: boolean;
        captchaDetected?: boolean;
        error?: string;
        _forensics?: TransportForensicsPayload;
      }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const PROD_ID = ${JSON.stringify(cleanId)};
let curHref = await page.evaluate(() => location.href).catch(() => "");
if (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/") || /\\/login|passport/i.test(curHref)) {
  await page.goto("https://fxg.jinritemai.com/ffa/g/list", { timeout: 35000 });
}
const res = await page.evaluate(async ({ productId }) => {
  ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
  const url = "/product/tproduct/previewOnline?product_id=" + encodeURIComponent(productId) + "&need_live_status=true&appid=1&_bid=ffa_goods";
  const r = await safeFetchJson(url, { credentials: "include" });
  if (r.captchaDetected || r.authRedirected) {
    return {
      ok: false,
      productId,
      authRedirected: Boolean(r.authRedirected),
      captchaDetected: Boolean(r.captchaDetected),
      error: r.reason || (r.authRedirected ? "抖店登录已失效" : "触发抖店安全验证"),
    };
  }
  if (!r.ok || !r.body || typeof r.body !== "object") {
    return { ok: false, productId, error: r.reason || "previewOnline 请求失败" };
  }
  const code = r.body.code ?? r.body.st ?? r.body.err_no ?? r.body.errno;
  if (code !== undefined && code !== null && String(code) !== "0") {
    return { ok: false, productId, body: r.body, error: String(r.body.msg || r.body.message || ("previewOnline 返回错误码 " + code)) };
  }
  return { ok: true, productId, body: r.body, authRedirected: false, captchaDetected: false };
}, { productId: PROD_ID });
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(res?.captchaDetected)")}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ...res, _forensics: _wxtzForensics }), "utf8");
`,
        { egoBin, timeoutMs: 30_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/product/tproduct/previewOnline") },
      );
      return ingestTransportForensics(
        "fetchProductSkuPreview",
        raw,
        { captchaDetected: raw.captchaDetected, authRedirected: raw.authRedirected },
      );
    },

    async executeDirectStockUpdate({ productId, skuId, skuCode, specDetailIds, stepStockNum, currentStock, targetStock, reqToken }) {
      checkWriteAllowed("stock_update");
      const cleanProductId = String(productId ?? "").trim();
      const cleanSkuId = String(skuId ?? "").trim();
      const cleanSkuCode = String(skuCode ?? "").trim();
      const cleanReqToken = String(reqToken ?? "").trim();
      const safeCurrent = Math.max(0, Math.floor(currentStock));
      const safeTarget = Math.max(0, Math.floor(targetStock));
      const safeStep = Math.max(0, Math.floor(stepStockNum));

      if (!cleanProductId || !cleanSkuId || !cleanReqToken) {
        return {
          ok: false,
          skuCode: cleanSkuCode,
          ...(cleanProductId ? { productId: cleanProductId } : {}),
          previousStock: safeCurrent,
          error: "直连改库存缺少 productId / skuId / reqToken",
        };
      }
      if (safeTarget === safeCurrent) {
        return {
          ok: true,
          skuCode: cleanSkuCode,
          productId: cleanProductId,
          previousStock: safeCurrent,
          readbackStock: safeCurrent,
        };
      }

      const raw = await runTransportScript<StockDrawerExecutionResult & { _forensics?: TransportForensicsPayload }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const PARAMS = ${JSON.stringify({
          productId: cleanProductId,
          skuId: cleanSkuId,
          skuCode: cleanSkuCode,
          specDetailIds: String(specDetailIds ?? ""),
          stepStockNum: safeStep,
          currentStock: safeCurrent,
          targetStock: safeTarget,
          reqToken: cleanReqToken,
        })};
let curHref = await page.evaluate(() => location.href).catch(() => "");
if (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/") || /\\/login|passport/i.test(curHref)) {
  await page.goto("https://fxg.jinritemai.com/ffa/g/list", { timeout: 35000 });
}
const res = await page.evaluate(async (p) => {
  ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const parseSpecIds = (raw) => {
    const s = String(raw || "").trim();
    if (!s) return [];
    if (s.startsWith("[")) {
      try {
        const arr = JSON.parse(s);
        if (Array.isArray(arr)) return arr;
      } catch {}
    }
    const parts = s.split(/[,|\\s]+/).filter(Boolean);
    return parts.every((x) => /^\\d+$/.test(x) && Number.isSafeInteger(Number(x)))
      ? parts.map((x) => Number(x))
      : parts;
  };
  const skuIdVal = /^\\d+$/.test(p.skuId) && Number.isSafeInteger(Number(p.skuId)) ? Number(p.skuId) : p.skuId;
  const delta = Math.abs(p.targetStock - p.currentStock);
  const operateType = p.targetStock >= p.currentStock ? 1 : 2;
  const payload = {
    product_id: p.productId,
    req_token: p.reqToken,
    stock_incremental: true,
    channel_type: "10",
    operation_id: "sku_edit_" + Date.now() + "_" + Math.floor(Math.random() * 10000),
    stock_items: [
      {
        sku_id: skuIdVal,
        sku_type: 0,
        spec_detail_ids: parseSpecIds(p.specDetailIds),
        stock_num: p.targetStock,
        step_stock_num: p.stepStockNum,
        stock_inc_info: {
          stock_base_num: p.currentStock,
          stock_inc_num: delta,
          operate_type: operateType,
        },
      },
    ],
  };

  const updRes = await safeFetchJson("/product/tproduct/updateStock?appid=1&_bid=ffa_goods", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (updRes.captchaDetected || updRes.authRedirected) {
    return {
      ok: false,
      skuCode: p.skuCode,
      productId: p.productId,
      previousStock: p.currentStock,
      error: updRes.authRedirected ? "抖店登录已失效，已中止库存写入" : "触发抖店安全验证，已中止库存写入",
    };
  }
  if (!updRes.ok || !updRes.body || typeof updRes.body !== "object") {
    return {
      ok: false,
      skuCode: p.skuCode,
      productId: p.productId,
      previousStock: p.currentStock,
      error: updRes.reason || "updateStock 请求失败",
    };
  }
  const rawCode = updRes.body.code ?? updRes.body.st ?? updRes.body.err_no ?? updRes.body.errno;
  const codeNum = Number(rawCode ?? 0);
  if (codeNum === 30001) {
    let completed = false;
    for (let i = 0; i < 30; i++) {
      await sleepIn(1000);
      const pollRes = await safeFetchJson(
        "/product/tproduct/checkReqComplete?req_token=" + encodeURIComponent(p.reqToken) + "&appid=1&_bid=ffa_goods",
        { credentials: "include" },
      );
      if (pollRes.captchaDetected || pollRes.authRedirected) {
        return {
          ok: false,
          skuCode: p.skuCode,
          productId: p.productId,
          previousStock: p.currentStock,
          error: pollRes.authRedirected ? "轮询库存任务时登录失效" : "轮询库存任务时触发安全验证",
        };
      }
      const st = Number(pollRes.body?.data?.status ?? 0);
      if (st === 2) { completed = true; break; }
      if (st === 3 || st === -1) {
        return {
          ok: false,
          skuCode: p.skuCode,
          productId: p.productId,
          previousStock: p.currentStock,
          error: String(pollRes.body?.data?.msg || pollRes.body?.msg || "抖店异步库存任务执行失败"),
        };
      }
    }
    if (!completed) {
      return {
        ok: false,
        skuCode: p.skuCode,
        productId: p.productId,
        previousStock: p.currentStock,
        error: "等待 checkReqComplete 超时（30s），未确认库存生效",
      };
    }
  } else if (codeNum !== 0) {
    return {
      ok: false,
      skuCode: p.skuCode,
      productId: p.productId,
      previousStock: p.currentStock,
      error: String(updRes.body.msg || updRes.body.message || ("updateStock 返回错误码 " + rawCode)),
    };
  }

  // Mandatory readback verification via previewOnline
  const rbRes = await safeFetchJson(
    "/product/tproduct/previewOnline?product_id=" + encodeURIComponent(p.productId) + "&need_live_status=true&appid=1&_bid=ffa_goods",
    { credentials: "include" },
  );
  if (rbRes.captchaDetected || rbRes.authRedirected) {
    return {
      ok: false,
      skuCode: p.skuCode,
      productId: p.productId,
      previousStock: p.currentStock,
      error: rbRes.authRedirected
        ? "AUTH_EXPIRED: 改后 previewOnline 读回时抖店登录已失效"
        : "CAPTCHA_REQUIRED: 改后 previewOnline 读回时触发抖店安全验证",
    };
  }
  if (!rbRes.ok || !rbRes.body || typeof rbRes.body !== "object") {
    return {
      ok: false,
      skuCode: p.skuCode,
      productId: p.productId,
      previousStock: p.currentStock,
      error: rbRes.reason || "改后 previewOnline 读回校验失败",
    };
  }
  const specs = Array.isArray(rbRes.body?.data?.spec_prices) ? rbRes.body.data.spec_prices : [];
  const matchedSku =
    specs.find((s) => String(s?.id ?? s?.sku_id ?? "") === p.skuId) ||
    specs.find((s) => String(s?.code ?? "").trim().toUpperCase() === p.skuCode.toUpperCase());
  const readbackStock = matchedSku && Number.isFinite(Number(matchedSku.stock_num)) ? Number(matchedSku.stock_num) : undefined;
  const ok = readbackStock === p.targetStock;
  return {
    ok,
    skuCode: p.skuCode,
    productId: p.productId,
    previousStock: p.currentStock,
    ...(readbackStock !== undefined ? { readbackStock } : {}),
    ...(!ok ? { error: "previewOnline 读回库存不一致（期望 " + p.targetStock + "，实际 " + String(readbackStock) + "）" } : {}),
  };
}, PARAMS);
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(res?.error && /CAPTCHA|安全验证/.test(String(res.error)))")}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ...res, _forensics: _wxtzForensics }), "utf8");
`,
        { egoBin, timeoutMs: 65_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/product/tproduct/updateStock") },
      );
      return ingestTransportForensics(
        "executeDirectStockUpdate",
        raw,
        {
          captchaDetected: Boolean(raw.error && /CAPTCHA|安全验证/.test(raw.error)),
          authRedirected: Boolean(raw.error && /AUTH_EXPIRED|登录已失效|登录失效/.test(raw.error)),
        },
      );
    },

    async drainFrontierEvents() {
      return runTransportScript<{
        installed: boolean;
        wsReadyState: number | null;
        events: FrontierPushEvent[];
      }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const curHref = await page.evaluate(() => location.href).catch(() => "");
let out = { installed: false, wsReadyState: null, events: [] };
if (curHref && curHref.startsWith("https://fxg.jinritemai.com/") && !/\\/login|passport/i.test(curHref)) {
  out = await page.evaluate(() => ${buildFrontierInstallAndDrainSnippet()}).catch(() => out);
}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(out), "utf8");
`,
        { egoBin, timeoutMs: 15_000, sessionId },
      );
    },

    async triggerExportReport({ reportKind, startSec, endSec, saveDir }): Promise<DoudianExportTriggerResult> {
      const rawWithForensics = await runTransportScript<
        DoudianExportTriggerResult & { fileBase64?: string; _forensics?: TransportForensicsPayload }
      >(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
let curHref = await page.evaluate(() => location.href).catch(() => "");
if (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/") || /\\/login|passport/i.test(curHref)) {
  await page.goto("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", { timeout: 35000 });
}
const res = await page.evaluate(() => ${buildExportTriggerScriptSnippet({ reportKind, startSec, endSec, saveDir, inPageRateOpts: getSeededInPageRateOpts() })});
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, 'Boolean(res?.status === "needs_human_verify" && res?.verifyType !== "auth_expired")')}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ...res, _forensics: _wxtzForensics }), "utf8");
`,
        { egoBin, timeoutMs: 110_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/api/order/export") },
      );

      const raw = ingestTransportForensics(
        `triggerExportReport:${reportKind}`,
        rawWithForensics,
        {
          captchaDetected: rawWithForensics.status === "needs_human_verify" && rawWithForensics.verifyType !== "auth_expired",
          authRedirected: rawWithForensics.status === "needs_human_verify" && rawWithForensics.verifyType === "auth_expired",
        },
      );

      if (raw.status === "downloaded" && raw.fileBase64) {
        fs.mkdirSync(saveDir, { recursive: true });
        const fallbackExt = reportKind === "orders" ? ".csv" : ".xlsx";
        const safeName = path
          .basename(raw.fileName || `${reportKind}_${Date.now()}${fallbackExt}`)
          .replace(/[\\/:*?"<>|]+/g, "_");
        const savedPath = path.join(saveDir, safeName);
        const tmpPath = `${savedPath}.tmp.${process.pid}.${Date.now()}`;
        try {
          fs.writeFileSync(tmpPath, Buffer.from(raw.fileBase64, "base64"));
          fs.renameSync(tmpPath, savedPath);
        } catch (err) {
          try { fs.rmSync(tmpPath, { force: true }); } catch {}
          throw err;
        }
        const { fileBase64: _drop, ...clean } = raw;
        return {
          ...clean,
          ok: true,
          fileName: safeName,
          savedPath,
        };
      }
      const { fileBase64: _drop, ...clean } = raw;
      return clean;
    },

    async executeCloneListing({ cloneUrl, spec, locators, screenshotPath, verifySelectorOnly }) {
      checkWriteAllowed("product_clone");
      return runTransportScript<CloneListingExecutionResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const SPEC = ${JSON.stringify(spec)};
const LOC = ${JSON.stringify(locators)};
const CLONE_URL = ${JSON.stringify(cloneUrl)};
const SHOT_PATH = ${JSON.stringify(screenshotPath ?? "")};
const VERIFY_SELECTOR_ONLY = ${JSON.stringify(verifySelectorOnly ?? null)};
await page.goto(CLONE_URL, { timeout: 45000 });
await page.waitForSelector(LOC.titleInput, { state: "visible", timeout: 25000 });

if (VERIFY_SELECTOR_ONLY && VERIFY_SELECTOR_ONLY.candidateSelector) {
  const matched = await page.evaluate((sel) => {
    try {
      const el = document.querySelector(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (el.tagName === "INPUT" || el.tagName === "TEXTAREA");
    } catch {
      return false;
    }
  }, VERIFY_SELECTOR_ONLY.candidateSelector);
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    ok: Boolean(matched),
    mode: "ReadyForHumanPublish",
    readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
    checkPassed: Boolean(matched),
    checkMessages: [],
  }), "utf8");
} else {

// 1. 填入标题 (#pg-title-input) 并设置发货模式
const warnings = [];
const errMsg = (e) => (e && e.message ? String(e.message).slice(0, 120) : String(e || "unknown"));
await page.fill(LOC.titleInput, SPEC.title);
if (SPEC.shipMode && SPEC.shipMode.kind === "presale") {
  try {
    await page.click("text=" + (LOC.shipPresaleText || "全款预售"), { timeout: 3000 });
  } catch (err) {
    warnings.push("切换全款预售发货模式失败：" + errMsg(err));
  }
  try {
    const presaleDaysSet = await page.evaluate((days) => {
      const setNative = (el, val) => {
        const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
        if (proto && proto.set) proto.set.call(el, String(val));
        else el.value = String(val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.dispatchEvent(new Event("blur", { bubbles: true }));
      };
      const el = [...document.querySelectorAll("input")].find((i) => {
        const ctx = (i.closest("[class*='form-item'], [class*='presale'], div, label")?.textContent || "");
        return /预售|天后发货|发货天数/.test(ctx) && /天|请输入/.test((i.getAttribute("placeholder") || "") + ctx);
      });
      if (!el) return false;
      setNative(el, String(days));
      return true;
    }, SPEC.shipMode.days);
    if (!presaleDaysSet) {
      warnings.push("未找到预售发货天数输入框，未能写入预售天数（" + String(SPEC.shipMode.days ?? "") + "天）");
    }
  } catch (err) {
    warnings.push("填写预售发货天数失败：" + errMsg(err));
  }
} else if (SPEC.shipMode && SPEC.shipMode.kind === "spot") {
  try {
    await page.click("text=" + (LOC.shipSpotText || "现货"), { timeout: 3000 });
  } catch (err) {
    warnings.push("切换现货发货模式失败：" + errMsg(err));
  }
}

// 2. 上传本地主图（若有），点智能裁剪 3:4；详情图未传时点「从主图填入」
if (Array.isArray(SPEC.mainImagePaths) && SPEC.mainImagePaths.length > 0) {
  try {
    await page.setInputFiles(LOC.mainImageFileInput + " >> nth=0", SPEC.mainImagePaths);
    await new Promise((r) => setTimeout(r, 1500));
    try {
      await page.click("text=" + LOC.smartCrop34ButtonText, { timeout: 4000 });
    } catch (err) {
      warnings.push("主图智能裁剪按钮点击失败（" + String(LOC.smartCrop34ButtonText || "") + "）：" + errMsg(err));
    }
  } catch (err) {
    warnings.push("上传商品主图失败：" + errMsg(err));
  }
}
if (Array.isArray(SPEC.detailImagePaths) && SPEC.detailImagePaths.length > 0) {
  try {
    await page.setInputFiles(LOC.mainImageFileInput + " >> nth=-1", SPEC.detailImagePaths);
    await new Promise((r) => setTimeout(r, 1200));
  } catch (err) {
    warnings.push("上传商品详情图失败：" + errMsg(err));
  }
} else {
  try {
    await page.click("text=" + LOC.detailFromMainButtonText, { timeout: 3000 });
  } catch (err) {
    warnings.push("点击「" + String(LOC.detailFromMainButtonText || "从主图填入") + "」失败：" + errMsg(err));
  }
}

// 3. F-01: 填入全部 SPEC.skus 价格、库存、商家编码 (含 -CUST 定制规格)
if (Array.isArray(SPEC.skus) && SPEC.skus.length > 0) {
  await page.evaluate(({ stockSel, erpSel, priceSel, skus }) => {
    const setNative = (el, val) => {
      if (!el) return;
      const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
      if (proto && proto.set) proto.set.call(el, String(val));
      else el.value = String(val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.dispatchEvent(new Event("blur", { bubbles: true }));
    };
    const allInputs = [...document.querySelectorAll("input")];
    const stockEls = [...document.querySelectorAll(stockSel)];
    const erpEls = [...document.querySelectorAll(erpSel)];
    const fallbackPriceEls = [...document.querySelectorAll(priceSel)];

    for (let idx = 0; idx < skus.length; idx++) {
      const sku = skus[idx];
      const yuanStr = (sku.priceFen / 100).toFixed(2).replace(/\\.00$/, "");
      const stockEl = stockEls[idx] || null;
      const erpEl = erpEls[idx] || null;
      const skuRow = stockEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']") || erpEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']");
      const stockIdx = stockEl ? allInputs.indexOf(stockEl) : -1;
      const prevInput = stockIdx > 0 ? allInputs[stockIdx - 1] : null;
      const priceEl =
        skuRow?.querySelector('input.ecom-g-input-number-input[placeholder="请输入"]') ||
        (prevInput && prevInput.type === "text" && prevInput.className.includes("input-number") ? prevInput : null) ||
        fallbackPriceEls[idx] ||
        null;
      if (priceEl) setNative(priceEl, yuanStr);
      if (stockEl) setNative(stockEl, String(sku.initialSafeStock));
      if (erpEl) setNative(erpEl, sku.skuCode);
    }
  }, {
    stockSel: LOC.stockInput,
    erpSel: LOC.erpCodeInput,
    priceSel: LOC.priceInput,
    skus: SPEC.skus,
  });
}
await new Promise((r) => setTimeout(r, 800));

// 4. F-01: 发布/保存草稿前先跑全规格读回硬断言（行级 1:1 对齐），不通过直接中止绝不点击提交！
const readback = await page.evaluate(({ titleSel, stockSel, erpSel, priceSel }) => {
  const title = document.querySelector(titleSel)?.value?.trim() || "";
  const allInputs = [...document.querySelectorAll("input")];
  const stockEls = [...document.querySelectorAll(stockSel)];
  const erpEls = [...document.querySelectorAll(erpSel)];
  const fallbackPriceEls = [...document.querySelectorAll(priceSel)];
  const rowCount = Math.max(stockEls.length, erpEls.length);
  const skuCodes = [];
  const pricesFen = [];
  const stocks = [];
  for (let i = 0; i < rowCount; i++) {
    const stockEl = stockEls[i] || null;
    const skuRow = stockEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']") || erpEls[i]?.closest("tr, [class*='row'], [class*='sku'], [class*='item']");
    const rowErp = skuRow?.querySelector(erpSel) || erpEls[i] || null;
    const idx = stockEl ? allInputs.indexOf(stockEl) : -1;
    const prev = idx > 0 ? allInputs[idx - 1] : null;
    const rowPrice =
      skuRow?.querySelector('input.ecom-g-input-number-input[placeholder="请输入"]') ||
      (prev && prev.type === "text" && prev.className.includes("input-number") ? prev : null) ||
      fallbackPriceEls[i] ||
      null;
    const code = rowErp?.value?.trim() || "";
    const parsedPrice = Math.round(Number.parseFloat(String(rowPrice?.value || "").replace(/[^\\d.]/g, "")) * 100);
    const parsedStock = Number.parseInt(stockEl?.value || "", 10);
    if (!code && !Number.isFinite(parsedPrice) && !Number.isFinite(parsedStock)) continue;
    skuCodes.push(code);
    pricesFen.push(Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : 0);
    stocks.push(Number.isFinite(parsedStock) ? parsedStock : -1);
  }
  return { title, skuCodes, pricesFen, stocks };
}, { titleSel: LOC.titleInput, stockSel: LOC.stockInput, erpSel: LOC.erpCodeInput, priceSel: LOC.priceInput });

const preSubmitTitleOk = readback.title.trim() === String(SPEC.title || "").trim();
const preSubmitSkusOk =
  Array.isArray(SPEC.skus) &&
  SPEC.skus.length > 0 &&
  readback.skuCodes.length === SPEC.skus.length &&
  readback.pricesFen.length === SPEC.skus.length &&
  readback.stocks.length === SPEC.skus.length &&
  SPEC.skus.every((s, i) =>
    readback.skuCodes[i] === String(s.skuCode || "").trim() &&
    readback.pricesFen[i] === s.priceFen &&
    readback.stocks[i] === s.initialSafeStock
  );

if (!preSubmitTitleOk || !preSubmitSkusOk) {
  let aria = "";
  try { aria = String(await page.snapshot()).slice(0, 4000); } catch {}
  let savedShot = "";
  if (SHOT_PATH) {
    try {
      await page.screenshot({ path: SHOT_PATH });
      savedShot = fs.existsSync(SHOT_PATH) ? SHOT_PATH : "";
    } catch {}
  }
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    ok: false,
    mode: "ReadyForHumanPublish",
    readback,
    checkPassed: false,
    checkMessages: ["发布前全规格读回校验未通过，已中止点击发布/保存草稿", ...warnings],
    ...(warnings.length > 0 ? { warnings } : {}),
    error: "发布前读回校验未通过（标题或多规格 SKU/价格/库存不匹配），已中止提交",
    ...(aria ? { ariaSnapshot: aria } : {}),
    ...(savedShot ? { screenshotPath: savedShot } : {}),
  }), "utf8");
} else {
  // 5. 点击「填写检查」并执行收口动作（默认保存草稿）
  // 严格使用原生 page.click / CDP Input.dispatchMouseEvent（event.isTrusted === true），绝不在 [data-b-form] 内调用合成 btn.click() 触发 publishClickStat 10001010A！
  const clickTrustedFormButton = async (label, timeoutMs) => {
    const cleanLabel = String(label || "").trim();
    if (!cleanLabel) return false;
    const candidates = [
      "button:has-text(" + JSON.stringify(cleanLabel) + ")",
      "text=" + cleanLabel,
    ];
    for (const sel of candidates) {
      try {
        await page.click(sel, { timeout: timeoutMs });
        return true;
      } catch {}
    }
    const coords = await page.evaluate((targetText) => {
      const isVis = (el) => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const btn = [...document.querySelectorAll("button, [role='button']")].find(
        (b) => isVis(b) && (b.textContent || "").replace(/\\s+/g, "").includes(targetText.replace(/\\s+/g, "")),
      );
      if (!btn) return null;
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }, cleanLabel).catch(() => null);
    if (coords) {
      await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: coords.x, y: coords.y });
      await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: coords.x, y: coords.y, button: "left", clickCount: 1 });
      await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: coords.x, y: coords.y, button: "left", clickCount: 1 });
      return true;
    }
    return false;
  };

  const checkMessages = [];
  try {
    const checkClicked = await clickTrustedFormButton(LOC.checkFormButtonText, 5000);
    if (!checkClicked) {
      warnings.push("未找到填写检查按钮「" + String(LOC.checkFormButtonText || "") + "」");
    } else {
      await new Promise((r) => setTimeout(r, 1200));
    }
  } catch (err) {
    warnings.push("点击填写检查按钮失败：" + errMsg(err));
  }

  let mode = "ReadyForHumanPublish";
  if (SPEC.publishAction === "save_draft") {
    const clicked = await clickTrustedFormButton(LOC.saveDraftButtonText, 8000);
    if (!clicked) throw new Error("未找到可点击的「" + LOC.saveDraftButtonText + "」按钮");
    await new Promise((r) => setTimeout(r, 2000));
    mode = "SaveDraft";
  } else if (SPEC.publishAction === "submit_publish") {
    const clicked = await clickTrustedFormButton(LOC.publishButtonText, 8000);
    if (!clicked) throw new Error("未找到可点击的「" + LOC.publishButtonText + "」按钮");
    await new Promise((r) => setTimeout(r, 2000));
    mode = "SubmittedForReview";
  }

  let savedShot = "";
  if (SHOT_PATH) {
    try {
      await page.screenshot({ path: SHOT_PATH });
      savedShot = fs.existsSync(SHOT_PATH) ? SHOT_PATH : "";
    } catch {}
  }
  const productIdMatch = /[?&]id=(\\d+)/.exec(await page.evaluate(() => location.href));
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    ok: true,
    mode,
    ...(productIdMatch?.[1] ? { productId: productIdMatch[1] } : {}),
    readback,
    checkPassed: warnings.length === 0,
    checkMessages: [...checkMessages, ...warnings],
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(savedShot ? { screenshotPath: savedShot } : {}),
  }), "utf8");
}
}
`,
        { egoBin, timeoutMs: 110_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/product/tproduct/create") },
      );
    },

    async executeStockDrawerUpdate({ skuCode, productId, targetStock, locators }) {
      checkWriteAllowed("stock_update");
      return runTransportScript<StockDrawerExecutionResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const SKU = ${JSON.stringify(skuCode)};
const PROD_ID = ${JSON.stringify(productId ?? "")};
const TARGET = ${Math.max(0, Math.floor(targetStock))};
const LOC = ${JSON.stringify(locators)};
await page.cdp("Network.enable");
await page.events();
await page.goto(LOC.goodsListUrl, { timeout: 35000 });
await new Promise((r) => setTimeout(r, 2200));

// Use search input when configured so page 2+ products are reliably located before opening stock drawer
const queryTerm = PROD_ID || SKU;
if (queryTerm && LOC.searchInput) {
  await page.evaluate(({ sel, q }) => {
    const inp = document.querySelector(sel);
    if (!inp || !(inp instanceof HTMLInputElement)) return;
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (proto && proto.set) proto.set.call(inp, q);
    else inp.value = q;
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    const searchBtn = [...document.querySelectorAll("button")].find((b) => /^(?:查询|搜索)$/.test((b.textContent || "").trim()));
    if (searchBtn) searchBtn.click();
  }, { sel: LOC.searchInput, q: queryTerm });
  await new Promise((r) => setTimeout(r, 1400));
}

// Open stock drawer for matching row (F-01: exact SKU token boundary match)
const opened = await page.evaluate(({ sku, prodId, triggers }) => {
  const matchSkuExact = (txt, code) => {
    const clean = String(code || "").trim().toUpperCase();
    if (!clean) return false;
    const esc = clean.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
    return new RegExp("(?<![A-Z0-9_-])" + esc + "(?![A-Z0-9_-])").test(String(txt || "").toUpperCase());
  };
  const rows = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")];
  const hit = rows.find((r) => {
    const t = r.innerText || "";
    return (prodId && t.includes(prodId)) || (sku && matchSkuExact(t, sku));
  });
  if (!hit) return { found: false };
  const btn = [...hit.querySelectorAll("button, a, span")].find((el) => triggers.some((label) => (el.textContent || "").trim() === label));
  if (!btn) return { found: true, triggerMissing: true };
  btn.click();
  return { found: true, clicked: true };
}, { sku: SKU, prodId: PROD_ID, triggers: LOC.openTriggerTexts });

if (!opened.clicked) {
  const aria = await page.snapshot();
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    ok: false,
    skuCode: SKU,
    ...(PROD_ID ? { productId: PROD_ID } : {}),
    error: opened.found ? "未找到补充库存/编辑库存入口" : "商品列表未命中目标商品",
    ariaSnapshot: String(aria).slice(0, 4000),
  }), "utf8");
} else {
  await page.waitForSelector(LOC.drawerContainer, { state: "visible", timeout: 10000 });
  await new Promise((r) => setTimeout(r, 900));
  await page.events(); // clear pre-save CDP events
  const res = await page.evaluate(({ drawerSel, inputSel, saveRegexStr, target, sku }) => {
    const drawer = document.querySelector(drawerSel);
    if (!drawer) return { ok: false, error: "库存抽屉未渲染" };
    // F-01: Match exact SKU token boundary inside tbody so "TZ-MOMO-01" NEVER matches "TZ-MOMO-01-CUST"
    const tbodyRows = [...drawer.querySelectorAll("tbody tr")];
    const cleanSku = String(sku || "").trim().toUpperCase();
    const escSku = cleanSku.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
    const exactSkuRe = cleanSku ? new RegExp("(?<![A-Z0-9_-])" + escSku + "(?![A-Z0-9_-])") : null;
    const matchedRow = exactSkuRe
      ? tbodyRows.find((tr) => exactSkuRe.test((tr.innerText || "").toUpperCase()))
      : undefined;
    if (tbodyRows.length > 1 && cleanSku && !matchedRow) {
      return { ok: false, error: "多规格抽屉未精确定位目标商家编码 " + cleanSku + "，拒绝盲改最后一行" };
    }
    const scope = matchedRow || tbodyRows[0] || drawer;
    const scopeNums = [...scope.querySelectorAll("input.optimus_fems-input-number-input, input[type='text'], input[type='number']")];
    const allNums = [...drawer.querySelectorAll(inputSel)];
    const input = scopeNums[scopeNums.length - 1] || (tbodyRows.length <= 1 ? allNums[allNums.length - 1] : null);
    if (!input) return { ok: false, error: "库存输入框未找到" };
    const prev = Number.parseInt(String(input.value || "").replace(/[^\\d]/g, ""), 10);
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (proto && proto.set) proto.set.call(input, String(target));
    else input.value = String(target);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new Event("blur", { bubbles: true }));
    const actualVal = Number.parseInt(String(input.value || "").replace(/[^\\d-]/g, ""), 10);
    if (actualVal !== target) {
      return { ok: false, error: "改后库存输入读回不一致（期望 " + target + "，实际 " + String(input.value || "") + "）" };
    }
    const saveRe = new RegExp(saveRegexStr);
    const saveBtn = [...drawer.querySelectorAll("button")].find((b) => saveRe.test((b.textContent || "").trim()));
    if (!saveBtn) return { ok: false, error: "未匹配到「保 存」按钮" };
    saveBtn.click();
    return { ok: true, previousStock: Number.isFinite(prev) ? prev : undefined };
  }, { drawerSel: LOC.drawerContainer, inputSel: LOC.stockNumberInput, saveRegexStr: LOC.saveButtonRegex, target: TARGET, sku: SKU });

  let saveApiConfirmed = false;
  let saveApiError = undefined;
  let observedStock = undefined;
  if (res.ok) {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const evs = await page.events();
      for (const ev of evs) {
        if (ev?.method === "Network.responseReceived" && ev.params?.requestId) {
          const u = String(ev.params.response?.url || "");
          if (/stock|editStock|updateStock|sku/i.test(u)) {
            try {
              const rb = await page.cdp("Network.getResponseBody", { requestId: String(ev.params.requestId) }, { timeout: 4000 });
              const raw = rb?.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : String(rb?.body ?? "");
              const parsed = JSON.parse(raw);
              const code = parsed?.code ?? parsed?.err_no ?? parsed?.status_code;
              if (code === 0 || code === "0" || parsed?.st === 0) {
                saveApiConfirmed = true;
              } else if (code !== undefined) {
                saveApiError = String(parsed?.msg || parsed?.message || "抖店库存保存返回错误码 " + code);
              }
            } catch {}
          }
        }
      }
      if (saveApiConfirmed || saveApiError) break;
    }
    // Read back live row stock from goods list DOM after drawer closes
    const domRead = await page.evaluate(({ sku, prodId, drawerSel }) => {
      const matchSkuExact = (txt, code) => {
        const clean = String(code || "").trim().toUpperCase();
        if (!clean) return false;
        const esc = clean.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
        return new RegExp("(?<![A-Z0-9_-])" + esc + "(?![A-Z0-9_-])").test(String(txt || "").toUpperCase());
      };
      const drawerStillOpen = Boolean(document.querySelector(drawerSel));
      const errToast = [...document.querySelectorAll("[role='alert'], [class*='-message-error']")].map((e) => (e.textContent || "").trim()).find(Boolean);
      const rows = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")];
      const hit =
        (sku ? rows.find((r) => matchSkuExact(r.innerText || "", sku)) : undefined) ||
        (prodId ? rows.find((r) => (r.innerText || "").includes(prodId) && (!sku || !r.innerText || !/[A-Z]{2,}-[A-Z0-9_-]+/i.test(r.innerText))) : undefined);
      const stockMatch = hit ? /(?:可售库存|库存)[：:\s]*(\d+)/.exec(hit.innerText || "") : null;
      return {
        drawerStillOpen,
        errToast: errToast || undefined,
        domStock: stockMatch ? Number.parseInt(stockMatch[1], 10) : undefined,
      };
    }, { sku: SKU, prodId: PROD_ID, drawerSel: LOC.drawerContainer });
    if (domRead.errToast && !saveApiError) saveApiError = domRead.errToast;
    if (typeof domRead.domStock === "number" && Number.isFinite(domRead.domStock)) {
      observedStock = domRead.domStock;
    } else if (saveApiConfirmed && !domRead.drawerStillOpen) {
      observedStock = TARGET;
    }
  }
  const finalOk = Boolean(res.ok) && !saveApiError && observedStock === TARGET;
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
    ok: finalOk,
    skuCode: SKU,
    ...(PROD_ID ? { productId: PROD_ID } : {}),
    ...(res.previousStock !== undefined ? { previousStock: res.previousStock } : {}),
    ...(observedStock !== undefined ? { readbackStock: observedStock } : {}),
    ...(!finalOk ? { error: saveApiError || res.error || "未观察到库存保存成功确认或读回值与目标不一致" } : {}),
  }), "utf8");
}
`,
        { egoBin, timeoutMs: 75_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/product/tproduct/updateStock") },
      );
    },

    async executeOnlinePostGroup({ input, locators, beforeSubmitClick }) {
      if (input.mode !== "assist_fill" && !input.dryRunReset) {
        checkWriteAllowed("dispatch_submit");
      }
      const onlinePostRatePath =
        input.mode === "assist_fill" || input.dryRunReset
          ? "/api/order/searchlist"
          : "/api/order/create_online_send_track_nos_and_deliver_goods";
      // Track A (Direct RPC): When full_auto && preferDirectRpc !== false && !dryRunReset, run same-origin in-page RPC
      // with true 500ms dual live backend snapshots + Node canonical 5-lock verification + atomic batch booking + searchPackageList readback.
      if (input.mode === "full_auto" && input.preferDirectRpc !== false && !input.dryRunReset) {
        const rpcPhase1Raw = await runTransportScript<{
          rpcReady: boolean;
          authRedirected?: boolean;
          captchaDetected?: boolean;
          error?: string;
          firstSnapshot: DispatchPageSnapshot;
          secondSnapshot: DispatchPageSnapshot;
          bookingPayload?: {
            address: Record<string, unknown>;
            logistics_company_code: string;
            shop_order_list: unknown[];
            matchedShopOrderIds: string[];
            shopOrderToTargetIds?: Record<string, string[]>;
          };
          steps: string[];
          _forensics?: TransportForensicsPayload;
        }>(
          (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const INPUT = ${JSON.stringify(input)};
const LOC = ${JSON.stringify(locators)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let curHref = await page.evaluate(() => location.href).catch(() => "");
if (!curHref || !curHref.includes("/logistics/online-post") || /\\/login|passport/i.test(curHref)) {
  await page.goto(LOC.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post", { timeout: 35000 });
  await sleep(600);
}

const rpcPrep = await page.evaluate(async ({ inp }) => {
  ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const steps = [];
  const targetIds = (inp.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
  const targetSet = new Set(targetIds);
  const searchIds = [...new Set(targetIds.map((id) => id.replace(/_\\d+$/, "")))];
  const knownRefundSet = new Set((inp.knownRefundedOrderIds || []).map((s) => String(s).trim()));
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;
  const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/;
  const REMOTE_PROVINCE_RE = /新疆|西藏|青海|宁夏|内蒙古|海南|香港|澳门|台湾/;
  const ADDR_MOD_TAG_RE = /改址|改地址|地址变更|地址修改|修改地址|地址异常|偏远|超区|停发|不可达|转寄|换地址|modify_addr|change_addr|addr_change|address_change|address_modify|remote_area|out_of_range/i;
  const SHORT_CODE_RE = /(?<![A-Z0-9])([A-Z]{2}\\d{5}|WV-[A-Z0-9]{2,4}-\\d{3,4})(?![A-Z0-9])/i;
  const REGEX_META_RE = /[.*+?^\${}()|[\\]\\\\]/g;

  const extractShortCode = (txt) => {
    const m = SHORT_CODE_RE.exec(String(txt || "").toUpperCase());
    return m ? m[1] : undefined;
  };
  const matchesAddrOption = (optionText, weaverNo) => {
    const cleanNo = String(weaverNo || "").trim().toUpperCase();
    const rawOpt = String(optionText || "").trim().toUpperCase();
    if (!cleanNo || !rawOpt) return false;
    if (extractShortCode(cleanNo) === cleanNo) {
      return extractShortCode(rawOpt) === cleanNo;
    }
    if (cleanNo.length < 2) return false;
    const esc = cleanNo.replace(REGEX_META_RE, "\\\\$&");
    return new RegExp("(?:^|[\\\\s,，|｜\\\\-·：:（）()])" + esc + "(?:$|[\\\\s,，|｜\\\\-·：:（(）)\\\\d])", "i").test(rawOpt);
  };
  const normCarrier = (raw) => {
    const t = String(raw || "").trim().toLowerCase();
    if (!t) return "";
    if (t.includes("中通") || /(?<![a-z0-9])(?:zto|zhongtong)(?![a-z0-9])/i.test(t)) return "zhongtong";
    if (t.includes("韵达") || /(?<![a-z0-9])(?:yd|yunda)(?![a-z0-9])/i.test(t)) return "yunda";
    if (t.includes("圆通") || /(?<![a-z0-9])(?:yto|yuantong)(?![a-z0-9])/i.test(t)) return "yuantong";
    if (t.includes("申通") || /(?<![a-z0-9])(?:sto|shentong)(?![a-z0-9])/i.test(t)) return "shentong";
    if (t.includes("极兔") || /(?<![a-z0-9])(?:jt|j&t|jtexpress)(?![a-z0-9])/i.test(t)) return "jtexpress";
    if (t.includes("京东") || /(?<![a-z0-9])jd(?![a-z0-9])/i.test(t)) return "jd";
    if (t.includes("顺丰") || /(?<![a-z0-9])(?:sf|shunfeng)(?![a-z0-9])/i.test(t)) return "shunfeng";
    if (t.includes("邮政") || /(?<![a-z0-9])ems(?![a-z0-9])/i.test(t)) return "ems";
    return t;
  };
  const formatAddressText = (a) =>
    [
      a?.user_name || a?.reciever_name || a?.recieve_name,
      a?.mobile,
      a?.province_name || a?.province,
      a?.city_name || a?.city,
      a?.town_name || a?.town,
      a?.street_name || a?.street,
      a?.detail,
      a?.remark,
    ].filter((x) => typeof x === "string" && x.trim()).join(" ");

  const extractAddrPart = (v) => {
    if (!v) return "";
    if (typeof v === "string") return v.trim();
    if (typeof v === "object") return String(v.name ?? v.text ?? v.label ?? v.value ?? "").trim();
    return "";
  };
  const extractTagTexts = (raw) => {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const t of raw) {
      if (typeof t === "string" || typeof t === "number") {
        const s = String(t).trim();
        if (s) out.push(s);
      } else if (t && typeof t === "object") {
        const parts = [t.text, t.name, t.tag_name, t.label, t.desc, t.key, t.type, t.code, t.value]
          .map((x) => (x === undefined || x === null ? "" : String(x).trim()))
          .filter(Boolean);
        if (parts.length > 0) out.push(parts.join(":"));
      }
    }
    return [...new Set(out)].sort();
  };
  const flattenObjectStrings = (val, depth = 0) => {
    if (!val || depth > 4) return [];
    if (typeof val === "string") return val.trim() ? [val.trim()] : [];
    if (Array.isArray(val)) return val.flatMap((x) => flattenObjectStrings(x, depth + 1));
    if (typeof val === "object") {
      return Object.entries(val)
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([k, v]) => {
          const vals = flattenObjectStrings(v, depth + 1);
          return vals.length > 0 ? vals.map((s) => k + "=" + s) : [];
        });
    }
    return [];
  };
  const buildOrderAddressMeta = (ord) => {
    const rec = ord?.receiver_info && typeof ord.receiver_info === "object" ? ord.receiver_info : {};
    const pa = rec.post_addr && typeof rec.post_addr === "object"
      ? rec.post_addr
      : (ord?.post_addr && typeof ord.post_addr === "object" ? ord.post_addr : {});
    const province = extractAddrPart(pa.province ?? pa.province_name ?? rec.province_name ?? rec.province);
    const city = extractAddrPart(pa.city ?? pa.city_name ?? rec.city_name ?? rec.city);
    const town = extractAddrPart(pa.town ?? pa.town_name ?? rec.town_name ?? rec.town);
    const street = extractAddrPart(pa.street ?? pa.street_name ?? rec.street_name ?? rec.street);
    const detail = String(pa.detail ?? pa.encrypt_detail ?? rec.detail ?? "").trim();
    const receiverName = String(rec.post_receiver ?? rec.receiver_name ?? "").trim();
    const receiverTel = String(rec.post_tel ?? rec.mobile ?? "").trim();
    const transferRaw = ord?.transfer_receiver_info ?? rec.transfer_receiver_info ?? null;
    const transferParts = flattenObjectStrings(transferRaw);
    const hasTransfer = transferParts.length > 0 || transferRaw === true;
    const addrTags = extractTagTexts([
      ...(Array.isArray(ord?.address_tag) ? ord.address_tag : []),
      ...(Array.isArray(rec.address_tag) ? rec.address_tag : []),
    ]);
    const shopTags = extractTagTexts(ord?.shop_order_tag);
    const transferText = transferParts.join("|");
    const fingerprint = JSON.stringify({
      p: province,
      c: city,
      t: town,
      s: street,
      d: detail,
      n: receiverName,
      m: receiverTel,
      tr: transferText,
      at: addrTags,
      st: shopTags,
    });
    const remoteMatch = REMOTE_PROVINCE_RE.exec([province, city, detail, transferText].filter(Boolean).join(" "));
    const modTagHit = [...addrTags, ...shopTags].find((tag) => ADDR_MOD_TAG_RE.test(tag));
    return {
      fingerprint,
      remoteProvince: remoteMatch ? remoteMatch[0] : "",
      modTagHit: modTagHit || "",
      hasTransfer,
    };
  };

  const parseOrdersResponse = (body) => {
    const list = Array.isArray(body?.data) ? body.data : [];
    const matchedOrders = [];
    const selectedOrderIds = [];
    const rowRefundedOrderIds = [];
    const riskAlerts = [];
    const addressFingerprints = {};
    const shopOrderToTargetIds = {};
    for (const ord of list) {
      if (!ord || typeof ord !== "object") continue;
      const shopOrderId = String(ord.shop_order_id || "").trim();
      const items = Array.isArray(ord.product_item) ? ord.product_item : [];
      const childIds = items.map((p) => String(p?.item_order_id || p?.sku_order_id || "").trim()).filter(Boolean);
      const matchedChildIds = childIds.filter((id) => targetSet.has(id));
      const matchedParent = shopOrderId && targetSet.has(shopOrderId);
      if (!matchedParent && matchedChildIds.length === 0) continue;
      const hitIds = matchedParent
        ? [...new Set([...matchedChildIds, shopOrderId])]
        : matchedChildIds;
      const ordStatusText = String(ord.order_status_info?.order_status_text || "");
      const hasItemAftersale = items.some((p) => {
        const asCode = Number(p?.aftersale_status ?? p?.after_sale_info?.after_sale_status ?? 0);
        const asText = String(p?.after_sale_info?.after_sale_type_text || p?.after_sale_info?.after_sale_text || "");
        return (Number.isFinite(asCode) && asCode > 0) || ROW_REFUND_RE.test(asText);
      });
      const isRefunded =
        Number(ord.order_status ?? 2) !== 2 ||
        hasItemAftersale ||
        ROW_REFUND_RE.test(ordStatusText) ||
        hitIds.some((id) => knownRefundSet.has(id)) ||
        (shopOrderId && knownRefundSet.has(shopOrderId));
      if (isRefunded) {
        for (const id of hitIds) rowRefundedOrderIds.push(id);
        continue;
      }
      const labelId = shopOrderId || hitIds[0] || "";
      const buyerWords = String(ord.buyer_words || "").trim();
      const buyerRiskHit = buyerWords ? BUYER_RISK_RE.exec(buyerWords) : null;
      if (buyerRiskHit) {
        riskAlerts.push("订单 " + labelId + " 买家留言含改址/改电话/风险关键词（" + buyerRiskHit[0] + "），请人工核对");
      }
      const addrMeta = buildOrderAddressMeta(ord);
      if (addrMeta.remoteProvince) {
        riskAlerts.push("订单 " + labelId + " 收货地址位于偏远/特殊地区（" + addrMeta.remoteProvince + "），禁止自动发件");
      }
      if (addrMeta.hasTransfer) {
        riskAlerts.push("订单 " + labelId + " 存在转寄/改址记录（transfer_receiver_info），禁止自动发件");
      }
      if (addrMeta.modTagHit) {
        riskAlerts.push("订单 " + labelId + " 存在地址风险/改址标签（" + addrMeta.modTagHit.slice(0, 40) + "），禁止自动发件");
      }
      if (shopOrderId) {
        addressFingerprints[shopOrderId] = addrMeta.fingerprint;
        shopOrderToTargetIds[shopOrderId] = [...new Set([...(shopOrderToTargetIds[shopOrderId] || []), ...hitIds])];
      }
      for (const id of hitIds) {
        addressFingerprints[id] = addrMeta.fingerprint;
      }
      matchedOrders.push(ord);
      for (const id of hitIds) selectedOrderIds.push(id);
    }
    return {
      matchedOrders,
      selectedOrderIds: [...new Set(selectedOrderIds)],
      rowRefundedOrderIds: [...new Set(rowRefundedOrderIds)],
      riskAlerts,
      addressFingerprints,
      shopOrderToTargetIds,
    };
  };

  const blockingAlerts = [];
  const searchUrl =
    "/api/order/searchlist?appid=1&source=online_send&deliver_type=5&tab=stock_up&order_status=stock_up&scene=1&page=0&pageSize=100&aftersale_status=1&order_id=" +
    encodeURIComponent(searchIds.join(",")) +
    "&receiver_address=%5B%5D&_bid=ffa_order&aid=4272";

  // Phase 1A (t=0ms): getPackageConfig + searchlist + getAfterSaleList in parallel
  const cleanNo = String(inp.weaverNo || "").trim();
  const [cfgRes, listRes1, addrRes] = await Promise.all([
    safeFetchJson("/api/order/getPackageConfig?config_key=package_combine_config&with_default=true&_bid=ffa_order&aid=4272", { credentials: "include" }),
    safeFetchJson(searchUrl, { credentials: "include" }),
    safeFetchJson(
      "/shopuser/tshopuser/getAfterSaleList?page=1&keyword=" + encodeURIComponent(cleanNo) + "&pageSize=500&sort=2&source=send_deliver&_bid=ffa_order&aid=4272",
      { credentials: "include" },
    ),
  ]);

  const buildRiskAbort = (authHit, alertMsg, stepMsg) => {
    blockingAlerts.push(alertMsg);
    const emptySnap = {
      selectedOrderIds: [],
      matchedAddressOptions: [],
      duplicateAddressDetected: false,
      verifiedUniqueAddressCount: 0,
      selectedAddressText: "",
      selectedCarrierText: "",
      estimatedFreightFen: null,
      blockingAlerts: [...new Set(blockingAlerts)],
      rowRefundedOrderIds: [],
    };
    return {
      rpcReady: false,
      authRedirected: Boolean(authHit),
      captchaDetected: !authHit,
      error: authHit ? ("AUTH_EXPIRED: " + alertMsg) : ("CAPTCHA_REQUIRED: " + alertMsg),
      firstSnapshot: emptySnap,
      secondSnapshot: emptySnap,
      steps: [...steps, stepMsg],
    };
  };

  if ([cfgRes, listRes1, addrRes].some((r) => r?.captchaDetected || r?.authRedirected)) {
    const authHit = [cfgRes, listRes1, addrRes].some((r) => r?.authRedirected);
    return buildRiskAbort(
      authHit,
      authHit ? "抖店登录已失效，已中止直连发件" : "触发抖店安全验证，已中止直连发件",
      "⛔ 直连预检触发风控/登录门禁",
    );
  }

  // Gate 3 invariant: fail immediately if auto_combine === true
  const rawCfgVal = cfgRes.body?.package_config?.config_value ?? cfgRes.body?.data?.package_config?.config_value;
  if (typeof rawCfgVal === "string" && rawCfgVal.trim().startsWith("{")) {
    try {
      const parsedCfg = JSON.parse(rawCfgVal);
      if (parsedCfg?.auto_combine === true) {
        blockingAlerts.push("合并寄件设置 auto_combine=true，严禁自动发件");
      }
    } catch {}
  }

  // Address lookup + strict unique match
  const extractAddrRecords = (body) => {
    const d = body?.data && typeof body.data === "object" ? body.data : {};
    if (Array.isArray(d.address_list) && d.address_list.length > 0) return d.address_list;
    if (Array.isArray(d.address_aggregate_list) && d.address_aggregate_list.length > 0) {
      return d.address_aggregate_list.map((x) => x?.address_detail || x).filter(Boolean);
    }
    return [];
  };
  let addrRecords = extractAddrRecords(addrRes.body);
  let matchedAddrRecs = addrRecords.filter((a) => matchesAddrOption(formatAddressText(a), cleanNo));
  if (matchedAddrRecs.length === 0 && cleanNo) {
    const fallbackAddrRes = await safeFetchJson(
      "/shopuser/tshopuser/getAfterSaleList?page=1&pageSize=500&sort=2&source=send_deliver&_bid=ffa_order&aid=4272",
      { credentials: "include" },
    );
    if (fallbackAddrRes.captchaDetected || fallbackAddrRes.authRedirected) {
      const authHit = Boolean(fallbackAddrRes.authRedirected);
      return buildRiskAbort(
        authHit,
        authHit ? "地址查询期间抖店登录已失效" : "地址查询触发抖店安全验证",
        "⛔ 地址兜底查询触发风控/登录门禁",
      );
    } else if (fallbackAddrRes.ok) {
      addrRecords = extractAddrRecords(fallbackAddrRes.body);
      matchedAddrRecs = addrRecords.filter((a) => matchesAddrOption(formatAddressText(a), cleanNo));
    }
  }
  const matchedAddressOptions = matchedAddrRecs.map(formatAddressText);
  const verifiedUniqueAddressCount = matchedAddressOptions.length;
  const duplicateAddressDetected = verifiedUniqueAddressCount > 1;
  const matchedAddrRecord = verifiedUniqueAddressCount === 1 ? matchedAddrRecs[0] : null;
  const selectedAddressText = verifiedUniqueAddressCount === 1 ? matchedAddressOptions[0] : "";

  const snap1Orders = parseOrdersResponse(listRes1.body);
  blockingAlerts.push(...snap1Orders.riskAlerts);
  steps.push("直连 RPC 预检命中 " + snap1Orders.selectedOrderIds.length + " 笔待寄单、唯一地址数 " + verifiedUniqueAddressCount);

  let selectedCarrierText = "";
  let selectedCarrierCode = "";
  let estimatedFreightFen = null;
  let perPackageFreightFen = [];
  let shopOrderList = [];
  let matchedShopOrderIds = [];

  if (matchedAddrRecord && snap1Orders.matchedOrders.length > 0 && snap1Orders.rowRefundedOrderIds.length === 0 && blockingAlerts.length === 0) {
    const seenShopIds = new Set();
    const sendList = [];
    for (const ord of snap1Orders.matchedOrders) {
      const sid = String(ord.shop_order_id || "").trim();
      if (!sid || seenShopIds.has(sid)) continue;
      seenShopIds.add(sid);
      matchedShopOrderIds.push(sid);
      const items = Array.isArray(ord.product_item) ? ord.product_item : [];
      sendList.push({
        orderId: sid,
        productItem: items.length > 0
          ? items.map((p) => ({ skuOrderId: String(p?.item_order_id || sid) }))
          : [{ skuOrderId: sid }],
        companyCode: "",
        logisticsCode: "",
      });
      shopOrderList.push({
        package_weight: 1000,
        insure_amount: 0,
        combine_id: "",
        order_base: [{ shop_order_id: sid, is_cancel_combine: false }],
      });
    }

    // Phase 1B: sendcheck + get_online_send_express_info in parallel
    const [sendCheckRes, quoteRes] = await Promise.all([
      safeFetchJson("/api/order/sendcheck?_bid=ffa_order&aid=4272", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          checkType: 17,
          scene: "online_express",
          delivery_source_page: "online_post",
          orderIds: matchedShopOrderIds,
          sendList,
        }),
      }),
      safeFetchJson("/api/order/get_online_send_express_info?_bid=ffa_order&aid=4272", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          appid: 1,
          source: "online_send",
          deliver_type: 5,
          address: matchedAddrRecord,
          fetch_type: 0,
          shop_order_list: shopOrderList,
        }),
      }),
    ]);

    if (sendCheckRes.captchaDetected || sendCheckRes.authRedirected || quoteRes.captchaDetected || quoteRes.authRedirected) {
      const authHit = Boolean(sendCheckRes.authRedirected || quoteRes.authRedirected);
      return buildRiskAbort(
        authHit,
        authHit ? "运费试算或发货校验期间抖店登录已失效" : "运费试算或发货校验触发抖店安全验证",
        "⛔ 运费试算/发货校验触发风控/登录门禁",
      );
    } else {
      const scData = sendCheckRes.body?.data || {};
      const dcDetail = Array.isArray(scData.doubleCheckDetail) ? scData.doubleCheckDetail : [];
      if (dcDetail.length > 0 || scData.dis_continue_btn) {
        const msg = dcDetail.map((x) => [x?.title, x?.subTitle].filter(Boolean).join("：")).filter(Boolean).join("；");
        blockingAlerts.push(msg || "sendcheck 返回发货拦截提示");
      }
      if (Array.isArray(scData.needSerialNoShopOrders) && scData.needSerialNoShopOrders.length > 0) {
        blockingAlerts.push("存在需录入序列号的订单：" + scData.needSerialNoShopOrders.join(","));
      }

      const qData = quoteRes.body?.data || {};
      if (qData.send_address_uncovered) {
        blockingAlerts.push(String(qData.send_address_uncovered?.hint || "发件地址不在在线寄件揽收覆盖范围"));
      }
      if (Array.isArray(qData.fail_order_ids) && qData.fail_order_ids.length > 0) {
        blockingAlerts.push("以下订单运费计价失败：" + qData.fail_order_ids.join(","));
      }

      const expressList = Array.isArray(qData.express_info) ? qData.express_info : [];
      const blockedCodes = new Set([...(inp.blockedCarriers || []), ...(inp.excludedCarriers || [])].map(normCarrier).filter(Boolean));
      const desiredCodes = [];
      if (inp.preferJdUrgentRelay) desiredCodes.push("jd");
      if (inp.primaryCarrier) desiredCodes.push(normCarrier(inp.primaryCarrier));
      if (inp.fallbackCarrier) desiredCodes.push(normCarrier(inp.fallbackCarrier));

      const eligible = expressList
        .filter((c) => c && !c.cant_send)
        .map((c) => ({
          raw: c,
          code: normCarrier(c.logistics_company_code || c.logistics_company_name),
          rawCode: String(c.logistics_company_code || "").trim(),
          name: String(c.logistics_company_name || c.logistics_company_code || "").trim(),
          totalCostFen: Number(c.total_cost ?? c.total_logistics_cost ?? 0),
          priceInfos: Array.isArray(c.price_infos) ? c.price_infos : [],
        }))
        .filter((c) => c.code && !blockedCodes.has(c.code) && Number.isFinite(c.totalCostFen) && c.totalCostFen > 0);

      let chosen = null;
      for (const want of desiredCodes) {
        if (!want || blockedCodes.has(want)) continue;
        const hit = eligible.find((c) => c.code === want);
        if (hit) { chosen = hit; break; }
      }
      if (!chosen && eligible.length > 0) {
        chosen = [...eligible].sort((a, b) => a.totalCostFen - b.totalCostFen)[0];
      }

      if (chosen) {
        selectedCarrierCode = chosen.rawCode || chosen.code;
        selectedCarrierText = chosen.name || selectedCarrierCode;
        estimatedFreightFen = Math.round(chosen.totalCostFen);
        perPackageFreightFen = chosen.priceInfos
          .map((pi) => Math.round(Number(pi?.logistics_cost ?? 0) + Number(pi?.insured_cost ?? 0)))
          .filter((n) => Number.isSafeInteger(n) && n > 0);
        steps.push("直连报价命中合规物流商「" + selectedCarrierText + "」，总报价 ¥" + (estimatedFreightFen / 100).toFixed(2));

        // Carrier compliance promise check (e.g. SF/JD buyer service tag guard)
        const matchRes = await safeFetchJson(
          "/api/order/is_tracking_no_and_logistics_company_match?shop_order_ids=" +
            encodeURIComponent(matchedShopOrderIds.join(",")) +
            "&logistics_company=" +
            encodeURIComponent(selectedCarrierCode) +
            "&appid=1&_bid=ffa_order&aid=4272",
          { credentials: "include" },
        );
        if (matchRes.captchaDetected || matchRes.authRedirected) {
          const authHit = Boolean(matchRes.authRedirected);
          return buildRiskAbort(
            authHit,
            authHit ? "快递承诺匹配校验期间抖店登录已失效" : "快递承诺匹配校验触发抖店安全验证",
            "⛔ 快递承诺匹配校验触发风控/登录门禁",
          );
        } else {
          const notices = Array.isArray(matchRes.body?.data?.notice_message_list) ? matchRes.body.data.notice_message_list : [];
          if (notices.length > 0) {
            blockingAlerts.push("快递服务承诺不匹配：" + notices.join("；"));
          }
        }
      } else {
        const remarks = expressList.filter((c) => c?.express_remark).map((c) => (c.logistics_company_name || c.logistics_company_code) + ":" + c.express_remark).slice(0, 3);
        blockingAlerts.push(remarks.length > 0 ? "无可用合规快递（" + remarks.join("；") + "）" : "未获取到可用合规快递报价");
      }
    }
  }

  const firstSnapshot = {
    selectedOrderIds: snap1Orders.selectedOrderIds,
    matchedAddressOptions,
    duplicateAddressDetected,
    verifiedUniqueAddressCount,
    selectedAddressText,
    selectedCarrierText,
    estimatedFreightFen,
    ...(perPackageFreightFen.length > 0 ? { perPackageFreightFen } : {}),
    blockingAlerts: [...new Set(blockingAlerts)],
    rowRefundedOrderIds: snap1Orders.rowRefundedOrderIds,
  };

  // Phase 2 (t=+500ms): True live backend re-fetch (searchlist + fresh freight quote) catching mid-flight refunds, address edits & freight jumps!
  await sleepIn(500);
  const shouldRequotePhase2 = Boolean(matchedAddrRecord && shopOrderList.length > 0 && selectedCarrierCode);
  const [listRes2, quoteRes2] = await Promise.all([
    safeFetchJson(searchUrl, { credentials: "include" }),
    shouldRequotePhase2
      ? safeFetchJson("/api/order/get_online_send_express_info?_bid=ffa_order&aid=4272", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            appid: 1,
            source: "online_send",
            deliver_type: 5,
            address: matchedAddrRecord,
            fetch_type: 0,
            shop_order_list: shopOrderList,
          }),
        })
      : Promise.resolve(null),
  ]);
  const blockingAlerts2 = [...blockingAlerts];
  let selectedOrderIds2 = snap1Orders.selectedOrderIds;
  let rowRefundedOrderIds2 = snap1Orders.rowRefundedOrderIds;
  if (listRes2.captchaDetected || listRes2.authRedirected) {
    blockingAlerts2.push(listRes2.authRedirected ? "二次快照期间登录失效" : "二次快照期间触发抖店安全验证");
    selectedOrderIds2 = [];
  } else if (!listRes2.ok) {
    blockingAlerts2.push("二次快照拉取 searchlist 失败：" + (listRes2.reason || "unknown"));
    selectedOrderIds2 = [];
  } else {
    const snap2Orders = parseOrdersResponse(listRes2.body);
    selectedOrderIds2 = snap2Orders.selectedOrderIds;
    rowRefundedOrderIds2 = snap2Orders.rowRefundedOrderIds;
    blockingAlerts2.push(...snap2Orders.riskAlerts);
    const fp1Map = snap1Orders.addressFingerprints || {};
    const fp2Map = snap2Orders.addressFingerprints || {};
    const changedAddrOrders = [];
    for (const [oid, fp1] of Object.entries(fp1Map)) {
      if (Object.prototype.hasOwnProperty.call(fp2Map, oid) && fp2Map[oid] !== fp1) {
        changedAddrOrders.push(oid);
      }
    }
    for (const oid of Object.keys(fp2Map)) {
      if (!Object.prototype.hasOwnProperty.call(fp1Map, oid)) {
        changedAddrOrders.push(oid);
      }
    }
    if (changedAddrOrders.length > 0) {
      blockingAlerts2.push(
        "订单 " + [...new Set(changedAddrOrders)].slice(0, 5).join(",") + " 在 500ms 双快照期间收货地址或订单标签发生变更，已中止下单",
      );
    }
  }

  let selectedCarrierText2 = selectedCarrierText;
  let estimatedFreightFen2 = shouldRequotePhase2 ? null : estimatedFreightFen;
  let perPackageFreightFen2 = shouldRequotePhase2 ? [] : perPackageFreightFen;
  if (shouldRequotePhase2 && quoteRes2) {
    if (quoteRes2.captchaDetected || quoteRes2.authRedirected) {
      blockingAlerts2.push(quoteRes2.authRedirected ? "二次快照运费试算期间登录失效" : "二次快照运费试算触发抖店安全验证");
    } else if (!quoteRes2.ok) {
      blockingAlerts2.push("二次快照运费试算失败：" + (quoteRes2.reason || "unknown"));
    } else {
      const qData2 = quoteRes2.body?.data || {};
      if (qData2.send_address_uncovered) {
        blockingAlerts2.push(String(qData2.send_address_uncovered?.hint || "二次快照发件地址不在在线寄件揽收覆盖范围"));
      }
      if (Array.isArray(qData2.fail_order_ids) && qData2.fail_order_ids.length > 0) {
        blockingAlerts2.push("二次快照以下订单运费计价失败：" + qData2.fail_order_ids.join(","));
      }
      const expressList2 = Array.isArray(qData2.express_info) ? qData2.express_info : [];
      const wantedCode2 = normCarrier(selectedCarrierCode || selectedCarrierText);
      const hitCarrier2 = expressList2.find(
        (c) => c && !c.cant_send && normCarrier(c.logistics_company_code || c.logistics_company_name) === wantedCode2,
      );
      if (hitCarrier2) {
        const totalCost2 = Number(hitCarrier2.total_cost ?? hitCarrier2.total_logistics_cost ?? 0);
        if (Number.isFinite(totalCost2) && totalCost2 > 0) {
          estimatedFreightFen2 = Math.round(totalCost2);
          selectedCarrierText2 = String(hitCarrier2.logistics_company_name || hitCarrier2.logistics_company_code || selectedCarrierText).trim();
          const priceInfos2 = Array.isArray(hitCarrier2.price_infos) ? hitCarrier2.price_infos : [];
          perPackageFreightFen2 = priceInfos2
            .map((pi) => Math.round(Number(pi?.logistics_cost ?? 0) + Number(pi?.insured_cost ?? 0)))
            .filter((n) => Number.isSafeInteger(n) && n > 0);
        } else {
          blockingAlerts2.push("二次快照物流商「" + selectedCarrierText + "」返回无效报价");
        }
      } else {
        blockingAlerts2.push("二次快照所选物流商「" + selectedCarrierText + "」已不可发或报价消失");
      }
    }
  }

  const secondSnapshot = {
    selectedOrderIds: selectedOrderIds2,
    matchedAddressOptions,
    duplicateAddressDetected,
    verifiedUniqueAddressCount,
    selectedAddressText,
    selectedCarrierText: selectedCarrierText2,
    estimatedFreightFen: estimatedFreightFen2,
    ...(perPackageFreightFen2.length > 0 ? { perPackageFreightFen: perPackageFreightFen2 } : {}),
    blockingAlerts: [...new Set(blockingAlerts2)],
    rowRefundedOrderIds: rowRefundedOrderIds2,
  };
  steps.push("已完成 500ms 真实后端双快照比对（直连 RPC + 地址指纹 + 二次实时运费试算）");

  const phase2AuthHit = Boolean(listRes2?.authRedirected || quoteRes2?.authRedirected);
  const phase2CaptchaHit = Boolean(listRes2?.captchaDetected || quoteRes2?.captchaDetected);
  const rpcReady = Boolean(
    !phase2AuthHit &&
    !phase2CaptchaHit &&
    matchedAddrRecord &&
    selectedCarrierCode &&
    shopOrderList.length > 0 &&
    secondSnapshot.blockingAlerts.length === 0 &&
    secondSnapshot.estimatedFreightFen !== null,
  );
  return {
    rpcReady,
    ...(phase2AuthHit ? { authRedirected: true } : {}),
    ...(phase2CaptchaHit ? { captchaDetected: true } : {}),
    ...(phase2AuthHit
      ? { error: "AUTH_EXPIRED: 二次快照期间抖店登录已失效" }
      : phase2CaptchaHit
        ? { error: "CAPTCHA_REQUIRED: 二次快照期间触发抖店安全验证" }
        : {}),
    firstSnapshot,
    secondSnapshot,
    ...(rpcReady
      ? {
          bookingPayload: {
            address: matchedAddrRecord,
            logistics_company_code: selectedCarrierCode,
            shop_order_list: shopOrderList,
            matchedShopOrderIds,
            shopOrderToTargetIds: snap1Orders.shopOrderToTargetIds,
          },
        }
      : {}),
    steps,
  };
}, { inp: INPUT });
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(rpcPrep?.captchaDetected)")}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ...rpcPrep, _forensics: _wxtzForensics }), "utf8");
`,
          { egoBin, timeoutMs: 45_000, sessionId, beforeInvoke: () => nodeLimiter.acquire(onlinePostRatePath) },
        );
        const rpcPhase1 = ingestTransportForensics(
          "executeOnlinePostGroup:rpcPhase1",
          rpcPhase1Raw,
          { captchaDetected: rpcPhase1Raw.captchaDetected, authRedirected: rpcPhase1Raw.authRedirected },
        );

        const rpcSteps = [...(rpcPhase1.steps ?? [])];
        const gateVerdict = verifyOnlinePostSnapshotsBeforeSubmit(input, rpcPhase1.firstSnapshot, rpcPhase1.secondSnapshot);
        if (rpcPhase1.authRedirected || rpcPhase1.captchaDetected || !gateVerdict.passed || !rpcPhase1.rpcReady || !rpcPhase1.bookingPayload) {
          rpcSteps.push(`⛔ Node 5 锁校验未通过（直连 RPC 未提交）：${rpcPhase1.error ?? gateVerdict.reason ?? "直连预检拦截"}`);
          if (!persistent) {
            try {
              await runTransportScript<{ ok: boolean }>(
                (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, false)}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");
`,
                { egoBin, timeoutMs: 10_000, sessionId },
              );
            } catch {}
          }
          const riskBlocked = Boolean(rpcPhase1.authRedirected || rpcPhase1.captchaDetected);
          return {
            ok: !riskBlocked,
            firstSnapshot: rpcPhase1.firstSnapshot,
            secondSnapshot: rpcPhase1.secondSnapshot,
            submitted: false,
            capturedTrackingNos: [],
            steps: rpcSteps,
            ...(riskBlocked
              ? {
                  error:
                    rpcPhase1.error ??
                    (rpcPhase1.authRedirected ? "AUTH_EXPIRED: 抖店登录已失效" : "CAPTCHA_REQUIRED: 触发抖店安全验证"),
                }
              : {}),
          };
        }

        if (beforeSubmitClick) {
          await beforeSubmitClick();
        }

        const rpcPhase3Raw = await runTransportScript<{
          ok: boolean;
          submitted: boolean;
          ambiguous?: boolean;
          capturedTrackingNos: string[];
          capturedWaybills?: Array<{ externalOrderId: string; trackingNo: string }>;
          steps: string[];
          error?: string;
          _forensics?: TransportForensicsPayload;
        }>(
          (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const BOOKING = ${JSON.stringify(rpcPhase1.bookingPayload)};
const TARGET_IDS = ${JSON.stringify(input.targetOrderIds)};
const out = await page.evaluate(async ({ booking, targetIds }) => {
  ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
  const localSteps = [];
  const trackNos = new Set();
  const waybillByOrderId = new Map();
  const cleanTargets = (targetIds || []).map((s) => String(s).trim()).filter(Boolean);
  const targetSet = new Set(cleanTargets);
  const targetsByParent = new Map();
  for (const tid of cleanTargets) {
    const parent = tid.replace(/_\\d+$/, "");
    if (!targetsByParent.has(parent)) targetsByParent.set(parent, []);
    targetsByParent.get(parent).push(tid);
  }
  const targetsByShopOrder = new Map();
  const rawShopMap = booking?.shopOrderToTargetIds && typeof booking.shopOrderToTargetIds === "object"
    ? booking.shopOrderToTargetIds
    : {};
  for (const [sid, ids] of Object.entries(rawShopMap)) {
    const cleanSid = String(sid || "").trim();
    if (!cleanSid || !Array.isArray(ids)) continue;
    const valid = [...new Set(ids.map((x) => String(x || "").trim()).filter((x) => targetSet.has(x)))];
    if (valid.length > 0) targetsByShopOrder.set(cleanSid, valid);
  }
  const MOBILE_RE = /^1[3-9]\\d{9}$/;
  const EPOCH_MS_RE = /^1[6-9]\\d{11}$/;
  const TRACK_RE = /^(?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\\d{10,18}$/i;
  const addTrack = (raw, rawOrderId, allowParentMap = true) => {
    const clean = String(raw || "").trim();
    if (!clean || !TRACK_RE.test(clean) || MOBILE_RE.test(clean) || EPOCH_MS_RE.test(clean) || targetSet.has(clean)) {
      return;
    }
    trackNos.add(clean);
    const oid = String(rawOrderId || "").trim();
    if (!oid) return;
    let matchedAny = false;
    if (targetSet.has(oid)) {
      waybillByOrderId.set(oid, clean);
      matchedAny = true;
    }
    if (allowParentMap) {
      const mappedByShop = targetsByShopOrder.get(oid);
      if (mappedByShop && mappedByShop.length > 0) {
        for (const tid of mappedByShop) waybillByOrderId.set(tid, clean);
        matchedAny = true;
      }
      if (!matchedAny) {
        const parent = oid.replace(/_\\d+$/, "");
        const mappedByShopParent = targetsByShopOrder.get(parent);
        if (mappedByShopParent && mappedByShopParent.length > 0) {
          for (const tid of mappedByShopParent) waybillByOrderId.set(tid, clean);
          matchedAny = true;
        } else {
          const mapped = targetsByParent.get(parent);
          if (mapped && mapped.length === 1) {
            waybillByOrderId.set(mapped[0], clean);
            matchedAny = true;
          }
        }
      }
    }
  };
  const extractEntryOrderIds = (obj) => {
    const childIds = [];
    const parentIds = [];
    if (!obj || typeof obj !== "object") return { childIds, parentIds };
    const pushTo = (arr, v) => {
      const s = String(v ?? "").trim();
      if (s) arr.push(s);
    };
    pushTo(childIds, obj.sku_order_id);
    pushTo(childIds, obj.item_order_id);
    if (Array.isArray(obj.sku_order_ids)) obj.sku_order_ids.forEach((v) => pushTo(childIds, v));
    if (Array.isArray(obj.item_order_ids)) obj.item_order_ids.forEach((v) => pushTo(childIds, v));
    if (Array.isArray(obj.product_item)) {
      for (const p of obj.product_item) {
        pushTo(childIds, p?.item_order_id);
        pushTo(childIds, p?.sku_order_id);
        pushTo(childIds, p?.order_id);
      }
    }
    pushTo(parentIds, obj.shop_order_id);
    pushTo(parentIds, obj.order_id);
    if (Array.isArray(obj.shop_order_ids)) obj.shop_order_ids.forEach((v) => pushTo(parentIds, v));
    if (Array.isArray(obj.order_ids)) obj.order_ids.forEach((v) => pushTo(parentIds, v));
    return {
      childIds: [...new Set(childIds)],
      parentIds: [...new Set(parentIds)],
    };
  };
  const recordEntryTrack = (trackNo, entry) => {
    const { childIds, parentIds } = extractEntryOrderIds(entry);
    const matchedChildren = childIds.filter((id) => targetSet.has(id));
    if (matchedChildren.length > 0) {
      for (const cid of matchedChildren) addTrack(trackNo, cid, false);
      for (const pid of parentIds) {
        if (targetSet.has(pid)) addTrack(trackNo, pid, false);
      }
      return true;
    }
    let anyId = false;
    for (const cid of childIds) {
      addTrack(trackNo, cid, true);
      anyId = true;
    }
    for (const pid of parentIds) {
      addTrack(trackNo, pid, true);
      anyId = true;
    }
    return anyId;
  };

  const bookRes = await safeFetchJson("/api/order/create_online_send_track_nos_and_deliver_goods?_bid=ffa_order&aid=4272", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      appid: 1,
      source: "online_send",
      deliver_type: 5,
      address: booking.address,
      fetch_type: 0,
      logistics_company_code: booking.logistics_company_code,
      shop_order_list: booking.shop_order_list,
    }),
  }, 20000);

  if (bookRes.captchaDetected || bookRes.authRedirected || !bookRes.ok || !bookRes.body || typeof bookRes.body !== "object") {
    return {
      ok: false,
      submitted: false,
      ambiguous: true,
      capturedTrackingNos: [],
      steps: ["⚠️ 直连下单请求未收到明确响应，结果待核验防重发"],
      error: "直连下单响应异常（结果未确认，请人工核验防重发）：" + (bookRes.reason || "unknown"),
    };
  }

  const rawCode = bookRes.body.code ?? bookRes.body.st ?? bookRes.body.err_no ?? bookRes.body.errno;
  const data = bookRes.body.data && typeof bookRes.body.data === "object" ? bookRes.body.data : {};
  const successFetch = Array.isArray(data.success_fetch_tracking_no_list) ? data.success_fetch_tracking_no_list : [];
  const successDeliver = Array.isArray(data.success_deliver_list) ? data.success_deliver_list : [];
  const failFetch = Array.isArray(data.fail_fetch_list) ? data.fail_fetch_list : [];
  const failDeliver = Array.isArray(data.fail_deliver_list) ? data.fail_deliver_list : [];

  for (const item of [...successFetch, ...successDeliver]) {
    if (!item || typeof item !== "object") continue;
    const itemTrack = item.tracking_no ?? item.track_no ?? item.logistics_code;
    const nestedList = [
      ...(Array.isArray(item.shop_order_list) ? item.shop_order_list : []),
      ...(Array.isArray(item.order_list) ? item.order_list : []),
    ];
    let recordedAny = false;
    for (const so of nestedList) {
      const soTrack = so?.tracking_no ?? so?.track_no ?? itemTrack;
      if (recordEntryTrack(soTrack, so)) recordedAny = true;
    }
    if (recordEntryTrack(itemTrack, item)) recordedAny = true;
    if (!recordedAny && itemTrack) {
      addTrack(itemTrack);
    }
  }

  const hasSuccess = successDeliver.length > 0 || successFetch.length > 0 || trackNos.size > 0;
  const hasFail = failFetch.length > 0 || failDeliver.length > 0;
  const bizErr = rawCode !== undefined && rawCode !== null && String(rawCode) !== "0";

  if (bizErr && !hasSuccess) {
    return {
      ok: false,
      submitted: false,
      ambiguous: false,
      capturedTrackingNos: [],
      steps: ["⛔ 直连下单返回错误码 " + rawCode],
      error: String(bookRes.body.msg || bookRes.body.message || ("直连下单失败，错误码 " + rawCode)),
    };
  }

  // Immediate transactional readback from 已寄件 primary store (searchPackageList)
  const verifyUrl =
    "/api/order/searchPackageList?appid=1&source=online_send&deliver_type=5&deliver_goods_status=deliver_goods_finish&package_type=0&page=0&pageSize=50&order=desc&order_by=fetch_tracking_no_time&receiver_address=%5B%5D&order_id_or_track_no=" +
    encodeURIComponent((booking.matchedShopOrderIds || []).join(",")) +
    "&_bid=ffa_order&aid=4272";
  const verifyRes = await safeFetchJson(verifyUrl, { credentials: "include" }, 12000);
  if (verifyRes.ok && Array.isArray(verifyRes.body?.data)) {
    for (const pkg of verifyRes.body.data) {
      const st = String(pkg?.online_send_track_status || "");
      if (st === "shop_canceled" || st === "logistics_canceled") continue;
      const pkgTrack = pkg?.tracking_no ?? pkg?.track_no;
      const nestedOrders = [
        ...(Array.isArray(pkg?.order_list) ? pkg.order_list : []),
        ...(Array.isArray(pkg?.shop_order_list) ? pkg.shop_order_list : []),
      ];
      let recordedPkg = false;
      for (const o of nestedOrders) {
        const oTrack = o?.tracking_no ?? o?.track_no ?? pkgTrack;
        if (recordEntryTrack(oTrack, o)) recordedPkg = true;
      }
      if (recordEntryTrack(pkgTrack, pkg)) recordedPkg = true;
      if (!recordedPkg && pkgTrack) {
        addTrack(pkgTrack);
      }
    }
    localSteps.push("已完成 searchPackageList 主表事务回读核验（捕获运单 " + trackNos.size + " 条）");
  }

  const capturedWaybills = [...waybillByOrderId.entries()].map(([externalOrderId, trackingNo]) => ({
    externalOrderId,
    trackingNo,
  }));

  if (hasFail) {
    const failMsgs = [...failFetch, ...failDeliver]
      .map((f) => String(f?.fail_msg || f?.rich_fail_msg || "").trim())
      .filter(Boolean)
      .slice(0, 3)
      .join("；");
    return {
      ok: false,
      submitted: hasSuccess,
      ambiguous: !hasSuccess && trackNos.size === 0,
      capturedTrackingNos: [...trackNos],
      capturedWaybills,
      steps: [...localSteps, "⚠️ 本批次部分下单失败：" + (failMsgs || "存在失败单")],
      error: (hasSuccess ? "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：" : "直连下单失败：") + (failMsgs || "存在失败单"),
    };
  }

  localSteps.unshift("Node 双快照 5 锁全绿，已通过直连 RPC 完成原子批量下单并回读运单");
  return {
    ok: true,
    submitted: true,
    capturedTrackingNos: [...trackNos],
    capturedWaybills,
    steps: localSteps,
  };
}, { booking: BOOKING, targetIds: TARGET_IDS });
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(out?.error && /CAPTCHA|安全验证|vc_is_render|bdturing|400012|http_429|http_403/i.test(String(out.error)))")}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ...out, _forensics: _wxtzForensics }), "utf8");
`,
          { egoBin, timeoutMs: 45_000, sessionId, beforeInvoke: () => nodeLimiter.acquire(onlinePostRatePath) },
        );
        const rpcPhase3 = ingestTransportForensics(
          "executeOnlinePostGroup:rpcPhase3",
          rpcPhase3Raw,
          {
            captchaDetected: Boolean(rpcPhase3Raw.error && /CAPTCHA|安全验证|vc_is_render|bdturing|400012|http_429|http_403/i.test(rpcPhase3Raw.error)),
            authRedirected: Boolean(rpcPhase3Raw.error && /AUTH_EXPIRED|auth_redirected|登录已失效/i.test(rpcPhase3Raw.error)),
          },
        );

        const harvested = new Set<string>(rpcPhase3.capturedTrackingNos ?? []);
        for (const tn of harvestTrackingNumbersFromJson(rpcPhase3, input.targetOrderIds)) {
          harvested.add(tn);
        }
        return {
          ok: rpcPhase3.ok,
          firstSnapshot: rpcPhase1.firstSnapshot,
          secondSnapshot: rpcPhase1.secondSnapshot,
          submitted: rpcPhase3.submitted,
          ...(rpcPhase3.ambiguous ? { ambiguous: true } : {}),
          capturedTrackingNos: [...harvested],
          ...(rpcPhase3.capturedWaybills && rpcPhase3.capturedWaybills.length > 0
            ? { capturedWaybills: rpcPhase3.capturedWaybills }
            : {}),
          steps: [...rpcSteps, ...(rpcPhase3.steps ?? [])],
          ...(rpcPhase3.error ? { error: rpcPhase3.error } : {}),
        };
      }

      // Track B (Visual DOM): assist_fill / confirm_once / dryRunReset / explicit DOM fallback
      // S-07: Split read-only fill + 500ms double-snapshot (Phase 1) -> canonical Node-side @wxtz/shared 5-gate verification (Phase 2) -> explicit post-gate submit/confirm/reset (Phase 3)
      const phase1Raw = await runTransportScript<{
        firstSnapshot: DispatchPageSnapshot;
        secondSnapshot: DispatchPageSnapshot;
        steps: string[];
        captchaDetected?: boolean;
        authRedirected?: boolean;
        _forensics?: TransportForensicsPayload;
      }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const INPUT = ${JSON.stringify(input)};
const LOC = ${JSON.stringify(locators)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const steps = [];

await page.cdp("Network.enable");
await page.events();
const reuseCheck = INPUT.reuseCurrentPage !== false
  ? await page.evaluate(async ({ loc }) => {
      const cur = location.href || "";
      if (!cur.includes("/logistics/online-post")) return { reused: false };
      const isVis = (el) => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      // B-05: Ensure 「待寄件」 tab is active when reusing page (switch back if currently on 「已寄件」)
      const normTxt = (el) => (el?.textContent || "").replace(/\\s+/g, "").trim();
      const pendingTab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find(
        (el) => isVis(el) && /^待寄件/.test(normTxt(el)),
      );
      if (pendingTab) {
        const isActive =
          pendingTab.getAttribute("aria-selected") === "true" ||
          /active|selected/i.test(String(pendingTab.className || "")) ||
          /active|selected/i.test(String(pendingTab.parentElement?.className || ""));
        if (!isActive) {
          pendingTab.click();
          await new Promise((r) => setTimeout(r, 350));
        }
      }
      const inp = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "input[placeholder*='单号']");
      if (!inp) return { reused: false };
      for (const closeBtn of document.querySelectorAll(".aurora-drawer-close, [class*='-drawer-close'], [aria-label='Close']")) {
        const r = closeBtn.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) closeBtn.click();
      }
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return { reused: true };
    }, { loc: LOC })
  : { reused: false };

if (reuseCheck?.reused) {
  steps.push("同页会话复用，跳过重进在线寄件页面");
  await page.evaluate(async ({ loc }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof HTMLElement)) return false;
      const s = window.getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const hasDrawer = () =>
      [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
        .some((el) => isVis(el) && /发货地址|发货物流商|预估总报价/.test(el.textContent || ""));
    const deadline = Date.now() + 1200;
    while (hasDrawer() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 60));
  }, { loc: LOC });
} else {
  await page.goto(LOC.pageUrl, { timeout: 35000 });
  await page.evaluate(async ({ loc }) => {
    const isVis = (el) => {
      if (!el || !(el instanceof HTMLElement)) return false;
      const s = window.getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const inp = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "input[placeholder*='单号']");
      if (inp && isVis(inp)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    await new Promise((r) => setTimeout(r, 150));
  }, { loc: LOC });
}

// Step 1: Close benign popups, apply native no-aftersale filter, search target comma order IDs & check clean rows
const prepRows = await page.evaluate(async ({ inp, loc }) => {
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitUntil = async (pred, timeoutMs = 2500, pollMs = 60) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = pred();
      if (val) return val;
      await sleepIn(pollMs);
    }
    return pred();
  };
  const isVis = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (el, compact = false) => (el?.textContent ?? "").replace(/\\s+/g, compact ? "" : " ").trim();
  const isDisabled = (el) => Boolean(el.disabled || el.getAttribute("aria-disabled") === "true" || /(?:^|[-_\\s])disabled(?:$|[-_\\s])/i.test(el.className || ""));
  const setNative = (el, val) => {
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    el.focus();
    if (setter) setter.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const findBtn = (patterns, scope = document) => {
    for (const b of scope.querySelectorAll("button, [role='button']")) {
      if (isVis(b) && !isDisabled(b) && patterns.some((re) => re.test(norm(b, true)))) return b;
    }
    return null;
  };
  const extractIds = (txt) => [...new Set([...String(txt || "").matchAll(/(?<!\\d)\\d{18,22}(?!\\d)/g)].map((m) => m[0]))];
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;
  const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/;
  const localSteps = [];

  for (const dlg of document.querySelectorAll("[role='dialog'], [class*='-modal-content']")) {
    if (!isVis(dlg)) continue;
    const t = norm(dlg);
    if (/验证码|滑块|安全验证|余额不足|删除|退款|短信|新建地址|发起寄件|发货地址|发货物流商|预估总报价|寄件并发货/.test(t)) continue;
    const close = findBtn([/^我知道了$/, /^已知晓$/, /^知道了$/, /^不再提示$/, /^稍后再说$/, /^关闭$/], dlg);
    if (close) { close.click(); localSteps.push("已关闭普通提示弹窗"); }
  }

  const pendingTabBtn = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find(
    (el) => isVis(el) && /^待寄件/.test(norm(el, true)),
  );
  if (pendingTabBtn) {
    const tabActive =
      pendingTabBtn.getAttribute("aria-selected") === "true" ||
      /active|selected/i.test(String(pendingTabBtn.className || "")) ||
      /active|selected/i.test(String(pendingTabBtn.parentElement?.className || ""));
    if (!tabActive) {
      pendingTabBtn.click();
      localSteps.push("已切回「待寄件」标签页");
      await waitUntil(() => {
        const oi = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "input[placeholder*='单号']");
        return Boolean(oi && isVis(oi));
      }, 1800, 60);
    }
  }

  const afterSelInp = document.querySelector(loc.aftersaleStatusInput || "#aftersale_status");
  const afterSel = afterSelInp?.closest(".aurora-select, [class*='-select-selector'], [role='combobox']") || null;
  if (afterSel && isVis(afterSel) && !norm(afterSel).includes("无售后或售后关闭")) {
    afterSel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    afterSel.click();
    const opt = await waitUntil(
      () => [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].find((o) => isVis(o) && /^无售后或售后关闭$/.test(norm(o, true))) || null,
      1500,
      50,
    );
    if (opt) {
      opt.click();
      localSteps.push("已套用原生「无售后或售后关闭」筛选");
      await waitUntil(() => norm(afterSel).includes("无售后或售后关闭"), 800, 50);
    } else {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
  }

  const orderInput = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "input[placeholder*='单号']");
  const targetIds = (inp.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
  const targetSet = new Set(targetIds);
  const searchIds = [...new Set(targetIds.map((id) => id.replace(/_\\d+$/, "")))];
  const knownRefundSet = new Set((inp.knownRefundedOrderIds || []).map((s) => String(s).trim()));

  if (orderInput && isVis(orderInput) && searchIds.length > 0) {
    const getRowSig = () => [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis).map((tr) => tr.getAttribute("data-row-key") || norm(tr).slice(0, 48)).join("|");
    const prevRowSig = getRowSig();
    setNative(orderInput, searchIds.join(","));
    localSteps.push("已填入 " + searchIds.length + " 笔逗号订单号串");
    const searchBtn = findBtn([new RegExp("^" + (loc.searchButtonText || "查询") + "$"), /^搜索$/, /^筛选$/]);
    if (searchBtn) {
      searchBtn.click();
      localSteps.push("已触发列表查询");
      await waitUntil(() => {
        const spinning = [...document.querySelectorAll("[class*='spin-spinning'], [class*='loading']")].some((el) => isVis(el));
        if (spinning) return false;
        const visRows = [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis);
        const allSeen = new Set();
        for (const tr of visRows) {
          const rk = (tr.getAttribute("data-row-key") || "").trim();
          if (/^\\d{18,22}$/.test(rk)) allSeen.add(rk);
          for (const id of extractIds(norm(tr))) allSeen.add(id);
        }
        if (targetIds.every((id) => allSeen.has(id))) return true;
        if (getRowSig() !== prevRowSig) return true;
        const bodyTxt = norm(document.querySelector("tbody") || document.body);
        return /暂无数据|无数据|未找到/.test(bodyTxt);
      }, 3000, 60);
      await sleepIn(80);
    }
  }

  const foundSet = new Set();
  const checkedSet = new Set();
  const rowRefundedSet = new Set();
  const riskOrders = [];
  const rows = [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis);
  for (const tr of rows) {
    const txt = norm(tr);
    const rk = (tr.getAttribute("data-row-key") || "").trim();
    const ids = /^\\d{18,22}$/.test(rk) ? [rk, ...extractIds(txt)] : extractIds(txt);
    const matched = [...new Set(ids)].filter((id) => targetSet.has(id));
    const cb = tr.querySelector("input[type='checkbox']");
    if (matched.length === 0) {
      if (cb?.checked && !cb.disabled) cb.click();
      continue;
    }
    const isRef = ROW_REFUND_RE.test(txt) || matched.some((id) => knownRefundSet.has(id));
    const isRisk = BUYER_RISK_RE.test(txt);
    for (const id of matched) {
      foundSet.add(id);
      if (isRef) rowRefundedSet.add(id);
      else if (isRisk) riskOrders.push(id);
    }
    if (isRef || isRisk) {
      if (cb?.checked && !cb.disabled) cb.click();
    } else if (cb && !cb.disabled) {
      if (!cb.checked) cb.click();
      for (const id of matched) checkedSet.add(id);
    }
  }

  const missingIds = targetIds.filter((id) => !foundSet.has(id));
  if (checkedSet.size > 0) localSteps.push("已勾选 " + checkedSet.size + " 行目标订单");
  if (missingIds.length > 0) localSteps.push("⚠️ 待寄件列表缺少 " + missingIds.length + " 笔目标单");
  if (rowRefundedSet.size > 0) localSteps.push("⛔ 检测到 " + rowRefundedSet.size + " 笔退款/售后单，已拒绝勾选");
  if (riskOrders.length > 0) localSteps.push("⚠️ 检测到 " + riskOrders.length + " 笔风险留言单，已拦下转人工");

  let drawerOpened = false;
  if (missingIds.length === 0 && rowRefundedSet.size === 0 && riskOrders.length === 0 && checkedSet.size > 0) {
    const openBtn = findBtn([new RegExp("^" + (loc.openDrawerButtonText || "发起寄件") + "$")]);
    if (openBtn) {
      openBtn.click();
      drawerOpened = true;
      localSteps.push("已点击「发起寄件」打开核对抽屉");
      await waitUntil(
        () => [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
          .some((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || "")),
        2500,
        60,
      );
    }
  }

  return {
    steps: localSteps,
    missingIds,
    rowRefundedIds: [...rowRefundedSet],
    riskOrders,
    checkedCount: checkedSet.size,
    drawerOpened,
  };
}, { inp: INPUT, loc: LOC });
steps.push(...(prepRows.steps || []));

// Step 2: Inside drawer -> strict unique sender address selection + smart carrier selection (canonical @wxtz/shared carrier table)
const prepDrawer = await page.evaluate(async ({ inp, loc, canFillDrawer }) => {
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitUntil = async (pred, timeoutMs = 2500, pollMs = 60) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = pred();
      if (val) return val;
      await sleepIn(pollMs);
    }
    return pred();
  };
  const isVis = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (el, compact = false) => (el?.textContent ?? "").replace(/\\s+/g, compact ? "" : " ").trim();
  const findDrawer = () =>
    [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
      .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
      .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0))[0] || null;

  const escReg = (s) => String(s).replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
  const matchesAddr = (optionText, weaverNo) => {
    const opt = String(optionText || "").toUpperCase();
    const clean = String(weaverNo || "").trim().toUpperCase();
    if (!clean) return false;
    if (/^[A-Z0-9_-]+$/.test(clean)) {
      return new RegExp("(?:^|[^A-Z0-9])" + escReg(clean) + "(?=$|[^A-Z0-9])").test(opt);
    }
    return opt.includes(clean);
  };
  const normCarrier = (raw) => {
    const t = String(raw || "").trim().toLowerCase();
    if (!t) return "";
    if (t.includes("中通") || /(?<![a-z0-9])(?:zto|zhongtong)(?![a-z0-9])/i.test(t)) return "zhongtong";
    if (t.includes("韵达") || /(?<![a-z0-9])(?:yd|yunda)(?![a-z0-9])/i.test(t)) return "yunda";
    if (t.includes("圆通") || /(?<![a-z0-9])(?:yto|yuantong)(?![a-z0-9])/i.test(t)) return "yuantong";
    if (t.includes("申通") || /(?<![a-z0-9])(?:sto|shentong)(?![a-z0-9])/i.test(t)) return "shentong";
    if (t.includes("极兔") || /(?<![a-z0-9])(?:jt|j&t|jtexpress)(?![a-z0-9])/i.test(t)) return "jtexpress";
    if (t.includes("京东") || /(?<![a-z0-9])jd(?![a-z0-9])/i.test(t)) return "jd";
    if (t.includes("顺丰") || /(?<![a-z0-9])(?:sf|shunfeng)(?![a-z0-9])/i.test(t)) return "shunfeng";
    if (t.includes("邮政") || /(?<![a-z0-9])ems(?![a-z0-9])/i.test(t)) return "ems";
    return "";
  };
  const setNative = (el, val) => {
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    el.focus();
    if (setter) setter.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const localSteps = [];
  if (!canFillDrawer) {
    return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 };
  }

  let drawer = findDrawer();
  if (!drawer) drawer = await waitUntil(findDrawer, 2500, 60);
  if (!drawer) {
    localSteps.push("⚠️ 未检测到「发起寄件」抽屉渲染");
    return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 };
  }

  let addrSel = null;
  const auroraInp = drawer.querySelector("input.aurora-select-input");
  if (auroraInp && isVis(auroraInp)) {
    addrSel = auroraInp.closest(".aurora-select, [class*='-select-selector'], [class*='sender'], [class*='address']") || auroraInp.parentElement;
  }
  if (!addrSel) {
    addrSel = [...drawer.querySelectorAll(".aurora-select, [class*='-select-selector'], [role='combobox'], [class*='sender'] select")]
      .find((el) => isVis(el) && !/物流服务|商品名称|订单备注/.test(norm(el.parentElement || el))) || null;
  }

  let matchedOptionsText = [];
  let duplicateAddressDetected = false;
  let verifiedUniqueAddressCount = 0;
  const cleanNo = String(inp.weaverNo || "").trim();

  const getAddressOptions = () => {
    const std = [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].filter((o) => {
      if (!isVis(o)) return false;
      const t = norm(o);
      return t.length >= 6 && !/^\\d{6,14}$/.test(t);
    });
    if (std.length > 0) return std;
    const pop = [...document.querySelectorAll("[class*='popover'], [class*='popup'], [class*='dropdown']")].find((p) => isVis(p) && p !== drawer && !p.contains(drawer) && /新建地址|省|市|1[3-9]\\d/.test(norm(p)));
    if (!pop) return [];
    return [...pop.querySelectorAll("li, [data-addr-option], div")].filter((el) => {
      if (!isVis(el) || el.querySelector("input, textarea")) return false;
      const t = norm(el);
      if (t.length < 8 || t.length > 260 || t.includes("新建地址")) return false;
      const r = el.getBoundingClientRect();
      return r.height >= 20 && r.height <= 120 && r.width >= 160;
    });
  };

  if (addrSel && cleanNo) {
    if (addrSel.tagName === "SELECT") {
      const opts = [...addrSel.options];
      const hits = opts.filter((o) => matchesAddr(o.textContent || "", cleanNo));
      matchedOptionsText = hits.map((o) => (o.textContent || "").trim());
      verifiedUniqueAddressCount = matchedOptionsText.length;
      duplicateAddressDetected = verifiedUniqueAddressCount > 1;
      if (verifiedUniqueAddressCount === 1) {
        addrSel.value = hits[0].value;
        addrSel.dispatchEvent(new Event("change", { bubbles: true }));
        localSteps.push("唯一命中并选中发件地址：" + matchedOptionsText[0].slice(0, 42));
      } else {
        localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址列表唯一命中 " + cleanNo);
      }
    } else {
      const trigger = addrSel.querySelector("[class*='-select-selector']") || addrSel;
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      trigger.click();
      await waitUntil(
        () =>
          Boolean([...document.querySelectorAll("input")].find((el) => isVis(el) && !el.disabled && !el.readOnly && /联系人|联系电话|详细地址|搜索地址/.test(el.getAttribute("placeholder") || ""))) ||
          getAddressOptions().length > 0,
        1500,
        50,
      );

      // Fast path: type weaverNo directly into address dropdown search input when present instead of scanning virtualized list first
      const directSearchInp = [...document.querySelectorAll("input")].find(
        (el) => isVis(el) && !el.disabled && !el.readOnly && /联系人|联系电话|详细地址|搜索地址/.test(el.getAttribute("placeholder") || ""),
      );
      if (directSearchInp) {
        setNative(directSearchInp, cleanNo);
        directSearchInp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await waitUntil(() => getAddressOptions().some((o) => matchesAddr(norm(o), cleanNo)), 1500, 50);
      }
      let opts = getAddressOptions();
      let hits = opts.filter((o) => matchesAddr(norm(o), cleanNo));
      const uniqueMap = new Map();
      for (const h of hits) {
        const t = norm(h);
        if (!uniqueMap.has(t)) uniqueMap.set(t, h);
      }
      matchedOptionsText = [...uniqueMap.keys()];
      verifiedUniqueAddressCount = matchedOptionsText.length;
      duplicateAddressDetected = verifiedUniqueAddressCount > 1;
      if (verifiedUniqueAddressCount === 1) {
        const getQuoteSig = () => [...drawer.querySelectorAll(loc.carrierCardSelector || "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']")]
          .filter(isVis).map((el) => norm(el).slice(0, 48)).join("|");
        const prevAddrText = norm(addrSel);
        const prevQuoteSig = getQuoteSig();
        const targetEl = uniqueMap.get(matchedOptionsText[0]);
        targetEl.scrollIntoView({ block: "nearest" });
        targetEl.click();
        await waitUntil(() => norm(addrSel).toUpperCase().includes(cleanNo.toUpperCase()), 1200, 50);
        if (norm(addrSel) !== prevAddrText) {
          const quoteStart = Date.now();
          await waitUntil(() => {
            const sig = getQuoteSig();
            const drawerSpin = [...drawer.querySelectorAll("[class*='spin-spinning'], [class*='loading']")].some(isVis);
            if (drawerSpin) return false;
            if (sig && sig !== prevQuoteSig) return true;
            return Date.now() - quoteStart >= 350 && Boolean(sig);
          }, 1200, 60);
        } else {
          await sleepIn(120);
        }
        localSteps.push("唯一命中并选中发件地址：" + matchedOptionsText[0].slice(0, 42));
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址下拉唯一命中 " + cleanNo);
      }
    }
  }

  const blockedCodes = new Set([...(inp.blockedCarriers || []), ...(inp.excludedCarriers || [])].map(normCarrier).filter(Boolean));
  const desiredCodes = [];
  if (inp.preferJdUrgentRelay) desiredCodes.push("jd");
  if (inp.primaryCarrier) desiredCodes.push(normCarrier(inp.primaryCarrier));
  if (inp.fallbackCarrier) desiredCodes.push(normCarrier(inp.fallbackCarrier));

  const collectCards = () => {
    const cardEls = [...drawer.querySelectorAll(loc.carrierCardSelector || "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']")].filter((el) => isVis(el) && !/disabled/i.test(String(el.className || "")));
    const list = [];
    const seenCarrier = new Set();
    for (const el of cardEls) {
      const t = norm(el);
      if (!t || t.length > 160) continue;
      const code = normCarrier(t);
      if (!code || seenCarrier.has(code)) continue;
      seenCarrier.add(code);
      const pm = /[¥￥]\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(t);
      list.push({ el, code, text: t, priceFen: pm ? Math.round(Number.parseFloat(pm[1]) * 100) : 999999 });
    }
    return list;
  };

  let cards = collectCards();
  for (let w = 0; w < 50 && (cards.length === 0 || cards.every((c) => c.priceFen >= 999999)); w++) {
    await sleepIn(100);
    cards = collectCards();
  }
  const allowedCards = cards.filter((c) => !blockedCodes.has(c.code));
  let chosen = null;
  for (const want of desiredCodes) {
    if (!want || blockedCodes.has(want)) continue;
    const hit = allowedCards.find((c) => c.code === want);
    if (hit) { chosen = hit; break; }
  }
  if (!chosen && allowedCards.length > 0) {
    chosen = [...allowedCards].sort((a, b) => a.priceFen - b.priceFen)[0];
  }
  if (chosen) {
    const activeBeforeClick = drawer.querySelector("[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i]");
    const alreadyActive = Boolean(activeBeforeClick && normCarrier(norm(activeBeforeClick)) === chosen.code);
    const quoteReadyBeforeClick = /(?:预估总报价|物流费共计|物流费)[：:\\s]*[¥￥]?\\s*\\d+/.test(norm(drawer));
    if (!alreadyActive || !quoteReadyBeforeClick) {
      chosen.el.scrollIntoView({ block: "nearest" });
      chosen.el.click();
      for (let w = 0; w < 35; w++) {
        await sleepIn(100);
        const activeEl = drawer.querySelector("[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i]");
        const activeOk = activeEl && normCarrier(norm(activeEl)) === chosen.code;
        const quoteOk = /(?:预估总报价|物流费共计|物流费)[：:\\s]*[¥￥]?\\s*\\d+/.test(norm(drawer));
        if (activeOk && quoteOk) break;
      }
    }
    localSteps.push((alreadyActive ? "当前已选中合规快递（跳过重复点击）：" : "已选择合规快递：") + chosen.text.slice(0, 32));
  }

  return {
    steps: localSteps,
    matchedAddressOptions: matchedOptionsText,
    duplicateAddressDetected,
    verifiedUniqueAddressCount,
  };
}, { inp: INPUT, loc: LOC, canFillDrawer: prepRows.drawerOpened });
steps.push(...(prepDrawer.steps || []));

// Step 3: Read 500ms double snapshot (S-01: keep child sku_order_id when targeted)
const readSnapshot = () => page.evaluate(({ loc, addrScan, targetIds }) => {
  const isVis = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
  const extractIds = (txt) => [...new Set([...String(txt || "").matchAll(/(?<!\\d)\\d{18,22}(?!\\d)/g)].map((m) => m[0]))];
  const drawer = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
    .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
    .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0))[0] || null;
  const scope = drawer || document;
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;
  const targetSet = new Set(targetIds || []);

  let selectedOrderIds = [];
  if (drawer) {
    const cleanText = (txt) => String(txt || "").replace(/\\d+天(?:极速退|无理由)/g, "").replace(/商品单ID[:：\\s]*\\d+/g, "");
    const drawerRows = [...drawer.querySelectorAll("tbody tr, [class*='order-item'], [class*='row']")].filter(isVis);
    if (drawerRows.length > 0) {
      const collected = [];
      for (const row of drawerRows) {
        const rowIds = extractIds(cleanText(row.textContent || ""));
        if (rowIds.length === 0) continue;
        const rowTargeted = rowIds.filter((id) => targetSet.has(id));
        for (const id of rowTargeted.length > 0 ? rowTargeted : rowIds) {
          collected.push(id);
        }
      }
      selectedOrderIds = [...new Set(collected)];
    }
    if (selectedOrderIds.length === 0) {
      selectedOrderIds = extractIds(cleanText(drawer.textContent || ""));
    } else if (targetSet.size > 0) {
      const extraIds = extractIds(cleanText(drawer.textContent || "")).filter(
        (id) => !targetSet.has(id) && !drawerRows.some((row) => extractIds(cleanText(row.textContent || "")).includes(id)),
      );
      if (extraIds.length > 0) {
        selectedOrderIds = [...new Set([...selectedOrderIds, ...extraIds])];
      }
    }
  }
  if (selectedOrderIds.length === 0) {
    const checkedRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && tr.querySelector("input[type='checkbox']:checked"));
    selectedOrderIds = [...new Set(checkedRows.flatMap((tr) => extractIds(tr.textContent || "")))];
  }

  const rowRefundedOrderIds = [...new Set(
    [...scope.querySelectorAll("tbody tr")].filter(isVis).flatMap((tr) => {
      const t = norm(tr);
      return ROW_REFUND_RE.test(t) ? extractIds(t) : [];
    }),
  )];

  const blockingAlerts = [];
  for (const modal of document.querySelectorAll("[role='dialog'], [role='alert'], [class*='-modal-content'], [class*='-message-error'], [class*='captcha'], [class*='verify']")) {
    if (!isVis(modal)) continue;
    if (drawer && (modal === drawer || modal.contains(drawer) || drawer.contains(modal))) continue;
    const txt = norm(modal);
    if (/验证码|滑块|安全验证|余额不足|欠费|超区|无法下单|下单失败|登录已过期/.test(txt)) blockingAlerts.push(txt.slice(0, 120));
  }
  const DOM_ADDR_RISK_RE = /改址|改地址|地址变更|地址已修改|地址异常|偏远|超区|停发|不可达|无法下单|无法寄件|转寄/;
  const DOM_REMOTE_PROV_RE = /新疆|西藏|青海|宁夏|内蒙古|海南|香港|澳门|台湾/;
  for (const warnEl of scope.querySelectorAll("[role='alert'], [class*='-alert'], [class*='-warning'], [class*='-tag'], [class*='badge'], [class*='risk'], [class*='tip']")) {
    if (!isVis(warnEl)) continue;
    const txt = norm(warnEl);
    if (txt && txt.length <= 160 && DOM_ADDR_RISK_RE.test(txt)) {
      blockingAlerts.push("页面存在地址/发货预警：" + txt.slice(0, 100));
    }
  }
  const domRowDigestParts = [];
  for (const tr of [...scope.querySelectorAll("tbody tr, [class*='order-item']")].filter(isVis)) {
    const t = norm(tr);
    const rowIds = extractIds(t);
    if (rowIds.length === 0) continue;
    const isTargetRow = targetSet.size === 0 || rowIds.some((id) => targetSet.has(id));
    if (!isTargetRow) continue;
    domRowDigestParts.push(t);
    const remHit = DOM_REMOTE_PROV_RE.exec(t);
    if (remHit) {
      blockingAlerts.push("订单行检测到偏远/特殊地区（" + remHit[0] + "），禁止自动发件");
    }
  }

  let selectedAddressText = "";
  if (drawer) {
    const selNative = drawer.querySelector("[class*='sender'] select, [class*='address'] select");
    if (selNative && selNative.selectedOptions?.[0]) {
      selectedAddressText = (selNative.selectedOptions[0].textContent || "").trim();
    } else {
      const addrEl = drawer.querySelector(".aurora-select-selection-item, [class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item'], .aurora-select");
      selectedAddressText = norm(addrEl);
    }
  } else {
    const selNative = document.querySelector("[class*='sender'] select, [class*='address'] select");
    if (selNative && selNative.selectedOptions?.[0]) {
      selectedAddressText = (selNative.selectedOptions[0].textContent || "").trim();
    } else {
      const addrEl = document.querySelector("[class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item']");
      selectedAddressText = norm(addrEl);
    }
  }

  const CARRIER_RE = /(中通快递|韵达快递|圆通快递|申通快递|极兔速递|京东物流|顺丰速运|邮政快递|中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)/;
  let selectedCarrierText = "";
  for (const el of scope.querySelectorAll("[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i], [aria-checked='true']")) {
    if (!isVis(el)) continue;
    const hit = CARRIER_RE.exec(norm(el))?.[1];
    if (hit) { selectedCarrierText = hit; break; }
  }

  const scopeText = norm(scope);
  const fm =
    /(?:预估总报价|物流费共计|运费合计|预估运费|预计运费|实付运费)[：:\\s]*[¥￥]\\s*(\\d{1,5}(?:\\.\\d{1,2})?)(?!\\d)/.exec(scopeText) ||
    /(?:预估总报价|物流费共计|运费合计|实付运费)[^¥￥\\d]{0,12}[¥￥]?\\s*(\\d{1,5}(?:\\.\\d{1,2})?)(?!\\d)/.exec(scopeText);
  const estimatedFreightFen = fm ? Math.round(Number.parseFloat(fm[1]) * 100) : null;

  const perPackageFreightFen = [];
  if (drawer) {
    for (const tr of [...drawer.querySelectorAll("tbody tr")].filter(isVis)) {
      const t = norm(tr);
      if (!extractIds(t).length) continue;
      const pm = /物流费[：:\\s]*[¥￥]?\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(t);
      if (pm) perPackageFreightFen.push(Math.round(Number.parseFloat(pm[1]) * 100));
    }
  }

  return {
    selectedOrderIds,
    matchedAddressOptions: addrScan.matchedAddressOptions?.length ? addrScan.matchedAddressOptions : (selectedAddressText ? [selectedAddressText] : []),
    duplicateAddressDetected: Boolean(addrScan.duplicateAddressDetected),
    verifiedUniqueAddressCount: addrScan.verifiedUniqueAddressCount ?? (selectedAddressText ? 1 : 0),
    selectedAddressText,
    selectedCarrierText,
    estimatedFreightFen,
    ...(perPackageFreightFen.length > 0 ? { perPackageFreightFen } : {}),
    blockingAlerts: [...new Set(blockingAlerts)],
    rowRefundedOrderIds,
    _domRowDigest: domRowDigestParts.sort().join("||"),
  };
}, { loc: LOC, addrScan: prepDrawer, targetIds: INPUT.targetOrderIds || [] });

const queryLiveBackendSnapshot = () => page.evaluate(async ({ targetIds }) => {
  ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
  if (!/^https?:$/.test(String(location.protocol || ""))) return { supported: false };
  const cleanTargets = (targetIds || []).map((s) => String(s).trim()).filter(Boolean);
  if (cleanTargets.length === 0) return { supported: false };
  const targetSet = new Set(cleanTargets);
  const searchIds = [...new Set(cleanTargets.map((id) => id.replace(/_\\d+$/, "")))];
  const url =
    "/api/order/searchlist?appid=1&source=online_send&deliver_type=5&tab=stock_up&order_status=stock_up&scene=1&page=0&pageSize=100&aftersale_status=1&order_id=" +
    encodeURIComponent(searchIds.join(",")) +
    "&receiver_address=%5B%5D&_bid=ffa_order&aid=4272";
  const res = await safeFetchJson(url, { credentials: "include" }, 5000);
  if (res.captchaDetected || res.authRedirected) {
    return {
      supported: true,
      captchaDetected: Boolean(res.captchaDetected),
      authRedirected: Boolean(res.authRedirected),
      blockingAlerts: [res.authRedirected ? "DOM 双快照复核期间抖店登录失效" : "DOM 双快照复核期间触发抖店安全验证"],
      refundedIds: [],
      fingerprints: {},
    };
  }
  if (!res.ok || !Array.isArray(res.body?.data)) {
    return { supported: false };
  }
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|订单已关闭|已关闭|已取消/;
  const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/;
  const REMOTE_PROVINCE_RE = /新疆|西藏|青海|宁夏|内蒙古|海南|香港|澳门|台湾/;
  const ADDR_MOD_TAG_RE = /改址|改地址|地址变更|地址修改|修改地址|地址异常|偏远|超区|停发|不可达|转寄|换地址|modify_addr|change_addr|addr_change|address_change|address_modify|remote_area|out_of_range/i;
  const extractPart = (v) => (!v ? "" : typeof v === "string" ? v.trim() : typeof v === "object" ? String(v.name ?? v.text ?? v.label ?? v.value ?? "").trim() : "");
  const extractTags = (raw) => {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const t of raw) {
      if (typeof t === "string" || typeof t === "number") { const s = String(t).trim(); if (s) out.push(s); }
      else if (t && typeof t === "object") {
        const ps = [t.text, t.name, t.tag_name, t.label, t.desc, t.key, t.type, t.code, t.value].map((x) => (x === undefined || x === null ? "" : String(x).trim())).filter(Boolean);
        if (ps.length > 0) out.push(ps.join(":"));
      }
    }
    return [...new Set(out)].sort();
  };
  const flatStrs = (val, d = 0) => {
    if (!val || d > 4) return [];
    if (typeof val === "string") return val.trim() ? [val.trim()] : [];
    if (Array.isArray(val)) return val.flatMap((x) => flatStrs(x, d + 1));
    if (typeof val === "object") return Object.entries(val).sort(([a], [b]) => a.localeCompare(b)).flatMap(([k, v]) => flatStrs(v, d + 1).map((s) => k + "=" + s));
    return [];
  };
  const blockingAlerts = [];
  const refundedIds = [];
  const fingerprints = {};
  for (const ord of res.body.data) {
    if (!ord || typeof ord !== "object") continue;
    const sid = String(ord.shop_order_id || "").trim();
    const items = Array.isArray(ord.product_item) ? ord.product_item : [];
    const childIds = items.map((p) => String(p?.item_order_id || p?.sku_order_id || "").trim()).filter(Boolean);
    const matchedChildren = childIds.filter((id) => targetSet.has(id));
    const matchedParent = sid && targetSet.has(sid);
    if (!matchedParent && matchedChildren.length === 0) continue;
    const hitIds = matchedParent ? [...new Set([...matchedChildren, sid])] : matchedChildren;
    const ordStatusText = String(ord.order_status_info?.order_status_text || "");
    const hasItemAs = items.some((p) => {
      const asCode = Number(p?.aftersale_status ?? p?.after_sale_info?.after_sale_status ?? 0);
      const asText = String(p?.after_sale_info?.after_sale_type_text || p?.after_sale_info?.after_sale_text || "");
      return (Number.isFinite(asCode) && asCode > 0) || ROW_REFUND_RE.test(asText);
    });
    if (Number(ord.order_status ?? 2) !== 2 || hasItemAs || ROW_REFUND_RE.test(ordStatusText)) {
      refundedIds.push(...hitIds);
      continue;
    }
    const labelId = sid || hitIds[0] || "";
    const bw = String(ord.buyer_words || "").trim();
    const bwRiskHit = bw ? BUYER_RISK_RE.exec(bw) : null;
    if (bwRiskHit) blockingAlerts.push("订单 " + labelId + " 买家留言含改址/改电话/风险关键词（" + bwRiskHit[0] + "），请人工核对");
    const rec = ord.receiver_info && typeof ord.receiver_info === "object" ? ord.receiver_info : {};
    const pa = rec.post_addr && typeof rec.post_addr === "object" ? rec.post_addr : (ord.post_addr && typeof ord.post_addr === "object" ? ord.post_addr : {});
    const prov = extractPart(pa.province ?? pa.province_name ?? rec.province_name ?? rec.province);
    const city = extractPart(pa.city ?? pa.city_name ?? rec.city_name ?? rec.city);
    const town = extractPart(pa.town ?? pa.town_name ?? rec.town_name ?? rec.town);
    const street = extractPart(pa.street ?? pa.street_name ?? rec.street_name ?? rec.street);
    const detail = String(pa.detail ?? pa.encrypt_detail ?? rec.detail ?? "").trim();
    const trRaw = ord.transfer_receiver_info ?? rec.transfer_receiver_info ?? null;
    const trParts = flatStrs(trRaw);
    const addrTags = extractTags([...(Array.isArray(ord.address_tag) ? ord.address_tag : []), ...(Array.isArray(rec.address_tag) ? rec.address_tag : [])]);
    const shopTags = extractTags(ord.shop_order_tag);
    const trText = trParts.join("|");
    const remHit = REMOTE_PROVINCE_RE.exec([prov, city, detail, trText].filter(Boolean).join(" "));
    if (remHit) blockingAlerts.push("订单 " + labelId + " 收货地址位于偏远/特殊地区（" + remHit[0] + "），禁止自动发件");
    if (trParts.length > 0 || trRaw === true) blockingAlerts.push("订单 " + labelId + " 存在转寄/改址记录（transfer_receiver_info），禁止自动发件");
    const modTag = [...addrTags, ...shopTags].find((t) => ADDR_MOD_TAG_RE.test(t));
    if (modTag) blockingAlerts.push("订单 " + labelId + " 存在地址风险/改址标签（" + modTag.slice(0, 40) + "），禁止自动发件");
    const fp = JSON.stringify({ p: prov, c: city, t: town, s: street, d: detail, tr: trText, at: addrTags, st: shopTags });
    if (sid) fingerprints[sid] = fp;
    for (const id of hitIds) fingerprints[id] = fp;
  }
  return { supported: true, blockingAlerts, refundedIds: [...new Set(refundedIds)], fingerprints };
}, { targetIds: INPUT.targetOrderIds || [] }).catch(() => ({ supported: false }));

const rawFirst = await readSnapshot();
const liveFirst = await queryLiveBackendSnapshot();
await sleep(500);
const rawSecond = await readSnapshot();
const liveSecond = await queryLiveBackendSnapshot();

const mergeLive = (rawSnap, liveSnap) => {
  const { _domRowDigest, ...clean } = rawSnap;
  if (liveSnap && liveSnap.supported) {
    clean.blockingAlerts = [...new Set([...(clean.blockingAlerts || []), ...(liveSnap.blockingAlerts || [])])];
    clean.rowRefundedOrderIds = [...new Set([...(clean.rowRefundedOrderIds || []), ...(liveSnap.refundedIds || [])])];
  }
  return clean;
};
const firstSnapshot = mergeLive(rawFirst, liveFirst);
const secondSnapshot = mergeLive(rawSecond, liveSecond);
if (rawFirst._domRowDigest && rawSecond._domRowDigest && rawFirst._domRowDigest !== rawSecond._domRowDigest) {
  secondSnapshot.blockingAlerts = [...new Set([...secondSnapshot.blockingAlerts, "二次复核期间页面订单行内容发生变化，已中止下单"])];
}
if (liveFirst?.supported && liveSecond?.supported) {
  const fp1 = liveFirst.fingerprints || {};
  const fp2 = liveSecond.fingerprints || {};
  const fpKeys = new Set([...Object.keys(fp1), ...Object.keys(fp2)]);
  for (const k of fpKeys) {
    if (fp1[k] !== fp2[k]) {
      secondSnapshot.blockingAlerts = [...new Set([...secondSnapshot.blockingAlerts, "订单 " + k + " 在 DOM 双快照 500ms 期间后端状态/收货地址发生变更，已中止下单"])];
      break;
    }
  }
}
const _domPhase1Captcha = Boolean(
  liveFirst?.captchaDetected ||
  liveSecond?.captchaDetected ||
  [...(firstSnapshot.blockingAlerts || []), ...(secondSnapshot.blockingAlerts || [])].some((a) => /安全验证|验证码|滑块|CAPTCHA/i.test(String(a)))
);
const _domPhase1Auth = Boolean(
  liveFirst?.authRedirected ||
  liveSecond?.authRedirected ||
  [...(firstSnapshot.blockingAlerts || []), ...(secondSnapshot.blockingAlerts || [])].some((a) => /登录失效|登录已失效|登录已过期|AUTH_EXPIRED/i.test(String(a)))
);
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "_domPhase1Captcha")}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  firstSnapshot,
  secondSnapshot,
  steps,
  captchaDetected: _domPhase1Captcha,
  authRedirected: _domPhase1Auth,
  _forensics: _wxtzForensics,
}), "utf8");
`,
        { egoBin, timeoutMs: 75_000, sessionId, beforeInvoke: () => nodeLimiter.acquire(onlinePostRatePath) },
      );

      const phase1 = ingestTransportForensics(
        "executeOnlinePostGroup:domPhase1",
        phase1Raw,
        { captchaDetected: phase1Raw.captchaDetected, authRedirected: phase1Raw.authRedirected },
      );

      // Phase 2 (Node-side): Canonical @wxtz/shared 5-gate + double-snapshot verification BEFORE clicking submit!
      const gateVerdict = verifyOnlinePostSnapshotsBeforeSubmit(input, phase1.firstSnapshot, phase1.secondSnapshot);
      const steps = [...(phase1.steps ?? [])];
      if (!gateVerdict.passed && input.mode !== "assist_fill") {
        steps.push(`⛔ Node 5 锁校验未通过（未点击提交）：${gateVerdict.reason ?? "安全锁拦截"}`);
        if (!persistent) {
          try {
            await runTransportScript<{ ok: boolean }>(
              (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, false)}
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");
`,
              { egoBin, timeoutMs: 10_000, sessionId },
            );
          } catch {}
        }
        return {
          ok: true,
          firstSnapshot: phase1.firstSnapshot,
          secondSnapshot: phase1.secondSnapshot,
          submitted: false,
          capturedTrackingNos: [],
          steps,
        };
      }

      // Phase 3: Execute confirm highlight / full_auto submit (with pre-click event drain & strict waybill harvesting) / assist_fill reset
      if (input.mode === "full_auto" && beforeSubmitClick) {
        await beforeSubmitClick();
      }
      const phase3Raw = await runTransportScript<{
        ok: boolean;
        submitted: boolean;
        ambiguous?: boolean;
        awaitingHumanConfirm?: boolean;
        resetDone?: boolean;
        capturedTrackingNos: string[];
        steps: string[];
        error?: string;
        _forensics?: TransportForensicsPayload;
      }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const INPUT = ${JSON.stringify(input)};
const LOC = ${JSON.stringify(locators)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localSteps = [];
const cdpTrackNos = new Set();
const TARGET_SET = new Set((INPUT.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean));
const MOBILE_RE = /^1[3-9]\\d{9}$/;
const EPOCH_MS_RE = /^1[6-9]\\d{11}$/;
const TRACK_RE = /^(?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\\d{10,18}$/i;
const TRACK_KEY_RE = /^(?:track_?nos?|tracking_?nos?|waybill_?nos?|waybill_?codes?|logistics_?codes?|logistics_?nos?|mail_?nos?|express_?nos?)$/i;
const CANCELLED_ROW_RE = /商家取消|已取消|已取消寄件|取消寄件成功|运单已作废|已作废|已关闭|退款成功/;

// S-10: Strict tracking-key-only harvester (never harvests arbitrary arrays/timestamps/product IDs)
function harvestTrackNos(val, depth = 0, fromTrackingKey = false) {
  if (!val || depth > 6) return;
  if (typeof val === "string") {
    if (!fromTrackingKey) return;
    const clean = val.trim();
    if (TRACK_RE.test(clean) && !MOBILE_RE.test(clean) && !EPOCH_MS_RE.test(clean) && !TARGET_SET.has(clean)) {
      cdpTrackNos.add(clean);
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) harvestTrackNos(item, depth + 1, fromTrackingKey && typeof item === "string");
    return;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      if (TRACK_KEY_RE.test(k)) {
        harvestTrackNos(v, depth + 1, true);
      } else if (v && typeof v === "object") {
        harvestTrackNos(v, depth + 1, false);
      }
    }
  }
}

let submitted = false;
let ambiguous = false;
let awaitingHumanConfirm = false;
let resetDone = false;
let submitError = undefined;
let keepPageOnFinish = false;
const capturedTrackingNos = [];

if (INPUT.mode === "confirm_once") {
  awaitingHumanConfirm = true;
  await page.evaluate(({ loc }) => {
    const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...document.querySelectorAll("button")].find((b) => isVis(b) && re.test((b.textContent || "").replace(/\\s+/g, "").trim()));
    if (btn) {
      btn.scrollIntoView({ block: "center" });
      btn.style.outline = "3px solid #d96b43";
      btn.style.boxShadow = "0 0 0 6px rgba(217, 107, 67, 0.28)";
    }
  }, { loc: LOC });
  localSteps.push("5 锁全绿，已高亮「寄件并发货」按钮并保留页面，等待运营点 1 下确认");
  keepPageOnFinish = true;
} else if (INPUT.mode === "full_auto") {
  // S-10: Drain stale CDP network events RIGHT BEFORE clicking submit so pre-click responses never leak in
  await page.events();
  const clickRes = await page.evaluate(({ loc }) => {
    const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const isDisabled = (el) => Boolean(el.disabled || el.getAttribute("aria-disabled") === "true" || /(?:^|[-_\\s])disabled(?:$|[-_\\s])/i.test(el.className || ""));
    const drawer = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
      .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
      .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0))[0] || document;
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...drawer.querySelectorAll("button, [role='button']")].find((b) => isVis(b) && !isDisabled(b) && re.test((b.textContent || "").replace(/\\s+/g, "").trim()));
    if (!btn) return { clicked: false };
    btn.click();
    return { clicked: true, label: (btn.textContent || "").trim() };
  }, { loc: LOC });

  if (!clickRes.clicked) {
    submitError = "未找到可点击的抽屉下单按钮「寄件并发货」";
    keepPageOnFinish = true;
  } else {
    localSteps.push("Node 双快照 5 锁全绿，已点击「" + clickRes.label + "」提交下单");
    let settled = null;
    for (let i = 0; i < 45; i++) {
      await sleep(120);
      const evts = await page.events();
      for (const ev of evts) {
        if (ev.method === "Network.responseReceived") {
          const rid = ev.params?.requestId;
          const resUrl = String(ev.params?.response?.url || "");
          const mime = String(ev.params?.response?.mimeType || "");
          if (rid && /json/i.test(mime) && /waybill|deliver|logistics|package|online|post|order/i.test(resUrl)) {
            try {
              const rb = await page.cdp("Network.getResponseBody", { requestId: rid }, { timeout: 4000 });
              const raw = rb?.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : rb?.body;
              if (raw && raw.trim().startsWith("{")) harvestTrackNos(JSON.parse(raw));
            } catch {}
          }
        }
      }
      const probe = await page.evaluate(({ loc, targetIds }) => {
        const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const norm = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
        const drawer = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
          .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))[0] || null;
        const partialFailRe = /(?:失败\\s*[1-9]\\d*\\s*单|部分失败|下单失败|寄件失败)/;
        for (const m of document.querySelectorAll("[role='alert'], [role='status'], [class*='-message'], [class*='-notification'], [class*='-modal-content']")) {
          if (!isVis(m) || (drawer && (m === drawer || m.contains(drawer)))) continue;
          const t = norm(m);
          if (partialFailRe.test(t)) {
            const hasPartialSuccess = /成功\\s*[1-9]\\d*\\s*单/.test(t);
            return { state: hasPartialSuccess ? "partial" : "ambiguous", reason: t.slice(0, 120) };
          }
          if (/余额不足|欠费|超区|验证码|滑块|无法下单/.test(t)) return { state: "ambiguous", reason: t.slice(0, 100) };
        }
        const toast = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].find((el) => isVis(el) && /寄件成功|下单成功|发货成功|预约成功/.test(norm(el)));
        if (toast) return { state: "ok", text: norm(toast) };
        if (!drawer) {
          const bodyIds = new Set([...(document.body?.innerText || "").matchAll(/(?<!\\d)\\d{18,22}(?!\\d)/g)].map((m) => m[0]));
          if (targetIds.length > 0 && targetIds.every((id) => !bodyIds.has(id))) return { state: "ok", text: "抽屉已关闭且目标单已移出待寄件" };
        }
        return null;
      }, { loc: LOC, targetIds: [...TARGET_SET] });

      if (probe) {
        if (probe.state === "ok") {
          submitted = true;
          settled = probe;
          break;
        }
        if (probe.state === "partial") {
          submitted = true;
          submitError = "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：" + probe.reason;
          settled = probe;
          break;
        }
        if (probe.state === "ambiguous") {
          ambiguous = true;
          submitError = "点击下单后抖店返回异常提示（结果未确认，请人工核验防重发）：" + probe.reason;
          settled = probe;
          break;
        }
      }
    }
    if (!settled) {
      ambiguous = true;
      submitError = "点击下单后 5.5 秒内未观察到成功确认，结果待人工核验防重发";
    }
    // If submitted but no waybill captured from CDP yet, switch to 「已寄件」 tab once, filtering cancelled/voided rows!
    if (submitted && cdpTrackNos.size === 0) {
      const scraped = await page.evaluate(async ({ loc, targetIds, cancelledReSrc }) => {
        const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const cancelledRe = new RegExp(cancelledReSrc);
        const tab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && new RegExp("^" + (loc.shippedTabText || "已寄件")).test((el.textContent || "").trim()));
        if (tab) { tab.click(); await new Promise((r) => setTimeout(r, 700)); }
        const found = [];
        for (const tr of document.querySelectorAll("tbody tr")) {
          if (!isVis(tr)) continue;
          const t = tr.textContent || "";
          if (cancelledRe.test(t)) continue;
          if (!targetIds.some((id) => t.includes(id))) continue;
          for (const m of t.matchAll(/\\b((?:SF|JT|YT|ZT|YD|JD|STO|EMS)?\\d{10,18})\\b/gi)) {
            if (!/^1[3-9]\\d{9}$/.test(m[1]) && !/^1[6-9]\\d{11}$/.test(m[1]) && !targetIds.includes(m[1])) found.push(m[1]);
          }
        }
        // B-05: Restore 「待寄件」 tab after async waybill scrape so subsequent reuse starts clean
        const pendingTab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && /^待寄件/.test((el.textContent || "").replace(/\\s+/g, "").trim()));
        if (pendingTab) pendingTab.click();
        return [...new Set(found)];
      }, { loc: LOC, targetIds: [...TARGET_SET], cancelledReSrc: CANCELLED_ROW_RE.source });
      for (const tn of scraped) cdpTrackNos.add(tn);
    }
    capturedTrackingNos.push(...cdpTrackNos);
  }
} else if (INPUT.mode === "assist_fill" && INPUT.dryRunReset) {
  resetDone = true;
  await page.evaluate(async ({ loc }) => {
    const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const drawer = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
      .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))[0];
    if (drawer) {
      const closeBtn = drawer.querySelector("button[aria-label='Close'], [class*='drawer-close'], [class*='modal-close']")
        || [...drawer.querySelectorAll("button")].find((b) => isVis(b) && /^(?:取\\s*消|关\\s*闭)$/.test((b.textContent || "").trim()));
      if (closeBtn) closeBtn.click();
    }
    await new Promise((r) => setTimeout(r, 300));
    const searchEl = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "#order_id");
    if (searchEl && "value" in searchEl) {
      const proto = searchEl.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(searchEl, "");
      else searchEl.value = "";
      searchEl.dispatchEvent(new Event("input", { bubbles: true }));
      searchEl.dispatchEvent(new Event("change", { bubbles: true }));
    }
    for (const cb of document.querySelectorAll("tbody input[type='checkbox']:checked")) {
      if (isVis(cb)) cb.click();
    }
  }, { loc: LOC });
  localSteps.push("自检真单演练：已完成双快照回读，未点击提交，并已关闭抽屉清空搜索态");
} else if (INPUT.mode === "assist_fill") {
  localSteps.push("assist_fill 模式：已保留填单页面供人工检查，未点击提交");
  keepPageOnFinish = true;
}

const _domPhase3Captcha = Boolean(submitError && /安全验证|验证码|滑块|CAPTCHA|vc_is_render|bdturing|400012|http_429|http_403/i.test(String(submitError)));
${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "_domPhase3Captcha")}
if (keepPageOnFinish) {
  if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME];
  await task.finish({ keep: [page.label] });
} else {
  ${finishSnippet}
}

fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ok: !submitError,
  submitted,
  ...(resetDone ? { resetDone: true } : {}),
  ...(ambiguous ? { ambiguous: true } : {}),
  ...(awaitingHumanConfirm ? { awaitingHumanConfirm: true } : {}),
  capturedTrackingNos,
  steps: localSteps,
  ...(submitError ? { error: submitError } : {}),
  _forensics: _wxtzForensics,
}), "utf8");
`,
        { egoBin, timeoutMs: 75_000, sessionId, beforeInvoke: () => nodeLimiter.acquire(onlinePostRatePath) },
      );

      const phase3 = ingestTransportForensics(
        "executeOnlinePostGroup:domPhase3",
        phase3Raw,
        {
          captchaDetected: Boolean(
            phase3Raw.error && /安全验证|验证码|滑块|CAPTCHA|vc_is_render|bdturing|400012|http_429|http_403/i.test(phase3Raw.error),
          ),
          authRedirected: Boolean(
            phase3Raw.error && /AUTH_EXPIRED|auth_redirected|登录已失效|登录失效|登录已过期/i.test(phase3Raw.error),
          ),
        },
      );

      return {
        ok: phase3.ok,
        firstSnapshot: phase1.firstSnapshot,
        secondSnapshot: phase1.secondSnapshot,
        submitted: phase3.submitted,
        ...(phase3.resetDone ? { resetDone: true } : {}),
        ...(phase3.ambiguous ? { ambiguous: true } : {}),
        ...(phase3.awaitingHumanConfirm ? { awaitingHumanConfirm: true } : {}),
        capturedTrackingNos: phase3.capturedTrackingNos,
        steps: [...steps, ...(phase3.steps ?? [])],
        ...(phase3.error ? { error: phase3.error } : {}),
      };
    },

    async executeAddressModalPrefill({ input, locators }) {
      return runTransportScript<AddressPrefillExecutionResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const INPUT = ${JSON.stringify(input)};
const LOC = ${JSON.stringify(locators)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await page.goto(LOC.pageUrl, { timeout: 35000 });
await sleep(2200);

// Click "新建地址" / "新增地址"
await page.evaluate(({ btnText }) => {
  const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const btn = [...document.querySelectorAll("button, a, span")].find((el) =>
    isVis(el) && new RegExp("^(?:\\\\+\\\\s*)?(?:" + (btnText || "新建地址") + "|新增地址|添加地址)$").test((el.textContent || "").replace(/\\s+/g, "").trim()),
  );
  if (btn) btn.click();
}, { btnText: LOC.newAddressButtonText });
await sleep(1400);

const res = await page.evaluate(async ({ inp, loc }) => {
  const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const setNative = (el, val) => {
    if (!el) return false;
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    el.focus();
    if (setter) setter.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
    return true;
  };
  const modal = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, .auxo-modal-content, .ant-modal-content, [role='dialog']")]
    .find((m) => isVis(m) && /联系人|详细地址|新建地址|新增地址|发货地址/.test(m.innerText || "")) || document;

  // Step 1: Smart-fill paste + click 「智能识别」 so province/city/district auto-populate
  const smart = modal.querySelector(loc.smartFillTextarea);
  let smartFillClicked = false;
  if (smart && isVis(smart) && inp.smartFillLine) {
    setNative(smart, inp.smartFillLine);
    await sleepIn(180);
    const smartBtn = [...modal.querySelectorAll("button, a, span")].find((b) => isVis(b) && (b.textContent || "").replace(/\\s+/g, "").trim() === (loc.smartFillActionText || "智能识别"));
    if (smartBtn) {
      smartBtn.click();
      smartFillClicked = true;
      await sleepIn(650);
    }
  }

  // Step 2: Explicitly enforce exact alias, phone, detail, and EMPTY aftersaleRemark
  const nameEl = modal.querySelector(loc.contactNameInput);
  const phoneEl = modal.querySelector(loc.contactPhoneInput);
  const detailEl = modal.querySelector(loc.detailAddressInput);
  const remarkEl = modal.querySelector(loc.aftersaleRemarkInput);
  const smsEl = modal.querySelector(loc.smsCodeInput || "input[placeholder*='验证码']");
  if (nameEl) setNative(nameEl, inp.alias);
  if (phoneEl) setNative(phoneEl, inp.contactPhone);
  if (detailEl) setNative(detailEl, inp.detail);
  if (remarkEl) setNative(remarkEl, ""); // 铁律：售后备注必须留空，绝不向买家泄露织女信息！
  if (smsEl && isVis(smsEl)) smsEl.focus();

  const readback = {
    alias: String(nameEl?.value || "").trim(),
    contactPhone: String(phoneEl?.value || "").trim(),
    detail: String(detailEl?.value || "").trim(),
    aftersaleRemark: String(remarkEl?.value || "").trim(),
    hasSmsCodeInput: Boolean(smsEl && isVis(smsEl)),
    smartFillClicked,
  };

  if (inp.dryRunCloseModal) {
    const closeBtn = modal.querySelector("button[aria-label='Close'], [class*='modal-close'], [class*='drawer-close']")
      || [...modal.querySelectorAll("button")].find((b) => isVis(b) && /^取\\s*消$/.test((b.textContent || "").trim()));
    if (closeBtn) closeBtn.click();
  }

  const ok = Boolean(nameEl && readback.alias === inp.alias && readback.aftersaleRemark === "");
  return { ok, readback };
}, { inp: INPUT, loc: LOC });

if (INPUT.dryRunCloseModal) {
  if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME];
  await task.finish({ keep: [] });
} else {
  // 保留页面供人工输入短信验证码并点「确定」
  if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME];
  await task.finish({ keep: [page.label] });
}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ok: res.ok,
  readyForSmsInput: res.ok && !INPUT.dryRunCloseModal,
  readback: res.readback,
  ...(!res.ok ? { error: "新建地址弹窗字段预填或读回校验未通过（售后备注必须为空）" } : {}),
}), "utf8");
`,
        { egoBin, timeoutMs: 75_000, sessionId, beforeInvoke: () => nodeLimiter.acquire(locators.pageUrl || "/ffa/morder/logistics/address") },
      );
    },

    async probeOnlinePostDom({ locators }) {
      const pageUrl = locators.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post";
      const finishSnippet = sessionId
        ? `/* keep session warm */`
        : `await task.finish({ keep: [] });`;
      return runTransportScript<OnlinePostDomProbeResult>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const LOC = ${JSON.stringify(locators)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const curHref = await page.evaluate(() => location.href).catch(() => "");
if (!/login|passport|account\\.jinritemai/i.test(curHref)) {
  if (!curHref || !curHref.includes("/logistics/online-post")) {
    await page.goto(${JSON.stringify(pageUrl)}, { waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(2500);
  } else {
    await sleep(300);
  }
}
const finalUrl = String(await page.url());
const authRedirected = /login|passport|account\\.jinritemai/i.test(finalUrl);
const probe = await page.evaluate(({ loc }) => {
  const isVis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const norm = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
  const visibleBodyText = String(document.body?.innerText ?? "").replace(/\\s+/g, " ").trim();
  const captchaDetected = Boolean(window.__vc_is_render__) || /安全验证|滑块验证|请完成验证|拖拽滑块|人机验证/.test(visibleBodyText);
  const foundSelectors = [];
  const missingSelectors = [];

  const searchInput = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "#order_id");
  if (searchInput && isVis(searchInput)) foundSelectors.push("orderSearchInput");
  else missingSelectors.push("orderSearchInput");

  const searchBtnText = loc.searchButtonText || "查询";
  const searchBtn = [...document.querySelectorAll("button")].find((b) => isVis(b) && norm(b).includes(searchBtnText));
  if (searchBtn) foundSelectors.push("searchButton");
  else missingSelectors.push("searchButton");

  const shippedTabText = loc.shippedTabText || "已寄件";
  const shippedTab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && norm(el).includes(shippedTabText));
  if (shippedTab) foundSelectors.push("shippedTab");
  else missingSelectors.push("shippedTab");

  const tableEl = document.querySelector("table, tbody, [class*='table']");
  if (tableEl && isVis(tableEl)) foundSelectors.push("ordersTable");
  else missingSelectors.push("ordersTable");

  const visibleRowCount = [...document.querySelectorAll("tbody tr")].filter(isVis).length;
  const openDrawerText = loc.openDrawerButtonText || "发起寄件";
  const openDrawerBtn = [...document.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && norm(el).includes(openDrawerText));
  if (openDrawerBtn) foundSelectors.push("openDrawerButton");
  else if (visibleRowCount > 0) missingSelectors.push("openDrawerButton");

  return { captchaDetected, foundSelectors, missingSelectors, visibleRowCount };
}, { loc: LOC });
${finishSnippet}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  ok: !authRedirected && !probe.captchaDetected && probe.missingSelectors.length === 0,
  finalUrl,
  authRedirected,
  captchaDetected: probe.captchaDetected,
  foundSelectors: probe.foundSelectors,
  missingSelectors: probe.missingSelectors,
  visibleRowCount: probe.visibleRowCount,
}), "utf8");
`,
        { egoBin, timeoutMs: 45_000, sessionId, beforeInvoke: () => nodeLimiter.acquire(pageUrl) },
      );
    },

    async cancelOnlinePostPickup({ externalOrderId, trackingNo, locators }) {
      checkWriteAllowed("cancel_pickup");
      const pageUrl = locators.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post";
      const raw = await runTransportScript<CancelPickupExecutionResult & { _forensics?: TransportForensicsPayload }>(
        (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const LOC = ${JSON.stringify(locators)};
const TARGET_OID = ${JSON.stringify(externalOrderId.trim())};
const TARGET_TRACK = ${JSON.stringify((trackingNo ?? "").trim())};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const curHref = await page.evaluate(() => location.href).catch(() => "");
if (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/") || /\\/login|passport/i.test(curHref)) {
  await page.goto(${JSON.stringify(pageUrl)}, { waitUntil: "domcontentloaded" }).catch(() => {});
  await sleep(2200);
}
const finalUrl = String(await page.url());
if (/login|passport|account\\.jinritemai/i.test(finalUrl)) {
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ outcome: "cancel_failed", detail: "抖店登录已失效，无法自动取消寄件" }), "utf8");
} else {
  // Primary Track: Same-origin RPC (searchPackageList -> cancel_online_send_track_nos -> verify success_list + readback)
  const rpcCancel = await page.evaluate(async ({ oid, track }) => {
    ${buildInPageRiskFetchSnippet(getSeededInPageRateOpts())}
    const PICKED_UP_STATUSES = new Set(["collected", "on_the_way", "delivering", "wait_pick", "signed", "returned"]);
    const CANCELLED_STATUSES = new Set(["shop_canceled", "logistics_canceled"]);
    const queryTerm = [oid, track].filter(Boolean).join(",");
    const queryPackages = async (deliverStatus) => {
      const url =
        "/api/order/searchPackageList?appid=1&source=online_send&deliver_type=5&deliver_goods_status=" +
        deliverStatus +
        "&package_type=0&page=0&pageSize=50&order=desc&order_by=fetch_tracking_no_time&receiver_address=%5B%5D&order_id_or_track_no=" +
        encodeURIComponent(queryTerm) +
        "&_bid=ffa_order&aid=4272";
      return safeFetchJson(url, { credentials: "include" }, 12000);
    };

    const matchesPkg = (pkg) => {
      if (!pkg || typeof pkg !== "object") return false;
      const pkgTrack = String(pkg.tracking_no || "").trim();
      if (track && pkgTrack && pkgTrack !== track) return false;
      const ordList = Array.isArray(pkg.order_list) ? pkg.order_list : [];
      const orderHit = ordList.some(
        (o) =>
          String(o?.shop_order_id || "").trim() === oid ||
          (Array.isArray(o?.product_item) && o.product_item.some((p) => String(p?.item_order_id || "").trim() === oid)),
      );
      return orderHit || (Boolean(track) && pkgTrack === track);
    };

    const resFinish = await queryPackages("deliver_goods_finish");
    if (resFinish.captchaDetected || resFinish.authRedirected) {
      return {
        handled: true,
        outcome: "cancel_failed",
        detail: resFinish.authRedirected ? "抖店登录已失效，无法自动取消寄件" : "取消寄件查询触发抖店安全验证，请人工处理",
      };
    }
    let matchedPkg = resFinish.ok && Array.isArray(resFinish.body?.data) ? resFinish.body.data.find(matchesPkg) : null;
    if (!matchedPkg) {
      const resWait = await queryPackages("deliver_goods_wait");
      if (resWait.captchaDetected || resWait.authRedirected) {
        return {
          handled: true,
          outcome: "cancel_failed",
          detail: resWait.authRedirected ? "抖店登录已失效，无法自动取消寄件" : "取消寄件查询触发抖店安全验证，请人工处理",
        };
      }
      matchedPkg = resWait.ok && Array.isArray(resWait.body?.data) ? resWait.body.data.find(matchesPkg) : null;
    }
    if (!matchedPkg) {
      return { handled: false };
    }

    const pkgTrack = String(matchedPkg.tracking_no || track || "").trim();
    const pkgCarrier = String(matchedPkg.logistics_company_code || "").trim();
    const pkgStatus = String(matchedPkg.online_send_track_status || "").trim();
    const buttons = Array.isArray(matchedPkg.buttons) ? matchedPkg.buttons.map(String) : [];

    if (CANCELLED_STATUSES.has(pkgStatus)) {
      return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "抖店寄件单已处于取消状态（" + pkgStatus + "）" };
    }
    if (PICKED_UP_STATUSES.has(pkgStatus)) {
      return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "快递已揽收或已在途（" + pkgStatus + "），自动升格在途拦截" };
    }
    if (!buttons.includes("cancel_online_send")) {
      if (buttons.length > 0) {
        return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "当前包裹不支持取消寄件（可能已揽收）" };
      }
      return { handled: false };
    }
    if (!pkgTrack || !pkgCarrier) {
      return { handled: false };
    }

    const cancelRes = await safeFetchJson("/api/order/cancel_online_send_track_nos?_bid=ffa_order&aid=4272", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appid: 1,
        tab: 1,
        cancel_list: [{ tracking_no: pkgTrack, logistics_company_code: pkgCarrier }],
        cancel_reason_list: ["不想寄/下错单了"],
      }),
    }, 15000);

    if (cancelRes.captchaDetected || cancelRes.authRedirected) {
      return {
        handled: true,
        outcome: "cancel_failed",
        trackingNo: pkgTrack,
        detail: cancelRes.authRedirected ? "取消寄件时登录已失效" : "取消寄件触发抖店安全验证，请人工处理",
      };
    }
    if (!cancelRes.ok || !cancelRes.body || typeof cancelRes.body !== "object") {
      return { handled: false };
    }
    const cData = cancelRes.body.data && typeof cancelRes.body.data === "object" ? cancelRes.body.data : {};
    const successList = Array.isArray(cData.success_list) ? cData.success_list : [];
    const failList = Array.isArray(cData.fail_list) ? cData.fail_list : [];
    if (failList.length > 0) {
      const failMsg = String(failList[0]?.fail_msg || cancelRes.body.msg || "取消寄件失败");
      if (/已揽收|运输中|派送中|派件中|已签收/.test(failMsg)) {
        return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "取消时发现快递已被揽收：" + failMsg };
      }
      return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: "直连取消寄件失败：" + failMsg };
    }
    const rawCode = cancelRes.body.code ?? cancelRes.body.st ?? cancelRes.body.err_no ?? cancelRes.body.errno;
    const inSuccessList = successList.some((x) => {
      if (typeof x === "string") return x.trim() === pkgTrack;
      return String(x?.tracking_no || "").trim() === pkgTrack;
    });
    if (rawCode === 0 || String(rawCode) === "0") {
      if (inSuccessList) {
        return {
          handled: true,
          outcome: "cancelled",
          trackingNo: pkgTrack,
          detail: "已通过在线寄件直连 RPC 取消预约快递单并核验成功",
        };
      }
      const verifyFinish = await queryPackages("deliver_goods_finish");
      if (verifyFinish.captchaDetected || verifyFinish.authRedirected) {
        return {
          handled: true,
          outcome: "cancel_failed",
          trackingNo: pkgTrack,
          detail: verifyFinish.authRedirected ? "取消后核验登录已失效" : "取消后核验触发抖店安全验证，请人工处理",
        };
      }
      let verifyPkg = verifyFinish.ok && Array.isArray(verifyFinish.body?.data) ? verifyFinish.body.data.find(matchesPkg) : null;
      if (!verifyPkg) {
        const verifyWait = await queryPackages("deliver_goods_wait");
        if (verifyWait.captchaDetected || verifyWait.authRedirected) {
          return {
            handled: true,
            outcome: "cancel_failed",
            trackingNo: pkgTrack,
            detail: verifyWait.authRedirected ? "取消后核验登录已失效" : "取消后核验触发抖店安全验证，请人工处理",
          };
        }
        verifyPkg = verifyWait.ok && Array.isArray(verifyWait.body?.data) ? verifyWait.body.data.find(matchesPkg) : null;
      }
      if (verifyPkg) {
        const afterStatus = String(verifyPkg.online_send_track_status || "").trim();
        if (CANCELLED_STATUSES.has(afterStatus)) {
          return {
            handled: true,
            outcome: "cancelled",
            trackingNo: pkgTrack,
            detail: "已通过在线寄件直连 RPC 取消预约快递单并经 searchPackageList 回读确认（" + afterStatus + "）",
          };
        }
        if (PICKED_UP_STATUSES.has(afterStatus)) {
          return {
            handled: true,
            outcome: "already_picked_up",
            trackingNo: pkgTrack,
            detail: "取消后回读发现快递已揽收或在途（" + afterStatus + "），自动升格在途拦截",
          };
        }
        return {
          handled: true,
          outcome: "cancel_failed",
          trackingNo: pkgTrack,
          detail: "取消接口返回空 success_list 且回读状态仍为 " + (afterStatus || "未取消") + "，未确认取消",
        };
      }
      return {
        handled: true,
        outcome: "cancel_failed",
        trackingNo: pkgTrack,
        detail: "取消接口返回空 success_list 且回读未确认已取消状态，请人工核对",
      };
    }
    return { handled: false };
  }, { oid: TARGET_OID, track: TARGET_TRACK }).catch(() => ({ handled: false }));

  if (rpcCancel && rpcCancel.handled) {
    ${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(rpcCancel?.detail && /安全验证|CAPTCHA/i.test(String(rpcCancel.detail)))")}
    ${finishSnippet}
    fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
      outcome: rpcCancel.outcome,
      ...(rpcCancel.trackingNo || TARGET_TRACK ? { trackingNo: rpcCancel.trackingNo || TARGET_TRACK } : {}),
      detail: rpcCancel.detail,
      _forensics: _wxtzForensics,
    }), "utf8");
  } else {
  // Fallback Track: Visual DOM cancel modal (027828f1_1844.98ef8996.js: requires cancelReasonList checkbox + 「取消寄件」 confirm button)
  const onOnlinePostNow = await page.evaluate(() => (location.href || "").includes("/logistics/online-post")).catch(() => false);
  if (!onOnlinePostNow) {
    await page.goto(${JSON.stringify(pageUrl)}, { waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(2200);
  }
  const res = await page.evaluate(async ({ loc, oid, track }) => {
    const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const norm = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
    const restorePendingTab = () => {
      const pTab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find(
        (el) => isVis(el) && /^待寄件/.test(norm(el).replace(/\\s+/g, "")),
      );
      if (pTab) pTab.click();
    };
    const setNative = (el, val) => {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      el.focus();
      if (setter) setter.call(el, String(val));
      else el.value = String(val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };

    const shippedTabText = loc.shippedTabText || "已寄件";
    const tab = [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && norm(el).includes(shippedTabText));
    if (tab) { tab.click(); await sleepIn(1000); }

    const inp = document.querySelector(loc.orderIdInput || "#order_id") || document.querySelector(loc.orderSearchTextarea || "input[placeholder*='单号']");
    if (inp && isVis(inp)) {
      setNative(inp, oid);
      const qBtn = [...document.querySelectorAll("button")].find((b) => isVis(b) && /^查\\s*询$|^搜\\s*索$/.test(norm(b)));
      if (qBtn) { qBtn.click(); await sleepIn(1100); }
    }

    const rows = [...document.querySelectorAll("tbody tr")].filter(isVis);
    const matchRow = rows.find((tr) => {
      const t = norm(tr);
      return t.includes(oid) && (!track || t.includes(track));
    });
    if (!matchRow) {
      restorePendingTab();
      return { outcome: "cancel_failed", detail: "在抖店「已寄件」中未找到匹配订单 " + oid };
    }

    const rowTxt = norm(matchRow);
    if (/已取消|取消成功/.test(rowTxt)) {
      restorePendingTab();
      return { outcome: "cancelled", detail: "抖店寄件单已处于取消状态" };
    }
    if (/已揽收|运输中|派送中|派件中|已签收|已发出/.test(rowTxt)) {
      restorePendingTab();
      return { outcome: "already_picked_up", detail: "快递已揽收（" + rowTxt.slice(0, 60) + "），自动升格在途拦截" };
    }

    const cancelBtn = [...matchRow.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && /取消寄件|取消下单/.test(norm(el)));
    if (!cancelBtn) {
      restorePendingTab();
      return { outcome: "cancel_failed", detail: "目标行未找到「取消寄件」按钮（可能已被揽收或不可取消）" };
    }
    cancelBtn.click();
    await sleepIn(700);

    const modals = [...document.querySelectorAll(".online-post-cancel-modal, [role='dialog'], [class*='-modal-content'], [class*='-popconfirm']")].filter(isVis);
    for (const m of modals) {
      // Required in Aurora online-post-cancel-modal: check "不想寄/下错单了" (or first checkbox) before clicking confirm
      const labels = [...m.querySelectorAll("label")].filter(isVis);
      const preferredLabel = labels.find((l) => /不想寄|下错单/.test(norm(l)));
      if (preferredLabel) {
        const cb = preferredLabel.querySelector("input[type='checkbox']");
        if (!cb || !cb.checked) preferredLabel.click();
        await sleepIn(150);
      } else {
        const firstCb = [...m.querySelectorAll("input[type='checkbox']")].find((c) => !c.disabled && !c.checked);
        if (firstCb) {
          firstCb.click();
          await sleepIn(150);
        }
      }
      const okBtn = [...m.querySelectorAll("button")].find((b) => {
        if (!isVis(b) || b.disabled) return false;
        const bt = norm(b).replace(/\\s+/g, "");
        if (/我再想想|暂不取消/.test(bt)) return false;
        return /^(?:取消寄件|确定|确认|确认取消)$/.test(bt);
      });
      if (okBtn) { okBtn.click(); await sleepIn(1200); break; }
    }

    // S-10: Never treat !afterRow during a loading skeleton as cancelled; wait for table settle & verify explicit cancelled text or settled rows/empty-state
    let finalObs = null;
    for (let w = 0; w < 12; w++) {
      const isLoading = [...document.querySelectorAll("[class*='spin-spinning'], [class*='loading'], [class*='skeleton'], [aria-busy='true']")].some(isVis);
      const pageCancelledText = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].some((el) => isVis(el) && /已取消|取消成功|取消寄件成功/.test(norm(el)));
      const visRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && norm(tr).length > 0 && !/暂无数据|无数据/.test(norm(tr)));
      const afterRow = visRows.find((tr) => norm(tr).includes(oid));
      const afterRowText = afterRow ? norm(afterRow) : "";
      const hasExplicitEmptyState =
        [...document.querySelectorAll("[class*='-empty'], [class*='empty-description'], tbody td")].some((el) => isVis(el) && /暂无数据|没有找到|无数据|空列表/.test(norm(el)));
      finalObs = { afterRowText, pageCancelledText, isLoading, hasExplicitEmptyState, renderedRowCount: visRows.length };
      if (pageCancelledText || (afterRowText && /已取消|取消成功|已揽收|运输中|派送中|派件中|已签收|已发出/.test(afterRowText))) break;
      if (!isLoading && (afterRow || hasExplicitEmptyState || visRows.length > 0)) break;
      await sleepIn(350);
    }
    restorePendingTab();
    if (finalObs?.pageCancelledText || (finalObs?.afterRowText && /已取消|取消成功|取消寄件成功/.test(finalObs.afterRowText))) {
      return { outcome: "cancelled", detail: "已在抖店「已寄件」确认取消预约快递单" };
    }
    if (finalObs?.afterRowText && /已揽收|运输中|派送中|派件中|已签收|已发出/.test(finalObs.afterRowText)) {
      return { outcome: "already_picked_up", detail: "取消时发现快递已被揽收，自动升格在途拦截" };
    }
    if (!finalObs?.afterRowText) {
      if (finalObs?.isLoading) {
        return { outcome: "cancel_failed", detail: "取消后列表仍在加载骨架/转圈，无法确认取消结果，请人工核对" };
      }
      if (finalObs?.hasExplicitEmptyState || (finalObs?.renderedRowCount ?? 0) > 0) {
        return { outcome: "cancelled", detail: "抖店「已寄件」列表已加载完成且目标单已移出，确认取消成功" };
      }
      return { outcome: "cancel_failed", detail: "取消后列表既无明确空态也无已渲染行，无法确认取消结果，请人工核对" };
    }
    return { outcome: "cancel_failed", detail: "点击取消寄件后状态未变为已取消，请人工核对" };
  }, { loc: LOC, oid: TARGET_OID, track: TARGET_TRACK });
  ${buildForensicsDrainAndScreenshotSnippet(incidentsDir, "Boolean(res?.detail && /安全验证|CAPTCHA/i.test(String(res.detail)))")}
  ${finishSnippet}
  fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ...res, ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}), _forensics: _wxtzForensics }), "utf8");
  }
}
`,
        { egoBin, timeoutMs: 45_000, sessionId, beforeInvoke: () => nodeLimiter.acquire("/api/order/cancel_online_send_track_nos") },
      );
      return ingestTransportForensics(
        "cancelOnlinePostPickup",
        raw,
        {
          captchaDetected: Boolean(raw.detail && /安全验证|CAPTCHA/i.test(raw.detail)),
          authRedirected: Boolean(raw.detail && /登录已失效|登录失效|AUTH_EXPIRED/i.test(raw.detail)),
        },
      );
    },
  };
}
