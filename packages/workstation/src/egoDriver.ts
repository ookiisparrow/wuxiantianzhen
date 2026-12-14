import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CANCELLED_DOUDIAN_TRACK_STATUSES,
  WorkstationFaultError,
  classifyWorkstationFault,
  evaluateFourDispatchGates,
  extractWeaverShortCode,
  isCancelledShippedWaybillText,
  normalizeCarrierCode,
  validateDoubleSnapshotEqual,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianListingDraftSpec,
  type DoudianListingReadback,
  type EnvStage,
  type ExpectedSenderAddress,
  type FrontierPushEvent,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "./ariaHealer.ts";
import { buildExportTriggerScriptSnippet, classifyExportVerifyGate } from "./ego/exportCenterDriver.ts";
import { buildFrontierInstallAndDrainSnippet, classifyFrontierPayload } from "./ego/frontierListener.ts";
import {
  DOM_HELPERS_JS,
  DOUDIAN_DIRECT_REQUEST_JS,
  META_PARSER_JS,
  ONLINE_POST_ORDER_PARSER_JS,
  extractCaptureItemTimeBoundsShared,
  parseDoudianTimestampToSecShared,
} from "./ego/inPageSnippets.ts";
import {
  assertLiveDoudianWriteAllowed,
  DEFAULT_OUTBOUND_RATE_BUDGET,
  DoudianOutboundLimiter,
  type DoudianOutboundWriteAction,
  type LiveDoudianWriteTarget,
  type OutboundRateBudgetConfig,
  type RiskForensicsStore,
} from "./ego/riskForensics.ts";
import { buildInPageRiskFetchSnippet, classifyDoudianApiRisk, type InPageRiskFetchOptions } from "./ego/riskGuard.ts";
import { errMsg, isRecord, writeFileAtomic0600 } from "./fsUtils.ts";
import { outcomeFromPostSubmitError } from "./outcome.ts";
import {
  DOUDIAN_AUTH_ERR_RE,
  DOUDIAN_CAPTCHA_ERR_RE,
  DOUDIAN_LOGIN_URL_RE,
  DOUDIAN_PICKED_UP_ROW_RE,
  DOUDIAN_WAYBILL_CANCELLED_ROW_RE,
} from "./rules/doudianRiskRules.ts";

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
const TRACKING_VALUE_RE = /^(?:SF|JT|YT|ZT|YD|JD[A-Z]{0,2}|STO|EMS|DPK)?\d{10,18}$/i;
const TRACKING_KEY_RE = /^(?:track_?nos?|tracking_?nos?|waybill_?nos?|waybill_?codes?|logistics_?codes?|logistics_?nos?|mail_?nos?|express_?nos?)$/i;
const DEFAULT_DOUDIAN_ORIGIN = "https://fxg.jinritemai.com";
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/;
const ALL_PARCEL_EXCEPTION_SUBTYPES = [
  "GOT_PRE_TIMEOUT", "GOT_EXCEPTION", "GOT_SERIOUS_EXCEPTION", "DISPATCH_PRE_TRANS_EXCEPTION", "DISPATCH_TRANS_EXCEPTION",
  "DISPATCH_PRE_SERIOUS_EXCEPTION", "DISPATCH_SERIOUS_EXCEPTION", "TRANS_PRE_EXCEPTION", "TRANS_EXCEPTION",
  "DELIVERY_EXCEPTION", "DISTRIBUTION_EXCEPTION", "SUSPECTED_LOST_SELF", "AUTO_BACK_EXCEPTION",
].join(",");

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

export function evaluateCancelPickupAfterState(obs: {
  afterRowText?: string; pageCancelledText?: boolean; isLoading: boolean; hasExplicitEmptyState: boolean; renderedRowCount: number;
}): { outcome: "cancelled" | "already_picked_up" | "cancel_failed"; detail: string } {
  const rowTxt = String(obs.afterRowText ?? "").trim();
  if (rowTxt && DOUDIAN_PICKED_UP_ROW_RE.test(rowTxt)) {
    return { outcome: "already_picked_up", detail: "取消时发现快递已被揽收，自动升格在途拦截" };
  }
  if (obs.pageCancelledText || (rowTxt && DOUDIAN_WAYBILL_CANCELLED_ROW_RE.test(rowTxt))) {
    return { outcome: "cancelled", detail: "已在抖店「已寄件」确认取消预约快递单" };
  }
  if (!rowTxt) {
    if (obs.isLoading) return { outcome: "cancel_failed", detail: "取消后列表仍在加载骨架/转圈，无法确认取消结果，请人工核对" };
    if (obs.hasExplicitEmptyState || obs.renderedRowCount > 0) {
      return { outcome: "cancelled", detail: "抖店「已寄件」列表已加载完成且目标单已移出，确认取消成功" };
    }
    return { outcome: "cancel_failed", detail: "取消后列表既无明确空态也无已渲染行，无法确认取消结果，请人工核对" };
  }
  return { outcome: "cancel_failed", detail: "点击取消寄件后状态未变为已取消，请人工核对" };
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
      throw new Error(`WXTZ_SIM_ONLY=1 仿真隔离模式禁止回退生产抖店域名，必须显式配置本机回环地址 WXTZ_DOUDIAN_ORIGIN（当前值：${clean || "<未设置>"}）`);
    }
    return clean;
  }
  if (!clean || clean === DEFAULT_DOUDIAN_ORIGIN) return DEFAULT_DOUDIAN_ORIGIN;
  if (LOOPBACK_ORIGIN_RE.test(clean)) return clean;
  throw new Error(`不允许的抖店来源地址（仅允许官方域名或本机回环仿真地址）：${clean}`);
}

export interface CapturedJsonResponse { url: string; status: number; body: unknown; }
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
}
export interface DispatchGroupExecutionInput {
  weaverId: string; weaverNo: string; doudianAddressAlias: string; targetOrderIds: string[];
  parentOrderIdByTarget?: Record<string, string>;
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
}
export interface BrowserRecoveryResult { recovered: boolean; stage: "network_service" | "app_restart" | "skipped"; detail: string; }
export interface CancelPickupExecutionResult { outcome: "cancelled" | "already_picked_up" | "cancel_failed"; trackingNo?: string; detail: string; }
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
  queryAftersalesByOrderIds?(orderIds: readonly string[]): Promise<PassiveCaptureResult>;
  fetchProductSkuPreview?(productId: string): Promise<{
    ok: boolean; productId: string; body?: unknown; authRedirected?: boolean; captchaDetected?: boolean; error?: string;
  }>;
  executeDirectStockUpdate?(params: {
    productId: string; skuId: string; skuCode: string; specDetailIds: string;
    stepStockNum: number; currentStock: number; targetStock: number; reqToken: string;
  }): Promise<StockDrawerExecutionResult>;
  drainFrontierEvents?(): Promise<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[] }>;
  triggerExportReport?(params: { reportKind: DoudianExportReportKind; startSec: number; endSec: number; saveDir: string; resumeTaskId?: string }): Promise<DoudianExportTriggerResult>;
  executeCloneListing(params: {
    cloneUrl: string; spec: DoudianListingDraftSpec; locators: DoudianLocatorsConfig["writers"]["productClone"];
    screenshotPath?: string; verifySelectorOnly?: { fieldKey: string; candidateSelector: string };
  }): Promise<CloneListingExecutionResult>;
  executeStockDrawerUpdate(params: {
    skuCode: string; productId?: string; targetStock: number; locators: DoudianLocatorsConfig["writers"]["stockDrawer"];
  }): Promise<StockDrawerExecutionResult>;
  readonly supportsPipelinedSubmitHook?: boolean;
  executeOnlinePostGroup(params: {
    input: DispatchGroupExecutionInput; locators: DoudianLocatorsConfig["writers"]["onlinePost"];
    beforeSubmitClick?: () => Promise<void>; shouldAbort?: () => boolean;
  }): Promise<DispatchGroupExecutionResult>;
  executeAddressModalPrefill(params: {
    input: AddressPrefillExecutionInput; locators: DoudianLocatorsConfig["writers"]["addressModal"];
  }): Promise<AddressPrefillExecutionResult>;
  probeOnlinePostDom?(params: { locators: DoudianLocatorsConfig["writers"]["onlinePost"] }): Promise<OnlinePostDomProbeResult>;
  recoverBrowserNetwork?(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult>;
  cancelOnlinePostPickup?(params: {
    externalOrderId: string; trackingNo?: string; weaverNo?: string; locators: DoudianLocatorsConfig["writers"]["onlinePost"];
  }): Promise<CancelPickupExecutionResult>;
  close?(): Promise<void>;
}

const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");
const egoSessionExecutionQueues = new Map<string, Promise<unknown>>();

function resolveEgoBin(explicit?: string): string {
  if (explicit && fs.existsSync(explicit)) return explicit;
  if (process.env.WXTZ_EGO_BROWSER_BIN && fs.existsSync(process.env.WXTZ_EGO_BROWSER_BIN)) return process.env.WXTZ_EGO_BROWSER_BIN;
  return fs.existsSync(DEFAULT_EGO_BIN) ? DEFAULT_EGO_BIN : "ego-browser";
}

function sanitizeSessionId(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return /^[a-z0-9]/.test(clean) ? clean : `wxtz-${clean || "session"}`;
}

export interface EgoScriptClockOptions {
  now?: () => number;
  tickMs?: number;
  sleepJumpThresholdMs?: number;
  postWakeGraceMs?: number;
  wakeRetryDelayMs?: number;
}

export class AbortedBeforeSubmitError extends Error {
  readonly faultCode = "ABORTED" as const;

  constructor(message = "ABORTED_BEFORE_SUBMIT: 收到停止指令，Phase 3 下单前已中止") {
    super(message);
    this.name = "AbortedBeforeSubmitError";
  }
}

class SystemSleepInterruptError extends Error {
  constructor(timeoutMs: number) {
    super(`SYSTEM_SLEEP_INTERRUPTED: 系统休眠唤醒中断，ego-browser 脚本未完成 (${timeoutMs}ms)`);
    this.name = "SystemSleepInterruptError";
  }
}

function runEgoNodeScript<T>(
  buildScript: (outFile: string) => string,
  opts: {
    egoBin: string; timeoutMs?: number; sessionId?: string; beforeInvoke?: () => Promise<void>;
    retryOnSleep?: boolean; clock?: EgoScriptClockOptions;
  },
): Promise<T> {
  const timeoutMs = Math.max(1000, Math.min(600_000, opts.timeoutMs ?? 90_000));
  const nowFn = opts.clock?.now ?? Date.now;
  const tickMs = Math.max(20, Math.min(2000, opts.clock?.tickMs ?? 2000));
  const sleepJumpThresholdMs = Math.max(tickMs * 3, opts.clock?.sleepJumpThresholdMs ?? 15_000);
  const postWakeGraceMs = Math.max(50, opts.clock?.postWakeGraceMs ?? 15_000);
  const wakeRetryDelayMs = Math.max(0, opts.clock?.wakeRetryDelayMs ?? 2000);
  const totalBudgetMs = timeoutMs + 5000;

  const invoke = (useSession: boolean): { promise: Promise<T>; waitForExit: Promise<void> } => {
    const outFile = path.join(os.tmpdir(), `wxtz-ego-res-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
    const script = `;{\n${buildScript(outFile)}\n}\n`;
    const args = useSession && opts.sessionId ? ["nodejs", "--session", opts.sessionId, "--timeout-ms", String(timeoutMs)] : ["nodejs"];
    let resolveExit!: () => void;
    let exitResolved = false;
    const markExited = () => { if (!exitResolved) { exitResolved = true; resolveExit(); } };
    const waitForExit = new Promise<void>((res) => { resolveExit = res; });

    const promise = new Promise<T>((resolve, reject) => {
      const child = spawn(opts.egoBin, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
      let stdout = "", stderr = "", settled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null, graceTimer: ReturnType<typeof setTimeout> | null = null;
      let lastTickAt = nowFn(), awakeElapsedMs = 0, sleepDetected = false, postWakeAwakeMs = 0;

      const clearTimers = () => {
        clearInterval(heartbeat);
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      };
      const cleanup = () => { try { fs.rmSync(outFile, { force: true }); } catch {} };
      const abortChild = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        try { child.kill("SIGTERM"); } catch {}
        killTimer = setTimeout(() => { killTimer = null; if (child.exitCode === null && child.signalCode === null) try { child.kill("SIGKILL"); } catch {} }, 1500);
        killTimer.unref?.();
        graceTimer = setTimeout(() => { graceTimer = null; markExited(); }, 2000);
        graceTimer.unref?.();
        cleanup();
        reject(err);
      };

      const heartbeat = setInterval(() => {
        if (settled) return;
        const now = nowFn();
        const dt = Math.max(0, now - lastTickAt);
        lastTickAt = now;
        if (dt > sleepJumpThresholdMs) {
          sleepDetected = true;
          awakeElapsedMs += tickMs;
        } else {
          awakeElapsedMs += dt;
          if (sleepDetected) postWakeAwakeMs += dt;
        }
        if (sleepDetected && postWakeAwakeMs >= postWakeGraceMs) {
          abortChild(new SystemSleepInterruptError(timeoutMs));
        } else if (awakeElapsedMs >= totalBudgetMs) {
          abortChild(
            sleepDetected
              ? new SystemSleepInterruptError(timeoutMs)
              : new WorkstationFaultError("CDP_EVAL_TIMEOUT", `ego-browser 脚本执行超时 (${timeoutMs}ms)`),
          );
        }
      }, tickMs);
      heartbeat.unref?.();

      child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
      child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
      child.on("error", (err) => {
        clearTimers(); cleanup(); markExited();
        if (!settled) { settled = true; reject(new Error(`无法启动 ego-browser (${opts.egoBin})：${err.message}`)); }
      });
      child.on("close", (code) => {
        clearTimers(); markExited();
        if (settled) { cleanup(); return; }
        settled = true;
        try {
          if (fs.existsSync(outFile)) {
            const raw = fs.readFileSync(outFile, "utf8");
            cleanup();
            resolve(JSON.parse(raw) as T);
            return;
          }
        } catch (e) { cleanup(); reject(new Error(`ego-browser 返回 JSON 解析失败：${errMsg(e)}`)); return; }
        cleanup();
        if (sleepDetected || Math.max(0, nowFn() - lastTickAt) > sleepJumpThresholdMs) {
          reject(new SystemSleepInterruptError(timeoutMs));
          return;
        }
        reject(new Error(`ego-browser 退出码 ${code ?? -1}：${(stderr || stdout).trim().slice(0, 400)}`));
      });
      child.stdin?.on("error", () => {});
      child.stdin.end(script, "utf8");
    });
    return { promise, waitForExit };
  };

  const executeWithSessionFallback = async (
    useSession: boolean,
    setActiveExitWait: (w: Promise<void>) => void,
  ): Promise<T> => {
    const first = invoke(useSession);
    setActiveExitWait(first.waitForExit);
    try {
      return await first.promise;
    } catch (err) {
      if (useSession && /unknown option|--session|unexpected argument/i.test(errMsg(err))) {
        await first.waitForExit;
        const fb = invoke(false);
        setActiveExitWait(fb.waitForExit);
        return await fb.promise;
      }
      if (opts.retryOnSleep && err instanceof SystemSleepInterruptError) {
        await first.waitForExit;
        if (wakeRetryDelayMs > 0) await new Promise((r) => setTimeout(r, wakeRetryDelayMs));
        const retry = invoke(useSession);
        setActiveExitWait(retry.waitForExit);
        return await retry.promise;
      }
      throw err;
    }
  };

  if (!opts.sessionId) {
    return Promise.resolve()
      .then(() => opts.beforeInvoke?.())
      .then(() => executeWithSessionFallback(false, () => {}));
  }
  const queueKey = opts.sessionId;
  const prev = egoSessionExecutionQueues.get(queueKey) ?? Promise.resolve();
  let activeExitWait: Promise<void> = Promise.resolve();
  const runSerialized = prev.catch(() => {}).then(async () => {
    await opts.beforeInvoke?.();
    return executeWithSessionFallback(true, (w) => { activeExitWait = w; });
  });
  const tail = runSerialized.then(() => activeExitWait, () => activeExitWait);
  egoSessionExecutionQueues.set(queueKey, tail);
  void tail.finally(() => { if (egoSessionExecutionQueues.get(queueKey) === tail) egoSessionExecutionQueues.delete(queueKey); });
  return runSerialized;
}

function buildOpenSpaceSnippet(spaceName: string, persistentSession = true): string {
  const openFresh = `
const existingSpaces = await listTaskSpaces();
const found = existingSpaces.find((s) => s.name === SPACE_NAME);
task = !found ? await taskSpace(SPACE_NAME)
  : found.ownership === "user" ? await claimTaskSpace(found.id)
  : found.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(found.id)
  : await taskSpace(found.id);
const existingPages = await task.pages();
page = existingPages[0] ?? (await task.adopt((await task.tabs())[0].page));`;
  if (!persistentSession) return `const SPACE_NAME = ${JSON.stringify(spaceName)}; let task = null, page = null;\n${openFresh}`;
  return `const SPACE_NAME = ${JSON.stringify(spaceName)};
globalThis.__wxtzSessions = globalThis.__wxtzSessions || {};
let cached = globalThis.__wxtzSessions[SPACE_NAME], task = cached?.task || null, page = cached?.page || null;
if (task && page) { try { await page.evaluate(() => 1); } catch { task = null; page = null; } }
if (!task || !page) { ${openFresh} globalThis.__wxtzSessions[SPACE_NAME] = { task, page }; }`;
}

interface TransportForensicsPayload {
  flightLog?: Array<Record<string, unknown>>; rateDelta?: { timestamps?: number[]; heavyTimestamps?: number[] };
  triggerPath?: string; pageUrl?: string; verifyType?: string; screenshotPath?: string;
}

function resolveInPageRateBudget(explicit?: Partial<OutboundRateBudgetConfig>): InPageRiskFetchOptions {
  const posEnv = (raw?: string) => { const n = Number(raw); return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined; };
  return {
    maxPer10s: explicit?.maxPer10s ?? posEnv(process.env.WXTZ_OUTBOUND_MAX_PER_10S) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer10s,
    maxPer60s: explicit?.maxPer60s ?? posEnv(process.env.WXTZ_OUTBOUND_MAX_PER_60S) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer60s,
    maxHeavyGoodsPer60s: explicit?.maxHeavyGoodsPer60s ?? posEnv(process.env.WXTZ_OUTBOUND_MAX_HEAVY_60S) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxHeavyGoodsPer60s,
    ...(explicit?.heavyPathPrefixes ? { heavyPathPrefixes: explicit.heavyPathPrefixes } : {}),
  };
}

function buildForensicsDrainAndScreenshotSnippet(incidentsDir: string | null | undefined, captchaCondExpr: string): string {
  const cleanDir = incidentsDir?.trim() || "";
  return `
const _wxtzForensics = await (async () => {
  let flightLog = [], rateDelta = { timestamps: [], heavyTimestamps: [] }, pageUrl = "", triggerPath = "", verifyType = "", screenshotPath = "";
  try {
    const drained = await page.evaluate(() => {
      const _st = window[Symbol.for("app.net.state.v1")];
      const rawLog = Array.isArray(_st?.flightLog) ? _st.flightLog : (Array.isArray(window.__wxtzFlightLog) ? window.__wxtzFlightLog : []);
      const log = rawLog.slice(-60);
      const d = (_st?.rateLimiterDelta && typeof _st.rateLimiterDelta === "object")
        ? _st.rateLimiterDelta
        : (window.__wxtzRateLimiterDelta && typeof window.__wxtzRateLimiterDelta === "object" ? window.__wxtzRateLimiterDelta : null);
      const deltaTimestamps = Array.isArray(d?.timestamps) ? d.timestamps.slice(-60) : [];
      const deltaHeavyTimestamps = Array.isArray(d?.heavyTimestamps) ? d.heavyTimestamps.slice(-60) : [];
      if (d) {
        d.timestamps = [];
        d.heavyTimestamps = [];
      }
      const lastRisk = [...log].reverse().find((r) => r && (r.riskKind === "captcha" || r.riskKind === "auth_expired")) || null;
      return {
        flightLog: log,
        rateDelta: { timestamps: deltaTimestamps, heavyTimestamps: deltaHeavyTimestamps },
        pageUrl: String(location.href || ""), triggerPath: lastRisk?.path ? String(lastRisk.path) : "", verifyType: lastRisk?.verifyType ? String(lastRisk.verifyType) : "",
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
      const pathMod = await import("node:path"), tsNow = Date.now();
      const shotDir = pathMod.join(${JSON.stringify(cleanDir)}, new Date(tsNow + 8 * 3600_000).toISOString().slice(0, 10));
      fs.mkdirSync(shotDir, { recursive: true });
      const shotFile = pathMod.join(shotDir, "cap_" + tsNow + ".png");
      if (typeof page.screenshot === "function") { await page.screenshot({ path: shotFile, timeout: 4000 }); if (fs.existsSync(shotFile)) screenshotPath = shotFile; }
    } catch {}
  }
  return { flightLog, rateDelta, ...(pageUrl ? { pageUrl } : {}), ...(triggerPath ? { triggerPath } : {}), ...(verifyType ? { verifyType } : {}), ...(screenshotPath ? { screenshotPath } : {}) };
})();`;
}

interface RawFetchResult { ok?: boolean; body?: unknown; reason?: string; authRedirected?: boolean; captchaDetected?: boolean; }

export function parseDeltaProbeBodies(
  raw: {
    authBlockedBeforeProbe?: boolean; ok?: boolean; checkedAt?: number; durationMs?: number;
    authRedirected?: boolean; captchaDetected?: boolean;
    bodies?: { tabCnt?: RawFetchResult; afCnt?: RawFetchResult; fastTag?: RawFetchResult; excAggr?: RawFetchResult; afPeek?: RawFetchResult };
  },
  startedAt: number,
): DoudianDeltaProbeSnapshot {
  const durationMs = raw.durationMs ?? Date.now() - startedAt;
  if (raw.authBlockedBeforeProbe) {
    return {
      ok: false, checkedAt: raw.checkedAt ?? Date.now(), durationMs, authRedirected: true, captchaDetected: false,
      stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 0, parcelTotal: 0, parcelAnomalyCount: 0,
    };
  }
  if (!raw.bodies) {
    return { ok: Boolean(raw.ok), checkedAt: raw.checkedAt ?? Date.now(), durationMs, authRedirected: Boolean(raw.authRedirected), captchaDetected: Boolean(raw.captchaDetected) };
  }
  const { tabCnt, afCnt, fastTag, excAggr, afPeek } = raw.bodies;
  const all = [tabCnt, afCnt, fastTag, excAggr, afPeek];
  const authRedirected = Boolean(raw.authRedirected || all.some((r) => r?.authRedirected));
  const captchaDetected = Boolean(raw.captchaDetected || all.some((r) => r?.captchaDetected));
  const isBizOkBody = (r?: RawFetchResult): boolean => {
    if (!r?.ok || !isRecord(r.body)) return false;
    for (const rc of [r.body.code, r.body.err_no, r.body.errno, r.body.st, r.body.status_code, r.body.sub_code]) {
      if (rc === undefined || rc === null) continue;
      const cs = String(rc).trim();
      if (cs !== "" && cs !== "0") return false;
    }
    return true;
  };
  const tabOk = isBizOkBody(tabCnt), afOk = isBizOkBody(afCnt), fastOk = isBizOkBody(fastTag), afPeekOk = isBizOkBody(afPeek);
  const excOk = isBizOkBody(excAggr);
  const ok = !authRedirected && !captchaDetected && tabOk && afOk && fastOk && afPeekOk && (!excAggr || !excAggr.ok || excOk);
  const describeEndpointFail = (name: string, r?: RawFetchResult): string => {
    if (!r) return `${name}(missing)`;
    if (isRecord(r.body)) {
      const code = [r.body.code, r.body.err_no, r.body.errno, r.body.st, r.body.status_code, r.body.sub_code]
        .find((v) => v !== undefined && v !== null && String(v).trim() !== "" && String(v).trim() !== "0");
      const msg = typeof r.body.msg === "string" ? r.body.msg.trim() : typeof r.body.message === "string" ? r.body.message.trim() : "";
      if (code !== undefined) return `${name}(code=${String(code)}${msg ? `:${msg}` : ""})`;
    }
    return `${name}(${r.reason || "failed"})`;
  };
  const failedDetails: string[] = [];
  if (!ok && !authRedirected && !captchaDetected) {
    if (!tabOk) failedDetails.push(describeEndpointFail("tabCnt", tabCnt));
    if (!afOk) failedDetails.push(describeEndpointFail("afCnt", afCnt));
    if (!fastOk) failedDetails.push(describeEndpointFail("fastTag", fastTag));
    if (!afPeekOk) failedDetails.push(describeEndpointFail("afPeek", afPeek));
    if (excAggr && excAggr.ok && !excOk) failedDetails.push(describeEndpointFail("excAggr", excAggr));
  }
  const errorDetail = failedDetails.length > 0 ? failedDetails.join(", ") : undefined;
  const toNum = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : undefined; };
  const dataOf = (r?: RawFetchResult) => (isRecord(r?.body) && isRecord(r.body.data) ? r.body.data : {});
  const ordData = tabOk ? dataOf(tabCnt) : {}, afData = afOk ? dataOf(afCnt) : {}, tagData = fastOk ? dataOf(fastTag) : {};
  const excList = excOk && isRecord(excAggr?.body) && Array.isArray(excAggr.body.data) ? excAggr.body.data : [];
  const afPeekBody = afPeekOk && isRecord(afPeek?.body) ? afPeek.body : {}, afPeekData = isRecord(afPeekBody.data) ? afPeekBody.data : undefined;
  const afPeekItems = Array.isArray(afPeekData?.items) ? afPeekData.items : Array.isArray(afPeekData?.list) ? afPeekData.list : Array.isArray(afPeekBody.data) ? afPeekBody.data : [];
  const latestAftersaleId = afPeekItems
    .slice(0, 5)
    .map((item) => {
      if (!isRecord(item)) return "";
      const afInfo = isRecord(item.after_sale_info) ? item.after_sale_info : isRecord(item.aftersale_info) ? item.aftersale_info : {};
      const id = String(afInfo.after_sale_id ?? afInfo.aftersale_id ?? item.after_sale_id ?? item.aftersale_id ?? item.id ?? item.related_id ?? "").trim();
      if (!id) return "";
      return [id, String(afInfo.after_sale_status ?? afInfo.aftersale_status ?? item.after_sale_status ?? ""), String(afInfo.update_time ?? afInfo.apply_time ?? item.update_time ?? "")].join(":");
    })
    .filter(Boolean)
    .join("|");
  const aggKeys = ["wait_shop_audit_aggregate_count", "wait_shop_receive_or_send_aggregate_count", "wait_user_deal_aggregate_count", "dispute_aggregate_count", "platform_auto_deal_aggregate_count"];
  const categoryKeyMap: ReadonlyArray<readonly [string, string]> = [
    ["wait_shop_audit", "wait_shop_audit_aggregate_count"],
    ["wait_shop_receive_or_send", "wait_shop_receive_or_send_aggregate_count"],
    ["wait_user_deal", "wait_user_deal_aggregate_count"],
    ["dispute", "dispute_aggregate_count"],
    ["platform_auto_deal", "platform_auto_deal_aggregate_count"],
  ];
  const aftersaleCategoryCounts: Record<string, number> = {};
  for (const [label, key] of categoryKeyMap) {
    const val = toNum(afData[key] ?? (label === "wait_shop_audit" ? afData.all_audit : undefined));
    if (val !== undefined) aftersaleCategoryCounts[label] = val;
  }
  const hasCategoryCounts = Object.keys(aftersaleCategoryCounts).length > 0;
  const aftersaleAggregateTotal = aggKeys.some((k) => afData[k] !== undefined) ? aggKeys.reduce((acc, k) => acc + (toNum(afData[k]) ?? 0), 0) : undefined;
  const parcelAnomalyCount = excOk ? excList.reduce((acc, i) => acc + (isRecord(i) ? (toNum(i.exceptionSubTypeCount) ?? 0) : 0), 0) : undefined;
  const waitAudit = toNum(afData.wait_shop_audit_aggregate_count ?? afData.all_audit);
  const platformAuto = toNum(afData.platform_auto_deal_aggregate_count);
  const aftersaleListTotal = afPeekOk ? toNum(afPeekBody.total ?? afPeekData?.total ?? afPeekItems.length) : undefined;
  return {
    ok, checkedAt: raw.checkedAt ?? Date.now(), durationMs, authRedirected, captchaDetected,
    ...(errorDetail ? { errorDetail } : {}),
    ...(toNum(ordData.stock_up) !== undefined ? { stockUpOrders: toNum(ordData.stock_up) } : {}),
    ...(toNum(ordData.exp_ship) !== undefined ? { expShipOrders: toNum(ordData.exp_ship) } : {}),
    ...(waitAudit !== undefined ? { aftersaleWaitAuditCount: waitAudit } : {}),
    ...(platformAuto !== undefined ? { aftersalePlatformAutoCount: platformAuto } : {}),
    ...(aftersaleAggregateTotal !== undefined ? { aftersaleAggregateTotal } : {}),
    ...(hasCategoryCounts ? { aftersaleCategoryCounts } : {}),
    ...(aftersaleListTotal !== undefined ? { aftersaleListTotal } : {}),
    ...(afPeekOk ? { latestAftersaleId } : {}),
    ...(toNum(tagData.Total) !== undefined ? { parcelTotal: toNum(tagData.Total) } : {}),
    ...(toNum(tagData.ShippedCount) !== undefined ? { parcelShippedCount: toNum(tagData.ShippedCount) } : {}),
    ...(toNum(tagData.SignedCount) !== undefined ? { parcelSignedCount: toNum(tagData.SignedCount) } : {}),
    ...(parcelAnomalyCount !== undefined ? { parcelAnomalyCount } : {}),
  };
}

export interface RpcBookingResult {
  ok: boolean;
  submitted: boolean;
  ambiguous?: boolean;
  authRedirected?: boolean;
  captchaDetected?: boolean;
  capturedTrackingNos: string[];
  capturedWaybills: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string }>;
  failedOrderIds?: string[];
  steps: string[];
  error?: string;
}

export function processRpcBookingResult(
  targetOrderIds: readonly string[],
  shopOrderToTargetIds: Record<string, string[]> | undefined,
  bookRes: RawFetchResult,
  verifyRes?: RawFetchResult,
  fallbackCarrierCode?: string,
): RpcBookingResult {
  const bookAuth = Boolean(bookRes.authRedirected);
  const bookCaptcha = Boolean(bookRes.captchaDetected);
  const verifyAuth = Boolean(verifyRes?.authRedirected);
  const verifyCaptcha = Boolean(verifyRes?.captchaDetected);
  if (bookAuth || bookCaptcha || !bookRes.ok || !isRecord(bookRes.body)) {
    const authHit = bookAuth || verifyAuth;
    const capHit = bookCaptcha || verifyCaptcha;
    const reason = bookRes.reason || verifyRes?.reason || "unknown";
    const prefix = authHit ? "AUTH_EXPIRED: " : capHit ? "CAPTCHA_REQUIRED: " : "";
    return {
      ok: false, submitted: false, ambiguous: true,
      ...(authHit ? { authRedirected: true } : {}),
      ...(capHit ? { captchaDetected: true } : {}),
      capturedTrackingNos: [] as string[],
      capturedWaybills: [] as Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string }>,
      steps: ["⚠️ 直连下单请求未收到明确响应，结果待核验防重发"],
      error: prefix
        ? (reason.startsWith(prefix) ? reason : `${prefix}直连下单触发${authHit ? "登录失效" : "安全验证"}（${reason}）`)
        : `直连下单响应异常（结果未确认，请人工核验防重发）：${reason}`,
    };
  }
  const defaultCarrierCode = normalizeCarrierCode(fallbackCarrierCode);
  const extractCarrierCode = (obj: unknown, fallback?: string): string | undefined => {
    if (isRecord(obj)) {
      const raw = String(
        obj.logistics_company_code ?? obj.company_code ?? obj.express_code ?? obj.express ?? obj.logistics_company_name ?? obj.express_name ?? "",
      ).trim();
      const norm = normalizeCarrierCode(raw);
      if (norm) return norm;
    }
    return fallback ? normalizeCarrierCode(fallback) : undefined;
  };
  const localSteps: string[] = [], trackNos = new Set<string>(), waybillByOrderId = new Map<string, { trackingNo: string; carrierCode?: string }>(), failedIdSet = new Set<string>(), failedRawIdSet = new Set<string>();
  const cleanTargets = targetOrderIds.map((s) => String(s).trim()).filter(Boolean);
  const targetSet = new Set(cleanTargets);
  const targetsByParent = new Map<string, string[]>(), targetsByShopOrder = new Map<string, string[]>();
  for (const tid of cleanTargets) {
    const p = tid.replace(/_\d+$/, "");
    targetsByParent.set(p, [...(targetsByParent.get(p) ?? []), tid]);
  }
  for (const [sid, ids] of Object.entries(shopOrderToTargetIds ?? {})) {
    const cleanSid = sid.trim();
    const valid = cleanSid && Array.isArray(ids) ? [...new Set(ids.map((x) => String(x || "").trim()).filter((x) => targetSet.has(x)))] : [];
    if (valid.length > 0) targetsByShopOrder.set(cleanSid, valid);
  }
  const extractEntryOrderIds = (entry: Record<string, unknown>) => {
    const childIds: string[] = [], parentIds: string[] = [];
    const push = (arr: string[], v: unknown) => { const s = String(v ?? "").trim(); if (s) arr.push(s); };
    for (const k of ["sku_order_id", "item_order_id"]) push(childIds, entry[k]);
    for (const k of ["sku_order_ids", "item_order_ids"]) if (Array.isArray(entry[k])) (entry[k] as unknown[]).forEach((v) => push(childIds, v));
    if (Array.isArray(entry.product_item)) {
      for (const p of entry.product_item) if (isRecord(p)) { push(childIds, p.item_order_id); push(childIds, p.sku_order_id); push(childIds, p.order_id); }
    }
    for (const k of ["shop_order_id", "order_id"]) push(parentIds, entry[k]);
    for (const k of ["shop_order_ids", "order_ids"]) if (Array.isArray(entry[k])) (entry[k] as unknown[]).forEach((v) => push(parentIds, v));
    return { uChild: [...new Set(childIds)], uParent: [...new Set(parentIds)] };
  };
  const resolveEntryTargets = (entry: unknown, out: Set<string>, rawOut?: Set<string>): void => {
    if (!isRecord(entry)) return;
    const { uChild, uParent } = extractEntryOrderIds(entry);
    if (rawOut) for (const id of [...uChild, ...uParent]) rawOut.add(id);
    const hitChildren = uChild.filter((id) => targetSet.has(id));
    if (hitChildren.length > 0) {
      for (const cid of hitChildren) out.add(cid);
      for (const pid of uParent) if (targetSet.has(pid)) out.add(pid);
    } else {
      for (const id of [...uChild, ...uParent]) {
        if (targetSet.has(id)) { out.add(id); continue; }
        const byShop = targetsByShopOrder.get(id);
        if (byShop?.length) { for (const tid of byShop) out.add(tid); continue; }
        const parent = id.replace(/_\d+$/, "");
        const byShopParent = targetsByShopOrder.get(parent);
        if (byShopParent?.length) { for (const tid of byShopParent) out.add(tid); continue; }
        const byParent = targetsByParent.get(parent);
        if (byParent?.length) for (const tid of byParent) out.add(tid);
      }
    }
    for (const nk of ["shop_order_list", "order_list"]) {
      if (Array.isArray(entry[nk])) for (const sub of entry[nk] as unknown[]) resolveEntryTargets(sub, out, rawOut);
    }
  };
  const resolveOrderIdToTargets = (oid: string, allowParentMap: boolean): string[] => {
    const out = new Set<string>();
    let matched = false;
    if (targetSet.has(oid)) { out.add(oid); matched = true; }
    if (!allowParentMap) return [...out];
    const byShop = targetsByShopOrder.get(oid);
    if (byShop?.length) { for (const tid of byShop) out.add(tid); matched = true; }
    if (!matched) {
      const parent = oid.replace(/_\d+$/, "");
      const byShopParent = targetsByShopOrder.get(parent);
      if (byShopParent?.length) { for (const tid of byShopParent) out.add(tid); }
      else { const m = targetsByParent.get(parent); if (m?.length) for (const tid of m) out.add(tid); }
    }
    return [...out];
  };
  const addTrack = (raw: unknown, rawOrderId?: unknown, allowParentMap = true, carrierCode?: string, overwriteExisting = true): boolean => {
    const clean = String(raw || "").trim();
    if (!clean || !TRACKING_VALUE_RE.test(clean) || MOBILE_NUMBER_RE.test(clean) || EPOCH_MS_RE.test(clean) || targetSet.has(clean)) return false;
    const oid = String(rawOrderId || "").trim();
    if (!oid) { trackNos.add(clean); return true; }
    const candidates = resolveOrderIdToTargets(oid, allowParentMap);
    if (candidates.length > 0) {
      const nonFailed = candidates.filter((tid) => !failedIdSet.has(tid));
      if (nonFailed.length === 0) return false;
      let recordedAny = false;
      for (const tid of nonFailed) {
        const prev = waybillByOrderId.get(tid);
        if (prev && !overwriteExisting) {
          if (!prev.carrierCode && carrierCode) {
            waybillByOrderId.set(tid, { trackingNo: prev.trackingNo, carrierCode });
          }
          continue;
        }
        const effCarrier = carrierCode ?? prev?.carrierCode;
        waybillByOrderId.set(tid, { trackingNo: clean, ...(effCarrier ? { carrierCode: effCarrier } : {}) });
        recordedAny = true;
      }
      if (recordedAny) trackNos.add(clean);
      return recordedAny;
    }
    if (failedRawIdSet.has(oid)) return false;
    if (overwriteExisting) trackNos.add(clean);
    return overwriteExisting;
  };
  const recordEntry = (trackNo: unknown, entry: unknown, carrierCode?: string, overwriteExisting = true): boolean => {
    if (!isRecord(entry)) return false;
    const effCarrier = extractCarrierCode(entry, carrierCode);
    const { uChild, uParent } = extractEntryOrderIds(entry);
    const hitChildren = uChild.filter((id) => targetSet.has(id));
    if (hitChildren.length > 0) {
      for (const cid of hitChildren) addTrack(trackNo, cid, false, effCarrier, overwriteExisting);
      for (const pid of uParent) if (targetSet.has(pid)) addTrack(trackNo, pid, false, effCarrier, overwriteExisting);
      return true;
    }
    for (const cid of uChild) addTrack(trackNo, cid, true, effCarrier, overwriteExisting);
    for (const pid of uParent) addTrack(trackNo, pid, true, effCarrier, overwriteExisting);
    return uChild.length > 0 || uParent.length > 0;
  };
  const recordBox = (item: Record<string, unknown>, nestedKeys: readonly string[], overwriteExisting = true) => {
    const itemTrack = item.tracking_no ?? item.track_no ?? item.logistics_code;
    const itemCarrier = extractCarrierCode(item, defaultCarrierCode);
    let rec = false;
    for (const nk of nestedKeys) {
      if (!Array.isArray(item[nk])) continue;
      for (const sub of item[nk] as unknown[]) {
        const subTrack = isRecord(sub) ? (sub.tracking_no ?? sub.track_no ?? sub.logistics_code ?? itemTrack) : itemTrack;
        const subCarrier = extractCarrierCode(sub, itemCarrier);
        if (recordEntry(subTrack, sub, subCarrier, overwriteExisting)) rec = true;
      }
    }
    if (recordEntry(itemTrack, item, itemCarrier, overwriteExisting)) rec = true;
    if (!rec && itemTrack && overwriteExisting) addTrack(itemTrack, undefined, true, itemCarrier, overwriteExisting);
  };
  const hasNonFailedBox = (item: unknown): boolean => {
    if (!isRecord(item)) return false;
    const targets = new Set<string>(), rawIds = new Set<string>();
    resolveEntryTargets(item, targets, rawIds);
    if (targets.size > 0) return [...targets].some((tid) => !failedIdSet.has(tid));
    if (rawIds.size > 0) return [...rawIds].some((rid) => !failedRawIdSet.has(rid));
    return true;
  };

  const body = bookRes.body, rawCode = body.code ?? body.st ?? body.err_no ?? body.errno;
  const data = isRecord(body.data) ? body.data : {};
  const successFetch = Array.isArray(data.success_fetch_tracking_no_list) ? data.success_fetch_tracking_no_list : [];
  const successDeliver = Array.isArray(data.success_deliver_list) ? data.success_deliver_list : [];
  const failFetch = [
    ...(Array.isArray(data.fail_fetch_list) ? data.fail_fetch_list : []),
    ...(Array.isArray(data.fail_fetch_tracking_no_list) ? data.fail_fetch_tracking_no_list : []),
  ];
  const failDeliver = Array.isArray(data.fail_deliver_list) ? data.fail_deliver_list : [];
  for (const f of [...failFetch, ...failDeliver]) resolveEntryTargets(f, failedIdSet, failedRawIdSet);
  let effectiveSuccessCount = 0;
  for (const item of [...successFetch, ...successDeliver]) {
    if (!isRecord(item)) continue;
    recordBox(item, ["shop_order_list", "order_list"]);
    if (hasNonFailedBox(item)) effectiveSuccessCount++;
  }
  const hasSuccess = effectiveSuccessCount > 0 || trackNos.size > 0;
  const hasFail = failFetch.length > 0 || failDeliver.length > 0;
  if (rawCode !== undefined && rawCode !== null && String(rawCode) !== "0" && !hasSuccess) {
    const errPrefix = verifyAuth ? "AUTH_EXPIRED: " : verifyCaptcha ? "CAPTCHA_REQUIRED: " : "";
    const baseMsg = String(body.msg || body.message || `直连下单失败，错误码 ${String(rawCode)}`);
    return {
      ok: false, submitted: false, ambiguous: false,
      ...(verifyAuth ? { authRedirected: true } : {}),
      ...(verifyCaptcha ? { captchaDetected: true } : {}),
      capturedTrackingNos: [], capturedWaybills: [],
      steps: [`⛔ 直连下单返回错误码 ${String(rawCode)}`],
      error: errPrefix && !baseMsg.startsWith(errPrefix) ? `${errPrefix}${baseMsg}` : baseMsg,
    };
  }
  if (verifyRes?.ok && isRecord(verifyRes.body) && Array.isArray(verifyRes.body.data)) {
    for (const pkg of verifyRes.body.data) {
      if (!isRecord(pkg)) continue;
      const st = String(pkg.online_send_track_status || "").trim().toLowerCase();
      if (!CANCELLED_DOUDIAN_TRACK_STATUSES.has(st)) recordBox(pkg, ["order_list", "shop_order_list"], false);
    }
    localSteps.push(`已完成 searchPackageList 主表事务回读核验（捕获运单 ${trackNos.size} 条）`);
  }
  const failedOrderIds = [...failedIdSet];
  const capturedWaybills = [...waybillByOrderId.entries()].map(([externalOrderId, v]) => ({
    externalOrderId,
    trackingNo: v.trackingNo,
    ...(v.carrierCode ? { carrierCode: v.carrierCode } : {}),
  }));
  const anySuccess = hasSuccess || trackNos.size > 0;
  const allExplicitlyFailed = !anySuccess && cleanTargets.length > 0 && cleanTargets.every((id) => failedIdSet.has(id));
  const hasUnaccountedTargets = cleanTargets.some((id) => !waybillByOrderId.has(id) && !failedIdSet.has(id));

  if (verifyAuth || verifyCaptcha) {
    const prefix = verifyAuth ? "AUTH_EXPIRED: " : "CAPTCHA_REQUIRED: ";
    const vReason = verifyRes?.reason || (verifyAuth ? "直连下单回读核验期间抖店登录已失效" : "直连下单回读核验期间触发抖店安全验证");
    const verifyAmbiguous = (!anySuccess && !allExplicitlyFailed) || (anySuccess && hasUnaccountedTargets) || (!anySuccess && !hasFail);
    return {
      ok: false, submitted: anySuccess,
      ...(verifyAmbiguous ? { ambiguous: true } : {}),
      ...(verifyAuth ? { authRedirected: true } : {}),
      ...(verifyCaptcha ? { captchaDetected: true } : {}),
      capturedTrackingNos: [...trackNos], capturedWaybills,
      ...(failedOrderIds.length > 0 ? { failedOrderIds } : {}),
      steps: [...localSteps, `⛔ searchPackageList 回读核验触发${verifyAuth ? "登录失效" : "安全验证"}`],
      error: vReason.startsWith(prefix) ? vReason : `${prefix}${vReason}`,
    };
  }
  if (hasFail) {
    const failMsgs = [...failFetch, ...failDeliver].map((f) => (isRecord(f) ? String(f.fail_msg || f.rich_fail_msg || "").trim() : "")).filter(Boolean).slice(0, 3).join("；");
    return {
      ok: false, submitted: anySuccess, ambiguous: (!anySuccess && !allExplicitlyFailed) || (anySuccess && hasUnaccountedTargets),
      capturedTrackingNos: [...trackNos], capturedWaybills,
      ...(failedOrderIds.length > 0 ? { failedOrderIds } : {}),
      steps: [...localSteps, `⚠️ 本批次部分下单失败：${failMsgs || "存在失败单"}`],
      error: `${anySuccess ? "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：" : "直连下单失败："}${failMsgs || "存在失败单"}`,
    };
  }
  if (!anySuccess) {
    return {
      ok: false, submitted: false, ambiguous: true,
      capturedTrackingNos: [], capturedWaybills: [],
      steps: [...localSteps, "⚠️ 直连下单返回无错误码但既无成功单也无失败单，结果未确认（Fail-Closed）"],
      error: "直连下单响应未返回成功或失败订单列表（结果未确认，请人工核验防重发）",
    };
  }
  localSteps.unshift("Node 双快照 5 锁全绿，已通过直连 RPC 完成原子批量下单并回读运单");
  return { ok: true, submitted: true, capturedTrackingNos: [...trackNos], capturedWaybills, steps: localSteps };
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
    if (/_\d+$/.test(tid)) addParentLink(tid.replace(/_\d+$/, ""), tid);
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
      : [...new Set(rowIds.flatMap((id) => shopOrderToTargetIds[id] ?? shopOrderToTargetIds[id.replace(/_\d+$/, "")] ?? []))];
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

/** 真实 `ego lite`（`ego-browser nodejs --session`）常驻长连接 CDP 驱动实现。 */
export function createEgoCliTransport(opts: {
  egoBinPath?: string; spaceName?: string; keepSpaceOpen?: boolean; persistentSession?: boolean;
  doudianOrigin?: string; forensics?: RiskForensicsStore; incidentsDir?: string | null;
  getCloudEndpointUrl?: () => string; getSourceCloudEndpointUrl?: () => string | undefined;
  getCloudEnvStage?: () => EnvStage | undefined; getSourceEnvStage?: () => EnvStage | undefined;
  getPendingCancelWeaverNo?: () => string | undefined;
  shouldAbort?: () => boolean;
  rateBudget?: Partial<OutboundRateBudgetConfig>;
  clock?: EgoScriptClockOptions;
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

  const checkWriteAllowed = (action: DoudianOutboundWriteAction, target?: LiveDoudianWriteTarget) => {
    const cloudUrl = (opts.getCloudEndpointUrl?.() ?? process.env.WXTZ_CLOUD_API_URL ?? "").trim();
    const sourceUrl = (opts.getSourceCloudEndpointUrl?.() ?? "").trim();
    const envStage = opts.getCloudEnvStage?.();
    const sourceEnvStage = opts.getSourceEnvStage?.();
    assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: cloudUrl,
      ...(sourceUrl ? { sourceCloudEndpointUrl: sourceUrl } : {}),
      ...(envStage ? { envStage } : {}),
      ...(sourceEnvStage ? { sourceEnvStage } : {}),
      doudianOrigin,
      action,
      ...(target ? { target } : {}),
    });
  };

  const ingestTransportForensics = <T extends object>(
    triggerSource: string,
    raw: T & { _forensics?: TransportForensicsPayload },
    riskFlags?: { captchaDetected?: boolean; authRedirected?: boolean },
  ): T => {
    const meta = raw?._forensics;
    if (meta && forensics) {
      if (Array.isArray(meta.flightLog) && meta.flightLog.length > 0) forensics.ingestFlightBatch(meta.flightLog);
      const isCap = Boolean(riskFlags?.captchaDetected), isAuth = Boolean(riskFlags?.authRedirected);
      if (isCap || isAuth) {
        forensics.recordLastRiskContext({
          kind: isAuth && !isCap ? "auth_expired" : "captcha", triggerSource,
          ...(meta.triggerPath ? { triggerPath: meta.triggerPath } : {}), ...(meta.pageUrl ? { pageUrl: meta.pageUrl } : {}),
          ...(meta.verifyType ? { verifyType: meta.verifyType } : {}), ...(meta.screenshotPath ? { screenshotPath: meta.screenshotPath } : {}),
        });
      }
    }
    if (raw && typeof raw === "object" && "_forensics" in raw) { const copy = { ...raw }; delete copy._forensics; return copy; }
    return raw;
  };

  let activeCallSeedState: { timestamps: number[]; heavyTimestamps: number[] } = { timestamps: [], heavyTimestamps: [] };
  const getSeededInPageRateOpts = (): InPageRiskFetchOptions => ({
    ...inPageRateOpts, initialTimestamps: activeCallSeedState.timestamps, initialHeavyTimestamps: activeCallSeedState.heavyTimestamps,
  });

  const runTransportScript = <T>(
    buildScript: (outFile: string) => string,
    scriptOpts: { timeoutMs?: number; retryOnSleep?: boolean; beforeInvoke?: () => Promise<{ tokenTs?: number; heavy?: boolean } | void> } = {},
  ): Promise<T> => {
    let callToken: { tokenTs?: number; heavy?: boolean } | undefined;
    return runEgoNodeScript<T>(
      (outFile) => { const raw = buildScript(outFile); return doudianOrigin === DEFAULT_DOUDIAN_ORIGIN ? raw : raw.replaceAll(DEFAULT_DOUDIAN_ORIGIN, doudianOrigin); },
      {
        egoBin, timeoutMs: scriptOpts.timeoutMs, sessionId, retryOnSleep: scriptOpts.retryOnSleep, clock: opts.clock,
        beforeInvoke: async () => {
          const acq = await scriptOpts.beforeInvoke?.();
          callToken = acq && typeof acq === "object" ? acq : undefined;
          const post = nodeLimiter.exportState();
          if (callToken?.tokenTs !== undefined) {
            const rmLast = (a: number[], v: number) => { const i = a.lastIndexOf(v); if (i >= 0) a.splice(i, 1); };
            rmLast(post.timestamps, callToken.tokenTs);
            if (callToken.heavy) rmLast(post.heavyTimestamps, callToken.tokenTs);
          }
          activeCallSeedState = post;
        },
      },
    ).then((res) => {
      const meta = res && typeof res === "object" && "_forensics" in res ? (res as { _forensics?: TransportForensicsPayload })._forensics : undefined;
      if (meta?.rateDelta) nodeLimiter.reconcileInPageDelta(callToken, meta.rateDelta);
      return res;
    });
  };

  const finishSnippet = persistent ? `/* persistent */` : opts.keepSpaceOpen ? `await task.finish({ keep: [page.label] });` : `await task.finish({ keep: [] });`;
  const ensureOriginSnippet = (gotoUrl: string, waitMs = 0) => `
let curHref = await page.evaluate(() => location.href).catch(() => "");
if (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/") || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(curHref)) {
  await page.goto(${JSON.stringify(gotoUrl)}, { timeout: 35000 });
  ${waitMs > 0 ? `await sleep(${waitMs});` : ""}
}`;

  const buildRecoverDoudianOriginSnippet = (
    gotoUrl: string,
    recoveryOpts: { forceNavigateOnLogin?: boolean; requireSubstring?: string; postGotoWaitMs?: number } = {},
  ) => `
const LOGIN_URL_RE = ${DOUDIAN_LOGIN_URL_RE.toString()};
const _RECOVERY_TARGET_URL = ${JSON.stringify(gotoUrl)};
const _FORCE_NAV_ON_LOGIN = ${Boolean(recoveryOpts.forceNavigateOnLogin)};
const _REQUIRE_SUBSTR = ${JSON.stringify(recoveryOpts.requireSubstring ?? "")};
const _POST_GOTO_WAIT_MS = ${Math.max(0, Math.floor(recoveryOpts.postGotoWaitMs ?? 0))};
const _isAuthProbeBizOk = (r) => {
  if (!r?.ok || !r.body || typeof r.body !== "object" || Array.isArray(r.body)) return false;
  for (const rc of [r.body.code, r.body.err_no, r.body.errno, r.body.st, r.body.status_code, r.body.sub_code]) {
    if (rc === undefined || rc === null) continue;
    const cs = String(rc).trim();
    if (cs !== "" && cs !== "0") return false;
  }
  return true;
};
let curHref = await page.evaluate(() => location.href).catch(() => "");
let authBlocked = LOGIN_URL_RE.test(curHref);
let preCaptcha = false;
let onDoudianOrigin = curHref.startsWith("https://fxg.jinritemai.com/");
let navigatedToTarget = false;
if (authBlocked || !onDoudianOrigin) {
  const _tabs = typeof task?.tabs === "function" ? await task.tabs().catch(() => []) : [];
  for (const _t of Array.isArray(_tabs) ? _tabs : []) {
    if (!_t?.page) continue;
    const _samePage = _t.page === page || (_t.label && page?.label && _t.label === page.label) || (_t.targetId && page?.targetId && _t.targetId === page.targetId);
    if (_samePage) continue;
    const _u = String(_t.url || (typeof _t.page.url === "function" ? await _t.page.url().catch(() => "") : "") || "");
    if (_u.startsWith("https://fxg.jinritemai.com/") && !LOGIN_URL_RE.test(_u)) {
      const _adopted = _t.label ? _t.page : (typeof task?.adopt === "function" ? await task.adopt(_t.page).catch(() => null) : _t.page);
      if (_adopted) {
        page = _adopted;
        if (globalThis.__wxtzSessions) globalThis.__wxtzSessions[SPACE_NAME] = { task, page };
        curHref = await page.evaluate(() => location.href).catch(() => _u);
        authBlocked = LOGIN_URL_RE.test(curHref);
        onDoudianOrigin = curHref.startsWith("https://fxg.jinritemai.com/");
        break;
      }
    }
  }
}
if (!authBlocked && (!onDoudianOrigin || (_REQUIRE_SUBSTR && !curHref.includes(_REQUIRE_SUBSTR)))) {
  await page.goto(_RECOVERY_TARGET_URL, { timeout: 35000 });
  if (_POST_GOTO_WAIT_MS > 0) await sleep(_POST_GOTO_WAIT_MS);
  navigatedToTarget = true;
  curHref = await page.evaluate(() => location.href).catch(() => "");
  authBlocked = LOGIN_URL_RE.test(curHref);
  onDoudianOrigin = curHref.startsWith("https://fxg.jinritemai.com/");
}
if (authBlocked && !navigatedToTarget) {
  let _shouldGoto = _FORCE_NAV_ON_LOGIN;
  if (onDoudianOrigin) {
    const _cookieProbe = await safeFetchJson("/api/order/tabcnt?tabcnt_version=v1&tab=stock_up", { credentials: "include" }, 8000, true);
    if (_cookieProbe?.captchaDetected) {
      preCaptcha = true;
      _shouldGoto = false;
    } else if (_isAuthProbeBizOk(_cookieProbe)) {
      _shouldGoto = true;
    }
  }
  if (_shouldGoto) {
    await page.goto(_RECOVERY_TARGET_URL, { timeout: 35000 });
    if (_POST_GOTO_WAIT_MS > 0) await sleep(_POST_GOTO_WAIT_MS);
    navigatedToTarget = true;
    curHref = await page.evaluate(() => location.href).catch(() => "");
    authBlocked = LOGIN_URL_RE.test(curHref);
    onDoudianOrigin = curHref.startsWith("https://fxg.jinritemai.com/");
  }
}`;

  async function runEgoPage<T extends object>(cfg: {
    timeoutMs: number; ratePath?: string; forensicsSource?: string; captchaExpr?: string;
    retryOnSleep?: boolean; skipFinish?: boolean; customFinishSnippet?: string;
    riskFlags?: (raw: T) => { captchaDetected?: boolean; authRedirected?: boolean };
    buildBody: () => string;
  }): Promise<T> {
    const raw = await runTransportScript<T & { _forensics?: TransportForensicsPayload }>(
      (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let _keepPage = false;
const _out = await (async () => {\n${cfg.buildBody()}\n})();
${cfg.captchaExpr !== undefined ? buildForensicsDrainAndScreenshotSnippet(incidentsDir, cfg.captchaExpr) : ""}
${cfg.customFinishSnippet ?? (cfg.skipFinish ? "" : `if (_keepPage) { if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME]; await task.finish({ keep: [page.label] }); } else { ${finishSnippet} }`)}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(${cfg.captchaExpr !== undefined ? "{ ..._out, _forensics: _wxtzForensics }" : "_out"}), "utf8");`,
      { timeoutMs: cfg.timeoutMs, retryOnSleep: cfg.retryOnSleep, ...(cfg.ratePath ? { beforeInvoke: () => nodeLimiter.acquire(cfg.ratePath!) } : {}) },
    );
    return cfg.forensicsSource ? ingestTransportForensics(cfg.forensicsSource, raw, cfg.riskFlags?.(raw)) : raw;
  }

  const finishNonPersistentSpace = async () => {
    if (persistent) return;
    try {
      await runTransportScript<{ ok: boolean }>(
        (outFile) => `const fs = await import("node:fs"); ${buildOpenSpaceSnippet(spaceName, false)} ${finishSnippet} fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");`,
        { timeoutMs: 10_000 },
      );
    } catch {}
  };

  let lastAppRestartAt = 0;
  let consecutiveUnverifiedRestarts = 0;

  async function recoverBrowserNetwork(recOpts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult> {
    if (process.env.WXTZ_DISABLE_BROWSER_PKILL === "1") {
      console.warn("[wxtz-workstation] WXTZ_DISABLE_BROWSER_PKILL=1，已跳过 ego lite 进程重启/pkill 恢复");
      return { recovered: false, stage: "skipped", detail: "已配置 WXTZ_DISABLE_BROWSER_PKILL=1，跳过 ego lite 进程重启与 pkill（仿真隔离保护）" };
    }
    if (process.platform !== "darwin") return { recovered: false, stage: "skipped", detail: "当前平台暂不支持自动热重启浏览器网络进程" };
    const queueKey = sessionId || "default";
    const prev = egoSessionExecutionQueues.get(queueKey) ?? Promise.resolve();
    const runRecovery = prev.catch(() => {}).then(async (): Promise<BrowserRecoveryResult> => {
      try {
        const hostRes = await fetch(`${doudianOrigin}/`, { method: "HEAD", signal: AbortSignal.timeout(4000) });
        if (!hostRes.ok && hostRes.status >= 500) return { recovered: false, stage: "skipped", detail: `抖店服务端返回 HTTP ${hostRes.status}，非本地浏览器假死` };
      } catch { return { recovered: false, stage: "skipped", detail: "宿主机当前无法连接抖店，请先检查本机网络" }; }
      if (!recOpts?.allowAppRestart) {
        try {
          execFileSync("pkill", ["-f", "ego Helper.*network\\.mojom\\.NetworkService"], { stdio: "ignore" });
        } catch {
          return { recovered: false, stage: "skipped", detail: "未找到正在运行的 ego lite 网络服务进程，跳过热重启" };
        }
        await new Promise((r) => setTimeout(r, 900));
        return { recovered: true, stage: "network_service", detail: "已自动热重启 ego lite 网络服务进程（保留所有标签页与抖店登录态）" };
      }
      const now = Date.now();
      if (now - lastAppRestartAt < 120_000) return { recovered: false, stage: "skipped", detail: "120 秒内已重启过 ego lite，跳过重复重启" };
      if (consecutiveUnverifiedRestarts >= 2) return { recovered: false, stage: "skipped", detail: "连续 2 次重启 ego lite 均未能恢复通信，暂停自动重启等待人工介入" };
      const isAppRunning = (): boolean => {
        try { execFileSync("pgrep", ["-x", "ego lite"], { stdio: "ignore" }); return true; } catch { return false; }
      };
      if (isAppRunning()) {
        try { execFileSync("osascript", ["-e", 'tell application "ego lite" to quit'], { stdio: "ignore", timeout: 5000 }); } catch {}
        let exited = !isAppRunning();
        for (let i = 0; i < 12 && !exited; i++) {
          await new Promise((r) => setTimeout(r, 400));
          exited = !isAppRunning();
        }
        if (!exited) {
          try { execFileSync("pkill", ["-x", "ego lite"], { stdio: "ignore" }); } catch {}
          for (let i = 0; i < 6 && !exited; i++) {
            await new Promise((r) => setTimeout(r, 400));
            exited = !isAppRunning();
          }
        }
        if (!exited) {
          try { execFileSync("pkill", ["-9", "-x", "ego lite"], { stdio: "ignore" }); } catch {}
          for (let i = 0; i < 5 && !exited; i++) {
            await new Promise((r) => setTimeout(r, 300));
            exited = !isAppRunning();
          }
        }
        if (!exited) {
          return { recovered: false, stage: "app_restart", detail: "ego lite 进程未能退出，中止重复拉起以防会话冲突" };
        }
      }
      try { execFileSync("open", ["-g", "-a", "/Applications/ego lite.app"], { stdio: "ignore", timeout: 5000 }); }
      catch (err) { return { recovered: false, stage: "app_restart", detail: `后台拉起 ego lite 失败：${errMsg(err)}` }; }
      lastAppRestartAt = Date.now();
      let started = false;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 400));
        if (isAppRunning()) { started = true; break; }
      }
      if (!started) {
        consecutiveUnverifiedRestarts++;
        return { recovered: false, stage: "app_restart", detail: "已执行拉起 ego lite 但未检测到进程存活" };
      }
      consecutiveUnverifiedRestarts++;
      await new Promise((r) => setTimeout(r, 1500));
      return { recovered: true, stage: "app_restart", detail: "已后台重启 ego lite 浏览器恢复网络进程（保留抖店登录态）" };
    });
    const tail = runRecovery.then(() => {}, () => {});
    egoSessionExecutionQueues.set(queueKey, tail);
    void tail.finally(() => { if (egoSessionExecutionQueues.get(queueKey) === tail) egoSessionExecutionQueues.delete(queueKey); });
    return runRecovery;
  }

  const buildNodePacedFetchSnippet = () => {
    const inPageRisk = buildInPageRiskFetchSnippet(getSeededInPageRateOpts());
    return `
let _wxtzFetchChain = Promise.resolve();
const waitNodeRateSlot = async (url) => {
  for (let g = 0; g < 240; g++) {
    const peek = await page.evaluate((u) => {
      ${inPageRisk}
      return peekWxtzRateWaitMs(u);
    }, url);
    if (peek?.abortedByCaptcha) return { abortedByCaptcha: true };
    if (!peek || !(peek.waitMs > 0)) return { abortedByCaptcha: false };
    await sleep(Math.min(peek.waitMs, 350));
  }
  return { abortedByCaptcha: false };
};
const _runSinglePageFetch = async (url, init, timeoutMs = 10000, allowLoginPage = false) => {
  const slot = await waitNodeRateSlot(url);
  if (slot?.abortedByCaptcha) {
    return { ok: false, status: 0, reason: "captcha_dom_active_before_fetch", captchaDetected: true, authRedirected: false, body: null };
  }
  return await page.evaluate(async ({ u, i, t, a }) => {
    ${inPageRisk}
    return await safeFetchJson(u, i, t, false, a);
  }, { u: url, i: init || undefined, t: Math.min(timeoutMs || 10000, 11000), a: Boolean(allowLoginPage) });
};
const safeFetchJson = (url, init, timeoutMs = 10000, allowLoginPage = false) => {
  const next = _wxtzFetchChain.then(() => _runSinglePageFetch(url, init, timeoutMs, allowLoginPage));
  _wxtzFetchChain = next.then(() => undefined, () => undefined);
  return next;
};`;
  };

  const fetchProductSkuPreview: NonNullable<EgoBrowserTransport["fetchProductSkuPreview"]> = (productId: string) => {
    const cleanId = String(productId ?? "").trim();
    if (!cleanId) return Promise.resolve({ ok: false, productId: cleanId, error: "productId 不能为空" });
    return runEgoPage<{ ok: boolean; productId: string; body?: unknown; authRedirected?: boolean; captchaDetected?: boolean; error?: string }>({
      timeoutMs: 75_000, ratePath: "/product/tproduct/previewOnline", retryOnSleep: true, forensicsSource: "fetchProductSkuPreview",
      captchaExpr: "Boolean(_out?.captchaDetected)",
      riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
      buildBody: () => `
${ensureOriginSnippet("https://fxg.jinritemai.com/ffa/g/list")}
${buildNodePacedFetchSnippet()}
const productId = ${JSON.stringify(cleanId)};
const r = await safeFetchJson("/product/tproduct/previewOnline?product_id=" + encodeURIComponent(productId) + "&need_live_status=true&appid=1&_bid=ffa_goods", { credentials: "include" });
if (r.captchaDetected || r.authRedirected) return { ok: false, productId, authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), error: r.reason || (r.authRedirected ? "抖店登录已失效" : "触发抖店安全验证") };
if (!r.ok || !r.body || typeof r.body !== "object") return { ok: false, productId, error: r.reason || "previewOnline 请求失败" };
const code = r.body.code ?? r.body.st ?? r.body.err_no ?? r.body.errno;
if (code !== undefined && code !== null && String(code) !== "0") return { ok: false, productId, body: r.body, error: String(r.body.msg || r.body.message || ("previewOnline 返回错误码 " + code)) };
return { ok: true, productId, body: r.body, authRedirected: false, captchaDetected: false };`,
    });
  };

  return {
    supportsPipelinedSubmitHook: true,
    recoverBrowserNetwork,

    async close() {
      if (!sessionId) return;
      try {
        await runTransportScript<{ ok: boolean }>(
          (outFile) => `const fs = await import("node:fs"); const c = globalThis.__wxtzSessions?.[${JSON.stringify(spaceName)}]; if (c?.task) { try { await c.task.finish({ keep: [] }); } catch {} delete globalThis.__wxtzSessions[${JSON.stringify(spaceName)}]; } fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");`,
          { timeoutMs: 8000 },
        );
      } catch {}
    },

    async capturePassiveJson({
      pageUrl, urlPatterns, waitMs = 5500, paginate = true, maxPages = 25, noAutoRecover = false,
      preferMaxPageSize = true, pageSizeTarget = 100, stopBeforeEpochSec, minPagesBeforeWatermarkStop = 1,
      directFetchKind, packageState, searchOrderIds, applyTimeStartSec,
    }) {
      const clampedMaxPages = Math.max(1, Math.min(60, Math.floor(maxPages)));
      const stopBeforeSec = typeof stopBeforeEpochSec === "number" && Number.isFinite(stopBeforeEpochSec) && stopBeforeEpochSec > 0 ? Math.floor(stopBeforeEpochSec) : 0;
      const cleanPackageState = String(packageState ?? "").trim();
      const cleanSearchOrderIds = (searchOrderIds ?? []).map((s) => String(s).trim()).filter(Boolean);
      const cleanApplyTimeStartSec = typeof applyTimeStartSec === "number" && Number.isFinite(applyTimeStartSec) && applyTimeStartSec > 0 ? Math.floor(applyTimeStartSec) : 0;

      const runOnce = () => runEgoPage<PassiveCaptureResult>({
        timeoutMs: Math.max(95_000, clampedMaxPages * 5000),
        ratePath: pageUrl,
        retryOnSleep: true,
        forensicsSource: `capturePassiveJson:${directFetchKind ?? "passive"}`,
        captchaExpr: "Boolean(_out?.captchaDetected)",
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const URL_PATTERNS = ${JSON.stringify([...urlPatterns])}, TARGET_URL = ${JSON.stringify(pageUrl)};
const WAIT_MS = ${Math.max(2000, Math.min(20_000, waitMs))}, PAGINATE = ${Boolean(paginate)}, MAX_PAGES = ${clampedMaxPages};
const PREFER_MAX_PAGE_SIZE = ${Boolean(preferMaxPageSize)}, PAGE_SIZE_TARGET = ${Math.max(10, Math.min(200, Math.floor(pageSizeTarget)))};
const STOP_BEFORE_SEC = ${stopBeforeSec}, MIN_PAGES_WATERMARK = ${Math.max(1, Math.floor(minPagesBeforeWatermarkStop))};
const DIRECT_FETCH_KIND = ${JSON.stringify(directFetchKind ?? null)}, PACKAGE_STATE = ${JSON.stringify(cleanPackageState)};
const SEARCH_ORDER_IDS = ${JSON.stringify(cleanSearchOrderIds)}, APPLY_TIME_START_SEC = ${cleanApplyTimeStartSec};
const matchesEndpoint = (rawUrl) => { try { const p = new URL(rawUrl).pathname; return URL_PATTERNS.some((pat) => (pat.startsWith("/") ? p === pat || p.endsWith(pat) : p.includes(pat))); } catch { return false; } };
${META_PARSER_JS}

let directCaptured = null;
if (DIRECT_FETCH_KIND) {
  try {
    let curHref = await page.evaluate(() => location.href).catch(() => "");
    if (!curHref || !curHref.startsWith("https://fxg.jinritemai.com/") || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(curHref)) {
      await page.goto(TARGET_URL, { timeout: 35000 });
      await page.evaluate(async () => { const d = Date.now() + 2500; while (document.readyState === "loading" && Date.now() < d) await new Promise((r) => setTimeout(r, 60)); });
      curHref = await page.evaluate(() => location.href).catch(() => TARGET_URL);
    }
    const preDiag = await page.evaluate(() => { ${DOM_HELPERS_JS} return checkPageRiskDom(); });
    if (preDiag.authRedirected || preDiag.captchaDetected) directCaptured = { ok: false, ...preDiag, responses: [] };
    else {
      ${buildNodePacedFetchSnippet()}
      ${DOUDIAN_DIRECT_REQUEST_JS}
      const nowSec = Math.floor(Date.now() / 1000);
      const curOrigin = (() => { try { return new URL(curHref || TARGET_URL).origin; } catch { return "https://fxg.jinritemai.com"; } })();
      directCaptured = await runDirectPagination({
        kind: DIRECT_FETCH_KIND, maxPages: MAX_PAGES, paginate: PAGINATE, stopBeforeSec: STOP_BEFORE_SEC, minPagesWatermark: MIN_PAGES_WATERMARK,
        interPageMs: 140, parallelOrders: true, currentUrl: curHref || TARGET_URL, currentOrigin: curOrigin,
        reqOpts: {
          nowSec, searchIds: SEARCH_ORDER_IDS, pkgState: PACKAGE_STATE,
          parcelStartSec: Math.max(nowSec - 29 * 86400, STOP_BEFORE_SEC > 0 ? STOP_BEFORE_SEC - 86400 : nowSec - 29 * 86400),
          applyStartSec: APPLY_TIME_START_SEC > 0 ? APPLY_TIME_START_SEC : (STOP_BEFORE_SEC > 0 ? STOP_BEFORE_SEC : nowSec - 30 * 86400),
          billStartSec: STOP_BEFORE_SEC > 0 ? Math.max(nowSec - 90 * 86400, STOP_BEFORE_SEC - 86400) : 0,
        },
      }).catch(() => null);
    }
  } catch { directCaptured = null; }
}
if (directCaptured && (directCaptured.captchaDetected || directCaptured.authRedirected)) {
  return {
    pageUrl: TARGET_URL, finalUrl: directCaptured.finalUrl || TARGET_URL,
    authRedirected: Boolean(directCaptured.authRedirected), captchaDetected: Boolean(directCaptured.captchaDetected),
    captureMethod: "direct_fetch", responses: [], pagesCaptured: 0, truncated: true, stopReason: "empty_page", overflowSuggestedCsv: false,
  };
}
if (directCaptured && directCaptured.ok) {
  return {
    pageUrl: TARGET_URL, finalUrl: directCaptured.finalUrl || TARGET_URL, authRedirected: false, captchaDetected: false,
    captureMethod: "direct_fetch", responses: directCaptured.responses, pagesCaptured: directCaptured.pagesCaptured,
    truncated: Boolean(directCaptured.truncated), stopReason: directCaptured.stopReason || "completed",
    ...(directCaptured.pageSizeObserved > 0 ? { pageSizeObserved: directCaptured.pageSizeObserved } : {}),
    ...(directCaptured.totalReported > 0 ? { totalReported: directCaptured.totalReported } : {}),
    ...(directCaptured.newestItemEpochSec > 0 ? { newestItemEpochSec: directCaptured.newestItemEpochSec } : {}),
    ...(directCaptured.oldestItemEpochSec > 0 ? { oldestItemEpochSec: directCaptured.oldestItemEpochSec } : {}),
    overflowSuggestedCsv: Boolean(directCaptured.truncated),
  };
}

await page.cdp("Network.enable", { maxTotalBufferSize: 33554432, maxResourceBufferSize: 8388608 });
await page.events();
await page.goto(TARGET_URL, { timeout: 35000 });
const seenReqIds = new Set();
let responses = [];
const drainResponses = async (waitWindowMs, minNewReqs = 1) => {
  const batchReqs = new Map(), finishedReqIds = new Set(), deadline = Date.now() + waitWindowMs;
  let lastMatchedAt = 0;
  while (Date.now() < deadline) {
    await sleep(200);
    for (const ev of await page.events()) {
      if (ev?.method === "Network.loadingFinished" && ev.params?.requestId) finishedReqIds.add(String(ev.params.requestId));
      else if (ev?.method === "Network.responseReceived" && ev.params?.response) {
        const reqId = String(ev.params.requestId), u = String(ev.params.response.url || "");
        if (!seenReqIds.has(reqId) && matchesEndpoint(u)) { seenReqIds.add(reqId); batchReqs.set(reqId, { url: u, status: Number(ev.params.response.status || 0) }); lastMatchedAt = Date.now(); }
      }
    }
    if (batchReqs.size >= minNewReqs && [...batchReqs.keys()].every((id) => finishedReqIds.has(id)) && lastMatchedAt > 0 && Date.now() - lastMatchedAt >= 350) break;
  }
  const added = [];
  for (const [requestId, meta] of batchReqs.entries()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await page.cdp("Network.getResponseBody", { requestId }, { timeout: 6000 });
        const rawText = res?.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : String(res?.body ?? "");
        let parsed = null; try { parsed = JSON.parse(rawText); } catch { parsed = { raw: rawText.slice(0, 500) }; }
        const entry = { url: meta.url, status: meta.status, body: parsed };
        responses.push(entry); added.push(entry); break;
      } catch { if (attempt === 0) await sleep(200); }
    }
  }
  return added;
};

let currentBatch = await drainResponses(WAIT_MS, URL_PATTERNS.length);
let pagesCaptured = 1, truncated = false, stopReason = "completed", pageSizeObserved = 0, maxTotal = 0, accCount = 0;
let lastHasMore = null, lastPageCount = 0;
for (const r of currentBatch) {
  const m = parseMeta(r.body, DIRECT_FETCH_KIND || "");
  if (m.total > maxTotal) maxTotal = m.total;
  if (m.count > accCount) { accCount = m.count; lastHasMore = m.hasMore; }
  else if (m.isList && lastHasMore === null && m.hasMore !== null) lastHasMore = m.hasMore;
}
lastPageCount = accCount;
if (accCount > 0) pageSizeObserved = accCount;
let fullPageSize = PAGE_SIZE_TARGET;

if (PAGINATE && PREFER_MAX_PAGE_SIZE && (maxTotal > accCount || lastHasMore === true) && accCount < PAGE_SIZE_TARGET) {
  const switched = await page.evaluate(async ({ curSize, targetMax }) => {
    ${DOM_HELPERS_JS}
    const changer = [...document.querySelectorAll("[class*='pagination-options-size-changer'], [class*='page-size'], [class*='size-changer']")].find(isVis);
    if (!changer) return 0;
    changer.scrollIntoView({ block: "center" }); await sleepIn(150);
    changer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); changer.click(); await sleepIn(320);
    const opts = [...document.querySelectorAll("[class*='-select-item-option'], [role='option'], li[class*='option']")].filter(isVis)
      .map((el) => ({ el, size: Number((el.textContent || "").match(/(\\d+)\\s*条\\/页/)?.[1] || 0) }))
      .filter((x) => x.size > curSize && x.size <= targetMax).sort((a, b) => b.size - a.size);
    if (!opts[0]) { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return 0; }
    opts[0].el.click(); return opts[0].size;
  }, { curSize: accCount, targetMax: PAGE_SIZE_TARGET });
  if (switched > 0) {
    const rb = await drainResponses(4800, 1);
    let rc = 0, rt = 0, rh = null;
    for (const r of rb) {
      const m = parseMeta(r.body, DIRECT_FETCH_KIND || "");
      if (m.total > rt) rt = m.total;
      if (m.count > rc) { rc = m.count; rh = m.hasMore; }
      else if (m.isList && rh === null && m.hasMore !== null) rh = m.hasMore;
    }
    if (rc > accCount || (rc > 0 && rc >= Math.min(maxTotal || switched, switched))) {
      const rSet = new Set(rb), priors = new Set(currentBatch.filter((r) => parseMeta(r.body).isList));
      responses = responses.filter((r) => !priors.has(r) || rSet.has(r));
      currentBatch = rb; accCount = rc; if (rt > 0) maxTotal = rt; pageSizeObserved = rc;
      lastHasMore = rh; lastPageCount = rc; fullPageSize = switched;
    }
  }
}

let newestItemEpochSec = 0, oldestItemEpochSec = 0, prevPageMaxSec = null, descendingMonotonic = true;
const inspectBounds = (batch) => {
  let batchMaxSec = null, batchMinSec = null, batchCount = 0, batchParsed = 0;
  for (const r of batch) { const m = parseMeta(r.body, DIRECT_FETCH_KIND || ""); if (m.isList && m.count > batchCount) { batchCount = m.count; batchParsed = m.parsedCount; batchMaxSec = m.maxSec; batchMinSec = m.minSec; } }
  if (batchMaxSec !== null && (newestItemEpochSec === 0 || batchMaxSec > newestItemEpochSec)) newestItemEpochSec = batchMaxSec;
  if (batchMinSec !== null && (oldestItemEpochSec === 0 || batchMinSec < oldestItemEpochSec)) oldestItemEpochSec = batchMinSec;
  if (batchMaxSec !== null) { if (prevPageMaxSec !== null && batchMaxSec > prevPageMaxSec + 300) descendingMonotonic = false; prevPageMaxSec = batchMaxSec; }
  return { batchCount, batchParsed, batchMaxSec, batchMinSec };
};
let lastBounds = inspectBounds(currentBatch);
const allowWm = DIRECT_FETCH_KIND !== "aftersaleList" && !/aftersale|after_sale/i.test(TARGET_URL) && DIRECT_FETCH_KIND !== "goodsList" && DIRECT_FETCH_KIND !== "addressList" && !(DIRECT_FETCH_KIND === "parcelCenter" && PACKAGE_STATE === "3");
const hitWm = (b) => allowWm && STOP_BEFORE_SEC > 0 && pagesCaptured >= MIN_PAGES_WATERMARK && descendingMonotonic && b.batchCount > 0 && b.batchParsed === b.batchCount && b.batchMaxSec !== null && b.batchMaxSec < STOP_BEFORE_SEC;
const needMore = () => (maxTotal > 0 ? accCount < maxTotal : (lastHasMore === true || (lastHasMore !== false && lastPageCount >= fullPageSize)));
let paginationAuthRedirected = false, paginationCaptchaDetected = false;
if (currentBatch.some((r) => r.status === 0 || r.status >= 400) && accCount === 0) {
  stopReason = "empty_page"; truncated = true;
} else if (PAGINATE && MAX_PAGES <= 1) {
  if (needMore()) { stopReason = "max_pages_reached"; truncated = true; }
} else if (PAGINATE && MAX_PAGES > 1) {
  if (needMore() && hitWm(lastBounds)) stopReason = "watermark_reached";
  else {
    while (needMore() && pagesCaptured < MAX_PAGES) {
      const step = await page.evaluate(() => {
        ${DOM_HELPERS_JS}
        if (${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(location.href || ""))) return { clicked: false, authRedirected: true, captchaDetected: false };
        if (isVcDomActive()) return { clicked: false, authRedirected: false, captchaDetected: true };
        for (const sel of ["li.ecom-g-pagination-next", "li.aurora-pagination-next", "li.ant-pagination-next", "button.btn-next", "[class*='pagination-next']", "button[aria-label*='下一页']"]) {
          for (const el of document.querySelectorAll(sel)) {
            if (!isVis(el) || isDisabled(el)) continue;
            const inner = el.querySelector("button, a");
            if (inner && isDisabled(inner)) continue;
            (inner || el).click(); return { clicked: true, authRedirected: false, captchaDetected: false };
          }
        }
        const txtBtn = [...document.querySelectorAll("button, li, a")].find((el) => isVis(el) && !isDisabled(el) && norm(el, true) === "下一页");
        if (txtBtn) { txtBtn.click(); return { clicked: true, authRedirected: false, captchaDetected: false }; }
        return { clicked: false, authRedirected: false, captchaDetected: false };
      });
      if (step.authRedirected || step.captchaDetected) { paginationAuthRedirected ||= step.authRedirected; paginationCaptchaDetected ||= step.captchaDetected; stopReason = "empty_page"; truncated = true; break; }
      if (!step.clicked) { stopReason = "next_button_missing"; truncated = true; break; }
      await sleep(250);
      const nextBatch = await drainResponses(4000, 1);
      const postRisk = await page.evaluate(() => { ${DOM_HELPERS_JS} return { authRedirected: ${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(location.href || "")), captchaDetected: isVcDomActive() }; }).catch(() => ({ authRedirected: false, captchaDetected: false }));
      if (postRisk.authRedirected || postRisk.captchaDetected) { paginationAuthRedirected ||= postRisk.authRedirected; paginationCaptchaDetected ||= postRisk.captchaDetected; stopReason = "empty_page"; truncated = true; break; }
      if (nextBatch.length === 0 || nextBatch.some((r) => r.status === 0 || r.status >= 400)) { stopReason = "empty_page"; truncated = true; break; }
      pagesCaptured++;
      let pageAdded = 0, pageHasMore = null;
      for (const r of nextBatch) {
        const m = parseMeta(r.body, DIRECT_FETCH_KIND || "");
        if (m.total > maxTotal) maxTotal = m.total;
        if (m.count > pageAdded) { pageAdded = m.count; pageHasMore = m.hasMore; }
        else if (m.isList && pageHasMore === null && m.hasMore !== null) pageHasMore = m.hasMore;
      }
      if (pageAdded <= 0) { stopReason = "empty_page"; truncated = true; break; }
      accCount += pageAdded;
      lastPageCount = pageAdded;
      lastHasMore = pageHasMore;
      lastBounds = inspectBounds(nextBatch);
      if (hitWm(lastBounds)) { stopReason = "watermark_reached"; truncated = false; break; }
    }
    if (!truncated && stopReason !== "watermark_reached" && needMore() && pagesCaptured >= MAX_PAGES) { stopReason = "max_pages_reached"; truncated = true; }
  }
}
const pageDiag = await page.evaluate(() => { ${DOM_HELPERS_JS} return checkPageRiskDom(); });
return {
  pageUrl: TARGET_URL, ...pageDiag,
  authRedirected: Boolean(pageDiag.authRedirected || paginationAuthRedirected),
  captchaDetected: Boolean(pageDiag.captchaDetected || paginationCaptchaDetected),
  captureMethod: "passive_cdp", responses, pagesCaptured, truncated, stopReason,
  ...(pageSizeObserved > 0 ? { pageSizeObserved } : {}), ...(maxTotal > 0 ? { totalReported: maxTotal } : {}),
  ...(newestItemEpochSec > 0 ? { newestItemEpochSec } : {}), ...(oldestItemEpochSec > 0 ? { oldestItemEpochSec } : {}),
  overflowSuggestedCsv: Boolean(truncated),
};`,
      });
      try {
        const res = await runOnce();
        consecutiveUnverifiedRestarts = 0;
        return res;
      } catch (err) {
        if (noAutoRecover || !isBrowserNetworkHangError(err)) throw err;
        const rec1 = await recoverBrowserNetwork({ allowAppRestart: false });
        if (rec1.recovered) {
          try {
            const res = await runOnce();
            consecutiveUnverifiedRestarts = 0;
            return res;
          } catch (err2) {
            if (!isBrowserNetworkHangError(err2)) throw err2;
          }
        }
        const rec2 = await recoverBrowserNetwork({ allowAppRestart: true });
        if (!rec2.recovered) throw err;
        const res = await runOnce();
        consecutiveUnverifiedRestarts = 0;
        return res;
      }
    },

    async runDeltaProbe(probeOpts?: DeltaProbeOptions): Promise<DoudianDeltaProbeSnapshot> {
      const runOnce = async (): Promise<DoudianDeltaProbeSnapshot> => {
        const startedAt = Date.now();
        const raw = await runEgoPage<{
          authBlockedBeforeProbe?: boolean; ok?: boolean; checkedAt?: number; durationMs?: number;
          authRedirected?: boolean; captchaDetected?: boolean;
          bodies?: { tabCnt?: RawFetchResult; afCnt?: RawFetchResult; fastTag?: RawFetchResult; excAggr?: RawFetchResult; afPeek?: RawFetchResult };
        }>({
          timeoutMs: 85_000, ratePath: "/api/order/tabcnt", retryOnSleep: true, forensicsSource: "runDeltaProbe",
          captchaExpr: "Boolean(_out?.captchaDetected)",
          riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
          buildBody: () => `
const startedAt = Date.now();
${buildNodePacedFetchSnippet()}
${buildRecoverDoudianOriginSnippet("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", { forceNavigateOnLogin: Boolean(probeOpts?.forceRevalidateAuth) })}
if (preCaptcha) return { ok: false, authRedirected: false, captchaDetected: true, checkedAt: Date.now(), durationMs: Date.now() - startedAt };
if (authBlocked) return { authBlockedBeforeProbe: true, authRedirected: true, captchaDetected: false, checkedAt: Date.now(), durationMs: Date.now() - startedAt };
const exceptionSubTypes = ${JSON.stringify(ALL_PARCEL_EXCEPTION_SUBTYPES)};
const nowSec = Math.floor(Date.now() / 1000), start14d = nowSec - 14 * 86400, start30d = nowSec - 30 * 86400;
const [tabCnt, afCnt] = await Promise.all([
  safeFetchJson("/api/order/tabcnt?tabcnt_version=v1&tab=stock_up", { credentials: "include" }, 10000),
  safeFetchJson("/shopuser/aftersale/counts?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg", { credentials: "include" }, 10000),
]);
const midDom = await page.evaluate(() => { ${DOM_HELPERS_JS} return { authNow: ${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(location.href || "")), vcActive: isVcDomActive() }; }).catch(() => ({ authNow: false, vcActive: false }));
const b1Auth = Boolean(tabCnt?.authRedirected || afCnt?.authRedirected || midDom.authNow), b1Cap = Boolean(tabCnt?.captchaDetected || afCnt?.captchaDetected || midDom.vcActive);
if (b1Auth || b1Cap) return { ok: false, checkedAt: Date.now(), authRedirected: b1Auth, captchaDetected: b1Cap, durationMs: Date.now() - startedAt };
await sleep(120);
const [fastTag, excAggr, afPeek] = await Promise.all([
  safeFetchJson("/shopuser/power/getPackageFastTagInfo?action=0&deliveryTimeStart=" + start14d + "&deliveryTimeEnd=" + (nowSec + 300) + "&appid=1", { credentials: "include", headers: { "Package-Version": "v4" } }, 10000),
  safeFetchJson("/shopuser/power/getExceptionPackageAggr?deliveryTimeStart=" + start14d + "&deliveryTimeEnd=" + (nowSec + 300) + "&exceptionSubType=" + encodeURIComponent(exceptionSubTypes) + "&dealState=PENDING&exceptionStatus=work&packageState=&hasCompensationAmount=0&specialTag=0&page=1&pageSize=50&appid=1", { credentials: "include", headers: { "Package-Version": "v4" } }, 10000),
  safeFetchJson("/after_sale/pc/list?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg&page=1&pageSize=5", {
    method: "POST", credentials: "include", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pageSize: 5, page: 1, order_by: ["apply_time desc"], apply_time_start: start30d, apply_time_end: nowSec, conf_version: "v13", search_receiver: "", after_sale_status: "", after_sale_type: "", shop_hit_gray_info: { list_v1: { hit: true } } }),
  }, 10000),
]);
const all = [tabCnt, afCnt, fastTag, excAggr, afPeek];
return { checkedAt: Date.now(), authRedirected: all.some((r) => Boolean(r?.authRedirected)), captchaDetected: all.some((r) => Boolean(r?.captchaDetected)), bodies: { tabCnt, afCnt, fastTag, excAggr, afPeek }, durationMs: Date.now() - startedAt };`,
        });
        return parseDeltaProbeBodies(raw, startedAt);
      };
      try {
        const res = await runOnce();
        consecutiveUnverifiedRestarts = 0;
        return res;
      } catch (err) {
        if (!isBrowserNetworkHangError(err)) throw err;
        const rec1 = await recoverBrowserNetwork({ allowAppRestart: false });
        if (rec1.recovered) {
          try {
            const res = await runOnce();
            consecutiveUnverifiedRestarts = 0;
            return res;
          } catch (err2) {
            if (!isBrowserNetworkHangError(err2)) throw err2;
          }
        }
        const rec2 = await recoverBrowserNetwork({ allowAppRestart: true });
        if (!rec2.recovered) throw err;
        const res = await runOnce();
        consecutiveUnverifiedRestarts = 0;
        return res;
      }
    },

    async captureMultiplexedSweep({ lookbackDays = 14, parcelSignedLookbackDays = 14 } = {}) {
      const clampedLookback = Math.max(1, Math.min(29, Math.floor(lookbackDays)));
      const clampedSignedLookback = Math.max(0, Math.min(29, Math.floor(parcelSignedLookbackDays)));
      return runEgoPage<{
        authRedirected: boolean; captchaDetected: boolean; durationMs: number;
        goods: PassiveCaptureResult; orders: PassiveCaptureResult; aftersales: PassiveCaptureResult;
        parcels: PassiveCaptureResult; addresses: PassiveCaptureResult; bills: PassiveCaptureResult;
      }>({
        timeoutMs: 120_000, ratePath: "/api/order/searchlist", retryOnSleep: true, forensicsSource: "captureMultiplexedSweep",
        captchaExpr: "Boolean(_out?.captchaDetected)",
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const startedAt = Date.now();
${buildNodePacedFetchSnippet()}
${buildRecoverDoudianOriginSnippet("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", { forceNavigateOnLogin: true })}
if (preCaptcha || authBlocked) {
  const mk = (pageUrl) => ({ pageUrl, finalUrl: curHref || pageUrl, authRedirected: !preCaptcha && authBlocked, captchaDetected: preCaptcha, captureMethod: "direct_fetch", responses: [], pagesCaptured: 0, truncated: true, stopReason: "empty_page", overflowSuggestedCsv: false });
  return {
    authRedirected: !preCaptcha && authBlocked, captchaDetected: preCaptcha, durationMs: Date.now() - startedAt,
    goods: mk("https://fxg.jinritemai.com/ffa/g/list"), orders: mk("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up"),
    aftersales: mk("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list"), parcels: mk("https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter"),
    addresses: mk("https://fxg.jinritemai.com/ffa/morder/logistics/address-list"), bills: mk("https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping"),
  };
}
${META_PARSER_JS}
${DOUDIAN_DIRECT_REQUEST_JS}
const lookbackDays = ${clampedLookback}, signedLookbackDays = ${clampedSignedLookback};
const curOrigin = (() => { try { return new URL(curHref || "https://fxg.jinritemai.com").origin; } catch { return "https://fxg.jinritemai.com"; } })();
const nowSec = Math.floor(Date.now() / 1000), startSec = nowSec - lookbackDays * 86400;
const signedStartSec = signedLookbackDays > 0 ? nowSec - signedLookbackDays * 86400 : 0;
const sharedStop = { captcha: false, auth: false };
const fetchDomain = async (domainUrl, kind, maxPages, reqOpts) => {
  const r = await runDirectPagination({ kind, maxPages, reqOpts, interPageMs: 250, sharedStop, failOpenOnPage0: true, currentUrl: curHref || domainUrl, currentOrigin: curOrigin });
  return {
    pageUrl: domainUrl, finalUrl: r.finalUrl || curHref || domainUrl,
    authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), captureMethod: "direct_fetch",
    responses: r.responses || [], pagesCaptured: r.pagesCaptured || 0, truncated: Boolean(r.truncated), stopReason: r.stopReason || "completed",
    ...(r.pageSizeObserved ? { pageSizeObserved: r.pageSizeObserved } : {}),
    ...(r.totalReported > 0 ? { totalReported: r.totalReported } : {}),
    ...(r.newestItemEpochSec > 0 ? { newestItemEpochSec: r.newestItemEpochSec } : {}),
    ...(r.oldestItemEpochSec > 0 ? { oldestItemEpochSec: r.oldestItemEpochSec } : {}),
    overflowSuggestedCsv: Boolean(r.truncated),
  };
};
const baseOpts = { nowSec, applyStartSec: startSec, parcelStartSec: startSec, billStartSec: startSec, pkgState: "", searchIds: [] };
const tasks = [
  () => fetchDomain("https://fxg.jinritemai.com/ffa/g/list", "goodsList", 10, baseOpts),
  () => fetchDomain("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", "orderList", 10, baseOpts),
  () => fetchDomain("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", "aftersaleList", 10, baseOpts),
  () => fetchDomain("https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter", "parcelCenter", 10, baseOpts),
  () => signedStartSec > 0 ? fetchDomain("https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter", "parcelCenter", 10, { ...baseOpts, parcelStartSec: signedStartSec, pkgState: "3" }) : Promise.resolve(null),
  () => fetchDomain("https://fxg.jinritemai.com/ffa/morder/logistics/address-list", "addressList", 25, baseOpts),
  () => fetchDomain("https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping", "shippingBill", 10, baseOpts),
];
const results = new Array(tasks.length).fill(null);
let nextIdx = 0;
await Promise.all([0, 1].map(async () => { while (nextIdx < tasks.length) { const i = nextIdx++; results[i] = await tasks[i](); } }));
const [goods, orders, aftersales, parcelsBase, signedParcels, addresses, bills] = results;
const parcels = signedParcels ? {
  ...parcelsBase,
  authRedirected: Boolean(parcelsBase.authRedirected || signedParcels.authRedirected),
  captchaDetected: Boolean(parcelsBase.captchaDetected || signedParcels.captchaDetected),
  responses: signedParcels.responses.length > 0 ? [...parcelsBase.responses, ...signedParcels.responses] : parcelsBase.responses,
  pagesCaptured: (parcelsBase.pagesCaptured || 0) + (signedParcels.pagesCaptured || 0),
  truncated: Boolean(parcelsBase.truncated || signedParcels.truncated),
} : parcelsBase;
const domains = [goods, orders, aftersales, parcels, addresses, bills];
return { authRedirected: domains.some((d) => Boolean(d.authRedirected)), captchaDetected: domains.some((d) => Boolean(d.captchaDetected)), goods, orders, aftersales, parcels, addresses, bills, durationMs: Date.now() - startedAt };`,
      });
    },

    async queryAftersalesByOrderIds(orderIds: readonly string[]): Promise<PassiveCaptureResult> {
      const cleanIds = [...new Set(orderIds.map((s) => String(s).trim()).filter(Boolean))];
      const pageUrl = "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list";
      if (cleanIds.length === 0) {
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch", responses: [], pagesCaptured: 0, truncated: false, stopReason: "completed" };
      }
      return runEgoPage<PassiveCaptureResult>({
        timeoutMs: 85_000, ratePath: "/after_sale/pc/list", retryOnSleep: true, forensicsSource: "queryAftersalesByOrderIds",
        captchaExpr: "Boolean(_out?.captchaDetected)",
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
${ensureOriginSnippet(pageUrl)}
${buildNodePacedFetchSnippet()}
${META_PARSER_JS}
${DOUDIAN_DIRECT_REQUEST_JS}
const ids = ${JSON.stringify(cleanIds)}, pageUrl = ${JSON.stringify(pageUrl)};
curHref = await page.evaluate(() => location.href).catch(() => pageUrl);
const curOrigin = (() => { try { return new URL(curHref || pageUrl).origin; } catch { return "https://fxg.jinritemai.com"; } })();
const responses = [];
let pagesCaptured = 0, totalReported = 0, truncated = false, stopReason = "completed";
for (let offset = 0; offset < ids.length; offset += 80) {
  if (offset > 0) await sleep(120);
  const chunk = ids.slice(offset, offset + 80);
  let chunkAcc = 0, chunkTotal = 0, effPageSize = 100;
  for (let idx = 0; idx < 5; idx++) {
    if (idx > 0) await sleep(100);
    const spec = buildDoudianDirectReq("aftersaleList", idx, { nowSec: 0, applyStartSec: 0, searchIds: chunk });
    const r = await safeFetchJson(spec.url, spec.init);
    if (r.captchaDetected || r.authRedirected) {
      return { pageUrl, finalUrl: curHref || pageUrl, authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), captureMethod: "direct_fetch", responses: [], pagesCaptured: 0, truncated: true, stopReason: "empty_page" };
    }
    const meta = r.ok && checkBizOk(r.body) ? parseMeta(r.body) : null;
    if (!meta?.isList) { truncated = true; stopReason = "empty_page"; break; }
    responses.push({ url: new URL(spec.url, curOrigin).href, status: 200, body: r.body });
    pagesCaptured++; chunkAcc += meta.count;
    if (meta.total > chunkTotal) chunkTotal = meta.total;
    if (idx === 0 && chunkTotal > meta.count && meta.count > 0 && meta.count < effPageSize) effPageSize = meta.count;
    if (meta.hasMore === false || meta.count === 0) {
      if (chunkTotal > 0 && chunkAcc < chunkTotal) { truncated = true; stopReason = "empty_page"; }
      break;
    }
    if (chunkTotal > 0 ? chunkAcc >= chunkTotal : (meta.hasMore !== true && meta.count < effPageSize)) break;
    if (idx === 4 && ((chunkTotal > 0 && chunkAcc < chunkTotal) || meta.hasMore === true || (chunkTotal === 0 && meta.count >= effPageSize))) {
      truncated = true; stopReason = "max_pages_reached";
    }
  }
  if (chunkTotal > 0 && chunkAcc < chunkTotal && !truncated) {
    truncated = true;
    stopReason = "empty_page";
  }
  totalReported += chunkTotal > 0 ? chunkTotal : chunkAcc;
}
return { pageUrl, finalUrl: curHref || pageUrl, authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch", responses, pagesCaptured, truncated, stopReason, pageSizeObserved: 100, ...(totalReported > 0 ? { totalReported } : {}) };`,
      });
    },

    fetchProductSkuPreview,

    async executeDirectStockUpdate({ productId, skuId, skuCode, currentStock, targetStock, reqToken }) {
      const cleanPid = String(productId ?? "").trim(), cleanSkuId = String(skuId ?? "").trim(), cleanCode = String(skuCode ?? "").trim(), cleanTok = String(reqToken ?? "").trim();
      checkWriteAllowed("stock_update", {
        ...(cleanPid ? { productIds: [cleanPid] } : {}),
        ...(cleanCode ? { skuCodes: [cleanCode] } : {}),
      });
      const safeCur = Math.max(0, Math.floor(currentStock)), safeTarget = Math.max(0, Math.floor(targetStock));
      if (!cleanPid || !cleanSkuId) return { ok: false, skuCode: cleanCode, ...(cleanPid ? { productId: cleanPid } : {}), previousStock: safeCur, error: "直连改库存缺少 productId / skuId" };
      if (safeTarget === safeCur) return { ok: true, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, readbackStock: safeCur };
      const payload = {
        stock_list: [{ sku_id: cleanSkuId, stock_base_num: safeCur, stock_incr_num: safeTarget - safeCur, product_id: cleanPid }],
        scene: "商品管理页-编辑库存",
        appid: 1,
      };
      const raw = await runEgoPage<{ error?: string }>({
        timeoutMs: 95_000, ratePath: "/stock/manage/edit", forensicsSource: "executeDirectStockUpdate",
        captchaExpr: "Boolean(_out?.error && /CAPTCHA|安全验证/.test(String(_out.error)))",
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        buildBody: () => `
${ensureOriginSnippet("https://fxg.jinritemai.com/ffa/g/list")}
${buildNodePacedFetchSnippet()}
const payload = ${JSON.stringify(payload)}, reqToken = ${JSON.stringify(cleanTok)};
const updRes = await safeFetchJson("/stock/manage/edit", { method: "POST", credentials: "include", headers: { "content-type": "application/json", accept: "application/json, text/plain, */*" }, body: JSON.stringify(payload) });
if (updRes.captchaDetected || updRes.authRedirected) {
  const tag = updRes.authRedirected ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED";
  const detail = [updRes.verifyType, updRes.reason].filter(Boolean).join(" / ");
  return { error: tag + ": " + (updRes.authRedirected ? "抖店登录已失效，已中止库存写入" : "触发抖店安全验证，已中止库存写入") + (detail ? "（" + detail + "）" : "") };
}
if (!updRes.ok || !updRes.body || typeof updRes.body !== "object") return { error: updRes.reason || "stock/manage/edit 请求失败" };
const rawCode = updRes.body.code ?? updRes.body.st ?? updRes.body.err_no ?? updRes.body.errno, codeNum = Number(rawCode ?? 0);
if (codeNum === 30001) {
  const pollTok = String(updRes.body?.data?.req_token || reqToken || "").trim();
  if (!pollTok) return { error: "抖店返回异步任务 30001 但缺少 req_token，无法确认库存生效" };
  let completed = false;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const poll = await safeFetchJson("/product/tproduct/checkReqComplete?req_token=" + encodeURIComponent(pollTok) + "&appid=1&_bid=ffa_goods", { credentials: "include" });
    if (poll.captchaDetected || poll.authRedirected) {
      const tag = poll.authRedirected ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED";
      const detail = [poll.verifyType, poll.reason].filter(Boolean).join(" / ");
      return { error: tag + ": " + (poll.authRedirected ? "轮询库存任务时登录失效" : "轮询库存任务时触发安全验证") + (detail ? "（" + detail + "）" : "") };
    }
    const st = Number(poll.body?.data?.status ?? 0);
    if (st === 2) { completed = true; break; }
    if (st === 3 || st === -1) return { error: String(poll.body?.data?.msg || poll.body?.msg || "抖店异步库存任务执行失败") };
  }
  if (!completed) return { error: "等待 checkReqComplete 超时（30s），未确认库存生效" };
} else if (codeNum !== 0) return { error: String(updRes.body.msg || updRes.body.message || ("stock/manage/edit 返回错误码 " + rawCode)) };
return {};`,
      });
      if (raw.error) return { ok: false, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, error: raw.error };
      await new Promise((r) => setTimeout(r, 500));
      const rb = await fetchProductSkuPreview(cleanPid);
      if (rb.authRedirected) return { ok: false, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, error: "AUTH_EXPIRED: 改后 previewOnline 读回时抖店登录已失效" };
      if (rb.captchaDetected) return { ok: false, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, error: "CAPTCHA_REQUIRED: 改后 previewOnline 读回时触发抖店安全验证" };
      if (!rb.ok || !rb.body) return { ok: false, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur, error: rb.error || "改后 previewOnline 读回校验失败" };
      const data = isRecord(rb.body) && isRecord(rb.body.data) ? rb.body.data : {};
      const specs = Array.isArray(data.spec_prices) ? data.spec_prices.filter(isRecord) : [];
      const hit = specs.find((s) => String(s.id ?? s.sku_id ?? "") === cleanSkuId) ?? specs.find((s) => String(s.code ?? "").trim().toUpperCase() === cleanCode.toUpperCase());
      const readbackStock = hit && Number.isFinite(Number(hit.stock_num)) ? Number(hit.stock_num) : undefined;
      const ok = readbackStock === safeTarget;
      return {
        ok, skuCode: cleanCode, productId: cleanPid, previousStock: safeCur,
        ...(readbackStock !== undefined ? { readbackStock } : {}),
        ...(!ok ? { error: `previewOnline 读回库存不一致（期望 ${safeTarget}，实际 ${String(readbackStock)}）` } : {}),
      };
    },

    async drainFrontierEvents() {
      return runEgoPage<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[] }>({
        timeoutMs: 15_000, retryOnSleep: true,
        buildBody: () => `
const curHref = await page.evaluate(() => location.href).catch(() => "");
const out = { installed: false, wsReadyState: null, events: [] };
return curHref && curHref.startsWith("https://fxg.jinritemai.com/") && !${DOUDIAN_LOGIN_URL_RE.toString()}.test(curHref)
  ? await page.evaluate(() => ${buildFrontierInstallAndDrainSnippet()}).catch(() => out) : out;`,
      });
    },

    async triggerExportReport({ reportKind, startSec, endSec, saveDir, resumeTaskId }): Promise<DoudianExportTriggerResult> {
      const maxSteps = reportKind === "parcels" ? 15 : 12;
      const stepDelayMs = reportKind === "parcels" ? 1500 : 2500;
      const runExportStep = (curTaskId?: string) => runEgoPage<DoudianExportTriggerResult & { fileBase64?: string }>({
        timeoutMs: 45_000, ratePath: "/api/order/export", forensicsSource: `triggerExportReport:${reportKind}`,
        captchaExpr: 'Boolean(_out?.status === "needs_human_verify" && _out?.verifyType !== "auth_expired")',
        riskFlags: (r) => ({
          captchaDetected: r.status === "needs_human_verify" && r.verifyType !== "auth_expired",
          authRedirected: r.status === "needs_human_verify" && r.verifyType === "auth_expired",
        }),
        buildBody: () => `
${ensureOriginSnippet("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up")}
${buildNodePacedFetchSnippet()}
const preSlot = await waitNodeRateSlot("/api/order/export");
if (preSlot?.abortedByCaptcha) return { ok: false, reportKind: ${JSON.stringify(reportKind)}, status: "needs_human_verify", verifyType: "captcha", reason: "触发抖店安全验证", exportPageUrl: "", saveDir: ${JSON.stringify(saveDir)} };
return await page.evaluate(() => ${buildExportTriggerScriptSnippet({ reportKind, startSec, endSec, saveDir, ...(curTaskId ? { resumeTaskId: curTaskId } : {}), maxPollTries: 1, pollDelayMs: 0, inPageRateOpts: getSeededInPageRateOpts() })});`,
      });
      let raw = await runExportStep(resumeTaskId);
      let activeTaskId = raw.taskId || resumeTaskId;
      for (let step = 1; step < maxSteps && raw.status === "queued" && activeTaskId; step++) {
        await new Promise((r) => setTimeout(r, stepDelayMs));
        raw = await runExportStep(activeTaskId);
        if (raw.taskId) activeTaskId = raw.taskId;
      }
      const { fileBase64, ...clean } = raw;
      if (clean.status === "downloaded" && fileBase64) {
        const safeName = path.basename(clean.fileName || `${reportKind}_${Date.now()}${reportKind === "orders" ? ".csv" : ".xlsx"}`).replace(/[\\/:*?"<>|]+/g, "_");
        const savedPath = path.join(saveDir, safeName);
        writeFileAtomic0600(savedPath, Buffer.from(fileBase64, "base64"), { throwOnError: true });
        return { ...clean, ok: true, fileName: safeName, savedPath };
      }
      return clean;
    },

    async executeCloneListing({ cloneUrl, spec, locators, screenshotPath, verifySelectorOnly }) {
      const cloneSkus = [...new Set([spec?.skuCode, ...(spec?.skus ?? []).map((s) => s?.skuCode)].map((s) => String(s ?? "").trim()).filter(Boolean))];
      checkWriteAllowed("product_clone", cloneSkus.length > 0 ? { skuCodes: cloneSkus } : undefined);
      return runEgoPage<CloneListingExecutionResult>({
        timeoutMs: 110_000, ratePath: "/product/tproduct/create", forensicsSource: "executeCloneListing",
        captchaExpr: "Boolean(_out?.error && /CAPTCHA|安全验证/.test(String(_out.error)))",
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        buildBody: () => `
const SPEC = ${JSON.stringify(spec)}, LOC = ${JSON.stringify(locators)}, SHOT_PATH = ${JSON.stringify(screenshotPath ?? "")}, VERIFY_ONLY = ${JSON.stringify(verifySelectorOnly ?? null)};
await page.goto(${JSON.stringify(cloneUrl)}, { timeout: 45000 });
const preRisk = await page.evaluate(() => { ${DOM_HELPERS_JS} return checkPageRiskDom(); }).catch(() => ({ authRedirected: false, captchaDetected: false }));
if (preRisk.authRedirected || preRisk.captchaDetected) {
  return { ok: false, mode: "ReadyForHumanPublish", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: false, checkMessages: [], error: preRisk.authRedirected ? "AUTH_EXPIRED: 建品页跳转登录，抖店登录已失效" : "CAPTCHA_REQUIRED: 建品页触发抖店安全验证" };
}
await page.waitForSelector(LOC.titleInput, { state: "visible", timeout: 25000 });
if (VERIFY_ONLY?.candidateSelector) {
  const matched = await page.evaluate((sel) => { try { const el = document.querySelector(sel); const r = el?.getBoundingClientRect(); return Boolean(r && r.width > 0 && r.height > 0 && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")); } catch { return false; } }, VERIFY_ONLY.candidateSelector);
  return { ok: Boolean(matched), mode: "ReadyForHumanPublish", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: Boolean(matched), checkMessages: [] };
}
const warnings = [], errText = (e) => (e?.message ? String(e.message).slice(0, 120) : String(e || "unknown"));
await page.fill(LOC.titleInput, SPEC.title);
if (SPEC.shipMode?.kind === "presale") {
  try { await page.click("text=" + (LOC.shipPresaleText || "全款预售"), { timeout: 3000 }); } catch (e) { warnings.push("切换全款预售发货模式失败：" + errText(e)); }
  try {
    const okDays = await page.evaluate((days) => {
      ${DOM_HELPERS_JS}
      const el = [...document.querySelectorAll("input")].find((i) => /预售|天后发货|发货天数/.test(i.closest("[class*='form-item'], [class*='presale'], div, label")?.textContent || "") && /天|请输入/.test((i.getAttribute("placeholder") || "") + (i.closest("[class*='form-item'], [class*='presale'], div, label")?.textContent || "")));
      return el ? setNative(el, String(days), true) : false;
    }, SPEC.shipMode.days);
    if (!okDays) warnings.push("未找到预售发货天数输入框，未能写入预售天数（" + String(SPEC.shipMode.days ?? "") + "天）");
  } catch (e) { warnings.push("填写预售发货天数失败：" + errText(e)); }
} else if (SPEC.shipMode?.kind === "spot") {
  try { await page.click("text=" + (LOC.shipSpotText || "现货"), { timeout: 3000 }); } catch (e) { warnings.push("切换现货发货模式失败：" + errText(e)); }
}
if (Array.isArray(SPEC.mainImagePaths) && SPEC.mainImagePaths.length > 0) {
  try {
    await page.setInputFiles(LOC.mainImageFileInput + " >> nth=0", SPEC.mainImagePaths); await sleep(1500);
    try { await page.click("text=" + LOC.smartCrop34ButtonText, { timeout: 4000 }); }
    catch (e) { warnings.push("主图智能裁剪按钮点击失败（" + String(LOC.smartCrop34ButtonText || "") + "）：" + errText(e)); }
  } catch (e) { warnings.push("上传商品主图失败：" + errText(e)); }
}
if (Array.isArray(SPEC.detailImagePaths) && SPEC.detailImagePaths.length > 0) {
  try { await page.setInputFiles(LOC.mainImageFileInput + " >> nth=-1", SPEC.detailImagePaths); await sleep(1200); }
  catch (e) { warnings.push("上传商品详情图失败：" + errText(e)); }
} else {
  try { await page.click("text=" + LOC.detailFromMainButtonText, { timeout: 3000 }); }
  catch (e) { warnings.push("点击「" + String(LOC.detailFromMainButtonText || "从主图填入") + "」失败：" + errText(e)); }
}
const readback = await page.evaluate(async ({ titleSel, stockSel, erpSel, priceSel, skus }) => {
  ${DOM_HELPERS_JS}
  const locateRows = () => {
    const allInputs = [...document.querySelectorAll("input")], stockEls = [...document.querySelectorAll(stockSel)], erpEls = [...document.querySelectorAll(erpSel)], fbPrices = [...document.querySelectorAll(priceSel)];
    const getRow = (i) => {
      const stockEl = stockEls[i] || null, erpEl = erpEls[i] || null;
      const row = stockEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']") || erpEl?.closest("tr, [class*='row'], [class*='sku'], [class*='item']");
      const prev = stockEl ? allInputs[allInputs.indexOf(stockEl) - 1] : null;
      const priceEl = row?.querySelector('input.ecom-g-input-number-input[placeholder="请输入"]') || (prev?.type === "text" && prev.className.includes("input-number") ? prev : null) || fbPrices[i] || null;
      return { stockEl, erpEl: row?.querySelector(erpSel) || erpEl, priceEl };
    };
    return { count: Math.max(stockEls.length, erpEls.length), getRow };
  };
  if (Array.isArray(skus) && skus.length > 0) {
    const { getRow } = locateRows();
    for (let i = 0; i < skus.length; i++) {
      const { stockEl, erpEl, priceEl } = getRow(i), sku = skus[i];
      if (priceEl) setNative(priceEl, (sku.priceFen / 100).toFixed(2).replace(/\\.00$/, ""), true);
      if (stockEl) setNative(stockEl, String(sku.initialSafeStock), true);
      if (erpEl) setNative(erpEl, sku.skuCode, true);
    }
    await sleepIn(800);
  }
  const title = document.querySelector(titleSel)?.value?.trim() || "";
  const { count, getRow } = locateRows(), skuCodes = [], pricesFen = [], stocks = [];
  for (let i = 0; i < count; i++) {
    const { stockEl, erpEl, priceEl } = getRow(i);
    const code = erpEl?.value?.trim() || "", p = Math.round(Number.parseFloat(String(priceEl?.value || "").replace(/[^\\d.]/g, "")) * 100), st = Number.parseInt(stockEl?.value || "", 10);
    if (!code && !Number.isFinite(p) && !Number.isFinite(st)) continue;
    skuCodes.push(code); pricesFen.push(Number.isFinite(p) && p > 0 ? p : 0); stocks.push(Number.isFinite(st) ? st : -1);
  }
  return { title, skuCodes, pricesFen, stocks };
}, { titleSel: LOC.titleInput, stockSel: LOC.stockInput, erpSel: LOC.erpCodeInput, priceSel: LOC.priceInput, skus: SPEC.skus });

const takeShot = async () => { if (!SHOT_PATH) return ""; try { await page.screenshot({ path: SHOT_PATH }); return fs.existsSync(SHOT_PATH) ? SHOT_PATH : ""; } catch { return ""; } };
const preOk = readback.title.trim() === String(SPEC.title || "").trim() && Array.isArray(SPEC.skus) && SPEC.skus.length > 0 && readback.skuCodes.length === SPEC.skus.length
  && SPEC.skus.every((s, i) => readback.skuCodes[i] === String(s.skuCode || "").trim() && readback.pricesFen[i] === s.priceFen && readback.stocks[i] === s.initialSafeStock);
if (!preOk) {
  let aria = ""; try { aria = String(await page.snapshot()).slice(0, 4000); } catch {}
  const savedShot = await takeShot();
  return {
    ok: false, mode: "ReadyForHumanPublish", readback, checkPassed: false,
    checkMessages: ["发布前全规格读回校验未通过，已中止点击发布/保存草稿", ...warnings], ...(warnings.length ? { warnings } : {}),
    error: "发布前读回校验未通过（标题或多规格 SKU/价格/库存不匹配），已中止提交",
    ...(aria ? { ariaSnapshot: aria } : {}), ...(savedShot ? { screenshotPath: savedShot } : {}),
  };
}
const clickTrusted = async (label, timeoutMs) => {
  const clean = String(label || "").trim();
  if (!clean) return false;
  for (const sel of ["button:has-text(" + JSON.stringify(clean) + ")", "text=" + clean]) { try { await page.click(sel, { timeout: timeoutMs }); return true; } catch {} }
  const coords = await page.evaluate((target) => {
    ${DOM_HELPERS_JS}
    const btn = [...document.querySelectorAll("button, [role='button']")].find((b) => isVis(b) && norm(b, true).includes(target.replace(/\\s+/g, "")));
    if (!btn) return null;
    btn.scrollIntoView({ block: "center" }); const r = btn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }, clean).catch(() => null);
  if (!coords) return false;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await page.cdp("Input.dispatchMouseEvent", { type, x: coords.x, y: coords.y, ...(type !== "mouseMoved" ? { button: "left", clickCount: 1 } : {}) });
  }
  return true;
};
try { if (await clickTrusted(LOC.checkFormButtonText, 5000)) await sleep(1200); else warnings.push("未找到填写检查按钮「" + String(LOC.checkFormButtonText || "") + "」"); }
catch (e) { warnings.push("点击填写检查按钮失败：" + errText(e)); }
let mode = "ReadyForHumanPublish";
if (SPEC.publishAction === "save_draft" || SPEC.publishAction === "submit_publish") {
  const btnText = SPEC.publishAction === "save_draft" ? LOC.saveDraftButtonText : LOC.publishButtonText;
  if (!(await clickTrusted(btnText, 8000))) throw new Error("未找到可点击的「" + btnText + "」按钮");
  await sleep(2000);
  mode = SPEC.publishAction === "save_draft" ? "SaveDraft" : "SubmittedForReview";
}
const savedShot = await takeShot(), pidMatch = /[?&]id=(\\d+)/.exec(await page.evaluate(() => location.href));
return {
  ok: true, mode, ...(pidMatch?.[1] ? { productId: pidMatch[1] } : {}), readback,
  checkPassed: warnings.length === 0, checkMessages: [...warnings], ...(warnings.length ? { warnings } : {}), ...(savedShot ? { screenshotPath: savedShot } : {}),
};`,
      });
    },

    async executeStockDrawerUpdate({ skuCode, productId, targetStock, locators }) {
      const cleanPid = String(productId ?? "").trim(), cleanCode = String(skuCode ?? "").trim();
      checkWriteAllowed("stock_update", {
        ...(cleanPid ? { productIds: [cleanPid] } : {}),
        ...(cleanCode ? { skuCodes: [cleanCode] } : {}),
      });
      return runEgoPage<StockDrawerExecutionResult>({
        timeoutMs: 75_000, ratePath: "/stock/manage/edit", forensicsSource: "executeStockDrawerUpdate",
        captchaExpr: "Boolean(_out?.error && /安全验证|验证码|滑块|CAPTCHA|vc_is_render|verify_data|need_verify|verify_type_|captcha_html_response|bdturing|\\bbiz_code_400012\\b|http_429|http_403/i.test(String(_out.error)))",
        riskFlags: (r) => ({
          captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)),
          authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)),
        }),
        buildBody: () => `
const SKU = ${JSON.stringify(skuCode)}, PROD_ID = ${JSON.stringify(productId ?? "")}, TARGET = ${Math.max(0, Math.floor(targetStock))}, LOC = ${JSON.stringify(locators)};
const checkDrawerRisk = async (stage) => {
  const risk = await page.evaluate(() => { ${DOM_HELPERS_JS} return checkPageRiskDom(); }).catch(() => ({ finalUrl: "", authRedirected: false, captchaDetected: false }));
  if (risk.authRedirected) {
    return { ok: false, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}), error: "AUTH_EXPIRED: 库存抽屉" + stage + "检测到抖店登录已失效（" + String(risk.finalUrl || "") + "）" };
  }
  if (risk.captchaDetected) {
    return { ok: false, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}), error: "CAPTCHA_REQUIRED: 库存抽屉" + stage + "触发抖店安全验证" };
  }
  return null;
};
await page.cdp("Network.enable"); await page.events();
await page.goto(LOC.goodsListUrl, { timeout: 35000 }); await sleep(2200);
const riskAfterGoto = await checkDrawerRisk("打开商品列表页");
if (riskAfterGoto) return riskAfterGoto;
if ((PROD_ID || SKU) && LOC.searchInput) {
  await page.evaluate(({ sel, q }) => {
    ${DOM_HELPERS_JS}
    const inp = document.querySelector(sel);
    if (!inp || !(inp instanceof HTMLInputElement)) return;
    setNative(inp, q); inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    const btn = [...document.querySelectorAll("button")].find((b) => /^(?:查询|搜索)$/.test(norm(b))); if (btn) btn.click();
  }, { sel: LOC.searchInput, q: PROD_ID || SKU });
  await sleep(1400);
}
const opened = await page.evaluate(({ sku, prodId, triggers }) => {
  ${DOM_HELPERS_JS}
  const hit = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")].find((r) => (prodId && (r.innerText || "").includes(prodId)) || (sku && matchSkuExact(r.innerText || "", sku)));
  if (!hit) return { found: false };
  const btn = [...hit.querySelectorAll("button, a, span")].find((el) => triggers.some((label) => norm(el) === label));
  if (!btn) return { found: true, triggerMissing: true };
  btn.click(); return { found: true, clicked: true };
}, { sku: SKU, prodId: PROD_ID, triggers: LOC.openTriggerTexts });
if (!opened.clicked) {
  const riskNotFound = await checkDrawerRisk("查找目标商品");
  if (riskNotFound) return riskNotFound;
  return { ok: false, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}), error: opened.found ? "未找到补充库存/编辑库存入口" : "商品列表未命中目标商品", ariaSnapshot: String(await page.snapshot()).slice(0, 4000) };
}
await page.waitForSelector(LOC.drawerContainer, { state: "visible", timeout: 10000 });
await sleep(900); await page.events();
const riskBeforeSave = await checkDrawerRisk("保存前");
if (riskBeforeSave) return riskBeforeSave;
const res = await page.evaluate(({ drawerSel, inputSel, saveRegexStr, target, sku }) => {
  ${DOM_HELPERS_JS}
  const drawer = document.querySelector(drawerSel);
  if (!drawer) return { ok: false, error: "库存抽屉未渲染" };
  const tbodyRows = [...drawer.querySelectorAll("tbody tr")], matchedRow = sku ? tbodyRows.find((tr) => matchSkuExact(tr.innerText || "", sku)) : undefined;
  if (tbodyRows.length > 1 && sku && !matchedRow) return { ok: false, error: "多规格抽屉未精确定位目标商家编码 " + sku.trim().toUpperCase() + "，拒绝盲改最后一行" };
  const scope = matchedRow || tbodyRows[0] || drawer;
  const scopeNums = [...scope.querySelectorAll("input.optimus_fems-input-number-input, input[type='text'], input[type='number']")], allNums = [...drawer.querySelectorAll(inputSel)];
  const input = scopeNums[scopeNums.length - 1] || (tbodyRows.length <= 1 ? allNums[allNums.length - 1] : null);
  if (!input) return { ok: false, error: "库存输入框未找到" };
  const prev = Number.parseInt(String(input.value || "").replace(/[^\\d]/g, ""), 10);
  setNative(input, String(target), true);
  if (Number.parseInt(String(input.value || "").replace(/[^\\d-]/g, ""), 10) !== target) return { ok: false, error: "改后库存输入读回不一致（期望 " + target + "，实际 " + String(input.value || "") + "）" };
  const saveBtn = [...drawer.querySelectorAll("button")].find((b) => new RegExp(saveRegexStr).test(norm(b)));
  if (!saveBtn) return { ok: false, error: "未匹配到「保 存」按钮" };
  saveBtn.click(); return { ok: true, previousStock: Number.isFinite(prev) ? prev : undefined, isMultiSkuDrawer: tbodyRows.length > 1 };
}, { drawerSel: LOC.drawerContainer, inputSel: LOC.stockNumberInput, saveRegexStr: LOC.saveButtonRegex, target: TARGET, sku: SKU });

let saveApiConfirmed = false, saveApiError = undefined, observedStock = undefined;
if (res.ok) {
  for (let i = 0; i < 10 && !saveApiConfirmed && !saveApiError; i++) {
    await sleep(250);
    for (const ev of await page.events()) {
      if (ev?.method === "Network.responseReceived" && ev.params?.requestId && /stock|editStock|updateStock|sku/i.test(String(ev.params.response?.url || ""))) {
        try {
          const rb = await page.cdp("Network.getResponseBody", { requestId: String(ev.params.requestId) }, { timeout: 4000 });
          const p = JSON.parse(rb?.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : String(rb?.body ?? ""));
          const code = p?.code ?? p?.err_no ?? p?.status_code;
          if (code === 0 || code === "0" || p?.st === 0) saveApiConfirmed = true;
          else if (code !== undefined) saveApiError = String(p?.msg || p?.message || "抖店库存保存返回错误码 " + code);
        } catch {}
      }
    }
  }
  const riskAfterSave = await checkDrawerRisk("保存后");
  if (riskAfterSave) return riskAfterSave;
  const domRead = await page.evaluate(({ sku, prodId, drawerSel }) => {
    ${DOM_HELPERS_JS}
    const rows = [...document.querySelectorAll("tr, [class*='product-item'], [class*='goods-item']")];
    const hit = (sku ? rows.find((r) => matchSkuExact(r.innerText || "", sku)) : undefined)
      || (prodId ? rows.find((r) => (r.innerText || "").includes(prodId) && (!sku || !r.innerText || !/[A-Z]{2,}-[A-Z0-9_-]+/i.test(r.innerText))) : undefined);
    const sm = hit ? /(?:可售库存|库存)[：:\\s]*(\\d+)/.exec(hit.innerText || "") : null;
    return {
      drawerStillOpen: Boolean(document.querySelector(drawerSel)),
      errToast: [...document.querySelectorAll("[role='alert'], [class*='-message-error']")].map((e) => norm(e)).find(Boolean) || undefined,
      domStock: sm ? Number.parseInt(sm[1], 10) : undefined,
    };
  }, { sku: SKU, prodId: PROD_ID, drawerSel: LOC.drawerContainer });
  if (domRead.errToast && !saveApiError) saveApiError = domRead.errToast;
  if (res.isMultiSkuDrawer && saveApiConfirmed && !domRead.drawerStillOpen) observedStock = TARGET;
  else if (typeof domRead.domStock === "number" && Number.isFinite(domRead.domStock)) observedStock = domRead.domStock;
  else if (saveApiConfirmed && !domRead.drawerStillOpen) observedStock = TARGET;
}
const finalOk = Boolean(res.ok) && !saveApiError && observedStock === TARGET;
return {
  ok: finalOk, skuCode: SKU, ...(PROD_ID ? { productId: PROD_ID } : {}),
  ...(res.previousStock !== undefined ? { previousStock: res.previousStock } : {}),
  ...(observedStock !== undefined ? { readbackStock: observedStock } : {}),
  ...(!finalOk ? { error: saveApiError || res.error || "未观察到库存保存成功确认或读回值与目标不一致" } : {}),
};`,
      });
    },

    async executeOnlinePostGroup({ input, locators, beforeSubmitClick, shouldAbort: callShouldAbort }) {
      const checkAborted = () => Boolean(callShouldAbort?.() || opts.shouldAbort?.());
      if (input.mode !== "assist_fill" && !input.dryRunReset) {
        const wNo = String(input.weaverNo ?? "").trim();
        checkWriteAllowed("dispatch_submit", wNo ? { weaverNos: [wNo] } : undefined);
      }
      const onlinePostRatePath = input.mode === "assist_fill" || input.dryRunReset ? "/api/order/searchlist" : "/api/order/create_online_send_track_nos_and_deliver_goods";

      if (input.preferDirectRpc !== false && (input.mode === "full_auto" || input.mode === "confirm_once" || Boolean(input.dryRunReset))) {
        const rpcPhase1 = await runEgoPage<{
          rpcReady: boolean; authRedirected?: boolean; captchaDetected?: boolean; error?: string;
          firstSnapshot: DispatchPageSnapshot; secondSnapshot: DispatchPageSnapshot;
          bookingPayload?: { address: Record<string, unknown>; logistics_company_code: string; shop_order_list: unknown[]; matchedShopOrderIds: string[]; shopOrderToTargetIds?: Record<string, string[]> };
          steps: string[];
        }>({
          timeoutMs: 95_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:rpcPhase1",
          captchaExpr: "Boolean(_out?.captchaDetected)", skipFinish: true,
          riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
          buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)}, inp = INPUT;
let curHref = await page.evaluate(() => location.href).catch(() => "");
if (!curHref || !curHref.includes("/logistics/online-post") || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(curHref)) {
  await page.goto(LOC.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post", { timeout: 35000 }); await sleep(600);
}
${buildNodePacedFetchSnippet()}
${DOM_HELPERS_JS}
${ONLINE_POST_ORDER_PARSER_JS}
const steps = [], blockingAlerts = [];
const targetIds = (inp.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
const parentMap = inp.parentOrderIdByTarget && typeof inp.parentOrderIdByTarget === "object" ? inp.parentOrderIdByTarget : {};
const targetSet = new Set(targetIds), searchIds = [...new Set(targetIds.map((id) => String(parentMap[id] || "").trim() || id.replace(/_\\d+$/, "")))];
const knownRefundSet = new Set((inp.knownRefundedOrderIds || []).map((s) => String(s).trim()));
const SHORT_CODE_RE = /(?<![A-Z0-9])([A-Z]{2}\\d{5}|WV-[A-Z0-9]{2,4}-\\d{3,4})(?![A-Z0-9])/i;
const matchesAddrOption = (optText, weaverNo) => {
  const clean = String(weaverNo || "").trim().toUpperCase(), raw = String(optText || "").trim().toUpperCase();
  if (!clean || !raw) return false;
  if (SHORT_CODE_RE.exec(clean)?.[1] === clean) return SHORT_CODE_RE.exec(raw)?.[1] === clean;
  return clean.length >= 2 && new RegExp("(?:^|[\\\\s,，|｜\\\\-·：:（）()])" + clean.replace(/[.*+?^$\{}()|[\\]\\\\]/g, "\\\\$&") + "(?:$|[\\\\s,，|｜\\\\-·：:（(）)\\\\d])", "i").test(raw);
};
const formatAddr = (a) => [a?.user_name || a?.reciever_name || a?.recieve_name, a?.mobile, a?.province_name || a?.province, a?.city_name || a?.city, a?.town_name || a?.town, a?.street_name || a?.street, a?.detail, a?.remark].filter((x) => typeof x === "string" && x.trim()).join(" ");
const extractAddrRecs = (body) => {
  const d = body?.data && typeof body.data === "object" ? body.data : {};
  return Array.isArray(d.address_list) && d.address_list.length ? d.address_list
    : Array.isArray(d.address_aggregate_list) && d.address_aggregate_list.length ? d.address_aggregate_list.map((x) => x?.address_detail || x).filter(Boolean) : [];
};
const buildRiskAbort = (authHit, alertMsg, stepMsg) => {
  blockingAlerts.push(alertMsg);
  const emptySnap = { selectedOrderIds: [], matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0, selectedAddressText: "", selectedCarrierText: "", estimatedFreightFen: null, blockingAlerts: [...new Set(blockingAlerts)], rowRefundedOrderIds: [] };
  return { rpcReady: false, authRedirected: Boolean(authHit), captchaDetected: !authHit, error: (authHit ? "AUTH_EXPIRED: " : "CAPTCHA_REQUIRED: ") + alertMsg, firstSnapshot: emptySnap, secondSnapshot: emptySnap, steps: [...steps, stepMsg] };
};
const parsePerPkg = (arr) => (Array.isArray(arr) ? arr : []).map((pi) => Math.round(Number(pi?.logistics_cost ?? 0) + Number(pi?.insured_cost ?? 0))).map((n) => (Number.isSafeInteger(n) && n > 0 ? n : 0));
const getBizErr = (res, label) => {
  if (!res?.ok || !res.body || typeof res.body !== "object") {
    return label + "接口请求失败（" + (res?.reason || "HTTP " + (res?.status ?? "error")) + "），按 Fail-Closed 中止自动发件";
  }
  for (const rc of [res.body.code, res.body.st, res.body.err_no, res.body.errno, res.body.status_code, res.body.sub_code]) {
    if (rc === undefined || rc === null) continue;
    const cs = String(rc).trim();
    if (cs && cs !== "0") {
      return label + "接口返回异常码 " + cs + "（" + String(res.body.msg || res.body.message || "未知错误") + "），按 Fail-Closed 中止自动发件";
    }
  }
  return null;
};
const fetchAllAddresses = async (keyword) => {
  const maxPages = 25, reqPageSize = 500, acc = [], seenIds = new Set();
  let total = 0, accCount = 0, effectivePageSize = reqPageSize, truncated = false;
  for (let p = 1; p <= maxPages; p++) {
    if (p > 1) await sleep(80);
    const url = "/shopuser/tshopuser/getAfterSaleList?page=" + p + (keyword ? "&keyword=" + encodeURIComponent(keyword) : "") + "&pageSize=" + reqPageSize + "&sort=2&source=send_deliver&_bid=ffa_order&aid=4272";
    const r = await safeFetchJson(url, { credentials: "include" });
    if (r.captchaDetected || r.authRedirected) return { ok: false, authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), rows: acc, truncated: true };
    const bizErr = getBizErr(r, "发件地址库 getAfterSaleList");
    if (bizErr) {
      if (p === 1) return { ok: false, reason: bizErr, rows: acc, truncated: true };
      truncated = true; break;
    }
    const rows = extractAddrRecs(r.body);
    const d = r.body?.data && typeof r.body.data === "object" ? r.body.data : {};
    const addrSum = !keyword && d.normal_address_count !== undefined
      ? Number(d.normal_address_count)
      : undefined;
    const pageTotal = Number(r.body?.total ?? d.total ?? d.count ?? r.body?.count ?? addrSum ?? 0);
    if (Number.isFinite(pageTotal) && pageTotal > total) total = pageTotal;
    for (const rec of rows) {
      const rid = String(rec?.address_id ?? rec?.id ?? "").trim();
      if (rid && seenIds.has(rid)) continue;
      if (rid) seenIds.add(rid);
      acc.push(rec);
    }
    accCount += rows.length;
    if (p === 1 && total > rows.length && rows.length > 0 && rows.length < effectivePageSize) effectivePageSize = rows.length;
    if (rows.length === 0) { if (total > 0 && accCount < total) truncated = true; break; }
    if (total > 0 && accCount >= total) break;
    if (total === 0 && rows.length < effectivePageSize) break;
    if (p === maxPages && ((total > 0 && accCount < total) || (total === 0 && rows.length >= effectivePageSize))) truncated = true;
  }
  return { ok: true, rows: acc, total, truncated };
};
const fetchAllOnlinePostOrders = async (ids) => {
  const maxPages = 20, reqPageSize = 100, allRows = [];
  let total = 0, effectivePageSize = reqPageSize, truncated = false;
  for (let p = 0; p < maxPages; p++) {
    if (p > 0) await sleep(80);
    const r = await safeFetchJson(buildOnlinePostSearchUrl(ids, p), { credentials: "include" });
    if (r.captchaDetected || r.authRedirected) return { ok: false, authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), body: { data: allRows, total }, truncated: true };
    const bizErr = getBizErr(r, "待寄件列表 searchlist");
    if (bizErr) {
      if (p === 0) return { ...r, ok: false, reason: bizErr, body: r.body, truncated: true };
      truncated = true; break;
    }
    const rows = Array.isArray(r.body?.data) ? r.body.data : [];
    const pageTotal = Number(r.body?.total ?? r.body?.count ?? 0);
    if (Number.isFinite(pageTotal) && pageTotal > total) total = pageTotal;
    allRows.push(...rows);
    if (p === 0 && total > rows.length && rows.length > 0 && rows.length < effectivePageSize) effectivePageSize = rows.length;
    if (rows.length === 0) { if (total > 0 && allRows.length < total) truncated = true; break; }
    if (total > 0 && allRows.length >= total) break;
    if (total === 0 && rows.length < effectivePageSize) break;
    if (p === maxPages - 1 && ((total > 0 && allRows.length < total) || (total === 0 && rows.length >= effectivePageSize))) truncated = true;
  }
  return { ok: true, body: { data: allRows, total }, truncated };
};
const cleanNo = String(inp.weaverNo || "").trim();
const [cfgRes, listRes1, addrRes] = await Promise.all([
  safeFetchJson("/api/order/getPackageConfig?config_key=package_combine_config&with_default=true&_bid=ffa_order&aid=4272", { credentials: "include" }),
  fetchAllOnlinePostOrders(searchIds),
  fetchAllAddresses(cleanNo),
]);
if ([cfgRes, listRes1, addrRes].some((r) => r?.captchaDetected || r?.authRedirected)) {
  const authHit = [cfgRes, listRes1, addrRes].some((r) => r?.authRedirected);
  return buildRiskAbort(authHit, authHit ? "抖店登录已失效，已中止直连发件" : "触发抖店安全验证，已中止直连发件", "⛔ 直连预检触发风控/登录门禁");
}
const cfgErr = getBizErr(cfgRes, "合并寄件配置 getPackageConfig");
if (cfgErr) blockingAlerts.push(cfgErr);
if (!listRes1.ok && listRes1.reason) blockingAlerts.push(listRes1.reason);
if (!addrRes.ok && addrRes.reason) blockingAlerts.push(addrRes.reason);
else {
  const rawCfgVal = cfgRes.body?.package_config?.config_value ?? cfgRes.body?.data?.package_config?.config_value;
  if (typeof rawCfgVal === "string" && rawCfgVal.trim().startsWith("{")) {
    try { if (JSON.parse(rawCfgVal)?.auto_combine === true) blockingAlerts.push("合并寄件设置 auto_combine=true，严禁自动发件"); } catch {}
  }
}
if (listRes1.truncated) blockingAlerts.push("待寄件列表 searchlist 分页不完整，已中止直连发件");
if (addrRes.truncated) blockingAlerts.push("发件地址分页拉取不完整（可能遗漏第 2 页及之后地址或重复地址），已中止自动发件");
let matchedAddrRecs = (addrRes.rows || []).filter((a) => matchesAddrOption(formatAddr(a), cleanNo));
if (matchedAddrRecs.length === 0 && !addrRes.truncated && cleanNo) {
  const fb = await fetchAllAddresses("");
  if (fb.captchaDetected || fb.authRedirected) return buildRiskAbort(Boolean(fb.authRedirected), fb.authRedirected ? "地址查询期间抖店登录已失效" : "地址查询触发抖店安全验证", "⛔ 地址兜底查询触发风控/登录门禁");
  if (fb.truncated) blockingAlerts.push("全量地址兜底分页拉取不完整（可能遗漏第 2 页及之后地址或重复地址），已中止自动发件");
  if (fb.ok) matchedAddrRecs = (fb.rows || []).filter((a) => matchesAddrOption(formatAddr(a), cleanNo));
}
const matchedAddressOptions = matchedAddrRecs.map(formatAddr), verifiedUniqueAddressCount = matchedAddressOptions.length, duplicateAddressDetected = verifiedUniqueAddressCount > 1;
const matchedAddrRecord = verifiedUniqueAddressCount === 1 ? matchedAddrRecs[0] : null, selectedAddressText = verifiedUniqueAddressCount === 1 ? matchedAddressOptions[0] : "";
const snap1 = parseOnlinePostOrders(listRes1.body, targetSet, knownRefundSet, true);
blockingAlerts.push(...snap1.riskAlerts);
steps.push("直连 RPC 预检命中 " + snap1.selectedOrderIds.length + " 笔待寄单、唯一地址数 " + verifiedUniqueAddressCount);

let selectedCarrierText = "", selectedCarrierCode = "", estimatedFreightFen = null, perPackageFreightFen = [], unavailableCarriers = [];
const shopOrderList = [], matchedShopOrderIds = [];
const fetchQuote = () => safeFetchJson("/api/order/get_online_send_express_info?_bid=ffa_order&aid=4272", {
  method: "POST", credentials: "include", headers: { "content-type": "application/json" },
  body: JSON.stringify({ appid: 1, source: "online_send", deliver_type: 5, address: matchedAddrRecord, fetch_type: 0, shop_order_list: shopOrderList }),
});
if (matchedAddrRecord && snap1.matchedOrders.length > 0 && snap1.rowRefundedOrderIds.length === 0 && blockingAlerts.length === 0) {
  const seen = new Set(), sendList = [];
  for (const ord of snap1.matchedOrders) {
    const sid = String(ord.shop_order_id || "").trim();
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    const items = (Array.isArray(ord.product_item) ? ord.product_item : []).filter((p) => !isClosedChildSkuItem(p));
    const rawSkuIds = items.map((p) => String(p?.item_order_id || p?.sku_order_id || p?.sub_order_id || "").trim());
    const validSkuIds = items.length > 0
      && rawSkuIds.every((cid) => Boolean(cid))
      && (items.length === 1 || (rawSkuIds.every((cid) => cid !== sid) && new Set(rawSkuIds).size === rawSkuIds.length));
    if (!validSkuIds) {
      blockingAlerts.push("父单 " + sid + " 缺少真实子订单号（item_order_id / sku_order_id），已拦截发货预检（Fail-Closed）");
      continue;
    }
    matchedShopOrderIds.push(sid);
    sendList.push({ orderId: sid, productItem: rawSkuIds.map((skuOrderId) => ({ skuOrderId })), companyCode: "", logisticsCode: "" });
    shopOrderList.push({ package_weight: 1000, insure_amount: 0, combine_id: "", order_base: [{ shop_order_id: sid, is_cancel_combine: false }] });
  }
  if (blockingAlerts.length === 0 && sendList.length > 0) {
    const [scRes, qRes] = await Promise.all([
      safeFetchJson("/api/order/sendcheck?_bid=ffa_order&aid=4272", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ checkType: 17, scene: "online_express", delivery_source_page: "online_post", orderIds: matchedShopOrderIds, sendList }) }),
      fetchQuote(),
    ]);
    if (scRes.captchaDetected || scRes.authRedirected || qRes.captchaDetected || qRes.authRedirected) {
      const authHit = Boolean(scRes.authRedirected || qRes.authRedirected);
      return buildRiskAbort(authHit, authHit ? "运费试算或发货校验期间抖店登录已失效" : "运费试算或发货校验触发抖店安全验证", "⛔ 运费试算/发货校验触发风控/登录门禁");
    }
    const scErr = getBizErr(scRes, "发货预检 sendcheck");
    if (scErr) blockingAlerts.push(scErr);
    else {
      const sc = scRes.body?.data || {}, dc = Array.isArray(sc.doubleCheckDetail) ? sc.doubleCheckDetail : [];
      if (dc.length || sc.dis_continue_btn) blockingAlerts.push(dc.map((x) => [x?.title, x?.subTitle].filter(Boolean).join("：")).filter(Boolean).join("；") || "sendcheck 返回发货拦截提示");
      if (Array.isArray(sc.needSerialNoShopOrders) && sc.needSerialNoShopOrders.length) blockingAlerts.push("存在需录入序列号的订单：" + sc.needSerialNoShopOrders.join(","));
    }
    const qErr = getBizErr(qRes, "运费试算 get_online_send_express_info");
    if (qErr) blockingAlerts.push(qErr);
    const qData = !qErr && qRes.body?.data ? qRes.body.data : {};
    if (qData.send_address_uncovered) blockingAlerts.push(String(qData.send_address_uncovered?.hint || "发件地址不在在线寄件揽收覆盖范围"));
    if (Array.isArray(qData.fail_order_ids) && qData.fail_order_ids.length) blockingAlerts.push("以下订单运费计价失败：" + qData.fail_order_ids.join(","));
    const expressList = Array.isArray(qData.express_info) ? qData.express_info : [];
    unavailableCarriers = [...new Set(expressList.filter((c) => c && (c.cant_send || !(Number(c.total_cost ?? c.total_logistics_cost ?? 0) > 0))).map((c) => normCarrier(c.logistics_company_code || c.logistics_company_name, true)).filter(Boolean))];
    const eligible = expressList.filter((c) => c && !c.cant_send).map((c) => ({
      code: normCarrier(c.logistics_company_code || c.logistics_company_name, true), rawCode: String(c.logistics_company_code || "").trim(),
      name: String(c.logistics_company_name || c.logistics_company_code || "").trim(), priceFen: Number(c.total_cost ?? c.total_logistics_cost ?? 0), priceInfos: c.price_infos,
    })).filter((c) => Number.isFinite(c.priceFen) && c.priceFen > 0);
    const chosen = pickBestCarrier(eligible, inp, true);
    if (chosen) {
      selectedCarrierCode = chosen.rawCode || chosen.code; selectedCarrierText = chosen.name || selectedCarrierCode;
      estimatedFreightFen = Math.round(chosen.priceFen); perPackageFreightFen = parsePerPkg(chosen.priceInfos);
      steps.push("直连报价命中合规物流商「" + selectedCarrierText + "」，总报价 ¥" + (estimatedFreightFen / 100).toFixed(2));
      const matchRes = await safeFetchJson("/api/order/is_tracking_no_and_logistics_company_match?shop_order_ids=" + encodeURIComponent(matchedShopOrderIds.join(",")) + "&logistics_company=" + encodeURIComponent(selectedCarrierCode) + "&appid=1&_bid=ffa_order&aid=4272", { credentials: "include" });
      if (matchRes.captchaDetected || matchRes.authRedirected) {
        const authHit = Boolean(matchRes.authRedirected);
        return buildRiskAbort(authHit, authHit ? "快递承诺匹配校验期间抖店登录已失效" : "快递承诺匹配校验触发抖店安全验证", "⛔ 快递承诺匹配校验触发风控/登录门禁");
      }
      const matchErr = getBizErr(matchRes, "快递承诺匹配 is_tracking_no_and_logistics_company_match");
      if (matchErr) blockingAlerts.push(matchErr);
      else {
        const notices = Array.isArray(matchRes.body?.data?.notice_message_list) ? matchRes.body.data.notice_message_list : [];
        if (notices.length) blockingAlerts.push("快递服务承诺不匹配：" + notices.join("；"));
      }
    } else {
      const remarks = expressList.filter((c) => c?.express_remark).map((c) => (c.logistics_company_name || c.logistics_company_code) + ":" + c.express_remark).slice(0, 3);
      blockingAlerts.push(remarks.length ? "无可用合规快递（" + remarks.join("；") + "）" : "未获取到可用合规快递报价");
    }
  }
}
const firstSnapshot = {
  selectedOrderIds: snap1.selectedOrderIds, matchedAddressOptions, duplicateAddressDetected, verifiedUniqueAddressCount,
  selectedAddressText, selectedCarrierText, ...(unavailableCarriers.length ? { unavailableCarriers } : {}),
  estimatedFreightFen, ...(perPackageFreightFen.length ? { perPackageFreightFen } : {}),
  blockingAlerts: [...new Set(blockingAlerts)], rowRefundedOrderIds: snap1.rowRefundedOrderIds,
};

await sleep(500);
const shouldRequote2 = Boolean(matchedAddrRecord && shopOrderList.length > 0 && selectedCarrierCode);
const [listRes2, quoteRes2] = await Promise.all([fetchAllOnlinePostOrders(searchIds), shouldRequote2 ? fetchQuote() : Promise.resolve(null)]);
const blockingAlerts2 = [...blockingAlerts];
let selectedOrderIds2 = snap1.selectedOrderIds, rowRefundedOrderIds2 = snap1.rowRefundedOrderIds;
if (listRes2.captchaDetected || listRes2.authRedirected) { blockingAlerts2.push(listRes2.authRedirected ? "二次快照期间登录失效" : "二次快照期间触发抖店安全验证"); selectedOrderIds2 = []; }
else if (!listRes2.ok) { blockingAlerts2.push("二次快照拉取 searchlist 失败：" + (listRes2.reason || "unknown")); selectedOrderIds2 = []; }
else if (listRes2.truncated) { blockingAlerts2.push("二次快照待寄件列表 searchlist 分页不完整，已中止直连发件"); selectedOrderIds2 = []; }
else {
  const snap2 = parseOnlinePostOrders(listRes2.body, targetSet, knownRefundSet, true);
  selectedOrderIds2 = snap2.selectedOrderIds; rowRefundedOrderIds2 = snap2.rowRefundedOrderIds; blockingAlerts2.push(...snap2.riskAlerts);
  const changed = [...new Set([...Object.keys(snap1.addressFingerprints), ...Object.keys(snap2.addressFingerprints)])].filter((oid) => snap1.addressFingerprints[oid] !== snap2.addressFingerprints[oid]);
  if (changed.length) blockingAlerts2.push("订单 " + changed.slice(0, 5).join(",") + " 在 500ms 双快照期间收货地址或订单标签发生变更，已中止下单");
}
let selectedCarrierText2 = selectedCarrierText, estimatedFreightFen2 = shouldRequote2 ? null : estimatedFreightFen, perPackageFreightFen2 = shouldRequote2 ? [] : perPackageFreightFen, unavailableCarriers2 = [...unavailableCarriers];
if (shouldRequote2 && quoteRes2) {
  const q2Err = quoteRes2.captchaDetected || quoteRes2.authRedirected ? null : getBizErr(quoteRes2, "二次快照运费试算 get_online_send_express_info");
  if (quoteRes2.captchaDetected || quoteRes2.authRedirected) blockingAlerts2.push(quoteRes2.authRedirected ? "二次快照运费试算期间登录失效" : "二次快照运费试算触发抖店安全验证");
  else if (q2Err) blockingAlerts2.push(q2Err);
  else {
    const q2 = quoteRes2.body?.data || {};
    if (q2.send_address_uncovered) blockingAlerts2.push(String(q2.send_address_uncovered?.hint || "二次快照发件地址不在在线寄件揽收覆盖范围"));
    if (Array.isArray(q2.fail_order_ids) && q2.fail_order_ids.length) blockingAlerts2.push("二次快照以下订单运费计价失败：" + q2.fail_order_ids.join(","));
    const exp2 = Array.isArray(q2.express_info) ? q2.express_info : [];
    unavailableCarriers2 = [...new Set(exp2.filter((c) => c && (c.cant_send || !(Number(c.total_cost ?? c.total_logistics_cost ?? 0) > 0))).map((c) => normCarrier(c.logistics_company_code || c.logistics_company_name, true)).filter(Boolean))];
    const wanted2 = normCarrier(selectedCarrierCode || selectedCarrierText, true);
    const hit2 = exp2.find((c) => c && !c.cant_send && normCarrier(c.logistics_company_code || c.logistics_company_name, true) === wanted2);
    if (hit2) {
      const tc2 = Number(hit2.total_cost ?? hit2.total_logistics_cost ?? 0);
      if (Number.isFinite(tc2) && tc2 > 0) {
        estimatedFreightFen2 = Math.round(tc2); selectedCarrierText2 = String(hit2.logistics_company_name || hit2.logistics_company_code || selectedCarrierText).trim();
        perPackageFreightFen2 = parsePerPkg(hit2.price_infos);
      } else blockingAlerts2.push("二次快照物流商「" + selectedCarrierText + "」返回无效报价");
    } else blockingAlerts2.push("二次快照所选物流商「" + selectedCarrierText + "」已不可发或报价消失");
  }
}
const secondSnapshot = {
  selectedOrderIds: selectedOrderIds2, matchedAddressOptions, duplicateAddressDetected, verifiedUniqueAddressCount,
  selectedAddressText, selectedCarrierText: selectedCarrierText2, ...(unavailableCarriers2.length ? { unavailableCarriers: unavailableCarriers2 } : {}),
  estimatedFreightFen: estimatedFreightFen2,
  ...(perPackageFreightFen2.length ? { perPackageFreightFen: perPackageFreightFen2 } : {}),
  blockingAlerts: [...new Set(blockingAlerts2)], rowRefundedOrderIds: rowRefundedOrderIds2,
};
steps.push("已完成 500ms 真实后端双快照比对（直连 RPC + 地址指纹 + 二次实时运费试算）");
const p2Auth = Boolean(listRes2?.authRedirected || quoteRes2?.authRedirected), p2Cap = Boolean(listRes2?.captchaDetected || quoteRes2?.captchaDetected);
const rpcReady = Boolean(!p2Auth && !p2Cap && matchedAddrRecord && selectedCarrierCode && shopOrderList.length > 0 && secondSnapshot.blockingAlerts.length === 0 && secondSnapshot.estimatedFreightFen !== null);
return {
  rpcReady, ...(p2Auth ? { authRedirected: true, error: "AUTH_EXPIRED: 二次快照期间抖店登录已失效" } : p2Cap ? { captchaDetected: true, error: "CAPTCHA_REQUIRED: 二次快照期间触发抖店安全验证" } : {}),
  firstSnapshot, secondSnapshot, steps,
  ...(rpcReady ? { bookingPayload: { address: matchedAddrRecord, logistics_company_code: selectedCarrierCode, shop_order_list: shopOrderList, matchedShopOrderIds, shopOrderToTargetIds: snap1.shopOrderToTargetIds } } : {}),
};`,
        });

        const rpcSteps = [...(rpcPhase1.steps ?? [])];
        const gateVerdict = verifyOnlinePostSnapshotsBeforeSubmit(input, rpcPhase1.firstSnapshot, rpcPhase1.secondSnapshot);
        if (rpcPhase1.authRedirected || rpcPhase1.captchaDetected || !gateVerdict.passed || !rpcPhase1.rpcReady || !rpcPhase1.bookingPayload) {
          rpcSteps.push(`⛔ Node 5 锁校验未通过（直连 RPC 未提交）：${rpcPhase1.error ?? gateVerdict.reason ?? "直连预检拦截"}`);
          await finishNonPersistentSpace();
          const riskBlocked = Boolean(rpcPhase1.authRedirected || rpcPhase1.captchaDetected);
          return {
            ok: !riskBlocked, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot,
            submitted: false, ...(input.dryRunReset && !riskBlocked ? { resetDone: true } : {}),
            ...(rpcPhase1.authRedirected ? { authRedirected: true } : {}),
            ...(rpcPhase1.captchaDetected ? { captchaDetected: true } : {}),
            capturedTrackingNos: [], steps: rpcSteps,
            ...(riskBlocked ? { error: rpcPhase1.error ?? (rpcPhase1.authRedirected ? "AUTH_EXPIRED: 抖店登录已失效" : "CAPTCHA_REQUIRED: 触发抖店安全验证") } : {}),
          };
        }
        if (input.dryRunReset) {
          rpcSteps.push("🧪 dryRunReset 直连 RPC Phase 1 演练已通过全部 5 道安全锁，跳过 Phase 3 下单并复位（未提交）");
          await finishNonPersistentSpace();
          return {
            ok: true, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot,
            submitted: false, resetDone: true, capturedTrackingNos: [], steps: rpcSteps,
          };
        }
        if (input.mode === "confirm_once") {
          rpcSteps.push("⏸ confirm_once 直连预检已通过全部 5 道安全锁，等待人工点「确认发出」后再提交");
          await finishNonPersistentSpace();
          return {
            ok: true, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot,
            submitted: false, awaitingHumanConfirm: true, capturedTrackingNos: [], steps: rpcSteps,
          };
        }
        if (checkAborted()) {
          rpcSteps.push("⛔ 收到停止/熔断指令，直连 RPC Phase 3 下单前已中止（未提交）");
          await finishNonPersistentSpace();
          return {
            ok: true,
            firstSnapshot: rpcPhase1.firstSnapshot,
            secondSnapshot: rpcPhase1.secondSnapshot,
            submitted: false,
            ambiguous: false,
            capturedTrackingNos: [],
            steps: rpcSteps,
          };
        }
        try {
          if (beforeSubmitClick) await beforeSubmitClick();
        } catch (err) {
          if (err instanceof AbortedBeforeSubmitError || checkAborted()) {
            rpcSteps.push("⛔ 收到停止/熔断指令，直连 RPC Phase 3 下单前已中止（未提交）");
            await finishNonPersistentSpace();
            return {
              ok: true,
              firstSnapshot: rpcPhase1.firstSnapshot,
              secondSnapshot: rpcPhase1.secondSnapshot,
              submitted: false,
              ambiguous: false,
              capturedTrackingNos: [],
              steps: rpcSteps,
            };
          }
          throw err;
        }
        if (checkAborted()) {
          rpcSteps.push("⛔ 收到停止/熔断指令，直连 RPC Phase 3 下单前已中止（未提交）");
          await finishNonPersistentSpace();
          return {
            ok: true,
            firstSnapshot: rpcPhase1.firstSnapshot,
            secondSnapshot: rpcPhase1.secondSnapshot,
            submitted: false,
            ambiguous: false,
            capturedTrackingNos: [],
            steps: rpcSteps,
          };
        }

        let rpcPhase3Raw: { bookRes: RawFetchResult; verifyRes?: RawFetchResult };
        try {
          rpcPhase3Raw = await runEgoPage<{ bookRes: RawFetchResult; verifyRes?: RawFetchResult }>({
            timeoutMs: 95_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:rpcPhase3",
            captchaExpr: "Boolean(_out?.bookRes?.captchaDetected || _out?.verifyRes?.captchaDetected)",
            riskFlags: (r) => ({
              captchaDetected: Boolean(r.bookRes?.captchaDetected || r.verifyRes?.captchaDetected || (r.bookRes?.reason && DOUDIAN_CAPTCHA_ERR_RE.test(r.bookRes.reason))),
              authRedirected: Boolean(r.bookRes?.authRedirected || r.verifyRes?.authRedirected || (r.bookRes?.reason && DOUDIAN_AUTH_ERR_RE.test(r.bookRes.reason))),
            }),
            buildBody: () => `
const booking = ${JSON.stringify(rpcPhase1.bookingPayload)};
${ensureOriginSnippet(locators.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post", 600)}
const _p3Url = typeof page.url === "function" ? String(await page.url()) : String(await page.evaluate(() => location.href).catch(() => ""));
if (${DOUDIAN_LOGIN_URL_RE.toString()}.test(_p3Url)) {
  return { bookRes: { ok: false, authRedirected: true, reason: "AUTH_EXPIRED: Phase 3 前页面跳转至登录页" } };
}
${buildNodePacedFetchSnippet()}
const bookRes = await safeFetchJson("/api/order/create_online_send_track_nos_and_deliver_goods?_bid=ffa_order&aid=4272", {
  method: "POST", credentials: "include", headers: { "content-type": "application/json" },
  body: JSON.stringify({ appid: 1, source: "online_send", deliver_type: 5, address: booking.address, fetch_type: 0, logistics_company_code: booking.logistics_company_code, shop_order_list: booking.shop_order_list }),
}, 11000);
if (bookRes.captchaDetected || bookRes.authRedirected || !bookRes.ok || !bookRes.body || typeof bookRes.body !== "object") return { bookRes };
const rawCode = bookRes.body.code ?? bookRes.body.st ?? bookRes.body.err_no ?? bookRes.body.errno, d = bookRes.body.data || {};
const hasSucc = (Array.isArray(d.success_deliver_list) && d.success_deliver_list.length > 0) || (Array.isArray(d.success_fetch_tracking_no_list) && d.success_fetch_tracking_no_list.length > 0);
if (rawCode !== undefined && rawCode !== null && String(rawCode) !== "0" && !hasSucc) return { bookRes };
const verifyRows = [];
let verifyRes = null, vTotal = 0, vEffPageSize = 50;
for (let vp = 0; vp < 20; vp++) {
  if (vp > 0) await sleep(80);
  const vr = await safeFetchJson("/api/order/searchPackageList?appid=1&source=online_send&deliver_type=5&deliver_goods_status=deliver_goods_finish&package_type=0&page=" + vp + "&pageSize=50&order=desc&order_by=fetch_tracking_no_time&receiver_address=%5B%5D&order_id_or_track_no=" + encodeURIComponent((booking.matchedShopOrderIds || []).join(",")) + "&_bid=ffa_order&aid=4272", { credentials: "include" }, 11000);
  if (!verifyRes) verifyRes = vr;
  if (vr.captchaDetected || vr.authRedirected) { verifyRes = vr; break; }
  if (!vr.ok || !vr.body || typeof vr.body !== "object") break;
  const rows = Array.isArray(vr.body.data) ? vr.body.data : [];
  const pt = Number(vr.body.total ?? vr.body.count ?? 0);
  if (Number.isFinite(pt) && pt > vTotal) vTotal = pt;
  verifyRows.push(...rows);
  if (vp === 0 && vTotal > rows.length && rows.length > 0 && rows.length < vEffPageSize) vEffPageSize = rows.length;
  if (rows.length === 0) break;
  if (vTotal > 0 && verifyRows.length >= vTotal) break;
  if (vTotal === 0 && rows.length < vEffPageSize) break;
}
if (verifyRes?.ok && verifyRes.body && typeof verifyRes.body === "object") {
  verifyRes = { ...verifyRes, body: { ...verifyRes.body, data: verifyRows, ...(vTotal > 0 ? { total: vTotal } : {}) } };
}
return { bookRes, verifyRes };`,
          });
        } catch (err) {
          const msg = errMsg(err);
          if (
            DOUDIAN_AUTH_ERR_RE.test(msg)
            || DOUDIAN_CAPTCHA_ERR_RE.test(msg)
            || /LIVE_DOUDIAN_WRITE_BLOCKED/.test(msg)
          ) {
            throw err;
          }
          const outcome = outcomeFromPostSubmitError(err);
          await finishNonPersistentSpace();
          return {
            ok: false,
            firstSnapshot: rpcPhase1.firstSnapshot,
            secondSnapshot: rpcPhase1.secondSnapshot,
            submitted: false,
            ambiguous: true,
            capturedTrackingNos: [],
            steps: [...rpcSteps, `⚠️ Phase 3 下单结果未确认（${outcome.reason}），已按不确定态 Fail-Closed 暂停防重发`],
            error: `Phase 3 下单结果未确认（${outcome.reason}）`,
          };
        }
        const parsed = processRpcBookingResult(
          input.targetOrderIds,
          rpcPhase1.bookingPayload.shopOrderToTargetIds,
          rpcPhase3Raw.bookRes,
          rpcPhase3Raw.verifyRes,
          rpcPhase1.bookingPayload.logistics_company_code,
        );
        const activeSuccessDeliver = isRecord(rpcPhase3Raw.bookRes?.body) && isRecord(rpcPhase3Raw.bookRes.body.data) && Array.isArray(rpcPhase3Raw.bookRes.body.data.success_deliver_list)
          ? rpcPhase3Raw.bookRes.body.data.success_deliver_list
          : [];
        const activeVerifyRows = rpcPhase3Raw.verifyRes?.ok && isRecord(rpcPhase3Raw.verifyRes.body) && Array.isArray(rpcPhase3Raw.verifyRes.body.data)
          ? rpcPhase3Raw.verifyRes.body.data.filter((pkg) => {
              if (!isRecord(pkg)) return false;
              const st = String(pkg.online_send_track_status || "").trim().toLowerCase();
              return !CANCELLED_DOUDIAN_TRACK_STATUSES.has(st);
            })
          : [];
        const harvested = parsed.submitted && !(parsed.failedOrderIds?.length)
          ? new Set<string>([
              ...parsed.capturedTrackingNos,
              ...harvestTrackingNumbersFromJson({ success_deliver_list: activeSuccessDeliver, verify_rows: activeVerifyRows }, input.targetOrderIds),
            ])
          : new Set<string>(parsed.capturedTrackingNos);
        return {
          ok: parsed.ok, firstSnapshot: rpcPhase1.firstSnapshot, secondSnapshot: rpcPhase1.secondSnapshot,
          submitted: parsed.submitted, ...(parsed.ambiguous ? { ambiguous: true } : {}),
          ...(parsed.authRedirected ? { authRedirected: true } : {}),
          ...(parsed.captchaDetected ? { captchaDetected: true } : {}),
          capturedTrackingNos: [...harvested],
          ...(parsed.capturedWaybills.length ? { capturedWaybills: parsed.capturedWaybills } : {}),
          ...(parsed.failedOrderIds?.length ? { failedOrderIds: parsed.failedOrderIds } : {}),
          steps: [...rpcSteps, ...parsed.steps], ...(parsed.error ? { error: parsed.error } : {}),
        };
      }

      // Track B (Visual DOM)
      const phase1 = await runEgoPage<{
        firstSnapshot: DispatchPageSnapshot; secondSnapshot: DispatchPageSnapshot; steps: string[];
        captchaDetected?: boolean; authRedirected?: boolean;
      }>({
        timeoutMs: 75_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:domPhase1",
        captchaExpr: "Boolean(_out?.captchaDetected)", skipFinish: true,
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)}, steps = [];
await page.cdp("Network.enable"); await page.events();
const reuseCheck = INPUT.reuseCurrentPage !== false ? await page.evaluate(async ({ loc }) => {
  ${DOM_HELPERS_JS}
  if (!(location.href || "").includes("/logistics/online-post")) return { reused: false };
  if (ensurePendingTab()) await sleepIn(350);
  if (!findOrderInput(loc)) return { reused: false };
  for (const c of document.querySelectorAll(".aurora-drawer-close, [class*='-drawer-close'], [aria-label='Close']")) if (isVis(c)) c.click();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  return { reused: true };
}, { loc: LOC }) : { reused: false };

if (reuseCheck?.reused) {
  steps.push("同页会话复用，跳过重进在线寄件页面");
  await page.evaluate(async ({ loc }) => { ${DOM_HELPERS_JS} await waitUntil(() => !findDrawer(loc.drawerContainer), 1200, 50); await sleepIn(60); }, { loc: LOC });
} else {
  await page.goto(LOC.pageUrl, { timeout: 35000 });
  await page.evaluate(async ({ loc }) => { ${DOM_HELPERS_JS} await waitUntil(() => isVis(findOrderInput(loc)), 6000, 80); await sleepIn(150); }, { loc: LOC });
}

const prepRows = await page.evaluate(async ({ inp, loc }) => {
  ${DOM_HELPERS_JS}
  const AFTERSALE_CLOSED_RE = globalThis[Symbol.for("app.rules.v1")].AFTERSALE_CLOSED_TEXT_STRIP_RE;
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|换货中|拦截中|补寄|仲裁|退款失败|订单已关闭|交易关闭|已取消/;
  const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/, localSteps = [];
  for (const dlg of document.querySelectorAll("[role='dialog'], [class*='-modal-content']")) {
    if (!isVis(dlg) || /验证码|滑块|安全验证|余额不足|删除|退款|短信|新建地址|发起寄件|发货地址|发货物流商|预估总报价|寄件并发货/.test(norm(dlg))) continue;
    const close = findBtn([/^我知道了$/, /^已知晓$/, /^知道了$/, /^不再提示$/, /^稍后再说$/, /^关闭$/], dlg);
    if (close) { close.click(); localSteps.push("已关闭普通提示弹窗"); }
  }
  if (ensurePendingTab()) { localSteps.push("已切回「待寄件」标签页"); await waitUntil(() => isVis(findOrderInput(loc)), 1800, 60); }
  const afterSel = document.querySelector(loc.aftersaleStatusInput || "#aftersale_status")?.closest(".aurora-select, [class*='-select-selector'], [role='combobox']") || null;
  if (afterSel && isVis(afterSel) && !norm(afterSel).includes("无售后或售后关闭")) {
    afterSel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); afterSel.click();
    const opt = await waitUntil(() => [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].find((o) => isVis(o) && /^无售后或售后关闭$/.test(norm(o, true))) || null, 1500, 50);
    if (opt) { opt.click(); localSteps.push("已套用原生「无售后或售后关闭」筛选"); await waitUntil(() => norm(afterSel).includes("无售后或售后关闭"), 800, 50); }
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }
  const orderInput = findOrderInput(loc), targetIds = (inp.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean), targetSet = new Set(targetIds);
  const parentMap = inp.parentOrderIdByTarget && typeof inp.parentOrderIdByTarget === "object" ? inp.parentOrderIdByTarget : {};
  const targetsByParent = new Map();
  const addParentTarget = (parentId, tid) => {
    const p = String(parentId || "").trim();
    if (!p) return;
    const arr = targetsByParent.get(p);
    if (arr) { if (!arr.includes(tid)) arr.push(tid); }
    else targetsByParent.set(p, [tid]);
  };
  for (const tid of targetIds) {
    const mappedParent = String(parentMap[tid] || "").trim();
    if (mappedParent && mappedParent !== tid) addParentTarget(mappedParent, tid);
    if (/_\\d+$/.test(tid)) addParentTarget(tid.replace(/_\\d+$/, ""), tid);
  }
  const resolveDomIds = (rawIds) => {
    const out = new Set();
    const directHits = rawIds.filter((id) => targetSet.has(id));
    if (directHits.length > 0) {
      for (const id of directHits) out.add(id);
      return [...out];
    }
    for (const id of rawIds) {
      const mapped = targetsByParent.get(id);
      if (mapped) for (const tid of mapped) out.add(tid);
    }
    return [...out];
  };
  const searchIds = [...new Set(targetIds.map((id) => String(parentMap[id] || "").trim() || id.replace(/_\\d+$/, "")))], knownRefundSet = new Set((inp.knownRefundedOrderIds || []).map((s) => String(s).trim()));
  if (orderInput && isVis(orderInput) && searchIds.length > 0) {
    const getRowSig = () => [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis).map((tr) => tr.getAttribute("data-row-key") || norm(tr).slice(0, 48)).join("|");
    const prevSig = getRowSig();
    setNative(orderInput, searchIds.join(",")); localSteps.push("已填入 " + searchIds.length + " 笔逗号订单号串");
    const searchBtn = findBtn([new RegExp("^" + (loc.searchButtonText || "查询") + "$"), /^搜索$/, /^筛选$/]);
    if (searchBtn) {
      searchBtn.click(); localSteps.push("已触发列表查询");
      await waitUntil(() => {
        if ([...document.querySelectorAll("[class*='spin-spinning'], [class*='loading']")].some(isVis)) return false;
        const allSeen = new Set();
        for (const tr of [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis)) {
          const rk = (tr.getAttribute("data-row-key") || "").trim();
          if (/^\\d{18,22}$/.test(rk)) allSeen.add(rk);
          for (const id of extractIds(norm(tr))) allSeen.add(id);
        }
        return targetIds.every((id) => allSeen.has(id) || allSeen.has(id.replace(/_\\d+$/, "")) || (parentMap[id] && allSeen.has(String(parentMap[id]).trim()))) || getRowSig() !== prevSig || /暂无数据|无数据|未找到/.test(norm(document.querySelector("tbody") || document.body));
      }, 3000, 60);
      await sleepIn(80);
    }
  }
  const foundSet = new Set(), checkedSet = new Set(), rowRefundedSet = new Set(), riskOrders = [];
  for (const tr of [...document.querySelectorAll("tbody tr[data-row-key], tbody tr")].filter(isVis)) {
    const txt = norm(tr), rk = (tr.getAttribute("data-row-key") || "").trim();
    const rowAllIds = [...new Set(/^\\d{18,22}$/.test(rk) ? [rk, ...extractIds(txt)] : extractIds(txt))];
    const matched = resolveDomIds(rowAllIds);
    const cb = tr.querySelector("input[type='checkbox']");
    if (matched.length === 0) { if (cb?.checked && !cb.disabled) cb.click(); continue; }
    const isRef = ROW_REFUND_RE.test(txt.replace(AFTERSALE_CLOSED_RE, "")) || rowAllIds.some((id) => knownRefundSet.has(id)) || matched.some((id) => knownRefundSet.has(id) || (parentMap[id] && knownRefundSet.has(String(parentMap[id]).trim())));
    const isRisk = BUYER_RISK_RE.test(txt);
    for (const id of matched) { foundSet.add(id); if (isRef) rowRefundedSet.add(id); else if (isRisk) riskOrders.push(id); }
    if (isRef || isRisk) { if (cb?.checked && !cb.disabled) cb.click(); }
    else if (cb && !cb.disabled) { if (!cb.checked) cb.click(); for (const id of matched) checkedSet.add(id); }
  }
  const missingIds = targetIds.filter((id) => !foundSet.has(id));
  if (checkedSet.size) localSteps.push("已勾选 " + checkedSet.size + " 行目标订单");
  if (missingIds.length) localSteps.push("⚠️ 待寄件列表缺少 " + missingIds.length + " 笔目标单");
  if (rowRefundedSet.size) localSteps.push("⛔ 检测到 " + rowRefundedSet.size + " 笔退款/售后单，已拒绝勾选");
  if (riskOrders.length) localSteps.push("⚠️ 检测到 " + riskOrders.length + " 笔风险留言单，已拦下转人工");
  let drawerOpened = Boolean(findDrawer(loc.drawerContainer));
  if (!drawerOpened && !missingIds.length && !rowRefundedSet.size && !riskOrders.length && checkedSet.size) {
    const openBtn = findBtn([new RegExp("^" + (loc.openDrawerButtonText || "发起寄件") + "$")]);
    if (openBtn) { openBtn.click(); drawerOpened = true; localSteps.push("已点击「发起寄件」打开核对抽屉"); await waitUntil(() => Boolean(findDrawer(loc.drawerContainer)), 2500, 60); }
  }
  return { steps: localSteps, missingIds, rowRefundedIds: [...rowRefundedSet], riskOrders, checkedCount: checkedSet.size, drawerOpened };
}, { inp: INPUT, loc: LOC });
steps.push(...(prepRows.steps || []));

const prepDrawer = await page.evaluate(async ({ inp, loc, canFillDrawer }) => {
  ${DOM_HELPERS_JS}
  const localSteps = [];
  if (!canFillDrawer) return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 };
  const drawer = findDrawer(loc.drawerContainer) || await waitUntil(() => findDrawer(loc.drawerContainer), 2500, 60);
  if (!drawer) { localSteps.push("⚠️ 未检测到「发起寄件」抽屉渲染"); return { steps: localSteps, matchedAddressOptions: [], duplicateAddressDetected: false, verifiedUniqueAddressCount: 0 }; }
  const matchesAddr = (optText, weaverNo) => {
    const clean = String(weaverNo || "").trim();
    if (!clean) return false;
    const esc = clean.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
    return new RegExp("(?<![A-Z0-9])" + esc + "(?![A-Z0-9])", "i").test(String(optText || ""));
  };
  const locAddrMatch = (() => {
    if (!loc.senderAddressTrigger) return null;
    try {
      return [...drawer.querySelectorAll(loc.senderAddressTrigger)].find((el) => isVis(el) && !/物流服务|商品名称|订单备注/.test(norm(el.parentElement || el))) || null;
    } catch { return null; }
  })();
  const auroraInp = drawer.querySelector("input.aurora-select-input");
  const addrSel = (locAddrMatch ? (locAddrMatch.tagName === "INPUT" ? (locAddrMatch.closest(".aurora-select, [class*='-select-selector'], [class*='sender'], [class*='address']") || locAddrMatch.parentElement) : locAddrMatch) : null)
    || (auroraInp && isVis(auroraInp) ? (auroraInp.closest(".aurora-select, [class*='-select-selector'], [class*='sender'], [class*='address']") || auroraInp.parentElement) : null)
    || [...drawer.querySelectorAll(".aurora-select, [class*='-select-selector'], [role='combobox'], [class*='sender'] select")].find((el) => isVis(el) && !/物流服务|商品名称|订单备注/.test(norm(el.parentElement || el)))
    || drawer.querySelector("[class*='sender'] select, [class*='address'] select") || null;
  let matchedOptionsText = [], duplicateAddressDetected = false, verifiedUniqueAddressCount = 0;
  const cleanNo = String(inp.weaverNo || "").trim();
  const getAddrOpts = () => {
    const std = [...document.querySelectorAll("[class*='-select-item-option'], [role='option']")].filter((o) => isVis(o) && norm(o).length >= 6 && !/^\\d{6,14}$/.test(norm(o)));
    if (std.length) return std;
    const pop = [...document.querySelectorAll("[class*='popover'], [class*='popup'], [class*='dropdown']")].find((p) => isVis(p) && p !== drawer && !p.contains(drawer) && /新建地址|省|市|1[3-9]\\d/.test(norm(p)));
    return pop ? [...pop.querySelectorAll("li, [data-addr-option], div")].filter((el) => {
      if (!isVis(el) || el.querySelector("input, textarea")) return false;
      const t = norm(el), r = el.getBoundingClientRect();
      return t.length >= 8 && t.length <= 260 && !t.includes("新建地址") && r.height >= 20 && r.height <= 120 && r.width >= 160;
    }) : [];
  };
  if (addrSel && cleanNo) {
    if (addrSel.tagName === "SELECT") {
      const hits = [...addrSel.options].filter((o) => matchesAddr(o.textContent || "", cleanNo));
      matchedOptionsText = hits.map((o) => (o.textContent || "").trim());
      verifiedUniqueAddressCount = matchedOptionsText.length; duplicateAddressDetected = verifiedUniqueAddressCount > 1;
      if (verifiedUniqueAddressCount === 1) { addrSel.value = hits[0].value; addrSel.dispatchEvent(new Event("change", { bubbles: true })); localSteps.push("唯一命中并选中发件地址：" + matchedOptionsText[0].slice(0, 42)); }
      else localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址列表唯一命中 " + cleanNo);
    } else {
      const trigger = addrSel.querySelector("[class*='-select-selector']") || addrSel;
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); trigger.click();
      const findSearch = () => [...document.querySelectorAll("input")].find((el) => isVis(el) && !el.disabled && !el.readOnly && /联系人|联系电话|详细地址|搜索地址|请输入/.test(el.getAttribute("placeholder") || ""))
        || (auroraInp && isVis(auroraInp) && !auroraInp.disabled && !auroraInp.readOnly ? auroraInp : null);
      await waitUntil(() => Boolean(findSearch()) || getAddrOpts().length > 0, 1500, 50);
      const searchInp = findSearch();
      if (searchInp) { setNative(searchInp, cleanNo); searchInp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await waitUntil(() => getAddrOpts().some((o) => matchesAddr(norm(o), cleanNo)), 1500, 50); }
      if (!getAddrOpts().some((o) => matchesAddr(norm(o), cleanNo))) {
        const firstOpt = getAddrOpts()[0];
        let scroller = firstOpt ? firstOpt.parentElement : null;
        while (scroller && scroller !== document.body && scroller.scrollHeight <= scroller.clientHeight + 8) scroller = scroller.parentElement;
        if (scroller && scroller !== document.body) {
          for (let step = 0; step < 30; step++) {
            if (getAddrOpts().some((o) => matchesAddr(norm(o), cleanNo))) break;
            const prevTop = scroller.scrollTop;
            scroller.scrollTop = Math.min(scroller.scrollHeight, prevTop + Math.max(160, Math.floor(scroller.clientHeight * 0.8)));
            await sleepIn(120);
            if (scroller.scrollTop <= prevTop) break;
          }
        }
      }
      const rawHits = getAddrOpts().filter((o) => matchesAddr(norm(o), cleanNo));
      const leafHits = rawHits.filter((el) => !rawHits.some((other) => other !== el && el.contains(other)));
      matchedOptionsText = leafHits.map((h) => norm(h));
      verifiedUniqueAddressCount = leafHits.length; duplicateAddressDetected = verifiedUniqueAddressCount > 1;
      if (verifiedUniqueAddressCount === 1) {
        const cardSel = loc.carrierCardSelector || "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']";
        const getQuoteSig = () => [...drawer.querySelectorAll(cardSel)].filter(isVis).map((el) => norm(el).slice(0, 48)).join("|");
        const prevAddr = norm(addrSel), prevSig = getQuoteSig(), targetEl = leafHits[0];
        targetEl.scrollIntoView({ block: "nearest" }); targetEl.click();
        await waitUntil(() => norm(addrSel).toUpperCase().includes(cleanNo.toUpperCase()), 1200, 50);
        if (norm(addrSel) !== prevAddr) {
          const qs = Date.now();
          await waitUntil(() => ![...drawer.querySelectorAll("[class*='spin-spinning'], [class*='loading']")].some(isVis) && ((getQuoteSig() && getQuoteSig() !== prevSig) || (Date.now() - qs >= 350 && Boolean(getQuoteSig()))), 1200, 60);
        } else await sleepIn(120);
        localSteps.push("唯一命中并选中发件地址：" + matchedOptionsText[0].slice(0, 42));
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        localSteps.push(duplicateAddressDetected ? "⛔ 命中 " + verifiedUniqueAddressCount + " 条重复地址，已中止选址" : "⚠️ 未在地址下拉唯一命中 " + cleanNo);
      }
    }
  }
  const collectCards = () => {
    const list = [], seen = new Set();
    const fallbackCardSel = "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']";
    const primaryEls = loc.carrierCardSelector ? [...drawer.querySelectorAll(loc.carrierCardSelector)] : [];
    const cardEls = primaryEls.length > 0 ? primaryEls : [...drawer.querySelectorAll(fallbackCardSel)];
    for (const el of cardEls) {
      if (!isVis(el) || /disabled/i.test(String(el.className || ""))) continue;
      const t = norm(el), code = t && t.length <= 160 ? normCarrier(t) : "";
      if (!code || seen.has(code)) continue;
      seen.add(code);
      const pm = /[¥￥]\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(t);
      list.push({ el, code, text: t, priceFen: pm ? Math.round(Number.parseFloat(pm[1]) * 100) : 999999 });
    }
    return list;
  };
  let cards = collectCards();
  for (let w = 0; w < 50 && (cards.length === 0 || cards.every((c) => c.priceFen >= 999999)); w++) { await sleepIn(100); cards = collectCards(); }
  const chosen = pickBestCarrier(cards, inp, false);
  if (chosen) {
    const activeSel = "[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i]";
    const alreadyActive = Boolean(drawer.querySelector(activeSel) && normCarrier(norm(drawer.querySelector(activeSel))) === chosen.code);
    if (!alreadyActive || !/(?:预估总报价|物流费共计|物流费)[：:\\s]*[¥￥]?\\s*\\d+/.test(norm(drawer))) {
      chosen.el.scrollIntoView({ block: "nearest" }); chosen.el.click();
      for (let w = 0; w < 35; w++) {
        await sleepIn(100);
        const aEl = drawer.querySelector(activeSel);
        if (aEl && normCarrier(norm(aEl)) === chosen.code && /(?:预估总报价|物流费共计|物流费)[：:\\s]*[¥￥]?\\s*\\d+/.test(norm(drawer))) break;
      }
    }
    localSteps.push((alreadyActive ? "当前已选中合规快递（跳过重复点击）：" : "已选择合规快递：") + chosen.text.slice(0, 32));
  }
  return { steps: localSteps, matchedAddressOptions: matchedOptionsText, duplicateAddressDetected, verifiedUniqueAddressCount };
}, { inp: INPUT, loc: LOC, canFillDrawer: prepRows.drawerOpened });
steps.push(...(prepDrawer.steps || []));

const readSnapshot = () => page.evaluate(({ loc, addrScan, targetIds, parentOrderIdByTarget, knownRefundIds }) => {
  ${DOM_HELPERS_JS}
  const drawer = findDrawer(loc.drawerContainer), scope = drawer || document, targetSet = new Set(targetIds || []);
  const parentMap = parentOrderIdByTarget && typeof parentOrderIdByTarget === "object" ? parentOrderIdByTarget : {};
  const knownRefundSet = new Set((knownRefundIds || []).map((s) => String(s).trim()).filter(Boolean));
  const targetsByParent = new Map();
  const addParentTarget = (parentId, tid) => {
    const p = String(parentId || "").trim();
    if (!p) return;
    const arr = targetsByParent.get(p);
    if (arr) { if (!arr.includes(tid)) arr.push(tid); }
    else targetsByParent.set(p, [tid]);
  };
  for (const tid of targetSet) {
    const mappedParent = String(parentMap[tid] || "").trim();
    if (mappedParent && mappedParent !== tid) addParentTarget(mappedParent, tid);
    if (/_\\d+$/.test(tid)) addParentTarget(tid.replace(/_\\d+$/, ""), tid);
  }
  const resolveIds = (rawIds) => {
    const out = new Set();
    const directHits = rawIds.filter((id) => targetSet.has(id));
    if (directHits.length > 0) {
      for (const id of directHits) out.add(id);
      return [...out];
    }
    for (const id of rawIds) {
      const mapped = targetsByParent.get(id);
      if (mapped) for (const tid of mapped) out.add(tid);
    }
    return [...out];
  };
  const AFTERSALE_CLOSED_RE = globalThis[Symbol.for("app.rules.v1")].AFTERSALE_CLOSED_TEXT_STRIP_RE;
  const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|换货中|拦截中|补寄|仲裁|退款失败|订单已关闭|交易关闭|已取消/;
  let selectedOrderIds = [];
  if (drawer) {
    const cleanText = (txt) => String(txt || "").replace(/\\d+天(?:极速退|无理由)/g, "").replace(/商品单ID[:：\\s]*\\d+/g, "");
    const drawerRows = [...drawer.querySelectorAll("tbody tr, [class*='order-item'], [class*='row']")].filter(isVis);
    if (drawerRows.length > 0) {
      selectedOrderIds = [...new Set(drawerRows.flatMap((row) => { const ids = extractIds(cleanText(row.textContent || "")); const hit = resolveIds(ids); return hit.length ? hit : ids; }))];
    }
    if (selectedOrderIds.length === 0) {
      const rawDrawerIds = extractIds(cleanText(drawer.textContent || ""));
      const hitDrawer = resolveIds(rawDrawerIds);
      selectedOrderIds = hitDrawer.length ? hitDrawer : rawDrawerIds;
    } else if (targetSet.size > 0) {
      const coveredRaw = new Set(drawerRows.flatMap((r) => extractIds(cleanText(r.textContent || ""))));
      const extra = extractIds(cleanText(drawer.textContent || "")).filter((id) => !targetSet.has(id) && !targetsByParent.has(id) && !coveredRaw.has(id));
      if (extra.length) selectedOrderIds = [...new Set([...selectedOrderIds, ...extra])];
    }
  }
  if (selectedOrderIds.length === 0) {
    selectedOrderIds = [...new Set([...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && tr.querySelector("input[type='checkbox']:checked")).flatMap((tr) => { const raw = extractIds(tr.textContent || ""); const hit = resolveIds(raw); return hit.length ? hit : raw; }))];
  }
  const rowRefundedOrderIds = [...new Set([...scope.querySelectorAll("tbody tr")].filter(isVis).flatMap((tr) => {
    const t = norm(tr), rk = (tr.getAttribute("data-row-key") || "").trim();
    const rowAllIds = [...new Set(/^\\d{18,22}$/.test(rk) ? [rk, ...extractIds(t)] : extractIds(t))];
    const resolvedRowIds = resolveIds(rowAllIds);
    const isRef = ROW_REFUND_RE.test(t.replace(AFTERSALE_CLOSED_RE, ""))
      || rowAllIds.some((id) => knownRefundSet.has(id) || knownRefundSet.has(id.replace(/_\\d+$/, "")))
      || resolvedRowIds.some((id) => knownRefundSet.has(id) || knownRefundSet.has(id.replace(/_\\d+$/, "")) || (parentMap[id] && knownRefundSet.has(String(parentMap[id]).trim())));
    return isRef ? [...new Set([...rowAllIds, ...resolvedRowIds])] : [];
  }))];
  const blockingAlerts = [];
  for (const m of document.querySelectorAll("[role='dialog'], [role='alert'], [class*='-modal-content'], [class*='-message-error'], [class*='captcha'], [class*='verify']")) {
    if (isVis(m) && !(drawer && (m === drawer || m.contains(drawer) || drawer.contains(m))) && /验证码|滑块|安全验证|余额不足|欠费|超区|无法下单|下单失败|登录已过期/.test(norm(m))) blockingAlerts.push(norm(m).slice(0, 120));
  }
  for (const w of scope.querySelectorAll("[role='alert'], [class*='-alert'], [class*='-warning'], [class*='-tag'], [class*='badge'], [class*='risk'], [class*='tip']")) {
    const t = isVis(w) ? norm(w) : "";
    if (t && t.length <= 160 && /改址|改地址|地址变更|地址修改|修改地址|地址已修改|地址异常|偏远|超区|停发|不可达|无法下单|无法寄件|转寄|换地址|风控审核|平台风控|平台拦截|物流拦截|拦截中|延迟发货审核|双地址|地址不详|不要发|先别发|取消订单/.test(t)) blockingAlerts.push("页面存在地址/发货预警：" + t.slice(0, 100));
  }
  const domRowDigestParts = [];
  for (const tr of [...scope.querySelectorAll("tbody tr, [class*='order-item']")].filter(isVis)) {
    const t = norm(tr), rowIds = extractIds(t);
    if (!rowIds.length || (targetSet.size > 0 && !rowIds.some((id) => targetSet.has(id) || targetsByParent.has(id)))) continue;
    domRowDigestParts.push(t);
    const remHit = /新疆|西藏|青海|宁夏|内蒙古|海南|香港|澳门|台湾/.exec(t);
    if (remHit) blockingAlerts.push("订单行检测到偏远/特殊地区（" + remHit[0] + "），禁止自动发件");
  }
  const locAddrEl = (() => {
    if (!loc.senderAddressTrigger) return null;
    try { return [...scope.querySelectorAll(loc.senderAddressTrigger)].find(isVis) || null; } catch { return null; }
  })();
  const selNative = (locAddrEl?.tagName === "SELECT" ? locAddrEl : null) || scope.querySelector("[class*='sender'] select, [class*='address'] select");
  const locAddrVal = locAddrEl ? (String(locAddrEl.value || "").trim() || norm(locAddrEl)) : "";
  const selectedAddressText = selNative?.selectedOptions?.[0]
    ? (selNative.selectedOptions[0].textContent || "").trim()
    : (locAddrVal
      || norm(scope.querySelector(drawer ? ".aurora-select-selection-item, [class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item'], .aurora-select" : "[class*='sender'] [class*='-select-selection-item'], [class*='address'] [class*='-select-selection-item']")));
  const CARRIER_RE = /(中通快递|韵达快递|圆通快递|申通快递|极兔速递|京东物流|顺丰速运|邮政快递|中通|韵达|圆通|申通|极兔|京东|顺丰|邮政)/;
  let selectedCarrierText = "";
  for (const el of scope.querySelectorAll("[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i], [aria-checked='true']")) {
    const hit = isVis(el) ? CARRIER_RE.exec(norm(el))?.[1] : null;
    if (hit) { selectedCarrierText = hit; break; }
  }
  const scopeText = norm(scope);
  const fm = /(?:预估总报价|物流费共计|运费合计|预估运费|预计运费|实付运费)[：:\\s]*[¥￥]\\s*(\\d{1,5}(?:\\.\\d{1,2})?)(?!\\d)/.exec(scopeText)
    || /(?:预估总报价|物流费共计|运费合计|实付运费)[^¥￥\\d]{0,12}[¥￥]?\\s*(\\d{1,5}(?:\\.\\d{1,2})?)(?!\\d)/.exec(scopeText);
  const perPackageFreightFen = drawer
    ? [...drawer.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && extractIds(norm(tr)).length > 0).map((tr) => { const t = norm(tr), pm = /物流费[：:\\s]*[¥￥]?\\s*(\\d+(?:\\.\\d{1,2})?)/.exec(t); return pm ? Math.round(Number.parseFloat(pm[1]) * 100) : 0; }) : [];
  const hasVerifiedAddr = (addrScan.verifiedUniqueAddressCount ?? 0) > 0;
  return {
    selectedOrderIds,
    matchedAddressOptions: hasVerifiedAddr && addrScan.matchedAddressOptions?.length ? addrScan.matchedAddressOptions : [],
    duplicateAddressDetected: Boolean(addrScan.duplicateAddressDetected),
    verifiedUniqueAddressCount: addrScan.verifiedUniqueAddressCount ?? 0,
    selectedAddressText, selectedCarrierText, estimatedFreightFen: fm ? Math.round(Number.parseFloat(fm[1]) * 100) : null,
    ...(perPackageFreightFen.length ? { perPackageFreightFen } : {}), blockingAlerts: [...new Set(blockingAlerts)], rowRefundedOrderIds, _domRowDigest: domRowDigestParts.sort().join("||"),
  };
}, { loc: LOC, addrScan: prepDrawer, targetIds: INPUT.targetOrderIds || [], parentOrderIdByTarget: INPUT.parentOrderIdByTarget || {}, knownRefundIds: INPUT.knownRefundedOrderIds || [] });

${buildNodePacedFetchSnippet()}
${ONLINE_POST_ORDER_PARSER_JS}
const queryLiveBackend = async () => {
  try {
    const proto = await page.evaluate(() => String(location.protocol || "")).catch(() => "");
    if (!/^https?:$/.test(proto)) return { supported: false };
    const cleanTargets = (INPUT.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
    if (!cleanTargets.length) return { supported: false };
    const parentMap = INPUT.parentOrderIdByTarget && typeof INPUT.parentOrderIdByTarget === "object" ? INPUT.parentOrderIdByTarget : {};
    const knownRefundSet = new Set((INPUT.knownRefundedOrderIds || []).map((s) => String(s).trim()).filter(Boolean));
    const searchIds = [...new Set(cleanTargets.map((id) => String(parentMap[id] || "").trim() || id.replace(/_\\d+$/, "")))];
    const allRows = [];
    let total = 0, truncated = false;
    for (let p = 0; p < 20; p++) {
      if (p > 0) await sleep(80);
      const res = await safeFetchJson(buildOnlinePostSearchUrl(searchIds, p), { credentials: "include" }, 5000);
      if (res.captchaDetected || res.authRedirected) {
        return { supported: true, captchaDetected: Boolean(res.captchaDetected), authRedirected: Boolean(res.authRedirected), blockingAlerts: [res.authRedirected ? "DOM 双快照复核期间抖店登录失效" : "DOM 双快照复核期间触发抖店安全验证"], refundedIds: [], fingerprints: {} };
      }
      const badCode = res.body && typeof res.body === "object" ? [res.body.code, res.body.st, res.body.err_no, res.body.errno, res.body.status_code, res.body.sub_code].find((c) => c !== undefined && c !== null && String(c).trim() !== "" && String(c).trim() !== "0") : undefined;
      if (!res.ok || !Array.isArray(res.body?.data) || badCode !== undefined) {
        return { supported: true, blockingAlerts: ["DOM 双快照后端复核接口异常（" + (badCode !== undefined ? "code=" + String(badCode) : (res.reason || "HTTP " + String(res.status ?? "error"))) + "），按 Fail-Closed 中止自动发件"], refundedIds: [], fingerprints: {} };
      }
      allRows.push(...res.body.data);
      const pt = Number(res.body?.total ?? res.body?.count ?? 0);
      if (Number.isFinite(pt) && pt > total) total = pt;
      if (res.body.data.length === 0 || (total > 0 && allRows.length >= total) || (total === 0 && res.body.data.length < 100)) break;
      if (p === 19) truncated = true;
    }
    const parsed = parseOnlinePostOrders({ data: allRows, total }, new Set(cleanTargets), knownRefundSet, false);
    const liveAlerts = [...parsed.riskAlerts];
    const refundedIds = [...parsed.rowRefundedOrderIds];
    if (truncated) liveAlerts.push("DOM 双快照后端复核分页不完整，按 Fail-Closed 中止自动发件");
    const foundSet = new Set([...parsed.selectedOrderIds, ...refundedIds]);
    const missingTargets = cleanTargets.filter((id) => !foundSet.has(id));
    if (missingTargets.length > 0) {
      liveAlerts.push("DOM 双快照后端待寄件复核缺失目标单（可能已进入售后或已取消）：" + missingTargets.slice(0, 5).join(","));
      refundedIds.push(...missingTargets);
    }
    return { supported: true, blockingAlerts: [...new Set(liveAlerts)], refundedIds: [...new Set(refundedIds)], fingerprints: parsed.addressFingerprints };
  } catch (e) {
    return { supported: true, blockingAlerts: ["DOM 双快照后端复核异常：" + String(e?.message || e).slice(0, 100)], refundedIds: [], fingerprints: {} };
  }
};

const rawFirst = await readSnapshot(), liveFirst = await queryLiveBackend();
await sleep(500);
const rawSecond = await readSnapshot(), liveSecond = await queryLiveBackend();
const mergeLive = (rawSnap, live) => {
  const { _domRowDigest, ...clean } = rawSnap;
  if (live?.supported) {
    clean.blockingAlerts = [...new Set([...(clean.blockingAlerts || []), ...(live.blockingAlerts || [])])];
    clean.rowRefundedOrderIds = [...new Set([...(clean.rowRefundedOrderIds || []), ...(live.refundedIds || [])])];
  }
  return clean;
};
const firstSnapshot = mergeLive(rawFirst, liveFirst), secondSnapshot = mergeLive(rawSecond, liveSecond);
if (rawFirst._domRowDigest && rawSecond._domRowDigest && rawFirst._domRowDigest !== rawSecond._domRowDigest) {
  secondSnapshot.blockingAlerts = [...new Set([...secondSnapshot.blockingAlerts, "二次复核期间页面订单行内容发生变化，已中止下单"])];
}
if (liveFirst?.supported && liveSecond?.supported) {
  const fp1 = liveFirst.fingerprints || {}, fp2 = liveSecond.fingerprints || {};
  const diffK = [...new Set([...Object.keys(fp1), ...Object.keys(fp2)])].find((k) => fp1[k] !== fp2[k]);
  if (diffK) secondSnapshot.blockingAlerts = [...new Set([...secondSnapshot.blockingAlerts, "订单 " + diffK + " 在 DOM 双快照 500ms 期间后端状态/收货地址发生变更，已中止下单"])];
}
const allAlerts = [...(firstSnapshot.blockingAlerts || []), ...(secondSnapshot.blockingAlerts || [])];
return {
  firstSnapshot, secondSnapshot, steps,
  captchaDetected: Boolean(liveFirst?.captchaDetected || liveSecond?.captchaDetected || allAlerts.some((a) => /安全验证|验证码|滑块|CAPTCHA/i.test(String(a)))),
  authRedirected: Boolean(liveFirst?.authRedirected || liveSecond?.authRedirected || allAlerts.some((a) => /登录失效|登录已失效|登录已过期|AUTH_EXPIRED/i.test(String(a)))),
};`,
      });

      const gateVerdict = verifyOnlinePostSnapshotsBeforeSubmit(input, phase1.firstSnapshot, phase1.secondSnapshot);
      const steps = [...(phase1.steps ?? [])];
      const riskBlocked = Boolean(phase1.authRedirected || phase1.captchaDetected);
      if (riskBlocked || (!gateVerdict.passed && input.mode !== "assist_fill" && !input.dryRunReset)) {
        const riskErr = phase1.authRedirected
          ? "AUTH_EXPIRED: 抖店登录已失效，已中止发件"
          : phase1.captchaDetected
            ? "CAPTCHA_REQUIRED: 触发抖店安全验证，已中止发件"
            : undefined;
        steps.push(`⛔ Node 5 锁校验未通过（未点击提交）：${riskErr ?? gateVerdict.reason ?? "安全锁拦截"}`);
        await finishNonPersistentSpace();
        return {
          ok: !riskBlocked,
          firstSnapshot: phase1.firstSnapshot,
          secondSnapshot: phase1.secondSnapshot,
          submitted: false,
          ...(phase1.authRedirected ? { authRedirected: true } : {}),
          ...(phase1.captchaDetected ? { captchaDetected: true } : {}),
          capturedTrackingNos: [],
          steps,
          ...(riskErr ? { error: riskErr } : {}),
        };
      }
      if (input.mode === "full_auto" && !input.dryRunReset) {
        if (checkAborted()) {
          steps.push("⛔ 收到停止/熔断指令，DOM Phase 3 下单前已中止（未提交）");
          await finishNonPersistentSpace();
          return {
            ok: true,
            firstSnapshot: phase1.firstSnapshot,
            secondSnapshot: phase1.secondSnapshot,
            submitted: false,
            ambiguous: false,
            capturedTrackingNos: [],
            steps,
          };
        }
        try {
          if (beforeSubmitClick) await beforeSubmitClick();
        } catch (err) {
          if (err instanceof AbortedBeforeSubmitError || checkAborted()) {
            steps.push("⛔ 收到停止/熔断指令，DOM Phase 3 下单前已中止（未提交）");
            await finishNonPersistentSpace();
            return {
              ok: true,
              firstSnapshot: phase1.firstSnapshot,
              secondSnapshot: phase1.secondSnapshot,
              submitted: false,
              ambiguous: false,
              capturedTrackingNos: [],
              steps,
            };
          }
          throw err;
        }
        if (checkAborted()) {
          steps.push("⛔ 收到停止/熔断指令，DOM Phase 3 下单前已中止（未提交）");
          await finishNonPersistentSpace();
          return {
            ok: true,
            firstSnapshot: phase1.firstSnapshot,
            secondSnapshot: phase1.secondSnapshot,
            submitted: false,
            ambiguous: false,
            capturedTrackingNos: [],
            steps,
          };
        }
      }

      let phase3: {
        ok: boolean; submitted: boolean; ambiguous?: boolean; awaitingHumanConfirm?: boolean; resetDone?: boolean;
        authRedirected?: boolean; captchaDetected?: boolean;
        cdpJsonBodies?: unknown[]; scrapedTrackingNos?: string[];
        scrapedWaybillRows?: Array<{ orderIds: string[]; trackingNos: string[]; carrierCode?: string }>;
        steps: string[]; error?: string;
      };
      try {
        phase3 = await runEgoPage<{
          ok: boolean; submitted: boolean; ambiguous?: boolean; awaitingHumanConfirm?: boolean; resetDone?: boolean;
          authRedirected?: boolean; captchaDetected?: boolean;
          cdpJsonBodies?: unknown[]; scrapedTrackingNos?: string[];
          scrapedWaybillRows?: Array<{ orderIds: string[]; trackingNos: string[]; carrierCode?: string }>;
          steps: string[]; error?: string;
        }>({
          timeoutMs: 75_000, ratePath: onlinePostRatePath, forensicsSource: "executeOnlinePostGroup:domPhase3",
          captchaExpr: "Boolean(_out?.captchaDetected || (_out?.error && /安全验证|验证码|滑块|CAPTCHA|vc_is_render|verify_data|need_verify|verify_type_|captcha_html_response|bdturing|\\bbiz_code_400012\\b|http_429|http_403/i.test(String(_out.error))))",
          riskFlags: (r) => ({
            captchaDetected: Boolean(r.captchaDetected || (r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error))),
            authRedirected: Boolean(r.authRedirected || (r.error && DOUDIAN_AUTH_ERR_RE.test(r.error))),
          }),
          buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)}, localSteps = [], cdpJsonBodies = [], scrapedTrackingNos = [], scrapedWaybillRows = [];
const TARGET_IDS = (INPUT.targetOrderIds || []).map((s) => String(s).trim()).filter(Boolean);
const PARENT_MAP = INPUT.parentOrderIdByTarget && typeof INPUT.parentOrderIdByTarget === "object" ? INPUT.parentOrderIdByTarget : {};
const CANCELLED_ROW_RE = /商家取消|已取消|已取消寄件|取消寄件成功|运单已作废|已作废|已关闭|退款成功/;
let submitted = false, ambiguous = false, awaitingHumanConfirm = false, resetDone = false, authRedirected = false, captchaDetected = false, submitError = undefined;

if (INPUT.dryRunReset) {
  resetDone = true;
  await page.evaluate(async ({ loc }) => {
    ${DOM_HELPERS_JS}
    const drawer = findDrawer(loc.drawerContainer);
    if (drawer) {
      const closeBtn = drawer.querySelector("button[aria-label='Close'], [class*='drawer-close'], [class*='modal-close']") || [...drawer.querySelectorAll("button")].find((b) => isVis(b) && /^(?:取\\s*消|关\\s*闭)$/.test(norm(b)));
      if (closeBtn) closeBtn.click();
    }
    await sleepIn(300);
    const searchEl = findOrderInput(loc);
    if (searchEl && "value" in searchEl) setNative(searchEl, "");
    for (const cb of document.querySelectorAll("tbody input[type='checkbox']:checked")) if (isVis(cb)) cb.click();
  }, { loc: LOC });
  localSteps.push("自检真单演练：已完成双快照回读，未点击提交，并已关闭抽屉清空搜索态");
} else if (INPUT.mode === "confirm_once") {
  awaitingHumanConfirm = true;
  await page.evaluate(({ loc }) => {
    ${DOM_HELPERS_JS}
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...document.querySelectorAll("button")].find((b) => isVis(b) && re.test(norm(b, true)));
    if (btn) { btn.scrollIntoView({ block: "center" }); btn.style.outline = "3px solid #d96b43"; btn.style.boxShadow = "0 0 0 6px rgba(217, 107, 67, 0.28)"; }
  }, { loc: LOC });
  localSteps.push("5 锁全绿，已高亮「寄件并发货」按钮并保留页面，等待运营点 1 下确认"); _keepPage = true;
} else if (INPUT.mode === "full_auto") {
  await page.events();
  const clickRes = await page.evaluate(({ loc }) => {
    ${DOM_HELPERS_JS}
    const drawer = findDrawer(loc.drawerContainer) || document;
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...drawer.querySelectorAll("button, [role='button']")].find((b) => isVis(b) && !isDisabled(b) && re.test(norm(b, true)));
    if (!btn) return { clicked: false };
    btn.click(); return { clicked: true, label: norm(btn) };
  }, { loc: LOC });
  if (!clickRes.clicked) { submitError = "未找到可点击的抽屉下单按钮「寄件并发货」"; _keepPage = true; }
  else {
    localSteps.push("Node 双快照 5 锁全绿，已点击「" + clickRes.label + "」提交下单");
    let settled = null;
    const pendingBodyReqIds = new Map();
    const fetchedBodyReqIds = new Set();
    const tryReadBody = async (rid) => {
      if (!rid || fetchedBodyReqIds.has(rid)) return;
      try {
        const rb = await page.cdp("Network.getResponseBody", { requestId: rid }, { timeout: 4000 });
        const raw = rb?.base64Encoded ? Buffer.from(rb.body, "base64").toString("utf8") : rb?.body;
        fetchedBodyReqIds.add(rid);
        pendingBodyReqIds.delete(rid);
        if (raw && raw.trim().startsWith("{")) cdpJsonBodies.push(JSON.parse(raw));
      } catch {}
    };
    for (let i = 0; i < 45; i++) {
      await sleep(120);
      for (const ev of await page.events()) {
        const rid = ev.params?.requestId, u = String(ev.params?.response?.url || ""), mime = String(ev.params?.response?.mimeType || "");
        if (ev.method === "Network.responseReceived" && rid && /json/i.test(mime) && /waybill|deliver|logistics|package|online|post|order/i.test(u)) {
          pendingBodyReqIds.set(rid, u);
        } else if (ev.method === "Network.loadingFinished" && rid && pendingBodyReqIds.has(rid)) {
          await tryReadBody(rid);
        }
      }
      for (const rid of [...pendingBodyReqIds.keys()]) await tryReadBody(rid);
      const probe = await page.evaluate(({ loc, targetIds, parentMap }) => {
        ${DOM_HELPERS_JS}
        if (${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(location.href || ""))) {
          return { state: "auth", reason: "AUTH_EXPIRED: 下单等待期间页面跳转至登录页" };
        }
        if (isVcDomActive()) {
          return { state: "captcha", reason: "CAPTCHA_REQUIRED: 下单等待期间抖店弹出安全验证" };
        }
        const drawer = findDrawer(loc.drawerContainer);
        for (const m of document.querySelectorAll("[role='alert'], [role='status'], [class*='-message'], [class*='-notification'], [class*='-modal-content']")) {
          if (!isVis(m) || (drawer && (m === drawer || m.contains(drawer)))) continue;
          const t = norm(m);
          if (/登录已失效|登录失效|登录已过期|重新扫码登录/.test(t)) return { state: "auth", reason: "AUTH_EXPIRED: " + t.slice(0, 100) };
          if (/验证码|滑块|安全验证|人机验证/.test(t)) return { state: "captcha", reason: "CAPTCHA_REQUIRED: " + t.slice(0, 100) };
          if (/(?:失败\\s*[1-9]\\d*\\s*单|部分失败|下单失败|寄件失败)/.test(t)) return { state: /成功\\s*[1-9]\\d*\\s*单/.test(t) ? "partial" : "ambiguous", reason: t.slice(0, 120) };
          if (/余额不足|欠费|超区|无法下单/.test(t)) return { state: "ambiguous", reason: t.slice(0, 100) };
        }
        const toast = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].find((el) => isVis(el) && /寄件成功|下单成功|发货成功|预约成功/.test(norm(el)));
        if (toast) return { state: "ok", text: norm(toast) };
        if (!drawer && targetIds.length > 0) {
          const isLoading = [...document.querySelectorAll("[class*='spin-spinning'], [class*='loading'], [class*='skeleton'], [aria-busy='true']")].some(isVis);
          const visRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && norm(tr).length > 0 && !/暂无数据|无数据/.test(norm(tr)));
          const hasExplicitEmptyState = [...document.querySelectorAll("[class*='-empty'], [class*='empty-description'], tbody td")].some((el) => isVis(el) && /暂无数据|没有找到|无数据|空列表/.test(norm(el)));
          if (!isLoading && (hasExplicitEmptyState || visRows.length > 0)) {
            const seenBodyIds = new Set(extractIds(document.body?.innerText || ""));
            if (targetIds.every((id) => !seenBodyIds.has(id) && !seenBodyIds.has(id.replace(/_\\d+$/, "")) && !(parentMap?.[id] && seenBodyIds.has(String(parentMap[id]).trim())))) {
              return { state: "ok", text: "抽屉已关闭且目标单已移出待寄件" };
            }
          }
        }
        return null;
      }, { loc: LOC, targetIds: TARGET_IDS, parentMap: PARENT_MAP });
      if (probe) {
        settled = probe;
        if (probe.state === "ok") submitted = true;
        else if (probe.state === "partial") { submitted = true; submitError = "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：" + probe.reason; }
        else if (probe.state === "auth") { ambiguous = true; authRedirected = true; submitError = probe.reason; }
        else if (probe.state === "captcha") { ambiguous = true; captchaDetected = true; submitError = probe.reason; }
        else { ambiguous = true; submitError = "点击下单后抖店返回异常提示（结果未确认，请人工核验防重发）：" + probe.reason; }
        break;
      }
    }
    if (!settled) { ambiguous = true; submitError = "点击下单后 5.5 秒内未观察到成功确认，结果待人工核验防重发"; }
    const countCdpCoveredTargets = () => {
      const covered = new Set();
      const targetLookup = (rawId) => {
        const clean = String(rawId || "").trim();
        if (!clean) return;
        for (const tid of TARGET_IDS) {
          const p = String(PARENT_MAP[tid] || "").trim();
          if (clean === tid || clean === tid.replace(/_\\d+$/, "") || (p && clean === p)) covered.add(tid);
        }
      };
      const scanNode = (node, hasTrack) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) { for (const x of node) scanNode(x, hasTrack); return; }
        const ownTrack = Boolean(node.tracking_no || node.track_no || node.logistics_code);
        const effTrack = hasTrack || ownTrack;
        if (effTrack) {
          for (const k of ["sku_order_id", "item_order_id", "shop_order_id", "order_id"]) targetLookup(node[k]);
          for (const k of ["sku_order_ids", "item_order_ids", "shop_order_ids", "order_ids"]) {
            if (Array.isArray(node[k])) for (const x of node[k]) targetLookup(x);
          }
        }
        for (const k of ["success_deliver_list", "success_fetch_tracking_no_list", "shop_order_list", "order_list", "product_item", "data"]) {
          if (node[k] && typeof node[k] === "object") scanNode(node[k], effTrack);
        }
      };
      for (const b of cdpJsonBodies) scanNode(b, false);
      return covered.size;
    };
    if (submitted && (TARGET_IDS.length === 0 || countCdpCoveredTargets() < TARGET_IDS.length)) {
      const scraped = await page.evaluate(async ({ loc, targetIds, parentMap, cancelledReSrc }) => {
        ${DOM_HELPERS_JS}
        const cancelledRe = new RegExp(cancelledReSrc), tab = findTab(new RegExp("^" + (loc.shippedTabText || "已寄件")));
        if (tab) { tab.click(); await sleepIn(700); }
        const foundTracks = [], rows = [];
        const matchTokens = [...new Set(targetIds.flatMap((id) => [id, id.replace(/_\\d+$/, ""), String(parentMap?.[id] || "").trim()].filter(Boolean)))];
        const targetTokenSet = new Set(matchTokens);
        for (const tr of document.querySelectorAll("tbody tr")) {
          const t = isVis(tr) ? (tr.textContent || "") : "";
          const rk = (tr.getAttribute("data-row-key") || "").trim();
          if (!t || cancelledRe.test(t) || !matchTokens.some((tok) => t.includes(tok) || rk === tok)) continue;
          const rowIds = [...new Set([...(/^\\d{18,22}$/.test(rk) ? [rk] : []), ...extractIds(t)])];
          const rowTracks = [];
          for (const m of t.matchAll(/\\b((?:SF|JT|YT|ZT|YD|JD[A-Z]{0,2}|STO|EMS|DPK)?\\d{10,18})\\b/gi)) {
            if (!/^1[3-9]\\d{9}$/.test(m[1]) && !/^1[6-9]\\d{11}$/.test(m[1]) && !targetTokenSet.has(m[1])) {
              foundTracks.push(m[1]);
              rowTracks.push(m[1]);
            }
          }
          if (rowTracks.length > 0) {
            const carrierCode = normCarrier(t) || undefined;
            rows.push({ orderIds: rowIds, trackingNos: [...new Set(rowTracks)], ...(carrierCode ? { carrierCode } : {}) });
          }
        }
        ensurePendingTab();
        return { tracks: [...new Set(foundTracks)], rows };
      }, { loc: LOC, targetIds: TARGET_IDS, parentMap: PARENT_MAP, cancelledReSrc: CANCELLED_ROW_RE.source });
      scrapedTrackingNos.push(...(scraped?.tracks || []));
      scrapedWaybillRows.push(...(scraped?.rows || []));
    }
  }
} else if (INPUT.mode === "assist_fill") {
  localSteps.push("assist_fill 模式：已保留填单页面供人工检查，未点击提交"); _keepPage = true;
}
return {
  ok: !submitError, submitted, ...(resetDone ? { resetDone: true } : {}), ...(ambiguous ? { ambiguous: true } : {}),
  ...(authRedirected ? { authRedirected: true } : {}), ...(captchaDetected ? { captchaDetected: true } : {}),
  ...(awaitingHumanConfirm ? { awaitingHumanConfirm: true } : {}), cdpJsonBodies, scrapedTrackingNos, scrapedWaybillRows, steps: localSteps,
  ...(submitError ? { error: submitError } : {}),
};`,
        });
      } catch (err) {
        const msg = errMsg(err);
        if (
          input.mode !== "full_auto"
          || Boolean(input.dryRunReset)
          || DOUDIAN_AUTH_ERR_RE.test(msg)
          || DOUDIAN_CAPTCHA_ERR_RE.test(msg)
          || /LIVE_DOUDIAN_WRITE_BLOCKED/.test(msg)
        ) {
          throw err;
        }
        const outcome = outcomeFromPostSubmitError(err);
        await finishNonPersistentSpace();
        return {
          ok: false,
          firstSnapshot: phase1.firstSnapshot,
          secondSnapshot: phase1.secondSnapshot,
          submitted: false,
          ambiguous: true,
          capturedTrackingNos: [],
          steps: [...steps, `⚠️ Phase 3 下单结果未确认（${outcome.reason}），已按不确定态 Fail-Closed 暂停防重发`],
          error: `Phase 3 下单结果未确认（${outcome.reason}）`,
        };
      }
      const domWaybills = extractDomWaybillsFromCdpAndRows({
        targetOrderIds: input.targetOrderIds,
        ...(input.parentOrderIdByTarget ? { parentOrderIdByTarget: input.parentOrderIdByTarget } : {}),
        cdpJsonBodies: phase3.cdpJsonBodies,
        scrapedRows: phase3.scrapedWaybillRows,
        scrapedTrackingNos: phase3.scrapedTrackingNos,
        fallbackCarrierCode: phase1.secondSnapshot?.selectedCarrierText || phase1.firstSnapshot.selectedCarrierText,
      });
      const failedIds = new Set(domWaybills.failedOrderIds ?? []);
      if (!phase3.ok && phase3.submitted && !phase3.ambiguous) {
        const coveredSet = new Set(domWaybills.capturedWaybills.map((w) => w.externalOrderId));
        for (const tid of input.targetOrderIds) {
          const clean = String(tid ?? "").trim();
          if (clean && !coveredSet.has(clean)) failedIds.add(clean);
        }
      }
      return {
        ok: phase3.ok, firstSnapshot: phase1.firstSnapshot, secondSnapshot: phase1.secondSnapshot,
        submitted: phase3.submitted, ...(phase3.resetDone ? { resetDone: true } : {}),
        ...(phase3.ambiguous ? { ambiguous: true } : {}), ...(phase3.awaitingHumanConfirm ? { awaitingHumanConfirm: true } : {}),
        ...(phase3.authRedirected ? { authRedirected: true } : {}), ...(phase3.captchaDetected ? { captchaDetected: true } : {}),
        capturedTrackingNos: domWaybills.capturedTrackingNos,
        ...(domWaybills.capturedWaybills.length ? { capturedWaybills: domWaybills.capturedWaybills } : {}),
        ...(failedIds.size ? { failedOrderIds: [...failedIds] } : {}),
        steps: [...steps, ...(phase3.steps ?? [])], ...(phase3.error ? { error: phase3.error } : {}),
      };
    },

    async executeAddressModalPrefill({ input, locators }) {
      const alias = String(input.alias ?? "").trim();
      const shortCode = extractWeaverShortCode(alias);
      const weaverToken = shortCode || alias;
      checkWriteAllowed("address_sync", weaverToken ? { weaverNos: [weaverToken] } : undefined);
      return runEgoPage<AddressPrefillExecutionResult>({
        timeoutMs: 75_000, ratePath: locators.pageUrl || "/ffa/morder/logistics/address", forensicsSource: "executeAddressModalPrefill",
        captchaExpr: "Boolean(_out?.error && /CAPTCHA|安全验证/.test(String(_out.error)))",
        riskFlags: (r) => ({ captchaDetected: Boolean(r.error && DOUDIAN_CAPTCHA_ERR_RE.test(r.error)), authRedirected: Boolean(r.error && DOUDIAN_AUTH_ERR_RE.test(r.error)) }),
        customFinishSnippet: `if (globalThis.__wxtzSessions) delete globalThis.__wxtzSessions[SPACE_NAME]; await task.finish({ keep: ${input.dryRunCloseModal ? "[]" : "[page.label]"} });`,
        buildBody: () => `
const INPUT = ${JSON.stringify(input)}, LOC = ${JSON.stringify(locators)};
await page.goto(LOC.pageUrl, { timeout: 35000 }); await sleep(2200);
const preRisk = await page.evaluate(() => { ${DOM_HELPERS_JS} return checkPageRiskDom(); }).catch(() => ({ authRedirected: false, captchaDetected: false }));
if (preRisk.authRedirected || preRisk.captchaDetected) {
  return { ok: false, readyForSmsInput: false, error: preRisk.authRedirected ? "AUTH_EXPIRED: 地址管理页跳转登录，抖店登录已失效" : "CAPTCHA_REQUIRED: 地址管理页触发抖店安全验证" };
}
await page.evaluate(({ btnText }) => {
  ${DOM_HELPERS_JS}
  const btn = [...document.querySelectorAll("button, a, span")].find((el) => isVis(el) && new RegExp("^(?:\\\\+\\\\s*)?(?:" + (btnText || "新建地址") + "|新增地址|添加地址)$").test(norm(el, true)));
  if (btn) btn.click();
}, { btnText: LOC.newAddressButtonText });
await sleep(1400);
const res = await page.evaluate(async ({ inp, loc }) => {
  ${DOM_HELPERS_JS}
  const modal = [...document.querySelectorAll(loc.drawerContainer || ".aurora-drawer-section, .auxo-modal-content, .ant-modal-content, [role='dialog']")].find((m) => isVis(m) && /联系人|详细地址|新建地址|新增地址|发货地址/.test(m.innerText || "")) || null;
  if (!modal) return { ok: false, error: "未检测到可见的新建地址弹窗/抽屉，已中止预填", readback: { alias: "", contactPhone: "", detail: "", aftersaleRemark: "", hasSmsCodeInput: false, smartFillClicked: false } };
  const smart = modal.querySelector(loc.smartFillTextarea);
  let smartFillClicked = false;
  if (smart && isVis(smart) && inp.smartFillLine) {
    setNative(smart, inp.smartFillLine, true); await sleepIn(180);
    const smartBtn = [...modal.querySelectorAll("button, a, span")].find((b) => isVis(b) && norm(b, true) === (loc.smartFillActionText || "智能识别"));
    if (smartBtn) { smartBtn.click(); smartFillClicked = true; await sleepIn(650); }
  }
  const nameEl = modal.querySelector(loc.contactNameInput), phoneEl = modal.querySelector(loc.contactPhoneInput), detailEl = modal.querySelector(loc.detailAddressInput), remarkEl = modal.querySelector(loc.aftersaleRemarkInput), smsEl = modal.querySelector(loc.smsCodeInput || "input[placeholder*='验证码']");
  if (nameEl) setNative(nameEl, inp.alias, true);
  if (phoneEl) setNative(phoneEl, inp.contactPhone, true);
  if (detailEl) setNative(detailEl, inp.detail, true);
  if (remarkEl) setNative(remarkEl, "", true);
  if (smsEl && isVis(smsEl)) smsEl.focus();
  const regionEl = [...modal.querySelectorAll("[class*='cascader'], [class*='region'], [class*='area'], input[placeholder*='省'], input[placeholder*='地区']")].find(isVis);
  const regionInputVals = regionEl ? [...regionEl.querySelectorAll("input")].filter(isVis).map((el) => String(el.value || "").trim()).filter(Boolean) : [];
  const regionText = regionEl ? (String(regionEl.value || "").trim() || regionInputVals.join("/") || norm(regionEl)) : "";
  const hasRegionValue = !regionEl || (Boolean(regionText) && !/^请选择/.test(regionText));
  const readback = { alias: String(nameEl?.value || "").trim(), contactPhone: String(phoneEl?.value || "").trim(), detail: String(detailEl?.value || "").trim(), aftersaleRemark: String(remarkEl?.value || "").trim(), hasSmsCodeInput: Boolean(smsEl && isVis(smsEl)), smartFillClicked };
  if (inp.dryRunCloseModal) {
    const closeBtn = modal.querySelector("button[aria-label='Close'], [class*='modal-close'], [class*='drawer-close']") || [...modal.querySelectorAll("button")].find((b) => isVis(b) && /^取\\s*消$/.test(norm(b)));
    if (closeBtn) closeBtn.click();
  }
  const needSmart = Boolean(inp.smartFillLine && smart && isVis(smart));
  const ok = Boolean(nameEl && phoneEl && detailEl && readback.alias === inp.alias && readback.contactPhone === inp.contactPhone && readback.detail === inp.detail && readback.aftersaleRemark === "" && (!needSmart || smartFillClicked) && hasRegionValue);
  return { ok, readback };
}, { inp: INPUT, loc: LOC });
return { ok: res.ok, readyForSmsInput: res.ok && !INPUT.dryRunCloseModal, readback: res.readback, ...(!res.ok ? { error: res.error || "新建地址弹窗字段预填或读回校验未通过（须核实别名、手机、详址、省市区且售后备注为空）" } : {}) };`,
      });
    },

    async probeOnlinePostDom({ locators }) {
      const pageUrl = locators.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post";
      return runEgoPage<OnlinePostDomProbeResult>({
        timeoutMs: 45_000, ratePath: pageUrl, retryOnSleep: true, forensicsSource: "probeOnlinePostDom",
        captchaExpr: "Boolean(_out?.captchaDetected)",
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        customFinishSnippet: sessionId ? "" : `await task.finish({ keep: [] });`,
        buildBody: () => `
const LOC = ${JSON.stringify(locators)};
${buildNodePacedFetchSnippet()}
${buildRecoverDoudianOriginSnippet(pageUrl, { forceNavigateOnLogin: true, requireSubstring: "/logistics/online-post", postGotoWaitMs: 2500 })}
if (preCaptcha) {
  return { ok: false, finalUrl: curHref || ${JSON.stringify(pageUrl)}, authRedirected: false, captchaDetected: true, foundSelectors: [], missingSelectors: [], visibleRowCount: 0 };
}
if (!authBlocked && !navigatedToTarget) await sleep(300);
const finalUrl = String(await page.url());
const probe = await page.evaluate(({ loc }) => {
  ${DOM_HELPERS_JS}
  const risk = checkPageRiskDom();
  const captchaDetected = Boolean(risk.captchaDetected || isVcDomActive());
  const authRedirected = Boolean(risk.authRedirected);
  const foundSelectors = [], missingSelectors = [], check = (name, ok) => (ok ? foundSelectors : missingSelectors).push(name);
  check("orderSearchInput", isVis(findOrderInput(loc)));
  check("searchButton", Boolean([...document.querySelectorAll("button")].find((b) => isVis(b) && norm(b).includes(loc.searchButtonText || "查询"))));
  check("shippedTab", Boolean(findTab(new RegExp(loc.shippedTabText || "已寄件"))));
  check("ordersTable", isVis(document.querySelector("table, tbody, [class*='table']")));
  const visibleRowCount = [...document.querySelectorAll("tbody tr")].filter(isVis).length;
  if ([...document.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && norm(el).includes(loc.openDrawerButtonText || "发起寄件"))) foundSelectors.push("openDrawerButton");
  else if (visibleRowCount > 0) missingSelectors.push("openDrawerButton");
  return { authRedirected, captchaDetected, foundSelectors, missingSelectors, visibleRowCount };
}, { loc: LOC });
const authRedirected = Boolean(probe.authRedirected || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(finalUrl));
return { ok: !authRedirected && !probe.captchaDetected && probe.missingSelectors.length === 0, finalUrl, authRedirected, captchaDetected: probe.captchaDetected, foundSelectors: probe.foundSelectors, missingSelectors: probe.missingSelectors, visibleRowCount: probe.visibleRowCount };`,
      });
    },

    async cancelOnlinePostPickup({ externalOrderId, trackingNo, weaverNo, locators }) {
      const wNo = String(weaverNo ?? opts.getPendingCancelWeaverNo?.() ?? "").trim();
      checkWriteAllowed("cancel_pickup", wNo ? { weaverNos: [wNo] } : undefined);
      const pageUrl = locators.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post", cleanTrack = (trackingNo ?? "").trim();
      const raw = await runEgoPage<
        Partial<CancelPickupExecutionResult> & { finalObs?: { afterRowText?: string; pageCancelledText?: boolean; isLoading: boolean; hasExplicitEmptyState: boolean; renderedRowCount: number } }
      >({
        timeoutMs: 85_000, ratePath: "/api/order/cancel_online_send_track_nos", forensicsSource: "cancelOnlinePostPickup",
        captchaExpr: "Boolean(_out?.detail && /安全验证|CAPTCHA/i.test(String(_out.detail)))",
        riskFlags: (r) => ({ captchaDetected: Boolean(r.detail && DOUDIAN_CAPTCHA_ERR_RE.test(r.detail)), authRedirected: Boolean(r.detail && DOUDIAN_AUTH_ERR_RE.test(r.detail)) }),
        buildBody: () => `
const LOC = ${JSON.stringify(locators)}, TARGET_OID = ${JSON.stringify(externalOrderId.trim().replace(/_\d+$/, ""))}, TARGET_TRACK = ${JSON.stringify(cleanTrack)};
${ensureOriginSnippet(pageUrl, 2200)}
if (${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(await page.url()))) return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 抖店登录已失效，无法自动取消寄件" };
${buildNodePacedFetchSnippet()}
const rpcCancel = await (async ({ oid, track }) => {
  const PICKED_UP = new Set(["collected", "on_the_way", "delivering", "wait_pick", "signed", "returned"]);
  const CANCELLED = new Set(${JSON.stringify([...CANCELLED_DOUDIAN_TRACK_STATUSES])});
  const queryTokens = [...new Set([track, oid].filter(Boolean))];
  const isBizOkBody = (b) => {
    if (!b || typeof b !== "object") return false;
    for (const rc of [b.code, b.st, b.err_no, b.errno, b.status_code, b.sub_code]) {
      if (rc === undefined || rc === null) continue;
      const cs = String(rc).trim();
      if (cs && cs !== "0") return false;
    }
    return true;
  };
  const fmtRiskDetail = (r, prefix) => {
    const tag = r.authRedirected ? "AUTH_EXPIRED: " : "CAPTCHA_REQUIRED: ";
    const extra = [r.verifyType, r.reason].filter(Boolean).join(" / ");
    return tag + prefix + (r.authRedirected ? "登录已失效" : "触发抖店安全验证，请人工处理") + (extra ? "（" + extra + "）" : "");
  };
  const matchesPkg = (pkg) => {
    if (!pkg || typeof pkg !== "object") return false;
    const pt = String(pkg.tracking_no || "").trim();
    if (track && pt && pt !== track) return false;
    const hit = (Array.isArray(pkg.order_list) ? pkg.order_list : []).some((o) => String(o?.shop_order_id || "").trim() === oid || (Array.isArray(o?.product_item) && o.product_item.some((p) => String(p?.item_order_id || "").trim() === oid)));
    return hit || (Boolean(track) && pt === track);
  };
  const findPkg = async (errPrefix) => {
    for (const qt of queryTokens) {
      for (const st of ["deliver_goods_finish", "deliver_goods_wait"]) {
        const r = await safeFetchJson("/api/order/searchPackageList?appid=1&source=online_send&deliver_type=5&deliver_goods_status=" + st + "&package_type=0&page=0&pageSize=50&order=desc&order_by=fetch_tracking_no_time&receiver_address=%5B%5D&order_id_or_track_no=" + encodeURIComponent(qt) + "&_bid=ffa_order&aid=4272", { credentials: "include" }, 11000);
        if (r.captchaDetected || r.authRedirected) return { riskErr: fmtRiskDetail(r, errPrefix) };
        const hit = r.ok && isBizOkBody(r.body) && Array.isArray(r.body?.data) ? r.body.data.find(matchesPkg) : null;
        if (hit) return { pkg: hit };
      }
    }
    return { pkg: null };
  };
  const found = await findPkg("取消寄件查询");
  if (found.riskErr) return { handled: true, outcome: "cancel_failed", detail: found.riskErr };
  if (!found.pkg) return { handled: false };
  const pkgTrack = String(found.pkg.tracking_no || track || "").trim(), pkgCarrier = String(found.pkg.logistics_company_code || "").trim(), pkgStatus = String(found.pkg.online_send_track_status || "").trim().toLowerCase();
  const buttons = Array.isArray(found.pkg.buttons) ? found.pkg.buttons.map(String) : [];
  if (CANCELLED.has(pkgStatus)) return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "抖店寄件单已处于取消状态（" + pkgStatus + "）" };
  if (PICKED_UP.has(pkgStatus)) return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "快递已揽收或已在途（" + pkgStatus + "），自动升格在途拦截" };
  if (!buttons.includes("cancel_online_send")) return { handled: false };
  if (!pkgTrack || !pkgCarrier) return { handled: false };
  const cRes = await safeFetchJson("/api/order/cancel_online_send_track_nos?_bid=ffa_order&aid=4272", {
    method: "POST", credentials: "include", headers: { "content-type": "application/json" },
    body: JSON.stringify({ appid: 1, tab: 1, cancel_list: [{ tracking_no: pkgTrack, logistics_company_code: pkgCarrier }], cancel_reason_list: ["不想寄/下错单了"] }),
  }, 11000);
  if (cRes.captchaDetected || cRes.authRedirected) return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: fmtRiskDetail(cRes, "取消寄件") };
  if (!cRes.ok || !cRes.body || typeof cRes.body !== "object") return { handled: false };
  const cData = cRes.body.data && typeof cRes.body.data === "object" ? cRes.body.data : {};
  const failList = Array.isArray(cData.fail_list) ? cData.fail_list : [], successList = Array.isArray(cData.success_list) ? cData.success_list : [];
  if (failList.length) {
    const fm = String(failList[0]?.fail_msg || cRes.body.msg || "取消寄件失败");
    const picked = /已揽收|已取件|已收件|已发出|待自提|运输中|派送中|派件中|已签收/.test(fm);
    return { handled: true, outcome: picked ? "already_picked_up" : "cancel_failed", trackingNo: pkgTrack, detail: (picked ? "取消时发现快递已被揽收：" : "直连取消寄件失败：") + fm };
  }
  if (isBizOkBody(cRes.body)) {
    if (successList.some((x) => (typeof x === "string" ? x.trim() : String(x?.tracking_no || "").trim()) === pkgTrack)) {
      return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "已通过在线寄件直连 RPC 取消预约快递单并核验成功" };
    }
    const verify = await findPkg("取消后核验");
    if (verify.riskErr) return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: verify.riskErr };
    if (verify.pkg) {
      const afterSt = String(verify.pkg.online_send_track_status || "").trim().toLowerCase();
      if (CANCELLED.has(afterSt)) return { handled: true, outcome: "cancelled", trackingNo: pkgTrack, detail: "已通过在线寄件直连 RPC 取消预约快递单并经 searchPackageList 回读确认（" + afterSt + "）" };
      if (PICKED_UP.has(afterSt)) return { handled: true, outcome: "already_picked_up", trackingNo: pkgTrack, detail: "取消后回读发现快递已揽收或在途（" + afterSt + "），自动升格在途拦截" };
      return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: "取消接口返回空 success_list 且回读状态仍为 " + (afterSt || "未取消") + "，未确认取消" };
    }
    return { handled: true, outcome: "cancel_failed", trackingNo: pkgTrack, detail: "取消接口返回空 success_list 且回读未确认已取消状态，请人工核对" };
  }
  return { handled: false };
})({ oid: TARGET_OID, track: TARGET_TRACK }).catch(() => ({ handled: false }));

if (rpcCancel?.handled) return { outcome: rpcCancel.outcome, ...(rpcCancel.trackingNo || TARGET_TRACK ? { trackingNo: rpcCancel.trackingNo || TARGET_TRACK } : {}), detail: rpcCancel.detail };
if (!(await page.evaluate(() => (location.href || "").includes("/logistics/online-post")).catch(() => false))) {
  await page.goto(${JSON.stringify(pageUrl)}, { waitUntil: "domcontentloaded" }).catch(() => {}); await sleep(2200);
}
const domRisk = await page.evaluate(() => {
  ${DOM_HELPERS_JS}
  const risk = checkPageRiskDom();
  return { ...risk, vcActive: isVcDomActive() };
}).catch(() => ({ finalUrl: "", authRedirected: false, captchaDetected: false, vcActive: false }));
if (domRisk.authRedirected || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(domRisk.finalUrl || ""))) {
  return { outcome: "cancel_failed", ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}), detail: "AUTH_EXPIRED: 取消寄件页面已跳转登录页，抖店登录已失效" };
}
if (domRisk.captchaDetected || domRisk.vcActive) {
  return { outcome: "cancel_failed", ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}), detail: "CAPTCHA_REQUIRED: 取消寄件页面触发抖店安全验证，请人工处理" };
}
const res = await page.evaluate(async ({ loc, oid, track }) => {
  ${DOM_HELPERS_JS}
  const tab = findTab(new RegExp(loc.shippedTabText || "已寄件"));
  if (tab) { tab.click(); await sleepIn(1000); }
  const inp = findOrderInput(loc);
  const searchTerm = track || oid;
  if (inp && isVis(inp) && searchTerm) {
    setNative(inp, searchTerm);
    const qBtn = [...document.querySelectorAll("button")].find((b) => isVis(b) && /^查\\s*询$|^搜\\s*索$/.test(norm(b)));
    if (qBtn) { qBtn.click(); await sleepIn(1100); }
  }
  const postRisk = checkPageRiskDom();
  if (postRisk.authRedirected || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(String(location.href || ""))) {
    return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 取消寄件查询期间抖店登录已失效" };
  }
  if (postRisk.captchaDetected || isVcDomActive()) {
    return { outcome: "cancel_failed", detail: "CAPTCHA_REQUIRED: 取消寄件查询期间触发抖店安全验证" };
  }
  const matchesDomRow = (t) => (Boolean(track) && t.includes(track)) || (Boolean(oid) && t.includes(oid) && (!track || t.includes(track)));
  const matchRow = [...document.querySelectorAll("tbody tr")].filter(isVis).find((tr) => matchesDomRow(norm(tr)));
  if (!matchRow) { ensurePendingTab(); return { outcome: "cancel_failed", detail: "在抖店「已寄件」中未找到匹配订单/运单 " + searchTerm }; }
  const PICKED_UP_RE = /已揽收|已取件|已收件|运输中|派送中|派件中|待自提|已签收|已发出/;
  const WAYBILL_CANCEL_RE = /已取消寄件|取消寄件成功|运单已取消|运单已作废|商家取消/;
  const rowTxt = norm(matchRow);
  if (PICKED_UP_RE.test(rowTxt)) { ensurePendingTab(); return { outcome: "already_picked_up", detail: "快递已揽收（" + rowTxt.slice(0, 60) + "），自动升格在途拦截" }; }
  if (WAYBILL_CANCEL_RE.test(rowTxt)) { ensurePendingTab(); return { outcome: "cancelled", detail: "抖店寄件单已处于取消状态" }; }
  const cancelBtn = [...matchRow.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && /取消寄件|取消下单/.test(norm(el)));
  if (!cancelBtn) { ensurePendingTab(); return { outcome: "cancel_failed", detail: "目标行未找到「取消寄件」按钮（可能已被揽收或不可取消）" }; }
  cancelBtn.click(); await sleepIn(700);
  for (const m of [...document.querySelectorAll(".online-post-cancel-modal, [role='dialog'], [class*='-modal-content'], [class*='-popconfirm']")].filter(isVis)) {
    const pref = [...m.querySelectorAll("label")].filter(isVis).find((l) => /不想寄|下错单/.test(norm(l)));
    if (pref) { const cb = pref.querySelector("input[type='checkbox']"); if (!cb || !cb.checked) pref.click(); await sleepIn(150); }
    else { const fc = [...m.querySelectorAll("input[type='checkbox']")].find((c) => !c.disabled && !c.checked); if (fc) { fc.click(); await sleepIn(150); } }
    const okBtn = [...m.querySelectorAll("button")].find((b) => isVis(b) && !b.disabled && !/我再想想|暂不取消/.test(norm(b, true)) && /^(?:取消寄件|确定|确认|确认取消)$/.test(norm(b, true)));
    if (okBtn) { okBtn.click(); await sleepIn(1200); break; }
  }
  let finalObs = { afterRowText: "", pageCancelledText: false, isLoading: false, hasExplicitEmptyState: false, renderedRowCount: 0 };
  for (let w = 0; w < 12; w++) {
    const pollRisk = checkPageRiskDom();
    if (pollRisk.authRedirected) { ensurePendingTab(); return { outcome: "cancel_failed", detail: "AUTH_EXPIRED: 取消寄件轮询期间抖店登录已失效" }; }
    if (pollRisk.captchaDetected) { ensurePendingTab(); return { outcome: "cancel_failed", detail: "CAPTCHA_REQUIRED: 取消寄件轮询期间触发抖店安全验证" }; }
    const isLoading = [...document.querySelectorAll("[class*='spin-spinning'], [class*='loading'], [class*='skeleton'], [aria-busy='true']")].some(isVis);
    const pageCancelledText = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].some((el) => isVis(el) && /已取消寄件|取消寄件成功|运单已取消|取消成功/.test(norm(el)));
    const visRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && norm(tr).length > 0 && !/暂无数据|无数据/.test(norm(tr)));
    const afterRow = visRows.find((tr) => matchesDomRow(norm(tr))), afterRowText = afterRow ? norm(afterRow) : "";
    const hasExplicitEmptyState = [...document.querySelectorAll("[class*='-empty'], [class*='empty-description'], tbody td")].some((el) => isVis(el) && /暂无数据|没有找到|无数据|空列表/.test(norm(el)));
    finalObs = { afterRowText, pageCancelledText, isLoading, hasExplicitEmptyState, renderedRowCount: visRows.length };
    if (pageCancelledText || (afterRowText && (PICKED_UP_RE.test(afterRowText) || WAYBILL_CANCEL_RE.test(afterRowText))) || (!isLoading && !afterRow && (hasExplicitEmptyState || visRows.length > 0))) break;
    await sleepIn(350);
  }
  ensurePendingTab();
  return { finalObs };
}, { loc: LOC, oid: TARGET_OID, track: TARGET_TRACK });
return { ...res, ...(TARGET_TRACK ? { trackingNo: TARGET_TRACK } : {}) };`,
      });
      if (raw.finalObs) {
        const verdict = evaluateCancelPickupAfterState(raw.finalObs);
        return { ...verdict, ...(raw.trackingNo || cleanTrack ? { trackingNo: raw.trackingNo || cleanTrack } : {}) };
      }
      return { outcome: raw.outcome ?? "cancel_failed", ...(raw.trackingNo || cleanTrack ? { trackingNo: raw.trackingNo || cleanTrack } : {}), detail: raw.detail ?? "取消寄件失败" };
    },
  };
}
