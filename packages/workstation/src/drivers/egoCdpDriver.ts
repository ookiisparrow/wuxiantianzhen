import fs from "node:fs";
import {
  classifyWorkstationFault,
  evaluatePageCaptureOverflow,
  inferCarrierCodeFromTrackingNo,
  normalizeCarrierCode,
  type DoudianDeltaProbeSnapshot,
  type DoudianDispatchGroupItem,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type DispatchWaveResult,
  type FrontierPushEvent,
  type OrderFulfillmentCard,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type SalesChannelPort,
  type StockSyncResult,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import { loadEffectiveLocators, type DoudianLocatorsConfig } from "../ariaHealer.ts";
import { chunkShippingBillsByTrackingNo } from "../csvHotFolder.ts";
import {
  buildParentOrderIdByTarget,
  commitDouyinBatchToCloud,
  evaluateDispatchSnapshots,
  evaluateStockSyncNeed,
  filterDispatchGroups,
  parseGroupOrderIds,
} from "../domainHelpers.ts";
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
import { DEFAULT_FALLBACK_CARRIER, DEFAULT_MAX_FREIGHT_FEN, DEFAULT_PRIMARY_CARRIER } from "../rules/shipDefaults.ts";
import {
  DispatchWalStuckError,
  deriveDispatchCheckpointKey,
  findPendingDispatchCheckpoint,
  hasSubmittingDispatchCheckpoint,
  loadDispatchCheckpoints,
  removeDispatchCheckpoint,
  saveDispatchCheckpoints,
  upsertDispatchCheckpoint,
  type DispatchWeaverCheckpoint,
  type SyncCursorsState,
} from "../stateStore.ts";
import { runWeaverAddressSyncWriter } from "../writers/addressPrefillWriter.ts";
import { runDispatchWaveWriter, type WorkstationDispatchWaveOptions } from "../writers/dispatchWriter.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";

export interface WorkstationCloudClient {
  invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T>;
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

function assertBizOk(obj: Record<string, unknown>, label: string, noun: string, failMsg: string): void {
  for (const errCode of [obj.err_no, obj.errno, obj.st, obj.code, obj.status_code, obj.sub_code]) {
    if (errCode === undefined || errCode === null) continue;
    const codeStr = String(errCode).trim();
    if (codeStr && codeStr !== "0") {
      const msg = String(obj.msg ?? obj.message ?? obj.sub_msg ?? `错误码 ${codeStr}`);
      throw new Error(`${label}${noun}接口返回错误（${msg}），${failMsg}`);
    }
  }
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
    if (r.status !== 200) throw new Error(`${label}${noun}接口返回 HTTP ${r.status}，${failMsg}`);
    if (!isRecord(r.body)) throw new Error(`${label}${noun}接口返回非 JSON 对象，${failMsg}`);
    assertBizOk(r.body, label, noun, failMsg);
  }
  return matched;
}

const stripSyntheticChildSuffix = (oid: string): string => oid.replace(/_\d+$/, "");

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
  const matched = assertMatchedJson(orderCap, "/api/order/searchlist", label, "订单", failMsg);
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
  if (orderCap.truncated || (!cleanWatermark && maxTotal > 0 && uniqueOrderCount < maxTotal)) {
    throw new Error(`${label}订单分页采集不完整（已读 ${uniqueOrderCount} / 总计 ${maxTotal || "?"}，truncated=${Boolean(orderCap.truncated)}），${failMsg}（建议切定时导出 CSV 模式）`);
  }
  return matched;
}

export function assertValidAftersaleCapture(afterCap: PassiveCaptureResult, label: string): PassiveCaptureResult["responses"] {
  const failMsg = "按 Fail-Closed 中止防漏拦退单";
  const matched = assertMatchedJson(afterCap, "/after_sale/pc/list", label, "售后", failMsg);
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
  private locators: DoudianLocatorsConfig;
  private locatorsOverrideMtimeMs: number | null = null;
  private readonly learnedProductIdBySku = new Map<string, string>();
  private readonly unmatchedSkuUntil = new Map<string, number>();
  private syncCursors: SyncCursorsState;
  private completedInitialAftersalePull = false;
  private shouldAbortFn?: () => boolean;

  constructor(opts: EgoCdpDriverOptions) {
    this.opts = opts;
    this.shouldAbortFn = opts.shouldAbort;
    this.locatorsOverrideMtimeMs = opts.overridePath ? this.readOverrideMtimeMs() : null;
    this.locators = this.buildEffectiveLocators();
    this.syncCursors = { ...(opts.initialSyncCursors ?? {}) };
    for (const [k, v] of Object.entries(opts.initialLearnedProductIds ?? {})) {
      const sku = k.trim().toUpperCase(), pid = String(v ?? "").trim();
      if (sku && pid) this.learnedProductIdBySku.set(sku, pid);
    }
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
  async drainFrontierEvents(): Promise<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[] }> {
    return this.opts.transport.drainFrontierEvents?.() ?? { installed: false, wsReadyState: null, events: [] };
  }
  async triggerExportReport(params: { reportKind: DoudianExportReportKind; startSec: number; endSec: number; saveDir: string; resumeTaskId?: string }): Promise<DoudianExportTriggerResult> {
    return this.opts.transport.triggerExportReport?.(params) ?? { ok: false, reportKind: params.reportKind, status: "failed", reason: "当前传输层未启用抖店导出中心直连能力" };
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
    const matched = assertMatchedJson(cap, "/product/tproduct/list", "商品列表", "商品", "按 Fail-Closed 中止库存校准");
    for (const r of matched) {
      const body = r.body as Record<string, unknown>;
      if (!Array.isArray(body.data) && !(isRecord(body.data) && Array.isArray(body.data.list))) {
        throw new Error("商品列表商品接口响应缺少 data/list 列表字段，按 Fail-Closed 中止库存校准");
      }
    }
    return mergeDoudianProductResponses(matched);
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    const res = await runProductCloneWriter(spec, {
      transport: this.opts.transport, locators: this.getLocators(),
      healerUrl: this.opts.healerUrl, healerApiKey: this.opts.healerApiKey, overridePath: this.opts.overridePath,
    });
    if (res.productId && spec.skuCode) await this.rememberSkuProductIds({ [spec.skuCode]: res.productId });
    return res;
  }

  async syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult> {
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
      return runStockDrawerSyncWriter(enriched, { transport: this.opts.transport, locators: this.getLocators(), currentProducts: products, shouldAbort: this.shouldAbortFn });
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
      if (!productId && target.allowAutoIncrease !== false && nowMs >= negUntil) {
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
        else details.push({
          skuCode: target.skuCode, targetStock: target.targetStock, action: "skipped_not_found",
          message: hitBlindCap ? `本轮盲查已达防风控上限（${maxBlindProbes} 款），跳过未绑定商家编码 ${target.skuCode}`
            : nowMs < negUntil ? `未绑定商家编码 ${target.skuCode} 处于 6 小时防重复盲查冷却期`
              : `商品列表与 previewOnline 中均未匹配到商家编码 ${target.skuCode}`,
        });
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
          details.push({ skuCode: target.skuCode, productId, targetStock: target.targetStock, action: "skipped_not_found", message: `商品 ${productId} 的 previewOnline 中未匹配到商家编码 ${target.skuCode}` });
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
        stepStockNum: matchedSku.stepStockNum, currentStock, targetStock: effectiveTarget, reqToken: preview.reqToken,
      });
      if (upd.error && /AUTH_EXPIRED|登录已失效|登录失效/i.test(upd.error)) throw new Error(`AUTH_EXPIRED: ${upd.error}`);
      if (upd.error && /CAPTCHA_REQUIRED|滑块|安全验证/i.test(upd.error)) throw new Error(`CAPTCHA_REQUIRED: ${upd.error}`);

      if (upd.ok && upd.readbackStock === effectiveTarget) {
        updated++;
        previewCache.delete(productId);
        const prev = upd.previousStock ?? currentStock;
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
        recordMismatch(target.skuCode, productId, currentStock, effectiveTarget, upd.error ?? `读回库存 ${upd.readbackStock ?? "未知"} !== 目标 ${effectiveTarget}`);
      }
    }

    if (Object.keys(discoveredSkuMap).length > 0) await this.rememberSkuProductIds(discoveredSkuMap);
    if (fallbackTargets.length > 0 && !this.shouldAbortFn?.()) {
      const fb = await runStockDrawerSyncWriter(fallbackTargets, { transport: this.opts.transport, locators: this.getLocators(), currentProducts: products, shouldAbort: this.shouldAbortFn });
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
  }

  async pullOrdersAndAftersales(opts?: {
    forceFull?: boolean;
    priorDeltaProbe?: DoudianDeltaProbeSnapshot;
    onDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
    onSyncedDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
  }): Promise<OrdersPullResult> {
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
    let skippedMissingChildIdCount = 0;
    let missingChildIdOrderIds: string[] = [];
    let skippedInvalidFieldCount = 0;
    let invalidFieldOrderIds: string[] = [];
    if (!skipOrderList) {
      orderCap = await this.captureEndpoint("orderList", "订单列表", { paginate: true, maxPages: 50, preferMaxPageSize: true });
      const merged = mergeDoudianOrderResponses(assertValidOrderCapture(orderCap, "抓单拦退"));
      const mergedExtra = merged as { skippedInvalidFieldCount?: number; invalidFieldOrderIds?: string[] };
      skippedMissingSkuCount = merged.skippedMissingSkuCount;
      skippedMissingChildIdCount = merged.skippedMissingChildIdCount ?? 0;
      missingChildIdOrderIds = merged.missingChildIdOrderIds ?? [];
      skippedInvalidFieldCount = mergedExtra.skippedInvalidFieldCount ?? 0;
      invalidFieldOrderIds = mergedExtra.invalidFieldOrderIds ?? [];
      await this.rememberSkuProductIds(merged.skuProductIds);
      if (skippedMissingSkuCount === 0 && skippedMissingChildIdCount === 0 && skippedInvalidFieldCount === 0) orderRows = merged.rows;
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

    const hasOrderBlockingError = skippedMissingSkuCount > 0 || skippedMissingChildIdCount > 0 || skippedInvalidFieldCount > 0;
    if (this.opts.cloud) {
      if (refundRows.length > 0) {
        const lookupIds = [...new Set(refundRows.flatMap((rr) => [rr.externalOrderId, rr.parentExternalOrderId].filter((id): id is string => Boolean(id?.trim()))))];
        const cardMap = await batchLookupFulfillmentCards(this.opts.cloud, lookupIds, this.shouldAbortFn);
        for (const rr of refundRows) {
          const directCard = cardMap.get(rr.externalOrderId);
          const card = directCard?.found ? directCard : (rr.parentExternalOrderId ? cardMap.get(rr.parentExternalOrderId) : undefined);
          if (isActiveHighRiskMakingCard(card)) {
            if (!highRiskMakingRefunds.includes(rr.externalOrderId)) highRiskMakingRefunds.push(rr.externalOrderId);
            highRiskMakingRefundCards[rr.externalOrderId] = card!;
          }
        }
      }
      committedSummary = await commitDouyinBatchToCloud({
        cloud: this.opts.cloud,
        orderRows: hasOrderBlockingError ? [] : orderRows,
        refundRows,
        closedRefundExternalIds: afterMerged.closedOrderIds ?? [],
        closedRefundEntries: afterMerged.closedEntries ?? [],
        doudianShopId: this.getCurrentShopId(),
        chunkSize: 250,
        closedChunkSize: 500,
        autoDispatchNow: !hasOrderBlockingError,
        skipWhenAllEmpty: hasOrderBlockingError,
      });
    }

    const nextWm = afterCap.newestItemEpochSec;
    if (nextWm) this.updateSyncCursors({ aftersaleWatermarkSec: nextWm });
    if (skippedMissingSkuCount > 0) {
      throw new Error(`抓单发现 ${skippedMissingSkuCount} 笔订单缺商家编码，按 Fail-Closed 中止入库，请先到抖店补全商品商家编码`);
    }
    if (skippedMissingChildIdCount > 0) {
      throw new Error(`抓单发现 ${skippedMissingChildIdCount} 笔多商品订单缺少唯一子订单号（${missingChildIdOrderIds.slice(0, 3).join("、")}），按 Fail-Closed 中止订单入库，禁止按数组下标伪造子单号`);
    }
    if (skippedInvalidFieldCount > 0) {
      throw new Error(`抓单发现 ${skippedInvalidFieldCount} 笔订单存在非法数量或金额字段（${invalidFieldOrderIds.slice(0, 3).join("、")}），按 Fail-Closed 中止订单入库`);
    }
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

  private async reconcilePendingDispatchWal(forceReconcile = false): Promise<void> {
    const walPath = this.opts.dispatchCheckpointPath;
    if (!this.opts.cloud) return;
    if (!forceReconcile && !hasSubmittingDispatchCheckpoint(walPath)) return;
    const nowSec = Math.floor((this.opts.nowFn ?? Date.now)() / 1000);
    const pendingCps = walPath ? loadDispatchCheckpoints(walPath).filter((c) => c.status === "submitting" || c.status === "pending_waybill_upload") : [];
    const replayedOrderIds = new Set<string>();
    const walParentByTarget = new Map<string, string>();
    for (const cp of pendingCps) {
      for (const [childId, parentId] of Object.entries(cp.parentOrderIdByTarget ?? {})) {
        const c = childId.trim(), p = String(parentId ?? "").trim();
        if (c && p && c !== p) walParentByTarget.set(c, p);
      }
    }
    const savedRows = pendingCps.flatMap((cp) =>
      (cp.waybills ?? [])
        .filter((w) => w.externalOrderId && w.trackingNo)
        .map((w) => {
          const extId = w.externalOrderId.trim();
          const mappedParent = walParentByTarget.get(extId);
          return {
            externalOrderId: extId,
            ...(mappedParent ? { parentExternalOrderId: mappedParent } : {}),
            trackingNo: w.trackingNo.trim(),
            ...(w.carrierCode?.trim() ? { carrierCode: w.carrierCode.trim() } : {}),
          };
        }),
    );
    if (savedRows.length > 0) {
      const notFoundSet = new Set<string>();
      for (const chunk of chunkArray(savedRows, 250)) {
        const r = await this.opts.cloud.invoke<{ notFoundIds?: string[]; casConflictIds?: string[] }>("admin.importDouyinLogistics", { rows: chunk });
        for (const id of [...(r?.notFoundIds ?? []), ...(r?.casConflictIds ?? [])]) notFoundSet.add(String(id).trim());
      }
      for (const w of savedRows) {
        if (!notFoundSet.has(w.externalOrderId)) replayedOrderIds.add(w.externalOrderId);
      }
    }
    const unresolved = new Set(pendingCps.flatMap((cp) => cp.targetOrderIds).filter((oid) => !replayedOrderIds.has(oid)));
    if (forceReconcile || unresolved.size > 0) {
      const earliestUpdatedMs = pendingCps.reduce((min, cp) => (cp.updatedAt > 0 && cp.updatedAt < min ? cp.updatedAt : min), Number.POSITIVE_INFINITY);
      const recoveryStopSec = Number.isFinite(earliestUpdatedMs)
        ? Math.max(nowSec - 29 * 86400, Math.min(nowSec - 24 * 3600, Math.floor(earliestUpdatedMs / 1000) - 3600))
        : nowSec - 24 * 3600;
      for (const delayMs of unresolved.size > 0 ? [0, 600, 1200] : [0]) {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        const cap = await this.captureEndpoint("parcelCenter", "崩恢复发前包裹对账", { paginate: true, maxPages: 15, preferMaxPageSize: true, stopBeforeEpochSec: recoveryStopSec });
        const listResps = assertMatchedJson(cap, "/shopuser/power/getPackageList", "崩恢复", "包裹对账", "Fail-Closed：禁止清空发件 WAL 检查点，请重试对账");
        if (cap.truncated) {
          throw new Error("崩恢复包裹对账抓取不完整或超时（Fail-Closed），禁止清空发件 WAL 检查点，请重试对账");
        }
        const merged = mergeDoudianParcelResponses(listResps);
        if (merged.logisticsRows.length > 0) {
          const targetedRows: Array<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number; anomalyTypes?: string[] }> = [];
          const matchedTargetIds = new Set<string>();
          const consumedRowIndices = new Set<number>();
          for (let ri = 0; ri < merged.logisticsRows.length; ri++) {
            const row = merged.logisticsRows[ri]!;
            const track = row.trackingNo?.trim();
            if (!track) continue;
            const rowIds = new Set([row.externalOrderId, row.parentExternalOrderId].filter((id): id is string => Boolean(id)));
            const hitTargets = [...unresolved].filter((oid) => {
              const parentId = walParentByTarget.get(oid);
              return rowIds.has(oid) || rowIds.has(stripSyntheticChildSuffix(oid)) || Boolean(parentId && rowIds.has(parentId));
            });
            if (hitTargets.length > 0) {
              consumedRowIndices.add(ri);
              for (const oid of hitTargets) {
                const parentId = walParentByTarget.get(oid);
                targetedRows.push({
                  ...row,
                  externalOrderId: oid,
                  ...(parentId && !row.parentExternalOrderId ? { parentExternalOrderId: parentId } : {}),
                  trackingNo: track,
                });
                matchedTargetIds.add(oid);
              }
            }
          }
          const rowsToUpload = forceReconcile
            ? [...targetedRows, ...merged.logisticsRows.filter((_r, ri) => !consumedRowIndices.has(ri))]
            : (targetedRows.length > 0 ? targetedRows : merged.logisticsRows);
          const notFoundSet = new Set<string>();
          for (const chunk of chunkArray(rowsToUpload, 250)) {
            const r = await this.opts.cloud.invoke<{ notFoundIds?: string[]; casConflictIds?: string[] }>("admin.importDouyinLogistics", { rows: chunk });
            for (const id of [...(r?.notFoundIds ?? []), ...(r?.casConflictIds ?? [])]) notFoundSet.add(String(id).trim());
          }
          for (const oid of matchedTargetIds) {
            if (!notFoundSet.has(oid)) unresolved.delete(oid);
          }
        }
        if (unresolved.size === 0) break;
      }
    }
    if (walPath) {
      const isPendingCp = (c: DispatchWeaverCheckpoint) => c.status === "submitting" || c.status === "pending_waybill_upload";
      const isResolvedCp = (c: DispatchWeaverCheckpoint) => c.targetOrderIds.every((oid) => !unresolved.has(oid));
      saveDispatchCheckpoints(
        walPath,
        loadDispatchCheckpoints(walPath).filter((c) => !isPendingCp(c) || !isResolvedCp(c)),
      );
    }
    if (unresolved.size > 0) {
      const byCheckpoint = new Map<string, { weaverId: string; weaverNo: string; checkpointKey: string; orderIds: Set<string> }>();
      for (const cp of pendingCps) {
        const stuckIds = cp.targetOrderIds.filter((oid) => unresolved.has(oid));
        if (stuckIds.length === 0) continue;
        const cpKey = cp.checkpointKey?.trim() || `dispatch:${cp.weaverId}:${[...cp.targetOrderIds].map((s) => s.trim()).filter(Boolean).sort().join(",")}`;
        const cur = byCheckpoint.get(cpKey) ?? { weaverId: cp.weaverId, weaverNo: cp.weaverNo, checkpointKey: cpKey, orderIds: new Set<string>() };
        for (const oid of stuckIds) cur.orderIds.add(oid);
        byCheckpoint.set(cpKey, cur);
      }
      const entries = [...byCheckpoint.values()].map((e) => ({
        weaverId: e.weaverId,
        weaverNo: e.weaverNo,
        orderIds: [...e.orderIds],
        checkpointKey: e.checkpointKey,
      }));
      throw new DispatchWalStuckError(entries);
    }
  }

  async executeDispatchWave(opts: WorkstationDispatchWaveOptions & { preferDirectRpc?: boolean } = {}): Promise<DispatchWaveResult> {
    if (!this.opts.cloud) throw new Error("执行 5 锁发件前必须连接云端后台接口");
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
      const queryIds = [...new Set(
        beforeGroups
          .filter((g) => !g.blockedReason)
          .flatMap((g) => [
            ...parseGroupOrderIds(g, true),
            ...(g.packages ?? []).flatMap((p) => p.parentExternalOrderIds ?? []).map((id) => stripSyntheticChildSuffix(id.trim())).filter(Boolean),
          ]),
      )];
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
    const pipelineEnabled = Boolean(this.opts.transport.supportsPipelinedSubmitHook);
    let pendingUpload: Promise<void> | null = null;
    const flushPending = async () => { if (!pendingUpload) return; const p = pendingUpload; pendingUpload = null; await p; };

    const res = await runDispatchWaveWriter(
      {
        transport: dispatchTransport,
        locators: this.getLocators(),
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
          const applyUploadRes = (res: { notFoundIds?: string[]; casConflictIds?: string[] } | undefined) => {
            const bad = new Set([...(res?.notFoundIds ?? []), ...(res?.casConflictIds ?? [])].map((s) => String(s).trim()).filter(Boolean));
            const okRows = exactRows.filter((r) => !bad.has(r.externalOrderId));
            for (const r of okRows) {
              immediateWaybillByOid.set(r.externalOrderId, { trackingNo: r.trackingNo, ...(r.carrierCode ? { carrierCode: r.carrierCode } : {}) });
            }
            const okSet = new Set(okRows.map((r) => r.externalOrderId));
            const allConfirmed = effectiveTargetOrderIds.length > 0 && effectiveTargetOrderIds.every((oid) => okSet.has(oid));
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
            const task = this.opts.cloud!.invoke<{ notFoundIds?: string[]; casConflictIds?: string[] }>("admin.importDouyinLogistics", { rows: exactRows }).then(applyUploadRes);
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
            const upRes = await this.opts.cloud!.invoke<{ notFoundIds?: string[]; casConflictIds?: string[] }>("admin.importDouyinLogistics", { rows: exactRows });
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
    const details = res.details ?? [];
    for (let idx = 0; idx < details.length; idx++) {
      const d = details[idx]!;
      if (d.outcome !== "submitted") continue;
      const g = groupsForWave.find((x) => x.weaverId === d.weaverId);
      const oids = g ? parseGroupOrderIds(g) : [];
      const failedSet = failedOrdersByWeaver.get(d.weaverId);
      const effectiveOids = failedSet ? oids.filter((oid) => !failedSet.has(oid)) : oids;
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
          const pkgResps = cap.responses.filter((r) => r.url.includes("/shopuser/power/getPackageList"));
          if (pkgResps.length === 0) continue;
          const validResps = assertMatchedJson(cap, "/shopuser/power/getPackageList", "发后运单回补核对", "包裹", "跳过无效响应并重试");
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
          if (/CAPTCHA_REQUIRED|AUTH_EXPIRED/i.test(errMsg(err))) throw err;
        }
      }
      if (recoveredRows.length > 0) {
        const failedBackfillIds = new Set<string>();
        for (const chunk of chunkArray(recoveredRows, 250)) {
          const r = await this.opts.cloud.invoke<{ notFoundIds?: string[]; casConflictIds?: string[] }>("admin.importDouyinLogistics", { rows: chunk });
          for (const id of [...(r?.notFoundIds ?? []), ...(r?.casConflictIds ?? [])]) failedBackfillIds.add(String(id).trim());
        }
        const confirmedRecovered = recoveredRows.filter((r) => !failedBackfillIds.has(r.externalOrderId));
        for (const badId of failedBackfillIds) {
          const dIdx = details.findIndex((d) => d.outcome === "submitted" && groupsForWave.some((x) => x.weaverId === d.weaverId && parseGroupOrderIds(x).includes(badId)));
          if (dIdx >= 0) pendingToDetail.set(badId, dIdx);
        }
        const recByOid = new Map(confirmedRecovered.map((r) => [r.externalOrderId, { trackingNo: r.trackingNo, ...(r.carrierCode ? { carrierCode: r.carrierCode } : {}) }]));
        for (const d of details) {
          if (d.outcome !== "submitted") continue;
          const g = groupsForWave.find((x) => x.weaverId === d.weaverId);
          const oids = g ? parseGroupOrderIds(g) : [];
          const failedSet = failedOrdersByWeaver.get(d.weaverId);
          const effectiveOids = failedSet ? oids.filter((oid) => !failedSet.has(oid)) : oids;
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
  }

  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    const nowSec = Math.floor(Date.now() / 1000);
    const checkAbort = () => { if (this.shouldAbortFn?.()) throw new Error("ABORTED: 收到停止指令，已中止包裹与运费对账"); };
    checkAbort();
    const parcelStopSec = Math.min(this.cutoffSec(nowSec, 14, this.syncCursors.parcelWatermarkSec), nowSec - 14 * 86400);
    const parcelCap = await this.captureEndpoint("parcelCenter", "包裹中心", { paginate: true, maxPages: 60, preferMaxPageSize: true, stopBeforeEpochSec: parcelStopSec });
    assertCaptureHealthy(parcelCap, "包裹中心");
    const parcelResps = assertMatchedJson(parcelCap, "/shopuser/power/getPackageList", "包裹中心", "包裹", "按 Fail-Closed 中止对账");
    if (parcelCap.truncated) throw new Error("包裹中心分页采集不完整（truncated），按 Fail-Closed 中止对账");
    checkAbort();
    const signedCap = await this.captureEndpoint("parcelCenter", "包裹中心(21天签收)", { paginate: true, maxPages: 60, preferMaxPageSize: true, packageState: "3", stopBeforeEpochSec: nowSec - 21 * 86400 });
    assertCaptureHealthy(signedCap, "包裹中心(21天签收)");
    const signedResps = assertMatchedJson(signedCap, "/shopuser/power/getPackageList", "包裹中心(21天签收)", "已签收包裹", "按 Fail-Closed 中止对账");
    if (signedCap.truncated) throw new Error("包裹中心 21 天签收分页采集不完整（truncated），按 Fail-Closed 中止对账");
    checkAbort();
    const billCap = await this.captureEndpoint("shippingBill", "运费账单", { paginate: true, maxPages: 60, preferMaxPageSize: true, stopBeforeEpochSec: this.cutoffSec(nowSec, 14, this.syncCursors.shippingBillWatermarkSec) });
    assertCaptureHealthy(billCap, "运费账单");
    const billResps = assertMatchedJson(billCap, "QuerySettlementList", "运费账单", "运费账单", "按 Fail-Closed 中止核对运费");
    if (billCap.truncated) throw new Error("运费账单分页采集不完整（truncated），按 Fail-Closed 中止核对运费");

    const parcelMerged = mergeDoudianParcelResponses([...parcelResps, ...signedResps]);
    const billMerged = mergeDoudianShippingBillResponses(billResps);
    if (billMerged.errors.length > 0) throw new Error(`运费账单解析失败（${billMerged.errors.slice(0, 3).join("；")}）`);

    let newlyPickedUp = parcelMerged.pickedUpCount, newlySigned = parcelMerged.signedCount;
    let anomaliesReported = parcelMerged.anomalyItems.length, billsReconciled = billMerged.bills.length, billsNotFound = 0;
    let parcelsNotFound = 0, parcelCasConflictCount = 0, billCasConflictCount = 0, billSkippedReversals = 0, billNegativeNetCount = 0;

    if (this.opts.cloud) {
      const uploadChunks = async <T, R>(chunks: readonly (readonly T[])[], action: string, key: string, onRes: (r: R) => void) => {
        for (const chunk of chunks) {
          if (chunk.length === 0) continue;
          onRes(await this.opts.cloud!.invoke<R>(action, { [key]: chunk }));
        }
      };
      let sumS = 0, sumSg = 0, sawS = false, sawSg = false, sumAnom = 0, sawAnom = false, sumUpd = 0, sawUpd = false;
      const failedLogisticsOrderIds = new Set<string>();
      await uploadChunks(
        chunkArray(parcelMerged.logisticsRows, 250),
        "admin.importDouyinLogistics",
        "rows",
        (r: { shippedUpdated?: number; signedUpdated?: number; notFoundIds?: string[]; casConflictIds?: string[] }) => {
          if (typeof r?.shippedUpdated === "number") { sawS = true; sumS += r.shippedUpdated; }
          if (typeof r?.signedUpdated === "number") { sawSg = true; sumSg += r.signedUpdated; }
          if (Array.isArray(r?.notFoundIds)) {
            parcelsNotFound += r.notFoundIds.length;
            for (const id of r.notFoundIds) failedLogisticsOrderIds.add(String(id).trim());
          }
          if (Array.isArray(r?.casConflictIds)) {
            parcelCasConflictCount += r.casConflictIds.length;
            for (const id of r.casConflictIds) failedLogisticsOrderIds.add(String(id).trim());
          }
        },
      );
      if (sawS) newlyPickedUp = sumS;
      if (sawSg) newlySigned = sumSg;
      const walPath = this.opts.dispatchCheckpointPath;
      if (walPath && parcelMerged.logisticsRows.length > 0) {
        const confirmedOrderIds = new Set<string>();
        for (const row of parcelMerged.logisticsRows) {
          const extId = String(row.externalOrderId ?? "").trim();
          const parentId = String(row.parentExternalOrderId ?? "").trim();
          if (!String(row.trackingNo ?? "").trim() || !extId) continue;
          if (failedLogisticsOrderIds.has(extId) || (parentId && failedLogisticsOrderIds.has(parentId))) continue;
          confirmedOrderIds.add(extId);
          if (parentId) confirmedOrderIds.add(parentId);
        }
        if (confirmedOrderIds.size > 0) {
          const existingCps = loadDispatchCheckpoints(walPath);
          const remainingCps = existingCps.filter((c) => {
            if (c.status !== "submitting" && c.status !== "pending_waybill_upload") return true;
            if (c.targetOrderIds.length === 0) return true;
            return !c.targetOrderIds.every((oid) => {
              const parentId = c.parentOrderIdByTarget?.[oid]?.trim();
              return confirmedOrderIds.has(oid) || Boolean(parentId && confirmedOrderIds.has(parentId));
            });
          });
          if (remainingCps.length !== existingCps.length) {
            saveDispatchCheckpoints(walPath, remainingCps);
          }
        }
      }
      await uploadChunks(chunkArray(parcelMerged.anomalyItems, 200), "admin.reportDoudianAnomalies", "items", (r: { ticketsCreated?: number }) => {
        if (typeof r?.ticketsCreated === "number") { sawAnom = true; sumAnom += r.ticketsCreated; }
      });
      if (sawAnom) anomaliesReported = sumAnom;
      if ((parcelMerged.cancelledTrackingNos?.length ?? 0) > 0) {
        try {
          const cancelledSet = new Set(parcelMerged.cancelledTrackingNos);
          const activeOrderSet = new Set(parcelMerged.logisticsRows.map((r) => r.externalOrderId));
          const shopId = this.getCurrentShopId();
          const qRes = await this.opts.cloud.invoke<{ groups?: DoudianDispatchGroupItem[] }>("admin.listDoudianDispatchQueue", {
            ...(shopId ? { doudianShopId: shopId } : {}),
            onlyEligibleNow: false,
          });
          for (const g of qRes?.groups ?? []) {
            for (const p of g.packages ?? []) {
              const tNo = String(p.trackingNo ?? "").trim();
              if (!tNo || p.shipmentStatus !== "pickup_scheduled" || !cancelledSet.has(tNo)) continue;
              if ((p.externalOrderIds ?? []).some((oid) => activeOrderSet.has(oid))) continue;
              try {
                await this.opts.cloud.invoke("admin.resetCancelledDouyinPickup", {
                  packageId: p.packageId,
                  trackingNo: tNo,
                  reason: "抖店包裹中心检测到运单已取消寄件，自动重置待重发",
                });
              } catch { /* ignore concurrent state change */ }
            }
          }
        } catch { /* non-blocking best-effort cancelled pickup reset */ }
      }
      for (const chunk of chunkShippingBillsByTrackingNo(billMerged.bills, 250)) {
        if (chunk.length === 0) continue;
        try {
          const r = await this.opts.cloud.invoke<{
            updatedCount?: number;
            notFoundTrackingNos?: string[];
            casConflictTrackingNos?: string[];
            skippedReversalCount?: number;
            negativeNetTrackingNos?: string[];
          }>("admin.reconcileDouyinShippingBills", { bills: chunk, tolerateNegativeNet: true });
          if (typeof r?.updatedCount === "number") { sawUpd = true; sumUpd += r.updatedCount; }
          if (Array.isArray(r?.notFoundTrackingNos)) billsNotFound += r.notFoundTrackingNos.length;
          if (Array.isArray(r?.casConflictTrackingNos)) billCasConflictCount += r.casConflictTrackingNos.length;
          if (typeof r?.skippedReversalCount === "number") billSkippedReversals += r.skippedReversalCount;
          if (Array.isArray(r?.negativeNetTrackingNos)) billNegativeNetCount += r.negativeNetTrackingNos.length;
        } catch (err) {
          if (/对账后净运费为负/.test(errMsg(err))) {
            billNegativeNetCount++;
            billCasConflictCount++;
            continue;
          }
          throw err;
        }
      }
      if (sawUpd) billsReconciled = sumUpd;
    }

    const nextParcelWm = parcelsNotFound > 0 || parcelCasConflictCount > 0
      ? undefined
      : (parcelCap.newestItemEpochSec ?? signedCap.newestItemEpochSec);
    const nextBillWm = billsNotFound > 0 || billCasConflictCount > 0 || billSkippedReversals > 0 || billNegativeNetCount > 0
      ? undefined
      : billCap.newestItemEpochSec;
    if (nextParcelWm || nextBillWm) {
      this.updateSyncCursors({ ...(nextParcelWm ? { parcelWatermarkSec: nextParcelWm } : {}), ...(nextBillWm ? { shippingBillWatermarkSec: nextBillWm } : {}) });
    }
    return {
      driver: "ego_cdp", newlyPickedUp, newlySigned, pickupScheduledOnly: parcelMerged.pickupScheduledOnlyCount,
      anomaliesReported, billsReconciled, billsNotFound, parcelsNotFound,
      billCasConflictCount: billCasConflictCount + billNegativeNetCount,
    };
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    const cap = await this.captureEndpoint("addressList", "地址库");
    if (cap.truncated) throw new Error(`地址库分页采集不完整（truncated，已读 ${cap.pagesCaptured ?? 0} 页），按 Fail-Closed 中止`);
    assertMatchedJson(cap, "/shopuser/tshopuser/getAfterSaleList", "地址库", "地址", "按 Fail-Closed 中止地址同步");
    const addressBook = mergeDoudianAddressBookResponses(cap.responses);
    let enriched = action;
    if (action.kind === "verify_delete_3locks" && action.inFlightPackageCount === undefined && (action.weaverId || action.weaverNo) && this.opts.cloud) {
      const shopId = this.getCurrentShopId();
      const pre = await this.opts.cloud.invoke<{ userExists?: boolean; canDelete?: boolean; inFlightPackageIds?: string[] }>("admin.checkWeaverAddressDeletePreflight", {
        ...(action.weaverId ? { userId: action.weaverId } : {}),
        ...(!action.weaverId && action.weaverNo ? { weaverNo: action.weaverNo } : {}),
        ...(shopId ? { doudianShopId: shopId } : {}),
        ...(action.allowDirtyAddressReplace ? { allowDirtyAddressReplace: true } : {}),
      });
      const failClosedNull = pre?.userExists === false || (pre?.canDelete === false && (!Array.isArray(pre?.inFlightPackageIds) || pre.inFlightPackageIds.length === 0));
      enriched = { ...action, inFlightPackageCount: failClosedNull ? null : (Array.isArray(pre?.inFlightPackageIds) ? pre.inFlightPackageIds.length : null) };
    }
    return runWeaverAddressSyncWriter(enriched, { transport: this.opts.transport, locators: this.getLocators(), addressBook });
  }

  async probeSessionAndAddressBook(): Promise<{ authRedirected: boolean; captchaDetected: boolean; finalUrl: string; addressBook: ParsedDoudianAddressBook }> {
    const cap = await this.captureEndpoint("addressList", "地址库", { paginate: true, maxPages: 25, noAutoRecover: true, skipHealthCheck: true });
    if (!cap.authRedirected && !cap.captchaDetected) {
      const bad = cap.responses.find((r) => r.status === 0 || r.status >= 500);
      if (bad) throw new Error(`地址库接口返回异常 HTTP ${bad.status}`);
      if (!cap.responses.some((r) => r.status === 200)) throw new Error("未捕获到有效的 HTTP 200 地址库响应，按 Fail-Closed 中止");
      assertMatchedJson(cap, "/shopuser/tshopuser/getAfterSaleList", "地址库探针", "地址", "按 Fail-Closed 中止探针");
      if (cap.truncated) throw new Error("地址库分页采集不完整（truncated），请重试探针");
    }
    return { authRedirected: cap.authRedirected, captchaDetected: cap.captchaDetected, finalUrl: cap.finalUrl, addressBook: mergeDoudianAddressBookResponses(cap.responses) };
  }

  async probeActiveAftersalesFast(): Promise<{ authRedirected: boolean; captchaDetected: boolean; activeRefundOrderIds: string[] }> {
    const cap = await this.captureEndpoint("aftersaleList", "快速售后探针", {
      paginate: true, maxPages: 10, preferMaxPageSize: true, noAutoRecover: true, skipHealthCheck: true,
      applyTimeStartSec: Math.floor(Date.now() / 1000) - 30 * 86400,
    });
    if (cap.authRedirected || cap.captchaDetected) {
      return { authRedirected: cap.authRedirected, captchaDetected: cap.captchaDetected, activeRefundOrderIds: [] };
    }
    const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "快速售后探针"));
    if (merged.unrecognizedStatusCount > 0) {
      throw new Error(`快速售后探针含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止核验`);
    }
    return {
      authRedirected: false, captchaDetected: false,
      activeRefundOrderIds: [...new Set(merged.rows.flatMap((r) => {
        const ext = r.externalOrderId?.trim();
        const parent = r.parentExternalOrderId?.trim();
        const isParentLevel = !parent || ext === parent;
        return [ext, ...(isParentLevel ? [parent] : [])].filter((s): s is string => Boolean(s));
      }))],
    };
  }

  async probeOnlinePostDomContract(): Promise<OnlinePostDomProbeResult | null> {
    return this.opts.transport.probeOnlinePostDom?.({ locators: this.getLocators().writers.onlinePost }) ?? null;
  }

  async recoverBrowserNetwork(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult | null> {
    return this.opts.transport.recoverBrowserNetwork?.(opts) ?? null;
  }

  async cancelScheduledPickup(params: { externalOrderId: string; trackingNo?: string; weaverNo?: string }): Promise<CancelPickupExecutionResult> {
    return this.opts.transport.cancelOnlinePostPickup?.({
      externalOrderId: params.externalOrderId,
      trackingNo: params.trackingNo,
      ...(params.weaverNo ? { weaverNo: params.weaverNo } : {}),
      locators: this.getLocators().writers.onlinePost,
    }) ?? { outcome: "cancel_failed", detail: "当前传输层未启用自动取消寄件能力，请人工去抖店取消" };
  }

  async executeAutoReshipTasks(opts?: {
    shouldAbort?: () => boolean;
    assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void;
    checkSameCloudEnv?: () => boolean;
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
    }>;
  }> {
    const details: Array<{
      packageId: string;
      weaverNo: string;
      oldTrackingNo: string;
      newTrackingNo?: string;
      newCarrierCode?: string;
      outcome: "reshipped" | "already_picked_up" | "cancel_failed" | "rebook_failed";
      reason?: string;
    }> = [];
    let attempted = 0, reshipped = 0, alreadyPickedUp = 0, failed = 0;
    const shouldAbort = () => Boolean(opts?.shouldAbort?.() || this.shouldAbortFn?.());
    if (!this.opts.cloud || shouldAbort()) {
      return { attempted, reshipped, alreadyPickedUp, failed, details };
    }
    if (opts?.checkSameCloudEnv && !opts.checkSameCloudEnv()) {
      throw new Error("CLOUD_ENV_MISMATCH: 云端环境已切换，中止自动换发");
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
        trackingNo: string;
        failedCarrierCode?: string;
        excludedCarriers?: string[];
        blockedCarriers?: string[];
        preferJdUrgentRelay?: boolean;
        reason?: string;
      }>;
    }>("admin.getCopilotStateSnapshot", cfg.doudianShopId ? { doudianShopId: cfg.doudianShopId } : {});
    const tasks = Array.isArray(snap?.autoReshipTasks) ? snap.autoReshipTasks : [];
    if (tasks.length === 0) {
      return { attempted, reshipped, alreadyPickedUp, failed, details };
    }
    if (hasSubmittingDispatchCheckpoint(this.opts.dispatchCheckpointPath)) {
      await this.reconcilePendingDispatchWal(false);
    }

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
    } catch {}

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
      if (targetOrderIds.length === 0 || !oldTrackingNo) {
        failed++;
        details.push({
          packageId: task.packageId, weaverNo, oldTrackingNo,
          outcome: "cancel_failed", reason: "自动换发任务缺少订单号或原运单号",
        });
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
      if (typeof this.opts.transport.queryAftersalesByOrderIds === "function") {
        const queryIds = [...new Set(targetOrderIds.flatMap((oid) => [stripSyntheticChildSuffix(oid), taskParentMap[oid]].filter((x): x is string => Boolean(x))))];
        if (queryIds.length > 0) {
          const cap = await this.opts.transport.queryAftersalesByOrderIds(queryIds);
          assertCaptureHealthy(cap, "换发取消前实时退单核对");
          const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "换发取消前实时退单核对"));
          if (merged.unrecognizedStatusCount > 0) {
            failed++;
            details.push({
              packageId: task.packageId, weaverNo, oldTrackingNo,
              outcome: "cancel_failed", reason: `换发取消前退单核对含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止`,
            });
            continue;
          }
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
        if (fallbackAftersaleScan.unrecognizedStatusCount > 0) {
          failed++;
          details.push({
            packageId: task.packageId, weaverNo, oldTrackingNo,
            outcome: "cancel_failed", reason: `换发取消前售后巡检含 ${fallbackAftersaleScan.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止`,
          });
          continue;
        }
        activeRefundRows = fallbackAftersaleScan.rows;
      }
      for (const r of activeRefundRows) {
        const ext = r.externalOrderId?.trim();
        const parent = r.parentExternalOrderId?.trim();
        if (ext) liveRefundedOrderIds.push(ext);
        if (parent && (!ext || ext === parent)) liveRefundedOrderIds.push(parent);
      }
      const refundSet = new Set(liveRefundedOrderIds);
      const hasTargetRefund = targetOrderIds.some((oid) =>
        refundSet.has(oid) || refundSet.has(stripSyntheticChildSuffix(oid)) || Boolean(taskParentMap[oid] && refundSet.has(taskParentMap[oid]!)),
      );
      if (hasTargetRefund) {
        const matchedRows = activeRefundRows.filter((r) => {
          const ext = r.externalOrderId?.trim() ?? "";
          const parent = r.parentExternalOrderId?.trim() ?? "";
          return targetOrderIds.some((oid) => {
            const stripped = stripSyntheticChildSuffix(oid);
            const mappedParent = taskParentMap[oid];
            return ext === oid || ext === stripped || (Boolean(mappedParent) && (ext === mappedParent || parent === mappedParent));
          });
        });
        if (matchedRows.length > 0) {
          await commitDouyinBatchToCloud({
            cloud: this.opts.cloud,
            orderRows: [],
            refundRows: matchedRows,
            doudianShopId: cfg.doudianShopId,
            chunkSize: 250,
            autoDispatchNow: false,
            skipWhenAllEmpty: true,
          });
        }
        failed++;
        details.push({
          packageId: task.packageId, weaverNo, oldTrackingNo,
          outcome: "cancel_failed", reason: "换发取消前实时退单核对命中活跃售后，已阻止取消重约并同步售后状态",
        });
        continue;
      }

      opts?.assertWriteAllowed?.("cancel_pickup", weaverNo);
      const cancelTargetOrderId = taskParentMap[targetOrderIds[0]!] ?? targetOrderIds[0]!;
      const cRes = await this.cancelScheduledPickup({
        externalOrderId: cancelTargetOrderId,
        trackingNo: oldTrackingNo,
        ...(weaverNo ? { weaverNo } : {}),
      });
      if (cRes.outcome !== "cancelled" && /AUTH_EXPIRED|CAPTCHA_REQUIRED/i.test(cRes.detail ?? "")) {
        throw new Error(cRes.detail);
      }
      if (cRes.outcome === "already_picked_up") {
        try {
          const up = await this.opts.cloud.invoke<{ notFoundIds?: string[]; casConflictIds?: string[] }>("admin.importDouyinLogistics", {
            rows: targetOrderIds.map((externalOrderId) => ({
              externalOrderId,
              ...(taskParentMap[externalOrderId] ? { parentExternalOrderId: taskParentMap[externalOrderId] } : {}),
              trackingNo: oldTrackingNo,
              ...(task.failedCarrierCode ? { carrierCode: task.failedCarrierCode } : {}),
              pickedUpAtMs: nowFn(),
            })),
          });
          if ((up?.notFoundIds?.length ?? 0) > 0 || (up?.casConflictIds?.length ?? 0) > 0) {
            failed++;
            details.push({
              packageId: task.packageId, weaverNo, oldTrackingNo,
              outcome: "cancel_failed", reason: `包裹已揽收但云端未命中或冲突（notFound=${(up?.notFoundIds ?? []).join(",")}, conflict=${(up?.casConflictIds ?? []).join(",")}）`,
            });
            continue;
          }
        } catch (err) {
          const fc = classifyWorkstationFault(err).code;
          if (fc === "DOUDIAN_AUTH_EXPIRED" || fc === "CLOUD_AUTH_EXPIRED" || fc === "DOUDIAN_RISK_CHALLENGE" || fc === "DOUDIAN_RATE_LIMITED") throw err;
          failed++;
          details.push({
            packageId: task.packageId, weaverNo, oldTrackingNo,
            outcome: "cancel_failed", reason: `包裹已揽收但云端同步揽收状态失败：${errMsg(err)}`,
          });
          continue;
        }
        alreadyPickedUp++;
        details.push({
          packageId: task.packageId, weaverNo, oldTrackingNo,
          outcome: "already_picked_up", reason: cRes.detail,
        });
        continue;
      }
      if (cRes.outcome !== "cancelled") {
        failed++;
        details.push({
          packageId: task.packageId, weaverNo, oldTrackingNo,
          outcome: "cancel_failed", reason: cRes.detail,
        });
        continue;
      }

      const reshipCpKey = `reship:${task.packageId}`;
      const recordCancelOnly = async (reason: string): Promise<{ ok: true } | { ok: false; error: string }> => {
        try {
          await this.opts.cloud!.invoke("admin.recordAutoReshipCancelOnly", {
            packageId: task.packageId,
            ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
            reason,
          });
          return { ok: true };
        } catch (err) {
          if (classifyWorkstationFault(err).code === "CLOUD_AUTH_EXPIRED") throw err;
          return { ok: false, error: errMsg(err) };
        }
      };

      if (shouldAbort()) {
        const cancelOnlyRes = await recordCancelOnly("收到停止指令，取消原运单后未执行重约");
        const cancelOnlyWarn = cancelOnlyRes.ok
          ? ""
          : `（警告：原运单已在抖店取消，但上报云端 recordAutoReshipCancelOnly 失败：${cancelOnlyRes.error}）`;
        failed++;
        details.push({
          packageId: task.packageId, weaverNo, oldTrackingNo,
          outcome: "rebook_failed", reason: `收到停止指令，取消原运单后未执行重约，已降级待重约${cancelOnlyWarn}`,
        });
        break;
      }
      if (opts?.checkSameCloudEnv && !opts.checkSameCloudEnv()) {
        await recordCancelOnly("云端环境切换，取消原运单后未执行重约");
        throw new Error("CLOUD_ENV_MISMATCH: 云端环境已切换，中止自动换发重约");
      }

      try {
        opts?.assertWriteAllowed?.("dispatch_submit", weaverNo);
      } catch (err) {
        await recordCancelOnly(`写防火墙拦截重约：${errMsg(err)}`);
        throw err;
      }

      const excludedCarriers = [...new Set([
        ...(task.excludedCarriers ?? []),
        ...(task.failedCarrierCode ? [task.failedCarrierCode] : []),
      ].map((s) => String(s ?? "").trim()).filter(Boolean))];
      const blockedCarriers = [...new Set((task.blockedCarriers ?? []).map((s) => String(s ?? "").trim()).filter(Boolean))];

      const exec = await this.opts.transport.executeOnlinePostGroup({
        input: {
          weaverId: task.weaverId,
          weaverNo,
          doudianAddressAlias: task.doudianAddressAlias,
          targetOrderIds,
          ...(hasTaskParentMap ? { parentOrderIdByTarget: taskParentMap } : {}),
          primaryCarrier: cfg.primaryCarrier,
          fallbackCarrier: cfg.fallbackCarrier,
          ...(blockedCarriers.length > 0 ? { blockedCarriers } : {}),
          ...(excludedCarriers.length > 0 ? { excludedCarriers } : {}),
          preferJdUrgentRelay: Boolean(task.preferJdUrgentRelay),
          maxFreightFen: cfg.maxFreightFen,
          knownRefundedOrderIds: liveRefundedOrderIds,
          mode: "full_auto",
          preferDirectRpc: cfg.onlinePostDirectRpc,
        },
        locators: this.getLocators().writers.onlinePost,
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
                  status: "submitting",
                  updatedAt: nowFn(),
                });
              },
            }
          : {}),
      });

      if (exec.authRedirected || exec.captchaDetected) {
        if (!exec.submitted && !exec.ambiguous) {
          if (this.opts.dispatchCheckpointPath) {
            removeDispatchCheckpoint(this.opts.dispatchCheckpointPath, task.weaverId, { checkpointKey: reshipCpKey });
          }
          await recordCancelOnly(exec.error || (exec.authRedirected ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED"));
        }
        throw new Error(exec.error || (exec.authRedirected ? "AUTH_EXPIRED: 自动换发重约期间抖店登录已失效" : "CAPTCHA_REQUIRED: 自动换发重约期间触发抖店安全验证"));
      }

      const hasPartialFailure = !exec.ok || Boolean(exec.ambiguous) || Boolean(exec.failedOrderIds && exec.failedOrderIds.length > 0);
      const matchedWaybill = (exec.capturedWaybills ?? []).find(
        (w) => targetOrderIds.includes(w.externalOrderId.trim()) && w.trackingNo.trim() && w.trackingNo.trim() !== oldTrackingNo,
      );
      let newTrackingNo = matchedWaybill?.trackingNo.trim()
        || exec.capturedTrackingNos.map((t) => t.trim()).find((t) => Boolean(t) && t !== oldTrackingNo);
      let newCarrierCode = matchedWaybill?.carrierCode?.trim()
        || normalizeCarrierCode(exec.secondSnapshot?.selectedCarrierText || exec.firstSnapshot?.selectedCarrierText);

      if (exec.submitted && !hasPartialFailure && !newTrackingNo) {
        const candidateTokens = new Set(targetOrderIds.flatMap((oid) => [oid, stripSyntheticChildSuffix(oid), taskParentMap[oid]].filter((x): x is string => Boolean(x))));
        for (const delayMs of this.opts.waybillRetryDelaysMs ?? [0, 1200, 2500]) {
          if (newTrackingNo || shouldAbort()) break;
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          try {
            const pcCap = await this.captureEndpoint("parcelCenter", "换发重约运单回补", {
              paginate: true, maxPages: 3, noAutoRecover: true, skipHealthCheck: true,
            });
            const pcMerged = mergeDoudianParcelResponses(pcCap.responses);
            const recovered = pcMerged.logisticsRows.find((r) => {
              const tn = String(r.trackingNo ?? "").trim();
              const oidHit = candidateTokens.has(r.externalOrderId.trim()) || Boolean(r.parentExternalOrderId && candidateTokens.has(r.parentExternalOrderId.trim()));
              return oidHit && Boolean(tn) && tn !== oldTrackingNo;
            });
            if (recovered?.trackingNo) {
              newTrackingNo = recovered.trackingNo.trim();
              if (!newCarrierCode && recovered.carrierCode) newCarrierCode = recovered.carrierCode;
            }
          } catch {}
        }
      }

      if (exec.submitted && !hasPartialFailure && newTrackingNo) {
        if (this.opts.dispatchCheckpointPath) {
          upsertDispatchCheckpoint(this.opts.dispatchCheckpointPath, {
            checkpointKey: reshipCpKey,
            weaverId: task.weaverId,
            weaverNo,
            targetOrderIds: [...targetOrderIds],
            ...(hasTaskParentMap ? { parentOrderIdByTarget: taskParentMap } : {}),
            status: "pending_waybill_upload",
            trackingNos: [newTrackingNo],
            waybills: targetOrderIds.map((oid) => ({
              externalOrderId: oid,
              trackingNo: newTrackingNo!,
              ...(newCarrierCode ? { carrierCode: newCarrierCode } : {}),
            })),
            updatedAt: nowFn(),
          });
        }
        try {
          await this.opts.cloud.invoke("admin.recordAutoReship", {
            packageId: task.packageId,
            ...(task.failedCarrierCode ? { failedCarrierCode: task.failedCarrierCode } : {}),
            newTrackingNo,
            ...(newCarrierCode ? { newCarrierCode } : {}),
          });
          if (this.opts.dispatchCheckpointPath) {
            removeDispatchCheckpoint(this.opts.dispatchCheckpointPath, task.weaverId, { checkpointKey: reshipCpKey });
          }
          reshipped++;
          details.push({
            packageId: task.packageId,
            weaverNo,
            oldTrackingNo,
            newTrackingNo,
            ...(newCarrierCode ? { newCarrierCode } : {}),
            outcome: "reshipped",
            ...(task.reason ? { reason: task.reason } : {}),
          });
        } catch (err) {
          const fc = classifyWorkstationFault(err).code;
          if (fc === "DOUDIAN_AUTH_EXPIRED" || fc === "CLOUD_AUTH_EXPIRED" || fc === "DOUDIAN_RISK_CHALLENGE" || fc === "DOUDIAN_RATE_LIMITED") throw err;
          if (/INVALID_STATE_TRANSITION|状态已变更|已取消|售后/.test(errMsg(err))) {
            const cancelNewRes = await this.cancelScheduledPickup({
              externalOrderId: cancelTargetOrderId,
              trackingNo: newTrackingNo,
              ...(weaverNo ? { weaverNo } : {}),
            }).catch(() => undefined);
            if (cancelNewRes?.outcome === "cancelled" && this.opts.dispatchCheckpointPath) {
              removeDispatchCheckpoint(this.opts.dispatchCheckpointPath, task.weaverId, { checkpointKey: reshipCpKey });
            }
          }
          failed++;
          details.push({
            packageId: task.packageId,
            weaverNo,
            oldTrackingNo,
            newTrackingNo,
            ...(newCarrierCode ? { newCarrierCode } : {}),
            outcome: "rebook_failed",
            reason: `新运单 ${newTrackingNo} 已生成但云端登记换发失败：${errMsg(err)}`,
          });
        }
      } else {
        let cancelOnlyWarn = "";
        if (!exec.submitted && !exec.ambiguous) {
          if (this.opts.dispatchCheckpointPath) {
            removeDispatchCheckpoint(this.opts.dispatchCheckpointPath, task.weaverId, { checkpointKey: reshipCpKey });
          }
          const cancelOnlyRes = await recordCancelOnly(exec.error || "换发重约未通过安全锁或下单失败");
          if (!cancelOnlyRes.ok) {
            cancelOnlyWarn = `（警告：原运单已在抖店取消，但上报云端 recordAutoReshipCancelOnly 失败：${cancelOnlyRes.error}）`;
          }
        }
        failed++;
        const baseReason = hasPartialFailure
          ? (exec.failedOrderIds?.length ? `换发重约部分订单失败（${exec.failedOrderIds.join(",")}），已阻断换发落库，请人工核对` : (exec.error || "换发重约结果未确认或部分失败，已阻断落库"))
          : (exec.error || (exec.submitted ? "换发重约已提交但未回读到新运单号，请人工核对" : "换发重约未通过安全锁或下单失败，已降级待重约"));
        details.push({
          packageId: task.packageId,
          weaverNo,
          oldTrackingNo,
          outcome: "rebook_failed",
          reason: `${baseReason}${cancelOnlyWarn}`,
        });
      }
    }

    return { attempted, reshipped, alreadyPickedUp, failed, details };
  }

  async dryRunOnlinePostSingleOrder(params: {
    group: DoudianDispatchGroupItem;
    orderId: string;
    liveRefundedOrderIds: readonly string[];
  }): Promise<{
    ok: boolean; orderId: string; weaverId: string; weaverNo: string; doudianAddressAlias: string;
    selectedAddressText: string; selectedCarrierText: string; estimatedFreightFen: number | null;
    maxFreightFen: number; allGatesGreen: boolean; blockingReasons: string[]; submitted: boolean; resetDone: boolean;
  }> {
    const cfg = this.getDispatchConfig();
    const excluded = [...new Set((params.group.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];
    const groupParentMap = buildParentOrderIdByTarget(params.group);
    const singleParentMap = groupParentMap[params.orderId] ? { [params.orderId]: groupParentMap[params.orderId]! } : undefined;
    const exec = await this.opts.transport.executeOnlinePostGroup({
      input: {
        weaverId: params.group.weaverId, weaverNo: params.group.weaverNo, doudianAddressAlias: params.group.doudianAddressAlias,
        targetOrderIds: [params.orderId],
        ...(singleParentMap ? { parentOrderIdByTarget: singleParentMap } : {}),
        primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
        blockedCarriers: params.group.blockedCarriers, ...(excluded.length > 0 ? { excludedCarriers: excluded } : {}),
        preferJdUrgentRelay: params.group.preferJdUrgentRelay, maxFreightFen: cfg.maxFreightFen,
        knownRefundedOrderIds: [...params.liveRefundedOrderIds], mode: "assist_fill", dryRunReset: true,
      },
      locators: this.getLocators().writers.onlinePost,
    });

    const { gate1, doubleSnapshotFailReason } = evaluateDispatchSnapshots({
      targetOrderIds: [params.orderId], group: params.group, primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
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
  }
}
