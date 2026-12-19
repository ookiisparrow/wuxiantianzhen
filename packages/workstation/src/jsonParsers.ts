import {
  CANCELLED_DOUDIAN_TRACK_STATUSES,
  classifyDoudianAftersaleStage,
  classifyDoudianOrderStatus,
  extractActiveParcelAnomalies,
  extractDoudianOrderTags,
  extractSkuCodeFromOrderRowText,
  extractWeaverShortCode,
  hasActiveDoudianItemAftersale,
  isClosedDoudianChildSkuItem,
  matchesWeaverAddressOption,
  normalizeCarrierCode,
  normalizeCstBillTimeText,
  normalizeProvinceName,
  parseDoudianExternalOrderId,
  parseYuanTextToFen,
  type DouyinLogisticsCsvRow,
  type DouyinOrderCsvRow,
  type DouyinRefundCsvRow,
  type DouyinShippingBillInputRow,
  type ParsedClosedRefundEntry,
} from "@wxtz/shared";
import { asInt, asStr, isRecord } from "./fsUtils.ts";

export function normalizeDoudianEpochMs(raw: unknown): number | undefined {
  const n = asInt(raw);
  if (n === undefined || n <= 0) return undefined;
  const ms = n < 1e12 ? n * 1000 : n;
  return ms >= Date.UTC(2020, 0, 1) ? ms : undefined;
}

function isPresentRaw(v: unknown): boolean {
  return v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");
}

function parseStrictPositiveInt(raw: unknown, defaultWhenAbsent: number): number | null {
  if (!isPresentRaw(raw)) return defaultWhenAbsent;
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  if (typeof raw === "string") {
    const clean = raw.trim();
    if (!/^\d+$/.test(clean)) return null;
    const n = Number.parseInt(clean, 10);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  return null;
}

function parseStrictNonNegInt(raw: unknown, defaultWhenAbsent: number | null): number | null {
  if (!isPresentRaw(raw)) return defaultWhenAbsent;
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  if (typeof raw === "string") {
    const clean = raw.trim();
    if (!/^\d+$/.test(clean)) return null;
    const n = Number.parseInt(clean, 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function parseStrictOptionalMoneyFen(raw: unknown, assumeFenIfInt = true): number | null {
  if (!isPresentRaw(raw)) return 0;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    if (assumeFenIfInt && !Number.isSafeInteger(raw)) return null;
    return assumeFenIfInt ? raw : Math.round(raw * 100);
  }
  if (typeof raw === "string") {
    const clean = raw.trim();
    if (assumeFenIfInt && /^\d+$/.test(clean)) {
      const n = Number.parseInt(clean, 10);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    const fen = parseYuanTextToFen(clean);
    return fen !== null && fen >= 0 ? fen : null;
  }
  return null;
}

function extractPayloadList(payload: unknown, ...dataKeys: string[]): unknown[] {
  if (!isRecord(payload)) return [];
  const data = isRecord(payload.data) ? payload.data : payload;
  for (const k of dataKeys) if (Array.isArray(data[k])) return data[k] as unknown[];
  return Array.isArray(payload.data) ? payload.data : [];
}

// ============================================================================
// 1. 商品列表 /product/tproduct/list & SKU 预览 /product/tproduct/previewOnline
// ============================================================================
export interface ParsedDoudianProductSku { skuId: string; code?: string; stockNum: number; priceFen?: number; specText?: string; }
export interface ParsedDoudianProduct {
  productId: string; title: string; skuCode: string; img?: string;
  marketPriceFen: number; discountPriceFen: number; stockNum: number;
  presellType: number; deliveryDelayDay: number;
  firstCid?: string; secondCid?: string; thirdCid?: string; leafCid?: string;
  checkStatus: number; status: number; skus?: ParsedDoudianProductSku[];
}
export interface ParsedDoudianSkuPreviewItem {
  skuId: string; code: string; stockNum: number; stepStockNum: number;
  lockStockNum: number; skuType: number; specDetailIds: number[]; priceFen: number; skuStatus?: boolean;
}
export interface ParsedDoudianSkuPreview {
  productId: string; reqToken: string; skuLockInfos: Record<string, unknown>; skus: ParsedDoudianSkuPreviewItem[];
}

export function parseDoudianProductListJson(payload: unknown): ParsedDoudianProduct[] {
  const out: ParsedDoudianProduct[] = [];
  for (const item of extractPayloadList(payload, "list")) {
    if (!isRecord(item)) continue;
    const productId = asStr(item.product_id ?? item.id);
    if (!productId) continue;
    const stockNum = parseStrictNonNegInt(item.stock_num ?? item.stock, 0);
    const marketPriceFen = parseStrictOptionalMoneyFen(item.market_price, true);
    const discountPriceFen = parseStrictOptionalMoneyFen(item.discount_price ?? item.price, true);
    if (stockNum === null || marketPriceFen === null || discountPriceFen === null) continue;
    const title = asStr(item.name ?? item.title);
    const rawSkus = Array.isArray(item.skus) ? item.skus : Array.isArray(item.spec_prices) ? item.spec_prices : [];
    const skus: ParsedDoudianProductSku[] = [];
    let invalidSkuField = false;
    for (const s of rawSkus) {
      if (!isRecord(s)) continue;
      const skuId = asStr(s.id ?? s.sku_id);
      if (!skuId) continue;
      const skuStockNum = parseStrictNonNegInt(s.stock_num ?? s.stock, 0);
      const rawSkuPrice = s.price ?? s.discount_price;
      const parsedSkuPriceFen = parseStrictOptionalMoneyFen(rawSkuPrice, true);
      if (skuStockNum === null || parsedSkuPriceFen === null) {
        invalidSkuField = true;
        break;
      }
      const code = asStr(s.code ?? s.out_sku_id ?? s.merchant_sku_code);
      const priceFen = isPresentRaw(rawSkuPrice) ? parsedSkuPriceFen : undefined;
      const specText = Array.isArray(s.sell_properties)
        ? s.sell_properties.map((p) => (isRecord(p) ? asStr(p.value_name ?? p.name) : "")).filter(Boolean).join("/") : "";
      skus.push({ skuId, ...(code ? { code } : {}), stockNum: skuStockNum, ...(priceFen !== undefined ? { priceFen } : {}), ...(specText ? { specText } : {}) });
    }
    if (invalidSkuField) continue;
    const skuCode = asStr(item.out_product_id) || asStr(item.merchant_sku_code) || asStr(item.outer_product_id) || asStr(item.sku_code) ||
      (skus.length === 1 ? (skus[0]?.code ?? "") : "") || extractSkuCodeFromOrderRowText(title);
    const leafCid = asStr(item.leaf_cid ?? item.fourth_cid ?? item.third_cid);
    out.push({
      productId, title, skuCode,
      ...(asStr(item.img) ? { img: asStr(item.img) } : {}),
      marketPriceFen,
      discountPriceFen,
      stockNum,
      presellType: asInt(item.presell_type) ?? 0,
      deliveryDelayDay: asInt(item.delivery_delay_day) ?? 0,
      ...(asStr(item.first_cid) ? { firstCid: asStr(item.first_cid) } : {}),
      ...(asStr(item.second_cid) ? { secondCid: asStr(item.second_cid) } : {}),
      ...(asStr(item.third_cid) ? { thirdCid: asStr(item.third_cid) } : {}),
      ...(leafCid ? { leafCid } : {}),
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
  const rawSkus = Array.isArray(data.spec_prices) ? data.spec_prices : Array.isArray(data.skus) ? data.skus : [];
  if (!productId && !reqToken && rawSkus.length === 0) return null;
  const skus: ParsedDoudianSkuPreviewItem[] = [];
  for (const s of rawSkus) {
    if (!isRecord(s)) continue;
    const skuId = asStr(s.id ?? s.sku_id);
    if (!skuId) continue;
    const stockNum = parseStrictNonNegInt(s.stock_num ?? s.stock, null);
    const stepStockNum = parseStrictNonNegInt(s.step_stock_num, 0);
    const lockStockNum = parseStrictNonNegInt(s.lock_stock_num, 0);
    const priceFen = parseStrictOptionalMoneyFen(s.price ?? s.discount_price, true);
    if (stockNum === null || stepStockNum === null || lockStockNum === null || priceFen === null) return null;
    skus.push({
      skuId,
      code: asStr(s.code ?? s.out_sku_id ?? s.merchant_sku_code),
      stockNum,
      stepStockNum,
      lockStockNum,
      skuType: asInt(s.sku_type) ?? 0,
      specDetailIds: Array.isArray(s.spec_detail_ids) ? s.spec_detail_ids.map(asInt).filter((n): n is number => n !== undefined) : [],
      priceFen,
      ...(typeof s.sku_status === "boolean" ? { skuStatus: s.sku_status } : {}),
    });
  }
  return { productId, reqToken, skuLockInfos, skus };
}

// ============================================================================
// 2. 订单列表 /api/order/searchlist
// ============================================================================
export interface ParsedOrderListResult {
  rows: DouyinOrderCsvRow[];
  totalCount?: number;
  skippedMissingSkuCount: number;
  missingSkuOrderIds?: string[];
  skippedMissingChildIdCount?: number;
  missingChildIdOrderIds?: string[];
  skippedInvalidFieldCount?: number;
  invalidFieldOrderIds?: string[];
  skippedNonPendingStatusCount?: number;
  nonPendingStatusSamples?: string[];
  allNonPendingExport?: boolean;
  warnings?: string[];
  skuProductIds?: Record<string, string>;
}

function extractPostAddrPart(addr: unknown, key: "province" | "city"): string {
  if (!isRecord(addr)) return "";
  const v = addr[key];
  return typeof v === "string" ? v.trim() : isRecord(v) ? asStr(v.name ?? v.text) : "";
}

function extractCustomNote(item: Record<string, unknown>, buyerWords: string, greetWords = ""): string | undefined {
  const parts: string[] = [];
  if (buyerWords) parts.push(buyerWords);
  if (greetWords) parts.push(`贺卡:${greetWords}`);
  const custom = item.sku_customization_info;
  if (typeof custom === "string" && custom.trim()) parts.push(`定制:${custom.trim()}`);
  else if (Array.isArray(custom)) {
    for (const c of custom) {
      const t = typeof c === "string" ? c.trim() : isRecord(c) ? asStr(c.value ?? c.text ?? c.content ?? c.name) : "";
      if (t) parts.push(t);
    }
  } else if (isRecord(custom)) {
    const t = asStr(custom.text ?? custom.content ?? custom.value);
    if (t) parts.push(t);
  }
  const fi = item.find_product_info ?? item.deposit_find_product;
  const ft = typeof fi === "string" ? fi.trim() : isRecord(fi) ? asStr(fi.text ?? fi.desc ?? fi.content) : "";
  if (ft) parts.push(ft);
  return parts.length > 0 ? parts.join(" | ") : undefined;
}

function extractTagTexts(raw: unknown): string[] {
  if (typeof raw === "string") return raw.trim() ? [raw.trim()] : [];
  if (Array.isArray(raw)) {
    return raw.flatMap((t) => {
      if (typeof t === "string") return t.trim() ? [t.trim()] : [];
      if (!isRecord(t)) return [];
      const out: string[] = [];
      const text = asStr(t.text ?? t.tag_desc ?? t.desc ?? t.name ?? t.tag_name ?? t.label);
      if (text) out.push(text);
      const code = asStr(t.key ?? t.type ?? t.code);
      if (code) {
        if (code === "urge_deliver") out.push("催发货");
        else if (!text || !text.includes(code)) out.push(code);
      }
      return out;
    });
  }
  if (isRecord(raw)) {
    const out: string[] = [];
    const text = asStr(raw.tag_desc ?? raw.text ?? raw.desc ?? raw.name ?? raw.tag_name ?? raw.label);
    if (text) out.push(text);
    const code = asStr(raw.key ?? raw.type ?? raw.code);
    if (code) {
      if (code === "urge_deliver") out.push("催发货");
      else if (!text || !text.includes(code)) out.push(code);
    }
    return out;
  }
  return [];
}

function hasTruthyTransferInfo(v: unknown, depth = 0): boolean {
  if (!v || depth > 4) return false;
  if (v === true) return true;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "number") return Number.isFinite(v) && v !== 0;
  if (Array.isArray(v)) return v.some((x) => hasTruthyTransferInfo(x, depth + 1));
  if (isRecord(v)) return Object.values(v).some((x) => hasTruthyTransferInfo(x, depth + 1));
  return false;
}

function extractOrderSaleMode(
  order: Record<string, unknown>,
  item: Record<string, unknown>,
  tagTexts: readonly string[],
): "presale" | "spot" | undefined {
  for (const raw of [item.sale_mode, order.sale_mode]) {
    const s = asStr(raw).toLowerCase();
    if (s === "presale" || s === "presell" || /预售/.test(s)) return "presale";
    if (s === "spot" || /现货/.test(s)) return "spot";
  }
  for (const raw of [item.presell_type, item.pre_sale_type, order.presell_type, order.pre_sale_type]) {
    const n = asInt(raw);
    if (n !== undefined) return n > 0 ? "presale" : "spot";
  }
  for (const raw of [item.is_presell, item.is_presale, order.is_presell, order.is_presale]) {
    if (typeof raw === "boolean") return raw ? "presale" : "spot";
    const n = asInt(raw);
    if (n === 0 || n === 1) return n === 1 ? "presale" : "spot";
  }
  for (const raw of [item.presell_info, item.pre_sale_info, order.presell_info, order.pre_sale_info]) {
    if (hasTruthyTransferInfo(raw)) return "presale";
  }
  const textCandidates = [
    ...tagTexts,
    asStr(item.delivery_type), asStr(order.delivery_type),
    asStr(item.delivery_type_desc), asStr(order.delivery_type_desc),
    asStr(item.order_type_desc), asStr(order.order_type_desc),
    ...extractTagTexts(item.delivery_tag), ...extractTagTexts(order.delivery_tag),
  ].filter(Boolean);
  if (textCandidates.some((t) => /预售|presale|presell/i.test(t))) return "presale";
  if (textCandidates.some((t) => /现货|\bspot\b/i.test(t))) return "spot";
  return undefined;
}

export function parseDoudianOrderSearchListJson(payload: unknown): ParsedOrderListResult {
  if (!isRecord(payload)) return { rows: [], skippedMissingSkuCount: 0 };
  const totalCount = asInt(payload.total ?? (isRecord(payload.data) ? payload.data.total : undefined));
  const rows: DouyinOrderCsvRow[] = [];
  const skuProductIds: Record<string, string> = {};
  let skippedMissingSkuCount = 0;
  const missingSkuOrderIds: string[] = [];
  let skippedMissingChildIdCount = 0;
  const missingChildIdOrderIds: string[] = [];
  let skippedInvalidFieldCount = 0;
  const invalidFieldOrderIds: string[] = [];
  let skippedNonPendingStatusCount = 0;
  const nonPendingStatusSamples: string[] = [];

  for (const order of extractPayloadList(payload, "list")) {
    if (!isRecord(order)) continue;
    const shopOrderId = asStr(order.shop_order_id ?? order.order_id);
    if (!shopOrderId) continue;
    const osi = isRecord(order.order_status_info) ? order.order_status_info : undefined;
    const orderStatusCode = asInt(order.order_status);
    const orderStatusText = asStr(osi?.order_status_text ?? order.order_status_text ?? osi?.status_text);
    const statusDecision = classifyDoudianOrderStatus(orderStatusCode, orderStatusText);
    if (statusDecision === "closed") continue;
    if (statusDecision === "non_pending") {
      skippedNonPendingStatusCount++;
      const sample = orderStatusText || (orderStatusCode !== undefined ? `order_status=${orderStatusCode}` : "unknown");
      if (nonPendingStatusSamples.length < 5 && !nonPendingStatusSamples.includes(sample)) nonPendingStatusSamples.push(sample);
      continue;
    }

    const receiver = isRecord(order.receiver_info) ? order.receiver_info : {};
    const rawTransfer = order.transfer_receiver_info ?? receiver.transfer_receiver_info;
    const transfer = isRecord(order.transfer_receiver_info)
      ? order.transfer_receiver_info
      : isRecord(receiver.transfer_receiver_info)
        ? receiver.transfer_receiver_info
        : undefined;
    const hasTransferReceiver = hasTruthyTransferInfo(order.transfer_receiver_info) || hasTruthyTransferInfo(receiver.transfer_receiver_info);
    const rawProv = extractPostAddrPart(transfer?.post_addr, "province") || asStr(transfer?.province) ||
      extractPostAddrPart(receiver.post_addr, "province") || asStr(receiver.province);
    const province = rawProv ? (/(?:省|市|自治区)$/.test(rawProv) ? rawProv : normalizeProvinceName(rawProv)) : "";
    const city = extractPostAddrPart(transfer?.post_addr, "city") || asStr(transfer?.city) ||
      extractPostAddrPart(receiver.post_addr, "city") || asStr(receiver.city) || province;
    const maskedName = asStr(receiver.post_receiver ?? receiver.receiver_name) || `买家_${shopOrderId.slice(-6)}*`;
    const maskedPhone = asStr(receiver.post_tel ?? receiver.receiver_tel);
    const buyerWords = asStr(order.buyer_words), greetWords = asStr(order.greet_words);
    const orderDeadline = normalizeDoudianEpochMs(
      order.exp_ship_time ?? order.promise_ship_time ?? order.latest_ship_time ??
      osi?.dead_line_time ?? osi?.dead_line_time_v3 ?? osi?.early_promise_deadline_time,
    );
    const rawOrderRiskTags = [
      order.shop_order_tag, order.address_tag, receiver.shop_modify_address_tag_info,
      receiver.double_address_tag, order.order_tag_list, rawTransfer && typeof rawTransfer === "string" ? rawTransfer : undefined,
    ].flatMap(extractTagTexts);
    const orderRiskTags = [
      ...new Set([
        ...rawOrderRiskTags,
        ...extractDoudianOrderTags(rawOrderRiskTags.join(" ")),
        ...(hasTransferReceiver ? ["已改地址"] : []),
      ]),
    ];
    const parsedTotalPayFen = parseStrictOptionalMoneyFen(order.pay_amount, true);
    const items = Array.isArray(order.product_item) ? order.product_item.filter(isRecord)
      : Array.isArray(order.sku_order_list) ? order.sku_order_list.filter(isRecord) : [order];

    if (items.length > 1) {
      const activeItems = items.filter((it) => !isClosedDoudianChildSkuItem(it));
      const seenChildIds = new Set<string>();
      let invalidChildId = false;
      for (const it of activeItems) {
        const rawChildId = asStr(it.item_order_id ?? it.sku_order_id ?? it.sub_order_id ?? it.order_id);
        if (!rawChildId || rawChildId === shopOrderId || seenChildIds.has(rawChildId)) {
          invalidChildId = true;
          break;
        }
        seenChildIds.add(rawChildId);
      }
      if (invalidChildId) {
        skippedMissingChildIdCount++;
        missingChildIdOrderIds.push(shopOrderId);
        continue;
      }
    }

    const activeItemNums = new Map<Record<string, unknown>, { qty: number; itemPayFen: number; comboAmtFen: number; hasItemPay: boolean; hasComboAmt: boolean }>();
    let hasInvalidField = parsedTotalPayFen === null;
    if (!hasInvalidField) {
      for (const it of items) {
        if (isClosedDoudianChildSkuItem(it)) continue;
        const qty = parseStrictPositiveInt(it.combo_num ?? it.item_num ?? it.qty, 1);
        const hasItemPay = isPresentRaw(it.pay_amount);
        const itemPayFen = parseStrictOptionalMoneyFen(it.pay_amount, true);
        const hasComboAmt = isPresentRaw(it.combo_amount);
        const comboAmtFen = parseStrictOptionalMoneyFen(it.combo_amount, true);
        if (qty === null || itemPayFen === null || comboAmtFen === null) {
          hasInvalidField = true;
          break;
        }
        activeItemNums.set(it, { qty, itemPayFen, comboAmtFen, hasItemPay, hasComboAmt });
      }
    }
    if (hasInvalidField) {
      skippedInvalidFieldCount++;
      invalidFieldOrderIds.push(shopOrderId);
      continue;
    }
    const totalPayFen = parsedTotalPayFen!;

    const itemSkuCodes = new Map<Record<string, unknown>, string>();
    let parentMissingSku = false;
    for (const it of items) {
      if (isClosedDoudianChildSkuItem(it)) continue;
      const propSku = Array.isArray(it.properties)
        ? (it.properties.find((p) => isRecord(p) && asStr(p.key ?? p.name) === "merchant_sku_code") as Record<string, unknown> | undefined)
        : undefined;
      const propSkuVal = propSku ? asStr(propSku.value ?? propSku.text ?? propSku.content).replace(/^(?:商家编码|SKU编码|货号)[：:\s]*/i, "").trim() : "";
      const skuCode = asStr(it.merchant_sku_code) || asStr(it.code) || asStr(it.out_sku_id) || asStr(it.out_product_id) ||
        propSkuVal || extractSkuCodeFromOrderRowText(asStr(it.product_name ?? it.name ?? it.title));
      if (!skuCode) { parentMissingSku = true; break; }
      itemSkuCodes.set(it, skuCode);
    }
    if (parentMissingSku) {
      skippedMissingSkuCount++;
      missingSkuOrderIds.push(shopOrderId);
      continue;
    }

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx]!;
      if (isClosedDoudianChildSkuItem(it)) continue;
      const skuCode = itemSkuCodes.get(it)!;

      const itemPid = asStr(it.product_id ?? it.product_id_str);
      if (itemPid) skuProductIds[skuCode.trim().toUpperCase()] = itemPid;
      const rawChildId = asStr(it.item_order_id ?? it.sku_order_id ?? it.sub_order_id ?? it.order_id);
      const itemOrderId = items.length === 1 ? (rawChildId || shopOrderId) : rawChildId;
      const parsedNums = activeItemNums.get(it)!;
      const qty = parsedNums.qty;
      const paidFen =
        parsedNums.hasItemPay ? parsedNums.itemPayFen
          : items.length === 1 && totalPayFen > 0 ? totalPayFen
            : parsedNums.hasComboAmt ? parsedNums.comboAmtFen * qty
              : items.length === 1 ? totalPayFen : Math.round(totalPayFen / items.length);
      const ssi = isRecord(it.sku_order_status_info) ? it.sku_order_status_info : undefined;
      const deadline = orderDeadline ?? normalizeDoudianEpochMs(ssi?.dead_line_time ?? ssi?.dead_line_time_v3 ?? ssi?.early_promise_deadline_time);
      const buyerNote = extractCustomNote(it, buyerWords, greetWords);
      const rawItemTags = extractTagTexts(it.tags);
      const riskTags = [...new Set([...orderRiskTags, ...rawItemTags, ...extractDoudianOrderTags(rawItemTags.join(" "))])];
      const saleMode = extractOrderSaleMode(order, it, [...rawOrderRiskTags, ...rawItemTags]);

      const hasActiveAs = hasActiveDoudianItemAftersale(it) || (items.length === 1 && hasActiveDoudianItemAftersale(order));

      rows.push({
        externalOrderId: itemOrderId,
        ...(itemOrderId !== shopOrderId ? { parentExternalOrderId: shopOrderId } : {}),
        ...(items.length > 1 ? { parentTotalSkuCount: items.length } : {}),
        ...(hasActiveAs ? { aftersaleHoldStage: "pending_review" as const } : {}),
        skuCode, qty, paidFen,
        province: province || "待核对",
        city: city || "待核对",
        maskedName, maskedPhone,
        ...(deadline !== undefined ? { promisedShipDeadlineAt: deadline } : {}),
        ...(saleMode ? { saleMode } : {}),
        ...(buyerNote ? { buyerNote } : {}),
        ...(riskTags.length > 0 ? { doudianRiskTags: riskTags } : {}),
      });
    }
  }
  const allNonPendingExport = rows.length === 0 && skippedNonPendingStatusCount > 0;
  const warnings: string[] = [];
  if (skippedNonPendingStatusCount > 0) {
    const sampleText = nonPendingStatusSamples.join("/") || "未知状态";
    warnings.push(
      allNonPendingExport
        ? `订单接口全部 ${skippedNonPendingStatusCount} 条均为非待发货状态（${sampleText}），疑似抖店筛选参数漂移，已按 Fail-Closed 拦截`
        : `订单接口已按待发货白名单跳过 ${skippedNonPendingStatusCount} 条非待发货订单（${sampleText}）`,
    );
  }
  return {
    rows,
    ...(totalCount !== undefined ? { totalCount } : {}),
    skippedMissingSkuCount,
    ...(missingSkuOrderIds.length > 0 ? { missingSkuOrderIds } : {}),
    ...(skippedMissingChildIdCount > 0 ? { skippedMissingChildIdCount, missingChildIdOrderIds } : {}),
    ...(skippedInvalidFieldCount > 0 ? { skippedInvalidFieldCount, invalidFieldOrderIds } : {}),
    ...(skippedNonPendingStatusCount > 0 ? { skippedNonPendingStatusCount, nonPendingStatusSamples, ...(allNonPendingExport ? { allNonPendingExport: true } : {}), warnings } : {}),
    skuProductIds,
  };
}

// ============================================================================
// 3. 售后列表 /after_sale/pc/list
// ============================================================================
export interface ParsedAftersaleRow extends DouyinRefundCsvRow { parentExternalOrderId?: string; }
export interface ParsedAftersaleListResult {
  rows: ParsedAftersaleRow[];
  closedOrderIds?: string[];
  closedEntries?: ParsedClosedRefundEntry[];
  skippedClosedCount: number;
  unrecognizedStatusCount: number;
  totalCount?: number;
}

const shouldReplaceAftersale = (prev: ParsedAftersaleRow | undefined, next: ParsedAftersaleRow): boolean =>
  !prev || (prev.stage === "pending_review" && next.stage === "confirmed") || (prev.refundStatus === "refunding" && next.refundStatus === "refunded");

export function parseDoudianAftersaleListJson(payload: unknown): ParsedAftersaleListResult {
  if (!isRecord(payload)) return { rows: [], skippedClosedCount: 0, unrecognizedStatusCount: 0 };
  const data = isRecord(payload.data) ? payload.data : payload;
  const totalCount = asInt(data.total ?? data.count ?? payload.total ?? payload.count);
  const byOrder = new Map<string, ParsedAftersaleRow>();
  const closedEntries: Array<{ id: string; parentId?: string }> = [];
  let skippedClosedCount = 0, unrecognizedStatusCount = 0;

  for (const raw of extractPayloadList(payload, "items", "list")) {
    if (!isRecord(raw)) continue;
    const asInfo = isRecord(raw.after_sale_info) ? raw.after_sale_info : raw;
    const ordInfo = isRecord(raw.order_info) ? raw.order_info : raw;
    const skuOrd = isRecord(raw.sku_order_info) ? raw.sku_order_info : undefined;
    const parentShopOrderId = asStr(ordInfo.shop_order_id) || asStr(asInfo.shop_order_id) || asStr(raw.shop_order_id);
    const asRelatedId = asStr(asInfo.related_id);
    const relatedSkuIds = [...new Set(
      (Array.isArray(ordInfo.related_order_info) ? ordInfo.related_order_info.filter(isRecord) : [])
        .map((ro) => asStr(ro.sku_order_id ?? ro.order_id)).filter(Boolean),
    )];
    const directChildId = asStr(skuOrd?.sku_order_id ?? skuOrd?.order_id) ||
      (asRelatedId && asRelatedId !== parentShopOrderId ? asRelatedId : "") ||
      asStr(ordInfo.sku_order_id) || asStr(ordInfo.sub_order_id) || asStr(asInfo.sku_order_id) ||
      asStr(asInfo.sub_order_id) || asStr(raw.sku_order_id) || asStr(raw.sub_order_id);
    const fallbackId = asRelatedId || asStr(ordInfo.order_id) || asStr(asInfo.order_id) || asStr(raw.order_id) || parentShopOrderId;
    const targetIds = directChildId ? [directChildId] : relatedSkuIds.length > 0 ? relatedSkuIds : fallbackId ? [fallbackId] : [];
    if (targetIds.length === 0) continue;

    const tag = isRecord(asInfo.after_sale_status_tag) ? asInfo.after_sale_status_tag : undefined;
    const statusText = asStr(tag?.text ?? asInfo.after_sale_status_desc ?? asInfo.status_desc ?? asInfo.status_text ?? asInfo.aftersale_status_text);
    const statusCode = asInt(asInfo.after_sale_status ?? asInfo.status);
    const directStatus = asStr(asInfo.refund_status).toLowerCase();
    const tp = isRecord(raw.text_part) ? raw.text_part : undefined;
    const reason = asStr(tp?.reason_text ?? asInfo.reason ?? asInfo.reason_text ?? asInfo.refund_reason);
    const returnTrackingNo = asStr(asInfo.return_logistics_code ?? asInfo.return_track_no ?? asInfo.return_tracking_no ?? asInfo.logistics_code);

    let classified = classifyDoudianAftersaleStage(statusCode, statusText);
    if (classified.kind === "unknown") {
      if (directStatus === "closed") classified = { kind: "closed" };
      else if (directStatus === "refunded") classified = { kind: "active", refundStatus: "refunded", stage: "confirmed" };
      else if (directStatus === "refunding") classified = { kind: "active", refundStatus: "refunding", stage: "confirmed" };
    }

    if (classified.kind === "closed") {
      skippedClosedCount++;
      for (const id of targetIds) {
        const parsedId = parseDoudianExternalOrderId(id, parentShopOrderId);
        const effectiveParent = parentShopOrderId || (parsedId.kind === "synthetic_slot" ? parsedId.parentId : "");
        closedEntries.push({ id, ...(effectiveParent && effectiveParent !== id ? { parentId: effectiveParent } : {}) });
      }
      continue;
    }
    if (classified.kind === "unknown") { unrecognizedStatusCount++; continue; }

    for (const externalOrderId of targetIds) {
      const parsedId = parseDoudianExternalOrderId(externalOrderId, parentShopOrderId);
      const effectiveParent = parentShopOrderId || (parsedId.kind === "synthetic_slot" ? parsedId.parentId : "");
      const candidate: ParsedAftersaleRow = {
        externalOrderId,
        ...(effectiveParent && effectiveParent !== externalOrderId ? { parentExternalOrderId: effectiveParent } : {}),
        refundStatus: classified.refundStatus,
        stage: classified.stage,
        ...(returnTrackingNo ? { returnTrackingNo } : {}),
        ...(reason ? { reason } : {}),
      };
      if (shouldReplaceAftersale(byOrder.get(externalOrderId), candidate)) byOrder.set(externalOrderId, candidate);
    }
  }
  const activeDirectIds = new Set<string>();
  const activeAllIds = new Set<string>();
  for (const row of byOrder.values()) {
    activeDirectIds.add(row.externalOrderId);
    activeAllIds.add(row.externalOrderId);
    if (row.parentExternalOrderId) activeAllIds.add(row.parentExternalOrderId);
  }
  const closedOrderIds = new Set<string>();
  const closedEntryByKey = new Map<string, ParsedClosedRefundEntry>();
  for (const entry of closedEntries) {
    if (entry.parentId) {
      if (activeDirectIds.has(entry.id) || activeDirectIds.has(entry.parentId)) continue;
    } else if (activeAllIds.has(entry.id)) {
      continue;
    }
    closedOrderIds.add(entry.id);
    const key = `${entry.id}::${entry.parentId ?? ""}`;
    if (!closedEntryByKey.has(key)) {
      closedEntryByKey.set(key, { externalOrderId: entry.id, ...(entry.parentId ? { parentExternalOrderId: entry.parentId } : {}) });
    }
  }
  const finalClosedEntries = [...closedEntryByKey.values()];
  return {
    rows: [...byOrder.values()],
    ...(closedOrderIds.size > 0 ? { closedOrderIds: [...closedOrderIds] } : {}),
    ...(finalClosedEntries.length > 0 ? { closedEntries: finalClosedEntries } : {}),
    skippedClosedCount, unrecognizedStatusCount,
    ...(totalCount !== undefined ? { totalCount } : {}),
  };
}

// ============================================================================
// 4. 包裹中心 /shopuser/power/getPackageList
// ============================================================================
export interface ParsedParcelLogisticsRow extends DouyinLogisticsCsvRow { parentExternalOrderId?: string; }
export interface ParsedParcelCenterResult {
  logisticsRows: ParsedParcelLogisticsRow[];
  anomalyItems: Array<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo: string; carrierCode?: string; anomalyTypes: string[]; anomalyDesc?: string }>;
  pickupScheduledOnlyCount: number; pickedUpCount: number; signedCount: number; cancelledSkipped?: number;
  cancelledTrackingNos?: string[];
}

const PARCEL_EXCEPTION_LABELS: Readonly<Record<string, string>> = {
  GOT_PRE_TIMEOUT: "即将揽收超时", COLLECT_PRE_TIMEOUT: "即将揽收超时", GOT_TIMEOUT: "揽收超时", COLLECT_TIMEOUT: "揽收超时",
  DELIVERY_PRE_TIMEOUT: "即将发运超时", SHIP_PRE_TIMEOUT: "即将发运超时", DELIVERY_TIMEOUT: "发运超时",
  TRANSIT_TIMEOUT: "滞留", STAY_TIMEOUT: "滞留", COLLECT_FAIL: "揽收失败", GOT_FAIL: "揽收失败",
  SIGN_EXCEPTION: "派送异常", DISPATCH_EXCEPTION: "派送异常", DELIVER_EXCEPTION: "派送异常",
  REJECT: "拒收", BUYER_REJECT: "拒收", LOST: "丢件", DAMAGE: "破损", DAMAGED: "破损", FAKE_DELIVERY: "虚假发货",
};
const RESOLVED_EX_RE = /已完结|已处理|已忽略|已解决|已关闭|resolved|handled|processed|closed|ignored/i;

function isCancelledParcel(pkg: Record<string, unknown>, pkgState: number | undefined): boolean {
  if (pkgState === 8) return true;
  const ots = asStr(pkg.online_send_track_status ?? pkg.onlineSendTrackStatus).toLowerCase();
  if (ots && CANCELLED_DOUDIAN_TRACK_STATUSES.has(ots)) return true;
  return /取消|作废/.test(asStr(pkg.packageStateDesc ?? pkg.stateDesc));
}

function isResolvedEx(ex: Record<string, unknown>): boolean {
  return asInt(ex.dealState) === 2 || asInt(ex.exceptionStatus) === 2 ||
    [ex.statusDesc, ex.handleStatusDesc, ex.stateDesc, ex.dealState, ex.exceptionStatus, ex.exceptionDesc, ex.detail, ex.reason, ex.desc].some((v) => RESOLVED_EX_RE.test(asStr(v)));
}

export function parseDoudianParcelCenterJson(payload: unknown): ParsedParcelCenterResult {
  const logisticsRows: ParsedParcelLogisticsRow[] = [];
  const anomalyItems: ParsedParcelCenterResult["anomalyItems"] = [];
  const cancelledTrackingSet = new Set<string>();
  let pickupScheduledOnlyCount = 0, pickedUpCount = 0, signedCount = 0, cancelledSkipped = 0;

  for (const pkg of extractPayloadList(payload, "list")) {
    if (!isRecord(pkg)) continue;
    const pkgState = asInt(pkg.packageState);
    const trackNo = asStr(pkg.trackNo ?? pkg.trackingNo ?? pkg.logistics_no);
    if (isCancelledParcel(pkg, pkgState)) {
      cancelledSkipped++;
      if (trackNo) cancelledTrackingSet.add(trackNo);
      continue;
    }
    if (!trackNo) continue;

    const carrierCode = normalizeCarrierCode(asStr(pkg.express) || asStr(pkg.expressName));
    const pickedUpAtMs = normalizeDoudianEpochMs(pkg.collectTime);
    const signedAtMs = normalizeDoudianEpochMs(pkg.signTime ?? pkg.signedTime) ??
      (pkgState === 3 || pkgState === 4 || /已签收/.test(asStr(pkg.packageStateDesc ?? pkg.stateDesc))
        ? normalizeDoudianEpochMs(pkg.updateTime ?? pkg.deliveryTime) : undefined);

    const activeAnomalies = new Set<string>();
    const descParts: string[] = [];
    for (const ex of Array.isArray(pkg.exceptionList) ? pkg.exceptionList : []) {
      if (typeof ex === "string") {
        for (const a of extractActiveParcelAnomalies(ex)) activeAnomalies.add(a);
      } else if (isRecord(ex) && !isResolvedEx(ex)) {
        const subRaw = asStr(ex.exceptionSubType ?? ex.exceptionType);
        const name = asStr(ex.exceptionName ?? ex.name ?? ex.typeName ?? ex.desc) || (subRaw ? (PARCEL_EXCEPTION_LABELS[subRaw.toUpperCase()] ?? "") : "");
        const detail = asStr(ex.exceptionDesc ?? ex.detail), reason = asStr(ex.reason);
        for (const a of extractActiveParcelAnomalies(name || detail || subRaw, [detail, reason].filter(Boolean).join(" "))) activeAnomalies.add(a);
        const descText = [detail, reason && reason !== detail ? reason : ""].filter(Boolean).join("：");
        if (descText) descParts.push(descText);
      }
    }
    const anomalyTypes = [...activeAnomalies];

    const rawOrders = Array.isArray(pkg.orderList) ? pkg.orderList
      : (pkg.skuOrderId || pkg.sku_order_id || pkg.subOrderId || pkg.sub_order_id || pkg.orderId ? [pkg] : []);
    const orderTargets = new Map<string, string | undefined>();
    const recordTarget = (extId: string, parentId?: string) => {
      if (!extId) return;
      const cp = parentId && parentId !== extId ? parentId : undefined;
      if (!orderTargets.has(extId) || (!orderTargets.get(extId) && cp)) orderTargets.set(extId, cp);
    };
    for (const o of rawOrders) {
      if (typeof o === "string" || typeof o === "number") { recordTarget(asStr(o)); continue; }
      if (!isRecord(o)) continue;
      const parentId = asStr(o.shop_order_id ?? o.shopOrderId ?? o.parentOrderId ?? o.parent_order_id);
      const nested = [o.skuOrderInfoList, o.sku_order_info_list, o.skuOrderList, o.sku_order_list, o.subOrderList, o.sub_order_list].find(Array.isArray) as unknown[] | undefined;
      if (nested && nested.length > 0) {
        for (const ch of nested) {
          const chId = typeof ch === "string" || typeof ch === "number" ? asStr(ch)
            : isRecord(ch) ? asStr(ch.sku_order_id ?? ch.skuOrderId ?? ch.sub_order_id ?? ch.subOrderId ?? ch.order_id ?? ch.orderId) : "";
          if (chId) recordTarget(chId, parentId || asStr(o.orderId ?? o.order_id));
        }
      } else {
        const oid = asStr(o.sku_order_id ?? o.skuOrderId ?? o.sub_order_id ?? o.subOrderId ?? o.order_id ?? o.orderId) || parentId;
        if (oid) recordTarget(oid, parentId);
      }
    }

    const effectiveSignedMs = signedAtMs !== undefined && pickedUpAtMs !== undefined && signedAtMs < pickedUpAtMs ? pickedUpAtMs : signedAtMs;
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
          ...(parentExternalOrderId ? { parentExternalOrderId } : {}),
          trackingNo: trackNo, ...(carrierCode ? { carrierCode } : {}), anomalyTypes,
          ...(descParts.length > 0 ? { anomalyDesc: descParts.join("；").slice(0, 280) } : {}),
        });
      }
    }
  }
  return {
    logisticsRows, anomalyItems, pickupScheduledOnlyCount, pickedUpCount, signedCount, cancelledSkipped,
    ...(cancelledTrackingSet.size > 0 ? { cancelledTrackingNos: [...cancelledTrackingSet] } : {}),
  };
}

// ============================================================================
// 5. 地址库 /shopuser/tshopuser/getAfterSaleList + shopAddressPreCheck
// ============================================================================
export interface ParsedDoudianAddressEntry {
  id: string; userName: string; weaverNo?: string; mobile: string;
  province: string; city: string; district: string; detail: string;
  isDefaultReturn: boolean; isSendDefault: boolean; afterSaleNote: string; canDeleteByPlatform: boolean;
}
export interface ParsedDoudianAddressBook {
  addAddressBlockedToday: boolean; normalAddressCount: number; normalAddressCountKnown?: boolean; addresses: ParsedDoudianAddressEntry[];
}

export function parseDoudianAddressListJson(payload: unknown): ParsedDoudianAddressBook {
  if (!isRecord(payload)) return { addAddressBlockedToday: false, normalAddressCount: 0, normalAddressCountKnown: false, addresses: [] };
  const data = isRecord(payload.data) ? payload.data : payload;
  const addresses: ParsedDoudianAddressEntry[] = [];
  const isExplicitZero = (v: unknown): boolean => v === 0 || v === false || (typeof v === "string" && v.trim() === "0");
  const isExplicitFalse = (v: unknown): boolean => v === false || v === 0 || (typeof v === "string" && (v.trim() === "0" || v.trim().toLowerCase() === "false"));
  const isExplicitTruthyFlag = (v: unknown): boolean => v === true || v === 1 || (typeof v === "string" && (v.trim() === "1" || v.trim().toLowerCase() === "true"));
  for (const item of extractPayloadList(payload, "address_list", "list")) {
    if (!isRecord(item)) continue;
    const id = asStr(item.id ?? item.address_id), userName = asStr(item.user_name ?? item.contact_name);
    if (!id && !userName) continue;
    const pre = isRecord(item.operation_pre_check_info) ? item.operation_pre_check_info : null;
    const weaverNo = extractWeaverShortCode(userName);
    addresses.push({
      id, userName, ...(weaverNo ? { weaverNo } : {}),
      mobile: asStr(item.mobile ?? item.phone),
      province: asStr(item.province_name ?? item.province),
      city: asStr(item.city_name ?? item.city),
      district: asStr(item.town_name ?? item.district_name ?? item.district),
      detail: asStr(item.detail_address ?? item.detail),
      isDefaultReturn: !isExplicitZero(item.is_default),
      isSendDefault: !isExplicitZero(item.is_send_default),
      afterSaleNote: asStr(item.after_sale_note ?? item.remark),
      canDeleteByPlatform: pre !== null && (isExplicitTruthyFlag(pre.can_delete) || isExplicitTruthyFlag(pre.allow_delete)) && !isExplicitFalse(pre.can_delete) && !isExplicitFalse(pre.allow_delete),
    });
  }
  const parsedNormalCount = asInt(data.normal_address_count ?? payload.normal_address_count ?? data.total ?? payload.total);
  const normalAddressCountKnown = parsedNormalCount !== undefined && parsedNormalCount >= 0;
  return {
    addAddressBlockedToday: Boolean(data.add_address_block ?? payload.add_address_block),
    normalAddressCount: normalAddressCountKnown ? parsedNormalCount : addresses.length,
    normalAddressCountKnown,
    addresses,
  };
}

export function mergeDoudianAddressBookResponses(responses: ReadonlyArray<{ url: string; body: unknown }>): ParsedDoudianAddressBook {
  let addAddressBlockedToday = false, normalAddressCount = 0;
  let sawListResponse = false, allCountsKnown = true;
  const byKey = new Map<string, ParsedDoudianAddressEntry>();
  for (const res of responses) {
    if (!res || !isRecord(res.body)) continue;
    const data = isRecord(res.body.data) ? res.body.data : res.body;
    if (Boolean(data.add_address_block ?? res.body.add_address_block)) addAddressBlockedToday = true;
    if (res.url.includes("shopAddressPreCheck")) continue;
    sawListResponse = true;
    const parsed = parseDoudianAddressListJson(res.body);
    if (parsed.normalAddressCountKnown === false) allCountsKnown = false;
    if (parsed.addAddressBlockedToday) addAddressBlockedToday = true;
    if (parsed.normalAddressCount > normalAddressCount) normalAddressCount = parsed.normalAddressCount;
    for (const addr of parsed.addresses) byKey.set(addr.id || `${addr.userName}|${addr.mobile}`, addr);
  }
  const addresses = [...byKey.values()];
  return {
    addAddressBlockedToday,
    normalAddressCount: Math.max(normalAddressCount, addresses.length),
    normalAddressCountKnown: sawListResponse && allCountsKnown,
    addresses,
  };
}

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
    (a) => cleanNo.length > 0 && (a.weaverNo?.toUpperCase() === cleanNo || extractWeaverShortCode(a.userName) === cleanNo || matchesWeaverAddressOption(a.userName, input.targetWeaverNo.trim())),
  );
  const countUnknown = input.book.normalAddressCountKnown === false;
  const bookIncomplete = countUnknown || input.book.normalAddressCount > input.book.addresses.length;
  const single = matches.length === 1 ? matches[0] : undefined;
  const known = typeof input.inFlightPackageCount === "number" && Number.isSafeInteger(input.inFlightPackageCount) && input.inFlightPackageCount >= 0;
  const lock1 = known && input.inFlightPackageCount === 0;
  const lock2 = Boolean(single) && !single!.isDefaultReturn && !single!.isSendDefault && single!.canDeleteByPlatform;
  const lock3 = !bookIncomplete && matches.length === 1;
  const locks: Array<{ lockNo: 1 | 2 | 3; label: string; passed: boolean; detail: string }> = [
    {
      lockNo: 1, label: "锁 1 · 后台零在途抖店包裹", passed: lock1,
      detail: !known ? "⛔ 无法确认后台在途包裹数，按安全默认禁止删除" : lock1 ? "✅ 后台核验全链路无在途抖店包裹" : `⛔ 仍有 ${input.inFlightPackageCount} 笔在途抖店包裹，严禁删址`,
    },
    {
      lockNo: 2, label: "锁 2 · JSON 精确核验非默认发/退货地址且平台允许删除 (is_default===0 && is_send_default===0 && can_delete)", passed: lock2,
      detail: !single ? "等待锁 3 唯一命中目标记录后核验" : lock2 ? "✅ is_default=0、is_send_default=0 且平台预检允许删除"
        : !single.canDeleteByPlatform ? `⛔ 危险：抖店平台预检未放行或缺少 operation_pre_check_info.can_delete 显式许可，禁止删除地址 ${single.id}`
        : `⛔ 危险：地址 ${single.id} 为默认${single.isDefaultReturn ? "退货" : ""}${single.isSendDefault ? "发货" : ""}地址，严禁删除`,
    },
    {
      lockNo: 3, label: "锁 3 · 短码唯一命中 1 条地址记录", passed: lock3,
      detail: countUnknown
        ? `⛔ 地址簿缺少 normal_address_count/total 总数元数据，无法确认分页完整性，按 Fail-Closed 禁止删除`
        : bookIncomplete
          ? `⛔ 地址簿分页采集不完整（已抓 ${input.book.addresses.length} / 总计 ${input.book.normalAddressCount} 条），无法确认无重复地址，禁止删除`
          : lock3 ? `✅ 唯一命中 addressId=${single!.id}（${single!.userName}）` : matches.length === 0 ? `未在地址库 JSON 中找到短码 ${cleanNo}` : `⛔ 危险：短码 ${cleanNo} 命中 ${matches.length} 条重复记录，禁止删除`,
    },
  ];
  return { safeToDelete: locks.every((l) => l.passed), ...(single ? { targetAddressId: single.id } : {}), locks };
}

// ============================================================================
// 6. 运费账单 /api/sc/onlinedeliver/settlement/QuerySettlementList
// ============================================================================
export interface ParsedShippingBillResult {
  bills: DouyinShippingBillInputRow[]; rawLineCount: number;
  duplicatesSkipped: number; cancelledRefundRowsSkipped?: number; errors: string[];
}

function parseSettlementTsMs(raw: unknown): number | undefined {
  const epoch = normalizeDoudianEpochMs(raw);
  if (epoch !== undefined) return epoch;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const s = raw.trim();
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s) ? s.replace(/\s+/, "T") : s);
  return Number.isFinite(ms) ? ms : undefined;
}

export function parseDoudianShippingBillJson(payload: unknown): ParsedShippingBillResult {
  const list = extractPayloadList(payload, "list");
  if (list.length === 0) return { bills: [], rawLineCount: 0, duplicatesSkipped: 0, cancelledRefundRowsSkipped: 0, errors: [] };
  const billsByTrack = new Map<string, Array<{ bill: DouyinShippingBillInputRow; sortTsMs?: number; orderIdx: number }>>();
  const seenIds = new Set<string>();
  const fallbackOccByBase = new Map<string, number>();
  const errors: string[] = [];
  let duplicatesSkipped = 0, cancelledRefundRowsSkipped = 0, orderIdx = 0;

  for (const row of list) {
    if (!isRecord(row)) continue;
    const ext = isRecord(row.extendMap) ? row.extendMap : undefined;
    const trackingNo = asStr(row.logisticsNo || row.trackNo || row.waybill_no || row.chargeNo || ext?.biz_no);
    if (!trackingNo) continue;

    const explicitYuan = asStr(row.settlementAmountYuan ?? row.settlementYuanAmount);
    const rawAmt = row.settlementAmount ?? row.amount ?? row.feeAmount;
    const rawUnit = row.amountUnit === undefined || row.amountUnit === null || String(row.amountUnit).trim() === ""
      ? undefined
      : String(row.amountUnit).trim().toLowerCase();
    if (rawUnit !== undefined && rawUnit !== "fen" && rawUnit !== "yuan") {
      errors.push(`运单 ${trackingNo} 包含非法金额单位：${rawUnit}`);
      continue;
    }

    const parseExplicitFen = (v: unknown): number | null => {
      if (typeof v === "number") return Number.isSafeInteger(v) ? v : null;
      if (typeof v === "string") {
        const clean = v.trim();
        if (!/^-?\d+$/.test(clean)) return null;
        const parsedInt = Number.parseInt(clean, 10);
        return Number.isSafeInteger(parsedInt) ? parsedInt : null;
      }
      return null;
    };

    let amountFen: number | null = null;
    if (explicitYuan) {
      const yuanFen = parseYuanTextToFen(explicitYuan);
      if (yuanFen === null) {
        errors.push(`运单 ${trackingNo} 金额字段无效，无法解析运费`);
        continue;
      }
      if (rawUnit === "fen" && rawAmt !== undefined && rawAmt !== null) {
        const rawFen = parseExplicitFen(rawAmt);
        if (rawFen === null || rawFen !== yuanFen) {
          errors.push(`运单 ${trackingNo} 分/元金额字段冲突：settlementAmount=${String(rawAmt)} 与 settlementAmountYuan=${explicitYuan} 不一致`);
          continue;
        }
      }
      amountFen = yuanFen;
    } else if (rawUnit === "fen") {
      amountFen = parseExplicitFen(rawAmt);
    } else if (rawUnit === "yuan") {
      if (typeof rawAmt === "number" && Number.isFinite(rawAmt)) {
        amountFen = parseYuanTextToFen(String(rawAmt));
      } else if (typeof rawAmt === "string") {
        amountFen = parseYuanTextToFen(rawAmt.trim());
      }
    } else {
      if (typeof rawAmt === "string") {
        const clean = rawAmt.trim();
        if (/^-?\d+\.\d+$/.test(clean)) {
          amountFen = parseYuanTextToFen(clean);
        } else if (/^-?\d+$/.test(clean)) {
          errors.push(`运单 ${trackingNo} 金额字段缺少显式单位（amountUnit 或 settlementAmountYuan），拒绝猜测整数金额：${String(rawAmt)}`);
          continue;
        }
      } else if (typeof rawAmt === "number" && Number.isFinite(rawAmt)) {
        errors.push(`运单 ${trackingNo} 金额字段缺少显式单位（amountUnit 或 settlementAmountYuan），拒绝猜测整数金额：${String(rawAmt)}`);
        continue;
      }
    }
    if (amountFen === null) { errors.push(`运单 ${trackingNo} 金额字段无效，无法解析运费`); continue; }

    const rawBillId = asStr(row.id ?? row.billId);
    let billKey: string;
    if (rawBillId) {
      billKey = `${trackingNo}|id:${rawBillId}`;
      if (seenIds.has(billKey)) { duplicatesSkipped++; continue; }
      seenIds.add(billKey);
    } else {
      const rawTime = row.settlementTime ?? row.settleTime ?? row.bizTime ?? row.billTime ?? row.orderId;
      const normBillTime = normalizeCstBillTimeText(typeof rawTime === "number" ? rawTime : asStr(rawTime));
      const baseKey = `${trackingNo}|${asStr(row.feeCategoryId ?? row.feeName)}|${amountFen}|${normBillTime}`;
      const occ = (fallbackOccByBase.get(baseKey) ?? 0) + 1;
      fallbackOccByBase.set(baseKey, occ);
      billKey = occ > 1 ? `${baseKey}#${occ}` : baseKey;
    }

    const sortTsMs = parseSettlementTsMs(row.settleTime ?? row.settlementTime ?? row.bizTime ?? row.billTime ?? row.createTime ?? row.gmtCreate);
    const group = billsByTrack.get(trackingNo) ?? [];
    group.push({ bill: { trackingNo, totalCostFen: amountFen, billKey }, sortTsMs, orderIdx: orderIdx++ });
    billsByTrack.set(trackingNo, group);
  }

  const bills: DouyinShippingBillInputRow[] = [];
  for (const group of billsByTrack.values()) {
    group.sort((a, b) =>
      (a.sortTsMs !== undefined && b.sortTsMs !== undefined && a.sortTsMs !== b.sortTsMs ? a.sortTsMs - b.sortTsMs : 0) ||
      ((a.bill.totalCostFen < 0 ? 1 : 0) - (b.bill.totalCostFen < 0 ? 1 : 0)) ||
      a.orderIdx - b.orderIdx,
    );
    for (const item of group) bills.push(item.bill);
  }
  return { bills, rawLineCount: list.length, duplicatesSkipped, cancelledRefundRowsSkipped, errors };
}

// ============================================================================
// Multi-page response mergers
// ============================================================================
export function mergeDoudianProductResponses(responses: ReadonlyArray<{ url?: string; body: unknown }>): ParsedDoudianProduct[] {
  const byId = new Map<string, ParsedDoudianProduct>();
  for (const r of responses) {
    for (const p of parseDoudianProductListJson(r.body)) {
      const prev = byId.get(p.productId);
      byId.set(p.productId, !prev || (!prev.skuCode && p.skuCode) ? p : { ...prev, ...p, skuCode: p.skuCode || prev.skuCode });
    }
  }
  return [...byId.values()];
}

export function mergeDoudianOrderResponses(responses: ReadonlyArray<{ url?: string; body: unknown }>): ParsedOrderListResult {
  const byOrderId = new Map<string, DouyinOrderCsvRow>();
  const skuProductIds: Record<string, string> = {};
  const missingSkuOrderIdSet = new Set<string>();
  const missingChildIdOrderIdSet = new Set<string>();
  const invalidFieldOrderIdSet = new Set<string>();
  const nonPendingSampleSet = new Set<string>();
  let skippedMissingSkuCount = 0, skippedMissingChildIdCount = 0, skippedInvalidFieldCount = 0, skippedNonPendingStatusCount = 0, totalCount: number | undefined;
  for (const r of responses) {
    const p = parseDoudianOrderSearchListJson(r.body);
    if (p.totalCount !== undefined) totalCount = totalCount === undefined ? p.totalCount : Math.max(totalCount, p.totalCount);
    skippedMissingSkuCount += p.skippedMissingSkuCount;
    for (const oid of p.missingSkuOrderIds ?? []) if (oid) missingSkuOrderIdSet.add(oid);
    skippedMissingChildIdCount += p.skippedMissingChildIdCount ?? 0;
    for (const oid of p.missingChildIdOrderIds ?? []) if (oid) missingChildIdOrderIdSet.add(oid);
    skippedInvalidFieldCount += p.skippedInvalidFieldCount ?? 0;
    for (const oid of p.invalidFieldOrderIds ?? []) if (oid) invalidFieldOrderIdSet.add(oid);
    skippedNonPendingStatusCount += p.skippedNonPendingStatusCount ?? 0;
    for (const s of p.nonPendingStatusSamples ?? []) if (s && nonPendingSampleSet.size < 5) nonPendingSampleSet.add(s);
    for (const [k, v] of Object.entries(p.skuProductIds ?? {})) if (k && v) skuProductIds[k] = v;
    for (const row of p.rows) byOrderId.set(row.externalOrderId, row);
  }
  const missingSkuOrderIds = [...missingSkuOrderIdSet];
  const missingChildIdOrderIds = [...missingChildIdOrderIdSet];
  const invalidFieldOrderIds = [...invalidFieldOrderIdSet];
  const nonPendingStatusSamples = [...nonPendingSampleSet];
  const poisonParentSet = new Set([...missingSkuOrderIdSet, ...missingChildIdOrderIdSet, ...invalidFieldOrderIdSet]);
  const rows = [...byOrderId.values()].filter((r) => !poisonParentSet.has(r.externalOrderId) && !(r.parentExternalOrderId && poisonParentSet.has(r.parentExternalOrderId)));
  const allNonPendingExport = rows.length === 0 && skippedNonPendingStatusCount > 0;
  const warnings: string[] = [];
  if (skippedNonPendingStatusCount > 0) {
    const sampleText = nonPendingStatusSamples.join("/") || "未知状态";
    warnings.push(
      allNonPendingExport
        ? `订单接口全部 ${skippedNonPendingStatusCount} 条均为非待发货状态（${sampleText}），疑似抖店筛选参数漂移，已按 Fail-Closed 拦截`
        : `订单接口已按待发货白名单跳过 ${skippedNonPendingStatusCount} 条非待发货订单（${sampleText}）`,
    );
  }
  return {
    rows,
    ...(totalCount !== undefined ? { totalCount } : {}),
    skippedMissingSkuCount,
    ...(missingSkuOrderIds.length > 0 ? { missingSkuOrderIds } : {}),
    ...(skippedMissingChildIdCount > 0 ? { skippedMissingChildIdCount, missingChildIdOrderIds } : {}),
    ...(skippedInvalidFieldCount > 0 ? { skippedInvalidFieldCount, invalidFieldOrderIds } : {}),
    ...(skippedNonPendingStatusCount > 0 ? { skippedNonPendingStatusCount, nonPendingStatusSamples, ...(allNonPendingExport ? { allNonPendingExport: true } : {}), warnings } : {}),
    skuProductIds,
  };
}

export function mergeDoudianAftersaleResponses(responses: ReadonlyArray<{ url?: string; body: unknown }>): ParsedAftersaleListResult {
  const byOrderId = new Map<string, ParsedAftersaleRow>();
  const closedEntryByKey = new Map<string, ParsedClosedRefundEntry>();
  let skippedClosedCount = 0, unrecognizedStatusCount = 0, totalCount: number | undefined;
  for (const r of responses) {
    const p = parseDoudianAftersaleListJson(r.body);
    if (p.totalCount !== undefined) totalCount = totalCount === undefined ? p.totalCount : Math.max(totalCount, p.totalCount);
    skippedClosedCount += p.skippedClosedCount;
    unrecognizedStatusCount += p.unrecognizedStatusCount;
    for (const ce of p.closedEntries ?? []) {
      const key = `${ce.externalOrderId}::${ce.parentExternalOrderId ?? ""}`;
      if (!closedEntryByKey.has(key)) closedEntryByKey.set(key, ce);
    }
    for (const cid of p.closedOrderIds ?? []) {
      const hasRich = [...closedEntryByKey.values()].some((e) => e.externalOrderId === cid);
      if (!hasRich) closedEntryByKey.set(`${cid}::`, { externalOrderId: cid });
    }
    for (const row of p.rows) if (shouldReplaceAftersale(byOrderId.get(row.externalOrderId), row)) byOrderId.set(row.externalOrderId, row);
  }
  const activeDirectIds = new Set<string>();
  const activeAllIds = new Set<string>();
  for (const row of byOrderId.values()) {
    activeDirectIds.add(row.externalOrderId);
    activeAllIds.add(row.externalOrderId);
    if (row.parentExternalOrderId) activeAllIds.add(row.parentExternalOrderId);
  }
  const closedOrderIds = new Set<string>();
  const finalClosedEntries: ParsedClosedRefundEntry[] = [];
  for (const entry of closedEntryByKey.values()) {
    if (entry.parentExternalOrderId) {
      if (activeDirectIds.has(entry.externalOrderId) || activeDirectIds.has(entry.parentExternalOrderId)) continue;
    } else if (activeAllIds.has(entry.externalOrderId)) {
      continue;
    }
    closedOrderIds.add(entry.externalOrderId);
    finalClosedEntries.push(entry);
  }
  return {
    rows: [...byOrderId.values()],
    ...(closedOrderIds.size > 0 ? { closedOrderIds: [...closedOrderIds] } : {}),
    ...(finalClosedEntries.length > 0 ? { closedEntries: finalClosedEntries } : {}),
    skippedClosedCount, unrecognizedStatusCount,
    ...(totalCount !== undefined ? { totalCount } : {}),
  };
}

export function mergeDoudianParcelResponses(responses: ReadonlyArray<{ url?: string; body: unknown }>): ParsedParcelCenterResult {
  const byKey = new Map<string, ParsedParcelLogisticsRow>();
  const anomalyByKey = new Map<string, ParsedParcelCenterResult["anomalyItems"][number]>();
  const cancelledTrackSet = new Set<string>();
  let cancelledSkipped = 0;
  for (const r of responses) {
    const p = parseDoudianParcelCenterJson(r.body);
    cancelledSkipped += p.cancelledSkipped ?? 0;
    for (const ct of p.cancelledTrackingNos ?? []) cancelledTrackSet.add(ct);
    for (const row of p.logisticsRows) {
      const key = `${row.externalOrderId}|${row.trackingNo}`;
      const prev = byKey.get(key);
      if (!prev) { byKey.set(key, row); continue; }
      const mergedAnoms = [...new Set([...(prev.anomalyTypes ?? []), ...(row.anomalyTypes ?? [])])];
      const mergedPickedUp = prev.pickedUpAtMs !== undefined && row.pickedUpAtMs !== undefined
        ? Math.min(prev.pickedUpAtMs, row.pickedUpAtMs)
        : (row.pickedUpAtMs ?? prev.pickedUpAtMs);
      const rawSigned = prev.signedAtMs !== undefined && row.signedAtMs !== undefined
        ? Math.max(prev.signedAtMs, row.signedAtMs)
        : (row.signedAtMs ?? prev.signedAtMs);
      const mergedSigned = rawSigned !== undefined && mergedPickedUp !== undefined && rawSigned < mergedPickedUp
        ? mergedPickedUp
        : rawSigned;
      byKey.set(key, {
        ...prev, ...row, pickedUpAtMs: mergedPickedUp, signedAtMs: mergedSigned,
        ...(mergedAnoms.length > 0 ? { anomalyTypes: mergedAnoms } : {}),
      });
    }
    for (const anom of p.anomalyItems) {
      const key = `${anom.externalOrderId}|${anom.trackingNo}`;
      const prev = anomalyByKey.get(key);
      anomalyByKey.set(key, prev ? {
        ...prev, ...anom,
        ...(anom.parentExternalOrderId || prev.parentExternalOrderId ? { parentExternalOrderId: anom.parentExternalOrderId ?? prev.parentExternalOrderId } : {}),
        anomalyTypes: [...new Set([...prev.anomalyTypes, ...anom.anomalyTypes])],
      } : anom);
    }
  }
  const logisticsRows = [...byKey.values()];
  const rank = { pickup_scheduled: 0, picked_up: 1, signed: 2 } as const;
  const stateByTrack = new Map<string, keyof typeof rank>();
  for (const row of logisticsRows) {
    const key = row.trackingNo ?? row.externalOrderId;
    const st: keyof typeof rank = row.signedAtMs !== undefined ? "signed" : row.pickedUpAtMs !== undefined ? "picked_up" : "pickup_scheduled";
    const prev = stateByTrack.get(key);
    if (!prev || rank[st] > rank[prev]) stateByTrack.set(key, st);
  }
  let pickupScheduledOnlyCount = 0, pickedUpCount = 0, signedCount = 0;
  for (const st of stateByTrack.values()) {
    if (st === "signed") signedCount++;
    else if (st === "picked_up") pickedUpCount++;
    else pickupScheduledOnlyCount++;
  }
  for (const row of logisticsRows) {
    if (row.trackingNo) cancelledTrackSet.delete(row.trackingNo);
  }
  return {
    logisticsRows, anomalyItems: [...anomalyByKey.values()], pickupScheduledOnlyCount, pickedUpCount, signedCount, cancelledSkipped,
    ...(cancelledTrackSet.size > 0 ? { cancelledTrackingNos: [...cancelledTrackSet] } : {}),
  };
}

export function mergeDoudianShippingBillResponses(responses: ReadonlyArray<{ url?: string; body: unknown }>): ParsedShippingBillResult {
  const combined: unknown[] = [];
  for (const r of responses) combined.push(...extractPayloadList(r?.body, "list"));
  return parseDoudianShippingBillJson({ data: { list: combined } });
}
