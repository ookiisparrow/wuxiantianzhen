import {
  evaluatePageCaptureOverflow,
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
  commitDouyinBatchToCloud,
  evaluateDispatchSnapshots,
  evaluateStockSyncNeed,
  filterDispatchGroups,
  parseGroupOrderIds,
} from "../domainHelpers.ts";
import type {
  BrowserRecoveryResult,
  CancelPickupExecutionResult,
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
import {
  DispatchWalStuckError,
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
      } catch {}
    }
  }
  return cards;
}

function assertBizOk(obj: Record<string, unknown>, label: string, noun: string, failMsg: string): void {
  const errCode = obj.err_no ?? obj.errno ?? obj.st ?? obj.code;
  const codeStr = errCode === undefined || errCode === null ? "" : String(errCode).trim();
  if (codeStr && codeStr !== "0") {
    const msg = String(obj.msg ?? obj.message ?? obj.sub_msg ?? `错误码 ${codeStr}`);
    throw new Error(`${label}${noun}接口返回错误（${msg}），${failMsg}`);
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
): { groups: DoudianDispatchGroupItem[]; isolatedDetails: NonNullable<DispatchWaveResult["details"]> } {
  if (refundedSet.size === 0) return { groups: [...groups], isolatedDetails: [] };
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
      const healthyUnscheduled = healthyPkgs.filter((p) => !(p.shipmentStatus === "pickup_scheduled" || Boolean(p.trackingNo)));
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
  let maxTotal = 0, totalRawItems = 0;
  for (const r of matched) {
    const body = r.body as Record<string, unknown>;
    const rawItems = Array.isArray(body.data) ? body.data : isRecord(body.data) && Array.isArray(body.data.list) ? body.data.list : null;
    if (!rawItems) {
      throw new Error(`${label}订单接口响应缺少 data/list 列表字段，${failMsg}`);
    }
    totalRawItems += rawItems.length;
    const t = Number((isRecord(body.data) ? (body.data.total ?? body.data.count) : undefined) ?? body.total ?? body.count ?? 0);
    if (Number.isFinite(t) && t > maxTotal) maxTotal = t;
  }
  const cleanWatermark = orderCap.stopReason === "watermark_reached" && !orderCap.truncated;
  if (orderCap.truncated || (!cleanWatermark && maxTotal > 0 && totalRawItems < maxTotal)) {
    throw new Error(`${label}订单分页采集不完整（已读 ${totalRawItems} / 总计 ${maxTotal || "?"}，truncated=${Boolean(orderCap.truncated)}），${failMsg}（建议切定时导出 CSV 模式）`);
  }
  return matched;
}

export function assertValidAftersaleCapture(afterCap: PassiveCaptureResult, label: string): PassiveCaptureResult["responses"] {
  const failMsg = "按 Fail-Closed 中止防漏拦退单";
  const matched = assertMatchedJson(afterCap, "/after_sale/pc/list", label, "售后", failMsg);
  let maxTotal = 0, totalRawItems = 0, sumFirstPageTotals = 0, firstPageCount = 0;
  for (const r of matched) {
    const body = r.body as Record<string, unknown>;
    const data = isRecord(body.data) ? body.data : body;
    const rawItems = Array.isArray(data.items) ? data.items : Array.isArray(data.list) ? data.list : Array.isArray(body.data) ? body.data : null;
    if (!rawItems) throw new Error(`${label}售后接口响应缺少 items/list 列表字段，${failMsg}`);
    totalRawItems += rawItems.length;
    const t = Number(data.total ?? data.count ?? body.total ?? body.count ?? 0);
    const validT = Number.isFinite(t) && t > 0 ? t : 0;
    if (validT > maxTotal) maxTotal = validT;
    if (isFirstPageUrl(r.url) && validT > 0) {
      firstPageCount++;
      sumFirstPageTotals += validT;
    }
  }
  const reportedTotal = typeof afterCap.totalReported === "number" && Number.isFinite(afterCap.totalReported) ? afterCap.totalReported : 0;
  const expectedTotal = Math.max(maxTotal, reportedTotal, firstPageCount > 1 ? sumFirstPageTotals : 0);
  const cleanWatermark = afterCap.stopReason === "watermark_reached" && !afterCap.truncated;
  if (afterCap.truncated || (!cleanWatermark && expectedTotal > 0 && totalRawItems < expectedTotal)) {
    const csvHint = afterCap.overflowSuggestedCsv || expectedTotal > 800 ? "（单量超页面直抓阈值，建议切定时导出 CSV 模式）" : "";
    throw new Error(`${label}售后分页采集不完整（已读 ${totalRawItems} / 总计 ${expectedTotal || "?"}，truncated=${Boolean(afterCap.truncated)}），${failMsg}${csvHint}`);
  }
  return matched;
}

export class DoudianEgoCdpDriver implements SalesChannelPort {
  readonly driverKind = "ego_cdp" as const;
  private readonly opts: EgoCdpDriverOptions;
  private readonly locators: DoudianLocatorsConfig;
  private readonly learnedProductIdBySku = new Map<string, string>();
  private readonly unmatchedSkuUntil = new Map<string, number>();
  private syncCursors: SyncCursorsState;
  private shouldAbortFn?: () => boolean;

  constructor(opts: EgoCdpDriverOptions) {
    this.opts = opts;
    this.shouldAbortFn = opts.shouldAbort;
    this.locators = opts.locators ?? loadEffectiveLocators(opts.overridePath);
    this.syncCursors = { ...(opts.initialSyncCursors ?? {}) };
    for (const [k, v] of Object.entries(opts.initialLearnedProductIds ?? {})) {
      const sku = k.trim().toUpperCase(), pid = String(v ?? "").trim();
      if (sku && pid) this.learnedProductIdBySku.set(sku, pid);
    }
  }

  setShouldAbort(fn: (() => boolean) | undefined): void { this.shouldAbortFn = fn; }
  getLearnedProductIds(): Record<string, string> { return Object.fromEntries(this.learnedProductIdBySku.entries()); }
  private getCurrentShopId(): string | undefined { return this.opts.getLiveConfig?.()?.doudianShopId?.trim() || this.opts.doudianShopId?.trim() || undefined; }

  private getDispatchConfig() {
    const live = this.opts.getLiveConfig?.();
    return {
      doudianShopId: this.getCurrentShopId(),
      primaryCarrier: live?.primaryCarrier ?? this.opts.primaryCarrier ?? "韵达快递",
      fallbackCarrier: live?.fallbackCarrier ?? this.opts.fallbackCarrier ?? "中通快递",
      maxFreightFen: live?.maxFreightFen ?? this.opts.maxFreightFen ?? 600,
      onlinePostDirectRpc: live?.onlinePostDirectRpc ?? true,
    };
  }

  private async rememberSkuProductIds(map?: Record<string, string>): Promise<void> {
    if (!map) return;
    const newlyBound: Array<{ skuCode: string; doudianProductId: string }> = [];
    for (const [k, v] of Object.entries(map)) {
      const sku = k.trim().toUpperCase(), pid = String(v ?? "").trim();
      if (sku && pid && this.learnedProductIdBySku.get(sku) !== pid) {
        this.learnedProductIdBySku.set(sku, pid);
        newlyBound.push({ skuCode: sku, doudianProductId: pid });
      }
    }
    if (newlyBound.length === 0) return;
    this.opts.onLearnedProductIds?.(this.getLearnedProductIds());
    if (this.opts.cloud) {
      for (const item of newlyBound) {
        try { await this.opts.cloud.invoke("admin.bindStyleDoudianProduct", item); } catch {}
      }
    }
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
    const ep = this.locators.passiveJsonEndpoints[key];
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

  async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot | null> { return this.opts.transport.runDeltaProbe?.() ?? null; }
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
        const ep = this.locators.passiveJsonEndpoints[key];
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
      transport: this.opts.transport, locators: this.locators,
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
      return runStockDrawerSyncWriter(enriched, { transport: this.opts.transport, locators: this.locators, currentProducts: products, shouldAbort: this.shouldAbortFn });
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
        fallbackTargets.push({ ...target, targetStock: effectiveTarget, productId });
      } else {
        recordMismatch(target.skuCode, productId, currentStock, effectiveTarget, upd.error ?? `读回库存 ${upd.readbackStock ?? "未知"} !== 目标 ${effectiveTarget}`);
      }
    }

    if (Object.keys(discoveredSkuMap).length > 0) await this.rememberSkuProductIds(discoveredSkuMap);
    if (fallbackTargets.length > 0 && !this.shouldAbortFn?.()) {
      const fb = await runStockDrawerSyncWriter(fallbackTargets, { transport: this.opts.transport, locators: this.locators, currentProducts: products, shouldAbort: this.shouldAbortFn });
      updated += fb.updated; skippedAligned += fb.skippedAligned;
      readbackMismatches.push(...fb.readbackMismatches); details.push(...fb.details);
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
          this.syncCursors.aftersaleWatermarkSec;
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
    if (!skipOrderList) {
      orderCap = await this.captureEndpoint("orderList", "订单列表", { paginate: true, maxPages: 50, preferMaxPageSize: true });
      const merged = mergeDoudianOrderResponses(assertValidOrderCapture(orderCap, "抓单拦退"));
      skippedMissingSkuCount = merged.skippedMissingSkuCount;
      await this.rememberSkuProductIds(merged.skuProductIds);
      if (skippedMissingSkuCount === 0) orderRows = merged.rows;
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

    if (this.opts.cloud) {
      if (refundRows.length > 0) {
        const cardMap = await batchLookupFulfillmentCards(this.opts.cloud, refundRows.map((rr) => rr.externalOrderId), this.shouldAbortFn);
        for (const rr of refundRows) {
          const card = cardMap.get(rr.externalOrderId);
          if (card?.found && card.isMakingOrPast) { highRiskMakingRefunds.push(rr.externalOrderId); highRiskMakingRefundCards[rr.externalOrderId] = card; }
        }
      }
      committedSummary = await commitDouyinBatchToCloud({
        cloud: this.opts.cloud,
        orderRows: skippedMissingSkuCount > 0 ? [] : orderRows,
        refundRows,
        closedRefundExternalIds: afterMerged.closedOrderIds ?? [],
        doudianShopId: this.getCurrentShopId(),
        chunkSize: 250,
        closedChunkSize: 500,
        autoDispatchNow: skippedMissingSkuCount === 0,
        skipWhenAllEmpty: skippedMissingSkuCount > 0,
      });
    }

    const nextWm = afterCap.newestItemEpochSec ?? (refundRows.length > 0 || (afterCap.pagesCaptured ?? 0) > 0 ? nowSec : undefined);
    if (nextWm) this.updateSyncCursors({ aftersaleWatermarkSec: nextWm });
    if (skippedMissingSkuCount > 0) {
      throw new Error(`抓单发现 ${skippedMissingSkuCount} 笔订单缺商家编码，按 Fail-Closed 中止入库，请先到抖店补全商品商家编码`);
    }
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

  async executeDispatchWave(opts: WorkstationDispatchWaveOptions & { preferDirectRpc?: boolean } = {}): Promise<DispatchWaveResult> {
    if (!this.opts.cloud) throw new Error("执行 5 锁发件前必须连接云端后台接口");
    const walPath = this.opts.dispatchCheckpointPath;
    const nowSec = Math.floor(Date.now() / 1000);

    if (opts.reconcileBeforeDispatch || hasSubmittingDispatchCheckpoint(walPath)) {
      const pendingCps = walPath ? loadDispatchCheckpoints(walPath).filter((c) => c.status === "submitting" || c.status === "pending_waybill_upload") : [];
      const replayedOrderIds = new Set<string>();
      const savedRows = pendingCps.flatMap((cp) => (cp.waybills ?? []).filter((w) => w.externalOrderId && w.trackingNo).map((w) => ({ externalOrderId: w.externalOrderId, trackingNo: w.trackingNo })));
      if (savedRows.length > 0) {
        for (const chunk of chunkArray(savedRows, 250)) await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
        for (const w of savedRows) replayedOrderIds.add(w.externalOrderId);
      }
      const unresolved = new Set(pendingCps.flatMap((cp) => cp.targetOrderIds).filter((oid) => !replayedOrderIds.has(oid)));
      if (opts.reconcileBeforeDispatch || unresolved.size > 0) {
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
            for (const chunk of chunkArray(merged.logisticsRows, 250)) await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
            const matchedRowIds = new Set<string>();
            for (const row of merged.logisticsRows) {
              if (!row.trackingNo) continue;
              if (row.externalOrderId) matchedRowIds.add(row.externalOrderId);
              if (row.parentExternalOrderId) matchedRowIds.add(row.parentExternalOrderId);
            }
            for (const oid of [...unresolved]) {
              if (matchedRowIds.has(oid) || matchedRowIds.has(stripSyntheticChildSuffix(oid))) unresolved.delete(oid);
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
        const byWeaver = new Map<string, { weaverId: string; weaverNo: string; orderIds: Set<string> }>();
        for (const cp of pendingCps) {
          const stuckIds = cp.targetOrderIds.filter((oid) => unresolved.has(oid));
          if (stuckIds.length === 0) continue;
          const cur = byWeaver.get(cp.weaverId) ?? { weaverId: cp.weaverId, weaverNo: cp.weaverNo, orderIds: new Set<string>() };
          for (const oid of stuckIds) cur.orderIds.add(oid);
          byWeaver.set(cp.weaverId, cur);
        }
        const entries = [...byWeaver.values()].map((e) => ({ weaverId: e.weaverId, weaverNo: e.weaverNo, orderIds: [...e.orderIds] }));
        throw new DispatchWalStuckError(entries);
      }
    }

    const cfg = this.getDispatchConfig();
    const preferDirectRpc = opts.preferDirectRpc ?? cfg.onlinePostDirectRpc;
    const afterStart30dSec = nowSec - 30 * 86400;

    const runFullAftersaleScan = async (): Promise<string[]> => {
      const cap = await this.captureEndpoint("aftersaleList", "发前实时退单巡检", {
        paginate: true, maxPages: 30, preferMaxPageSize: true, stopBeforeEpochSec: afterStart30dSec, applyTimeStartSec: afterStart30dSec,
      });
      const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "发前退单巡检"));
      if (merged.unrecognizedStatusCount > 0) throw new Error(`发前退单巡检含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
      if (cap.newestItemEpochSec) this.updateSyncCursors({ aftersaleWatermarkSec: cap.newestItemEpochSec });
      return [...new Set(merged.rows.flatMap((x) => [x.externalOrderId, x.parentExternalOrderId].filter((s): s is string => Boolean(s))))];
    };
    const fetchQueue = () =>
      this.opts.cloud!.invoke<{ groups: DoudianDispatchGroupItem[] }>("admin.listDoudianDispatchQueue", {
        ...(cfg.doudianShopId ? { doudianShopId: cfg.doudianShopId } : {}), onlyEligibleNow: !opts.singleWeaverId,
      });

    let queueRes: { groups: DoudianDispatchGroupItem[] };
    let liveRefundedOrderIds: string[];
    let isolatedRefundDetails: NonNullable<DispatchWaveResult["details"]> = [];
    let groupsForWave: DoudianDispatchGroupItem[];
    if (typeof this.opts.transport.queryAftersalesByOrderIds === "function") {
      queueRes = await fetchQueue();
      const queryIds = [...new Set(
        filterDispatchGroups(queueRes.groups ?? [], opts)
          .filter((g) => !g.blockedReason)
          .flatMap((g) => [
            ...parseGroupOrderIds(g, true),
            ...(g.packages ?? []).flatMap((p) => p.parentExternalOrderIds ?? []).map((id) => stripSyntheticChildSuffix(id.trim())).filter(Boolean),
          ]),
      )];
      const refundedSet = new Set<string>();
      const detectedRefundByExt = new Map<string, ParsedAftersaleRow>();
      if (queryIds.length > 0) {
        for (const chunk of chunkArray(queryIds, 160)) {
          const cap = await this.opts.transport.queryAftersalesByOrderIds(chunk);
          assertCaptureHealthy(cap, "发前精准退单核对");
          const merged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(cap, "发前精准退单核对"));
          if (merged.unrecognizedStatusCount > 0) throw new Error(`发前精准退单核对含 ${merged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
          for (const r of merged.rows) {
            if (r.externalOrderId) {
              refundedSet.add(r.externalOrderId);
              detectedRefundByExt.set(r.externalOrderId, r);
            }
            if (r.parentExternalOrderId) refundedSet.add(r.parentExternalOrderId);
          }
        }
      }
      liveRefundedOrderIds = [...refundedSet];
      if (detectedRefundByExt.size > 0 && this.opts.cloud) {
        await commitDouyinBatchToCloud({
          cloud: this.opts.cloud,
          orderRows: [],
          refundRows: [...detectedRefundByExt.values()],
          doudianShopId: cfg.doudianShopId,
          chunkSize: 250,
          autoDispatchNow: false,
          skipWhenAllEmpty: true,
        });
        queueRes = await fetchQueue();
      }
      const scopedGroups = filterDispatchGroups(queueRes.groups ?? [], opts);
      const isolated = isolateRefundedDispatchGroups(scopedGroups, refundedSet);
      groupsForWave = isolated.groups;
      isolatedRefundDetails = isolated.isolatedDetails;
    } else {
      liveRefundedOrderIds = await runFullAftersaleScan();
      queueRes = await fetchQueue();
      groupsForWave = queueRes.groups ?? [];
    }

    const dispatchTransport: EgoBrowserTransport = preferDirectRpc
      ? this.opts.transport
      : {
          ...this.opts.transport,
          executeOnlinePostGroup: (params) => this.opts.transport.executeOnlinePostGroup({ ...params, input: { ...params.input, preferDirectRpc: false } }),
        };

    const immediateWaybillByOid = new Map<string, string>();
    const failedOrdersByWeaver = new Map<string, Set<string>>();
    const pipelineEnabled = Boolean(this.opts.transport.supportsPipelinedSubmitHook);
    let pendingUpload: Promise<void> | null = null;
    const flushPending = async () => { if (!pendingUpload) return; const p = pendingUpload; pendingUpload = null; await p; };

    const res = await runDispatchWaveWriter(
      {
        transport: dispatchTransport,
        locators: this.locators,
        groups: groupsForWave,
        liveRefundedOrderIds,
        primaryCarrier: cfg.primaryCarrier,
        fallbackCarrier: cfg.fallbackCarrier,
        maxFreightFen: cfg.maxFreightFen,
        shouldAbort: opts.shouldAbort ?? this.shouldAbortFn,
        onBeforeWeaverSubmit: ({ weaverId, weaverNo, targetOrderIds }) => {
          upsertDispatchCheckpoint(walPath, { weaverId, weaverNo, targetOrderIds, status: "submitting", updatedAt: Date.now() });
        },
        onWeaverNotSubmitted: ({ weaverId }) => {
          if (!walPath) return;
          const existing = loadDispatchCheckpoints(walPath).find((c) => c.weaverId === weaverId);
          if (existing?.status === "submitting") removeDispatchCheckpoint(walPath, weaverId);
        },
        ...(pipelineEnabled ? { onBeforeSubmitClick: flushPending, onWaveFinally: flushPending } : {}),
        onAfterWeaverSubmitted: async ({ weaverId, weaverNo, targetOrderIds, trackingNos, capturedWaybills, failedOrderIds, warning }) => {
          const immediateTracks = [...new Set(trackingNos.map((t) => t.trim()).filter(Boolean))];
          const failedSetRaw = new Set((failedOrderIds ?? []).map((s) => s.trim()).filter(Boolean));
          const nonFailedTargetIds = targetOrderIds.filter((oid) => !failedSetRaw.has(oid.trim()));
          const exactRows = capturedWaybills?.length
            ? capturedWaybills
                .map((w) => ({ externalOrderId: w.externalOrderId.trim(), trackingNo: w.trackingNo.trim() }))
                .filter((w) => w.externalOrderId && w.trackingNo && !failedSetRaw.has(w.externalOrderId))
            : targetOrderIds.length === 1 && nonFailedTargetIds.length === 1 && immediateTracks.length === 1
              ? [{ externalOrderId: nonFailedTargetIds[0]!, trackingNo: immediateTracks[0]! }]
              : [];
          const immediateSet = new Set(exactRows.map((r) => r.externalOrderId));
          const failedSet = new Set([...failedSetRaw].filter((id) => !immediateSet.has(id)));
          if (failedSet.size > 0) failedOrdersByWeaver.set(weaverId, failedSet);
          const effectiveTargetOrderIds = targetOrderIds.filter((oid) => !failedSet.has(oid));
          const walTargetIds = effectiveTargetOrderIds.length > 0 ? effectiveTargetOrderIds : targetOrderIds;
          const hasImmediate = exactRows.length > 0 && Boolean(this.opts.cloud);
          const allCovered = effectiveTargetOrderIds.length > 0 && effectiveTargetOrderIds.every((oid) => immediateSet.has(oid));
          const isPartial = Boolean(warning && /部分下单失败/.test(warning)) || failedSet.size > 0;

          if (hasImmediate && pipelineEnabled && !isPartial) {
            await flushPending();
            upsertDispatchCheckpoint(walPath, { weaverId, weaverNo, targetOrderIds: walTargetIds, status: "pending_waybill_upload", trackingNos: immediateTracks, waybills: exactRows, updatedAt: Date.now() });
            const task = this.opts.cloud!.invoke("admin.importDouyinLogistics", { rows: exactRows }).then(() => {
              for (const r of exactRows) immediateWaybillByOid.set(r.externalOrderId, r.trackingNo);
              upsertDispatchCheckpoint(walPath, {
                weaverId, weaverNo, targetOrderIds: walTargetIds, status: allCovered ? "submitted" : "pending_waybill_upload",
                trackingNos: immediateTracks, waybills: exactRows, updatedAt: Date.now(),
              });
            });
            task.catch(() => {});
            pendingUpload = task;
            return;
          }
          await flushPending();
          upsertDispatchCheckpoint(walPath, {
            weaverId, weaverNo, targetOrderIds: walTargetIds, status: "pending_waybill_upload",
            trackingNos: immediateTracks, ...(exactRows.length > 0 ? { waybills: exactRows } : {}), updatedAt: Date.now(),
          });
          if (hasImmediate) {
            await this.opts.cloud!.invoke("admin.importDouyinLogistics", { rows: exactRows });
            for (const r of exactRows) immediateWaybillByOid.set(r.externalOrderId, r.trackingNo);
            if (allCovered) {
              upsertDispatchCheckpoint(walPath, {
                weaverId, weaverNo, targetOrderIds: walTargetIds, status: "submitted",
                trackingNos: immediateTracks, waybills: exactRows, updatedAt: Date.now(),
              });
            }
          }
        },
      },
      opts,
    );

    const pendingToDetail = new Map<string, number>();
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
      const recoveredRows: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number }> = [];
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
            const matchedOids = [...pendingToDetail.keys()].filter(
              (oid) => rowIds.has(oid) || rowIds.has(stripSyntheticChildSuffix(oid)),
            );
            for (const matchedOid of matchedOids) {
              const dIdx = pendingToDetail.get(matchedOid)!;
              recoveredRows.push({ ...row, externalOrderId: matchedOid, trackingNo: track });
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
        for (const chunk of chunkArray(recoveredRows, 250)) await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
        const recByOid = new Map(recoveredRows.map((r) => [r.externalOrderId, r.trackingNo]));
        for (const d of details) {
          if (d.outcome !== "submitted") continue;
          const g = groupsForWave.find((x) => x.weaverId === d.weaverId);
          const oids = g ? parseGroupOrderIds(g) : [];
          const failedSet = failedOrdersByWeaver.get(d.weaverId);
          const effectiveOids = failedSet ? oids.filter((oid) => !failedSet.has(oid)) : oids;
          if (effectiveOids.length === 0) continue;
          const allRecovered = effectiveOids.every((oid) => immediateWaybillByOid.has(oid) || recByOid.has(oid));
          const anyRecovered = effectiveOids.some((oid) => recByOid.has(oid));
          const existingCp = walPath ? loadDispatchCheckpoints(walPath).find((c) => c.weaverId === d.weaverId) : undefined;
          const mergedWaybillMap = new Map<string, string>();
          for (const w of existingCp?.waybills ?? []) {
            if (w.externalOrderId && w.trackingNo) mergedWaybillMap.set(w.externalOrderId, w.trackingNo);
          }
          for (const oid of effectiveOids) {
            const imm = immediateWaybillByOid.get(oid);
            if (imm) mergedWaybillMap.set(oid, imm);
            const rec = recByOid.get(oid);
            if (rec) mergedWaybillMap.set(oid, rec);
          }
          const mergedWaybills = [...mergedWaybillMap.entries()].map(([externalOrderId, trackingNo]) => ({ externalOrderId, trackingNo }));
          if (allRecovered) {
            upsertDispatchCheckpoint(walPath, {
              weaverId: d.weaverId, weaverNo: g?.weaverNo ?? "", targetOrderIds: effectiveOids, status: "submitted",
              trackingNos: d.trackingNos ?? [], ...(mergedWaybills.length > 0 ? { waybills: mergedWaybills } : {}), updatedAt: Date.now(),
            });
          } else if (anyRecovered) {
            upsertDispatchCheckpoint(walPath, {
              weaverId: d.weaverId, weaverNo: g?.weaverNo ?? "", targetOrderIds: effectiveOids, status: "pending_waybill_upload",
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
    let parcelsNotFound = 0, billCasConflictCount = 0;

    if (this.opts.cloud) {
      const uploadChunks = async <T, R>(chunks: readonly (readonly T[])[], action: string, key: string, onRes: (r: R) => void) => {
        for (const chunk of chunks) {
          if (chunk.length === 0) continue;
          onRes(await this.opts.cloud!.invoke<R>(action, { [key]: chunk }));
        }
      };
      let sumS = 0, sumSg = 0, sawS = false, sawSg = false, sumAnom = 0, sawAnom = false, sumUpd = 0, sawUpd = false;
      await uploadChunks(
        chunkArray(parcelMerged.logisticsRows, 250),
        "admin.importDouyinLogistics",
        "rows",
        (r: { shippedUpdated?: number; signedUpdated?: number; notFoundIds?: string[] }) => {
          if (typeof r?.shippedUpdated === "number") { sawS = true; sumS += r.shippedUpdated; }
          if (typeof r?.signedUpdated === "number") { sawSg = true; sumSg += r.signedUpdated; }
          if (Array.isArray(r?.notFoundIds)) parcelsNotFound += r.notFoundIds.length;
        },
      );
      if (sawS) newlyPickedUp = sumS;
      if (sawSg) newlySigned = sumSg;
      await uploadChunks(chunkArray(parcelMerged.anomalyItems, 200), "admin.reportDoudianAnomalies", "items", (r: { ticketsCreated?: number }) => {
        if (typeof r?.ticketsCreated === "number") { sawAnom = true; sumAnom += r.ticketsCreated; }
      });
      if (sawAnom) anomaliesReported = sumAnom;
      await uploadChunks(
        chunkShippingBillsByTrackingNo(billMerged.bills, 250),
        "admin.reconcileDouyinShippingBills",
        "bills",
        (r: { updatedCount?: number; notFoundTrackingNos?: string[]; casConflictTrackingNos?: string[] }) => {
          if (typeof r?.updatedCount === "number") { sawUpd = true; sumUpd += r.updatedCount; }
          if (Array.isArray(r?.notFoundTrackingNos)) billsNotFound += r.notFoundTrackingNos.length;
          if (Array.isArray(r?.casConflictTrackingNos)) billCasConflictCount += r.casConflictTrackingNos.length;
        },
      );
      if (sawUpd) billsReconciled = sumUpd;
    }

    const nextParcelWm = parcelsNotFound > 0
      ? undefined
      : (parcelCap.newestItemEpochSec ?? signedCap.newestItemEpochSec ?? (parcelMerged.logisticsRows.length > 0 || (parcelCap.pagesCaptured ?? 0) > 0 ? nowSec : undefined));
    const nextBillWm = billsNotFound > 0 || billCasConflictCount > 0
      ? undefined
      : (billCap.newestItemEpochSec ?? (billMerged.bills.length > 0 || (billCap.pagesCaptured ?? 0) > 0 ? nowSec : undefined));
    if (nextParcelWm || nextBillWm) {
      this.updateSyncCursors({ ...(nextParcelWm ? { parcelWatermarkSec: nextParcelWm } : {}), ...(nextBillWm ? { shippingBillWatermarkSec: nextBillWm } : {}) });
    }
    return {
      driver: "ego_cdp", newlyPickedUp, newlySigned, pickupScheduledOnly: parcelMerged.pickupScheduledOnlyCount,
      anomaliesReported, billsReconciled, billsNotFound, parcelsNotFound, billCasConflictCount,
    };
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    const cap = await this.captureEndpoint("addressList", "地址库");
    if (cap.truncated) throw new Error(`地址库分页采集不完整（truncated，已读 ${cap.pagesCaptured ?? 0} 页），按 Fail-Closed 中止`);
    const addressBook = mergeDoudianAddressBookResponses(cap.responses);
    let enriched = action;
    if (action.kind === "verify_delete_3locks" && action.inFlightPackageCount === undefined && action.weaverId && this.opts.cloud) {
      const shopId = this.getCurrentShopId();
      const pre = await this.opts.cloud.invoke<{ inFlightPackageIds?: string[] }>("admin.checkWeaverAddressDeletePreflight", {
        userId: action.weaverId, ...(shopId ? { doudianShopId: shopId } : {}),
      });
      enriched = { ...action, inFlightPackageCount: Array.isArray(pre.inFlightPackageIds) ? pre.inFlightPackageIds.length : null };
    }
    return runWeaverAddressSyncWriter(enriched, { transport: this.opts.transport, locators: this.locators, addressBook });
  }

  async probeSessionAndAddressBook(): Promise<{ authRedirected: boolean; captchaDetected: boolean; finalUrl: string; addressBook: ParsedDoudianAddressBook }> {
    const cap = await this.captureEndpoint("addressList", "地址库", { paginate: true, maxPages: 10, noAutoRecover: true, skipHealthCheck: true });
    if (!cap.authRedirected && !cap.captchaDetected) {
      const bad = cap.responses.find((r) => r.status === 0 || r.status >= 500);
      if (bad) throw new Error(`地址库接口返回异常 HTTP ${bad.status}`);
      if (!cap.responses.some((r) => r.status === 200)) throw new Error("未捕获到有效的 HTTP 200 地址库响应，按 Fail-Closed 中止");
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
      activeRefundOrderIds: [...new Set(merged.rows.flatMap((r) => [r.externalOrderId, r.parentExternalOrderId].filter((s): s is string => Boolean(s))))],
    };
  }

  async probeOnlinePostDomContract(): Promise<OnlinePostDomProbeResult | null> {
    return this.opts.transport.probeOnlinePostDom?.({ locators: this.locators.writers.onlinePost }) ?? null;
  }

  async recoverBrowserNetwork(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult | null> {
    return this.opts.transport.recoverBrowserNetwork?.(opts) ?? null;
  }

  async cancelScheduledPickup(params: { externalOrderId: string; trackingNo?: string }): Promise<CancelPickupExecutionResult> {
    return this.opts.transport.cancelOnlinePostPickup?.({
      externalOrderId: params.externalOrderId, trackingNo: params.trackingNo, locators: this.locators.writers.onlinePost,
    }) ?? { outcome: "cancel_failed", detail: "当前传输层未启用自动取消寄件能力，请人工去抖店取消" };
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
    const exec = await this.opts.transport.executeOnlinePostGroup({
      input: {
        weaverId: params.group.weaverId, weaverNo: params.group.weaverNo, doudianAddressAlias: params.group.doudianAddressAlias,
        targetOrderIds: [params.orderId], primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
        blockedCarriers: params.group.blockedCarriers, ...(excluded.length > 0 ? { excludedCarriers: excluded } : {}),
        preferJdUrgentRelay: params.group.preferJdUrgentRelay, maxFreightFen: cfg.maxFreightFen,
        knownRefundedOrderIds: [...params.liveRefundedOrderIds], mode: "assist_fill", dryRunReset: true,
      },
      locators: this.locators.writers.onlinePost,
    });

    const { gate1, doubleSnapshotFailReason } = evaluateDispatchSnapshots({
      targetOrderIds: [params.orderId], group: params.group, primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
      maxFreightFen: cfg.maxFreightFen, liveRefundedOrderIds: params.liveRefundedOrderIds, excludedCarriers: excluded,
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
