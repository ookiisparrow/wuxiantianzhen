import fs from "node:fs";
import {
  DOUDIAN_API_ENDPOINTS,
  classifyWorkstationFault,
  doesAftersaleRowMatchTargetOrder,
  evaluatePageCaptureOverflow,
  assertOutboundDoudianOrderId, formatOutboundDoudianOrderIds,
  inferCarrierCodeFromTrackingNo,
  normalizeCarrierCode,
  parseDoudianExternalOrderId,
  resolveRefundFulfillmentCard,
  stripSyntheticChildSuffix,
  toOutboundDoudianOrderId,
  type DoudianDeltaProbeSnapshot,
  type DoudianDispatchGroupItem,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type DoudianOutboundOrderId,
  type DispatchWaveResult,
  type ExpectedSenderAddress,
  type FrontierPushEvent,
  type OrderFulfillmentCard,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type SalesChannelPort,
  type SharedCloudActionName,
  type StockSyncResult, type StockSyncTarget,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import { buildAutoReshipBaseInput, runAutoReshipPrequote } from "./autoReshipPrequote.ts";
import { loadEffectiveLocators, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import { BrowserSession, type BrowserLockToken } from "../browserSession.ts";
import { chunkShippingBillsByTrackingNo } from "../csvHotFolder.ts";
import {
  buildParentOrderIdByTarget,
  commitDouyinBatchToCloud,
  evaluateDispatchSnapshots,
  evaluateStockSyncNeed,
  filterDispatchGroups,
  parseGroupOrderIds,
} from "../domainHelpers.ts";
import {
  toAutoReshipOutcome,
  toCancelPickupOutcome,
  toDispatchExecutionOutcome,
  toStockWriteOutcome,
  type AutoReshipItemOutcomeValue,
  type AutoReshipOutcomeValue,
} from "../ego/bookingOutcome.ts";
import type {
  BrowserRecoveryResult,
  CancelPickupExecutionResult,
  DeltaProbeOptions,
  DirectFetchEndpointKind,
  EgoBrowserTransport,
  OnlinePostDomProbeResult,
  PassiveCaptureResult,
} from "../egoDriver.ts";
import { chunkArray, errMsg, isRecord } from "../fsUtils.ts";
import { assertCapturedResponseHealthy } from "../ego/responseGuard.ts";
import { failedOutcome, okOutcome, unknownOutcome, type Outcome } from "../outcome.ts";
import {
  mergeDoudianAddressBookResponses,
  mergeDoudianAftersaleResponses,
  mergeDoudianOrderResponses,
  mergeDoudianParcelResponses,
  mergeDoudianProductResponses,
  mergeDoudianShippingBillResponses,
  parseDoudianPreviewOnlineJson,
  type ParsedAftersaleRow,
  type ParsedDoudianAddressBook,
  type ParsedDoudianProduct,
  type ParsedDoudianSkuPreview,
} from "../jsonParsers.ts";
import { formatDoudianRiskError, rethrowIfDoudianRiskError } from "../rules/doudianRiskRules.ts";
import { DEFAULT_FALLBACK_CARRIER, DEFAULT_MAX_FREIGHT_FEN, DEFAULT_PRIMARY_CARRIER } from "../rules/shipDefaults.ts";
import {
  deriveDispatchCheckpointKey,
  findPendingDispatchCheckpoint,
  hasSubmittingDispatchCheckpoint,
  removeDispatchCheckpoint,
  upsertDispatchCheckpoint,
  type DispatchWalStuckEntry,
  type SyncCursorsState,
} from "../stateStore.ts";
import { runWeaverAddressSyncWriter } from "../writers/addressPrefillWriter.ts";
import { runDispatchWaveWriter, type WorkstationDispatchWaveOptions } from "../writers/dispatchWriter.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import {
  collectPendingReshipWalEntries,
  extractFailedLogisticsImportIds,
  reconcilePendingDispatchWalCore,
  reconcileWalAfterParcelsImport,
  type DouyinLogisticsImportResponse,
} from "./dispatchWalReconciler.ts";
import { decideAutoReshipPostBookOutcome, decideAutoReshipPostCancelStep, decideAutoReshipPreCancelGate } from "../kernel/dispatchReship.kernel.ts";

export interface WorkstationCloudClient {
  invoke<T = unknown, A extends string = string>(action: A & (string extends A ? unknown : SharedCloudActionName), payload?: Record<string, unknown>): Promise<T>;
}

export interface EgoCdpDriverOptions {
  transport: EgoBrowserTransport;
  cloud?: WorkstationCloudClient;
  locators?: DoudianLocatorsConfig;
  doudianShopId?: string;
  primaryCarrier?: string;
  fallbackCarrier?: string;
  maxFreightFen?: number;
  getLiveConfig?: () => {
    doudianShopId?: string;
    primaryCarrier?: string;
    fallbackCarrier?: string;
    maxFreightFen?: number;
    onlinePostDirectRpc?: boolean;
  };
  healerUrl?: string;
  healerApiKey?: string;
  overridePath?: string;
  initialLearnedProductIds?: Record<string, string>;
  onLearnedProductIds?: (map: Record<string, string>) => void;
  initialSyncCursors?: SyncCursorsState;
  onSyncCursors?: (next: SyncCursorsState) => void;
  waybillRetryDelaysMs?: readonly number[];
  dispatchCheckpointPath?: string | null;
  shouldAbort?: () => boolean;
  previewPacingMs?: number;
  maxBlindPreviewProbes?: number;
  nowFn?: () => number;
  browserSession?: BrowserSession;
}

export interface ReadonlyAuditSummary {
  products: ParsedDoudianProduct[];
  ordersCount: number;
  aftersalesCount: number;
  skippedClosedAftersales: number;
  unrecognizedAftersales: number;
  parcelsCount: number;
  pickupScheduledOnlyCount: number;
  pickedUpCount: number;
  signedCount: number;
  anomaliesCount: number;
  addressBook: ParsedDoudianAddressBook;
  billsCount: number;
  authRedirectedPages: string[];
  captchaPages: string[];
}

const DIRECT_FETCH_KEYS = new Set<DirectFetchEndpointKind>(["goodsList", "orderList", "aftersaleList", "parcelCenter", "addressList", "shippingBill"]);

function isRiskOrAuthFault(err: unknown): boolean {
  const fc = classifyWorkstationFault(err).code;
  return fc === "DOUDIAN_AUTH_EXPIRED" || fc === "CLOUD_AUTH_EXPIRED" || fc === "DOUDIAN_RISK_CHALLENGE" || fc === "DOUDIAN_RATE_LIMITED" || Boolean(formatDoudianRiskError(errMsg(err)));
}

function assertCaptureHealthy(cap: PassiveCaptureResult, label: string): void {
  if (cap.authRedirected) throw new Error(`AUTH_EXPIRED: 抖店「${label}」登录已失效（${cap.finalUrl}），请在 ego lite 中重新扫码登录`);
  if (cap.captchaDetected) throw new Error(`CAPTCHA_REQUIRED: 抖店「${label}」弹出安全验证，请人工处理后重试`);
}

export function isActiveHighRiskMakingCard(card: OrderFulfillmentCard | undefined): boolean {
  if (!card?.found || !card.isMakingOrPast) return false;
  const st = String(card.packageStatus ?? "");
  const shipSt = String(card.shipmentStatus ?? "");
  if (st === "refunded" || st === "quality_refunded" || st === "returned") return false;
  if (st === "cancelled_made" && (!shipSt || shipSt === "cancelled")) return false;
  return true;
}

export async function batchLookupFulfillmentCards(
  cloud: WorkstationCloudClient,
  externalOrderIds: readonly string[],
  shouldAbort?: () => boolean,
): Promise<Map<string, OrderFulfillmentCard>> {
  const uniqueIds = [...new Set(externalOrderIds.map((s) => String(s ?? "").trim()).filter(Boolean))];
  const cards = new Map<string, OrderFulfillmentCard>();
  for (const chunk of chunkArray(uniqueIds, 200)) {
    if (shouldAbort?.()) throw new Error("紧急急停已触发，退单碰撞检查已中止");
    try {
      const res = await cloud.invoke<{ cards?: Record<string, OrderFulfillmentCard> }>("admin.batchLookupOrderFulfillmentCards", { externalOrderIds: chunk });
      if (isRecord(res?.cards)) {
        for (const [oid, card] of Object.entries(res.cards)) if (card) cards.set(oid, card as OrderFulfillmentCard);
        continue;
      }
    } catch {}
    for (const oid of chunk) {
      if (shouldAbort?.()) throw new Error("紧急急停已触发，退单碰撞检查已中止");
      try {
        const card = await cloud.invoke<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", { externalOrderId: oid });
        if (card) cards.set(oid, card);
      } catch (singleErr) {
        throw new Error(`退单履约状态查询失败：${errMsg(singleErr)}`);
      }
    }
  }
  return cards;
}

function isSkuLocked(skuLockInfos: Record<string, unknown>, skuId: string): boolean {
  const raw = skuLockInfos[skuId];
  if (!raw) return false;
  if (Array.isArray(raw)) return raw.length > 0;
  if (isRecord(raw)) {
    if (raw.is_lock === false || raw.locked === false) return false;
    if (typeof raw.lock_num === "number" && raw.lock_num === 0 && !raw.lock_type && !raw.reason) return false;
    return Object.keys(raw).length > 0;
  }
  return Boolean(raw);
}

function assertMatchedJson(
  cap: PassiveCaptureResult,
  urlPart: string,
  label: string,
  noun: string,
  failMsg: string,
): PassiveCaptureResult["responses"] {
  const matched = cap.responses.filter((r) => r.url.includes(urlPart));
  if (matched.length === 0) throw new Error(`${label}未捕获到有效的${noun}列表 JSON 响应（可能超时或页面未加载），${failMsg}`);
  for (const r of matched) {
    assertCapturedResponseHealthy(r, label, noun, failMsg);
  }
  return matched;
}

function sameCategoryCounts(a?: Record<string, number>, b?: Record<string, number>): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length === 0 && keysB.length === 0) return true;
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a![k] === b![k]);
}

function isFirstPageUrl(url: string): boolean {
  try {
    const parsed = new URL(url, "https://fxg.jinritemai.com");
    const page = parsed.searchParams.get("page") ?? parsed.searchParams.get("page_no") ?? parsed.searchParams.get("pageNo");
    return page === "1" || page === "0";
  } catch {
    return /[?&](?:page|page_no|pageNo)=[01](?:&|$)/.test(url);
  }
}

function isolateRefundedDispatchGroups(
  groups: readonly DoudianDispatchGroupItem[],
  refundedSet: ReadonlySet<string>,
  opts?: { onlyEligibleNow?: boolean; nowMs?: number },
): { groups: DoudianDispatchGroupItem[]; isolatedDetails: NonNullable<DispatchWaveResult["details"]> } {
  if (refundedSet.size === 0) return { groups: [...groups], isolatedDetails: [] };
  const nowMs = opts?.nowMs ?? Date.now();
  const isRefundedId = (id: string): boolean => {
    const clean = id.trim();
    return Boolean(clean) && (refundedSet.has(clean) || refundedSet.has(stripSyntheticChildSuffix(clean)));
  };
  const kept: DoudianDispatchGroupItem[] = [];
  const isolatedDetails: NonNullable<DispatchWaveResult["details"]> = [];
  for (const g of groups) {
    if (g.blockedReason) { kept.push(g); continue; }
    const pkgs = g.packages ?? [];
    if (pkgs.length > 0) {
      const healthyPkgs = pkgs.filter((p) =>
        !p.externalOrderIds.some(isRefundedId) && !(p.parentExternalOrderIds ?? []).some(isRefundedId),
      );
      if (healthyPkgs.length === pkgs.length) {
        const rawOids = parseGroupOrderIds(g);
        if (!rawOids.some(isRefundedId)) { kept.push(g); continue; }
        const healthyOids = rawOids.filter((id) => !isRefundedId(id));
        isolatedDetails.push({
          weaverId: g.weaverId, weaverNo: g.weaverNo, outcome: "blocked",
          blockKind: "refund_blocked", reason: "发前精准退单核对命中活跃售后，已隔离防发件",
        });
        if (healthyOids.length > 0) {
          kept.push({ ...g, commaOrderIds: healthyOids.join(","), unscheduledCommaOrderIds: healthyOids.join(",") });
        }
        continue;
      }
      isolatedDetails.push({
        weaverId: g.weaverId, weaverNo: g.weaverNo, outcome: "blocked",
        blockKind: "refund_blocked", reason: "发前精准退单核对命中活跃售后，已隔离防发件",
      });
      if (healthyPkgs.length === 0) continue;
      const healthyAllIds = [...new Set(healthyPkgs.flatMap((p) => p.externalOrderIds))];
      const healthyUnscheduled = healthyPkgs.filter((p) =>
        !(p.shipmentStatus === "pickup_scheduled" || Boolean(p.trackingNo)) &&
        !(opts?.onlyEligibleNow && typeof p.dispatchEligibleAt === "number" && p.dispatchEligibleAt > nowMs),
      );
      const healthyUnschedIds = [...new Set(healthyUnscheduled.flatMap((p) => p.externalOrderIds))];
      if (healthyUnschedIds.length === 0) continue;
      kept.push({
        ...g,
        packageCount: healthyPkgs.length,
        unscheduledPackageCount: healthyUnscheduled.length,
        commaOrderIds: healthyAllIds.join(","),
        unscheduledCommaOrderIds: healthyUnschedIds.join(","),
        packages: healthyPkgs,
      });
      continue;
    }
    const rawOids = parseGroupOrderIds(g);
    const healthyOids = rawOids.filter((id) => !isRefundedId(id));
    if (healthyOids.length === rawOids.length) { kept.push(g); continue; }
    isolatedDetails.push({
      weaverId: g.weaverId, weaverNo: g.weaverNo, outcome: "blocked",
      blockKind: "refund_blocked", reason: "发前精准退单核对命中活跃售后，已隔离防发件",
    });
    if (healthyOids.length > 0) {
      kept.push({ ...g, commaOrderIds: healthyOids.join(","), unscheduledCommaOrderIds: healthyOids.join(",") });
    }
  }
  return { groups: kept, isolatedDetails };
}

export function assertValidOrderCapture(orderCap: PassiveCaptureResult, label: string): PassiveCaptureResult["responses"] {
  assertCaptureHealthy(orderCap, label);
  const failMsg = "按 Fail-Closed 中止防漏抓待发单";
  const matched = assertMatchedJson(orderCap, DOUDIAN_API_ENDPOINTS.orderSearchList, label, "订单", failMsg);
  let maxTotal = 0;
  const seenOrderKeys = new Set<string>();
  for (const r of matched) {
    const body = r.body as Record<string, unknown>;
    const rawItems = Array.isArray(body.data) ? body.data : isRecord(body.data) && Array.isArray(body.data.list) ? body.data.list : null;
    if (!rawItems) {
      throw new Error(`${label}订单接口响应缺少 data/list 列表字段，${failMsg}`);
    }
    for (const item of rawItems) {
      const rec = isRecord(item) ? item : {};
      const oid = String(rec.sku_order_id ?? rec.order_id ?? rec.shop_order_id ?? rec.id ?? "").trim();
      seenOrderKeys.add(oid || JSON.stringify(item));
    }
    const t = Number((isRecord(body.data) ? (body.data.total ?? body.data.count) : undefined) ?? body.total ?? body.count ?? 0);
    if (Number.isFinite(t) && t > maxTotal) maxTotal = t;
  }
  const uniqueOrderCount = seenOrderKeys.size;
  const cleanWatermark = orderCap.stopReason === "watermark_reached" && !orderCap.truncated;
  const jitterVerifiedTotal = !orderCap.truncated && orderCap.stopReason === "completed" && typeof orderCap.totalReported === "number" && orderCap.totalReported > 0 && orderCap.totalReported < maxTotal && uniqueOrderCount >= orderCap.totalReported ? orderCap.totalReported : maxTotal;
  if (orderCap.truncated || (!cleanWatermark && jitterVerifiedTotal > 0 && uniqueOrderCount < jitterVerifiedTotal)) {
    throw new Error(`${label}订单分页采集不完整（已读 ${uniqueOrderCount} / 总计 ${jitterVerifiedTotal || "?"}，${orderCap.truncated ? "分页已截断(truncated)" : "分页未满页"}），${failMsg}（建议切定时导出 CSV 模式）`);
  }
  return matched;
}

export function assertValidAftersaleCapture(afterCap: PassiveCaptureResult, label: string): PassiveCaptureResult["responses"] {
  const failMsg = "按 Fail-Closed 中止防漏拦退单";
  const matched = assertMatchedJson(afterCap, DOUDIAN_API_ENDPOINTS.aftersaleList, label, "售后", failMsg);
  let maxTotal = 0, sumFirstPageTotals = 0, firstPageCount = 0;
  const seenAftersaleKeys = new Set<string>();
  for (const r of matched) {
    const body = r.body as Record<string, unknown>;
    const data = isRecord(body.data) ? body.data : body;
    const rawItems = Array.isArray(data.items) ? data.items : Array.isArray(data.list) ? data.list : Array.isArray(body.data) ? body.data : null;
    if (!rawItems) throw new Error(`${label}售后接口响应缺少 items/list 列表字段，${failMsg}`);
    for (const item of rawItems) {
      const rec = isRecord(item) ? item : {};
      const afInfo = isRecord(rec.after_sale_info) ? rec.after_sale_info : isRecord(rec.aftersale_info) ? rec.aftersale_info : {};
      const aid = String(
        afInfo.after_sale_id ?? afInfo.aftersale_id ?? rec.after_sale_id ?? rec.aftersale_id ?? rec.id ?? rec.related_id ?? rec.sku_order_id ?? rec.order_id ?? "",
      ).trim();
      seenAftersaleKeys.add(aid || JSON.stringify(item));
    }
    const t = Number(data.total ?? data.count ?? body.total ?? body.count ?? 0);
    const validT = Number.isFinite(t) && t > 0 ? t : 0;
    if (validT > maxTotal) maxTotal = validT;
    if (isFirstPageUrl(r.url) && validT > 0) {
      firstPageCount++;
      sumFirstPageTotals += validT;
    }
  }
  const uniqueAftersaleCount = seenAftersaleKeys.size;
  const reportedTotal = typeof afterCap.totalReported === "number" && Number.isFinite(afterCap.totalReported) ? afterCap.totalReported : 0;
  const expectedTotal = Math.max(maxTotal, reportedTotal, firstPageCount > 1 ? sumFirstPageTotals : 0);
  const cleanWatermark = afterCap.stopReason === "watermark_reached" && !afterCap.truncated;
  if (afterCap.truncated || (!cleanWatermark && expectedTotal > 0 && uniqueAftersaleCount < expectedTotal)) {
    const csvHint = afterCap.overflowSuggestedCsv || expectedTotal > 800 ? "（单量超页面直抓阈值，建议切定时导出 CSV 模式）" : "";
    throw new Error(`${label}售后分页采集不完整（已读 ${uniqueAftersaleCount} / 总计 ${expectedTotal || "?"}，truncated=${Boolean(afterCap.truncated)}），${failMsg}${csvHint}`);
  }
  return matched;
}

export class DoudianEgoCdpDriver implements SalesChannelPort {
  readonly driverKind = "ego_cdp" as const;
  private readonly opts: EgoCdpDriverOptions;
  private readonly browserSession: BrowserSession;
  private locators: DoudianLocatorsConfig;
  private locatorsOverrideMtimeMs: number | null = null;
  private readonly learnedProductIdBySku = new Map<string, string>();
  private readonly unmatchedSkuUntil = new Map<string, number>();
  private syncCursors: SyncCursorsState;
  private completedInitialAftersalePull = false;
  private shouldAbortFn?: () => boolean;

  constructor(opts: EgoCdpDriverOptions) {
    this.opts = opts;
    this.browserSession = opts.browserSession ?? new BrowserSession({ nowFn: opts.nowFn });
    this.shouldAbortFn = opts.shouldAbort;
    this.locatorsOverrideMtimeMs = opts.overridePath ? this.readOverrideMtimeMs() : null;
    this.locators = this.buildEffectiveLocators();
    this.syncCursors = { ...(opts.initialSyncCursors ?? {}) };
    for (const [k, v] of Object.entries(opts.initialLearnedProductIds ?? {})) {
      const sku = k.trim().toUpperCase(), pid = String(v ?? "").trim();
      if (sku && pid) this.learnedProductIdBySku.set(sku, pid);
    }
  }
  getBrowserSession(): BrowserSession { return this.browserSession; }

  private async withBrowserLock<T>(
    opName: string,
    providedToken: BrowserLockToken | undefined,
    fn: (lockToken: BrowserLockToken) => Promise<T>,
  ): Promise<T> {
    if (providedToken) {
      this.browserSession.assertOwnedLockToken(providedToken, opName);
      return fn(providedToken);
    }
    return this.browserSession.runExclusive(opName, fn);
  }

  private buildEffectiveLocators(): DoudianLocatorsConfig {
    if (!this.opts.locators) return loadEffectiveLocators(this.opts.overridePath);
    if (!this.opts.overridePath || this.readOverrideMtimeMs() === null) return this.opts.locators;
    const fromOverride = loadEffectiveLocators(this.opts.overridePath);
    const merged = structuredClone(this.opts.locators);
    for (const sec of ["productClone", "stockDrawer", "onlinePost", "addressModal"] as const) {
      Object.assign(merged.writers[sec], fromOverride.writers[sec]);
    }
    return merged;
  }

  private readOverrideMtimeMs(): number | null {
    const p = this.opts.overridePath?.trim();
    if (!p) return null;
    try { return fs.statSync(p).mtimeMs; } catch { return null; }
  }

  getLocators(): DoudianLocatorsConfig {
    if (this.opts.overridePath) {
      const currentMtime = this.readOverrideMtimeMs();
      if (currentMtime !== this.locatorsOverrideMtimeMs) {
        this.locators = this.buildEffectiveLocators();
        this.locatorsOverrideMtimeMs = currentMtime;
      }
    }
    return this.locators;
  }

  setShouldAbort(fn: (() => boolean) | undefined): void { this.shouldAbortFn = fn; }
  getLearnedProductIds(): Record<string, string> { return Object.fromEntries(this.learnedProductIdBySku.entries()); }
  private getCurrentShopId(): string | undefined { return this.opts.getLiveConfig?.()?.doudianShopId?.trim() || this.opts.doudianShopId?.trim() || undefined; }

  private getDispatchConfig() {
    const live = this.opts.getLiveConfig?.();
    return {
      doudianShopId: this.getCurrentShopId(),
      primaryCarrier: live?.primaryCarrier ?? this.opts.primaryCarrier ?? DEFAULT_PRIMARY_CARRIER,
      fallbackCarrier: live?.fallbackCarrier ?? this.opts.fallbackCarrier ?? DEFAULT_FALLBACK_CARRIER,
      maxFreightFen: live?.maxFreightFen ?? this.opts.maxFreightFen ?? DEFAULT_MAX_FREIGHT_FEN,
      onlinePostDirectRpc: live?.onlinePostDirectRpc ?? true,
    };
  }

  hasPendingDispatchCheckpoint(): boolean {
    return hasSubmittingDispatchCheckpoint(this.opts.dispatchCheckpointPath);
  }

  private async rememberSkuProductIds(map?: Record<string, string>): Promise<void> {
    if (!map) return;
    const candidates: Array<{ skuCode: string; doudianProductId: string }> = [];
    const seen = new Set<string>();
    for (const [k, v] of Object.entries(map)) {
      const sku = k.trim().toUpperCase(), pid = String(v ?? "").trim();
      if (sku && pid && this.learnedProductIdBySku.get(sku) !== pid && !seen.has(sku)) {
        seen.add(sku);
        candidates.push({ skuCode: sku, doudianProductId: pid });
      }
    }
    if (candidates.length === 0) return;
    let changed = false;
    if (this.opts.cloud) {
      for (const item of candidates) {
        try {
          await this.opts.cloud.invoke("admin.bindStyleDoudianProduct", item);
          this.learnedProductIdBySku.set(item.skuCode, item.doudianProductId);
          changed = true;
        } catch (err) {
          if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") {
            if (changed) this.opts.onLearnedProductIds?.(this.getLearnedProductIds());
            throw err;
          }
        }
      }
    } else {
      for (const item of candidates) {
        this.learnedProductIdBySku.set(item.skuCode, item.doudianProductId);
        changed = true;
      }
    }
    if (changed) this.opts.onLearnedProductIds?.(this.getLearnedProductIds());
  }

  getSyncCursors(): SyncCursorsState {
    return { ...this.syncCursors };
  }

  setSyncCursors(next?: SyncCursorsState): void {
    this.syncCursors = { ...(next ?? {}) };
    this.completedInitialAftersalePull = false;
  }

  private updateSyncCursors(patch: SyncCursorsState): void {
    const next: SyncCursorsState = { ...this.syncCursors };
    for (const k of ["aftersaleWatermarkSec", "parcelWatermarkSec", "shippingBillWatermarkSec"] as const) {
      if (patch[k] && patch[k]! > (next[k] ?? 0)) next[k] = patch[k];
    }
    this.syncCursors = next;
    this.opts.onSyncCursors?.({ ...next });
  }

  private cutoffSec(nowSec: number, lookbackDays: number, watermark?: number): number {
    const floor = nowSec - lookbackDays * 86400;
    return watermark ? Math.max(floor, watermark - 24 * 3600) : floor;
  }

  private async captureEndpoint(
    key: keyof DoudianLocatorsConfig["passiveJsonEndpoints"],
    label: string,
    opts: {
      paginate?: boolean; maxPages?: number; preferMaxPageSize?: boolean; stopBeforeEpochSec?: number;
      packageState?: string; applyTimeStartSec?: number; searchOrderIds?: readonly string[];
      noAutoRecover?: boolean; skipHealthCheck?: boolean; directFetchKind?: DirectFetchEndpointKind | false;
    } = {},
  ) {
    const ep = this.getLocators().passiveJsonEndpoints[key];
    if (!ep) throw new Error(`未配置抖店旁路采集端点：${String(key)}`);
    const { skipHealthCheck, directFetchKind, ...rest } = opts;
    const df = directFetchKind === false ? undefined : directFetchKind ?? (DIRECT_FETCH_KEYS.has(key as DirectFetchEndpointKind) ? (key as DirectFetchEndpointKind) : undefined);
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl, urlPatterns: ep.urlPatterns, paginate: rest.paginate ?? true, ...rest,
      ...(df ? { directFetchKind: df } : {}),
    });
    if (!skipHealthCheck) assertCaptureHealthy(cap, label);
    return cap;
  }

  async runDeltaProbe(opts?: DeltaProbeOptions): Promise<DoudianDeltaProbeSnapshot | null> { return this.opts.transport.runDeltaProbe?.(opts) ?? null; }
  async drainFrontierEvents(): Promise<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[] }> { return this.opts.transport.drainFrontierEvents?.() ?? { installed: false, wsReadyState: null, events: [] }; }
  async triggerExportReport(params: { reportKind: DoudianExportReportKind; startSec: number; endSec: number; saveDir: string; resumeTaskId?: string; lockToken?: BrowserLockToken }): Promise<DoudianExportTriggerResult> {
    if (!this.opts.transport.triggerExportReport) return { ok: false, reportKind: params.reportKind, status: "failed", reason: "当前传输层未启用抖店导出中心直连能力" };
    return this.withBrowserLock("trigger_export_report", params.lockToken, (lockToken) => this.opts.transport.triggerExportReport!({ ...params, lockToken }));
  }

  async runReadonlySixPageSweep(): Promise<ReadonlyAuditSummary> {
    const authRedirectedPages: string[] = [];
    const captchaPages: string[] = [];
    const cutoff = Math.floor(Date.now() / 1000) - 14 * 86400;
    const specs = [
      ["goodsList", "商品列表", 5, undefined, false],
      ["orderList", "订单列表", 5, undefined, "orderList"],
      ["aftersaleList", "售后列表", 3, cutoff, "aftersaleList"],
      ["parcelCenter", "包裹中心", 3, cutoff, "parcelCenter"],
      ["addressList", "地址库", 10, undefined, false],
      ["shippingBill", "运费账单", 3, cutoff, "shippingBill"],
    ] as const;

    let caps: PassiveCaptureResult[];
    if (this.opts.transport.captureMultiplexedSweep) {
      const s = await this.opts.transport.captureMultiplexedSweep({ lookbackDays: 14, parcelSignedLookbackDays: 21 });
      caps = [s.goods, s.orders, s.aftersales, s.parcels, s.addresses, s.bills];
      caps.forEach((c, i) => {
        if (c.authRedirected) authRedirectedPages.push(specs[i]![1]);
        if (c.captchaDetected) captchaPages.push(specs[i]![1]);
      });
    } else {
      let riskAborted = false;
      caps = [];
      for (const [key, label, maxPages, stopBeforeEpochSec, df] of specs) {
        const ep = this.getLocators().passiveJsonEndpoints[key];
        if (riskAborted || this.shouldAbortFn?.()) {
          caps.push({ pageUrl: ep?.pageUrl ?? "", finalUrl: ep?.pageUrl ?? "", authRedirected: false, captchaDetected: false, responses: [] });
          continue;
        }
        const cap = await this.captureEndpoint(key, label, {
          paginate: true, preferMaxPageSize: true, maxPages, stopBeforeEpochSec, skipHealthCheck: true, directFetchKind: df,
        });
        if (cap.authRedirected) authRedirectedPages.push(label);
        if (cap.captchaDetected) captchaPages.push(label);
        if (cap.authRedirected || cap.captchaDetected) riskAborted = true;
        caps.push(cap);
      }
    }

    const [goodsCap, orderCap, afterCap, parcelCap, addrCap, billCap] = caps as [
      PassiveCaptureResult, PassiveCaptureResult, PassiveCaptureResult, PassiveCaptureResult, PassiveCaptureResult, PassiveCaptureResult,
    ];
    const products = mergeDoudianProductResponses(goodsCap.responses);
    const orderMerged = mergeDoudianOrderResponses(orderCap.responses);
    await this.rememberSkuProductIds(orderMerged.skuProductIds);
    const afterMerged = mergeDoudianAftersaleResponses(afterCap.responses);
    const parcelMerged = mergeDoudianParcelResponses(parcelCap.responses);
    const addressBook = mergeDoudianAddressBookResponses(addrCap.responses);
    const billMerged = mergeDoudianShippingBillResponses(billCap.responses);

    return {
      products, ordersCount: orderMerged.rows.length, aftersalesCount: afterMerged.rows.length,
      skippedClosedAftersales: afterMerged.skippedClosedCount, unrecognizedAftersales: afterMerged.unrecognizedStatusCount,
      parcelsCount: parcelMerged.logisticsRows.length, pickupScheduledOnlyCount: parcelMerged.pickupScheduledOnlyCount,
      pickedUpCount: parcelMerged.pickedUpCount, signedCount: parcelMerged.signedCount,
      anomaliesCount: parcelMerged.anomalyItems.length, addressBook, billsCount: billMerged.bills.length,
      authRedirectedPages, captchaPages,
    };
  }

  async fetchCurrentShelfProducts(): Promise<ParsedDoudianProduct[]> {
    const cap = await this.captureEndpoint("goodsList", "商品列表");
    if (cap.truncated) throw new Error(`商品列表分页采集不完整（truncated，已读 ${cap.pagesCaptured ?? 0} 页），按 Fail-Closed 中止`);
    const matched = assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.productList, "商品列表", "商品", "按 Fail-Closed 中止库存校准");
    for (const r of matched) {
      const body = r.body as Record<string, unknown>;
      if (!Array.isArray(body.data) && !(isRecord(body.data) && Array.isArray(body.data.list))) {
        throw new Error("商品列表商品接口响应缺少 data/list 列表字段，按 Fail-Closed 中止库存校准");
      }
    }
    return mergeDoudianProductResponses(matched);
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec, opts?: { lockToken?: BrowserLockToken }): Promise<DoudianListingResult> {
    return this.withBrowserLock("creating_product", opts?.lockToken, async (lockToken) => {
      const res = await runProductCloneWriter(spec, { transport: this.opts.transport, locators: this.getLocators(), lockToken, healerUrl: this.opts.healerUrl, healerApiKey: this.opts.healerApiKey, overridePath: this.opts.overridePath });
      if (res.productId) {
        const bindMap: Record<string, string> = {};
        if (spec.skuCode) bindMap[spec.skuCode] = res.productId;
        for (const sku of spec.skus ?? []) if (sku.skuCode) bindMap[sku.skuCode] = res.productId;
        if (Object.keys(bindMap).length > 0) await this.rememberSkuProductIds(bindMap);
      }
      return res;
    });
  }

  async syncProductSafeStocks(targets: StockSyncTarget[], opts?: { lockToken?: BrowserLockToken }): Promise<StockSyncResult> {
    return this.withBrowserLock("sync_stock", opts?.lockToken, async (lockToken) => {
    const products = await this.fetchCurrentShelfProducts();
    const embeddedPidBySku = new Map<string, string>();
    for (const p of products) {
      if (p.skuCode) embeddedPidBySku.set(p.skuCode.trim().toUpperCase(), p.productId);
      for (const s of p.skus ?? []) if (s.code) embeddedPidBySku.set(s.code.trim().toUpperCase(), p.productId);
    }
    const enriched = targets.map((t) => {
      if (t.productId) return t;
      const resolved = this.learnedProductIdBySku.get(t.skuCode.trim().toUpperCase()) ?? embeddedPidBySku.get(t.skuCode.trim().toUpperCase());
      return resolved ? { ...t, productId: resolved } : t;
    });

    const fetchPreview = this.opts.transport.fetchProductSkuPreview;
    const execDirect = this.opts.transport.executeDirectStockUpdate;
    if (!fetchPreview || !execDirect) {
      return runStockDrawerSyncWriter(enriched, { transport: this.opts.transport, locators: this.getLocators(), lockToken, currentProducts: products, shouldAbort: this.shouldAbortFn });
    }

    const nowFn = this.opts.nowFn ?? Date.now;
    const nowMs = nowFn();
    for (const [sku, until] of this.unmatchedSkuUntil) if (nowMs >= until) this.unmatchedSkuUntil.delete(sku);
    const pacingMs = Math.max(0, this.opts.previewPacingMs ?? 1200);
    const maxBlindProbes = Math.max(0, Math.floor(this.opts.maxBlindPreviewProbes ?? 3));
    const previewCache = new Map<string, ParsedDoudianSkuPreview | null>();
    const discoveredSkuMap: Record<string, string> = {};
    let previewCalls = 0, blindProbes = 0;

    const loadPreview = async (productId: string): Promise<ParsedDoudianSkuPreview | null> => {
      if (previewCache.has(productId)) return previewCache.get(productId) ?? null;
      if (previewCalls > 0 && pacingMs > 0) {
        await new Promise((r) => setTimeout(r, pacingMs + Math.floor(Math.random() * Math.min(400, pacingMs))));
        if (this.shouldAbortFn?.()) return null;
      }
      previewCalls++;
      const res = await fetchPreview.call(this.opts.transport, productId);
      if (res.authRedirected) throw new Error(`AUTH_EXPIRED: 抖店商品库存预览（${productId}）登录已失效，请在 ego lite 中重新扫码登录`);
      if (res.captchaDetected) throw new Error(`CAPTCHA_REQUIRED: 抖店商品库存预览（${productId}）触发安全验证，请人工处理后重试`);
      const parsed = res.ok && res.body ? parseDoudianPreviewOnlineJson(res.body) : null;
      previewCache.set(productId, parsed);
      for (const s of parsed?.skus ?? []) {
        if (s.code) { const k = s.code.trim().toUpperCase(); discoveredSkuMap[k] = productId; this.unmatchedSkuUntil.delete(k); }
      }
      return parsed;
    };

    let updated = 0, skippedAligned = 0;
    const readbackMismatches: string[] = [];
    const details: StockSyncResult["details"] = [];
    const fallbackTargets: StockSyncTarget[] = [];
    const clampedFallbackBySku = new Map<string, { originalTarget: number; lockStockNum: number; effectiveTarget: number }>();
    const recordMismatch = (skuCode: string, productId: string, previousStock: number, targetStock: number, msg: string) => {
      readbackMismatches.push(`${skuCode}: ${msg}`);
      details.push({ skuCode, productId, previousStock, targetStock, action: "mismatch", message: msg });
    };

    for (const target of enriched) {
      if (this.shouldAbortFn?.()) break;
      const cleanSku = target.skuCode.trim().toUpperCase();
      let productId = target.productId?.trim() || this.learnedProductIdBySku.get(cleanSku) || discoveredSkuMap[cleanSku];
      const negUntil = this.unmatchedSkuUntil.get(cleanSku) ?? 0;
      if (negUntil > 0 && nowMs >= negUntil) this.unmatchedSkuUntil.delete(cleanSku);

      let hitBlindCap = false;
      if (!productId && (target.allowAutoIncrease !== false || target.targetStock === 0) && nowMs >= negUntil) {
        for (const p of products) {
          if (this.shouldAbortFn?.()) break;
          if (previewCache.has(p.productId)) continue;
          if (blindProbes >= maxBlindProbes) { hitBlindCap = true; break; }
          blindProbes++;
          const pv = await loadPreview(p.productId);
          if (pv?.skus.some((s) => s.code.trim().toUpperCase() === cleanSku)) { productId = p.productId; break; }
        }
        if (!productId && !hitBlindCap && !this.shouldAbortFn?.()) this.unmatchedSkuUntil.set(cleanSku, nowFn() + 6 * 60 * 60_000);
      }
      if (this.shouldAbortFn?.()) break;

      if (!productId) {
        if (target.currentShelfStock !== undefined) fallbackTargets.push(target);
        else {
          const msg = hitBlindCap ? `本轮盲查已达防风控上限（${maxBlindProbes} 款），跳过未绑定商家编码 ${target.skuCode}`
            : nowMs < negUntil ? `未绑定商家编码 ${target.skuCode} 处于 6 小时防重复盲查冷却期`
              : `商品列表与 previewOnline 中均未匹配到商家编码 ${target.skuCode}`;
          if (target.targetStock === 0) { readbackMismatches.push(`${target.skuCode}: ${msg}`); details.push({ skuCode: target.skuCode, targetStock: target.targetStock, action: "mismatch", message: msg }); }
          else details.push({ skuCode: target.skuCode, targetStock: target.targetStock, action: "skipped_not_found", message: msg });
        }
        continue;
      }

      const preview = await loadPreview(productId);
      const matchedSku = preview
        ? (preview.skus.find((s) => s.code.trim().toUpperCase() === cleanSku) ??
          (preview.skus.length === 1 && !preview.skus[0]!.code.trim() ? preview.skus[0] : undefined))
        : undefined;
      if (!preview) { fallbackTargets.push({ ...target, productId }); continue; }
      if (!matchedSku) {
        if (preview.skus.every((s) => Boolean(s.code.trim()))) {
          const msg = `商品 ${productId} 的 previewOnline 中未匹配到商家编码 ${target.skuCode}`;
          if (target.targetStock === 0) { readbackMismatches.push(`${target.skuCode}: ${msg}`); details.push({ skuCode: target.skuCode, productId, targetStock: target.targetStock, action: "mismatch", message: msg }); }
          else details.push({ skuCode: target.skuCode, productId, targetStock: target.targetStock, action: "skipped_not_found", message: msg });
        } else {
          fallbackTargets.push({ ...target, productId });
        }
        continue;
      }

      const currentStock = matchedSku.stockNum;
      const need = evaluateStockSyncNeed(currentStock, target.targetStock, target.allowAutoIncrease !== false, 3);
      if (!need.shouldUpdate) {
        skippedAligned++;
        details.push({ skuCode: target.skuCode, productId, previousStock: currentStock, targetStock: target.targetStock, action: "skipped_aligned", message: need.skipMessage });
        continue;
      }
      if (matchedSku.skuType !== 0) { recordMismatch(target.skuCode, productId, currentStock, target.targetStock, `SKU 类型 skuType=${matchedSku.skuType} 非标准可直改库存，已跳过`); continue; }
      if (isSkuLocked(preview.skuLockInfos, matchedSku.skuId)) { recordMismatch(target.skuCode, productId, currentStock, target.targetStock, `SKU ${matchedSku.skuId} 处于活动/营销锁仓状态，禁止直改库存`); continue; }
      let effectiveTarget = target.targetStock;
      if (target.targetStock < matchedSku.lockStockNum) {
        if (currentStock > target.targetStock) {
          effectiveTarget = Math.min(currentStock, Math.max(target.targetStock, matchedSku.lockStockNum));
          if (effectiveTarget >= currentStock) {
            recordMismatch(target.skuCode, productId, currentStock, target.targetStock, `目标库存 ${target.targetStock} 低于在途锁仓数 ${matchedSku.lockStockNum}，当前在架 ${currentStock} 已无法继续下调`);
            continue;
          }
        } else {
          recordMismatch(target.skuCode, productId, currentStock, target.targetStock, `目标库存 ${target.targetStock} 低于在途锁仓数 ${matchedSku.lockStockNum}，禁止修改`);
          continue;
        }
      }

      const upd = await execDirect.call(this.opts.transport, {
        productId, skuId: matchedSku.skuId, skuCode: target.skuCode, specDetailIds: matchedSku.specDetailIds.join(","),
        stepStockNum: matchedSku.stepStockNum, currentStock, targetStock: effectiveTarget, reqToken: preview.reqToken, lockToken,
      });
      rethrowIfDoudianRiskError(upd.error);

      const updOutcome = toStockWriteOutcome(upd, effectiveTarget);
      if (updOutcome.status === "ok" && updOutcome.value.readbackStock === effectiveTarget) {
        updated++;
        previewCache.delete(productId);
        const prev = updOutcome.value.previousStock ?? currentStock;
        if (effectiveTarget > target.targetStock) {
          const clampMsg = `目标库存 ${target.targetStock} 低于在途锁仓数 ${matchedSku.lockStockNum}，已钳位下调 ${prev} -> ${effectiveTarget}（请核对未付款锁仓）`;
          readbackMismatches.push(`${target.skuCode}: ${clampMsg}`);
          details.push({ skuCode: target.skuCode, productId, previousStock: prev, targetStock: effectiveTarget, action: "updated", message: clampMsg });
        } else {
          details.push({
            skuCode: target.skuCode, productId, previousStock: prev, targetStock: effectiveTarget,
            action: "updated", message: `直连免审改库存成功：${prev} -> ${effectiveTarget}`,
          });
        }
      } else if (upd.error && /unsupported|not.?supported|不支持|不可用/i.test(upd.error)) {
        if (effectiveTarget > target.targetStock) {
          clampedFallbackBySku.set(cleanSku, { originalTarget: target.targetStock, lockStockNum: matchedSku.lockStockNum, effectiveTarget });
        }
        fallbackTargets.push({ ...target, currentShelfStock: currentStock, targetStock: effectiveTarget, productId });
      } else {
        recordMismatch(target.skuCode, productId, currentStock, effectiveTarget, upd.error ?? (updOutcome.status !== "ok" ? updOutcome.reason : `读回库存 ${upd.readbackStock ?? "未知"} !== 目标 ${effectiveTarget}`));
      }
    }

    if (Object.keys(discoveredSkuMap).length > 0) await this.rememberSkuProductIds(discoveredSkuMap);
    if (fallbackTargets.length > 0 && !this.shouldAbortFn?.()) {
      const fb = await runStockDrawerSyncWriter(fallbackTargets, { transport: this.opts.transport, locators: this.getLocators(), lockToken, currentProducts: products, shouldAbort: this.shouldAbortFn });
      updated += fb.updated; skippedAligned += fb.skippedAligned;
      readbackMismatches.push(...fb.readbackMismatches);
      for (const d of fb.details) {
        const clamp = d.action === "updated" ? clampedFallbackBySku.get(d.skuCode.trim().toUpperCase()) : undefined;
        if (clamp) {
          const prev = d.previousStock ?? clamp.effectiveTarget;
          const clampMsg = `目标库存 ${clamp.originalTarget} 低于在途锁仓数 ${clamp.lockStockNum}，抽屉兜底已钳位下调 ${prev} -> ${clamp.effectiveTarget}（请核对未付款锁仓）`;
          readbackMismatches.push(`${d.skuCode}: ${clampMsg}`);
          details.push({ ...d, message: clampMsg });
        } else {
          details.push(d);
        }
      }
    }
    return { driver: "ego_cdp", updated, skippedAligned, readbackMismatches, details };
    });
  }

  async pullOrdersAndAftersales(opts?: {
    forceFull?: boolean;
    skipPrePullWalReconcile?: boolean;
    priorDeltaProbe?: DoudianDeltaProbeSnapshot;
    onDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
    onSyncedDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
  }): Promise<OrdersPullResult> {
    if (!opts?.skipPrePullWalReconcile && this.hasPendingDispatchCheckpoint()) await this.reconcilePendingDispatchWal(false);
    const startedAt = Date.now(), nowSec = Math.floor(Date.now() / 1000);
    let skipOrderList = false;
    let currentProbe: DoudianDeltaProbeSnapshot | undefined;

    if (!opts?.forceFull && this.opts.transport.runDeltaProbe) {
      const probe = await this.opts.transport.runDeltaProbe();
      currentProbe = probe;
      opts?.onDeltaProbe?.(probe);
      if (probe.authRedirected) throw new Error("AUTH_EXPIRED: 抖店轻探针检测到登录已失效，请在 ego lite 中重新扫码登录");
      if (probe.captchaDetected) throw new Error("CAPTCHA_REQUIRED: 抖店轻探针检测到安全验证，请人工处理后重试");
      if (opts?.priorDeltaProbe?.ok) {
        const unchanged =
          probe.ok && probe.stockUpOrders === 0 && probe.aftersaleWaitAuditCount === 0 &&
          probe.aftersaleWaitAuditCount === opts.priorDeltaProbe.aftersaleWaitAuditCount &&
          sameCategoryCounts(probe.aftersaleCategoryCounts, opts.priorDeltaProbe.aftersaleCategoryCounts) &&
          probe.aftersalePlatformAutoCount === opts.priorDeltaProbe.aftersalePlatformAutoCount &&
          probe.aftersaleAggregateTotal === opts.priorDeltaProbe.aftersaleAggregateTotal &&
          probe.aftersaleListTotal === opts.priorDeltaProbe.aftersaleListTotal &&
          probe.latestAftersaleId === opts.priorDeltaProbe.latestAftersaleId &&
          Boolean(this.syncCursors.aftersaleWatermarkSec || this.completedInitialAftersalePull);
        if (unchanged) {
          opts?.onSyncedDeltaProbe?.(probe);
          return {
            driver: "ego_cdp", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [],
            captureMetrics: {
              orderPagesCaptured: 0, orderCaptureMethod: "delta_skipped", aftersalePagesCaptured: 0, aftersaleCaptureMethod: "delta_skipped",
              aftersaleWatermarkSec: this.syncCursors.aftersaleWatermarkSec, deltaProbeShortCircuited: true, durationMs: Math.max(0, Date.now() - startedAt),
            },
          };
        }
        if (probe.ok && probe.stockUpOrders === 0) skipOrderList = true;
      }
    }

    let orderCap: PassiveCaptureResult | undefined;
    let orderRows: ReturnType<typeof mergeDoudianOrderResponses>["rows"] = [];
    let skippedMissingSkuCount = 0;
    let missingSkuOrderIds: string[] = [];
    let skippedMissingChildIdCount = 0;
    let missingChildIdOrderIds: string[] = [];
    let skippedInvalidFieldCount = 0;
    let invalidFieldOrderIds: string[] = [];
    if (!skipOrderList) {
      orderCap = await this.captureEndpoint("orderList", "订单列表", { paginate: true, maxPages: 50, preferMaxPageSize: true });
      const merged = mergeDoudianOrderResponses(assertValidOrderCapture(orderCap, "抓单拦退"));
      skippedMissingSkuCount = merged.skippedMissingSkuCount;
      missingSkuOrderIds = merged.missingSkuOrderIds ?? [];
      skippedMissingChildIdCount = merged.skippedMissingChildIdCount ?? 0;
      missingChildIdOrderIds = merged.missingChildIdOrderIds ?? [];
      skippedInvalidFieldCount = merged.skippedInvalidFieldCount ?? 0;
      invalidFieldOrderIds = merged.invalidFieldOrderIds ?? [];
      await this.rememberSkuProductIds(merged.skuProductIds);
      const poisonSet = new Set([...missingSkuOrderIds, ...missingChildIdOrderIds, ...invalidFieldOrderIds]);
      orderRows = merged.rows.filter((r) => !poisonSet.has(r.externalOrderId) && !(r.parentExternalOrderId && poisonSet.has(r.parentExternalOrderId)));
    }

    const afterStart30dSec = nowSec - 30 * 86400;
    const afterCap = await this.captureEndpoint("aftersaleList", "售后列表", {
      paginate: true, maxPages: 30, preferMaxPageSize: true, stopBeforeEpochSec: afterStart30dSec, applyTimeStartSec: afterStart30dSec,
    });
    const afterMerged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(afterCap, "抓单拦退"));
    if (afterMerged.unrecognizedStatusCount > 0) {
      throw new Error(`售后 JSON 含 ${afterMerged.unrecognizedStatusCount} 条未识别状态，按 Fail-Closed 中止自动入库防漏拦退单`);
    }

    const refundRows = afterMerged.rows;
    const highRiskMakingRefunds: string[] = [];
    const highRiskMakingRefundCards: Record<string, OrderFulfillmentCard> = {};
    let committedSummary: OrdersPullResult["committedSummary"];

    const hasOrderPoison = skippedMissingSkuCount > 0 || skippedMissingChildIdCount > 0 || skippedInvalidFieldCount > 0;
    if (this.opts.cloud) {
      if (refundRows.length > 0) {
        const lookupIds = [...new Set(refundRows.flatMap((rr) => [rr.externalOrderId, rr.parentExternalOrderId].filter((id): id is string => Boolean(id?.trim()))))];
        const cardMap = await batchLookupFulfillmentCards(this.opts.cloud, lookupIds, this.shouldAbortFn);
        for (const rr of refundRows) {
          const card = resolveRefundFulfillmentCard(cardMap, rr.externalOrderId, rr.parentExternalOrderId);
          if (isActiveHighRiskMakingCard(card)) {
            if (!highRiskMakingRefunds.includes(rr.externalOrderId)) highRiskMakingRefunds.push(rr.externalOrderId);
            highRiskMakingRefundCards[rr.externalOrderId] = card!;
          }
        }
      }
      committedSummary = await commitDouyinBatchToCloud({
        cloud: this.opts.cloud,
        orderRows,
        refundRows,
        closedRefundExternalIds: afterMerged.closedOrderIds ?? [],
        closedRefundEntries: afterMerged.closedEntries ?? [],
        doudianShopId: this.getCurrentShopId(),
        chunkSize: 250,
        closedChunkSize: 500,
        autoDispatchNow: !hasOrderPoison || orderRows.length > 0,
        skipWhenAllEmpty: hasOrderPoison,
      });
    }

    const nextWm = afterCap.newestItemEpochSec;
    if (nextWm) this.updateSyncCursors({ aftersaleWatermarkSec: nextWm });
    const isolatedOrderIds = [...new Set([...missingChildIdOrderIds, ...invalidFieldOrderIds])];
    this.completedInitialAftersalePull = true;
    if (currentProbe?.ok) opts?.onSyncedDeltaProbe?.(currentProbe);

    const evalOv = (ep: "orderList" | "aftersaleList", cap: PassiveCaptureResult | undefined, count: number, maxPages: number) =>
      evaluatePageCaptureOverflow({
        endpoint: ep, totalReported: cap?.totalReported ?? count, capturedCount: count,
        pageSizeObserved: cap?.pageSizeObserved, maxPages, truncated: Boolean(cap?.truncated), stopReason: cap?.stopReason,
        softOverflowThreshold: cap?.captureMethod === "direct_fetch" ? 2500 : 800,
      });
    const ovOrd = evalOv("orderList", orderCap, orderRows.length, 50);
    const ovAft = evalOv("aftersaleList", afterCap, refundRows.length, 30);
    const overflowWarning = ovOrd.overflow ? ovOrd : ovAft.overflow ? ovAft : ovOrd.utilizationPct >= ovAft.utilizationPct ? ovOrd : ovAft;

    return {
      driver: "ego_cdp",
      ordersCount: orderRows.length,
      aftersalesCount: refundRows.length,
      skippedClosedAftersales: afterMerged.skippedClosedCount,
      highRiskMakingRefunds,
      ...(missingSkuOrderIds.length > 0 ? { missingSkuOrderIds } : {}),
      ...(isolatedOrderIds.length > 0 ? { isolatedOrderIds } : {}),
      ...(Object.keys(highRiskMakingRefundCards).length > 0 ? { highRiskMakingRefundCards } : {}),
      captureMetrics: {
        orderPagesCaptured: skipOrderList ? 0 : (orderCap?.pagesCaptured ?? 1),
        ...(orderCap?.pageSizeObserved ? { orderPageSize: orderCap.pageSizeObserved } : {}),
        ...(orderCap?.stopReason ? { orderStopReason: orderCap.stopReason } : {}),
        ...(skipOrderList ? { orderCaptureMethod: "delta_skipped" as const } : orderCap?.captureMethod ? { orderCaptureMethod: orderCap.captureMethod } : {}),
        aftersalePagesCaptured: afterCap.pagesCaptured ?? 1,
        ...(afterCap.pageSizeObserved ? { aftersalePageSize: afterCap.pageSizeObserved } : {}),
        ...(afterCap.stopReason ? { aftersaleStopReason: afterCap.stopReason } : {}),
        ...(afterCap.captureMethod ? { aftersaleCaptureMethod: afterCap.captureMethod } : {}),
        ...(this.syncCursors.aftersaleWatermarkSec ? { aftersaleWatermarkSec: this.syncCursors.aftersaleWatermarkSec } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
      },
      overflowWarning,
      ...(committedSummary ? { committedSummary } : {}),
    };
  }

  async reconcilePendingDispatchWal(forceReconcile = false): Promise<void> {
    if (!this.opts.cloud) return;
    await reconcilePendingDispatchWalCore({
      walPath: this.opts.dispatchCheckpointPath, forceReconcile, nowFn: this.opts.nowFn ?? Date.now, cloud: this.opts.cloud,
      captureParcelCenter: (stopBeforeEpochSec) => this.captureEndpoint("parcelCenter", "崩恢复发前包裹对账", { paginate: true, maxPages: 15, preferMaxPageSize: true, stopBeforeEpochSec }),
      assertMatchedParcelJson: (cap) => assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "崩恢复", "包裹对账", "Fail-Closed：禁止清空发件 WAL 检查点，请重试对账"),
    });
  }

  async executeDispatchWave(opts: WorkstationDispatchWaveOptions & { preferDirectRpc?: boolean } = {}): Promise<DispatchWaveResult> {
    if (!this.opts.cloud) throw new Error("执行 5 锁发件前必须连接云端后台接口");
    return this.withBrowserLock("dispatch_wave", opts.lockToken, async (lockToken) => {
    const walPath = this.opts.dispatchCheckpointPath;
    const nowFn = this.opts.nowFn ?? Date.now;
    const nowSec = Math.floor(nowFn() / 1000);

    await this.reconcilePendingDispatchWal(Boolean(opts.reconcileBeforeDispatch));

    const cfg = this.getDispatchConfig();
    const preferDirectRpc = opts.preferDirectRpc ?? cfg.onlinePostDirectRpc;
    const afterStart30dSec = nowSec - 30 * 86400;
    const onlyEligibleNow = !opts.singleWeaverId && !opts.urgentOnly;

    const runFullAftersaleScan = async (): Promise<{
      refundedSet: Set<string>;
      detectedRefundRows: ParsedAftersaleRow[];
      closedOrderIds: string[];
      closedEntries: NonNullable<ReturnType<typeof mergeDoudianAftersaleResponses>["closedEntries"]>;
    }> => {
      const cap = await this.captureEndpoint("aftersaleList", "发前实时退单巡检", {
        paginate: true, maxPages: 30, preferMaxPageSize: true, stopBeforeEpochSec: afterStart30dSec, applyTimeStartSec: afterStart30dSec,
      });
      const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "发前退单巡检"));
      if (merged.unrecognizedStatusCount > 0) throw new Error(`发前退单巡检含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
      if (cap.newestItemEpochSec) this.updateSyncCursors({ aftersaleWatermarkSec: cap.newestItemEpochSec });
      const refundedSet = new Set<string>();
      for (const x of merged.rows) {
        const ext = x.externalOrderId?.trim();
        const parent = x.parentExternalOrderId?.trim();
        if (ext) refundedSet.add(ext);
        if (parent && (!ext || ext === parent || ext.startsWith(`${parent}_`))) refundedSet.add(parent);
      }
      return {
        refundedSet,
        detectedRefundRows: merged.rows,
        closedOrderIds: merged.closedOrderIds ?? [],
        closedEntries: merged.closedEntries ?? [],
      };
    };
    const fetchQueue = () =>
      this.opts.cloud!.invoke<{ groups: DoudianDispatchGroupItem[] }>("admin.listDoudianDispatchQueue", {
        ...(cfg.doudianShopId ? { doudianShopId: cfg.doudianShopId } : {}),
        onlyEligibleNow,
      });

    let queueRes: { groups: DoudianDispatchGroupItem[] };
    let liveRefundedOrderIds: string[];
    let isolatedRefundDetails: NonNullable<DispatchWaveResult["details"]> = [];
    let groupsForWave: DoudianDispatchGroupItem[];
    const allowPreDropRefunded = opts.mode !== "assist_fill" && !opts.dryRunReset;
    const recordCloudDroppedRefunded = (
      before: readonly DoudianDispatchGroupItem[],
      after: readonly DoudianDispatchGroupItem[],
      refundedSet: ReadonlySet<string>,
    ): NonNullable<DispatchWaveResult["details"]> => {
      if (refundedSet.size === 0 || before.length === 0) return [];
      const afterOrderIdsByWeaver = new Map<string, Set<string>>();
      for (const g of after) afterOrderIdsByWeaver.set(g.weaverId, new Set(parseGroupOrderIds(g)));
      const dropped: NonNullable<DispatchWaveResult["details"]> = [];
      for (const g of before) {
        if (g.blockedReason) continue;
        const beforeOids = parseGroupOrderIds(g);
        const afterSet = afterOrderIdsByWeaver.get(g.weaverId);
        const lostAny = beforeOids.some((oid) => !afterSet?.has(oid));
        if (lostAny) {
          dropped.push({
            weaverId: g.weaverId,
            weaverNo: g.weaverNo,
            outcome: "blocked",
            blockKind: "refund_blocked",
            reason: "发前实时退单巡检命中活跃售后，已自动同步冻结防发件",
          });
        }
      }
      return dropped;
    };
    if (typeof this.opts.transport.queryAftersalesByOrderIds === "function") {
      queueRes = await fetchQueue();
      const beforeGroups = filterDispatchGroups(queueRes.groups ?? [], opts, nowFn());
      const queryIds: DoudianOutboundOrderId[] = formatOutboundDoudianOrderIds(
        beforeGroups
          .filter((g) => !g.blockedReason)
          .flatMap((g) => [
            ...parseGroupOrderIds(g, true),
            ...(g.packages ?? []).flatMap((p) => p.parentExternalOrderIds ?? []),
          ]),
      );
      const refundedSet = new Set<string>();
      const detectedRefundByExt = new Map<string, ParsedAftersaleRow>();
      const closedOrderIdSet = new Set<string>();
      const closedEntriesAll: NonNullable<ReturnType<typeof mergeDoudianAftersaleResponses>["closedEntries"]> = [];
      if (queryIds.length > 0) {
        for (const chunk of chunkArray(queryIds, 160)) {
          const cap = await this.opts.transport.queryAftersalesByOrderIds(chunk);
          assertCaptureHealthy(cap, "发前精准退单核对");
          const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "发前精准退单核对"));
          if (merged.unrecognizedStatusCount > 0) throw new Error(`发前精准退单核对含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
          for (const r of merged.rows) {
            const ext = r.externalOrderId?.trim();
            const parent = r.parentExternalOrderId?.trim();
            if (ext) {
              refundedSet.add(ext);
              detectedRefundByExt.set(ext, r);
            }
            if (parent && (!ext || ext === parent || ext.startsWith(`${parent}_`))) refundedSet.add(parent);
          }
          for (const cid of merged.closedOrderIds ?? []) if (cid.trim()) closedOrderIdSet.add(cid.trim());
          for (const ce of merged.closedEntries ?? []) closedEntriesAll.push(ce);
        }
      }
      liveRefundedOrderIds = [...refundedSet];
      const closedOrderIds = [...closedOrderIdSet].filter((id) => !refundedSet.has(id));
      const closedEntries = closedEntriesAll.filter((ce) => !refundedSet.has(ce.externalOrderId));
      if ((detectedRefundByExt.size > 0 || closedOrderIds.length > 0 || closedEntries.length > 0) && this.opts.cloud) {
        await commitDouyinBatchToCloud({
          cloud: this.opts.cloud,
          orderRows: [],
          refundRows: [...detectedRefundByExt.values()],
          closedRefundExternalIds: closedOrderIds,
          closedRefundEntries: closedEntries,
          doudianShopId: cfg.doudianShopId,
          chunkSize: 250,
          closedChunkSize: 500,
          autoDispatchNow: false,
          skipWhenAllEmpty: true,
        });
        queueRes = await fetchQueue();
      }
      const scopedGroups = filterDispatchGroups(queueRes.groups ?? [], opts, nowFn());
      const cloudDropped = detectedRefundByExt.size > 0 ? recordCloudDroppedRefunded(beforeGroups, scopedGroups, refundedSet) : [];
      if (allowPreDropRefunded) {
        const isolated = isolateRefundedDispatchGroups(scopedGroups, refundedSet, { onlyEligibleNow, nowMs: nowFn() });
        groupsForWave = isolated.groups;
        const alreadyIsoWeavers = new Set(isolated.isolatedDetails.map((d) => d.weaverId));
        isolatedRefundDetails = [...isolated.isolatedDetails, ...cloudDropped.filter((d) => !alreadyIsoWeavers.has(d.weaverId))];
      } else {
        groupsForWave = scopedGroups;
        isolatedRefundDetails = cloudDropped;
      }
    } else {
      const fullScan = await runFullAftersaleScan();
      liveRefundedOrderIds = [...fullScan.refundedSet];
      let beforeGroups: DoudianDispatchGroupItem[] = [];
      const hasAftersaleDelta =
        fullScan.detectedRefundRows.length > 0 ||
        fullScan.closedOrderIds.length > 0 ||
        fullScan.closedEntries.length > 0;
      if (hasAftersaleDelta && this.opts.cloud) {
        if (fullScan.detectedRefundRows.length > 0) {
          beforeGroups = filterDispatchGroups((await fetchQueue()).groups ?? [], opts, nowFn());
        }
        await commitDouyinBatchToCloud({
          cloud: this.opts.cloud,
          orderRows: [],
          refundRows: fullScan.detectedRefundRows,
          closedRefundExternalIds: fullScan.closedOrderIds,
          closedRefundEntries: fullScan.closedEntries,
          doudianShopId: cfg.doudianShopId,
          chunkSize: 250,
          closedChunkSize: 500,
          autoDispatchNow: false,
          skipWhenAllEmpty: true,
        });
      }
      queueRes = await fetchQueue();
      const scopedGroups = filterDispatchGroups(queueRes.groups ?? [], opts, nowFn());
      const cloudDropped = fullScan.detectedRefundRows.length > 0 ? recordCloudDroppedRefunded(beforeGroups, scopedGroups, fullScan.refundedSet) : [];
      if (allowPreDropRefunded) {
        const isolated = isolateRefundedDispatchGroups(scopedGroups, fullScan.refundedSet, { onlyEligibleNow, nowMs: nowFn() });
        groupsForWave = isolated.groups;
        const alreadyIsoWeavers = new Set(isolated.isolatedDetails.map((d) => d.weaverId));
        isolatedRefundDetails = [...isolated.isolatedDetails, ...cloudDropped.filter((d) => !alreadyIsoWeavers.has(d.weaverId))];
      } else {
        groupsForWave = scopedGroups;
        isolatedRefundDetails = cloudDropped;
      }
    }

    const dispatchTransport: EgoBrowserTransport = preferDirectRpc
      ? this.opts.transport
      : {
          ...this.opts.transport,
          executeOnlinePostGroup: (params) => this.opts.transport.executeOnlinePostGroup({ ...params, input: { ...params.input, preferDirectRpc: false } }),
        };

    const immediateWaybillByOid = new Map<string, { trackingNo: string; carrierCode?: string }>();
    const failedOrdersByWeaver = new Map<string, Set<string>>();
    const submittedOrdersByWeaver = new Map<string, string[]>();
    const pipelineEnabled = Boolean(this.opts.transport.supportsPipelinedSubmitHook);
    let pendingUpload: Promise<void> | null = null;
    const flushPending = async () => { if (!pendingUpload) return; const p = pendingUpload; pendingUpload = null; await p; };

    const res = await runDispatchWaveWriter(
      {
        transport: dispatchTransport,
        locators: this.getLocators(),
        lockToken,
        groups: groupsForWave,
        liveRefundedOrderIds,
        primaryCarrier: cfg.primaryCarrier,
        fallbackCarrier: cfg.fallbackCarrier,
        maxFreightFen: cfg.maxFreightFen,
        shouldAbort: opts.shouldAbort ?? this.shouldAbortFn,
        onBeforeWeaverSubmit: ({ weaverId, weaverNo, targetOrderIds, parentOrderIdByTarget }) => {
          const checkpointKey = deriveDispatchCheckpointKey({ weaverId, targetOrderIds });
          upsertDispatchCheckpoint(walPath, {
            checkpointKey,
            weaverId, weaverNo, targetOrderIds,
            ...(parentOrderIdByTarget && Object.keys(parentOrderIdByTarget).length > 0 ? { parentOrderIdByTarget } : {}),
            status: "submitting", updatedAt: Date.now(),
          });
        },
        onWeaverNotSubmitted: ({ weaverId, targetOrderIds }) => {
          if (!walPath) return;
          const cpKey = deriveDispatchCheckpointKey({ weaverId, targetOrderIds });
          const existing = findPendingDispatchCheckpoint(walPath, weaverId, { checkpointKey: cpKey, orderIds: targetOrderIds });
          if (existing?.status === "submitting") {
            removeDispatchCheckpoint(
              walPath,
              weaverId,
              existing.checkpointKey ? { checkpointKey: existing.checkpointKey } : { orderIds: existing.targetOrderIds },
            );
          }
        },
        ...(pipelineEnabled ? { onBeforeSubmitClick: flushPending, onWaveFinally: flushPending } : {}),
        onAfterWeaverSubmitted: async ({ weaverId, weaverNo, targetOrderIds, trackingNos, selectedCarrierCode, parentOrderIdByTarget, capturedWaybills, failedOrderIds, warning }) => {
          const origCpKey = deriveDispatchCheckpointKey({ weaverId, targetOrderIds });
          const immediateTracks = [...new Set(trackingNos.map((t) => t.trim()).filter(Boolean))];
          const failedSetRaw = new Set((failedOrderIds ?? []).map((s) => s.trim()).filter(Boolean));
          const nonFailedTargetIds = targetOrderIds.filter((oid) => !failedSetRaw.has(oid.trim()));
          const fallbackCarrier = selectedCarrierCode?.trim() || undefined;
          const exactRows = capturedWaybills?.length
            ? capturedWaybills
                .map((w) => {
                  const extId = w.externalOrderId.trim();
                  const track = w.trackingNo.trim();
                  const mappedParent = parentOrderIdByTarget?.[extId]?.trim();
                  const cCode = w.carrierCode?.trim() || (!inferCarrierCodeFromTrackingNo(track) ? fallbackCarrier : undefined);
                  return {
                    externalOrderId: extId,
                    ...(mappedParent && mappedParent !== extId ? { parentExternalOrderId: mappedParent } : {}),
                    trackingNo: track,
                    ...(cCode ? { carrierCode: cCode } : {}),
                  };
                })
                .filter((w) => w.externalOrderId && w.trackingNo && !failedSetRaw.has(w.externalOrderId))
            : targetOrderIds.length === 1 && nonFailedTargetIds.length === 1 && immediateTracks.length === 1
              ? (() => {
                  const extId = nonFailedTargetIds[0]!;
                  const track = immediateTracks[0]!;
                  const cCode = !inferCarrierCodeFromTrackingNo(track) ? fallbackCarrier : undefined;
                  return [{
                    externalOrderId: extId,
                    ...(parentOrderIdByTarget?.[extId] && parentOrderIdByTarget[extId] !== extId ? { parentExternalOrderId: parentOrderIdByTarget[extId] } : {}),
                    trackingNo: track,
                    ...(cCode ? { carrierCode: cCode } : {}),
                  }];
                })()
              : [];
          const immediateSet = new Set(exactRows.map((r) => r.externalOrderId));
          const failedSet = new Set([...failedSetRaw].filter((id) => !immediateSet.has(id)));
          if (failedSet.size > 0) failedOrdersByWeaver.set(weaverId, failedSet);
          const effectiveTargetOrderIds = targetOrderIds.filter((oid) => !failedSet.has(oid));
          submittedOrdersByWeaver.set(weaverId, effectiveTargetOrderIds);
          if (effectiveTargetOrderIds.length === 0) {
            const pendingCp = walPath
              ? findPendingDispatchCheckpoint(walPath, weaverId, { checkpointKey: origCpKey, orderIds: targetOrderIds })
              : undefined;
            if (walPath && pendingCp) {
              removeDispatchCheckpoint(
                walPath,
                weaverId,
                pendingCp.checkpointKey ? { checkpointKey: pendingCp.checkpointKey } : { orderIds: pendingCp.targetOrderIds },
              );
            }
            return;
          }
          const walTargetIds = effectiveTargetOrderIds;
          const effCpKey = deriveDispatchCheckpointKey({ weaverId, targetOrderIds: walTargetIds });
          if (walPath && effCpKey !== origCpKey) {
            removeDispatchCheckpoint(walPath, weaverId, { checkpointKey: origCpKey });
          }
          const walParentField = parentOrderIdByTarget && Object.keys(parentOrderIdByTarget).length > 0 ? { parentOrderIdByTarget } : {};
          const hasImmediate = exactRows.length > 0 && Boolean(this.opts.cloud);
          const isPartial = Boolean(warning && /部分下单失败/.test(warning)) || failedSet.size > 0;
          const applyUploadRes = (res: DouyinLogisticsImportResponse | undefined) => {
            const parsed = extractFailedLogisticsImportIds(res, exactRows.map((r) => r.externalOrderId));
            const okRows = exactRows.filter((r) => !parsed.failedExternalOrderIds.has(r.externalOrderId));
            for (const r of okRows) {
              immediateWaybillByOid.set(r.externalOrderId, { trackingNo: r.trackingNo, ...(r.carrierCode ? { carrierCode: r.carrierCode } : {}) });
            }
            const okSet = new Set(okRows.map((r) => r.externalOrderId));
            const allConfirmed = !parsed.hasAnyCasConflict && effectiveTargetOrderIds.length > 0 && effectiveTargetOrderIds.every((oid) => okSet.has(oid));
            upsertDispatchCheckpoint(walPath, {
              checkpointKey: effCpKey,
              weaverId, weaverNo, targetOrderIds: walTargetIds, ...walParentField,
              status: allConfirmed ? "submitted" : "pending_waybill_upload",
              trackingNos: immediateTracks, waybills: exactRows, updatedAt: Date.now(),
            });
          };

          if (hasImmediate && pipelineEnabled && !isPartial) {
            await flushPending();
            upsertDispatchCheckpoint(walPath, {
              checkpointKey: effCpKey,
              weaverId, weaverNo, targetOrderIds: walTargetIds, ...walParentField,
              status: "pending_waybill_upload", trackingNos: immediateTracks, waybills: exactRows, updatedAt: Date.now(),
            });
            const task = this.opts.cloud!.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", { rows: exactRows }).then(applyUploadRes);
            task.catch(() => {});
            pendingUpload = task;
            return;
          }
          await flushPending();
          upsertDispatchCheckpoint(walPath, {
            checkpointKey: effCpKey,
            weaverId, weaverNo, targetOrderIds: walTargetIds, ...walParentField,
            status: "pending_waybill_upload",
            trackingNos: immediateTracks, ...(exactRows.length > 0 ? { waybills: exactRows } : {}), updatedAt: Date.now(),
          });
          if (hasImmediate) {
            const upRes = await this.opts.cloud!.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", { rows: exactRows });
            applyUploadRes(upRes);
          }
        },
      },
      opts,
    );

    const pendingToDetail = new Map<string, number>();
    const parentByTarget = new Map<string, string>();
    for (const g of groupsForWave) {
      for (const [childId, parentId] of Object.entries(buildParentOrderIdByTarget(g))) {
        parentByTarget.set(childId, parentId);
      }
    }
    const resolveSubmittedOids = (weaverId: string, g: DoudianDispatchGroupItem | undefined): string[] =>
      submittedOrdersByWeaver.get(weaverId) ?? (() => { const oids = g ? parseGroupOrderIds(g) : []; const f = failedOrdersByWeaver.get(weaverId); return f ? oids.filter((oid) => !f.has(oid)) : oids; })();
    const details = res.details ?? [];
    for (let idx = 0; idx < details.length; idx++) {
      const d = details[idx]!;
      if (d.outcome !== "submitted") continue;
      const g = groupsForWave.find((x) => x.weaverId === d.weaverId);
      const effectiveOids = resolveSubmittedOids(d.weaverId, g);
      if (effectiveOids.length === 0 || effectiveOids.every((oid) => immediateWaybillByOid.has(oid))) continue;
      if (!effectiveOids.some((oid) => immediateWaybillByOid.has(oid))) d.trackingNos = [];
      for (const oid of effectiveOids) if (!immediateWaybillByOid.has(oid)) pendingToDetail.set(oid, idx);
    }

    if (pendingToDetail.size > 0) {
      const abortBackfill = opts.shouldAbort ?? this.shouldAbortFn;
      const recoveredRows: Array<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number }> = [];
      for (const delayMs of this.opts.waybillRetryDelaysMs ?? [2500, 4000, 6000]) {
        if (pendingToDetail.size === 0 || abortBackfill?.()) break;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (abortBackfill?.()) break;
        try {
          const cap = await this.captureEndpoint("parcelCenter", "发后运单回补核对", { paginate: true, maxPages: 15, preferMaxPageSize: true, stopBeforeEpochSec: Math.floor(Date.now() / 1000) - 2 * 3600 });
          assertCaptureHealthy(cap, "发后运单回补核对");
          if (cap.truncated) throw new Error("发后运单回补分页采集不完整（truncated）");
          const pkgResps = cap.responses.filter((r) => r.url.includes(DOUDIAN_API_ENDPOINTS.parcelPackageList));
          if (pkgResps.length === 0) continue;
          const validResps = assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "发后运单回补核对", "包裹", "跳过无效响应并重试");
          const merged = mergeDoudianParcelResponses(validResps);
          for (const row of merged.logisticsRows) {
            const track = row.trackingNo?.trim();
            if (!track) continue;
            const rowIds = new Set([row.externalOrderId, row.parentExternalOrderId].filter((id): id is string => Boolean(id)));
            const matchedOids = [...pendingToDetail.keys()].filter((oid) => {
              const mappedParent = parentByTarget.get(oid);
              return rowIds.has(oid) || rowIds.has(stripSyntheticChildSuffix(oid)) || Boolean(mappedParent && rowIds.has(mappedParent));
            });
            for (const matchedOid of matchedOids) {
              const dIdx = pendingToDetail.get(matchedOid)!;
              const mappedParent = parentByTarget.get(matchedOid);
              recoveredRows.push({
                ...row,
                externalOrderId: matchedOid,
                ...(mappedParent && !row.parentExternalOrderId ? { parentExternalOrderId: mappedParent } : {}),
                trackingNo: track,
              });
              const det = details[dIdx]!;
              det.trackingNos = [...new Set([...(det.trackingNos ?? []), track])];
              pendingToDetail.delete(matchedOid);
            }
          }
        } catch (err) {
          if (isRiskOrAuthFault(err)) throw err;
        }
      }
      if (recoveredRows.length > 0) {
        const failedBackfillIds = new Set<string>();
        for (const chunk of chunkArray(recoveredRows, 250)) {
          const r = await this.opts.cloud!.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", { rows: chunk });
          const parsed = extractFailedLogisticsImportIds(r, chunk.map((c) => c.externalOrderId));
          for (const id of parsed.failedExternalOrderIds) failedBackfillIds.add(id);
        }
        const confirmedRecovered = recoveredRows.filter((r) => !failedBackfillIds.has(r.externalOrderId));
        for (const badId of failedBackfillIds) {
          const dIdx = details.findIndex((d) => d.outcome === "submitted" && resolveSubmittedOids(d.weaverId, groupsForWave.find((x) => x.weaverId === d.weaverId)).includes(badId));
          if (dIdx >= 0) pendingToDetail.set(badId, dIdx);
        }
        const recByOid = new Map(confirmedRecovered.map((r) => [r.externalOrderId, { trackingNo: r.trackingNo, ...(r.carrierCode ? { carrierCode: r.carrierCode } : {}) }]));
        for (const d of details) {
          if (d.outcome !== "submitted") continue;
          const g = groupsForWave.find((x) => x.weaverId === d.weaverId);
          const effectiveOids = resolveSubmittedOids(d.weaverId, g);
          if (effectiveOids.length === 0) continue;
          const allRecovered = effectiveOids.every((oid) => immediateWaybillByOid.has(oid) || recByOid.has(oid));
          const anyRecovered = effectiveOids.some((oid) => recByOid.has(oid));
          const effCpKey = deriveDispatchCheckpointKey({ weaverId: d.weaverId, targetOrderIds: effectiveOids });
          const existingCp = walPath
            ? findPendingDispatchCheckpoint(walPath, d.weaverId, { checkpointKey: effCpKey, orderIds: effectiveOids })
            : undefined;
          const cpParentMap = existingCp?.parentOrderIdByTarget ?? (g ? buildParentOrderIdByTarget(g) : undefined);
          const cpParentField = cpParentMap && Object.keys(cpParentMap).length > 0 ? { parentOrderIdByTarget: cpParentMap } : {};
          const mergedWaybillMap = new Map<string, { trackingNo: string; carrierCode?: string }>();
          for (const w of existingCp?.waybills ?? []) {
            if (w.externalOrderId && w.trackingNo) {
              mergedWaybillMap.set(w.externalOrderId, { trackingNo: w.trackingNo, ...(w.carrierCode ? { carrierCode: w.carrierCode } : {}) });
            }
          }
          for (const oid of effectiveOids) {
            const imm = immediateWaybillByOid.get(oid);
            if (imm) mergedWaybillMap.set(oid, imm);
            const rec = recByOid.get(oid);
            if (rec) mergedWaybillMap.set(oid, rec);
          }
          const mergedWaybills = [...mergedWaybillMap.entries()].map(([externalOrderId, v]) => ({
            externalOrderId, trackingNo: v.trackingNo, ...(v.carrierCode ? { carrierCode: v.carrierCode } : {}),
          }));
          const cpKey = existingCp?.checkpointKey ?? effCpKey;
          if (allRecovered) {
            upsertDispatchCheckpoint(walPath, {
              checkpointKey: cpKey,
              weaverId: d.weaverId, weaverNo: g?.weaverNo ?? "", targetOrderIds: effectiveOids, ...cpParentField, status: "submitted",
              trackingNos: d.trackingNos ?? [], ...(mergedWaybills.length > 0 ? { waybills: mergedWaybills } : {}), updatedAt: Date.now(),
            });
          } else if (anyRecovered) {
            upsertDispatchCheckpoint(walPath, {
              checkpointKey: cpKey,
              weaverId: d.weaverId, weaverNo: g?.weaverNo ?? "", targetOrderIds: effectiveOids, ...cpParentField, status: "pending_waybill_upload",
              trackingNos: d.trackingNos ?? [], ...(mergedWaybills.length > 0 ? { waybills: mergedWaybills } : {}), updatedAt: Date.now(),
            });
          }
        }
      }
    }

    const unresolvedWaybillOrderIds = [...pendingToDetail.keys()];
    if (unresolvedWaybillOrderIds.length > 0) {
      res.unresolvedWaybillOrderIds = unresolvedWaybillOrderIds;
    }

    if (isolatedRefundDetails.length > 0) {
      res.blockedExceptions += isolatedRefundDetails.length;
      res.details = [...isolatedRefundDetails, ...details];
    }

    const verifiedTracks = new Set(details.filter((d) => d.outcome === "submitted").flatMap((d) => d.trackingNos ?? []).map((t) => t.trim()).filter(Boolean));
    res.capturedWaybills = verifiedTracks.size;
    return res;
    });
  }

  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    const nowSec = Math.floor(Date.now() / 1000);
    const checkAbort = () => { if (this.shouldAbortFn?.()) throw new Error("ABORTED: 收到停止指令，已中止包裹与运费对账"); };
    checkAbort();
    const parcelStopSec = Math.min(this.cutoffSec(nowSec, 14, this.syncCursors.parcelWatermarkSec), nowSec - 14 * 86400);
    const parcelCap = await this.captureEndpoint("parcelCenter", "包裹中心", { paginate: true, maxPages: 60, preferMaxPageSize: true, stopBeforeEpochSec: parcelStopSec });
    assertCaptureHealthy(parcelCap, "包裹中心");
    const parcelResps = assertMatchedJson(parcelCap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "包裹中心", "包裹", "按 Fail-Closed 中止对账");
    if (parcelCap.truncated) throw new Error("包裹中心分页采集不完整（truncated），按 Fail-Closed 中止对账");
    checkAbort();
    const signedCap = await this.captureEndpoint("parcelCenter", "包裹中心(21天签收)", { paginate: true, maxPages: 60, preferMaxPageSize: true, packageState: "3", stopBeforeEpochSec: nowSec - 21 * 86400 });
    assertCaptureHealthy(signedCap, "包裹中心(21天签收)");
    const signedResps = assertMatchedJson(signedCap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "包裹中心(21天签收)", "已签收包裹", "按 Fail-Closed 中止对账");
    if (signedCap.truncated) throw new Error("包裹中心 21 天签收分页采集不完整（truncated），按 Fail-Closed 中止对账");
    const parcelMerged = mergeDoudianParcelResponses([...parcelResps, ...signedResps]);
    let newlyPickedUp = parcelMerged.pickedUpCount, newlySigned = parcelMerged.signedCount;
    let anomaliesReported = parcelMerged.anomalyItems.length, billsReconciled = 0, billsNotFound = 0;
    let parcelsNotFound = 0, parcelCasConflictCount = 0, billCasConflictCount = 0, billSkippedReversals = 0, billNegativeNetCount = 0;

    if (this.opts.cloud) {
      let sumS = 0, sumSg = 0, sawS = false, sawSg = false, sumAnom = 0, sawAnom = false;
      const failedLogisticsOrderIds = new Set<string>();
      for (const chunk of chunkArray(parcelMerged.logisticsRows, 250)) {
        if (chunk.length === 0) continue;
        const r = await this.opts.cloud.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", { rows: chunk });
        if (typeof r?.shippedUpdated === "number") { sawS = true; sumS += r.shippedUpdated; }
        if (typeof r?.signedUpdated === "number") { sawSg = true; sumSg += r.signedUpdated; }
        const parsed = extractFailedLogisticsImportIds(r, chunk.map((row) => row.externalOrderId));
        parcelsNotFound += parsed.notFoundCount;
        parcelCasConflictCount += parsed.casConflictCount;
        for (const id of parsed.failedExternalOrderIds) failedLogisticsOrderIds.add(id);
      }
      if (sawS) newlyPickedUp = sumS;
      if (sawSg) newlySigned = sumSg;
      await reconcileWalAfterParcelsImport({ walPath: this.opts.dispatchCheckpointPath, logisticsRows: parcelMerged.logisticsRows, failedLogisticsOrderIds, cloud: this.opts.cloud });
      for (const chunk of chunkArray(parcelMerged.anomalyItems, 200)) {
        if (chunk.length === 0) continue;
        const r = await this.opts.cloud.invoke<{ ticketsCreated?: number }>("admin.reportDoudianAnomalies", { items: chunk });
        if (typeof r?.ticketsCreated === "number") { sawAnom = true; sumAnom += r.ticketsCreated; }
      }
      if (sawAnom) anomaliesReported = sumAnom;
      if ((parcelMerged.cancelledTrackingNos?.length ?? 0) > 0) {
        try {
          const cancelledSet = new Set(parcelMerged.cancelledTrackingNos), activeOrderSet = new Set(parcelMerged.logisticsRows.map((r) => r.externalOrderId));
          const shopId = this.getCurrentShopId();
          const qRes = await this.opts.cloud.invoke<{ groups?: DoudianDispatchGroupItem[] }>("admin.listDoudianDispatchQueue", { ...(shopId ? { doudianShopId: shopId } : {}), onlyEligibleNow: false });
          for (const g of qRes?.groups ?? []) {
            for (const p of g.packages ?? []) {
              const tNo = String(p.trackingNo ?? "").trim();
              if (!tNo || p.shipmentStatus !== "pickup_scheduled" || !cancelledSet.has(tNo) || (p.externalOrderIds ?? []).some((oid) => activeOrderSet.has(oid))) continue;
              try { await this.opts.cloud.invoke("admin.resetCancelledDouyinPickup", { packageId: p.packageId, trackingNo: tNo, reason: "抖店包裹中心检测到运单已取消寄件，自动重置待重发" }); } catch { /* ignore concurrent state change */ }
            }
          }
        } catch { /* non-blocking best-effort cancelled pickup reset */ }
      }
    }
    const nextParcelWm = parcelCasConflictCount > 0 ? undefined : (parcelCap.newestItemEpochSec ?? signedCap.newestItemEpochSec);
    if (nextParcelWm) this.updateSyncCursors({ parcelWatermarkSec: nextParcelWm });

    checkAbort();
    const billCap = await this.captureEndpoint("shippingBill", "运费账单", { paginate: true, maxPages: 60, preferMaxPageSize: true, stopBeforeEpochSec: this.cutoffSec(nowSec, 14, this.syncCursors.shippingBillWatermarkSec) });
    assertCaptureHealthy(billCap, "运费账单");
    const billResps = assertMatchedJson(billCap, "QuerySettlementList", "运费账单", "运费账单", "按 Fail-Closed 中止核对运费");
    if (billCap.truncated) throw new Error("运费账单分页采集不完整（truncated），按 Fail-Closed 中止核对运费");
    const billMerged = mergeDoudianShippingBillResponses(billResps);
    if (billMerged.errors.length > 0) throw new Error(`运费账单解析失败（${billMerged.errors.slice(0, 3).join("；")}）`);
    billsReconciled = billMerged.bills.length;

    if (this.opts.cloud) {
      let sumUpd = 0, sawUpd = false;
      for (const chunk of chunkShippingBillsByTrackingNo(billMerged.bills, 250)) {
        if (chunk.length === 0) continue;
        try {
          const r = await this.opts.cloud.invoke<{ updatedCount?: number; notFoundTrackingNos?: string[]; casConflictTrackingNos?: string[]; skippedReversalCount?: number; negativeNetTrackingNos?: string[] }>("admin.reconcileDouyinShippingBills", { bills: chunk, tolerateNegativeNet: true });
          if (typeof r?.updatedCount === "number") { sawUpd = true; sumUpd += r.updatedCount; }
          if (Array.isArray(r?.notFoundTrackingNos)) billsNotFound += r.notFoundTrackingNos.length;
          if (Array.isArray(r?.casConflictTrackingNos)) billCasConflictCount += r.casConflictTrackingNos.length;
          if (typeof r?.skippedReversalCount === "number") billSkippedReversals += r.skippedReversalCount;
          if (Array.isArray(r?.negativeNetTrackingNos)) billNegativeNetCount += r.negativeNetTrackingNos.length;
        } catch (err) {
          if (/对账后净运费为负/.test(errMsg(err))) { billNegativeNetCount++; billCasConflictCount++; continue; }
          throw err;
        }
      }
      if (sawUpd) billsReconciled = sumUpd;
    }
    const nextBillWm = billCasConflictCount > 0 || billSkippedReversals > 0 || billNegativeNetCount > 0 ? undefined : billCap.newestItemEpochSec;
    if (nextBillWm) this.updateSyncCursors({ shippingBillWatermarkSec: nextBillWm });
    return {
      driver: "ego_cdp", newlyPickedUp, newlySigned, pickupScheduledOnly: parcelMerged.pickupScheduledOnlyCount,
      anomaliesReported, billsReconciled, billsNotFound, parcelsNotFound,
      parcelCasConflictCount,
      billCasConflictCount: billCasConflictCount + billNegativeNetCount,
    };
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction, opts?: { lockToken?: BrowserLockToken }): Promise<WeaverAddressSyncResult> {
    return this.withBrowserLock("address_sync", opts?.lockToken, async (lockToken) => {
      const cap = await this.captureEndpoint("addressList", "地址库");
      if (cap.truncated) throw new Error(`地址库分页采集不完整（truncated，已读 ${cap.pagesCaptured ?? 0} 页），按 Fail-Closed 中止`);
      assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.addressAfterSaleList, "地址库", "地址", "按 Fail-Closed 中止地址同步");
      const addressBook = mergeDoudianAddressBookResponses(cap.responses);
      let enriched = action;
      if (action.kind === "verify_delete_3locks" && action.inFlightPackageCount === undefined && (action.weaverId || action.weaverNo) && this.opts.cloud) {
        const shopId = this.getCurrentShopId();
        const pre = await this.opts.cloud.invoke<{ userExists?: boolean; canDelete?: boolean; inFlightPackageIds?: string[] }>("admin.checkWeaverAddressDeletePreflight", {
          ...(action.weaverId ? { userId: action.weaverId } : {}), ...(!action.weaverId && action.weaverNo ? { weaverNo: action.weaverNo } : {}),
          ...(shopId ? { doudianShopId: shopId } : {}), ...(action.allowDirtyAddressReplace ? { allowDirtyAddressReplace: true } : {}),
        });
        const failClosedNull = pre?.userExists === false || (pre?.canDelete === false && (!Array.isArray(pre?.inFlightPackageIds) || pre.inFlightPackageIds.length === 0));
        enriched = { ...action, inFlightPackageCount: failClosedNull ? null : (Array.isArray(pre?.inFlightPackageIds) ? pre.inFlightPackageIds.length : null) };
      }
      return runWeaverAddressSyncWriter(enriched, { transport: this.opts.transport, locators: this.getLocators(), addressBook, lockToken });
    });
  }

  async probeSessionAndAddressBook(): Promise<{ authRedirected: boolean; captchaDetected: boolean; finalUrl: string; addressBook: ParsedDoudianAddressBook }> {
    const cap = await this.captureEndpoint("addressList", "地址库", { paginate: true, maxPages: 25, noAutoRecover: true, skipHealthCheck: true });
    if (!cap.authRedirected && !cap.captchaDetected) {
      const bad = cap.responses.find((r) => r.status === 0 || r.status >= 500);
      if (bad) throw new Error(`地址库接口返回异常 HTTP ${bad.status}`);
      if (!cap.responses.some((r) => r.status === 200)) throw new Error("未捕获到有效的 HTTP 200 地址库响应，按 Fail-Closed 中止");
      assertMatchedJson(cap, DOUDIAN_API_ENDPOINTS.addressAfterSaleList, "地址库探针", "地址", "按 Fail-Closed 中止探针");
      if (cap.truncated) throw new Error("地址库分页采集不完整（truncated），请重试探针");
    }
    return { authRedirected: cap.authRedirected, captchaDetected: cap.captchaDetected, finalUrl: cap.finalUrl, addressBook: mergeDoudianAddressBookResponses(cap.responses) };
  }

  async probeActiveAftersalesFast(): Promise<{
    authRedirected: boolean;
    captchaDetected: boolean;
    activeRefundOrderIds: string[];
    activeRefundRows?: ParsedAftersaleRow[];
  }> {
    const cap = await this.captureEndpoint("aftersaleList", "快速售后探针", {
      paginate: true, maxPages: 10, preferMaxPageSize: true, noAutoRecover: true, skipHealthCheck: true,
      applyTimeStartSec: Math.floor(Date.now() / 1000) - 30 * 86400,
    });
    if (cap.authRedirected || cap.captchaDetected) {
      return { authRedirected: cap.authRedirected, captchaDetected: cap.captchaDetected, activeRefundOrderIds: [], activeRefundRows: [] };
    }
    const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "快速售后探针"));
    if (merged.unrecognizedStatusCount > 0) {
      throw new Error(`快速售后探针含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止核验`);
    }
    return {
      authRedirected: false, captchaDetected: false,
      activeRefundRows: merged.rows,
      activeRefundOrderIds: [...new Set(merged.rows.flatMap((r) => {
        const ext = r.externalOrderId?.trim() ?? "";
        const parsed = parseDoudianExternalOrderId(ext, r.parentExternalOrderId);
        const includeParent = parsed.kind === "parent_or_single" || parsed.kind === "synthetic_slot";
        return [ext, ...(includeParent ? [parsed.parentId] : [])].filter(Boolean);
      }))],
    };
  }

  async probeOnlinePostDomContract(): Promise<OnlinePostDomProbeResult | null> {
    return this.opts.transport.probeOnlinePostDom?.({ locators: this.getLocators().writers.onlinePost }) ?? null;
  }

  async recoverBrowserNetwork(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult | null> {
    return this.opts.transport.recoverBrowserNetwork?.(opts) ?? null;
  }

  async cancelScheduledPickup(params: { externalOrderId: DoudianOutboundOrderId; trackingNo?: string; weaverNo?: string; lockToken: BrowserLockToken }): Promise<CancelPickupExecutionResult> {
    this.browserSession.assertOwnedLockToken(params.lockToken, "cancelScheduledPickup");
    const outboundOrderId: DoudianOutboundOrderId = assertOutboundDoudianOrderId(params.externalOrderId);
    const raw: CancelPickupExecutionResult = (await this.opts.transport.cancelOnlinePostPickup?.({
      externalOrderId: outboundOrderId,
      trackingNo: params.trackingNo,
      ...(params.weaverNo ? { weaverNo: params.weaverNo } : {}),
      locators: this.getLocators().writers.onlinePost,
      lockToken: params.lockToken,
    })) ?? { outcome: "cancel_failed", detail: "当前传输层未启用自动取消寄件能力，请人工去抖店取消" };
    return { ...raw, writeOutcome: toCancelPickupOutcome(raw) };
  }

  async executeAutoReshipTasks(opts?: {
    shouldAbort?: () => boolean;
    assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void;
    checkSameCloudEnv?: () => boolean;
    lockToken?: BrowserLockToken;
  }): Promise<{
    attempted: number;
    reshipped: number;
    alreadyPickedUp: number;
    failed: number;
    details: Array<{
      packageId: string;
      weaverNo: string;
      oldTrackingNo: string;
      newTrackingNo?: string;
      newCarrierCode?: string;
      outcome: "reshipped" | "already_picked_up" | "cancel_failed" | "rebook_failed";
      reason?: string;
      writeOutcome: Outcome<AutoReshipItemOutcomeValue>;
    }>;
    outcome: Outcome<AutoReshipOutcomeValue>;
    pendingWalEntries?: DispatchWalStuckEntry[];
  }> {
    return this.withBrowserLock("auto_reship", opts?.lockToken, async (lockToken) => {
    const details: Array<{
      packageId: string;
      weaverNo: string;
      oldTrackingNo: string;
      newTrackingNo?: string;
      newCarrierCode?: string;
      outcome: "reshipped" | "already_picked_up" | "cancel_failed" | "rebook_failed";
      reason?: string;
      writeOutcome: Outcome<AutoReshipItemOutcomeValue>;
    }> = [];
    let attempted = 0, reshipped = 0, alreadyPickedUp = 0, failed = 0;
    const finishReship = () => {
      const pendingWalEntries = collectPendingReshipWalEntries(this.opts.dispatchCheckpointPath);
      const failureSummary = details.filter((d) => d.outcome === "cancel_failed" || d.outcome === "rebook_failed").map((d) => d.reason || d.outcome).slice(0, 3).join("；");
      return {
        attempted, reshipped, alreadyPickedUp, failed, details,
        outcome: toAutoReshipOutcome({ attempted, reshipped, alreadyPickedUp, failed, hasPendingWal: pendingWalEntries.length > 0, failureSummary }),
        ...(pendingWalEntries.length > 0 ? { pendingWalEntries } : {}),
      };
    };
    const shouldAbort = () => Boolean(opts?.shouldAbort?.() || this.shouldAbortFn?.());
    if (!this.opts.cloud || shouldAbort()) {
      return finishReship();
    }
    if (opts?.checkSameCloudEnv && !opts.checkSameCloudEnv()) {
      throw new Error("CLOUD_ENV_MISMATCH: 云端环境已切换，中止自动换发");
    }
    if (this.hasPendingDispatchCheckpoint() || hasSubmittingDispatchCheckpoint(this.opts.dispatchCheckpointPath)) {
      await this.reconcilePendingDispatchWal(false);
    }
    const cfg = this.getDispatchConfig();
    const snap = await this.opts.cloud.invoke<{
      autoReshipTasks?: Array<{
        packageId: string;
        externalOrderIds: string[];
        parentExternalOrderIds?: string[];
        weaverId: string;
        weaverNo: string;
        doudianAddressAlias: string;
        expectedSenderAddress?: ExpectedSenderAddress;
        trackingNo: string;
        failedCarrierCode?: string;
        excludedCarriers?: string[];
        blockedCarriers?: string[];
        preferJdUrgentRelay?: boolean;
        cancelOnly?: boolean;
        reason?: string;
      }>;
    }>("admin.getCopilotStateSnapshot", cfg.doudianShopId ? { doudianShopId: cfg.doudianShopId } : {});
    const tasks = Array.isArray(snap?.autoReshipTasks) ? snap.autoReshipTasks : [];
    if (tasks.length === 0) return finishReship();

    const parentMapByOrderId = new Map<string, string>();
    try {
      const queueRes = await this.opts.cloud.invoke<{ groups?: DoudianDispatchGroupItem[] }>(
        "admin.listDoudianDispatchQueue",
        { ...(cfg.doudianShopId ? { doudianShopId: cfg.doudianShopId } : {}), onlyEligibleNow: false },
      );
      for (const g of queueRes?.groups ?? []) {
        for (const [childId, parentId] of Object.entries(buildParentOrderIdByTarget(g))) {
          parentMapByOrderId.set(childId, parentId);
        }
      }
    } catch (err) {
      if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") throw err;
    }

    const nowFn = this.opts.nowFn ?? Date.now;
    let fallbackAftersaleScan: { rows: ParsedAftersaleRow[]; unrecognizedStatusCount: number } | null = null;
    for (const task of tasks) {
      if (shouldAbort()) break;
      if (opts?.checkSameCloudEnv && !opts.checkSameCloudEnv()) {
        throw new Error("CLOUD_ENV_MISMATCH: 云端环境已切换，中止自动换发");
      }
      const rawExternalOrderIds = (task.externalOrderIds ?? []).map((s) => String(s ?? "").trim()).filter(Boolean);
      const targetOrderIds = [...new Set(rawExternalOrderIds)];
      const oldTrackingNo = String(task.trackingNo ?? "").trim();
      const weaverNo = String(task.weaverNo ?? "").trim();
      attempted++;
      const basicGate = decideAutoReshipPreCancelGate({ targetOrderIds, oldTrackingNo, unrecognizedAftersaleStatusCount: 0, usedFallbackAftersaleScan: false, matchedActiveRefundCount: 0, cancelOnly: Boolean(task.cancelOnly) });
      if (basicGate.kind === "block_before_cancel") {
        failed++;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason: basicGate.reason, writeOutcome: failedOutcome(basicGate.reason) });
        continue;
      }

      const taskParentMap: Record<string, string> = {};
      const taskParents = (task.parentExternalOrderIds ?? []).map((s) => String(s ?? "").trim()).filter(Boolean);
      if (taskParents.length === rawExternalOrderIds.length && taskParents.length > 0) {
        for (let i = 0; i < rawExternalOrderIds.length; i++) {
          const cid = rawExternalOrderIds[i]!;
          const pid = taskParents[i]!;
          if (pid && pid !== cid) taskParentMap[cid] = pid;
        }
      } else if (taskParents.length === 1) {
        for (const cid of targetOrderIds) {
          if (taskParents[0]! !== cid) taskParentMap[cid] = taskParents[0]!;
        }
      }
      for (const oid of targetOrderIds) {
        if (!taskParentMap[oid]) {
          const mapped = parentMapByOrderId.get(oid);
          if (mapped && mapped !== oid) taskParentMap[oid] = mapped;
        }
      }
      const hasTaskParentMap = Object.keys(taskParentMap).length > 0;

      // 取消原运单前先做实时退单核对（含无 queryAftersalesByOrderIds 时的全量售后回退扫描）
      const liveRefundedOrderIds: string[] = [];
      let activeRefundRows: ParsedAftersaleRow[] = [];
      let unrecognizedAftersaleStatusCount = 0;
      const usedFallbackAftersaleScan = typeof this.opts.transport.queryAftersalesByOrderIds !== "function";
      if (!usedFallbackAftersaleScan) {
        const queryIds: DoudianOutboundOrderId[] = formatOutboundDoudianOrderIds(
          targetOrderIds.flatMap((oid) => [oid, taskParentMap[oid]].filter((x): x is string => Boolean(x))),
        );
        if (queryIds.length > 0) {
          const cap = await this.opts.transport.queryAftersalesByOrderIds!(queryIds);
          assertCaptureHealthy(cap, "换发取消前实时退单核对");
          const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "换发取消前实时退单核对"));
          unrecognizedAftersaleStatusCount = merged.unrecognizedStatusCount;
          activeRefundRows = merged.rows;
        }
      } else {
        if (!fallbackAftersaleScan) {
          const afterStart30dSec = Math.floor(nowFn() / 1000) - 30 * 86400;
          const cap = await this.captureEndpoint("aftersaleList", "换发取消前全量售后巡检", {
            paginate: true, maxPages: 30, preferMaxPageSize: true, stopBeforeEpochSec: afterStart30dSec, applyTimeStartSec: afterStart30dSec,
          });
          const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "换发取消前全量售后巡检"));
          fallbackAftersaleScan = { rows: merged.rows, unrecognizedStatusCount: merged.unrecognizedStatusCount };
        }
        unrecognizedAftersaleStatusCount = fallbackAftersaleScan.unrecognizedStatusCount;
        activeRefundRows = fallbackAftersaleScan.rows;
      }
      for (const r of activeRefundRows) {
        const ext = r.externalOrderId?.trim() ?? "";
        const parsed = parseDoudianExternalOrderId(ext, r.parentExternalOrderId);
        if (ext) liveRefundedOrderIds.push(ext);
        if (parsed.kind === "parent_or_single" || parsed.kind === "synthetic_slot") liveRefundedOrderIds.push(parsed.parentId);
      }
      const matchedRows = activeRefundRows.filter((r) =>
        targetOrderIds.some((oid) => doesAftersaleRowMatchTargetOrder({ externalOrderId: oid, parentExternalOrderId: taskParentMap[oid] }, r)),
      );
      const aftersaleGate = decideAutoReshipPreCancelGate({ targetOrderIds, oldTrackingNo, unrecognizedAftersaleStatusCount, usedFallbackAftersaleScan, matchedActiveRefundCount: matchedRows.length, cancelOnly: Boolean(task.cancelOnly) });
      if (aftersaleGate.kind === "block_before_cancel") {
        if (aftersaleGate.syncRefunds && matchedRows.length > 0) {
          await commitDouyinBatchToCloud({
            cloud: this.opts.cloud, orderRows: [], refundRows: matchedRows, doudianShopId: cfg.doudianShopId,
            chunkSize: 250, autoDispatchNow: false, skipWhenAllEmpty: true,
          });
        }
        failed++;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason: aftersaleGate.reason, writeOutcome: failedOutcome(aftersaleGate.reason) });
        continue;
      }

      const excludedCarriers = [...new Set([...(task.excludedCarriers ?? []), ...(task.failedCarrierCode ? [task.failedCarrierCode] : [])].map((s) => String(s ?? "").trim()).filter(Boolean))];
      const blockedCarriers = [...new Set((task.blockedCarriers ?? []).map((s) => String(s ?? "").trim()).filter(Boolean))];
      const outboundTargetIds: DoudianOutboundOrderId[] = [...new Set(targetOrderIds.map((oid) => toOutboundDoudianOrderId(oid, taskParentMap[oid])))];
      const reshipInput = !task.cancelOnly ? buildAutoReshipBaseInput({ task, targetOrderIds: outboundTargetIds, taskParentMap, hasTaskParentMap, cfg, liveRefundedOrderIds, excludedCarriers, blockedCarriers }) : undefined;
      if (reshipInput) {
        const pre = await runAutoReshipPrequote({ transport: this.opts.transport, input: reshipInput, locators: this.getLocators().writers.onlinePost, lockToken, shouldAbort, preferDirectRpc: cfg.onlinePostDirectRpc });
        const preGate = decideAutoReshipPreCancelGate({ targetOrderIds, oldTrackingNo, unrecognizedAftersaleStatusCount: 0, usedFallbackAftersaleScan: false, matchedActiveRefundCount: 0, cancelOnly: false, prequoteVerdict: pre.verdict, prequoteReason: pre.reason });
        if (preGate.kind === "abort_risk") throw new Error(preGate.reason);
        if (preGate.kind === "block_before_cancel") {
          failed++;
          details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason: preGate.reason, writeOutcome: failedOutcome(preGate.reason) });
          continue;
        }
      }

      opts?.assertWriteAllowed?.("cancel_pickup", weaverNo);
      const cancelTargetOrderId: DoudianOutboundOrderId = toOutboundDoudianOrderId(
        taskParentMap[targetOrderIds[0]!] ?? targetOrderIds[0]!,
        taskParentMap[targetOrderIds[0]!],
      );
      const cRes = await this.cancelScheduledPickup({
        externalOrderId: cancelTargetOrderId,
        trackingNo: oldTrackingNo,
        ...(weaverNo ? { weaverNo } : {}),
        lockToken,
      });
      if (cRes.outcome !== "cancelled") rethrowIfDoudianRiskError(cRes.detail);
      const reshipCpKey = `reship:${task.packageId}`;
      const recordCancelOnly = async (reason: string): Promise<{ ok: true } | { ok: false; error: string }> => {
        try {
          await this.opts.cloud!.invoke("admin.recordAutoReshipCancelOnly", {
            packageId: task.packageId, ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
            expectedTrackingNo: oldTrackingNo, reason,
          });
          return { ok: true };
        } catch (err) {
          if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") throw err;
          return { ok: false, error: errMsg(err) };
        }
      };
      const postCancelStep = decideAutoReshipPostCancelStep({
        cancelOutcome: cRes.outcome, cancelDetail: cRes.detail, cancelOnly: Boolean(task.cancelOnly),
        shouldAbort: shouldAbort(), sameCloudEnv: !opts?.checkSameCloudEnv || opts.checkSameCloudEnv(),
      });
      if (postCancelStep.kind === "sync_already_picked_up") {
        try {
          const up = await this.opts.cloud.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", {
            rows: targetOrderIds.map((externalOrderId) => ({
              externalOrderId,
              ...(taskParentMap[externalOrderId] ? { parentExternalOrderId: taskParentMap[externalOrderId] } : {}),
              trackingNo: oldTrackingNo,
              ...(task.failedCarrierCode ? { carrierCode: task.failedCarrierCode } : {}),
              pickedUpAtMs: nowFn(),
            })),
          });
          const parsedUp = extractFailedLogisticsImportIds(up, targetOrderIds);
          if (parsedUp.notFoundCount > 0 || parsedUp.hasAnyCasConflict) {
            failed++;
            const reason = `包裹已揽收但云端未命中或冲突（notFound=${(up?.notFoundIds ?? []).join(",")}, conflict=${(up?.casConflictExternalOrderIds ?? up?.casConflictIds ?? []).join(",")}）`;
            details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason, writeOutcome: unknownOutcome(reason) });
            continue;
          }
        } catch (err) {
          const fc = classifyWorkstationFault(err).code;
          if (fc === "DOUDIAN_AUTH_EXPIRED" || fc === "CLOUD_AUTH_EXPIRED" || fc === "DOUDIAN_RISK_CHALLENGE" || fc === "DOUDIAN_RATE_LIMITED") throw err;
          failed++;
          const reason = `包裹已揽收但云端同步揽收状态失败：${errMsg(err)}`;
          details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason, writeOutcome: unknownOutcome(reason) });
          continue;
        }
        alreadyPickedUp++;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "already_picked_up", reason: cRes.detail, writeOutcome: okOutcome({ outcome: "already_picked_up" }) });
        continue;
      }
      if (postCancelStep.kind === "fail_cancel") {
        failed++;
        const cancelOut = toCancelPickupOutcome(cRes);
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "cancel_failed", reason: cRes.detail, writeOutcome: cancelOut.status === "unknown" ? cancelOut : failedOutcome(postCancelStep.reason) });
        continue;
      }
      if (postCancelStep.kind === "reset_cancel_only_pickup") {
        try {
          await this.opts.cloud!.invoke("admin.resetCancelledDouyinPickup", { packageId: task.packageId, trackingNo: oldTrackingNo, reason: task.reason || "织女抖店地址变更自动撤旧单释放替换锁" });
          reshipped++;
          details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "reshipped", reason: task.reason || "已自动取消旧址待揽收运单并释放地址替换锁", writeOutcome: okOutcome({ outcome: "reshipped" }) });
        } catch (err) {
          if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") throw err;
          failed++;
          const reason = `已取消旧址运单 ${oldTrackingNo} 但云端重置失败：${errMsg(err)}`;
          details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "rebook_failed", reason, writeOutcome: unknownOutcome(reason) });
        }
        continue;
      }
      if (postCancelStep.kind === "abort_after_cancel_record_cancel_only") {
        const cancelOnlyRes = await recordCancelOnly(postCancelStep.reason);
        if (postCancelStep.isEnvMismatch) throw new Error("CLOUD_ENV_MISMATCH: 云端环境已切换，中止自动换发重约");
        const cancelOnlyWarn = cancelOnlyRes.ok ? "" : `（警告：原运单已在抖店取消，但上报云端 recordAutoReshipCancelOnly 失败：${cancelOnlyRes.error}）`;
        failed++;
        const reason = `收到停止指令，取消原运单后未执行重约，已降级待重约${cancelOnlyWarn}`;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "rebook_failed", reason, writeOutcome: failedOutcome(reason) });
        break;
      }

      try {
        opts?.assertWriteAllowed?.("dispatch_submit", weaverNo);
      } catch (err) {
        await recordCancelOnly(`写防火墙拦截重约：${errMsg(err)}`);
        throw err;
      }

      const exec = await this.opts.transport.executeOnlinePostGroup({
        input: reshipInput!,
        locators: this.getLocators().writers.onlinePost,
        lockToken,
        shouldAbort,
        ...(this.opts.dispatchCheckpointPath
          ? {
              beforeSubmitClick: async () => {
                upsertDispatchCheckpoint(this.opts.dispatchCheckpointPath, {
                  checkpointKey: reshipCpKey,
                  weaverId: task.weaverId,
                  weaverNo,
                  targetOrderIds: [...targetOrderIds],
                  ...(hasTaskParentMap ? { parentOrderIdByTarget: taskParentMap } : {}),
                  packageId: task.packageId,
                  ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
                  status: "submitting",
                  updatedAt: nowFn(),
                });
              },
            }
          : {}),
      });

      const execOutcome = toDispatchExecutionOutcome(exec);
      const isAmbiguousExec = Boolean(exec.ambiguous) || execOutcome.status === "unknown";
      const matchedWaybill = (exec.capturedWaybills ?? []).find(
        (w) => (targetOrderIds.includes(w.externalOrderId.trim()) || outboundTargetIds.includes(w.externalOrderId.trim() as DoudianOutboundOrderId)) && w.trackingNo.trim() && w.trackingNo.trim() !== oldTrackingNo,
      );
      let newTrackingNo = matchedWaybill?.trackingNo.trim()
        || exec.capturedTrackingNos.map((t) => t.trim()).find((t) => Boolean(t) && t !== oldTrackingNo);
      let newCarrierCode = matchedWaybill?.carrierCode?.trim()
        || normalizeCarrierCode(exec.secondSnapshot?.selectedCarrierText || exec.firstSnapshot?.selectedCarrierText);

      const evalPostBook = (backfillAttempted: boolean) =>
        decideAutoReshipPostBookOutcome({
          submitted: exec.submitted, ok: exec.ok, ambiguous: isAmbiguousExec,
          failedOrderIds: exec.failedOrderIds, error: exec.error, newTrackingNo, newCarrierCode,
          authRedirected: exec.authRedirected, captchaDetected: exec.captchaDetected, backfillAttempted,
        });

      let postBook = evalPostBook(false);
      if (postBook.kind === "abort_risk") {
        if (postBook.shouldClearWalAndRecordCancelOnly) {
          if (this.opts.dispatchCheckpointPath) removeDispatchCheckpoint(this.opts.dispatchCheckpointPath, task.weaverId, { checkpointKey: reshipCpKey });
          await recordCancelOnly(exec.error || (exec.authRedirected ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED"));
        }
        throw new Error(postBook.error);
      }

      if (postBook.kind === "needs_parcel_backfill") {
        const candidateTokens = new Set(targetOrderIds.flatMap((oid) => [oid, stripSyntheticChildSuffix(oid), taskParentMap[oid]].filter((x): x is string => Boolean(x))));
        for (const delayMs of this.opts.waybillRetryDelaysMs ?? [0, 1200, 2500]) {
          if (newTrackingNo || shouldAbort()) break;
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          try {
            const pcCap = await this.captureEndpoint("parcelCenter", "换发重约运单回补", { paginate: true, maxPages: 3, noAutoRecover: true });
            const pcValid = assertMatchedJson(pcCap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "换发重约运单回补", "包裹", "跳过无效响应并重试");
            const pcMerged = mergeDoudianParcelResponses(pcValid);
            const recovered = pcMerged.logisticsRows.find((r) => {
              const tn = String(r.trackingNo ?? "").trim();
              const oidHit = candidateTokens.has(r.externalOrderId.trim()) || Boolean(r.parentExternalOrderId && candidateTokens.has(r.parentExternalOrderId.trim()));
              return oidHit && Boolean(tn) && tn !== oldTrackingNo;
            });
            if (recovered?.trackingNo) {
              newTrackingNo = recovered.trackingNo.trim();
              if (!newCarrierCode && recovered.carrierCode) newCarrierCode = recovered.carrierCode;
            }
          } catch (backfillErr) {
            if (isRiskOrAuthFault(backfillErr)) throw backfillErr;
          }
        }
        postBook = evalPostBook(true);
      }

      if (postBook.kind === "record_reship") {
        const confirmedTrack = postBook.newTrackingNo;
        const confirmedCarrier = postBook.newCarrierCode;
        if (this.opts.dispatchCheckpointPath) {
          upsertDispatchCheckpoint(this.opts.dispatchCheckpointPath, {
            checkpointKey: reshipCpKey, weaverId: task.weaverId, weaverNo, targetOrderIds: [...targetOrderIds],
            ...(hasTaskParentMap ? { parentOrderIdByTarget: taskParentMap } : {}),
            packageId: task.packageId, ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
            status: "pending_waybill_upload", trackingNos: [confirmedTrack],
            waybills: targetOrderIds.map((oid) => ({ externalOrderId: oid, trackingNo: confirmedTrack, ...(confirmedCarrier ? { carrierCode: confirmedCarrier } : {}) })),
            updatedAt: nowFn(),
          });
        }
        try {
          await this.opts.cloud.invoke("admin.recordAutoReship", {
            packageId: task.packageId, ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
            newTrackingNo: confirmedTrack, ...(confirmedCarrier ? { newCarrierCode: confirmedCarrier } : {}),
          });
          if (this.opts.dispatchCheckpointPath) removeDispatchCheckpoint(this.opts.dispatchCheckpointPath, task.weaverId, { checkpointKey: reshipCpKey });
          reshipped++;
          details.push({
            packageId: task.packageId, weaverNo, oldTrackingNo, newTrackingNo: confirmedTrack,
            ...(confirmedCarrier ? { newCarrierCode: confirmedCarrier } : {}),
            outcome: "reshipped", ...(task.reason ? { reason: task.reason } : {}),
            writeOutcome: okOutcome({ outcome: "reshipped", newTrackingNo: confirmedTrack, ...(confirmedCarrier ? { newCarrierCode: confirmedCarrier } : {}) }),
          });
        } catch (err) {
          const fc = classifyWorkstationFault(err).code;
          if (fc === "DOUDIAN_AUTH_EXPIRED" || fc === "CLOUD_AUTH_EXPIRED" || fc === "DOUDIAN_RISK_CHALLENGE" || fc === "DOUDIAN_RATE_LIMITED") throw err;
          let rollbackCancelErr = "";
          if (/INVALID_STATE_TRANSITION|状态已变更|已取消|售后/.test(errMsg(err))) {
            try {
              const cancelNewRes = await this.cancelScheduledPickup({ externalOrderId: cancelTargetOrderId, trackingNo: confirmedTrack, ...(weaverNo ? { weaverNo } : {}), lockToken });
              if (cancelNewRes?.outcome === "cancelled" && this.opts.dispatchCheckpointPath) {
                removeDispatchCheckpoint(this.opts.dispatchCheckpointPath, task.weaverId, { checkpointKey: reshipCpKey });
              }
            } catch (cancelErr) {
              rollbackCancelErr = `（且回滚取消新运单失败：${errMsg(cancelErr)}）`;
            }
          }
          failed++;
          const reason = `新运单 ${confirmedTrack} 已生成但云端登记换发失败：${errMsg(err)}${rollbackCancelErr}`;
          details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, newTrackingNo: confirmedTrack, ...(confirmedCarrier ? { newCarrierCode: confirmedCarrier } : {}), outcome: "rebook_failed", reason, writeOutcome: unknownOutcome(reason) });
        }
      } else if (postBook.kind === "fail_rebook") {
        let cancelOnlyWarn = "";
        if (postBook.shouldClearWalAndRecordCancelOnly) {
          if (this.opts.dispatchCheckpointPath) removeDispatchCheckpoint(this.opts.dispatchCheckpointPath, task.weaverId, { checkpointKey: reshipCpKey });
          const cancelOnlyRes = await recordCancelOnly(postBook.cancelOnlyReason);
          if (!cancelOnlyRes.ok) {
            cancelOnlyWarn = `（警告：原运单已在抖店取消，但上报云端 recordAutoReshipCancelOnly 失败：${cancelOnlyRes.error}）`;
          }
        }
        failed++;
        const reason = `${postBook.baseReason}${cancelOnlyWarn}`;
        details.push({ packageId: task.packageId, weaverNo, oldTrackingNo, outcome: "rebook_failed", reason, writeOutcome: postBook.isUncertain ? unknownOutcome(reason) : failedOutcome(reason) });
      }
    }

    return finishReship();
    });
  }

  async dryRunOnlinePostSingleOrder(params: {
    group: DoudianDispatchGroupItem;
    orderId: string;
    liveRefundedOrderIds: readonly string[];
    lockToken?: BrowserLockToken;
  }): Promise<{
    ok: boolean; orderId: string; weaverId: string; weaverNo: string; doudianAddressAlias: string;
    selectedAddressText: string; selectedCarrierText: string; estimatedFreightFen: number | null;
    maxFreightFen: number; allGatesGreen: boolean; blockingReasons: string[]; submitted: boolean; resetDone: boolean;
  }> {
    return this.withBrowserLock("dry_run_online_post", params.lockToken, async (lockToken) => {
    const cfg = this.getDispatchConfig();
    const excluded = [...new Set((params.group.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];
    const groupParentMap = buildParentOrderIdByTarget(params.group); const outboundOrderId = toOutboundDoudianOrderId(params.orderId, groupParentMap[params.orderId]); const mappedParent = groupParentMap[params.orderId];
    const singleParentMap = mappedParent && mappedParent !== outboundOrderId ? { [outboundOrderId]: mappedParent } : undefined;
    const exec = await this.opts.transport.executeOnlinePostGroup({
      input: {
        weaverId: params.group.weaverId, weaverNo: params.group.weaverNo, doudianAddressAlias: params.group.doudianAddressAlias,
        targetOrderIds: [outboundOrderId],
        ...(singleParentMap ? { parentOrderIdByTarget: singleParentMap } : {}),
        primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
        blockedCarriers: params.group.blockedCarriers, ...(excluded.length > 0 ? { excludedCarriers: excluded } : {}),
        preferJdUrgentRelay: params.group.preferJdUrgentRelay, maxFreightFen: cfg.maxFreightFen,
        knownRefundedOrderIds: [...params.liveRefundedOrderIds], mode: "assist_fill", dryRunReset: true,
      },
      locators: this.getLocators().writers.onlinePost,
      lockToken,
    });
    const { gate1, doubleSnapshotFailReason } = evaluateDispatchSnapshots({
      targetOrderIds: [outboundOrderId], group: params.group, primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
      maxFreightFen: cfg.maxFreightFen, liveRefundedOrderIds: params.liveRefundedOrderIds, excludedCarriers: excluded,
      ...(singleParentMap ? { parentOrderIdByTarget: singleParentMap } : {}),
      firstSnapshot: exec.firstSnapshot, secondSnapshot: exec.secondSnapshot, checkSecondEvenIfFirstFailed: true,
    });
    const blockingReasons: string[] = [];
    if (!gate1.allGreen) for (const g of gate1.gates) if (!g.passed && g.detail) blockingReasons.push(g.detail);
    if (doubleSnapshotFailReason) blockingReasons.push(doubleSnapshotFailReason);
    if (exec.submitted) blockingReasons.push("演练安全断言异常：dryRun 触发了提交");

    return {
      ok: blockingReasons.length === 0 && !exec.submitted,
      orderId: params.orderId, weaverId: params.group.weaverId, weaverNo: params.group.weaverNo,
      doudianAddressAlias: params.group.doudianAddressAlias,
      selectedAddressText: exec.firstSnapshot.selectedAddressText,
      selectedCarrierText: exec.firstSnapshot.selectedCarrierText,
      estimatedFreightFen: exec.firstSnapshot.estimatedFreightFen,
      maxFreightFen: cfg.maxFreightFen,
      allGatesGreen: blockingReasons.length === 0,
      blockingReasons,
      submitted: Boolean(exec.submitted),
      resetDone: Boolean(exec.resetDone),
    };
    });
  }
}
