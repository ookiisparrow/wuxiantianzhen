import crypto from "node:crypto";
import {
  DOUDIAN_OPENAPI_NON_JSON_CAPTCHA_RE,
  DOUDIAN_OPENAPI_ORIGIN,
  assertOutboundDoudianOrderId,
  extractDoudianBizCodeEntries,
  extractDoudianOrderTags,
  extractWeaverShortCode,
  matchesWeaverAddressOption,
  resolveRefundFulfillmentCard,
  toCstDate,
  validateDoudianListingDraft,
  validateNewAddressForm,
  type DispatchWaveResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type DoudianOutboundOrderId,
  type DoudianShopProfile,
  type EnvStage,
  type OrderFulfillmentCard,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type SalesChannelPort,
  type StockSyncResult,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import type { BrowserLockToken } from "../browserSession.ts";
import { chunkShippingBillsByTrackingNo } from "../csvHotFolder.ts";
import { commitDouyinBatchToCloud, evaluateStockSyncNeed } from "../domainHelpers.ts";
import { assertLiveDoudianWriteAllowed, type DoudianOutboundWriteAction, type LiveDoudianWriteTarget } from "../ego/riskForensics.ts";
import { chunkArray, isRecord } from "../fsUtils.ts";
import { mergeDoudianAftersaleResponses, normalizeDoudianEpochMs } from "../jsonParsers.ts";
import type { WorkstationDispatchWaveOptions } from "../writers/dispatchWriter.ts";
import { batchLookupFulfillmentCards, isActiveHighRiskMakingCard, type WorkstationCloudClient } from "./egoCdpDriver.ts";
import { extractFailedLogisticsImportIds } from "./dispatchWalReconciler.ts";

export interface DoudianOpenApiConfig { appKey: string; appSecret: string; accessToken: string; shopId?: string; baseUrl?: string; }
export interface DoudianOpenApiTransport { call<T = Record<string, unknown>>(method: string, paramJson: Record<string, unknown>): Promise<T>; }

export function signDoudianOpenApiRequest(params: {
  appKey: string; appSecret: string; method: string; paramJson: string; timestamp: string; v?: string;
}): string {
  const v = params.v ?? "2";
  const signPattern = `${params.appSecret}app_key${params.appKey}method${params.method}param_json${params.paramJson}timestamp${params.timestamp}v${v}${params.appSecret}`;
  return crypto.createHmac("sha256", params.appSecret).update(signPattern, "utf8").digest("hex");
}

function sortCanonicalValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(sortCanonicalValue);
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, sortCanonicalValue(obj[k])]));
  }
  return val;
}

function assertOpenApiResponseOk(res: unknown, method?: string): void {
  const prefix = method ? `Doudian OpenAPI ${method}` : "Doudian OpenAPI";
  if (!res || typeof res !== "object" || Array.isArray(res)) {
    throw new Error(`${prefix} 响应体为空或非对象，按 Fail-Closed 中止`);
  }
  const obj = res as { msg?: unknown; message?: unknown; sub_msg?: unknown };
  const detail = String(obj.sub_msg ?? obj.msg ?? obj.message ?? "调用失败");
  const entries = extractDoudianBizCodeEntries(res);
  const nonCodeFail = entries.find((e) => e.field !== "code" && e.value !== "0");
  if (nonCodeFail) throw new Error(`${prefix} [${nonCodeFail.field}=${nonCodeFail.value}] ${detail}`);
  const codeFail = entries.find((e) => e.field === "code" && e.value !== "0" && e.value !== "10000");
  if (codeFail) throw new Error(`${prefix} [${codeFail.value}] ${detail}`);
}

export function createHttpDoudianOpenApiTransport(config: DoudianOpenApiConfig, fetchImpl: typeof fetch = fetch): DoudianOpenApiTransport {
  const baseUrl = (config.baseUrl ?? DOUDIAN_OPENAPI_ORIGIN).replace(/\/+$/, "");
  return {
    async call<T = Record<string, unknown>>(method: string, paramObj: Record<string, unknown>): Promise<T> {
      if (!config.appKey.trim() || !config.appSecret.trim() || !config.accessToken.trim()) {
        throw new Error("企业店抖店 OpenAPI 尚未配置 appKey / appSecret / accessToken");
      }
      const paramJson = JSON.stringify(sortCanonicalValue(paramObj));
      const timestamp = toCstDate(Date.now()).toISOString().replace("T", " ").slice(0, 19);
      const sign = signDoudianOpenApiRequest({ appKey: config.appKey, appSecret: config.appSecret, method, paramJson, timestamp });
      const qs = new URLSearchParams({
        app_key: config.appKey, method, timestamp, v: "2", sign, sign_method: "hmac-sha256", access_token: config.accessToken,
      });
      const res = await fetchImpl(`${baseUrl}/${method.replace(/\./g, "/")}?${qs.toString()}`, {
        method: "POST", headers: { "Content-Type": "application/json;charset=UTF-8" }, body: paramJson, signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Doudian OpenAPI HTTP_${res.status}`);
      let json: { data?: T };
      if (typeof res.text === "function") {
        const rawText = await res.text();
        try {
          json = JSON.parse(rawText) as { data?: T };
        } catch {
          const snippet = rawText.slice(0, 240);
          const isCaptcha = DOUDIAN_OPENAPI_NON_JSON_CAPTCHA_RE.test(snippet);
          throw new Error(`${isCaptcha ? "CAPTCHA_REQUIRED" : "AUTH_EXPIRED"}: Doudian OpenAPI ${method} 返回非 JSON 响应（可能触发登录失效或风控验证）`);
        }
      } else {
        try {
          json = (await res.json()) as { data?: T };
        } catch {
          throw new Error(`AUTH_EXPIRED: Doudian OpenAPI ${method} 返回非 JSON 响应（可能触发登录失效或风控验证）`);
        }
      }
      assertOpenApiResponseOk(json, method);
      return (json.data !== undefined ? json.data : (json as unknown as T)) as T;
    },
  };
}

function extractCurrentStockFromOpenApiPayload(res: unknown, skuCode: string): number | undefined {
  if (!isRecord(res)) return undefined;
  const cleanSku = skuCode.trim().toUpperCase();
  let sawMultiSkuList = false;
  for (const list of [res.sku_list, res.skus, res.spec_prices, res.list]) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const hit = list.find(
      (item) => isRecord(item) && String(item.out_sku_id ?? item.code ?? item.sku_code ?? item.merchant_sku_code ?? "").trim().toUpperCase() === cleanSku,
    ) as Record<string, unknown> | undefined;
    if (hit) { const n = Number(hit.stock_num ?? hit.stock ?? hit.num); if (Number.isFinite(n) && n >= 0) return Math.floor(n); }
    if (list.length > 1 || list.some((item) => isRecord(item) && Boolean(String(item.out_sku_id ?? item.code ?? item.sku_code ?? item.merchant_sku_code ?? "").trim()))) {
      sawMultiSkuList = true;
    }
  }
  if (sawMultiSkuList) return undefined;
  const direct = Number(res.stock_num ?? res.stock);
  return Number.isFinite(direct) && direct >= 0 ? Math.floor(direct) : undefined;
}

export interface DoudianOpenApiDriverOptions {
  config: DoudianOpenApiConfig; transport?: DoudianOpenApiTransport; cloud?: WorkstationCloudClient;
  dispatchFallback?: {
    executeDispatchWave(opts?: WorkstationDispatchWaveOptions): Promise<DispatchWaveResult>;
    cancelScheduledPickup?(params: { externalOrderId: DoudianOutboundOrderId; trackingNo?: string; weaverNo?: string; lockToken: BrowserLockToken }): Promise<{ outcome: "cancelled" | "already_picked_up" | "cancel_failed"; trackingNo?: string; detail: string }>;
    executeAutoReshipTasks?(opts?: { shouldAbort?: () => boolean; assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void; checkSameCloudEnv?: () => boolean; lockToken?: BrowserLockToken }): Promise<{ attempted: number; reshipped: number; alreadyPickedUp: number; failed: number; details: Array<{ packageId: string; weaverNo: string; oldTrackingNo: string; newTrackingNo?: string; newCarrierCode?: string; outcome: "reshipped" | "already_picked_up" | "cancel_failed" | "rebook_failed"; reason?: string }> }>;
  };
  fetchImpl?: typeof fetch; getLiveShopId?: () => string | undefined;
  getCloudEndpointUrl?: () => string;
  getEnvStage?: () => EnvStage | undefined;
  getShopProfiles?: () => Readonly<Record<string, DoudianShopProfile>> | undefined;
  getShopBindings?: () => Readonly<Record<string, string>> | undefined;
  getObservedShopId?: () => string | undefined;
  allowLocalDbWrite?: boolean;
}
type OpenApiPostAddrRaw = {
  province?: { name?: string; id?: string } | string;
  city?: { name?: string; id?: string } | string;
  town?: { name?: string; id?: string } | string;
  detail?: string;
};
type OpenApiSkuOrderRaw = {
  order_id?: string; shop_order_id?: string; sku_order_id?: string; sub_order_id?: string; item_order_id?: string;
  sku_code?: string; merchant_sku_code?: string; code?: string; out_sku_id?: string; out_product_id?: string;
  qty?: number; combo_num?: number; item_num?: number; pay_amount?: number; order_amount?: number;
  province?: string; city?: string; post_addr?: OpenApiPostAddrRaw;
  masked_name?: string; masked_phone?: string; buyer_words?: string; buyer_note?: string;
  exp_ship_time?: number | string; promise_ship_time?: number | string;
  presell_type?: number; sale_mode?: string; doudian_risk_tags?: string[]; order_tag_list?: unknown;
};
type OpenApiOrderRaw = OpenApiSkuOrderRaw & {
  sku_order_list?: OpenApiSkuOrderRaw[];
  mask_post_receiver?: string; post_receiver?: string; mask_post_tel?: string; post_tel?: string;
  receiver_info?: { post_addr?: OpenApiPostAddrRaw; post_receiver?: string; post_tel?: string };
  transfer_receiver_info?: { post_addr?: OpenApiPostAddrRaw; province?: string; city?: string };
};

function extractOpenApiAddrPart(addr: unknown, field: "province" | "city"): string {
  if (!isRecord(addr)) return "";
  const val = addr[field];
  if (typeof val === "string") return val.trim();
  if (isRecord(val) && typeof val.name === "string") return val.name.trim();
  return "";
}

export class DoudianOpenApiDriver implements SalesChannelPort {
  readonly driverKind = "doudian_openapi" as const;
  private readonly transport: DoudianOpenApiTransport;
  private readonly opts: DoudianOpenApiDriverOptions;
  private readonly usesHttpTransport: boolean;
  private shouldAbortFn?: () => boolean;

  constructor(opts: DoudianOpenApiDriverOptions) {
    this.opts = opts;
    this.usesHttpTransport = !opts.transport;
    this.transport = opts.transport ?? createHttpDoudianOpenApiTransport(opts.config, opts.fetchImpl);
  }

  get usesBrowserForDispatch(): boolean { return Boolean(this.opts.dispatchFallback); }
  getBaseUrl(): string { return (this.opts.config.baseUrl ?? DOUDIAN_OPENAPI_ORIGIN).trim() || DOUDIAN_OPENAPI_ORIGIN; }
  setShouldAbort(fn: (() => boolean) | undefined): void { this.shouldAbortFn = fn; }
  private getCurrentShopId(): string | undefined { return this.opts.getLiveShopId?.()?.trim() || this.opts.config.shopId?.trim() || undefined; }

  private checkWriteAllowed(action: DoudianOutboundWriteAction, target?: LiveDoudianWriteTarget): void {
    if (!this.usesHttpTransport && !this.opts.getCloudEndpointUrl && !this.opts.getEnvStage) return;
    const cloudUrl = this.opts.getCloudEndpointUrl?.()?.trim() ?? "";
    const shopProfiles = this.opts.getShopProfiles?.();
    const shopBindings = this.opts.getShopBindings?.();
    const observedShopId = this.opts.getObservedShopId?.();
    assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: cloudUrl,
      doudianOrigin: this.getBaseUrl(),
      action,
      allowOverride: this.opts.allowLocalDbWrite,
      envStage: this.opts.getEnvStage?.(),
      logicalShopId: this.getCurrentShopId(),
      ...(observedShopId ? { observedShopId } : {}),
      ...(shopProfiles ? { shopProfiles } : {}),
      ...(shopBindings ? { shopBindings } : {}),
      ...(target ? { target } : {}),
    });
  }

  private async callChecked<T = Record<string, unknown>>(method: string, paramJson: Record<string, unknown>): Promise<T> {
    const res = await this.transport.call<T>(method, paramJson);
    if (!this.usesHttpTransport) assertOpenApiResponseOk(res, method);
    return res;
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    const skus = [...new Set([spec.skuCode, ...spec.skus.map((s) => s.skuCode)].map((s) => s.trim()).filter(Boolean))];
    this.checkWriteAllowed("product_clone", skus.length > 0 ? { skuCodes: skus } : undefined);
    const check = validateDoudianListingDraft(spec);
    if (!check.valid) throw new Error(`建品前置校验拦截：${check.errors.join("；")}`);
    const res = await this.callChecked<{ product_id?: string | number }>("product.addV2", {
      name: spec.title, category_leaf_id: spec.leafCategoryId, out_product_id: spec.skuCode,
      commit: spec.publishAction === "submit_publish", presell_type: spec.shipMode.kind === "presale" ? 1 : 0,
      presell_delay: spec.shipMode.kind === "presale" ? spec.shipMode.days : 0,
      skus: spec.skus.map((s) => ({ spec_label: s.specLabel ?? "", code: s.skuCode, price: s.priceFen, stock_num: s.initialSafeStock })),
    });
    const productId = res?.product_id ? String(res.product_id) : undefined;
    if (productId && this.opts.cloud) {
      const uniqueSkus = [...new Set([spec.skuCode, ...spec.skus.map((s) => s.skuCode)].map((s) => s.trim()).filter(Boolean))];
      for (const skuCode of uniqueSkus) {
        try {
          await this.opts.cloud.invoke("admin.bindStyleDoudianProduct", { skuCode, doudianProductId: productId });
        } catch (err) {
          console.warn("[openApiDriver] auto bindStyleDoudianProduct failed:", skuCode, productId, err instanceof Error ? err.message : String(err));
        }
      }
    }
    return {
      ok: true, driver: "doudian_openapi", mode: spec.publishAction === "submit_publish" ? "SubmittedForReview" : "SaveDraft",
      ...(productId ? { productId } : {}),
      readbackVerified: {
        title: spec.title, skuCodes: spec.skus.map((s) => s.skuCode), pricesFen: spec.skus.map((s) => s.priceFen), stocks: spec.skus.map((s) => s.initialSafeStock),
        shipModeKind: spec.shipMode.kind, presaleDays: spec.shipMode.kind === "presale" ? spec.shipMode.days : null,
      },
      ...(check.warnings.length > 0 ? { warnings: check.warnings } : {}),
    };
  }

  async syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult> {
    let updated = 0, skippedAligned = 0;
    const details: StockSyncResult["details"] = [];
    for (const t of targets) {
      if (this.shouldAbortFn?.()) break;
      let currentStock = t.currentShelfStock;
      if (t.allowAutoIncrease === false && currentStock === undefined) {
        for (const [m, p] of [["sku.list", { product_id: t.productId ?? "", out_sku_id: t.skuCode }], ["product.detail", { product_id: t.productId ?? "", out_product_id: t.skuCode }]] as const) {
          if (currentStock !== undefined) break;
          try { currentStock = extractCurrentStockFromOpenApiPayload(await this.callChecked(m, p), t.skuCode); } catch (err) { console.warn("[openApiDriver] query current stock failed:", m, t.skuCode, err instanceof Error ? err.message : String(err)); }
        }
        if (currentStock === undefined) {
          details.push({ skuCode: t.skuCode, ...(t.productId ? { productId: t.productId } : {}), targetStock: t.targetStock, action: "skipped_not_found", message: "非自动补库白名单款式无法读取当前在架库存，按 Fail-Closed 跳过以防误调增库存" });
          continue;
        }
      }
      if (currentStock !== undefined) {
        const need = evaluateStockSyncNeed(currentStock, t.targetStock, t.allowAutoIncrease !== false, 0);
        if (!need.shouldUpdate) {
          skippedAligned++;
          details.push({ skuCode: t.skuCode, ...(t.productId ? { productId: t.productId } : {}), previousStock: currentStock, targetStock: t.targetStock, action: "skipped_aligned", ...(need.skipMessage ? { message: need.skipMessage } : {}) });
          continue;
        }
      }
      this.checkWriteAllowed("stock_update", {
        ...(t.productId ? { productIds: [t.productId] } : {}),
        ...(t.skuCode ? { skuCodes: [t.skuCode] } : {}),
      });
      await this.callChecked("sku.syncStockBatch", { product_id: t.productId ?? "", out_sku_id: t.skuCode, stock_num: t.targetStock });
      updated++;
      details.push({ skuCode: t.skuCode, ...(t.productId ? { productId: t.productId } : {}), ...(currentStock !== undefined ? { previousStock: currentStock } : {}), targetStock: t.targetStock, action: "updated" });
    }
    return { driver: "doudian_openapi", updated, skippedAligned, readbackMismatches: [], details };
  }

  private async paginatePages<TRes>(
    method: string, baseParams: Record<string, unknown>, abortMsg: string,
    onPage: (data: TRes) => { count: number; added: number; total?: number; hasMore?: boolean },
    pageOpts?: { pageKey?: string; sizeKey?: string; startPage?: number; pageSize?: number; maxPages?: number },
  ): Promise<{ total?: number; collected: number; truncated: boolean }> {
    const pageKey = pageOpts?.pageKey ?? "page";
    const sizeKey = pageOpts?.sizeKey ?? "size";
    const startPage = pageOpts?.startPage ?? 0;
    const PAGE_SIZE = pageOpts?.pageSize ?? 100;
    const MAX_PAGES = pageOpts?.maxPages ?? 50;
    let total: number | undefined, collected = 0, truncated = false;
    for (let i = 0; i < MAX_PAGES; i++) {
      if (this.shouldAbortFn?.()) throw new Error(abortMsg);
      const page = startPage + i;
      const info = onPage(await this.callChecked<TRes>(method, { ...baseParams, [pageKey]: page, [sizeKey]: PAGE_SIZE }));
      collected += info.added;
      if (typeof info.total === "number" && Number.isFinite(info.total) && (total === undefined || info.total > total)) total = info.total;
      if (info.count === 0 || info.added === 0) {
        if ((total !== undefined && collected < total) || info.hasMore === true) truncated = true;
        break;
      }
      if (info.hasMore === false) break;
      if (total !== undefined) {
        if (collected >= total) break;
      } else if (info.hasMore !== true && info.count < PAGE_SIZE) {
        break;
      }
      if (i === MAX_PAGES - 1 && ((total !== undefined && collected < total) || info.hasMore === true || (total === undefined && info.count >= PAGE_SIZE))) {
        truncated = true;
      }
    }
    return { total, collected, truncated };
  }

  async pullOrdersAndAftersales(): Promise<OrdersPullResult> {
    const rawOrders: OpenApiOrderRaw[] = [], seenIds = new Set<string>();
    let missingOrderIdCount = 0;
    const ordPage = await this.paginatePages<{ shop_order_list?: OpenApiOrderRaw[]; list?: OpenApiOrderRaw[]; total?: number }>(
      "order.searchList", { order_status: 2 }, "紧急急停已触发，OpenAPI 订单拉取已中止",
      (d) => {
        const batch = Array.isArray(d?.shop_order_list) ? d.shop_order_list : Array.isArray(d?.list) ? d.list : null;
        if (!batch) throw new Error("OpenAPI order.searchList 响应缺少订单数组，按 Fail-Closed 中止");
        let added = 0;
        for (const o of batch) {
          const oid = String(o.sku_order_id ?? o.order_id ?? o.shop_order_id ?? "").trim();
          if (!oid) { missingOrderIdCount++; continue; }
          if (!seenIds.has(oid)) { seenIds.add(oid); rawOrders.push(o); added++; }
        }
        return { count: batch.length, added, total: d.total };
      },
    );
    if (ordPage.truncated) throw new Error(`OpenAPI 订单分页不完整（已读 ${rawOrders.length} / 总计 ${ordPage.total ?? "?"}），按 Fail-Closed 中止`);

    const afterPages: Array<{ body: unknown }> = [];
    const seenAftersaleKeys = new Set<string>();
    const afterPage = await this.paginatePages<{ items?: unknown[]; list?: unknown[]; total?: number; count?: number }>(
      "afterSale.List", {}, "紧急急停已触发，OpenAPI 售后拉取已中止",
      (d) => {
        const batch = Array.isArray(d?.items) ? d.items : Array.isArray(d?.list) ? d.list : null;
        if (!batch) throw new Error("OpenAPI afterSale.List 响应缺少售后数组，按 Fail-Closed 中止");
        let added = 0;
        for (const item of batch) {
          const rec = isRecord(item) ? item : {};
          const afInfo = isRecord(rec.after_sale_info) ? rec.after_sale_info : isRecord(rec.aftersale_info) ? rec.aftersale_info : {};
          const rawKey = String(
            afInfo.after_sale_id ?? afInfo.aftersale_id ?? rec.after_sale_id ?? rec.aftersale_id ?? rec.id ?? rec.related_id ?? rec.sku_order_id ?? rec.order_id ?? "",
          ).trim();
          const key = rawKey || JSON.stringify(item);
          if (!seenAftersaleKeys.has(key)) {
            seenAftersaleKeys.add(key);
            added++;
          }
        }
        if (added > 0) afterPages.push({ body: d });
        return { count: batch.length, added, total: d.total ?? d.count };
      },
    );
    if (afterPage.truncated) throw new Error(`OpenAPI 售后分页不完整（已读 ${afterPage.collected} / 总计 ${afterPage.total ?? "?"}），按 Fail-Closed 中止防漏拦退单`);

    const afterMerged = mergeDoudianAftersaleResponses(afterPages);
    if (afterMerged.unrecognizedStatusCount > 0) throw new Error(`OpenAPI 售后含 ${afterMerged.unrecognizedStatusCount} 条未识别状态，按 Fail-Closed 中止自动入库防漏拦退单`);

    const orderRows: Array<{
      externalOrderId: string; parentExternalOrderId?: string; parentTotalSkuCount?: number;
      skuCode: string; qty: number; paidFen: number; province: string; city: string;
      maskedName: string; maskedPhone: string; promisedShipDeadlineAt?: number;
      saleMode?: "presale" | "spot"; buyerNote?: string; doudianRiskTags?: string[];
    }> = [];
    const firstNonEmpty = (...vals: unknown[]): string => {
      for (const v of vals) {
        if (v === undefined || v === null) continue;
        const s = String(v).trim();
        if (s) return s;
      }
      return "";
    };
    const missingSkuOrderIds: string[] = [];
    const isolatedOrderIds: string[] = [];
    for (const o of rawOrders) {
      const parentId = firstNonEmpty(o.shop_order_id, o.order_id, o.sku_order_id);
      const hasSkuList = Array.isArray(o.sku_order_list);
      if (hasSkuList && o.sku_order_list!.length === 0) {
        isolatedOrderIds.push(parentId);
        continue;
      }
      const children: OpenApiSkuOrderRaw[] = hasSkuList ? o.sku_order_list! : [o];
      const parentProv =
        extractOpenApiAddrPart(o.transfer_receiver_info?.post_addr, "province") ||
        String(o.transfer_receiver_info?.province ?? "").trim() ||
        extractOpenApiAddrPart(o.post_addr, "province") ||
        extractOpenApiAddrPart(o.receiver_info?.post_addr, "province") ||
        String(o.province ?? "").trim();
      const parentCity =
        extractOpenApiAddrPart(o.transfer_receiver_info?.post_addr, "city") ||
        String(o.transfer_receiver_info?.city ?? "").trim() ||
        extractOpenApiAddrPart(o.post_addr, "city") ||
        extractOpenApiAddrPart(o.receiver_info?.post_addr, "city") ||
        String(o.city ?? "").trim();
      const parentMaskedName = firstNonEmpty(o.mask_post_receiver, o.post_receiver, o.receiver_info?.post_receiver, o.masked_name) || "买家*";
      const parentMaskedPhone = firstNonEmpty(o.mask_post_tel, o.post_tel, o.receiver_info?.post_tel, o.masked_phone);
      const parentBuyerWords = firstNonEmpty(o.buyer_words, o.buyer_note);
      const parentDeadline = normalizeDoudianEpochMs(o.exp_ship_time ?? o.promise_ship_time);
      const parentRiskTags = [
        ...(Array.isArray(o.doudian_risk_tags) ? o.doudian_risk_tags.map((x) => String(x ?? "").trim()).filter(Boolean) : []),
        ...extractDoudianOrderTags(typeof o.order_tag_list === "string" ? o.order_tag_list : JSON.stringify(o.order_tag_list ?? "")),
      ];
      const parentPayRaw = o.pay_amount ?? o.order_amount;
      const parentPayNum = parentPayRaw !== undefined ? Number(parentPayRaw) : 0;
      if (parentPayRaw !== undefined && (!Number.isFinite(parentPayNum) || parentPayNum < 0)) {
        isolatedOrderIds.push(parentId);
        continue;
      }

      const seenChildIds = new Set<string>();
      const stagedRows: typeof orderRows = [];
      let parentMissingSku = false;
      let parentInvalidField = false;
      for (const c of children) {
        if (!isRecord(c)) { parentInvalidField = true; break; }
        const rawChildId = firstNonEmpty(c.sku_order_id, c.order_id, c.sub_order_id, c.item_order_id);
        const childId = children.length === 1 ? (rawChildId || parentId) : rawChildId;
        if (!childId || (children.length > 1 && (childId === parentId || seenChildIds.has(childId)))) {
          parentInvalidField = true;
          break;
        }
        seenChildIds.add(childId);
        const skuCode = firstNonEmpty(c.sku_code, c.merchant_sku_code, c.code, c.out_sku_id, c.out_product_id);
        if (!skuCode) { parentMissingSku = true; break; }
        const rawQty = c.qty ?? c.combo_num ?? c.item_num;
        const qty = rawQty === undefined ? 1 : Number(rawQty);
        if (!Number.isSafeInteger(qty) || qty <= 0) { parentInvalidField = true; break; }
        const rawPay = c.pay_amount ?? c.order_amount;
        const paidFen = rawPay !== undefined
          ? Number(rawPay)
          : (children.length === 1 ? parentPayNum : Math.round(parentPayNum / children.length));
        if (!Number.isFinite(paidFen) || paidFen < 0) { parentInvalidField = true; break; }
        const childProv = extractOpenApiAddrPart(c.post_addr, "province") || String(c.province ?? "").trim() || parentProv || "待核对";
        const childCity = extractOpenApiAddrPart(c.post_addr, "city") || String(c.city ?? "").trim() || parentCity || "待核对";
        const deadline = normalizeDoudianEpochMs(c.exp_ship_time ?? c.promise_ship_time) ?? parentDeadline;
        const buyerNote = firstNonEmpty(c.buyer_words, c.buyer_note, parentBuyerWords) || undefined;
        const rawSaleMode = c.sale_mode ?? o.sale_mode;
        const rawPresell = c.presell_type ?? o.presell_type;
        const saleMode: "presale" | "spot" | undefined = rawSaleMode === "presale" || rawSaleMode === "spot"
          ? rawSaleMode
          : (typeof rawPresell === "number" ? (rawPresell > 0 ? "presale" : "spot") : undefined);
        const riskTags = [...new Set([
          ...parentRiskTags,
          ...(Array.isArray(c.doudian_risk_tags) ? c.doudian_risk_tags.map((x) => String(x ?? "").trim()).filter(Boolean) : []),
          ...extractDoudianOrderTags(typeof c.order_tag_list === "string" ? c.order_tag_list : JSON.stringify(c.order_tag_list ?? "")),
        ])];
        stagedRows.push({
          externalOrderId: childId,
          ...(parentId && parentId !== childId ? { parentExternalOrderId: parentId } : {}),
          ...(children.length > 1 ? { parentTotalSkuCount: children.length } : {}),
          skuCode, qty, paidFen: Math.round(paidFen),
          province: childProv, city: childCity,
          maskedName: firstNonEmpty(c.masked_name, parentMaskedName) || "买家*",
          maskedPhone: firstNonEmpty(c.masked_phone, parentMaskedPhone),
          ...(deadline !== undefined ? { promisedShipDeadlineAt: deadline } : {}),
          ...(saleMode ? { saleMode } : {}),
          ...(buyerNote ? { buyerNote } : {}),
          ...(riskTags.length > 0 ? { doudianRiskTags: riskTags } : {}),
        });
      }
      if (parentMissingSku) { missingSkuOrderIds.push(parentId); continue; }
      if (parentInvalidField) { isolatedOrderIds.push(parentId); continue; }
      orderRows.push(...stagedRows);
    }
    const refundRows = afterMerged.rows, highRiskMakingRefunds: string[] = [];
    const highRiskMakingRefundCards: Record<string, OrderFulfillmentCard> = {};
    if (missingOrderIdCount > 0 || (orderRows.length === 0 && (missingSkuOrderIds.length > 0 || isolatedOrderIds.length > 0))) {
      if (this.opts.cloud && (refundRows.length > 0 || (afterMerged.closedOrderIds?.length ?? 0) > 0)) {
        await commitDouyinBatchToCloud({
          cloud: this.opts.cloud, orderRows: [], refundRows,
          closedRefundExternalIds: afterMerged.closedOrderIds ?? [],
          closedRefundEntries: afterMerged.closedEntries ?? [],
          doudianShopId: this.getCurrentShopId(), chunkSize: 250, closedChunkSize: 250,
          autoDispatchNow: false, shouldAbort: this.shouldAbortFn,
        });
      }
      const reasons: string[] = [];
      if (missingOrderIdCount > 0) reasons.push(`${missingOrderIdCount} 笔订单缺少订单号`);
      if (missingSkuOrderIds.length > 0) reasons.push(`${missingSkuOrderIds.length} 笔订单缺少商家编码（${missingSkuOrderIds.slice(0, 5).join(",")}）`);
      if (isolatedOrderIds.length > 0) reasons.push(`${isolatedOrderIds.length} 笔订单子单号或数量/金额字段非法（${isolatedOrderIds.slice(0, 5).join(",")}）`);
      throw new Error(`OpenAPI 订单数据异常（${reasons.join("；")}），已优先入库售后退单并按 Fail-Closed 中止订单入库`);
    }
    let committedSummary: OrdersPullResult["committedSummary"];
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
        cloud: this.opts.cloud, orderRows, refundRows,
        closedRefundExternalIds: afterMerged.closedOrderIds ?? [],
        closedRefundEntries: afterMerged.closedEntries ?? [],
        doudianShopId: this.getCurrentShopId(), chunkSize: 250, closedChunkSize: 250,
        autoDispatchNow: true, shouldAbort: this.shouldAbortFn,
      });
    }
    return {
      driver: "doudian_openapi", ordersCount: orderRows.length, aftersalesCount: refundRows.length,
      skippedClosedAftersales: afterMerged.skippedClosedCount, highRiskMakingRefunds,
      ...(missingSkuOrderIds.length > 0 ? { missingSkuOrderIds } : {}),
      ...(isolatedOrderIds.length > 0 ? { isolatedOrderIds } : {}),
      ...(Object.keys(highRiskMakingRefundCards).length > 0 ? { highRiskMakingRefundCards } : {}),
      ...(committedSummary ? { committedSummary } : {}),
    };
  }

  async executeDispatchWave(opts?: WorkstationDispatchWaveOptions): Promise<DispatchWaveResult> {
    if (this.opts.dispatchFallback) {
      const mergedOpts: WorkstationDispatchWaveOptions = {
        ...opts,
        shouldAbort: () => Boolean(opts?.shouldAbort?.() || this.shouldAbortFn?.()),
      };
      return { ...(await this.opts.dispatchFallback.executeDispatchWave(mergedOpts)), driver: "doudian_openapi" };
    }
    throw new Error("OpenAPI 驱动尚未配置 dispatchFallback 浏览器发件执行器，按 Fail-Closed 中止");
  }

  async cancelScheduledPickup(params: { externalOrderId: DoudianOutboundOrderId; trackingNo?: string; weaverNo?: string; lockToken: BrowserLockToken }) {
    const outboundOrderId = assertOutboundDoudianOrderId(params.externalOrderId);
    if (this.opts.dispatchFallback?.cancelScheduledPickup) {
      return this.opts.dispatchFallback.cancelScheduledPickup({ ...params, externalOrderId: outboundOrderId });
    }
    return { outcome: "cancel_failed" as const, detail: "OpenAPI 驱动尚未配置浏览器撤件执行器，请人工去抖店取消" };
  }

  async executeAutoReshipTasks(opts?: { shouldAbort?: () => boolean; assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void; checkSameCloudEnv?: () => boolean; lockToken?: BrowserLockToken }) {
    if (this.opts.dispatchFallback?.executeAutoReshipTasks) {
      return this.opts.dispatchFallback.executeAutoReshipTasks(opts);
    }
    return { attempted: 0, reshipped: 0, alreadyPickedUp: 0, failed: 0, details: [] };
  }

  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    if (this.shouldAbortFn?.()) throw new Error("紧急急停已触发，OpenAPI 对账已中止");
    const rows: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number }> = [];
    const seenLogKeys = new Set<string>();
    const logPage = await this.paginatePages<{
      rows?: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number }>;
      total?: number; count?: number; has_more?: boolean;
    }>(
      "logistics.trackNoRouteDetail", {}, "紧急急停已触发，OpenAPI 物流对账已中止",
      (d) => {
        if (!d || !Array.isArray(d.rows)) {
          throw new Error("OpenAPI logistics.trackNoRouteDetail 响应缺少 rows 数组，按 Fail-Closed 中止");
        }
        const batch = d.rows;
        let added = 0;
        for (const r of batch) {
          const key = `${String(r.externalOrderId ?? "").trim()}|${String(r.trackingNo ?? "").trim()}`;
          if (key !== "|" && seenLogKeys.has(key)) continue;
          if (key !== "|") seenLogKeys.add(key);
          rows.push(r);
          added++;
        }
        return { count: batch.length, added, total: d.total ?? d.count, hasMore: d.has_more };
      },
      { pageKey: "page_no", sizeKey: "page_size", startPage: 1 },
    );
    if (logPage.truncated) throw new Error(`OpenAPI 物流轨迹分页不完整（已读 ${rows.length} / 总计 ${logPage.total ?? "?"}），按 Fail-Closed 中止`);

    const bills: Array<{ trackingNo: string; totalCostFen: number; billKey?: string }> = [];
    const seenBillKeys = new Set<string>();
    const billPage = await this.paginatePages<{
      bills?: Array<{ trackingNo: string; totalCostFen: number; billKey?: string }>;
      total?: number; count?: number; has_more?: boolean;
    }>(
      "order.getSettleBillDetailV3", {}, "紧急急停已触发，OpenAPI 运费账单对账已中止",
      (d) => {
        if (!d || !Array.isArray(d.bills)) {
          throw new Error("OpenAPI order.getSettleBillDetailV3 响应缺少 bills 数组，按 Fail-Closed 中止");
        }
        const batch = d.bills;
        let added = 0;
        for (const b of batch) {
          const key = b.billKey ? String(b.billKey).trim() : "";
          if (key && seenBillKeys.has(key)) continue;
          if (key) seenBillKeys.add(key);
          bills.push(b);
          added++;
        }
        return { count: batch.length, added, total: d.total ?? d.count, hasMore: d.has_more };
      },
      { pageKey: "page_no", sizeKey: "page_size", startPage: 1 },
    );
    if (billPage.truncated) throw new Error(`OpenAPI 运费账单分页不完整（已读 ${bills.length} / 总计 ${billPage.total ?? "?"}），按 Fail-Closed 中止`);
    let newlyPickedUp = rows.filter((r) => r.pickedUpAtMs && !r.signedAtMs).length, newlySigned = rows.filter((r) => Boolean(r.signedAtMs)).length;
    let billsReconciled = bills.length, billsNotFound = 0, parcelsNotFound = 0, parcelCasConflictCount = 0, billCasConflictCount = 0;
    if (this.opts.cloud) {
      if (rows.length > 0) {
        let sumS = 0, sumSg = 0, sawS = false, sawSg = false;
        for (const chunk of chunkArray(rows, 250)) {
          if (this.shouldAbortFn?.()) throw new Error("紧急急停已触发，OpenAPI 物流对账已中止");
          const r = await this.opts.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
          if (typeof r?.shippedUpdated === "number") { sawS = true; sumS += r.shippedUpdated; }
          if (typeof r?.signedUpdated === "number") { sawSg = true; sumSg += r.signedUpdated; }
          if (Array.isArray(r?.notFoundIds)) parcelsNotFound += r.notFoundIds.length;
          const importErrors = extractFailedLogisticsImportIds(r, chunk.map((row) => row.externalOrderId));
          parcelCasConflictCount += importErrors.casConflictCount;
        }
        if (sawS) newlyPickedUp = sumS;
        if (sawSg) newlySigned = sumSg;
      }
      if (bills.length > 0) {
        let sumUpd = 0, sawUpd = false;
        for (const chunk of chunkShippingBillsByTrackingNo(bills, 250)) {
          if (this.shouldAbortFn?.()) throw new Error("紧急急停已触发，OpenAPI 运费账单对账已中止");
          const r = await this.opts.cloud.invoke("admin.reconcileDouyinShippingBills", { bills: chunk, tolerateNegativeNet: true });
          if (typeof r?.updatedCount === "number") { sawUpd = true; sumUpd += r.updatedCount; }
          if (Array.isArray(r?.notFoundTrackingNos)) billsNotFound += r.notFoundTrackingNos.length;
          if (Array.isArray(r?.casConflictTrackingNos)) billCasConflictCount += r.casConflictTrackingNos.length;
          if (Array.isArray(r?.negativeNetTrackingNos)) billCasConflictCount += r.negativeNetTrackingNos.length;
        }
        if (sawUpd) billsReconciled = sumUpd;
      }
    }
    return {
      driver: "doudian_openapi", newlyPickedUp, newlySigned,
      pickupScheduledOnly: rows.filter((r) => !r.pickedUpAtMs && !r.signedAtMs).length,
      anomaliesReported: 0, billsReconciled, billsNotFound, parcelsNotFound, parcelCasConflictCount, billCasConflictCount,
    };
  }

  private async fetchAllOpenApiAddresses(): Promise<{
    addresses: Array<{
      id: string;
      user_name: string;
      is_default?: unknown;
      is_send_default?: unknown;
      can_delete?: unknown;
      allow_delete?: unknown;
      operation_pre_check_info?: Record<string, unknown>;
    }>;
    total: number;
  }> {
    const addresses: Array<{
      id: string;
      user_name: string;
      is_default?: unknown;
      is_send_default?: unknown;
      can_delete?: unknown;
      allow_delete?: unknown;
      operation_pre_check_info?: Record<string, unknown>;
    }> = [];
    const seenAddrIds = new Set<string>();
    const addrPage = await this.paginatePages<{
      addresses?: Array<{
        id: string;
        user_name: string;
        is_default?: unknown;
        is_send_default?: unknown;
        can_delete?: unknown;
        allow_delete?: unknown;
        operation_pre_check_info?: Record<string, unknown>;
      }>;
      total?: number;
      count?: number;
      has_more?: boolean;
    }>(
      "address.list", {}, "紧急急停已触发，OpenAPI 地址库拉取已中止",
      (d) => {
        if (!d || !Array.isArray(d.addresses)) {
          throw new Error("OpenAPI address.list 响应缺少 addresses 数组，按 Fail-Closed 中止");
        }
        const batch = d.addresses;
        let added = 0;
        for (const a of batch) {
          const id = String(a.id ?? "").trim();
          if (id && seenAddrIds.has(id)) continue;
          if (id) seenAddrIds.add(id);
          addresses.push(a);
          added++;
        }
        return { count: batch.length, added, total: d.total ?? d.count, hasMore: d.has_more };
      },
      { pageKey: "page_no", sizeKey: "page_size", startPage: 1 },
    );
    if (addrPage.truncated) throw new Error(`OpenAPI 地址库分页不完整（已读 ${addresses.length} / 总计 ${addrPage.total ?? "?"}），按 Fail-Closed 中止`);
    return { addresses, total: Math.max(addresses.length, addrPage.total ?? 0) };
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    if (action.kind === "prefill_new") {
      const aliasCode = extractWeaverShortCode(action.alias ?? "");
      const cleanWeaverNo = String(action.weaverNo ?? "").trim().toUpperCase();
      const targetNos = [...new Set([cleanWeaverNo, aliasCode ?? ""].filter(Boolean))];
      this.checkWriteAllowed("address_sync", targetNos.length > 0 ? { weaverNos: targetNos } : undefined);
      if (!aliasCode) {
        return { driver: "doudian_openapi", readyForSmsInput: false, blockReason: "新址联系人别名（alias）必须包含有效织女短码（如 8801），否则发件门禁无法精确匹配" };
      }
      if (cleanWeaverNo && aliasCode !== cleanWeaverNo) {
        return { driver: "doudian_openapi", readyForSmsInput: false, blockReason: `新址联系人别名短码（${aliasCode}）与目标织女短码（${cleanWeaverNo}）不一致，已拦截新建` };
      }
      const formCheck = validateNewAddressForm({
        alias: action.alias ?? "", contactPhone: action.contactPhone ?? "", province: action.province ?? "",
        city: action.city ?? "", district: action.district ?? "", detail: action.detail ?? "", aftersaleRemark: "",
      });
      if (!formCheck.valid) {
        return { driver: "doudian_openapi", readyForSmsInput: false, blockReason: `新址表单前置拦截（防触发抖店 5 次报错锁死）：${formCheck.errors.join("；")}` };
      }
      const { addresses, total } = await this.fetchAllOpenApiAddresses();
      if (total >= 500 || addresses.length >= 500) {
        return { driver: "doudian_openapi", readyForSmsInput: false, normalAddressCount: total, blockReason: `抖店地址库已达 ${Math.max(total, addresses.length)}/500 上限，请先通过 3 锁核验清理冷淘汰织女旧址` };
      }
      const duplicate = addresses.some((a) => {
        const userName = String(a.user_name ?? "");
        const parsedCode = extractWeaverShortCode(userName);
        return targetNos.some((code) => (parsedCode ? parsedCode === code : matchesWeaverAddressOption(userName, code)));
      });
      if (duplicate) {
        return { driver: "doudian_openapi", readyForSmsInput: false, normalAddressCount: total, blockReason: "抖店已存在同短码旧地址，请先删旧址再新建" };
      }
      await this.callChecked("address.create", {
        user_name: action.alias ?? "", mobile: action.contactPhone ?? "", province: action.province ?? "",
        city: action.city ?? "", district: action.district ?? "", detail: action.detail ?? "",
      });
      return { driver: "doudian_openapi", readyForSmsInput: false, syncedDirectly: true, normalAddressCount: total + 1 };
    }
    const { addresses } = await this.fetchAllOpenApiAddresses();
    const rawNo = action.weaverNo.trim();
    const cleanNo = rawNo.toUpperCase();
    const matches = addresses.filter((a) => {
      const userName = String(a.user_name ?? "");
      if (!cleanNo) return false;
      const parsedCode = extractWeaverShortCode(userName);
      return parsedCode ? parsedCode === cleanNo : matchesWeaverAddressOption(userName, rawNo);
    });
    const single = matches.length === 1 ? matches[0] : undefined;
    let inFlightCount: number | null =
      typeof action.inFlightPackageCount === "number" && Number.isSafeInteger(action.inFlightPackageCount) && action.inFlightPackageCount >= 0
        ? action.inFlightPackageCount
        : null;
    if (action.inFlightPackageCount === undefined && (action.weaverId || action.weaverNo) && this.opts.cloud) {
      const shopId = this.getCurrentShopId();
      const pre = await this.opts.cloud.invoke("admin.checkWeaverAddressDeletePreflight", {
        ...(action.weaverId ? { userId: action.weaverId } : {}),
        ...(!action.weaverId && action.weaverNo ? { weaverNo: action.weaverNo } : {}),
        ...(shopId ? { doudianShopId: shopId } : {}),
        ...(action.allowDirtyAddressReplace ? { allowDirtyAddressReplace: true } : {}),
      });
      const failClosedNull = pre?.userExists === false || (pre?.canDelete === false && (!Array.isArray(pre?.inFlightPackageIds) || pre.inFlightPackageIds.length === 0));
      inFlightCount = failClosedNull ? null : (Array.isArray(pre?.inFlightPackageIds) ? pre.inFlightPackageIds.length : null);
    }
    const isExplicitZero = (v: unknown): boolean => v === 0 || v === false || (typeof v === "string" && v.trim() === "0");
    const isExplicitFalse = (v: unknown): boolean => v === false || v === 0 || (typeof v === "string" && (v.trim() === "0" || v.trim().toLowerCase() === "false"));
    const preCheck = single && isRecord(single.operation_pre_check_info) ? single.operation_pre_check_info : {};
    const canDeleteByPlatform = !isExplicitFalse(single?.can_delete) && !isExplicitFalse(single?.allow_delete) && !isExplicitFalse(preCheck.can_delete) && !isExplicitFalse(preCheck.allow_delete);
    const known = inFlightCount !== null;
    const lock1 = known && inFlightCount === 0;
    const lock2 = Boolean(single) && isExplicitZero(single!.is_default) && isExplicitZero(single!.is_send_default) && canDeleteByPlatform;
    const lock3 = matches.length === 1;
    return {
      driver: "doudian_openapi", safeToDelete: lock1 && lock2 && lock3,
      locks: [
        {
          lockNo: 1, label: "锁 1 · 后台零在途包裹", passed: lock1,
          detail: !known ? "⛔ 无法确认后台在途包裹数，按安全默认禁止删除" : lock1 ? "✅ 零在途" : `⛔ 仍有 ${inFlightCount} 笔在途包裹`,
        },
        { lockNo: 2, label: "锁 2 · 非默认发/退货地址", passed: lock2, detail: lock2 ? "✅ 非默认地址" : "⛔ 默认地址或平台禁删地址，禁止删除" },
        { lockNo: 3, label: "锁 3 · 短码唯一命中", passed: lock3, detail: lock3 ? "✅ 唯一命中" : `⛔ 命中 ${matches.length} 条` },
      ],
    };
  }
}
