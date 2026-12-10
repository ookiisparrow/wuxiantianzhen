import {
  evaluateFourDispatchGates,
  evaluatePageCaptureOverflow,
  validateDoubleSnapshotEqual,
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
import type {
  BrowserRecoveryResult,
  CancelPickupExecutionResult,
  DirectFetchEndpointKind,
  EgoBrowserTransport,
  OnlinePostDomProbeResult,
  PassiveCaptureResult,
} from "../egoDriver.ts";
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
  hasSubmittingDispatchCheckpoint,
  loadDispatchCheckpoints,
  saveDispatchCheckpoints,
  upsertDispatchCheckpoint,
  type SyncCursorsState,
} from "../stateStore.ts";
import { runWeaverAddressSyncWriter } from "../writers/addressPrefillWriter.ts";
import {
  isUrgentDispatchGroup,
  runDispatchWaveWriter,
  type WorkstationDispatchWaveOptions,
} from "../writers/dispatchWriter.ts";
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
  /** Backoff delays (ms) when polling parcelCenter for async waybill generation after online-post submit. */
  waybillRetryDelaysMs?: readonly number[];
  /** S-08: Atomic WAL file tracking per-weaver `submitting`/`submitted` checkpoints across crashes. */
  dispatchCheckpointPath?: string | null;
  /** S-09: Emergency stop predicate checked before each weaver or SKU item. */
  shouldAbort?: () => boolean;
  /** Minimum delay (ms) between consecutive `previewOnline` calls to prevent Doudian WAF captcha bursts (default 1200ms). */
  previewPacingMs?: number;
  /** Maximum unmapped products to blind-probe via `previewOnline` in a single stock cruise (default 3). */
  maxBlindPreviewProbes?: number;
  /** Clock override for deterministic tests. */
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

function assertCaptureHealthy(cap: PassiveCaptureResult, label: string): void {
  if (cap.authRedirected) {
    throw new Error(`AUTH_EXPIRED: 抖店「${label}」登录已失效（${cap.finalUrl}），请在 ego lite 中重新扫码登录`);
  }
  if (cap.captchaDetected) {
    throw new Error(`CAPTCHA_REQUIRED: 抖店「${label}」弹出安全验证，请人工处理后重试`);
  }
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  const step = Math.max(1, Math.floor(size));
  for (let i = 0; i < items.length; i += step) {
    out.push(items.slice(i, i + step));
  }
  return out;
}

/** Shared batch fulfillment card lookup (chunks of 200) with fallback to single lookup for older cloud gateways. */
export async function batchLookupFulfillmentCards(
  cloud: WorkstationCloudClient,
  externalOrderIds: readonly string[],
  shouldAbort?: () => boolean,
): Promise<Map<string, OrderFulfillmentCard>> {
  const uniqueIds = [...new Set(externalOrderIds.map((s) => String(s ?? "").trim()).filter(Boolean))];
  const cards = new Map<string, OrderFulfillmentCard>();
  if (uniqueIds.length === 0) return cards;

  for (const chunk of chunkArray(uniqueIds, 200)) {
    if (shouldAbort?.()) {
      throw new Error("紧急急停已触发，退单碰撞检查已中止");
    }
    try {
      const res = await cloud.invoke<{ cards?: Record<string, OrderFulfillmentCard> }>(
        "admin.batchLookupOrderFulfillmentCards",
        { externalOrderIds: chunk },
      );
      if (res && typeof res.cards === "object" && res.cards) {
        for (const [oid, card] of Object.entries(res.cards)) {
          if (card) cards.set(oid, card);
        }
        continue;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/\[?NOT_FOUND\]?|Unknown cloud action/i.test(msg)) {
        // Non-fatal fallback attempt
      }
    }
    for (const oid of chunk) {
      if (shouldAbort?.()) throw new Error("紧急急停已触发，退单碰撞检查已中止");
      try {
        const card = await cloud.invoke<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", {
          externalOrderId: oid,
        });
        if (card) cards.set(oid, card);
      } catch {
        // non-fatal lookup; commitDouyinCsv still enforces server-side refund guards
      }
    }
  }
  return cards;
}

function checkNonZeroBizCode(obj: Record<string, unknown>): { failed: boolean; codeStr: string } {
  const errCode = obj.err_no ?? obj.errno ?? obj.st ?? obj.code;
  if (errCode === undefined || errCode === null) return { failed: false, codeStr: "" };
  const codeStr = String(errCode).trim();
  if (codeStr === "" || codeStr === "0") return { failed: false, codeStr };
  return { failed: true, codeStr };
}

function isSkuLocked(skuLockInfos: Record<string, unknown>, skuId: string): boolean {
  const raw = skuLockInfos[skuId];
  if (raw === undefined || raw === null || raw === false || raw === 0 || raw === "") return false;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (rec.is_lock === false || rec.locked === false) return false;
    if (typeof rec.lock_num === "number" && rec.lock_num === 0 && !rec.lock_type && !rec.reason) return false;
    return Object.keys(rec).length > 0;
  }
  return Boolean(raw);
}

/** Fail-Closed guard verifying `/api/order/searchlist` returned >= 1 valid HTTP 200 JSON list with zero risk/auth/truncation. */
export function assertValidOrderCapture(orderCap: PassiveCaptureResult, label: string): PassiveCaptureResult["responses"] {
  assertCaptureHealthy(orderCap, label);
  const matched = orderCap.responses.filter((r) => r.url.includes("/api/order/searchlist"));
  if (matched.length === 0) {
    throw new Error(`${label}未捕获到有效的订单列表 JSON 响应（可能超时或页面未加载），按 Fail-Closed 中止防漏抓待发单`);
  }
  for (const r of matched) {
    if (r.status !== 200) {
      throw new Error(`${label}订单接口返回 HTTP ${r.status}，按 Fail-Closed 中止防漏抓待发单`);
    }
    if (!r.body || typeof r.body !== "object" || Array.isArray(r.body)) {
      throw new Error(`${label}订单接口返回非 JSON 对象，按 Fail-Closed 中止防漏抓待发单`);
    }
    const obj = r.body as Record<string, unknown>;
    const biz = checkNonZeroBizCode(obj);
    if (biz.failed) {
      const msg = String(obj.msg ?? obj.message ?? obj.sub_msg ?? `错误码 ${biz.codeStr}`);
      throw new Error(`${label}订单接口返回错误（${msg}），按 Fail-Closed 中止防漏抓待发单`);
    }
    const hasList =
      Array.isArray(obj.data) ||
      (Boolean(obj.data) && typeof obj.data === "object" && !Array.isArray(obj.data) && Array.isArray((obj.data as Record<string, unknown>).list));
    if (!hasList) {
      throw new Error(`${label}订单接口响应缺少 data/list 列表字段，按 Fail-Closed 中止防漏抓待发单`);
    }
  }
  if (orderCap.truncated) {
    throw new Error(`${label}订单分页采集不完整（truncated），按 Fail-Closed 中止防漏抓待发单（建议切定时导出 CSV 模式）`);
  }
  return matched;
}

/** S-04: Fail-Closed guard verifying `/after_sale/pc/list` returned >= 1 valid HTTP 200 JSON list and completed (full or watermark cutoff). */
export function assertValidAftersaleCapture(afterCap: PassiveCaptureResult, label: string): PassiveCaptureResult["responses"] {
  const matched = afterCap.responses.filter((r) => r.url.includes("/after_sale/pc/list"));
  if (matched.length === 0) {
    throw new Error(`${label}未捕获到有效的售后列表 JSON 响应（可能超时或页面未加载），按 Fail-Closed 中止防漏拦退单`);
  }
  let validCount = 0;
  let maxTotal = 0;
  let totalRawItems = 0;
  for (const r of matched) {
    if (r.status !== 200) {
      throw new Error(`${label}售后接口返回 HTTP ${r.status}，按 Fail-Closed 中止防漏拦退单`);
    }
    if (!r.body || typeof r.body !== "object" || Array.isArray(r.body)) {
      throw new Error(`${label}售后接口返回非 JSON 对象，按 Fail-Closed 中止防漏拦退单`);
    }
    const obj = r.body as Record<string, unknown>;
    const biz = checkNonZeroBizCode(obj);
    if (biz.failed) {
      const msg = String(obj.msg ?? obj.message ?? obj.sub_msg ?? `错误码 ${biz.codeStr}`);
      throw new Error(`${label}售后接口返回错误（${msg}），按 Fail-Closed 中止防漏拦退单`);
    }
    const data = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;
    const rawItems = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.list)
        ? data.list
        : Array.isArray(obj.data)
          ? obj.data
          : null;
    if (!rawItems) {
      throw new Error(`${label}售后接口响应缺少 items/list 列表字段，按 Fail-Closed 中止防漏拦退单`);
    }
    validCount++;
    totalRawItems += rawItems.length;
    const t = Number(data.total ?? data.count ?? obj.total ?? obj.count ?? 0);
    if (Number.isFinite(t) && t > maxTotal) maxTotal = t;
  }
  if (validCount === 0) {
    throw new Error(`${label}未收到有效售后列表响应，按 Fail-Closed 中止防漏拦退单`);
  }
  const cleanWatermarkStop = afterCap.stopReason === "watermark_reached" && !afterCap.truncated;
  if (afterCap.truncated || (!cleanWatermarkStop && maxTotal > 0 && totalRawItems < maxTotal)) {
    const csvHint = afterCap.overflowSuggestedCsv || maxTotal > 800 ? "（单量超页面直抓阈值，建议切定时导出 CSV 模式）" : "";
    throw new Error(
      `${label}售后分页采集不完整（已读 ${totalRawItems} / 总计 ${maxTotal || "?"}，truncated=${Boolean(afterCap.truncated)}），按 Fail-Closed 中止防漏拦退单${csvHint}`,
    );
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
    if (opts.initialLearnedProductIds) {
      for (const [k, v] of Object.entries(opts.initialLearnedProductIds)) {
        const sku = k.trim().toUpperCase();
        const pid = String(v ?? "").trim();
        if (sku && pid) this.learnedProductIdBySku.set(sku, pid);
      }
    }
  }

  setShouldAbort(fn: (() => boolean) | undefined): void {
    this.shouldAbortFn = fn;
  }

  private getCurrentShopId(): string | undefined {
    const live = this.opts.getLiveConfig?.()?.doudianShopId?.trim();
    return live || this.opts.doudianShopId?.trim() || undefined;
  }

  getLearnedProductIds(): Record<string, string> {
    return Object.fromEntries(this.learnedProductIdBySku.entries());
  }

  private async rememberSkuProductIds(map?: Record<string, string>): Promise<void> {
    if (!map) return;
    const newlyBound: Array<{ skuCode: string; doudianProductId: string }> = [];
    for (const [k, v] of Object.entries(map)) {
      const sku = k.trim().toUpperCase();
      const pid = String(v ?? "").trim();
      if (!sku || !pid) continue;
      if (this.learnedProductIdBySku.get(sku) !== pid) {
        this.learnedProductIdBySku.set(sku, pid);
        newlyBound.push({ skuCode: sku, doudianProductId: pid });
      }
    }
    if (newlyBound.length === 0) return;
    this.opts.onLearnedProductIds?.(this.getLearnedProductIds());
    if (this.opts.cloud) {
      for (const item of newlyBound) {
        try {
          await this.opts.cloud.invoke("admin.bindStyleDoudianProduct", {
            skuCode: item.skuCode,
            doudianProductId: item.doudianProductId,
          });
        } catch {
          // Non-fatal: SKU may belong to a legacy/non-cloud product or older cloud endpoint
        }
      }
    }
  }

  private updateSyncCursors(patch: SyncCursorsState): void {
    const next: SyncCursorsState = {
      ...this.syncCursors,
      ...(patch.aftersaleWatermarkSec && patch.aftersaleWatermarkSec > (this.syncCursors.aftersaleWatermarkSec ?? 0)
        ? { aftersaleWatermarkSec: patch.aftersaleWatermarkSec }
        : {}),
      ...(patch.parcelWatermarkSec && patch.parcelWatermarkSec > (this.syncCursors.parcelWatermarkSec ?? 0)
        ? { parcelWatermarkSec: patch.parcelWatermarkSec }
        : {}),
      ...(patch.shippingBillWatermarkSec && patch.shippingBillWatermarkSec > (this.syncCursors.shippingBillWatermarkSec ?? 0)
        ? { shippingBillWatermarkSec: patch.shippingBillWatermarkSec }
        : {}),
    };
    this.syncCursors = next;
    this.opts.onSyncCursors?.({ ...next });
  }

  private async captureEndpoint(
    key: keyof DoudianLocatorsConfig["passiveJsonEndpoints"],
    label: string,
    opts?: {
      paginate?: boolean;
      maxPages?: number;
      preferMaxPageSize?: boolean;
      stopBeforeEpochSec?: number;
      packageState?: string;
      applyTimeStartSec?: number;
      searchOrderIds?: readonly string[];
    },
  ) {
    const ep = this.locators.passiveJsonEndpoints[key];
    if (!ep) throw new Error(`未配置抖店旁路采集端点：${String(key)}`);
    const directKind: DirectFetchEndpointKind | undefined =
      key === "goodsList" ||
      key === "orderList" ||
      key === "aftersaleList" ||
      key === "parcelCenter" ||
      key === "addressList" ||
      key === "shippingBill"
        ? key
        : undefined;
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl,
      urlPatterns: ep.urlPatterns,
      paginate: opts?.paginate ?? true,
      ...(opts?.maxPages !== undefined ? { maxPages: opts.maxPages } : {}),
      ...(opts?.preferMaxPageSize !== undefined ? { preferMaxPageSize: opts.preferMaxPageSize } : {}),
      ...(opts?.stopBeforeEpochSec !== undefined ? { stopBeforeEpochSec: opts.stopBeforeEpochSec } : {}),
      ...(opts?.packageState !== undefined ? { packageState: opts.packageState } : {}),
      ...(opts?.applyTimeStartSec !== undefined ? { applyTimeStartSec: opts.applyTimeStartSec } : {}),
      ...(opts?.searchOrderIds !== undefined ? { searchOrderIds: opts.searchOrderIds } : {}),
      ...(directKind ? { directFetchKind: directKind } : {}),
    });
    assertCaptureHealthy(cap, label);
    return cap;
  }

  /** 171ms lightweight 3-endpoint delta probe (`order/tabcnt`, `aftersale/counts`, `getPackageFastTagInfo`). */
  async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot | null> {
    if (!this.opts.transport.runDeltaProbe) return null;
    return this.opts.transport.runDeltaProbe();
  }

  /** Passive Frontier WebSocket push event drain (zero extra network traffic). */
  async drainFrontierEvents(): Promise<{
    installed: boolean;
    wsReadyState: number | null;
    events: FrontierPushEvent[];
  }> {
    if (!this.opts.transport.drainFrontierEvents) {
      return { installed: false, wsReadyState: null, events: [] };
    }
    return this.opts.transport.drainFrontierEvents();
  }

  /** Zero-DOM-click Doudian Export Center trigger across orders / aftersales / parcels / shipping_bills. */
  async triggerExportReport(params: {
    reportKind: DoudianExportReportKind;
    startSec: number;
    endSec: number;
    saveDir: string;
  }): Promise<DoudianExportTriggerResult> {
    if (!this.opts.transport.triggerExportReport) {
      return {
        ok: false,
        reportKind: params.reportKind,
        status: "failed",
        reason: "当前传输层未启用抖店导出中心直连能力",
      };
    }
    return this.opts.transport.triggerExportReport(params);
  }

  /** 只读采集 6 大核心页面原生 JSON（优先单会话多路并发直抓，旧传输层回落大页切页 + 14 天水位增量截断）。 */
  async runReadonlySixPageSweep(): Promise<ReadonlyAuditSummary> {
    const authRedirectedPages: string[] = [];
    const captchaPages: string[] = [];
    let goodsCap: PassiveCaptureResult;
    let orderCap: PassiveCaptureResult;
    let afterCap: PassiveCaptureResult;
    let parcelCap: PassiveCaptureResult;
    let addrCap: PassiveCaptureResult;
    let billCap: PassiveCaptureResult;

    if (this.opts.transport.captureMultiplexedSweep) {
      const sweep = await this.opts.transport.captureMultiplexedSweep({
        lookbackDays: 14,
        parcelSignedLookbackDays: 21,
      });
      goodsCap = sweep.goods;
      orderCap = sweep.orders;
      afterCap = sweep.aftersales;
      parcelCap = sweep.parcels;
      addrCap = sweep.addresses;
      billCap = sweep.bills;
      const tagged: ReadonlyArray<[PassiveCaptureResult, string]> = [
        [goodsCap, "商品列表"],
        [orderCap, "订单列表"],
        [afterCap, "售后列表"],
        [parcelCap, "包裹中心"],
        [addrCap, "地址库"],
        [billCap, "运费账单"],
      ];
      for (const [cap, label] of tagged) {
        if (cap.authRedirected) authRedirectedPages.push(label);
        if (cap.captchaDetected) captchaPages.push(label);
      }
    } else {
      const nowSec = Math.floor(Date.now() / 1000);
      const sweepCutoffSec = nowSec - 14 * 86400;
      let riskAborted = false;
      const makeEmptyCapture = (key: string): PassiveCaptureResult => {
        const ep = this.locators.passiveJsonEndpoints[key];
        return {
          pageUrl: ep?.pageUrl ?? "",
          finalUrl: ep?.pageUrl ?? "",
          authRedirected: false,
          captchaDetected: false,
          responses: [],
        };
      };
      const safeCapture = async (
        key: string,
        label: string,
        capOpts?: { maxPages?: number; stopBeforeEpochSec?: number },
      ): Promise<PassiveCaptureResult> => {
        if (riskAborted || this.shouldAbortFn?.()) {
          return makeEmptyCapture(key);
        }
        const ep = this.locators.passiveJsonEndpoints[key]!;
        const directKind: DirectFetchEndpointKind | undefined =
          key === "orderList" || key === "aftersaleList" || key === "parcelCenter" || key === "shippingBill"
            ? key
            : undefined;
        const cap = await this.opts.transport.capturePassiveJson({
          pageUrl: ep.pageUrl,
          urlPatterns: ep.urlPatterns,
          paginate: true,
          preferMaxPageSize: true,
          ...(capOpts?.maxPages !== undefined ? { maxPages: capOpts.maxPages } : {}),
          ...(capOpts?.stopBeforeEpochSec !== undefined ? { stopBeforeEpochSec: capOpts.stopBeforeEpochSec } : {}),
          ...(directKind ? { directFetchKind: directKind } : {}),
        });
        if (cap.authRedirected) authRedirectedPages.push(label);
        if (cap.captchaDetected) captchaPages.push(label);
        if (cap.authRedirected || cap.captchaDetected) riskAborted = true;
        return cap;
      };

      goodsCap = await safeCapture("goodsList", "商品列表", { maxPages: 5 });
      orderCap = await safeCapture("orderList", "订单列表", { maxPages: 5 });
      afterCap = await safeCapture("aftersaleList", "售后列表", { maxPages: 3, stopBeforeEpochSec: sweepCutoffSec });
      parcelCap = await safeCapture("parcelCenter", "包裹中心", { maxPages: 3, stopBeforeEpochSec: sweepCutoffSec });
      addrCap = await safeCapture("addressList", "地址库", { maxPages: 10 });
      billCap = await safeCapture("shippingBill", "运费账单", { maxPages: 3, stopBeforeEpochSec: sweepCutoffSec });
    }

    const products = mergeDoudianProductResponses(goodsCap.responses);
    const orderMerged = mergeDoudianOrderResponses(orderCap.responses);
    await this.rememberSkuProductIds(orderMerged.skuProductIds);
    const orders = orderMerged.rows;
    const afterMerged = mergeDoudianAftersaleResponses(afterCap.responses);
    const aftersalesCount = afterMerged.rows.length;
    const skippedClosedAftersales = afterMerged.skippedClosedCount;
    const unrecognizedAftersales = afterMerged.unrecognizedStatusCount;

    const parcelMerged = mergeDoudianParcelResponses(parcelCap.responses);
    const parcelsCount = parcelMerged.logisticsRows.length;
    const pickupScheduledOnlyCount = parcelMerged.pickupScheduledOnlyCount;
    const pickedUpCount = parcelMerged.pickedUpCount;
    const signedCount = parcelMerged.signedCount;
    const anomaliesCount = parcelMerged.anomalyItems.length;

    const addressBook = mergeDoudianAddressBookResponses(addrCap.responses);

    const billMerged = mergeDoudianShippingBillResponses(billCap.responses);
    const billsCount = billMerged.bills.length;

    return {
      products,
      ordersCount: orders.length,
      aftersalesCount,
      skippedClosedAftersales,
      unrecognizedAftersales,
      parcelsCount,
      pickupScheduledOnlyCount,
      pickedUpCount,
      signedCount,
      anomaliesCount,
      addressBook,
      billsCount,
      authRedirectedPages,
      captchaPages,
    };
  }

  async fetchCurrentShelfProducts(): Promise<ParsedDoudianProduct[]> {
    const cap = await this.captureEndpoint("goodsList", "商品列表");
    return mergeDoudianProductResponses(cap.responses);
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    const res = await runProductCloneWriter(spec, {
      transport: this.opts.transport,
      locators: this.locators,
      healerUrl: this.opts.healerUrl,
      healerApiKey: this.opts.healerApiKey,
      overridePath: this.opts.overridePath,
    });
    if (res.productId && spec.skuCode) {
      await this.rememberSkuProductIds({ [spec.skuCode]: res.productId });
    }
    return res;
  }

  async syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult> {
    const products = await this.fetchCurrentShelfProducts();
    const productIdByEmbeddedSku = new Map<string, string>();
    for (const p of products) {
      if (p.skuCode) productIdByEmbeddedSku.set(p.skuCode.trim().toUpperCase(), p.productId);
      for (const s of p.skus ?? []) {
        if (s.code) productIdByEmbeddedSku.set(s.code.trim().toUpperCase(), p.productId);
      }
    }
    const enrichedTargets = targets.map((t) => {
      if (t.productId) return t;
      const cleanSku = t.skuCode.trim().toUpperCase();
      const resolvedPid = this.learnedProductIdBySku.get(cleanSku) ?? productIdByEmbeddedSku.get(cleanSku);
      return resolvedPid ? { ...t, productId: resolvedPid } : t;
    });

    const fetchPreview = this.opts.transport.fetchProductSkuPreview;
    const execDirectStock = this.opts.transport.executeDirectStockUpdate;
    if (!fetchPreview || !execDirectStock) {
      return runStockDrawerSyncWriter(enrichedTargets, {
        transport: this.opts.transport,
        locators: this.locators,
        currentProducts: products,
        shouldAbort: this.shouldAbortFn,
      });
    }

    const minInc = 3;
    const nowFn = this.opts.nowFn ?? Date.now;
    const nowMs = nowFn();
    for (const [cachedSku, cachedUntil] of this.unmatchedSkuUntil) {
      if (nowMs >= cachedUntil) this.unmatchedSkuUntil.delete(cachedSku);
    }
    const previewPacingMs = Math.max(0, this.opts.previewPacingMs ?? 1200);
    const maxBlindProbes = Math.max(0, Math.floor(this.opts.maxBlindPreviewProbes ?? 3));
    const UNMATCHED_SKU_NEGATIVE_TTL_MS = 6 * 60 * 60_000;
    const previewCache = new Map<string, ParsedDoudianSkuPreview | null>();
    const discoveredSkuMap: Record<string, string> = {};
    let previewCallsMade = 0;
    let blindProbesUsed = 0;
    const loadPreview = async (productId: string): Promise<ParsedDoudianSkuPreview | null> => {
      if (previewCache.has(productId)) return previewCache.get(productId) ?? null;
      if (previewCallsMade > 0 && previewPacingMs > 0) {
        const jitterMs = Math.floor(Math.random() * Math.min(400, previewPacingMs));
        await new Promise((r) => setTimeout(r, previewPacingMs + jitterMs));
        if (this.shouldAbortFn?.()) return null;
      }
      previewCallsMade++;
      const res = await fetchPreview.call(this.opts.transport, productId);
      if (res.authRedirected) {
        throw new Error(`AUTH_EXPIRED: 抖店商品库存预览（${productId}）登录已失效，请在 ego lite 中重新扫码登录`);
      }
      if (res.captchaDetected) {
        throw new Error(`CAPTCHA_REQUIRED: 抖店商品库存预览（${productId}）触发安全验证，请人工处理后重试`);
      }
      if (!res.ok || !res.body) {
        previewCache.set(productId, null);
        return null;
      }
      const parsed = parseDoudianPreviewOnlineJson(res.body);
      previewCache.set(productId, parsed);
      if (parsed) {
        for (const s of parsed.skus) {
          if (s.code) {
            const skuKey = s.code.trim().toUpperCase();
            discoveredSkuMap[skuKey] = productId;
            this.unmatchedSkuUntil.delete(skuKey);
          }
        }
      }
      return parsed;
    };

    let updated = 0;
    let skippedAligned = 0;
    const readbackMismatches: string[] = [];
    const details: StockSyncResult["details"] = [];
    const fallbackTargets: StockSyncTarget[] = [];

    for (const target of enrichedTargets) {
      if (this.shouldAbortFn?.()) break;
      const cleanSku = target.skuCode.trim().toUpperCase();
      let productId = target.productId?.trim() || this.learnedProductIdBySku.get(cleanSku) || discoveredSkuMap[cleanSku];

      // B-07 (hardened anti-captcha): Only blind-probe `previewOnline` when whitelisted for auto stock sync,
      // not in 6h negative cache, and within the per-run cap (`maxBlindProbes`) with human pacing between calls.
      const negativeUntil = this.unmatchedSkuUntil.get(cleanSku) ?? 0;
      if (negativeUntil > 0 && nowMs >= negativeUntil) {
        this.unmatchedSkuUntil.delete(cleanSku);
      }
      let hitBlindCap = false;
      if (!productId && target.allowAutoIncrease !== false && nowMs >= negativeUntil) {
        for (const p of products) {
          if (this.shouldAbortFn?.()) break;
          if (previewCache.has(p.productId)) continue;
          if (blindProbesUsed >= maxBlindProbes) {
            hitBlindCap = true;
            break;
          }
          blindProbesUsed++;
          const pv = await loadPreview(p.productId);
          if (pv?.skus.some((s) => s.code.trim().toUpperCase() === cleanSku)) {
            productId = p.productId;
            break;
          }
        }
        if (!productId && !hitBlindCap && !this.shouldAbortFn?.()) {
          this.unmatchedSkuUntil.set(cleanSku, nowFn() + UNMATCHED_SKU_NEGATIVE_TTL_MS);
        }
      }
      if (this.shouldAbortFn?.()) break;

      if (!productId) {
        if (target.currentShelfStock !== undefined) {
          fallbackTargets.push(target);
        } else {
          details.push({
            skuCode: target.skuCode,
            targetStock: target.targetStock,
            action: "skipped_not_found",
            message: hitBlindCap
              ? `本轮盲查已达防风控上限（${maxBlindProbes} 款），跳过未绑定商家编码 ${target.skuCode}`
              : nowMs < negativeUntil
                ? `未绑定商家编码 ${target.skuCode} 处于 6 小时防重复盲查冷却期`
                : `商品列表与 previewOnline 中均未匹配到商家编码 ${target.skuCode}`,
          });
        }
        continue;
      }

      const preview = await loadPreview(productId);
      if (!preview || !preview.reqToken) {
        fallbackTargets.push({ ...target, productId });
        continue;
      }

      const matchedSku =
        preview.skus.find((s) => s.code.trim().toUpperCase() === cleanSku) ??
        (preview.skus.length === 1 ? preview.skus[0] : undefined);
      if (!matchedSku) {
        fallbackTargets.push({ ...target, productId });
        continue;
      }

      const currentStock = matchedSku.stockNum;
      const allowIncrease = target.allowAutoIncrease !== false;
      const needDown = currentStock > target.targetStock;
      const needUp =
        allowIncrease &&
        currentStock < target.targetStock &&
        (currentStock === 0 || target.targetStock - currentStock >= minInc);

      if (!needDown && !needUp) {
        skippedAligned++;
        const blockedByWhitelist = !allowIncrease && currentStock < target.targetStock;
        details.push({
          skuCode: target.skuCode,
          productId,
          previousStock: currentStock,
          targetStock: target.targetStock,
          action: "skipped_aligned",
          message: blockedByWhitelist
            ? `非自动补库白名单款式，保持当前在架 ${currentStock}（安全水位 ${target.targetStock}，仅允许超卖应急下调）`
            : `当前在架 ${currentStock} 与安全水位 ${target.targetStock} 已对齐，免改`,
        });
        continue;
      }

      // Strict direct-RPC safety guards: skuType === 0, unlocked, targetStock >= lockStockNum
      if (matchedSku.skuType !== 0) {
        const msg = `SKU 类型 skuType=${matchedSku.skuType} 非标准可直改库存，已跳过`;
        readbackMismatches.push(`${target.skuCode}: ${msg}`);
        details.push({
          skuCode: target.skuCode,
          productId,
          previousStock: currentStock,
          targetStock: target.targetStock,
          action: "mismatch",
          message: msg,
        });
        continue;
      }
      if (isSkuLocked(preview.skuLockInfos, matchedSku.skuId)) {
        const msg = `SKU ${matchedSku.skuId} 处于活动/营销锁仓状态，禁止直改库存`;
        readbackMismatches.push(`${target.skuCode}: ${msg}`);
        details.push({
          skuCode: target.skuCode,
          productId,
          previousStock: currentStock,
          targetStock: target.targetStock,
          action: "mismatch",
          message: msg,
        });
        continue;
      }
      if (target.targetStock < matchedSku.lockStockNum) {
        const msg = `目标库存 ${target.targetStock} 低于在途锁仓数 ${matchedSku.lockStockNum}，禁止下调`;
        readbackMismatches.push(`${target.skuCode}: ${msg}`);
        details.push({
          skuCode: target.skuCode,
          productId,
          previousStock: currentStock,
          targetStock: target.targetStock,
          action: "mismatch",
          message: msg,
        });
        continue;
      }

      const upd = await execDirectStock.call(this.opts.transport, {
        productId,
        skuId: matchedSku.skuId,
        skuCode: target.skuCode,
        specDetailIds: matchedSku.specDetailIds.join(","),
        stepStockNum: matchedSku.stepStockNum,
        currentStock,
        targetStock: target.targetStock,
        reqToken: preview.reqToken,
      });

      if (upd.error && /AUTH_EXPIRED|登录已失效|登录失效/i.test(upd.error)) {
        throw new Error(`AUTH_EXPIRED: ${upd.error}`);
      }
      if (upd.error && /CAPTCHA_REQUIRED|滑块|安全验证/i.test(upd.error)) {
        throw new Error(`CAPTCHA_REQUIRED: ${upd.error}`);
      }

      if (upd.ok && upd.readbackStock === target.targetStock) {
        updated++;
        previewCache.delete(productId);
        details.push({
          skuCode: target.skuCode,
          productId,
          previousStock: upd.previousStock ?? currentStock,
          targetStock: target.targetStock,
          action: "updated",
          message: `直连免审改库存成功：${upd.previousStock ?? currentStock} -> ${target.targetStock}`,
        });
      } else if (upd.error && /unsupported|not.?supported|不支持|不可用/i.test(upd.error)) {
        fallbackTargets.push({ ...target, productId });
      } else {
        const msg = upd.error ?? `读回库存 ${upd.readbackStock ?? "未知"} !== 目标 ${target.targetStock}`;
        readbackMismatches.push(`${target.skuCode}: ${msg}`);
        details.push({
          skuCode: target.skuCode,
          productId,
          previousStock: currentStock,
          targetStock: target.targetStock,
          action: "mismatch",
          message: msg,
        });
      }
    }

    if (Object.keys(discoveredSkuMap).length > 0) {
      await this.rememberSkuProductIds(discoveredSkuMap);
    }

    if (fallbackTargets.length > 0 && !this.shouldAbortFn?.()) {
      const fb = await runStockDrawerSyncWriter(fallbackTargets, {
        transport: this.opts.transport,
        locators: this.locators,
        currentProducts: products,
        shouldAbort: this.shouldAbortFn,
      });
      updated += fb.updated;
      skippedAligned += fb.skippedAligned;
      readbackMismatches.push(...fb.readbackMismatches);
      details.push(...fb.details);
    }

    return {
      driver: "ego_cdp",
      updated,
      skippedAligned,
      readbackMismatches,
      details,
    };
  }

  async pullOrdersAndAftersales(opts?: {
    forceFull?: boolean;
    priorDeltaProbe?: DoudianDeltaProbeSnapshot;
    onDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
  }): Promise<OrdersPullResult> {
    const startedAt = Date.now();
    const nowSec = Math.floor(Date.now() / 1000);
    let skipOrderListByProbe = false;

    if (!opts?.forceFull && opts?.priorDeltaProbe?.ok && this.opts.transport.runDeltaProbe) {
      const probe = await this.opts.transport.runDeltaProbe();
      opts.onDeltaProbe?.(probe);
      if (probe.authRedirected) {
        throw new Error("AUTH_EXPIRED: 抖店轻探针检测到登录已失效，请在 ego lite 中重新扫码登录");
      }
      if (probe.captchaDetected) {
        throw new Error("CAPTCHA_REQUIRED: 抖店轻探针检测到安全验证，请人工处理后重试");
      }
      if (
        probe.ok &&
        probe.stockUpOrders === 0 &&
        probe.aftersaleWaitAuditCount === 0 &&
        probe.aftersalePlatformAutoCount === opts.priorDeltaProbe.aftersalePlatformAutoCount &&
        probe.aftersaleAggregateTotal === opts.priorDeltaProbe.aftersaleAggregateTotal &&
        probe.aftersaleListTotal === opts.priorDeltaProbe.aftersaleListTotal &&
        probe.latestAftersaleId === opts.priorDeltaProbe.latestAftersaleId &&
        this.syncCursors.aftersaleWatermarkSec
      ) {
        return {
          driver: "ego_cdp",
          ordersCount: 0,
          aftersalesCount: 0,
          skippedClosedAftersales: 0,
          highRiskMakingRefunds: [],
          captureMetrics: {
            orderPagesCaptured: 0,
            orderCaptureMethod: "delta_skipped",
            aftersalePagesCaptured: 0,
            aftersaleCaptureMethod: "delta_skipped",
            aftersaleWatermarkSec: this.syncCursors.aftersaleWatermarkSec,
            deltaProbeShortCircuited: true,
            durationMs: Math.max(0, Date.now() - startedAt),
          },
        };
      }
      if (probe.ok && probe.stockUpOrders === 0) {
        skipOrderListByProbe = true;
      }
    }

    let orderCap: PassiveCaptureResult | undefined;
    let orderRows: ReturnType<typeof mergeDoudianOrderResponses>["rows"] = [];
    if (!skipOrderListByProbe) {
      orderCap = await this.captureEndpoint("orderList", "订单列表", {
        paginate: true,
        maxPages: 50,
        preferMaxPageSize: true,
      });
      const validOrderResponses = assertValidOrderCapture(orderCap, "抓单拦退");
      const orderMerged = mergeDoudianOrderResponses(validOrderResponses);
      await this.rememberSkuProductIds(orderMerged.skuProductIds);
      orderRows = orderMerged.rows;
    }

    const afterCutoffSec = this.syncCursors.aftersaleWatermarkSec
      ? Math.max(nowSec - 30 * 86400, this.syncCursors.aftersaleWatermarkSec - 24 * 3600)
      : nowSec - 30 * 86400;
    const afterCap = await this.captureEndpoint("aftersaleList", "售后列表", {
      paginate: true,
      maxPages: 30,
      preferMaxPageSize: true,
      stopBeforeEpochSec: afterCutoffSec,
      applyTimeStartSec: afterCutoffSec,
    });

    // S-04: Fail-Closed verification before touching commitDouyinCsv / confirmZeroRefundsToday
    const validAfterResponses = assertValidAftersaleCapture(afterCap, "抓单拦退");
    const afterMerged = mergeDoudianAftersaleResponses(validAfterResponses);

    if (afterMerged.unrecognizedStatusCount > 0) {
      throw new Error(`售后 JSON 含 ${afterMerged.unrecognizedStatusCount} 条未识别状态，按 Fail-Closed 中止自动入库防漏拦退单`);
    }

    const refundRows = afterMerged.rows;
    const skippedClosedAftersales = afterMerged.skippedClosedCount;
    const highRiskMakingRefunds: string[] = [];
    const highRiskMakingRefundCards: Record<string, OrderFulfillmentCard> = {};
    const shopId = this.getCurrentShopId();

    let committedSummary: OrdersPullResult["committedSummary"];
    if (this.opts.cloud) {
      if (refundRows.length > 0) {
        const cardMap = await batchLookupFulfillmentCards(
          this.opts.cloud,
          refundRows.map((rr) => rr.externalOrderId),
          this.shouldAbortFn,
        );
        for (const rr of refundRows) {
          const card = cardMap.get(rr.externalOrderId);
          if (card?.found && card.isMakingOrPast) {
            highRiskMakingRefunds.push(rr.externalOrderId);
            highRiskMakingRefundCards[rr.externalOrderId] = card;
          }
        }
      }

      const COMMIT_CHUNK_SIZE = 250;
      const orderChunks = chunkArray(orderRows, COMMIT_CHUNK_SIZE);
      const firstOrderIds = new Set<string>();
      for (const row of orderChunks[0] ?? []) {
        if (row.externalOrderId.trim()) firstOrderIds.add(row.externalOrderId.trim());
        if (row.parentExternalOrderId?.trim()) firstOrderIds.add(row.parentExternalOrderId.trim());
      }
      const prioritizedRefundRows: ParsedAftersaleRow[] = [];
      const remainingRefundRows: ParsedAftersaleRow[] = [];
      for (const rr of refundRows) {
        if (firstOrderIds.has(rr.externalOrderId.trim())) prioritizedRefundRows.push(rr);
        else remainingRefundRows.push(rr);
      }
      const orderedRefundRows = [...prioritizedRefundRows, ...remainingRefundRows];
      const refundChunks = chunkArray(orderedRefundRows, COMMIT_CHUNK_SIZE);
      const refundsByExtId = new Map<string, ParsedAftersaleRow[]>();
      for (const rr of orderedRefundRows) {
        const k = rr.externalOrderId.trim();
        if (!k) continue;
        const list = refundsByExtId.get(k);
        if (list) list.push(rr);
        else refundsByExtId.set(k, [rr]);
      }

      // Q-05: Chunk closedRefundExternalIds into batches of <= 500
      const closedChunks = chunkArray(afterMerged.closedOrderIds ?? [], 500);

      let createdPackages = 0;
      let mergedOrders = 0;
      let cancelledPreMake = 0;
      let autoDispatchedCount = 0;
      let sawAutoDispatched = false;
      let sawCancelPickupIds = false;
      const cancelPickupSet = new Set<string>();

      const recordCommitChunk = (res: {
        createdPackages?: number;
        mergedOrders?: number;
        cancelledPreMake?: number;
        autoDispatchedCount?: number;
        cancelPickupPendingPackageIds?: unknown;
      } | undefined) => {
        if (!res) return;
        createdPackages += Number(res.createdPackages ?? 0);
        mergedOrders += Number(res.mergedOrders ?? 0);
        cancelledPreMake += Number(res.cancelledPreMake ?? 0);
        if (typeof res.autoDispatchedCount === "number") {
          sawAutoDispatched = true;
          autoDispatchedCount += res.autoDispatchedCount;
        }
        if (Array.isArray(res.cancelPickupPendingPackageIds)) {
          sawCancelPickupIds = true;
          for (const id of res.cancelPickupPendingPackageIds) {
            if (typeof id === "string" && id.trim()) cancelPickupSet.add(id.trim());
          }
        }
      };

      const firstClosedChunk = closedChunks[0];
      const firstCommitRes = await this.opts.cloud.invoke<{
        createdPackages: number;
        mergedOrders: number;
        cancelledPreMake: number;
        autoDispatchedCount?: number;
        cancelPickupPendingPackageIds?: string[];
      }>("admin.commitDouyinCsv", {
        orderRows: orderChunks[0] ?? [],
        refundRows: refundChunks[0] ?? [],
        ...(firstClosedChunk?.length ? { closedRefundExternalIds: firstClosedChunk } : {}),
        confirmZeroRefundsToday: refundRows.length === 0,
        ...(shopId ? { doudianShopId: shopId } : {}),
        autoDispatchNow: true,
      });
      recordCommitChunk(firstCommitRes);

      for (let i = 1; i < orderChunks.length; i++) {
        const chunkOrders = orderChunks[i]!;
        const matchedRefunds: ParsedAftersaleRow[] = [];
        const seenChunkIds = new Set<string>();
        for (const row of chunkOrders) {
          for (const id of [row.externalOrderId.trim(), row.parentExternalOrderId?.trim()]) {
            if (!id || seenChunkIds.has(id)) continue;
            seenChunkIds.add(id);
            for (const rr of refundsByExtId.get(id) ?? []) {
              if (matchedRefunds.length < COMMIT_CHUNK_SIZE) matchedRefunds.push(rr);
            }
          }
        }
        const chunkRes = await this.opts.cloud.invoke<{
          createdPackages: number;
          mergedOrders: number;
          cancelledPreMake: number;
          autoDispatchedCount?: number;
          cancelPickupPendingPackageIds?: string[];
        }>("admin.commitDouyinCsv", {
          orderRows: chunkOrders,
          refundRows: matchedRefunds,
          confirmZeroRefundsToday: true,
          ...(shopId ? { doudianShopId: shopId } : {}),
          autoDispatchNow: true,
        });
        recordCommitChunk(chunkRes);
      }

      for (let j = 1; j < refundChunks.length; j++) {
        const chunkRes = await this.opts.cloud.invoke<{
          createdPackages: number;
          mergedOrders: number;
          cancelledPreMake: number;
          autoDispatchedCount?: number;
          cancelPickupPendingPackageIds?: string[];
        }>("admin.commitDouyinCsv", {
          orderRows: [],
          refundRows: refundChunks[j]!,
          confirmZeroRefundsToday: true,
          ...(shopId ? { doudianShopId: shopId } : {}),
          autoDispatchNow: false,
        });
        recordCommitChunk(chunkRes);
      }

      for (let k = 1; k < closedChunks.length; k++) {
        const chunkRes = await this.opts.cloud.invoke<{
          createdPackages: number;
          mergedOrders: number;
          cancelledPreMake: number;
          autoDispatchedCount?: number;
          cancelPickupPendingPackageIds?: string[];
        }>("admin.commitDouyinCsv", {
          orderRows: [],
          refundRows: [],
          closedRefundExternalIds: closedChunks[k],
          confirmZeroRefundsToday: true,
          ...(shopId ? { doudianShopId: shopId } : {}),
          autoDispatchNow: false,
        });
        recordCommitChunk(chunkRes);
      }

      committedSummary = {
        createdPackages,
        mergedOrders,
        cancelledPreMake,
        ...(sawAutoDispatched ? { autoDispatchedCount } : {}),
        ...(sawCancelPickupIds ? { cancelPickupPendingPackageIds: [...cancelPickupSet] } : {}),
      };
    }

    const nextAfterWatermark = afterCap.newestItemEpochSec ?? (refundRows.length > 0 || (afterCap.pagesCaptured ?? 0) > 0 ? nowSec : undefined);
    if (nextAfterWatermark) {
      this.updateSyncCursors({ aftersaleWatermarkSec: nextAfterWatermark });
    }

    const orderVerdict = evaluatePageCaptureOverflow({
      endpoint: "orderList",
      totalReported: orderCap?.totalReported ?? orderRows.length,
      capturedCount: orderRows.length,
      pageSizeObserved: orderCap?.pageSizeObserved,
      maxPages: 50,
      truncated: Boolean(orderCap?.truncated),
      stopReason: orderCap?.stopReason,
      softOverflowThreshold: orderCap?.captureMethod === "direct_fetch" ? 2500 : 800,
    });
    const afterVerdict = evaluatePageCaptureOverflow({
      endpoint: "aftersaleList",
      totalReported: afterCap.totalReported ?? refundRows.length,
      capturedCount: refundRows.length,
      pageSizeObserved: afterCap.pageSizeObserved,
      maxPages: 30,
      truncated: Boolean(afterCap.truncated),
      stopReason: afterCap.stopReason,
      softOverflowThreshold: afterCap.captureMethod === "direct_fetch" ? 2500 : 800,
    });
    const overflowWarning = orderVerdict.overflow
      ? orderVerdict
      : afterVerdict.overflow
        ? afterVerdict
        : orderVerdict.utilizationPct >= afterVerdict.utilizationPct
          ? orderVerdict
          : afterVerdict;

    return {
      driver: "ego_cdp",
      ordersCount: orderRows.length,
      aftersalesCount: refundRows.length,
      skippedClosedAftersales,
      highRiskMakingRefunds,
      ...(Object.keys(highRiskMakingRefundCards).length > 0 ? { highRiskMakingRefundCards } : {}),
      captureMetrics: {
        orderPagesCaptured: skipOrderListByProbe ? 0 : (orderCap?.pagesCaptured ?? 1),
        ...(orderCap?.pageSizeObserved ? { orderPageSize: orderCap.pageSizeObserved } : {}),
        ...(orderCap?.stopReason ? { orderStopReason: orderCap.stopReason } : {}),
        ...(skipOrderListByProbe
          ? { orderCaptureMethod: "delta_skipped" as const }
          : orderCap?.captureMethod
            ? { orderCaptureMethod: orderCap.captureMethod }
            : {}),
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
    if (!this.opts.cloud) {
      throw new Error("执行 5 锁发件前必须连接云端后台接口");
    }
    const walPath = this.opts.dispatchCheckpointPath;
    // S-08: If recovering from a crash with a weaver checkpoint still in `submitting` / `pending_waybill_upload`
    // (or explicitly flagged), reconcile parcelCenter FIRST (Fail-Closed) before re-shipping!
    const nowSec = Math.floor(Date.now() / 1000);
    if (opts.reconcileBeforeDispatch || hasSubmittingDispatchCheckpoint(walPath)) {
      // Step A: Immediately replay any authoritative waybills already saved inside pending WAL checkpoints (0-lag recovery!)
      const pendingCps = walPath
        ? loadDispatchCheckpoints(walPath).filter((c) => c.status === "submitting" || c.status === "pending_waybill_upload")
        : [];
      const replayedOrderIds = new Set<string>();
      const savedWaybillRows: Array<{ externalOrderId: string; trackingNo: string }> = [];
      for (const cp of pendingCps) {
        if (Array.isArray(cp.waybills) && cp.waybills.length > 0) {
          for (const wb of cp.waybills) {
            if (wb.externalOrderId && wb.trackingNo) {
              savedWaybillRows.push({ externalOrderId: wb.externalOrderId, trackingNo: wb.trackingNo });
            }
          }
        }
      }
      if (savedWaybillRows.length > 0) {
        for (const chunk of chunkArray(savedWaybillRows, 250)) {
          await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
        }
        for (const wb of savedWaybillRows) replayedOrderIds.add(wb.externalOrderId);
      }

      // Step B: Reconcile parcelCenter for any remaining unresolved WAL target orders (with short retry for read-replica lag)
      const unresolvedWalOrderIds = new Set<string>();
      for (const cp of pendingCps) {
        for (const oid of cp.targetOrderIds) {
          if (!replayedOrderIds.has(oid)) unresolvedWalOrderIds.add(oid);
        }
      }
      if (opts.reconcileBeforeDispatch || unresolvedWalOrderIds.size > 0) {
        const retryDelays = unresolvedWalOrderIds.size > 0 ? [0, 600, 1200] : [0];
        let lastValid = false;
        for (let attempt = 0; attempt < retryDelays.length; attempt++) {
          const delayMs = retryDelays[attempt] ?? 0;
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          const parcelCap = await this.captureEndpoint("parcelCenter", "崩恢复发前包裹对账", {
            paginate: true,
            maxPages: 15,
            preferMaxPageSize: true,
            stopBeforeEpochSec: nowSec - 24 * 3600,
          });
          const parcelListResps = parcelCap.responses.filter((r) => r.url.includes("/shopuser/power/getPackageList"));
          const hasValidParcelResp = parcelListResps.some((r) => r.status === 200);
          if (!hasValidParcelResp || parcelCap.truncated) {
            throw new Error("崩恢复包裹对账抓取不完整或超时（Fail-Closed），禁止清空发件 WAL 检查点，请重试对账");
          }
          lastValid = true;
          const parcelMerged = mergeDoudianParcelResponses(parcelListResps);
          if (parcelMerged.logisticsRows.length > 0) {
            for (const chunk of chunkArray(parcelMerged.logisticsRows, 250)) {
              await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
            }
            for (const row of parcelMerged.logisticsRows) {
              if (row.externalOrderId && row.trackingNo) unresolvedWalOrderIds.delete(row.externalOrderId);
            }
          }
          if (unresolvedWalOrderIds.size === 0) break;
        }
        if (!lastValid) {
          throw new Error("崩恢复包裹对账抓取不完整或超时（Fail-Closed），禁止清空发件 WAL 检查点，请重试对账");
        }
      }
      if (walPath) {
        const remaining = loadDispatchCheckpoints(walPath).filter(
          (c) => c.status !== "submitting" && c.status !== "pending_waybill_upload",
        );
        saveDispatchCheckpoints(walPath, remaining);
      }
    }

    const liveCfg = this.opts.getLiveConfig?.();
    const doudianShopId = this.getCurrentShopId();
    const primaryCarrier = liveCfg?.primaryCarrier ?? this.opts.primaryCarrier ?? "韵达快递";
    const fallbackCarrier = liveCfg?.fallbackCarrier ?? this.opts.fallbackCarrier ?? "中通快递";
    const maxFreightFen = liveCfg?.maxFreightFen ?? this.opts.maxFreightFen ?? 600;
    const preferDirectRpc = opts.preferDirectRpc ?? liveCfg?.onlinePostDirectRpc ?? true;

    const afterCutoffSec = this.syncCursors.aftersaleWatermarkSec
      ? Math.max(nowSec - 30 * 86400, this.syncCursors.aftersaleWatermarkSec - 24 * 3600)
      : nowSec - 30 * 86400;

    const runFullPreDispatchAftersaleScan = async (): Promise<string[]> => {
      const afterCap = await this.captureEndpoint("aftersaleList", "发前实时退单巡检", {
        paginate: true,
        maxPages: 30,
        preferMaxPageSize: true,
        stopBeforeEpochSec: afterCutoffSec,
        applyTimeStartSec: afterCutoffSec,
      });
      const validAfterResponses = assertValidAftersaleCapture(afterCap, "发前退单巡检");
      const liveAfterMerged = mergeDoudianAftersaleResponses(validAfterResponses);
      if (liveAfterMerged.unrecognizedStatusCount > 0) {
        throw new Error(`发前退单巡检含 ${liveAfterMerged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
      }
      if (afterCap.newestItemEpochSec) {
        this.updateSyncCursors({ aftersaleWatermarkSec: afterCap.newestItemEpochSec });
      }
      return liveAfterMerged.rows.map((x) => x.externalOrderId);
    };

    let queueRes: { groups: DoudianDispatchGroupItem[] };
    let liveRefundedOrderIds: string[];

    if (typeof this.opts.transport.queryAftersalesByOrderIds === "function") {
      // Query dispatch queue FIRST so we can run O(1) exact batch collision check on this wave's targetOrderIds
      queueRes = await this.opts.cloud.invoke<{ groups: DoudianDispatchGroupItem[] }>(
        "admin.listDoudianDispatchQueue",
        {
          ...(doudianShopId ? { doudianShopId } : {}),
          onlyEligibleNow: !opts.singleWeaverId,
        },
      );
      let candidateGroups = opts.singleWeaverId
        ? (queueRes.groups ?? []).filter((g) => g.weaverId === opts.singleWeaverId)
        : [...(queueRes.groups ?? [])];
      if (Array.isArray(opts.weaverIds) && opts.weaverIds.length > 0) {
        const idSet = new Set(opts.weaverIds.map((s) => s.trim()).filter(Boolean));
        candidateGroups = candidateGroups.filter((g) => idSet.has(g.weaverId));
      }
      if (opts.urgentOnly) {
        candidateGroups = candidateGroups.filter((g) => isUrgentDispatchGroup(g));
      }
      const queryOrderIds = [
        ...new Set(
          candidateGroups
            .filter((g) => !g.blockedReason)
            .flatMap((g) =>
              (g.unscheduledCommaOrderIds || g.commaOrderIds || "")
                .split(",")
                .map((s) => s.trim().replace(/_\d+$/, ""))
                .filter(Boolean),
            ),
        ),
      ];

      if (queryOrderIds.length === 0) {
        liveRefundedOrderIds = [];
      } else if (queryOrderIds.length <= 160) {
        const afterCap = await this.opts.transport.queryAftersalesByOrderIds(queryOrderIds);
        assertCaptureHealthy(afterCap, "发前精准退单核对");
        const validAfterResponses = assertValidAftersaleCapture(afterCap, "发前精准退单核对");
        const liveAfterMerged = mergeDoudianAftersaleResponses(validAfterResponses);
        if (liveAfterMerged.unrecognizedStatusCount > 0) {
          throw new Error(`发前精准退单核对含 ${liveAfterMerged.unrecognizedStatusCount} 条未识别售后状态，按 Fail-Closed 中止发件`);
        }
        const refundedSet = new Set<string>();
        for (const r of liveAfterMerged.rows) {
          if (r.externalOrderId) refundedSet.add(r.externalOrderId);
          if (r.parentExternalOrderId) refundedSet.add(r.parentExternalOrderId);
        }
        liveRefundedOrderIds = [...refundedSet];
      } else {
        liveRefundedOrderIds = await runFullPreDispatchAftersaleScan();
      }
    } else {
      // Legacy transport fallback: run full aftersale scan before querying dispatch queue (Fail-Closed)
      liveRefundedOrderIds = await runFullPreDispatchAftersaleScan();
      queueRes = await this.opts.cloud.invoke<{ groups: DoudianDispatchGroupItem[] }>(
        "admin.listDoudianDispatchQueue",
        {
          ...(doudianShopId ? { doudianShopId } : {}),
          onlyEligibleNow: !opts.singleWeaverId,
        },
      );
    }

    const dispatchTransport: EgoBrowserTransport = preferDirectRpc
      ? this.opts.transport
      : {
          ...this.opts.transport,
          executeOnlinePostGroup: (params) =>
            this.opts.transport.executeOnlinePostGroup({
              ...params,
              input: {
                ...params.input,
                preferDirectRpc: false,
              },
            }),
        };

    const immediatelyUploadedOrders = new Set<string>();
    const pipelineEnabled = Boolean(this.opts.transport.supportsPipelinedSubmitHook);
    let pendingSingleUpload: Promise<void> | null = null;
    const flushPendingUpload = async () => {
      if (!pendingSingleUpload) return;
      const p = pendingSingleUpload;
      pendingSingleUpload = null;
      await p;
    };
    const res = await runDispatchWaveWriter(
      {
        transport: dispatchTransport,
        locators: this.locators,
        groups: queueRes.groups ?? [],
        liveRefundedOrderIds,
        primaryCarrier,
        fallbackCarrier,
        maxFreightFen,
        shouldAbort: opts.shouldAbort ?? this.shouldAbortFn,
        // S-08: Persist atomic WAL checkpoint `submitting` before each weaver submit
        onBeforeWeaverSubmit: ({ weaverId, weaverNo, targetOrderIds }) => {
          upsertDispatchCheckpoint(walPath, {
            weaverId,
            weaverNo,
            targetOrderIds,
            status: "submitting",
            updatedAt: Date.now(),
          });
        },
        ...(pipelineEnabled
          ? {
              onBeforeSubmitClick: async () => {
                await flushPendingUpload();
              },
              onWaveFinally: async () => {
                await flushPendingUpload();
              },
            }
          : {}),
        // S-08: Upload authoritative orderId->trackingNo waybills immediately (or 1-stage pipelined); unmapped/async stay `pending_waybill_upload`
        onAfterWeaverSubmitted: async ({ weaverId, weaverNo, targetOrderIds, trackingNos, capturedWaybills, warning }) => {
          const immediateTracks = [...new Set(trackingNos.map((t) => t.trim()).filter(Boolean))];
          const exactRows: Array<{ externalOrderId: string; trackingNo: string }> =
            capturedWaybills && capturedWaybills.length > 0
              ? capturedWaybills
                  .map((w) => ({ externalOrderId: w.externalOrderId.trim(), trackingNo: w.trackingNo.trim() }))
                  .filter((w) => Boolean(w.externalOrderId && w.trackingNo))
              : targetOrderIds.length === 1 && immediateTracks.length === 1
                ? [{ externalOrderId: targetOrderIds[0]!, trackingNo: immediateTracks[0]! }]
                : [];
          const hasImmediateUpload = exactRows.length > 0 && Boolean(this.opts.cloud);
          const allTargetsCovered =
            exactRows.length > 0 &&
            targetOrderIds.every((oid) => exactRows.some((r) => r.externalOrderId === oid));
          const isPartialFailure = Boolean(warning && /部分下单失败/.test(warning));

          if (hasImmediateUpload && pipelineEnabled && !isPartialFailure) {
            await flushPendingUpload();
            upsertDispatchCheckpoint(walPath, {
              weaverId,
              weaverNo,
              targetOrderIds,
              status: "pending_waybill_upload",
              trackingNos: immediateTracks,
              waybills: exactRows,
              updatedAt: Date.now(),
            });
            const uploadTask = this.opts.cloud!.invoke("admin.importDouyinLogistics", {
              rows: exactRows,
            }).then(() => {
              for (const r of exactRows) immediatelyUploadedOrders.add(r.externalOrderId);
              upsertDispatchCheckpoint(walPath, {
                weaverId,
                weaverNo,
                targetOrderIds,
                status: allTargetsCovered ? "submitted" : "pending_waybill_upload",
                trackingNos: immediateTracks,
                waybills: exactRows,
                updatedAt: Date.now(),
              });
            });
            uploadTask.catch(() => {});
            pendingSingleUpload = uploadTask;
            return;
          }
          await flushPendingUpload();
          let immediateUploaded = false;
          if (hasImmediateUpload) {
            await this.opts.cloud!.invoke("admin.importDouyinLogistics", {
              rows: exactRows,
            });
            for (const r of exactRows) immediatelyUploadedOrders.add(r.externalOrderId);
            immediateUploaded = allTargetsCovered || isPartialFailure;
          }
          upsertDispatchCheckpoint(walPath, {
            weaverId,
            weaverNo,
            targetOrderIds,
            status: immediateUploaded ? "submitted" : "pending_waybill_upload",
            trackingNos: immediateTracks,
            ...(exactRows.length > 0 ? { waybills: exactRows } : {}),
            updatedAt: Date.now(),
          });
        },
      },
      opts,
    );

    // 1. Collect any remaining submitted orders that didn't get an immediate single-order waybill (multi-order or async)
    const pendingOrderToDetailIdx = new Map<string, number>();
    const details = res.details ?? [];
    for (let detailIdx = 0; detailIdx < details.length; detailIdx++) {
      const d = details[detailIdx]!;
      if (d.outcome !== "submitted") continue;
      const g = (queueRes.groups ?? []).find((x) => x.weaverId === d.weaverId);
      const oids = (g?.unscheduledCommaOrderIds || g?.commaOrderIds || "").split(",").map((s) => s.trim()).filter(Boolean);
      if (oids.length > 0 && oids.every((oid) => immediatelyUploadedOrders.has(oid))) {
        continue;
      }
      // On explicit partial batch failure where succeeded orders were already uploaded authoritatively, do NOT clear tracks or backfill failed orders
      if (d.reason && /部分下单失败/.test(d.reason) && oids.some((oid) => immediatelyUploadedOrders.has(oid))) {
        continue;
      }
      // Multi-order batches without authoritative waybill pairs NEVER positionally zip; match strictly by externalOrderId via parcelCenter
      if (!oids.some((oid) => immediatelyUploadedOrders.has(oid))) {
        d.trackingNos = [];
      }
      for (const oid of oids) {
        if (!immediatelyUploadedOrders.has(oid)) pendingOrderToDetailIdx.set(oid, detailIdx);
      }
    }

    // 2. 针对异步延迟出号或批量多单的目标订单，按退避阶梯精准核对 parcelCenter（仅认 targetOrderIds 命中的真实运单号）
    if (pendingOrderToDetailIdx.size > 0) {
      const delays = this.opts.waybillRetryDelaysMs ?? [2500, 4000, 6000];
      const abortBackfill = opts.shouldAbort ?? this.shouldAbortFn;
      const recoveredRows: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number }> = [];
      for (const delayMs of delays) {
        if (pendingOrderToDetailIdx.size === 0 || abortBackfill?.()) break;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (abortBackfill?.()) break;
        try {
          const parcelCap = await this.captureEndpoint("parcelCenter", "发后运单回补核对", {
            paginate: true,
            maxPages: 15,
            preferMaxPageSize: true,
            stopBeforeEpochSec: Math.floor(Date.now() / 1000) - 2 * 3600,
          });
          const parcelMerged = mergeDoudianParcelResponses(
            parcelCap.responses.filter((r) => r.url.includes("/shopuser/power/getPackageList")),
          );
          for (const row of parcelMerged.logisticsRows) {
            const detailIdx = pendingOrderToDetailIdx.get(row.externalOrderId);
            const track = row.trackingNo?.trim();
            if (detailIdx === undefined || !track) continue;
            recoveredRows.push({ ...row, trackingNo: track });
            const detail = details[detailIdx]!;
            const nextTracks = new Set(detail.trackingNos ?? []);
            nextTracks.add(track);
            detail.trackingNos = [...nextTracks];
            pendingOrderToDetailIdx.delete(row.externalOrderId);
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (/CAPTCHA_REQUIRED|AUTH_EXPIRED/i.test(errMsg)) {
            throw err;
          }
          // Retry on next backoff step
        }
      }
      if (recoveredRows.length > 0) {
        for (const chunk of chunkArray(recoveredRows, 250)) {
          await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
        }
        const recoveredOrderIds = new Set(recoveredRows.map((r) => r.externalOrderId));
        for (const d of details) {
          if (d.outcome !== "submitted") continue;
          const g = (queueRes.groups ?? []).find((x) => x.weaverId === d.weaverId);
          const oids = (g?.unscheduledCommaOrderIds || g?.commaOrderIds || "").split(",").map((s) => s.trim()).filter(Boolean);
          if (oids.length > 0 && oids.every((oid) => immediatelyUploadedOrders.has(oid) || recoveredOrderIds.has(oid))) {
            upsertDispatchCheckpoint(walPath, {
              weaverId: d.weaverId,
              weaverNo: g?.weaverNo ?? "",
              targetOrderIds: oids,
              status: "submitted",
              trackingNos: d.trackingNos ?? [],
              updatedAt: Date.now(),
            });
          }
        }
      }
    }

    // 以本次波次实际核验到的唯一运单数作为 capturedWaybills，杜绝全局其他包裹误充数
    const verifiedTracks = new Set<string>();
    for (const d of details) {
      if (d.outcome !== "submitted") continue;
      for (const tn of d.trackingNos ?? []) {
        if (tn.trim()) verifiedTracks.add(tn.trim());
      }
    }
    res.capturedWaybills = verifiedTracks.size;
    return res;
  }

  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.shouldAbortFn?.()) {
      throw new Error("ABORTED: 收到停止指令，已中止包裹与运费对账");
    }
    // B-03: Split parcel capture into 5-day active parcels + 21-day signed parcels (`packageState: "3"`)
    const parcelCutoffSec = this.syncCursors.parcelWatermarkSec
      ? Math.max(nowSec - 5 * 86400, this.syncCursors.parcelWatermarkSec - 24 * 3600)
      : nowSec - 5 * 86400;
    const parcelCap = await this.captureEndpoint("parcelCenter", "包裹中心", {
      paginate: true,
      maxPages: 60,
      preferMaxPageSize: true,
      stopBeforeEpochSec: parcelCutoffSec,
    });
    if (parcelCap.truncated) {
      throw new Error("包裹中心分页采集不完整（truncated），按 Fail-Closed 中止对账");
    }
    if (this.shouldAbortFn?.()) {
      throw new Error("ABORTED: 收到停止指令，已中止包裹与运费对账");
    }
    const signedParcelCap = await this.captureEndpoint("parcelCenter", "包裹中心(21天签收)", {
      paginate: true,
      maxPages: 60,
      preferMaxPageSize: true,
      packageState: "3",
      stopBeforeEpochSec: nowSec - 21 * 86400,
    });
    if (signedParcelCap.truncated) {
      throw new Error("包裹中心 21 天签收分页采集不完整（truncated），按 Fail-Closed 中止对账");
    }
    if (this.shouldAbortFn?.()) {
      throw new Error("ABORTED: 收到停止指令，已中止包裹与运费对账");
    }

    // B-09: Pass watermark cutoff to QuerySettlementList (egoDriver adds an extra 24h window cushion -> 48h total overlap)
    const billCutoffSec = this.syncCursors.shippingBillWatermarkSec
      ? Math.max(nowSec - 14 * 86400, this.syncCursors.shippingBillWatermarkSec - 24 * 3600)
      : nowSec - 14 * 86400;
    const billCap = await this.captureEndpoint("shippingBill", "运费账单", {
      paginate: true,
      maxPages: 60,
      preferMaxPageSize: true,
      stopBeforeEpochSec: billCutoffSec,
    });
    if (billCap.truncated) {
      throw new Error("运费账单分页采集不完整（truncated），按 Fail-Closed 中止核对运费");
    }

    const mergedParcelResponses = [
      ...parcelCap.responses.filter((r) => r.url.includes("/shopuser/power/getPackageList")),
      ...signedParcelCap.responses.filter((r) => r.url.includes("/shopuser/power/getPackageList")),
    ];
    const parcelMerged = mergeDoudianParcelResponses(mergedParcelResponses);
    const logisticsRows = parcelMerged.logisticsRows;
    const anomalyItems = parcelMerged.anomalyItems;
    const pickupScheduledOnly = parcelMerged.pickupScheduledOnlyCount;

    const billMerged = mergeDoudianShippingBillResponses(
      billCap.responses.filter((r) => r.url.includes("QuerySettlementList")),
    );
    if (billMerged.errors.length > 0) {
      throw new Error(`运费账单解析失败（${billMerged.errors.slice(0, 3).join("；")}）`);
    }
    const bills = billMerged.bills;

    let newlyPickedUp = parcelMerged.pickedUpCount;
    let newlySigned = parcelMerged.signedCount;
    let anomaliesReported = anomalyItems.length;
    let billsReconciled = bills.length;
    let billsNotFound = 0;

    if (this.opts.cloud) {
      if (logisticsRows.length > 0) {
        let totalShipped = 0;
        let totalSigned = 0;
        let sawShipped = false;
        let sawSigned = false;
        for (const chunk of chunkArray(logisticsRows, 250)) {
          const logRes = await this.opts.cloud.invoke<{
            pickupScheduledUpdated?: number;
            shippedUpdated?: number;
            signedUpdated?: number;
          }>("admin.importDouyinLogistics", { rows: chunk });
          if (typeof logRes?.shippedUpdated === "number") {
            sawShipped = true;
            totalShipped += logRes.shippedUpdated;
          }
          if (typeof logRes?.signedUpdated === "number") {
            sawSigned = true;
            totalSigned += logRes.signedUpdated;
          }
        }
        if (sawShipped) newlyPickedUp = totalShipped;
        if (sawSigned) newlySigned = totalSigned;
      }
      if (anomalyItems.length > 0) {
        // Q-05: Chunk anomalyItems into batches of <= 200
        let totalTicketsCreated = 0;
        let sawServerCount = false;
        for (const batch of chunkArray(anomalyItems, 200)) {
          const anomRes = await this.opts.cloud.invoke<{ ticketsCreated?: number }>("admin.reportDoudianAnomalies", {
            items: batch,
          });
          if (typeof anomRes?.ticketsCreated === "number") {
            sawServerCount = true;
            totalTicketsCreated += anomRes.ticketsCreated;
          }
        }
        if (sawServerCount) anomaliesReported = totalTicketsCreated;
      }
      if (bills.length > 0) {
        let totalUpdatedBills = 0;
        let totalNotFoundBills = 0;
        let sawBillUpdated = false;
        for (const chunk of chunkArray(bills, 250)) {
          const billRes = await this.opts.cloud.invoke<{ updatedCount?: number; notFoundTrackingNos?: string[] }>(
            "admin.reconcileDouyinShippingBills",
            { bills: chunk },
          );
          if (typeof billRes?.updatedCount === "number") {
            sawBillUpdated = true;
            totalUpdatedBills += billRes.updatedCount;
          }
          if (Array.isArray(billRes?.notFoundTrackingNos)) {
            totalNotFoundBills += billRes.notFoundTrackingNos.length;
          }
        }
        if (sawBillUpdated) billsReconciled = totalUpdatedBills;
        billsNotFound = totalNotFoundBills;
      }
    }

    const nextParcelWatermark =
      parcelCap.newestItemEpochSec ??
      signedParcelCap.newestItemEpochSec ??
      (logisticsRows.length > 0 || (parcelCap.pagesCaptured ?? 0) > 0 ? nowSec : undefined);
    const nextBillWatermark = billCap.newestItemEpochSec ?? (bills.length > 0 || (billCap.pagesCaptured ?? 0) > 0 ? nowSec : undefined);
    if (nextParcelWatermark || nextBillWatermark) {
      this.updateSyncCursors({
        ...(nextParcelWatermark ? { parcelWatermarkSec: nextParcelWatermark } : {}),
        ...(nextBillWatermark ? { shippingBillWatermarkSec: nextBillWatermark } : {}),
      });
    }

    return {
      driver: "ego_cdp",
      newlyPickedUp,
      newlySigned,
      pickupScheduledOnly,
      anomaliesReported,
      billsReconciled,
      billsNotFound,
    };
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    const addrCap = await this.captureEndpoint("addressList", "地址库");
    const addressBook = mergeDoudianAddressBookResponses(addrCap.responses);
    const shopId = this.getCurrentShopId();

    let enrichedAction = action;
    if (action.kind === "verify_delete_3locks" && action.inFlightPackageCount === undefined && action.weaverId && this.opts.cloud) {
      const pre = await this.opts.cloud.invoke<{ inFlightPackageIds?: string[] }>(
        "admin.checkWeaverAddressDeletePreflight",
        {
          userId: action.weaverId,
          ...(shopId ? { doudianShopId: shopId } : {}),
        },
      );
      enrichedAction = {
        ...action,
        inFlightPackageCount: Array.isArray(pre.inFlightPackageIds) ? pre.inFlightPackageIds.length : null,
      };
    }

    return runWeaverAddressSyncWriter(enrichedAction, {
      transport: this.opts.transport,
      locators: this.locators,
      addressBook,
    });
  }

  /** Fast L2/L3 probe: captures Doudian address book & checks login/captcha status. */
  async probeSessionAndAddressBook(): Promise<{
    authRedirected: boolean;
    captchaDetected: boolean;
    finalUrl: string;
    addressBook: ParsedDoudianAddressBook;
  }> {
    const ep = this.locators.passiveJsonEndpoints.addressList;
    if (!ep) throw new Error("未配置抖店地址库端点 addressList");
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl,
      urlPatterns: ep.urlPatterns,
      paginate: true,
      maxPages: 10,
      noAutoRecover: true,
      directFetchKind: "addressList",
    });
    if (!cap.authRedirected && !cap.captchaDetected) {
      const badResp = cap.responses.find((r) => r.status === 0 || r.status >= 500);
      if (badResp) {
        throw new Error(`地址库接口返回异常 HTTP ${badResp.status}`);
      }
      if (cap.responses.filter((r) => r.status === 200).length === 0) {
        throw new Error("未捕获到有效的 HTTP 200 地址库响应，按 Fail-Closed 中止");
      }
      if (cap.truncated) {
        throw new Error("地址库分页采集不完整（truncated），请重试探针");
      }
    }
    const addressBook = mergeDoudianAddressBookResponses(cap.responses);
    return {
      authRedirected: cap.authRedirected,
      captchaDetected: cap.captchaDetected,
      finalUrl: cap.finalUrl,
      addressBook,
    };
  }

  /** Fast L3 probe: captures recent Doudian aftersale/refund orders to detect collisions before dispatch. */
  async probeActiveAftersalesFast(): Promise<{
    authRedirected: boolean;
    captchaDetected: boolean;
    activeRefundOrderIds: string[];
  }> {
    const ep = this.locators.passiveJsonEndpoints.aftersaleList;
    if (!ep) throw new Error("未配置抖店售后列表端点 aftersaleList");
    const nowSec = Math.floor(Date.now() / 1000);
    const cap = await this.opts.transport.capturePassiveJson({
      pageUrl: ep.pageUrl,
      urlPatterns: ep.urlPatterns,
      paginate: true,
      maxPages: 10,
      preferMaxPageSize: true,
      noAutoRecover: true,
      directFetchKind: "aftersaleList",
      applyTimeStartSec: nowSec - 30 * 86400,
    });
    if (!cap.authRedirected && !cap.captchaDetected) {
      assertValidAftersaleCapture(cap, "快速售后探针");
    }
    const merged = mergeDoudianAftersaleResponses(cap.responses);
    return {
      authRedirected: cap.authRedirected,
      captchaDetected: cap.captchaDetected,
      activeRefundOrderIds: [...new Set(merged.rows.map((r) => r.externalOrderId))],
    };
  }

  /** L4 read-only DOM contract check on Doudian online-post page. */
  async probeOnlinePostDomContract(): Promise<OnlinePostDomProbeResult | null> {
    if (!this.opts.transport.probeOnlinePostDom) return null;
    return this.opts.transport.probeOnlinePostDom({
      locators: this.locators.writers.onlinePost,
    });
  }

  /** Auto-heals a wedged ego lite browser network process (Stage 1 hot NetworkService respawn / Stage 2 background restart). */
  async recoverBrowserNetwork(opts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult | null> {
    if (!this.opts.transport.recoverBrowserNetwork) return null;
    return this.opts.transport.recoverBrowserNetwork(opts);
  }

  /** Automatically cancels an un-picked-up Doudian online-post courier booking on buyer refund confirmation. */
  async cancelScheduledPickup(params: { externalOrderId: string; trackingNo?: string }): Promise<CancelPickupExecutionResult> {
    if (!this.opts.transport.cancelOnlinePostPickup) {
      return { outcome: "cancel_failed", detail: "当前传输层未启用自动取消寄件能力，请人工去抖店取消" };
    }
    return this.opts.transport.cancelOnlinePostPickup({
      externalOrderId: params.externalOrderId,
      trackingNo: params.trackingNo,
      locators: this.locators.writers.onlinePost,
    });
  }

  /**
   * L4 dry-run fill on a real pending order (mode: assist_fill, dryRunReset: true).
   * Strictly NEVER clicks submit (`submitted === false`), verifies 5-lock gates + double snapshot, then resets page.
   */
  async dryRunOnlinePostSingleOrder(params: {
    group: DoudianDispatchGroupItem;
    orderId: string;
    liveRefundedOrderIds: readonly string[];
  }): Promise<{
    ok: boolean;
    orderId: string;
    weaverId: string;
    weaverNo: string;
    doudianAddressAlias: string;
    selectedAddressText: string;
    selectedCarrierText: string;
    estimatedFreightFen: number | null;
    maxFreightFen: number;
    allGatesGreen: boolean;
    blockingReasons: string[];
    submitted: boolean;
    resetDone: boolean;
  }> {
    const liveCfg = this.opts.getLiveConfig?.() ?? {};
    const primaryCarrier = liveCfg.primaryCarrier ?? this.opts.primaryCarrier ?? "韵达快递";
    const fallbackCarrier = liveCfg.fallbackCarrier ?? this.opts.fallbackCarrier ?? "中通快递";
    const maxFreightFen = liveCfg.maxFreightFen ?? this.opts.maxFreightFen ?? 600;
    const groupExcludedCarriers = [...new Set((params.group.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];

    const exec = await this.opts.transport.executeOnlinePostGroup({
      input: {
        weaverId: params.group.weaverId,
        weaverNo: params.group.weaverNo,
        doudianAddressAlias: params.group.doudianAddressAlias,
        targetOrderIds: [params.orderId],
        primaryCarrier,
        fallbackCarrier,
        blockedCarriers: params.group.blockedCarriers,
        ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
        preferJdUrgentRelay: params.group.preferJdUrgentRelay,
        maxFreightFen,
        knownRefundedOrderIds: [...params.liveRefundedOrderIds],
        mode: "assist_fill",
        dryRunReset: true,
      },
      locators: this.locators.writers.onlinePost,
    });

    const gate1 = evaluateFourDispatchGates({
      targetOrderIds: [params.orderId],
      selectedOrderIds: exec.firstSnapshot.selectedOrderIds,
      weaverNo: params.group.weaverNo,
      matchedAddressOptions: exec.firstSnapshot.matchedAddressOptions,
      duplicateAddressDetected: exec.firstSnapshot.duplicateAddressDetected,
      verifiedUniqueCount: exec.firstSnapshot.verifiedUniqueAddressCount,
      selectedAddressText: exec.firstSnapshot.selectedAddressText,
      selectedCarrierText: exec.firstSnapshot.selectedCarrierText,
      primaryCarrier,
      fallbackCarrier,
      blockedCarriers: params.group.blockedCarriers,
      ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
      preferJdUrgentRelay: params.group.preferJdUrgentRelay,
      estimatedFreightFen: exec.firstSnapshot.estimatedFreightFen,
      perPackageFreightFen: exec.firstSnapshot.perPackageFreightFen,
      maxFreightFen,
      blockingAlerts: exec.firstSnapshot.blockingAlerts,
      knownRefundedOrderIds: params.liveRefundedOrderIds,
      rowRefundedOrderIds: exec.firstSnapshot.rowRefundedOrderIds,
    });

    const blockingReasons: string[] = [];
    if (!gate1.allGreen) {
      for (const g of gate1.gates) {
        if (!g.passed && g.detail) blockingReasons.push(g.detail);
      }
    }
    if (exec.secondSnapshot) {
      const gate2 = evaluateFourDispatchGates({
        targetOrderIds: [params.orderId],
        selectedOrderIds: exec.secondSnapshot.selectedOrderIds,
        weaverNo: params.group.weaverNo,
        matchedAddressOptions: exec.secondSnapshot.matchedAddressOptions,
        duplicateAddressDetected: exec.secondSnapshot.duplicateAddressDetected,
        verifiedUniqueCount: exec.secondSnapshot.verifiedUniqueAddressCount,
        selectedAddressText: exec.secondSnapshot.selectedAddressText,
        selectedCarrierText: exec.secondSnapshot.selectedCarrierText,
        primaryCarrier,
        fallbackCarrier,
        blockedCarriers: params.group.blockedCarriers,
        ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
        preferJdUrgentRelay: params.group.preferJdUrgentRelay,
        estimatedFreightFen: exec.secondSnapshot.estimatedFreightFen,
        perPackageFreightFen: exec.secondSnapshot.perPackageFreightFen,
        maxFreightFen,
        blockingAlerts: exec.secondSnapshot.blockingAlerts,
        knownRefundedOrderIds: params.liveRefundedOrderIds,
        rowRefundedOrderIds: exec.secondSnapshot.rowRefundedOrderIds,
      });
      const dbl = validateDoubleSnapshotEqual(gate1, gate2);
      if (!dbl.valid && dbl.reason) blockingReasons.push(dbl.reason);
    }
    if (exec.submitted) {
      blockingReasons.push("演练安全断言异常：dryRun 触发了提交");
    }

    return {
      ok: blockingReasons.length === 0 && !exec.submitted,
      orderId: params.orderId,
      weaverId: params.group.weaverId,
      weaverNo: params.group.weaverNo,
      doudianAddressAlias: params.group.doudianAddressAlias,
      selectedAddressText: exec.firstSnapshot.selectedAddressText,
      selectedCarrierText: exec.firstSnapshot.selectedCarrierText,
      estimatedFreightFen: exec.firstSnapshot.estimatedFreightFen,
      maxFreightFen,
      allGatesGreen: blockingReasons.length === 0,
      blockingReasons,
      submitted: Boolean(exec.submitted),
      resetDone: Boolean(exec.resetDone),
    };
  }
}
