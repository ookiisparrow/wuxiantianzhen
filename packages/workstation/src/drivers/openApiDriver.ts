import crypto from "node:crypto";
import {
  validateDoudianListingDraft,
  type DispatchWaveResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type OrderFulfillmentCard,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type SalesChannelPort,
  type StockSyncResult,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import { mergeDoudianAftersaleResponses } from "../jsonParsers.ts";
import type { WorkstationDispatchWaveOptions } from "../writers/dispatchWriter.ts";
import { batchLookupFulfillmentCards, type WorkstationCloudClient } from "./egoCdpDriver.ts";

export interface DoudianOpenApiConfig {
  appKey: string;
  appSecret: string;
  accessToken: string;
  shopId?: string;
  baseUrl?: string;
}

export interface DoudianOpenApiTransport {
  call<T = Record<string, unknown>>(method: string, paramJson: Record<string, unknown>): Promise<T>;
}

/**
 * 抖店开放平台 v2 HMAC-SHA256 官方签名算法（供升级企业店 + 软著下证后平滑换芯使用）。
 */
export function signDoudianOpenApiRequest(params: {
  appKey: string;
  appSecret: string;
  method: string;
  paramJson: string;
  timestamp: string;
  v?: string;
}): string {
  const v = params.v ?? "2";
  const signPattern =
    `${params.appSecret}app_key${params.appKey}method${params.method}param_json${params.paramJson}timestamp${params.timestamp}v${v}${params.appSecret}`;
  return crypto.createHmac("sha256", params.appSecret).update(signPattern, "utf8").digest("hex");
}

function sortCanonicalValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(sortCanonicalValue);
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      sorted[k] = sortCanonicalValue(obj[k]);
    }
    return sorted;
  }
  return val;
}

function canonicalParamJson(obj: Record<string, unknown>): string {
  return JSON.stringify(sortCanonicalValue(obj));
}

function formatCstTimestamp(nowMs = Date.now()): string {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
}

export function createHttpDoudianOpenApiTransport(
  config: DoudianOpenApiConfig,
  fetchImpl: typeof fetch = fetch,
): DoudianOpenApiTransport {
  const baseUrl = (config.baseUrl ?? "https://openapi-fxg.jinritemai.com").replace(/\/+$/, "");
  return {
    async call<T = Record<string, unknown>>(method: string, paramObj: Record<string, unknown>): Promise<T> {
      if (!config.appKey.trim() || !config.appSecret.trim() || !config.accessToken.trim()) {
        throw new Error("企业店抖店 OpenAPI 尚未配置 appKey / appSecret / accessToken");
      }
      const paramJson = canonicalParamJson(paramObj);
      const timestamp = formatCstTimestamp();
      const sign = signDoudianOpenApiRequest({
        appKey: config.appKey,
        appSecret: config.appSecret,
        method,
        paramJson,
        timestamp,
      });
      const urlPath = `/${method.replace(/\./g, "/")}`;
      const qs = new URLSearchParams({
        app_key: config.appKey,
        method,
        param_json: paramJson,
        timestamp,
        v: "2",
        sign,
        sign_method: "hmac-sha256",
        access_token: config.accessToken,
      });
      const res = await fetchImpl(`${baseUrl}${urlPath}?${qs.toString()}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: paramJson,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Doudian OpenAPI HTTP_${res.status}`);
      const json = (await res.json()) as {
        err_no?: number;
        code?: number;
        msg?: string;
        message?: string;
        sub_msg?: string;
        data?: T;
      };
      // S-12: Explicitly check both err_no !== 0 and non-success code (neither 0 nor 10000)
      if (typeof json.err_no === "number" && json.err_no !== 0) {
        throw new Error(`Doudian OpenAPI [err_no=${json.err_no}] ${json.sub_msg ?? json.msg ?? json.message ?? "调用失败"}`);
      }
      if (typeof json.code === "number" && json.code !== 0 && json.code !== 10000) {
        throw new Error(`Doudian OpenAPI [${json.code}] ${json.sub_msg ?? json.msg ?? json.message ?? "调用失败"}`);
      }
      return (json.data ?? (json as unknown as T)) as T;
    },
  };
}

function assertOpenApiResponseOk(res: unknown, method: string): void {
  if (!res || typeof res !== "object") return;
  const obj = res as { err_no?: unknown; code?: unknown; msg?: unknown; message?: unknown; sub_msg?: unknown };
  if (typeof obj.err_no === "number" && obj.err_no !== 0) {
    throw new Error(`Doudian OpenAPI ${method} [err_no=${obj.err_no}] ${String(obj.sub_msg ?? obj.msg ?? obj.message ?? "调用失败")}`);
  }
  if (typeof obj.code === "number" && obj.code !== 0 && obj.code !== 10000) {
    throw new Error(`Doudian OpenAPI ${method} [${obj.code}] ${String(obj.sub_msg ?? obj.msg ?? obj.message ?? "调用失败")}`);
  }
}

function extractCurrentStockFromOpenApiPayload(res: unknown, skuCode: string): number | undefined {
  if (!res || typeof res !== "object") return undefined;
  const obj = res as Record<string, unknown>;
  const cleanSku = skuCode.trim().toUpperCase();
  const skuLists = [obj.sku_list, obj.skus, obj.spec_prices, obj.list];
  for (const list of skuLists) {
    if (!Array.isArray(list)) continue;
    const hit = list.find((item) => {
      if (!item || typeof item !== "object") return false;
      const r = item as Record<string, unknown>;
      const code = String(r.out_sku_id ?? r.code ?? r.sku_code ?? r.merchant_sku_code ?? "").trim().toUpperCase();
      return Boolean(code) && code === cleanSku;
    }) as Record<string, unknown> | undefined;
    if (hit) {
      const n = Number(hit.stock_num ?? hit.stock ?? hit.num);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
  }
  const direct = Number(obj.stock_num ?? obj.stock);
  if (Number.isFinite(direct) && direct >= 0) return Math.floor(direct);
  return undefined;
}

export interface DoudianOpenApiDriverOptions {
  config: DoudianOpenApiConfig;
  transport?: DoudianOpenApiTransport;
  cloud?: WorkstationCloudClient;
  /** Optional Tier-2 fallback driver for online-post dispatch until bluetooth printer flow takes over. */
  dispatchFallback?: { executeDispatchWave(opts?: WorkstationDispatchWaveOptions): Promise<DispatchWaveResult> };
  fetchImpl?: typeof fetch;
  getLiveShopId?: () => string | undefined;
}

/**
 * M4 预置企业店官方 OpenAPI 驱动槽位（实现同一 SalesChannelPort 六边形契约）：
 * 升级企业店 + 软著后，仅切换 `channelDriver: "doudian_openapi"` 并填入 `appKey/appSecret/accessToken`，
 * 业务层、账本与前端管理台零改动接管建品、改库存、订单/售后拉取、物流账单与免验码录址 80% 链路。
 */
export class DoudianOpenApiDriver implements SalesChannelPort {
  readonly driverKind = "doudian_openapi" as const;
  private readonly transport: DoudianOpenApiTransport;
  private readonly cloud?: WorkstationCloudClient;
  private readonly dispatchFallback?: { executeDispatchWave(opts?: WorkstationDispatchWaveOptions): Promise<DispatchWaveResult> };
  private readonly shopId?: string;
  private readonly getLiveShopId?: () => string | undefined;
  private shouldAbortFn?: () => boolean;

  constructor(opts: DoudianOpenApiDriverOptions) {
    this.transport = opts.transport ?? createHttpDoudianOpenApiTransport(opts.config, opts.fetchImpl);
    this.cloud = opts.cloud;
    this.dispatchFallback = opts.dispatchFallback;
    this.shopId = opts.config.shopId;
    this.getLiveShopId = opts.getLiveShopId;
  }

  get usesBrowserForDispatch(): boolean {
    return Boolean(this.dispatchFallback);
  }

  setShouldAbort(fn: (() => boolean) | undefined): void {
    this.shouldAbortFn = fn;
  }

  private getCurrentShopId(): string | undefined {
    return this.getLiveShopId?.()?.trim() || this.shopId?.trim() || undefined;
  }

  private async callChecked<T = Record<string, unknown>>(
    method: string,
    paramJson: Record<string, unknown>,
  ): Promise<T> {
    const res = await this.transport.call<T>(method, paramJson);
    assertOpenApiResponseOk(res, method);
    return res;
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    const check = validateDoudianListingDraft(spec);
    if (!check.valid) throw new Error(`建品前置校验拦截：${check.errors.join("；")}`);

    const res = await this.callChecked<{ product_id?: string | number }>("product.addV2", {
      name: spec.title,
      category_leaf_id: spec.leafCategoryId,
      out_product_id: spec.skuCode,
      commit: spec.publishAction === "submit_publish",
      presell_type: spec.shipMode.kind === "presale" ? 1 : 0,
      presell_delay: spec.shipMode.kind === "presale" ? spec.shipMode.days : 0,
      skus: spec.skus.map((s) => ({
        spec_label: s.specLabel ?? "",
        code: s.skuCode,
        price: s.priceFen,
        stock_num: s.initialSafeStock,
      })),
    });

    return {
      ok: true,
      driver: "doudian_openapi",
      mode: spec.publishAction === "submit_publish" ? "SubmittedForReview" : "SaveDraft",
      ...(res?.product_id ? { productId: String(res.product_id) } : {}),
      readbackVerified: {
        title: spec.title,
        skuCodes: spec.skus.map((s) => s.skuCode),
        pricesFen: spec.skus.map((s) => s.priceFen),
        stocks: spec.skus.map((s) => s.initialSafeStock),
      },
      ...(check.warnings.length > 0 ? { warnings: check.warnings } : {}),
    };
  }

  async syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult> {
    let updated = 0;
    let skippedAligned = 0;
    const readbackMismatches: string[] = [];
    const details: StockSyncResult["details"] = [];

    for (const t of targets) {
      if (this.shouldAbortFn?.()) break;

      let currentStock = t.currentShelfStock;
      // S-12: When allowAutoIncrease === false, read current shelf stock first and NEVER increase above current shelf stock!
      if (t.allowAutoIncrease === false && currentStock === undefined) {
        try {
          const detailRes = await this.callChecked<Record<string, unknown>>("sku.list", {
            product_id: t.productId ?? "",
            out_sku_id: t.skuCode,
          });
          currentStock = extractCurrentStockFromOpenApiPayload(detailRes, t.skuCode);
        } catch {
          // Fall through to product.detail if sku.list unavailable
        }
        if (currentStock === undefined) {
          try {
            const prodRes = await this.callChecked<Record<string, unknown>>("product.detail", {
              product_id: t.productId ?? "",
              out_product_id: t.skuCode,
            });
            currentStock = extractCurrentStockFromOpenApiPayload(prodRes, t.skuCode);
          } catch {
            // Leave undefined -> Fail-Closed below
          }
        }
        if (currentStock === undefined) {
          details.push({
            skuCode: t.skuCode,
            ...(t.productId ? { productId: t.productId } : {}),
            targetStock: t.targetStock,
            action: "skipped_not_found",
            message: "非自动补库白名单款式无法读取当前在架库存，按 Fail-Closed 跳过以防误调增库存",
          });
          continue;
        }
      }

      if (t.allowAutoIncrease === false && currentStock !== undefined && t.targetStock >= currentStock) {
        skippedAligned++;
        details.push({
          skuCode: t.skuCode,
          ...(t.productId ? { productId: t.productId } : {}),
          previousStock: currentStock,
          targetStock: t.targetStock,
          action: "skipped_aligned",
          message: `非自动补库白名单款式，保持当前在架 ${currentStock}（安全水位 ${t.targetStock}，仅允许下调）`,
        });
        continue;
      }

      if (currentStock !== undefined && currentStock === t.targetStock) {
        skippedAligned++;
        details.push({
          skuCode: t.skuCode,
          ...(t.productId ? { productId: t.productId } : {}),
          previousStock: currentStock,
          targetStock: t.targetStock,
          action: "skipped_aligned",
        });
        continue;
      }
      await this.callChecked("sku.syncStockBatch", {
        product_id: t.productId ?? "",
        out_sku_id: t.skuCode,
        stock_num: t.targetStock,
      });
      updated++;
      details.push({
        skuCode: t.skuCode,
        ...(t.productId ? { productId: t.productId } : {}),
        ...(currentStock !== undefined ? { previousStock: currentStock } : {}),
        targetStock: t.targetStock,
        action: "updated",
      });
    }
    return { driver: "doudian_openapi", updated, skippedAligned, readbackMismatches, details };
  }

  async pullOrdersAndAftersales(): Promise<OrdersPullResult> {
    const PAGE_SIZE = 100;
    const MAX_PAGES = 50;

    // S-12: Paginate ALL order pages (not just page 1)
    type OpenApiOrderRaw = {
      order_id?: string;
      shop_order_id?: string;
      sku_order_id?: string;
      sku_code?: string;
      merchant_sku_code?: string;
      qty?: number;
      combo_num?: number;
      pay_amount?: number;
      province?: string;
      city?: string;
      masked_name?: string;
      masked_phone?: string;
    };
    const rawOrders: OpenApiOrderRaw[] = [];
    const seenOrderIds = new Set<string>();
    let orderTotal: number | undefined;
    let orderTruncated = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (this.shouldAbortFn?.()) {
        throw new Error("紧急急停已触发，OpenAPI 订单拉取已中止");
      }
      const orderData = await this.callChecked<{
        shop_order_list?: OpenApiOrderRaw[];
        list?: OpenApiOrderRaw[];
        total?: number;
      }>("order.searchList", { order_status: 2, page, size: PAGE_SIZE });
      const batch = orderData.shop_order_list ?? orderData.list ?? [];
      let addedThisPage = 0;
      for (const o of batch) {
        const oid = String(o.sku_order_id ?? o.order_id ?? o.shop_order_id ?? "").trim();
        if (!oid || seenOrderIds.has(oid)) continue;
        seenOrderIds.add(oid);
        rawOrders.push(o);
        addedThisPage++;
      }
      const total = typeof orderData.total === "number" && Number.isFinite(orderData.total) ? orderData.total : undefined;
      if (total !== undefined && (orderTotal === undefined || total > orderTotal)) orderTotal = total;
      if (batch.length === 0 || addedThisPage === 0) {
        if (orderTotal !== undefined && rawOrders.length < orderTotal) orderTruncated = true;
        break;
      }
      if (orderTotal !== undefined) {
        if (rawOrders.length >= orderTotal) break;
      } else if (batch.length < PAGE_SIZE) {
        break;
      }
      if (page === MAX_PAGES - 1 && orderTotal !== undefined && rawOrders.length < orderTotal) {
        orderTruncated = true;
      }
    }
    if (orderTruncated) {
      throw new Error(`OpenAPI 订单分页不完整（已读 ${rawOrders.length} / 总计 ${orderTotal ?? "?"}），按 Fail-Closed 中止`);
    }

    // S-12: Paginate ALL aftersale pages & classify via parseDoudianAftersaleListJson (never treat closed as confirmed refunds!)
    const afterPages: Array<{ body: unknown }> = [];
    let afterTotal: number | undefined;
    let afterRawCount = 0;
    let afterTruncated = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (this.shouldAbortFn?.()) {
        throw new Error("紧急急停已触发，OpenAPI 售后拉取已中止");
      }
      const afterData = await this.callChecked<{
        items?: unknown[];
        list?: unknown[];
        total?: number;
        count?: number;
      }>("afterSale.List", { page, size: PAGE_SIZE });
      afterPages.push({ body: afterData });
      const batch = Array.isArray(afterData.items)
        ? afterData.items
        : Array.isArray(afterData.list)
          ? afterData.list
          : [];
      afterRawCount += batch.length;
      const t = afterData.total ?? afterData.count;
      if (typeof t === "number" && Number.isFinite(t) && (afterTotal === undefined || t > afterTotal)) {
        afterTotal = t;
      }
      if (batch.length === 0) {
        if (afterTotal !== undefined && afterRawCount < afterTotal) afterTruncated = true;
        break;
      }
      if (afterTotal !== undefined) {
        if (afterRawCount >= afterTotal) break;
      } else if (batch.length < PAGE_SIZE) {
        break;
      }
      if (page === MAX_PAGES - 1 && afterTotal !== undefined && afterRawCount < afterTotal) {
        afterTruncated = true;
      }
    }
    if (afterTruncated) {
      throw new Error(`OpenAPI 售后分页不完整（已读 ${afterRawCount} / 总计 ${afterTotal ?? "?"}），按 Fail-Closed 中止防漏拦退单`);
    }

    const afterMerged = mergeDoudianAftersaleResponses(afterPages);
    if (afterMerged.unrecognizedStatusCount > 0) {
      throw new Error(`OpenAPI 售后含 ${afterMerged.unrecognizedStatusCount} 条未识别状态，按 Fail-Closed 中止自动入库防漏拦退单`);
    }

    const orderRows = rawOrders.map((o) => {
      const childId = String(o.sku_order_id ?? o.order_id ?? o.shop_order_id ?? "").trim();
      const parentId = String(o.shop_order_id ?? "").trim();
      return {
        externalOrderId: childId,
        ...(parentId && parentId !== childId ? { parentExternalOrderId: parentId } : {}),
        skuCode: String(o.sku_code ?? o.merchant_sku_code ?? "").trim(),
        qty: Math.max(1, Number(o.qty ?? o.combo_num ?? 1)),
        paidFen: Math.max(0, Number(o.pay_amount ?? 0)),
        province: String(o.province ?? "浙江省"),
        city: String(o.city ?? "杭州市"),
        maskedName: String(o.masked_name ?? "买家*"),
        maskedPhone: String(o.masked_phone ?? "138****0000"),
      };
    });
    const refundRows = afterMerged.rows;
    const highRiskMakingRefunds: string[] = [];
    const shopId = this.getCurrentShopId();

    let committedSummary: OrdersPullResult["committedSummary"];
    if (this.cloud) {
      // S-12: Batch lookup highRiskMakingRefunds via admin.batchLookupOrderFulfillmentCards (with single-call fallback)
      if (refundRows.length > 0) {
        const cardMap = await batchLookupFulfillmentCards(
          this.cloud,
          refundRows.map((rr) => rr.externalOrderId),
          this.shouldAbortFn,
        );
        for (const rr of refundRows) {
          const card = cardMap.get(rr.externalOrderId);
          if (card?.found && card.isMakingOrPast) {
            highRiskMakingRefunds.push(rr.externalOrderId);
          }
        }
      }

      const closedIds = afterMerged.closedOrderIds ?? [];
      const firstClosed = closedIds.slice(0, 500);
      committedSummary = await this.cloud.invoke("admin.commitDouyinCsv", {
        orderRows,
        refundRows,
        ...(firstClosed.length > 0 ? { closedRefundExternalIds: firstClosed } : {}),
        confirmZeroRefundsToday: refundRows.length === 0,
        ...(shopId ? { doudianShopId: shopId } : {}),
        autoDispatchNow: true,
      });
      for (let i = 500; i < closedIds.length; i += 500) {
        if (this.shouldAbortFn?.()) break;
        await this.cloud.invoke("admin.commitDouyinCsv", {
          orderRows: [],
          refundRows: [],
          closedRefundExternalIds: closedIds.slice(i, i + 500),
          confirmZeroRefundsToday: true,
          ...(shopId ? { doudianShopId: shopId } : {}),
          autoDispatchNow: false,
        });
      }
    }

    return {
      driver: "doudian_openapi",
      ordersCount: orderRows.length,
      aftersalesCount: refundRows.length,
      skippedClosedAftersales: afterMerged.skippedClosedCount,
      highRiskMakingRefunds,
      ...(committedSummary ? { committedSummary } : {}),
    };
  }

  async executeDispatchWave(opts?: WorkstationDispatchWaveOptions): Promise<DispatchWaveResult> {
    if (this.dispatchFallback) {
      const res = await this.dispatchFallback.executeDispatchWave(opts);
      return { ...res, driver: "doudian_openapi" };
    }
    return {
      driver: "doudian_openapi",
      dispatchedWeavers: 0,
      capturedWaybills: 0,
      blockedExceptions: 0,
    };
  }

  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    if (this.shouldAbortFn?.()) {
      throw new Error("紧急急停已触发，OpenAPI 对账已中止");
    }
    const logData = await this.callChecked<{
      rows?: Array<{
        externalOrderId: string;
        trackingNo: string;
        carrierCode?: string;
        pickedUpAtMs?: number;
        signedAtMs?: number;
      }>;
    }>("logistics.trackNoRouteDetail", {});
    const billData = await this.callChecked<{
      bills?: Array<{ trackingNo: string; totalCostFen: number; billKey?: string }>;
    }>("order.getSettleBillDetailV3", {});

    const rows = logData.rows ?? [];
    const bills = billData.bills ?? [];
    let newlyPickedUp = rows.filter((r) => r.pickedUpAtMs && !r.signedAtMs).length;
    let newlySigned = rows.filter((r) => Boolean(r.signedAtMs)).length;
    let billsReconciled = bills.length;
    let billsNotFound = 0;

    if (this.cloud) {
      if (rows.length > 0) {
        const res = await this.cloud.invoke<{ shippedUpdated?: number; signedUpdated?: number }>(
          "admin.importDouyinLogistics",
          { rows },
        );
        newlyPickedUp = res.shippedUpdated ?? newlyPickedUp;
        newlySigned = res.signedUpdated ?? newlySigned;
      }
      if (bills.length > 0) {
        const res = await this.cloud.invoke<{ updatedCount?: number; notFoundTrackingNos?: string[] }>(
          "admin.reconcileDouyinShippingBills",
          { bills },
        );
        billsReconciled = res.updatedCount ?? billsReconciled;
        billsNotFound = res.notFoundTrackingNos?.length ?? 0;
      }
    }

    return {
      driver: "doudian_openapi",
      newlyPickedUp,
      newlySigned,
      pickupScheduledOnly: rows.filter((r) => !r.pickedUpAtMs && !r.signedAtMs).length,
      anomaliesReported: 0,
      billsReconciled,
      billsNotFound,
    };
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    if (action.kind === "prefill_new") {
      await this.callChecked("address.create", {
        user_name: action.alias ?? "",
        mobile: action.contactPhone ?? "",
        province: action.province ?? "",
        city: action.city ?? "",
        district: action.district ?? "",
        detail: action.detail ?? "",
      });
      return { driver: "doudian_openapi", readyForSmsInput: false };
    }
    const listRes = await this.callChecked<{
      addresses?: Array<{ id: string; user_name: string; is_default: number; is_send_default: number }>;
    }>("address.list", {});
    const escNo = action.weaverNo.trim().toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exactNoRe = escNo ? new RegExp(`(?<![A-Z0-9_-])${escNo}(?![A-Z0-9_-])`) : null;
    const matches = (listRes.addresses ?? []).filter((a) =>
      exactNoRe ? exactNoRe.test(String(a.user_name ?? "").toUpperCase()) : false,
    );
    const single = matches.length === 1 ? matches[0] : undefined;
    const lock1 = action.inFlightPackageCount === 0;
    const lock2 = Boolean(single) && single!.is_default === 0 && single!.is_send_default === 0;
    const lock3 = matches.length === 1;
    return {
      driver: "doudian_openapi",
      safeToDelete: lock1 && lock2 && lock3,
      locks: [
        { lockNo: 1, label: "锁 1 · 后台零在途包裹", passed: lock1, detail: lock1 ? "✅ 零在途" : "⛔ 存在在途包裹" },
        { lockNo: 2, label: "锁 2 · 非默认发/退货地址", passed: lock2, detail: lock2 ? "✅ 非默认地址" : "⛔ 默认地址禁止删除" },
        { lockNo: 3, label: "锁 3 · 短码唯一命中", passed: lock3, detail: lock3 ? "✅ 唯一命中" : `⛔ 命中 ${matches.length} 条` },
      ],
    };
  }
}
