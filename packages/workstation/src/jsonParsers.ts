import {
  classifyAftersaleStatusText,
  extractActiveParcelAnomalies,
  extractSkuCodeFromOrderRowText,
  extractWeaverShortCode,
  matchesWeaverAddressOption,
  normalizeCarrierCode,
  normalizeProvinceName,
  parseYuanTextToFen,
} from "@wxtz/shared";
import type {
  DouyinLogisticsCsvRow,
  DouyinOrderCsvRow,
  DouyinRefundCsvRow,
  DouyinShippingBillInputRow,
} from "@wxtz/cloud";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const asStr = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "");

const asInt = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
    const n = Number.parseInt(v.trim(), 10);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
};

/** Normalizes Unix epoch seconds (10-digit) or milliseconds (13-digit) to epoch ms; returns undefined for 0/invalid. */
export function normalizeDoudianEpochMs(raw: unknown): number | undefined {
  const n = asInt(raw);
  if (n === undefined || n <= 0) return undefined;
  const ms = n < 1e12 ? n * 1000 : n;
  return ms >= Date.UTC(2020, 0, 1) ? ms : undefined;
}

/** Converts yuan string/number or integer fen from Doudian JSON fields into integer Fen. */
function parseDoudianMoneyToFen(raw: unknown, assumeFenIfInt = true): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (assumeFenIfInt && Number.isSafeInteger(raw)) return raw;
    return Math.round(raw * 100);
  }
  if (typeof raw === "string") {
    const clean = raw.trim();
    if (!clean) return 0;
    if (assumeFenIfInt && /^-?\d+$/.test(clean)) return Number.parseInt(clean, 10);
    return parseYuanTextToFen(clean) ?? 0;
  }
  return 0;
}

// ============================================================================
// 1. 商品列表 /product/tproduct/list & SKU 预览 /product/tproduct/previewOnline
// ============================================================================
export interface ParsedDoudianProductSku {
  skuId: string;
  code?: string;
  stockNum: number;
  priceFen?: number;
  specText?: string;
}

export interface ParsedDoudianProduct {
  productId: string;
  title: string;
  skuCode: string;
  img?: string;
  marketPriceFen: number;
  discountPriceFen: number;
  stockNum: number;
  presellType: number;
  deliveryDelayDay: number;
  firstCid?: string;
  secondCid?: string;
  thirdCid?: string;
  leafCid?: string;
  checkStatus: number;
  status: number;
  skus?: ParsedDoudianProductSku[];
}

export interface ParsedDoudianSkuPreviewItem {
  skuId: string;
  code: string;
  stockNum: number;
  stepStockNum: number;
  lockStockNum: number;
  skuType: number;
  specDetailIds: number[];
  priceFen: number;
  skuStatus?: boolean;
}

export interface ParsedDoudianSkuPreview {
  productId: string;
  reqToken: string;
  skuLockInfos: Record<string, unknown>;
  skus: ParsedDoudianSkuPreviewItem[];
}

function parseEmbeddedProductSkus(item: Record<string, unknown>): ParsedDoudianProductSku[] {
  const rawSkus = Array.isArray(item.skus)
    ? item.skus
    : Array.isArray(item.spec_prices)
      ? item.spec_prices
      : [];
  const skus: ParsedDoudianProductSku[] = [];
  for (const s of rawSkus) {
    if (!isRecord(s)) continue;
    const skuId = asStr(s.id ?? s.sku_id);
    if (!skuId) continue;
    const code = asStr(s.code ?? s.out_sku_id ?? s.merchant_sku_code);
    const stockNum = Math.max(0, asInt(s.stock_num ?? s.stock) ?? 0);
    const hasPrice = s.price !== undefined || s.discount_price !== undefined;
    const priceFen = hasPrice ? Math.max(0, parseDoudianMoneyToFen(s.price ?? s.discount_price, true)) : undefined;
    const specText = Array.isArray(s.sell_properties)
      ? s.sell_properties
          .map((p) => (isRecord(p) ? asStr(p.value_name ?? p.name) : ""))
          .filter(Boolean)
          .join("/")
      : "";
    skus.push({
      skuId,
      ...(code ? { code } : {}),
      stockNum,
      ...(priceFen !== undefined ? { priceFen } : {}),
      ...(specText ? { specText } : {}),
    });
  }
  return skus;
}

export function parseDoudianProductListJson(payload: unknown): ParsedDoudianProduct[] {
  if (!isRecord(payload)) return [];
  const rawList = Array.isArray(payload.data)
    ? payload.data
    : isRecord(payload.data) && Array.isArray(payload.data.list)
      ? payload.data.list
      : [];
  const out: ParsedDoudianProduct[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const productId = asStr(item.product_id ?? item.id);
    if (!productId) continue;
    const title = asStr(item.name ?? item.title);
    const skus = parseEmbeddedProductSkus(item);
    const singleEmbeddedCode = skus.length === 1 ? (skus[0]?.code ?? "") : "";
    const explicitSku =
      asStr(item.out_product_id) ||
      asStr(item.merchant_sku_code) ||
      asStr(item.outer_product_id) ||
      asStr(item.sku_code) ||
      singleEmbeddedCode ||
      extractSkuCodeFromOrderRowText(title);
    out.push({
      productId,
      title,
      skuCode: explicitSku,
      ...(asStr(item.img) ? { img: asStr(item.img) } : {}),
      marketPriceFen: parseDoudianMoneyToFen(item.market_price, true),
      discountPriceFen: parseDoudianMoneyToFen(item.discount_price ?? item.price, true),
      stockNum: Math.max(0, asInt(item.stock_num ?? item.stock) ?? 0),
      presellType: asInt(item.presell_type) ?? 0,
      deliveryDelayDay: asInt(item.delivery_delay_day) ?? 0,
      ...(asStr(item.first_cid) ? { firstCid: asStr(item.first_cid) } : {}),
      ...(asStr(item.second_cid) ? { secondCid: asStr(item.second_cid) } : {}),
      ...(asStr(item.third_cid) ? { thirdCid: asStr(item.third_cid) } : {}),
      ...(asStr(item.leaf_cid ?? item.fourth_cid ?? item.third_cid)
        ? { leafCid: asStr(item.leaf_cid ?? item.fourth_cid ?? item.third_cid) }
        : {}),
      checkStatus: asInt(item.check_status) ?? 0,
      status: asInt(item.status) ?? 0,
      ...(skus.length > 0 ? { skus } : {}),
    });
  }
  return out;
}

export function parseDoudianPreviewOnlineJson(payload: unknown): ParsedDoudianSkuPreview | null {
  if (!isRecord(payload)) return null;
  const data = isRecord(payload.data) ? payload.data : payload;
  const productId = asStr(data.product_id ?? data.id);
  const reqToken = asStr(data.req_token);
  const skuLockInfos = isRecord(data.sku_lock_infos) ? data.sku_lock_infos : {};
  const rawSkus = Array.isArray(data.spec_prices)
    ? data.spec_prices
    : Array.isArray(data.skus)
      ? data.skus
      : [];
  if (!productId && !reqToken && rawSkus.length === 0) return null;

  const skus: ParsedDoudianSkuPreviewItem[] = [];
  for (const s of rawSkus) {
    if (!isRecord(s)) continue;
    const skuId = asStr(s.id ?? s.sku_id);
    if (!skuId) continue;
    const specDetailIds = Array.isArray(s.spec_detail_ids)
      ? s.spec_detail_ids.map(asInt).filter((n): n is number => n !== undefined)
      : [];
    skus.push({
      skuId,
      code: asStr(s.code ?? s.out_sku_id ?? s.merchant_sku_code),
      stockNum: Math.max(0, asInt(s.stock_num ?? s.stock) ?? 0),
      stepStockNum: Math.max(0, asInt(s.step_stock_num) ?? 0),
      lockStockNum: Math.max(0, asInt(s.lock_stock_num) ?? 0),
      skuType: asInt(s.sku_type) ?? 0,
      specDetailIds,
      priceFen: Math.max(0, parseDoudianMoneyToFen(s.price ?? s.discount_price, true)),
      ...(typeof s.sku_status === "boolean" ? { skuStatus: s.sku_status } : {}),
    });
  }
  return { productId, reqToken, skuLockInfos, skus };
}

// ============================================================================
// 2. 订单列表 /api/order/searchlist (+ /api/order/tabcnt)
// ============================================================================
export interface ParsedOrderListResult {
  rows: DouyinOrderCsvRow[];
  totalCount?: number;
  skippedMissingSkuCount: number;
  /** Real SKU-to-productId mapping observed from `/api/order/searchlist` (fills the gap when `/product/tproduct/list` omits SKU-level ERP codes). */
  skuProductIds?: Record<string, string>;
}

function extractPostAddrPart(addr: unknown, key: "province" | "city"): string {
  if (!isRecord(addr)) return "";
  const val = addr[key];
  if (typeof val === "string") return val.trim();
  if (isRecord(val)) return asStr(val.name ?? val.text);
  return "";
}

function extractCustomNote(item: Record<string, unknown>, buyerWords: string, greetWords = ""): string | undefined {
  const custom = item.sku_customization_info;
  const parts: string[] = [];
  if (buyerWords) parts.push(buyerWords);
  if (greetWords) parts.push(`贺卡:${greetWords}`);
  if (typeof custom === "string" && custom.trim()) {
    parts.push(`定制:${custom.trim()}`);
  } else if (Array.isArray(custom)) {
    for (const c of custom) {
      if (typeof c === "string" && c.trim()) parts.push(c.trim());
      else if (isRecord(c)) {
        const text = asStr(c.value ?? c.text ?? c.content ?? c.name);
        if (text) parts.push(text);
      }
    }
  } else if (isRecord(custom)) {
    const text = asStr(custom.text ?? custom.content ?? custom.value);
    if (text) parts.push(text);
  }
  const findInfo = item.find_product_info ?? item.deposit_find_product;
  if (typeof findInfo === "string" && findInfo.trim()) {
    parts.push(findInfo.trim());
  } else if (isRecord(findInfo)) {
    const text = asStr(findInfo.text ?? findInfo.desc ?? findInfo.content);
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join(" | ") : undefined;
}

const CLOSED_CHILD_SKU_STATUS_RE = /已关闭|退款成功|售后关闭|已取消/;

function isClosedChildSkuItem(it: Record<string, unknown>): boolean {
  if (asInt(it.sku_order_status) === 4) return true;
  const statusInfo = isRecord(it.sku_order_status_info) ? it.sku_order_status_info : undefined;
  if (statusInfo) {
    if (asInt(statusInfo.order_status ?? statusInfo.status) === 4) return true;
    const statusText = asStr(statusInfo.order_status_text ?? statusInfo.status_text ?? statusInfo.text ?? statusInfo.desc);
    if (statusText && CLOSED_CHILD_SKU_STATUS_RE.test(statusText)) return true;
  }
  const afterSaleInfo = isRecord(it.after_sale_info) ? it.after_sale_info : undefined;
  if (afterSaleInfo) {
    const asText = asStr(afterSaleInfo.after_sale_text ?? afterSaleInfo.after_sale_status_desc ?? afterSaleInfo.status_text);
    if (asText && /退款成功/.test(asText)) return true;
  }
  return false;
}

function extractMerchantSkuCodeFromProperties(props: unknown): string {
  if (!Array.isArray(props)) return "";
  for (const p of props) {
    if (!isRecord(p)) continue;
    const key = asStr(p.key ?? p.name);
    if (key !== "merchant_sku_code") continue;
    const raw = asStr(p.value ?? p.text ?? p.content);
    const cleaned = raw.replace(/^(?:商家编码|SKU编码|货号)[：:\s]*/i, "").trim();
    if (cleaned) return cleaned;
  }
  return "";
}

function extractTagTexts(raw: unknown): string[] {
  if (typeof raw === "string") {
    const s = raw.trim();
    return s ? [s] : [];
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const t of raw) {
      if (typeof t === "string") {
        const s = t.trim();
        if (s) out.push(s);
      } else if (isRecord(t)) {
        const text = asStr(t.text ?? t.tag_desc ?? t.desc ?? t.name ?? t.label);
        if (text) out.push(text);
        else if (asStr(t.key) === "urge_deliver") out.push("催发货");
      }
    }
    return out;
  }
  if (isRecord(raw)) {
    const text = asStr(raw.tag_desc ?? raw.text ?? raw.desc ?? raw.name ?? raw.label);
    return text ? [text] : [];
  }
  return [];
}

export function parseDoudianOrderSearchListJson(payload: unknown): ParsedOrderListResult {
  if (!isRecord(payload)) return { rows: [], skippedMissingSkuCount: 0 };
  const rawList = Array.isArray(payload.data)
    ? payload.data
    : isRecord(payload.data) && Array.isArray(payload.data.list)
      ? payload.data.list
      : [];
  const totalCount = asInt(payload.total ?? (isRecord(payload.data) ? payload.data.total : undefined));
  const rows: DouyinOrderCsvRow[] = [];
  const skuProductIds: Record<string, string> = {};
  let skippedMissingSkuCount = 0;

  for (const order of rawList) {
    if (!isRecord(order)) continue;
    const shopOrderId = asStr(order.shop_order_id ?? order.order_id);
    if (!shopOrderId) continue;

    // Order status 4 = cancelled/closed in Doudian searchlist
    const orderStatus = asInt(order.order_status);
    if (orderStatus === 4) continue;

    const receiver = isRecord(order.receiver_info) ? order.receiver_info : {};
    const transferReceiver = isRecord(order.transfer_receiver_info) ? order.transfer_receiver_info : undefined;
    const rawProv =
      extractPostAddrPart(transferReceiver?.post_addr, "province") ||
      asStr(transferReceiver?.province) ||
      extractPostAddrPart(receiver.post_addr, "province") ||
      asStr(receiver.province);
    const province = rawProv
      ? (rawProv.endsWith("省") || rawProv.endsWith("市") || rawProv.endsWith("自治区")
          ? rawProv
          : normalizeProvinceName(rawProv))
      : "";
    const rawCity =
      extractPostAddrPart(transferReceiver?.post_addr, "city") ||
      asStr(transferReceiver?.city) ||
      extractPostAddrPart(receiver.post_addr, "city") ||
      asStr(receiver.city);
    const city = rawCity || province;
    const resolvedProvince = province || "待核对";
    const resolvedCity = city || "待核对";
    const maskedName = asStr(receiver.post_receiver ?? receiver.receiver_name) || `买家_${shopOrderId.slice(-6)}*`;
    const maskedPhone = asStr(receiver.post_tel ?? receiver.receiver_tel) || "138****0000";
    const buyerWords = asStr(order.buyer_words);
    const greetWords = asStr(order.greet_words);
    const orderStatusInfo = isRecord(order.order_status_info) ? order.order_status_info : undefined;
    const orderPromisedDeadlineAt = normalizeDoudianEpochMs(
      order.exp_ship_time ??
        order.promise_ship_time ??
        order.latest_ship_time ??
        orderStatusInfo?.dead_line_time ??
        orderStatusInfo?.dead_line_time_v3 ??
        orderStatusInfo?.early_promise_deadline_time,
    );
    const orderLevelRiskTags = [
      ...extractTagTexts(order.shop_order_tag),
      ...extractTagTexts(order.address_tag),
      ...extractTagTexts(receiver.shop_modify_address_tag_info),
      ...extractTagTexts(receiver.double_address_tag),
      ...extractTagTexts(order.order_tag_list),
    ];
    const totalPayFen = Math.max(0, parseDoudianMoneyToFen(order.pay_amount, true));
    const hasChildItems = Array.isArray(order.product_item) || Array.isArray(order.sku_order_list);
    const items = Array.isArray(order.product_item)
      ? order.product_item.filter(isRecord)
      : Array.isArray(order.sku_order_list)
        ? order.sku_order_list.filter(isRecord)
        : [order];

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx]!;
      if (hasChildItems && isClosedChildSkuItem(it)) continue;

      const title = asStr(it.product_name ?? it.name ?? it.title);
      const skuCode =
        asStr(it.merchant_sku_code) ||
        asStr(it.code) ||
        asStr(it.out_sku_id) ||
        asStr(it.out_product_id) ||
        extractMerchantSkuCodeFromProperties(it.properties) ||
        extractSkuCodeFromOrderRowText(title);
      if (!skuCode) {
        skippedMissingSkuCount++;
        continue;
      }
      const itemProductId = asStr(it.product_id ?? it.product_id_str);
      if (itemProductId) skuProductIds[skuCode.trim().toUpperCase()] = itemProductId;
      const rawChildId = asStr(it.item_order_id ?? it.sku_order_id ?? it.sub_order_id ?? it.order_id);
      const itemOrderId =
        items.length === 1
          ? rawChildId || shopOrderId
          : rawChildId && rawChildId !== shopOrderId
            ? rawChildId
            : `${shopOrderId}_${idx + 1}`;
      const parentExternalOrderId = itemOrderId !== shopOrderId ? shopOrderId : undefined;
      const qty = Math.max(1, asInt(it.combo_num ?? it.item_num ?? it.qty) ?? 1);
      const hasItemPay = it.pay_amount !== undefined && it.pay_amount !== null && String(it.pay_amount).trim() !== "";
      const hasComboAmount = it.combo_amount !== undefined && it.combo_amount !== null && String(it.combo_amount).trim() !== "";
      const paidFen = Math.max(
        0,
        hasItemPay
          ? parseDoudianMoneyToFen(it.pay_amount, true)
          : items.length === 1 && totalPayFen > 0
            ? totalPayFen
            : hasComboAmount
              ? parseDoudianMoneyToFen(it.combo_amount, true) * qty
              : items.length === 1
                ? totalPayFen
                : Math.round(totalPayFen / items.length),
      );
      const skuStatusInfo = isRecord(it.sku_order_status_info) ? it.sku_order_status_info : undefined;
      const promisedShipDeadlineAt =
        orderPromisedDeadlineAt ??
        normalizeDoudianEpochMs(
          skuStatusInfo?.dead_line_time ??
            skuStatusInfo?.dead_line_time_v3 ??
            skuStatusInfo?.early_promise_deadline_time,
        );
      const buyerNote = extractCustomNote(it, buyerWords, greetWords);
      const riskTags = [...new Set([...orderLevelRiskTags, ...extractTagTexts(it.tags)])];

      rows.push({
        externalOrderId: itemOrderId,
        ...(parentExternalOrderId ? { parentExternalOrderId } : {}),
        skuCode,
        qty,
        paidFen,
        province: resolvedProvince,
        city: resolvedCity,
        maskedName,
        maskedPhone,
        ...(promisedShipDeadlineAt !== undefined ? { promisedShipDeadlineAt } : {}),
        ...(buyerNote ? { buyerNote } : {}),
        ...(riskTags.length > 0 ? { doudianRiskTags: riskTags } : {}),
      });
    }
  }
  return { rows, ...(totalCount !== undefined ? { totalCount } : {}), skippedMissingSkuCount, skuProductIds };
}

// ============================================================================
// 3. 售后列表 /after_sale/pc/list (+ /shopuser/aftersale/counts)
// ============================================================================
export interface ParsedAftersaleRow extends DouyinRefundCsvRow {
  parentExternalOrderId?: string;
}

export interface ParsedAftersaleListResult {
  rows: ParsedAftersaleRow[];
  closedOrderIds?: string[];
  skippedClosedCount: number;
  unrecognizedStatusCount: number;
  totalCount?: number;
}

const NUMERIC_AFTERSALE_STATUS_MAP: Readonly<Record<number, "refunding" | "refunded" | "closed">> = {
  6: "refunding",  // 待商家处理
  7: "refunding",  // 待买家退货
  11: "refunding", // 待商家收货
  12: "refunded",  // 退款成功
  14: "closed",    // 换货关闭/售后关闭
  27: "refunding", // 商家已拒绝，待买家修改（仍可升级平台介入，严禁视为已关闭）
  28: "closed",    // 售后关闭
  29: "refunding", // 退货后待平台处理
  39: "refunded",  // 售后完成
};

export function parseDoudianAftersaleListJson(payload: unknown): ParsedAftersaleListResult {
  if (!isRecord(payload)) return { rows: [], skippedClosedCount: 0, unrecognizedStatusCount: 0 };
  const data = isRecord(payload.data) ? payload.data : payload;
  const items = Array.isArray(data.items)
    ? data.items
    : Array.isArray(data.list)
      ? data.list
      : Array.isArray(payload.data)
        ? payload.data
        : [];
  const totalCount = asInt(data.total ?? data.count ?? payload.total ?? payload.count);
  const byOrder = new Map<string, ParsedAftersaleRow>();
  const closedOrderIds = new Set<string>();
  let skippedClosedCount = 0;
  let unrecognizedStatusCount = 0;

  for (const raw of items) {
    if (!isRecord(raw)) continue;
    const asInfo = isRecord(raw.after_sale_info) ? raw.after_sale_info : raw;
    const ordInfo = isRecord(raw.order_info) ? raw.order_info : raw;
    const skuOrderInfo = isRecord(raw.sku_order_info) ? raw.sku_order_info : undefined;
    const parentShopOrderId =
      asStr(ordInfo.shop_order_id) ||
      asStr(asInfo.shop_order_id) ||
      asStr(raw.shop_order_id);
    const asRelatedId = asStr(asInfo.related_id);
    const relatedOrderList = Array.isArray(ordInfo.related_order_info)
      ? ordInfo.related_order_info.filter(isRecord)
      : [];
    const relatedSkuIds = [
      ...new Set(
        relatedOrderList
          .map((ro) => asStr(ro.sku_order_id ?? ro.order_id))
          .filter(Boolean),
      ),
    ];
    // S-01: Prioritize child SKU order IDs (`related_id`, `related_order_info[].sku_order_id`, `sku_order_id`) over parent shop_order_id
    const directChildId =
      asStr(skuOrderInfo?.sku_order_id ?? skuOrderInfo?.order_id) ||
      (asRelatedId && asRelatedId !== parentShopOrderId ? asRelatedId : "") ||
      asStr(ordInfo.sku_order_id) ||
      asStr(ordInfo.sub_order_id) ||
      asStr(asInfo.sku_order_id) ||
      asStr(asInfo.sub_order_id) ||
      asStr(raw.sku_order_id) ||
      asStr(raw.sub_order_id);
    const fallbackOrderId =
      asRelatedId ||
      asStr(ordInfo.order_id) ||
      asStr(asInfo.order_id) ||
      asStr(raw.order_id) ||
      parentShopOrderId;
    const targetExternalIds = directChildId
      ? [directChildId]
      : relatedSkuIds.length > 0
        ? relatedSkuIds
        : fallbackOrderId
          ? [fallbackOrderId]
          : [];
    if (targetExternalIds.length === 0) continue;

    const statusTag = isRecord(asInfo.after_sale_status_tag) ? asInfo.after_sale_status_tag : undefined;
    const statusText = asStr(
      statusTag?.text ??
        asInfo.after_sale_status_desc ??
        asInfo.status_desc ??
        asInfo.status_text ??
        asInfo.aftersale_status_text,
    );
    const statusCode = asInt(asInfo.after_sale_status ?? asInfo.status);
    const directRefundStatus = asStr(asInfo.refund_status).toLowerCase();
    const textPart = isRecord(raw.text_part) ? raw.text_part : undefined;
    const reason = asStr(textPart?.reason_text ?? asInfo.reason ?? asInfo.reason_text ?? asInfo.refund_reason);
    const returnTrackingNo = asStr(
      asInfo.return_logistics_code ?? asInfo.return_track_no ?? asInfo.return_tracking_no ?? asInfo.logistics_code,
    );

    let mapped: "refunding" | "refunded" | "closed" | "unknown" = "unknown";
    // S-04 / S3-BUG-05: Status 27 ("商家已拒绝") MUST stay refunding even when statusText contains "拒绝"
    if (statusCode === 27) {
      mapped = NUMERIC_AFTERSALE_STATUS_MAP[27]!;
    } else if (statusText) {
      mapped = classifyAftersaleStatusText(statusText).status;
    }
    if (mapped === "unknown" && statusCode !== undefined && statusCode in NUMERIC_AFTERSALE_STATUS_MAP) {
      mapped = NUMERIC_AFTERSALE_STATUS_MAP[statusCode]!;
    }
    if (
      mapped === "unknown" &&
      (directRefundStatus === "refunding" || directRefundStatus === "refunded" || directRefundStatus === "closed")
    ) {
      mapped = directRefundStatus;
    }

    if (mapped === "closed") {
      skippedClosedCount++;
      for (const externalOrderId of targetExternalIds) closedOrderIds.add(externalOrderId);
      continue;
    }
    if (mapped === "unknown") {
      unrecognizedStatusCount++;
      continue;
    }
    const isPendingMerchantReview =
      mapped === "refunding" &&
      (statusCode === 6 || /待商家(?:同意|处理|审核)|退款待处理|退货待处理|申请退款|申请退货/.test(statusText)) &&
      !/待买家退货|待商家收货|退货中|已同意/.test(statusText);
    const stage: "pending_review" | "confirmed" = isPendingMerchantReview ? "pending_review" : "confirmed";

    for (const externalOrderId of targetExternalIds) {
      const parentExternalOrderId =
        parentShopOrderId && parentShopOrderId !== externalOrderId ? parentShopOrderId : undefined;
      const prev = byOrder.get(externalOrderId);
      if (!prev || (prev.stage === "pending_review" && stage === "confirmed") || (prev.refundStatus === "refunding" && mapped === "refunded")) {
        byOrder.set(externalOrderId, {
          externalOrderId,
          ...(parentExternalOrderId ? { parentExternalOrderId } : {}),
          refundStatus: mapped,
          stage,
          ...(returnTrackingNo ? { returnTrackingNo } : {}),
          ...(reason ? { reason } : {}),
        });
      }
    }
  }
  // S-04: Active/confirmed refund on the same page always overrides any closed aftersale record for the same orderId
  for (const activeId of byOrder.keys()) closedOrderIds.delete(activeId);
  return {
    rows: [...byOrder.values()],
    ...(closedOrderIds.size > 0 ? { closedOrderIds: [...closedOrderIds] } : {}),
    skippedClosedCount,
    unrecognizedStatusCount,
    ...(totalCount !== undefined ? { totalCount } : {}),
  };
}

// ============================================================================
// 4. 包裹中心 /shopuser/power/getPackageList
// ============================================================================
export interface ParsedParcelLogisticsRow extends DouyinLogisticsCsvRow {
  parentExternalOrderId?: string;
}

export interface ParsedParcelCenterResult {
  logisticsRows: ParsedParcelLogisticsRow[];
  anomalyItems: Array<{
    externalOrderId: string;
    trackingNo: string;
    carrierCode?: string;
    anomalyTypes: string[];
    anomalyDesc?: string;
  }>;
  pickupScheduledOnlyCount: number;
  pickedUpCount: number;
  signedCount: number;
  cancelledSkipped?: number;
}

const PARCEL_EXCEPTION_SUBTYPE_LABELS: Readonly<Record<string, string>> = {
  GOT_PRE_TIMEOUT: "即将揽收超时",
  COLLECT_PRE_TIMEOUT: "即将揽收超时",
  GOT_TIMEOUT: "揽收超时",
  COLLECT_TIMEOUT: "揽收超时",
  DELIVERY_PRE_TIMEOUT: "即将发运超时",
  SHIP_PRE_TIMEOUT: "即将发运超时",
  DELIVERY_TIMEOUT: "发运超时",
  TRANSIT_TIMEOUT: "滞留",
  STAY_TIMEOUT: "滞留",
  COLLECT_FAIL: "揽收失败",
  GOT_FAIL: "揽收失败",
  SIGN_EXCEPTION: "派送异常",
  DISPATCH_EXCEPTION: "派送异常",
  DELIVER_EXCEPTION: "派送异常",
  REJECT: "拒收",
  BUYER_REJECT: "拒收",
  LOST: "丢件",
  DAMAGE: "破损",
  DAMAGED: "破损",
  FAKE_DELIVERY: "虚假发货",
};

const RESOLVED_PARCEL_EXCEPTION_RE =
  /已完结|已处理|已忽略|已解决|已关闭|resolved|handled|processed|closed|ignored/i;

function isCancelledParcel(pkg: Record<string, unknown>, packageState: number | undefined): boolean {
  if (packageState === 8) return true;
  const onlineTrackStatus = asStr(pkg.online_send_track_status ?? pkg.onlineSendTrackStatus).toLowerCase();
  if (
    onlineTrackStatus === "shop_canceled" ||
    onlineTrackStatus === "canceled" ||
    onlineTrackStatus === "cancelled"
  ) {
    return true;
  }
  const stateDesc = asStr(pkg.packageStateDesc ?? pkg.stateDesc);
  if (stateDesc && /取消|作废/.test(stateDesc)) return true;
  return false;
}

function isResolvedParcelException(ex: Record<string, unknown>): boolean {
  const statusDesc = asStr(ex.statusDesc ?? ex.handleStatusDesc ?? ex.stateDesc);
  if (statusDesc && RESOLVED_PARCEL_EXCEPTION_RE.test(statusDesc)) return true;
  if (asInt(ex.dealState) === 2) return true;
  const dealStateStr = asStr(ex.dealState);
  if (dealStateStr && RESOLVED_PARCEL_EXCEPTION_RE.test(dealStateStr)) return true;
  if (asInt(ex.exceptionStatus) === 2) return true;
  const exStatusStr = asStr(ex.exceptionStatus);
  if (exStatusStr && RESOLVED_PARCEL_EXCEPTION_RE.test(exStatusStr)) return true;
  return false;
}

export function parseDoudianParcelCenterJson(payload: unknown): ParsedParcelCenterResult {
  if (!isRecord(payload)) {
    return {
      logisticsRows: [],
      anomalyItems: [],
      pickupScheduledOnlyCount: 0,
      pickedUpCount: 0,
      signedCount: 0,
      cancelledSkipped: 0,
    };
  }
  const data = isRecord(payload.data) ? payload.data : payload;
  const list = Array.isArray(data.list) ? data.list : Array.isArray(payload.data) ? payload.data : [];
  const logisticsRows: ParsedParcelLogisticsRow[] = [];
  const anomalyItems: ParsedParcelCenterResult["anomalyItems"] = [];
  let pickupScheduledOnlyCount = 0;
  let pickedUpCount = 0;
  let signedCount = 0;
  let cancelledSkipped = 0;

  for (const pkg of list) {
    if (!isRecord(pkg)) continue;
    const packageState = asInt(pkg.packageState);
    if (isCancelledParcel(pkg, packageState)) {
      cancelledSkipped++;
      continue;
    }
    const trackNo = asStr(pkg.trackNo ?? pkg.trackingNo ?? pkg.logistics_no);
    if (!trackNo) continue;

    const carrierCode = normalizeCarrierCode(asStr(pkg.express) || asStr(pkg.expressName));
    // IRON RULE: collectTime === 0 means NOT YET PICKED UP (only pickup_scheduled, NEVER shipped!)
    const pickedUpAtMs = normalizeDoudianEpochMs(pkg.collectTime);
    const signedAtMs =
      normalizeDoudianEpochMs(pkg.signTime ?? pkg.signedTime) ??
      (packageState === 3 || packageState === 4 || /已签收/.test(asStr(pkg.packageStateDesc ?? pkg.stateDesc))
        ? normalizeDoudianEpochMs(pkg.updateTime ?? pkg.deliveryTime)
        : undefined);

    const rawExceptions = Array.isArray(pkg.exceptionList) ? pkg.exceptionList : [];
    const activeAnomalies = new Set<string>();
    const descParts: string[] = [];
    for (const ex of rawExceptions) {
      if (typeof ex === "string") {
        for (const a of extractActiveParcelAnomalies(ex)) activeAnomalies.add(a);
      } else if (isRecord(ex)) {
        if (isResolvedParcelException(ex)) continue;
        const subTypeRaw = asStr(ex.exceptionSubType ?? ex.exceptionType);
        const mappedSubType = subTypeRaw ? (PARCEL_EXCEPTION_SUBTYPE_LABELS[subTypeRaw.toUpperCase()] ?? "") : "";
        const name = asStr(ex.exceptionName ?? ex.name ?? ex.typeName ?? ex.desc) || mappedSubType;
        const detail = asStr(ex.exceptionDesc ?? ex.detail);
        const reason = asStr(ex.reason);
        const extraText = [detail, reason].filter(Boolean).join(" ");
        for (const a of extractActiveParcelAnomalies(name || detail || subTypeRaw, extraText)) {
          activeAnomalies.add(a);
        }
        const descText = [detail, reason && reason !== detail ? reason : ""].filter(Boolean).join("：");
        if (descText) descParts.push(descText);
      }
    }
    const anomalyTypes = [...activeAnomalies];

    const rawOrders = Array.isArray(pkg.orderList)
      ? pkg.orderList
      : pkg.skuOrderId || pkg.sku_order_id || pkg.subOrderId || pkg.sub_order_id || pkg.orderId
        ? [pkg]
        : [];
    // S-01: Prioritize child sku_order_id / sub_order_id / order_id over parent shop_order_id
    const orderTargets = new Map<string, string | undefined>();
    const recordOrderTarget = (extId: string, parentId?: string) => {
      if (!extId) return;
      const cleanParent = parentId && parentId !== extId ? parentId : undefined;
      if (!orderTargets.has(extId) || (!orderTargets.get(extId) && cleanParent)) {
        orderTargets.set(extId, cleanParent);
      }
    };
    for (const o of rawOrders) {
      if (typeof o === "string" || typeof o === "number") {
        recordOrderTarget(asStr(o));
      } else if (isRecord(o)) {
        const parentId = asStr(o.shop_order_id ?? o.shopOrderId ?? o.parentOrderId ?? o.parent_order_id);
        const nestedChildren = Array.isArray(o.skuOrderInfoList)
          ? o.skuOrderInfoList
          : Array.isArray(o.sku_order_info_list)
            ? o.sku_order_info_list
            : Array.isArray(o.skuOrderList)
              ? o.skuOrderList
              : Array.isArray(o.sku_order_list)
                ? o.sku_order_list
                : Array.isArray(o.subOrderList)
                  ? o.subOrderList
                  : Array.isArray(o.sub_order_list)
                    ? o.sub_order_list
                    : [];
        if (nestedChildren.length > 0) {
          for (const ch of nestedChildren) {
            const chId =
              typeof ch === "string" || typeof ch === "number"
                ? asStr(ch)
                : isRecord(ch)
                  ? asStr(ch.sku_order_id ?? ch.skuOrderId ?? ch.sub_order_id ?? ch.subOrderId ?? ch.order_id ?? ch.orderId)
                  : "";
            if (chId) recordOrderTarget(chId, parentId || asStr(o.orderId ?? o.order_id));
          }
          continue;
        }
        const childId = asStr(
          o.sku_order_id ??
            o.skuOrderId ??
            o.sub_order_id ??
            o.subOrderId ??
            o.order_id ??
            o.orderId,
        );
        const oid = childId || parentId;
        if (oid) recordOrderTarget(oid, parentId);
      }
    }

    const effectiveSignedMs =
      signedAtMs !== undefined && pickedUpAtMs !== undefined && signedAtMs < pickedUpAtMs
        ? pickedUpAtMs
        : signedAtMs;

    if (effectiveSignedMs !== undefined) signedCount++;
    else if (pickedUpAtMs !== undefined) pickedUpCount++;
    else pickupScheduledOnlyCount++;

    for (const [externalOrderId, parentExternalOrderId] of orderTargets.entries()) {
      logisticsRows.push({
        externalOrderId,
        ...(parentExternalOrderId ? { parentExternalOrderId } : {}),
        trackingNo: trackNo,
        ...(carrierCode ? { carrierCode } : {}),
        ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}),
        ...(effectiveSignedMs !== undefined ? { signedAtMs: effectiveSignedMs } : {}),
        ...(anomalyTypes.length > 0 ? { anomalyTypes } : {}),
      });
      if (anomalyTypes.length > 0) {
        anomalyItems.push({
          externalOrderId,
          trackingNo: trackNo,
          ...(carrierCode ? { carrierCode } : {}),
          anomalyTypes,
          ...(descParts.length > 0 ? { anomalyDesc: descParts.join("；").slice(0, 280) } : {}),
        });
      }
    }
  }

  return { logisticsRows, anomalyItems, pickupScheduledOnlyCount, pickedUpCount, signedCount, cancelledSkipped };
}

// ============================================================================
// 5. 地址库 /shopuser/tshopuser/getAfterSaleList + shopAddressPreCheck
// ============================================================================
export interface ParsedDoudianAddressEntry {
  id: string;
  userName: string;
  weaverNo?: string;
  mobile: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  isDefaultReturn: boolean;
  isSendDefault: boolean;
  afterSaleNote: string;
  canDeleteByPlatform: boolean;
}

export interface ParsedDoudianAddressBook {
  addAddressBlockedToday: boolean;
  normalAddressCount: number;
  addresses: ParsedDoudianAddressEntry[];
}

export function parseDoudianAddressListJson(payload: unknown): ParsedDoudianAddressBook {
  if (!isRecord(payload)) {
    return { addAddressBlockedToday: false, normalAddressCount: 0, addresses: [] };
  }
  const data = isRecord(payload.data) ? payload.data : payload;
  const rawList = Array.isArray(data.address_list)
    ? data.address_list
    : Array.isArray(data.list)
      ? data.list
      : [];
  const addresses: ParsedDoudianAddressEntry[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const id = asStr(item.id ?? item.address_id);
    const userName = asStr(item.user_name ?? item.contact_name);
    if (!id && !userName) continue;
    const preCheck = isRecord(item.operation_pre_check_info) ? item.operation_pre_check_info : {};
    const weaverNo = extractWeaverShortCode(userName);
    addresses.push({
      id,
      userName,
      ...(weaverNo ? { weaverNo } : {}),
      mobile: asStr(item.mobile ?? item.phone),
      province: asStr(item.province_name ?? item.province),
      city: asStr(item.city_name ?? item.city),
      district: asStr(item.town_name ?? item.district_name ?? item.district),
      detail: asStr(item.detail_address ?? item.detail),
      isDefaultReturn: asInt(item.is_default) === 1 || item.is_default === true,
      isSendDefault: asInt(item.is_send_default) === 1 || item.is_send_default === true,
      afterSaleNote: asStr(item.after_sale_note ?? item.remark),
      canDeleteByPlatform: preCheck.can_delete !== false && preCheck.allow_delete !== false,
    });
  }
  const addAddressBlockedToday = Boolean(data.add_address_block ?? payload.add_address_block);
  const normalAddressCount = asInt(data.normal_address_count ?? payload.normal_address_count ?? data.total ?? payload.total) ?? addresses.length;
  return { addAddressBlockedToday, normalAddressCount, addresses };
}

export function mergeDoudianAddressBookResponses(
  responses: ReadonlyArray<{ url: string; body: unknown }>,
): ParsedDoudianAddressBook {
  let addAddressBlockedToday = false;
  let normalAddressCount = 0;
  const byKey = new Map<string, ParsedDoudianAddressEntry>();

  for (const res of responses) {
    if (!res || !isRecord(res.body)) continue;
    const data = isRecord(res.body.data) ? res.body.data : res.body;
    if (Boolean(data.add_address_block ?? res.body.add_address_block)) {
      addAddressBlockedToday = true;
    }
    if (res.url.includes("shopAddressPreCheck")) continue;
    const parsed = parseDoudianAddressListJson(res.body);
    if (parsed.addAddressBlockedToday) addAddressBlockedToday = true;
    if (parsed.normalAddressCount > normalAddressCount) normalAddressCount = parsed.normalAddressCount;
    for (const addr of parsed.addresses) {
      const k = addr.id || `${addr.userName}|${addr.mobile}`;
      byKey.set(k, addr);
    }
  }

  const addresses = [...byKey.values()];
  if (addresses.length > normalAddressCount) normalAddressCount = addresses.length;
  return { addAddressBlockedToday, normalAddressCount, addresses };
}

/**
 * 基于原生 JSON 精确字段（is_default === 0 && is_send_default === 0）执行删址 3 重硬锁校验。
 */
export function evaluateJsonAddressDeleteLocks(input: {
  targetWeaverNo: string;
  inFlightPackageCount: number | null;
  book: ParsedDoudianAddressBook;
}): {
  safeToDelete: boolean;
  targetAddressId?: string;
  locks: Array<{ lockNo: 1 | 2 | 3; label: string; passed: boolean; detail: string }>;
} {
  const cleanNo = input.targetWeaverNo.trim().toUpperCase();
  const matches = input.book.addresses.filter(
    (a) =>
      cleanNo.length > 0 &&
      (a.weaverNo?.toUpperCase() === cleanNo ||
        extractWeaverShortCode(a.userName) === cleanNo ||
        matchesWeaverAddressOption(a.userName, input.targetWeaverNo.trim())),
  );
  const single = matches.length === 1 ? matches[0] : undefined;
  const known = typeof input.inFlightPackageCount === "number" && Number.isSafeInteger(input.inFlightPackageCount) && input.inFlightPackageCount >= 0;
  const lock1 = known && input.inFlightPackageCount === 0;
  const lock2 = Boolean(single) && !single!.isDefaultReturn && !single!.isSendDefault;
  const lock3 = matches.length === 1;

  const locks: Array<{ lockNo: 1 | 2 | 3; label: string; passed: boolean; detail: string }> = [
    {
      lockNo: 1,
      label: "锁 1 · 后台零在途抖店包裹",
      passed: lock1,
      detail: !known
        ? "⛔ 无法确认后台在途包裹数，按安全默认禁止删除"
        : lock1
          ? "✅ 后台核验全链路无在途抖店包裹"
          : `⛔ 仍有 ${input.inFlightPackageCount} 笔在途抖店包裹，严禁删址`,
    },
    {
      lockNo: 2,
      label: "锁 2 · JSON 精确核验非默认发/退货地址 (is_default===0 && is_send_default===0)",
      passed: lock2,
      detail: !single
        ? "等待锁 3 唯一命中目标记录后核验"
        : lock2
          ? "✅ is_default=0 且 is_send_default=0，确认非默认发/退货地址"
          : `⛔ 危险：地址 ${single.id} 为默认${single.isDefaultReturn ? "退货" : ""}${single.isSendDefault ? "发货" : ""}地址，严禁删除`,
    },
    {
      lockNo: 3,
      label: "锁 3 · 短码唯一命中 1 条地址记录",
      passed: lock3,
      detail: lock3
        ? `✅ 唯一命中 addressId=${single!.id}（${single!.userName}）`
        : matches.length === 0
          ? `未在地址库 JSON 中找到短码 ${cleanNo}`
          : `⛔ 危险：短码 ${cleanNo} 命中 ${matches.length} 条重复记录，禁止删除`,
    },
  ];
  return {
    safeToDelete: locks.every((l) => l.passed),
    ...(single ? { targetAddressId: single.id } : {}),
    locks,
  };
}

// ============================================================================
// 6. 运费账单 /api/sc/onlinedeliver/settlement/QuerySettlementList
// ============================================================================
export interface ParsedShippingBillResult {
  bills: DouyinShippingBillInputRow[];
  rawLineCount: number;
  duplicatesSkipped: number;
  cancelledRefundRowsSkipped?: number;
  errors: string[];
}

function parseSettlementTimestampMs(raw: unknown): number | undefined {
  const epoch = normalizeDoudianEpochMs(raw);
  if (epoch !== undefined) return epoch;
  if (typeof raw === "string") {
    const clean = raw.trim();
    if (!clean) return undefined;
    const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(clean) ? clean.replace(/\s+/, "T") : clean;
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

export function parseDoudianShippingBillJson(payload: unknown): ParsedShippingBillResult {
  if (!isRecord(payload)) return { bills: [], rawLineCount: 0, duplicatesSkipped: 0, cancelledRefundRowsSkipped: 0, errors: [] };
  const data = isRecord(payload.data) ? payload.data : payload;
  const list = Array.isArray(data.list) ? data.list : Array.isArray(payload.data) ? payload.data : [];
  const billsByTrack = new Map<string, Array<{ bill: DouyinShippingBillInputRow; sortTsMs?: number; orderIdx: number }>>();
  const seen = new Set<string>();
  const errors: string[] = [];
  let duplicatesSkipped = 0;
  let cancelledRefundRowsSkipped = 0;
  let orderIdx = 0;

  for (const row of list) {
    if (!isRecord(row)) continue;
    const ext = isRecord(row.extendMap) ? row.extendMap : undefined;
    const trackingNo = asStr(row.logisticsNo || row.trackNo || row.waybill_no || row.chargeNo || ext?.biz_no);
    if (!trackingNo) continue;

    const explicitYuan = asStr(row.settlementAmountYuan ?? row.settlementYuanAmount);
    const rawAmt = row.settlementAmount ?? row.amount ?? row.feeAmount;
    let amountFen: number | null = null;
    if (explicitYuan) {
      amountFen = parseYuanTextToFen(explicitYuan);
    } else if (typeof rawAmt === "string") {
      amountFen = parseYuanTextToFen(rawAmt);
    } else if (typeof rawAmt === "number" && Number.isFinite(rawAmt)) {
      const isExplicitFen =
        row.amountUnit === "fen" ||
        (row.amountUnit !== "yuan" &&
          (row.settlementAmountYuan !== undefined ||
            row.settlementYuanAmount !== undefined ||
            (row.chargeNo !== undefined && typeof row.settlementAmount === "number")));
      amountFen = Number.isInteger(rawAmt) && isExplicitFen ? rawAmt : Math.round(rawAmt * 100);
    }
    if (amountFen === null) {
      errors.push(`运单 ${trackingNo} 金额字段无效，无法解析运费`);
      continue;
    }

    const feeCategoryId = asStr(row.feeCategoryId ?? row.feeName);
    const rawBillId = asStr(row.id ?? row.billId);
    const ts = asStr(row.settlementTime ?? row.settleTime ?? row.bizTime ?? row.orderId);
    // F-04: Emit per-line un-aggregated bill items with each line's own stable billKey so Day 1 + Day 2 never double-count
    const billKey = rawBillId
      ? `${trackingNo}|id:${rawBillId}`
      : `${trackingNo}|${feeCategoryId}|${amountFen}|${ts}`;
    if (seen.has(billKey)) {
      duplicatesSkipped++;
      continue;
    }
    seen.add(billKey);

    if (amountFen < 0 && asStr(ext?.charge_node).includes("Order_Canceled")) {
      cancelledRefundRowsSkipped++;
      continue;
    }

    const sortTsMs = parseSettlementTimestampMs(
      row.settleTime ?? row.settlementTime ?? row.bizTime ?? row.billTime ?? row.createTime ?? row.gmtCreate,
    );
    const group = billsByTrack.get(trackingNo) ?? [];
    group.push({
      bill: {
        trackingNo,
        totalCostFen: amountFen,
        billKey,
      },
      sortTsMs,
      orderIdx: orderIdx++,
    });
    billsByTrack.set(trackingNo, group);
  }

  // Group and sort each trackingNo chronologically (earliest settleTime/bizTime first, positive before negative reversals on ties)
  const bills: DouyinShippingBillInputRow[] = [];
  for (const group of billsByTrack.values()) {
    group.sort((a, b) => {
      if (a.sortTsMs !== undefined && b.sortTsMs !== undefined && a.sortTsMs !== b.sortTsMs) {
        return a.sortTsMs - b.sortTsMs;
      }
      const aNeg = a.bill.totalCostFen < 0 ? 1 : 0;
      const bNeg = b.bill.totalCostFen < 0 ? 1 : 0;
      if (aNeg !== bNeg) return aNeg - bNeg;
      return a.orderIdx - b.orderIdx;
    });
    for (const item of group) {
      bills.push(item.bill);
    }
  }

  return { bills, rawLineCount: list.length, duplicatesSkipped, cancelledRefundRowsSkipped, errors };
}

// ============================================================================
// Multi-page response mergers & deduplicators (P0-1)
// ============================================================================

export function mergeDoudianProductResponses(
  responses: ReadonlyArray<{ url?: string; body: unknown }>,
): ParsedDoudianProduct[] {
  const byId = new Map<string, ParsedDoudianProduct>();
  for (const r of responses) {
    for (const p of parseDoudianProductListJson(r.body)) {
      const prev = byId.get(p.productId);
      if (!prev || (!prev.skuCode && p.skuCode)) byId.set(p.productId, p);
      else byId.set(p.productId, { ...prev, ...p, skuCode: p.skuCode || prev.skuCode });
    }
  }
  return [...byId.values()];
}

export function mergeDoudianOrderResponses(
  responses: ReadonlyArray<{ url?: string; body: unknown }>,
): ParsedOrderListResult {
  const byOrderId = new Map<string, DouyinOrderCsvRow>();
  const skuProductIds: Record<string, string> = {};
  let skippedMissingSkuCount = 0;
  let totalCount: number | undefined;
  for (const r of responses) {
    const parsed = parseDoudianOrderSearchListJson(r.body);
    if (parsed.totalCount !== undefined) {
      totalCount = totalCount === undefined ? parsed.totalCount : Math.max(totalCount, parsed.totalCount);
    }
    skippedMissingSkuCount += parsed.skippedMissingSkuCount;
    if (parsed.skuProductIds) {
      for (const [k, v] of Object.entries(parsed.skuProductIds)) {
        if (k && v) skuProductIds[k] = v;
      }
    }
    for (const row of parsed.rows) {
      if (!byOrderId.has(row.externalOrderId)) byOrderId.set(row.externalOrderId, row);
    }
  }
  return {
    rows: [...byOrderId.values()],
    ...(totalCount !== undefined ? { totalCount } : {}),
    skippedMissingSkuCount,
    skuProductIds,
  };
}

export function mergeDoudianAftersaleResponses(
  responses: ReadonlyArray<{ url?: string; body: unknown }>,
): ParsedAftersaleListResult {
  const byOrderId = new Map<string, ParsedAftersaleRow>();
  const closedOrderIds = new Set<string>();
  let skippedClosedCount = 0;
  let unrecognizedStatusCount = 0;
  let totalCount: number | undefined;
  for (const r of responses) {
    const parsed = parseDoudianAftersaleListJson(r.body);
    if (parsed.totalCount !== undefined) {
      totalCount = totalCount === undefined ? parsed.totalCount : Math.max(totalCount, parsed.totalCount);
    }
    skippedClosedCount += parsed.skippedClosedCount;
    unrecognizedStatusCount += parsed.unrecognizedStatusCount;
    for (const cid of parsed.closedOrderIds ?? []) closedOrderIds.add(cid);
    for (const row of parsed.rows) {
      const prev = byOrderId.get(row.externalOrderId);
      if (!prev || (prev.stage === "pending_review" && row.stage === "confirmed") || (prev.refundStatus === "refunding" && row.refundStatus === "refunded")) {
        byOrderId.set(row.externalOrderId, row);
      }
    }
  }
  for (const activeId of byOrderId.keys()) closedOrderIds.delete(activeId);
  return {
    rows: [...byOrderId.values()],
    ...(closedOrderIds.size > 0 ? { closedOrderIds: [...closedOrderIds] } : {}),
    skippedClosedCount,
    unrecognizedStatusCount,
    ...(totalCount !== undefined ? { totalCount } : {}),
  };
}

export function mergeDoudianParcelResponses(
  responses: ReadonlyArray<{ url?: string; body: unknown }>,
): ParsedParcelCenterResult {
  const byKey = new Map<string, ParsedParcelLogisticsRow>();
  const anomalyByKey = new Map<string, ParsedParcelCenterResult["anomalyItems"][number]>();
  let cancelledSkipped = 0;
  for (const r of responses) {
    const parsed = parseDoudianParcelCenterJson(r.body);
    cancelledSkipped += parsed.cancelledSkipped ?? 0;
    for (const row of parsed.logisticsRows) {
      const key = `${row.externalOrderId}|${row.trackingNo}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, row);
      } else {
        const mergedAnoms = [...new Set([...(prev.anomalyTypes ?? []), ...(row.anomalyTypes ?? [])])];
        byKey.set(key, {
          ...prev,
          ...row,
          pickedUpAtMs: row.pickedUpAtMs ?? prev.pickedUpAtMs,
          signedAtMs: row.signedAtMs ?? prev.signedAtMs,
          ...(mergedAnoms.length > 0 ? { anomalyTypes: mergedAnoms } : {}),
        });
      }
    }
    for (const anom of parsed.anomalyItems) {
      const key = `${anom.externalOrderId}|${anom.trackingNo}`;
      const prev = anomalyByKey.get(key);
      if (!prev) {
        anomalyByKey.set(key, anom);
      } else {
        anomalyByKey.set(key, {
          ...prev,
          ...anom,
          anomalyTypes: [...new Set([...prev.anomalyTypes, ...anom.anomalyTypes])],
        });
      }
    }
  }
  const logisticsRows = [...byKey.values()];
  // Count distinct parcels by trackingNo so multi-order merged packages aren't double-counted
  const parcelStateByTrack = new Map<string, "signed" | "picked_up" | "pickup_scheduled">();
  for (const row of logisticsRows) {
    const key = row.trackingNo ?? row.externalOrderId;
    const curState = row.signedAtMs !== undefined ? "signed" : row.pickedUpAtMs !== undefined ? "picked_up" : "pickup_scheduled";
    const prev = parcelStateByTrack.get(key);
    const rank = { pickup_scheduled: 0, picked_up: 1, signed: 2 };
    if (!prev || rank[curState] > rank[prev]) parcelStateByTrack.set(key, curState);
  }
  let pickupScheduledOnlyCount = 0;
  let pickedUpCount = 0;
  let signedCount = 0;
  for (const st of parcelStateByTrack.values()) {
    if (st === "signed") signedCount++;
    else if (st === "picked_up") pickedUpCount++;
    else pickupScheduledOnlyCount++;
  }
  return {
    logisticsRows,
    anomalyItems: [...anomalyByKey.values()],
    pickupScheduledOnlyCount,
    pickedUpCount,
    signedCount,
    cancelledSkipped,
  };
}

export function mergeDoudianShippingBillResponses(
  responses: ReadonlyArray<{ url?: string; body: unknown }>,
): ParsedShippingBillResult {
  const combinedRawLines: unknown[] = [];
  for (const r of responses) {
    if (!r || !isRecord(r.body)) continue;
    const data = isRecord(r.body.data) ? r.body.data : r.body;
    const list = Array.isArray(data.list) ? data.list : Array.isArray(r.body.data) ? r.body.data : [];
    for (const item of list) combinedRawLines.push(item);
  }
  return parseDoudianShippingBillJson({ data: { list: combinedRawLines } });
}
