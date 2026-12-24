import {
  DOUDIAN_API_ENDPOINTS,
  DOUDIAN_ORIGIN,
  evaluatePageCaptureOverflow,
  resolveRefundFulfillmentCard,
  type DoudianDeltaProbeSnapshot,
  type EnvStage,
  type OrderFulfillmentCard,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type StockSyncResult,
  type StockSyncTarget,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { BrowserLockToken } from "../browserSession.ts";
import { chunkShippingBillsByTrackingNo } from "../csvHotFolder.ts";
import { commitDouyinBatchToCloud, evaluateStockSyncNeed } from "../domainHelpers.ts";
import { toStockWriteOutcome } from "../ego/bookingOutcome.ts";
import type { EgoBrowserTransport, PassiveCaptureResult } from "../egoDriver.ts";
import { chunkArray, errMsg, isRecord } from "../fsUtils.ts";
import {
  mergeDoudianAddressBookResponses,
  mergeDoudianAftersaleResponses,
  mergeDoudianOrderResponses,
  mergeDoudianParcelResponses,
  mergeDoudianProductResponses,
  mergeDoudianShippingBillResponses,
  parseDoudianPreviewOnlineJson,
  type ParsedDoudianProduct,
  type ParsedDoudianSkuPreview,
} from "../jsonParsers.ts";
import { rethrowIfDoudianRiskError } from "../rules/doudianRiskRules.ts";
import type { SyncCursorsState } from "../stateStore.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import {
  batchLookupFulfillmentCards,
  isActiveHighRiskMakingCard,
} from "./cdpDispatchWaveOps.ts";
import {
  assertCaptureHealthy,
  assertMatchedJson,
  type CaptureEndpointFn,
  type ReadonlyAuditSummary,
  type WorkstationCloudClient,
} from "./cdpDriverTypes.ts";
import {
  extractFailedLogisticsImportIds,
  reconcileWalAfterParcelsImport,
  type WalReshipCancelPickupFn,
} from "./dispatchWalReconciler.ts";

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

function sameCategoryCounts(a?: Record<string, number>, b?: Record<string, number>): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length === 0 && keysB.length === 0) return true;
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a![k] === b![k]);
}

function isFirstPageUrl(url: string): boolean {
  try {
    const parsed = new URL(url, DOUDIAN_ORIGIN);
    const page = parsed.searchParams.get("page") ?? parsed.searchParams.get("page_no") ?? parsed.searchParams.get("pageNo");
    return page === "1" || page === "0";
  } catch {
    return /[?&](?:page|page_no|pageNo)=[01](?:&|$)/.test(url);
  }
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

export async function runReadonlySixPageSweepOp(deps: {
  transport: EgoBrowserTransport;
  getLocators: () => DoudianLocatorsConfig;
  getShouldAbort: () => (() => boolean) | undefined;
  captureEndpoint: CaptureEndpointFn;
  rememberSkuProductIds: (map?: Record<string, string>) => Promise<void>;
}): Promise<ReadonlyAuditSummary> {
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
  if (deps.transport.captureMultiplexedSweep) {
    const s = await deps.transport.captureMultiplexedSweep({ lookbackDays: 14, parcelSignedLookbackDays: 21 });
    caps = [s.goods, s.orders, s.aftersales, s.parcels, s.addresses, s.bills];
    caps.forEach((c, i) => {
      if (c.authRedirected) authRedirectedPages.push(specs[i]![1]);
      if (c.captchaDetected) captchaPages.push(specs[i]![1]);
    });
  } else {
    let riskAborted = false;
    caps = [];
    const shouldAbort = deps.getShouldAbort();
    for (const [key, label, maxPages, stopBeforeEpochSec, df] of specs) {
      const ep = deps.getLocators().passiveJsonEndpoints[key];
      if (riskAborted || shouldAbort?.()) {
        caps.push({ pageUrl: ep?.pageUrl ?? "", finalUrl: ep?.pageUrl ?? "", authRedirected: false, captchaDetected: false, responses: [] });
        continue;
      }
      const cap = await deps.captureEndpoint(key, label, {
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
  await deps.rememberSkuProductIds(orderMerged.skuProductIds);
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

export async function fetchCurrentShelfProductsOp(captureEndpoint: CaptureEndpointFn): Promise<ParsedDoudianProduct[]> {
  const cap = await captureEndpoint("goodsList", "商品列表");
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

export async function syncProductSafeStocksOp(
  deps: {
    transport: EgoBrowserTransport;
    nowFn: () => number;
    previewPacingMs: number;
    maxBlindPreviewProbes: number;
    learnedProductIdBySku: Map<string, string>;
    unmatchedSkuUntil: Map<string, number>;
    getLocators: () => DoudianLocatorsConfig;
    getShouldAbort: () => (() => boolean) | undefined;
    captureEndpoint: CaptureEndpointFn;
    rememberSkuProductIds: (map?: Record<string, string>) => Promise<void>;
    verifyActiveShopIdentity?: (label: string) => void;
    verifyPayloadShopIdentity?: (body: unknown, label: string) => void;
  },
  targets: StockSyncTarget[],
  lockToken: BrowserLockToken,
): Promise<StockSyncResult> {
  const products = await fetchCurrentShelfProductsOp(deps.captureEndpoint);
  deps.verifyActiveShopIdentity?.("抖店库存同步");
  const embeddedPidBySku = new Map<string, string>();
  for (const p of products) {
    if (p.skuCode) embeddedPidBySku.set(p.skuCode.trim().toUpperCase(), p.productId);
    for (const s of p.skus ?? []) if (s.code) embeddedPidBySku.set(s.code.trim().toUpperCase(), p.productId);
  }
  const enriched = targets.map((t) => {
    if (t.productId) return t;
    const resolved = deps.learnedProductIdBySku.get(t.skuCode.trim().toUpperCase()) ?? embeddedPidBySku.get(t.skuCode.trim().toUpperCase());
    return resolved ? { ...t, productId: resolved } : t;
  });

  const fetchPreview = deps.transport.fetchProductSkuPreview;
  const execDirect = deps.transport.executeDirectStockUpdate;
  if (!fetchPreview || !execDirect) {
    return runStockDrawerSyncWriter(enriched, { transport: deps.transport, locators: deps.getLocators(), lockToken, currentProducts: products, shouldAbort: deps.getShouldAbort() });
  }

  const nowMs = deps.nowFn();
  for (const [sku, until] of deps.unmatchedSkuUntil) if (nowMs >= until) deps.unmatchedSkuUntil.delete(sku);
  const pacingMs = Math.max(0, deps.previewPacingMs);
  const maxBlindProbes = Math.max(0, Math.floor(deps.maxBlindPreviewProbes));
  const previewCache = new Map<string, ParsedDoudianSkuPreview | null>();
  const discoveredSkuMap: Record<string, string> = {};
  let previewCalls = 0, blindProbes = 0;

  const loadPreview = async (productId: string): Promise<ParsedDoudianSkuPreview | null> => {
    if (previewCache.has(productId)) return previewCache.get(productId) ?? null;
    if (previewCalls > 0 && pacingMs > 0) {
      await new Promise((r) => setTimeout(r, pacingMs + Math.floor(Math.random() * Math.min(400, pacingMs))));
      if (deps.getShouldAbort()?.()) return null;
    }
    previewCalls++;
    const res = await fetchPreview.call(deps.transport, productId);
    if (res.authRedirected) throw new Error(`AUTH_EXPIRED: 抖店商品库存预览（${productId}）登录已失效，请在 ego lite 中重新扫码登录`);
    if (res.captchaDetected) throw new Error(`CAPTCHA_REQUIRED: 抖店商品库存预览（${productId}）触发安全验证，请人工处理后重试`);
    deps.verifyPayloadShopIdentity?.(res.body, `商品库存预览（${productId}）`);
    const parsed = res.ok && res.body ? parseDoudianPreviewOnlineJson(res.body) : null;
    previewCache.set(productId, parsed);
    for (const s of parsed?.skus ?? []) {
      if (s.code) { const k = s.code.trim().toUpperCase(); discoveredSkuMap[k] = productId; deps.unmatchedSkuUntil.delete(k); }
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
    if (deps.getShouldAbort()?.()) break;
    const cleanSku = target.skuCode.trim().toUpperCase();
    let productId = target.productId?.trim() || deps.learnedProductIdBySku.get(cleanSku) || discoveredSkuMap[cleanSku];
    const negUntil = deps.unmatchedSkuUntil.get(cleanSku) ?? 0;
    if (negUntil > 0 && nowMs >= negUntil) deps.unmatchedSkuUntil.delete(cleanSku);

    let hitBlindCap = false;
    if (!productId && (target.allowAutoIncrease !== false || target.targetStock === 0) && nowMs >= negUntil) {
      for (const p of products) {
        if (deps.getShouldAbort()?.()) break;
        if (previewCache.has(p.productId)) continue;
        if (blindProbes >= maxBlindProbes) { hitBlindCap = true; break; }
        blindProbes++;
        const pv = await loadPreview(p.productId);
        if (pv?.skus.some((s) => s.code.trim().toUpperCase() === cleanSku)) { productId = p.productId; break; }
      }
      if (!productId && !hitBlindCap && !deps.getShouldAbort()?.()) deps.unmatchedSkuUntil.set(cleanSku, deps.nowFn() + 6 * 60 * 60_000);
    }
    if (deps.getShouldAbort()?.()) break;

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

    deps.verifyActiveShopIdentity?.("抖店库存直连写入");
    const upd = await execDirect.call(deps.transport, {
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

  if (Object.keys(discoveredSkuMap).length > 0) await deps.rememberSkuProductIds(discoveredSkuMap);
  if (fallbackTargets.length > 0 && !deps.getShouldAbort()?.()) {
    const fb = await runStockDrawerSyncWriter(fallbackTargets, { transport: deps.transport, locators: deps.getLocators(), lockToken, currentProducts: products, shouldAbort: deps.getShouldAbort() });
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

export async function pullOrdersAndAftersalesOp(
  deps: {
    transport: EgoBrowserTransport;
    cloud?: WorkstationCloudClient;
    getCurrentShopId: () => string | undefined;
    getShouldAbort: () => (() => boolean) | undefined;
    getSyncCursors: () => SyncCursorsState;
    updateSyncCursors: (patch: SyncCursorsState) => void;
    hasCompletedInitialAftersalePull: () => boolean;
    markCompletedInitialAftersalePull: () => void;
    hasPendingDispatchCheckpoint: () => boolean;
    reconcilePendingDispatchWal: (forceReconcile: boolean) => Promise<void>;
    captureEndpoint: CaptureEndpointFn;
    rememberSkuProductIds: (map?: Record<string, string>) => Promise<void>;
    verifyObservedShopId?: (observedShopId: string | undefined, label: string) => void;
    verifyActiveShopIdentity?: (label: string) => void;
  },
  opts?: {
    forceFull?: boolean;
    skipPrePullWalReconcile?: boolean;
    skipAftersalePull?: boolean;
    priorDeltaProbe?: DoudianDeltaProbeSnapshot;
    onDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
    onSyncedDeltaProbe?: (snap: DoudianDeltaProbeSnapshot) => void;
  },
): Promise<OrdersPullResult> {
  if (!opts?.skipPrePullWalReconcile && deps.hasPendingDispatchCheckpoint()) await deps.reconcilePendingDispatchWal(false);
  const startedAt = Date.now(), nowSec = Math.floor(Date.now() / 1000);
  let skipOrderList = false;
  let currentProbe: DoudianDeltaProbeSnapshot | undefined;

  if (!opts?.forceFull && deps.transport.runDeltaProbe) {
    const probe = await deps.transport.runDeltaProbe();
    currentProbe = probe;
    opts?.onDeltaProbe?.(probe);
    if (probe.authRedirected) throw new Error("AUTH_EXPIRED: 抖店轻探针检测到登录已失效，请在 ego lite 中重新扫码登录");
    if (probe.captchaDetected) throw new Error("CAPTCHA_REQUIRED: 抖店轻探针检测到安全验证，请人工处理后重试");
    if (typeof probe.errorDetail === "string" && /SHOP_MISMATCH/.test(probe.errorDetail)) {
      throw new Error(probe.errorDetail);
    }
    const probeShopId = isRecord(probe) && typeof probe.observedShopId === "string" ? probe.observedShopId : undefined;
    if (probeShopId) deps.verifyObservedShopId?.(probeShopId, "抖店轻探针");
    if (opts?.priorDeltaProbe?.ok) {
      const cursors = deps.getSyncCursors();
      const unchanged =
        probe.ok && probe.stockUpOrders === 0 && probe.aftersaleWaitAuditCount === 0 &&
        probe.aftersaleWaitAuditCount === opts.priorDeltaProbe.aftersaleWaitAuditCount &&
        sameCategoryCounts(probe.aftersaleCategoryCounts, opts.priorDeltaProbe.aftersaleCategoryCounts) &&
        probe.aftersalePlatformAutoCount === opts.priorDeltaProbe.aftersalePlatformAutoCount &&
        probe.aftersaleAggregateTotal === opts.priorDeltaProbe.aftersaleAggregateTotal &&
        probe.aftersaleListTotal === opts.priorDeltaProbe.aftersaleListTotal &&
        probe.latestAftersaleId === opts.priorDeltaProbe.latestAftersaleId &&
        Boolean(cursors.aftersaleWatermarkSec || deps.hasCompletedInitialAftersalePull());
      if (unchanged) {
        opts?.onSyncedDeltaProbe?.(probe);
        return {
          driver: "ego_cdp", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [],
          captureMetrics: {
            orderPagesCaptured: 0, orderCaptureMethod: "delta_skipped", aftersalePagesCaptured: 0, aftersaleCaptureMethod: "delta_skipped",
            aftersaleWatermarkSec: cursors.aftersaleWatermarkSec, deltaProbeShortCircuited: true, durationMs: Math.max(0, Date.now() - startedAt),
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
    orderCap = await deps.captureEndpoint("orderList", "订单列表", { paginate: true, maxPages: 50, preferMaxPageSize: true });
    const merged = mergeDoudianOrderResponses(assertValidOrderCapture(orderCap, "抓单拦退"));
    skippedMissingSkuCount = merged.skippedMissingSkuCount;
    missingSkuOrderIds = merged.missingSkuOrderIds ?? [];
    skippedMissingChildIdCount = merged.skippedMissingChildIdCount ?? 0;
    missingChildIdOrderIds = merged.missingChildIdOrderIds ?? [];
    skippedInvalidFieldCount = merged.skippedInvalidFieldCount ?? 0;
    invalidFieldOrderIds = merged.invalidFieldOrderIds ?? [];
    await deps.rememberSkuProductIds(merged.skuProductIds);
    const poisonSet = new Set([...missingSkuOrderIds, ...missingChildIdOrderIds, ...invalidFieldOrderIds]);
    orderRows = merged.rows.filter((r) => !poisonSet.has(r.externalOrderId) && !(r.parentExternalOrderId && poisonSet.has(r.parentExternalOrderId)));
  }

  const afterStart30dSec = nowSec - 30 * 86400;
  let afterCap: PassiveCaptureResult | undefined;
  let afterMerged: ReturnType<typeof mergeDoudianAftersaleResponses> = {
    rows: [],
    skippedClosedCount: 0,
    unrecognizedStatusCount: 0,
    closedOrderIds: [],
    closedEntries: [],
  };
  if (!opts?.skipAftersalePull) {
    afterCap = await deps.captureEndpoint("aftersaleList", "售后列表", {
      paginate: true, maxPages: 30, preferMaxPageSize: true, stopBeforeEpochSec: afterStart30dSec, applyTimeStartSec: afterStart30dSec,
    });
    afterMerged = mergeDoudianAftersaleResponses(assertValidAftersaleCapture(afterCap, "抓单拦退"));
    if (afterMerged.unrecognizedStatusCount > 0) {
      throw new Error(`售后 JSON 含 ${afterMerged.unrecognizedStatusCount} 条未识别状态，按 Fail-Closed 中止自动入库防漏拦退单`);
    }
  }
  deps.verifyActiveShopIdentity?.("抓单拦退入库");

  const refundRows = afterMerged.rows;
  const highRiskMakingRefunds: string[] = [];
  const highRiskMakingRefundCards: Record<string, OrderFulfillmentCard> = {};
  let committedSummary: OrdersPullResult["committedSummary"];

  const hasOrderPoison = skippedMissingSkuCount > 0 || skippedMissingChildIdCount > 0 || skippedInvalidFieldCount > 0;
  if (deps.cloud) {
    if (refundRows.length > 0) {
      const lookupIds = [...new Set(refundRows.flatMap((rr) => [rr.externalOrderId, rr.parentExternalOrderId].filter((id): id is string => Boolean(id?.trim()))))];
      const cardMap = await batchLookupFulfillmentCards(deps.cloud, lookupIds, deps.getShouldAbort());
      for (const rr of refundRows) {
        const card = resolveRefundFulfillmentCard(cardMap, rr.externalOrderId, rr.parentExternalOrderId);
        if (isActiveHighRiskMakingCard(card)) {
          if (!highRiskMakingRefunds.includes(rr.externalOrderId)) highRiskMakingRefunds.push(rr.externalOrderId);
          highRiskMakingRefundCards[rr.externalOrderId] = card!;
        }
      }
    }
    committedSummary = await commitDouyinBatchToCloud({
      cloud: deps.cloud,
      orderRows,
      refundRows,
      closedRefundExternalIds: afterMerged.closedOrderIds ?? [],
      closedRefundEntries: afterMerged.closedEntries ?? [],
      doudianShopId: deps.getCurrentShopId(),
      chunkSize: 250,
      closedChunkSize: 500,
      autoDispatchNow: !hasOrderPoison || orderRows.length > 0,
      skipWhenAllEmpty: hasOrderPoison,
    });
  }

  const nextWm = afterCap?.newestItemEpochSec;
  if (nextWm) deps.updateSyncCursors({ aftersaleWatermarkSec: nextWm });
  const isolatedOrderIds = [...new Set([...missingChildIdOrderIds, ...invalidFieldOrderIds])];
  if (!opts?.skipAftersalePull) deps.markCompletedInitialAftersalePull();
  if (currentProbe?.ok && !opts?.skipAftersalePull) opts?.onSyncedDeltaProbe?.(currentProbe);

  const evalOv = (ep: "orderList" | "aftersaleList", cap: PassiveCaptureResult | undefined, count: number, maxPages: number) =>
    evaluatePageCaptureOverflow({
      endpoint: ep, totalReported: cap?.totalReported ?? count, capturedCount: count,
      pageSizeObserved: cap?.pageSizeObserved, maxPages, truncated: Boolean(cap?.truncated), stopReason: cap?.stopReason,
      softOverflowThreshold: cap?.captureMethod === "direct_fetch" ? 2500 : 800,
    });
  const ovOrd = evalOv("orderList", orderCap, orderRows.length, 50);
  const ovAft = opts?.skipAftersalePull ? undefined : evalOv("aftersaleList", afterCap, refundRows.length, 30);
  const overflowWarning = !ovAft
    ? ovOrd
    : ovOrd.overflow
      ? ovOrd
      : ovAft.overflow
        ? ovAft
        : ovOrd.utilizationPct >= ovAft.utilizationPct
          ? ovOrd
          : ovAft;
  const finalCursors = deps.getSyncCursors();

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
      aftersalePagesCaptured: opts?.skipAftersalePull ? 0 : (afterCap?.pagesCaptured ?? 1),
      ...(afterCap?.pageSizeObserved ? { aftersalePageSize: afterCap.pageSizeObserved } : {}),
      ...(afterCap?.stopReason ? { aftersaleStopReason: afterCap.stopReason } : {}),
      ...(opts?.skipAftersalePull ? { aftersaleCaptureMethod: "scheduled_csv" as const } : afterCap?.captureMethod ? { aftersaleCaptureMethod: afterCap.captureMethod } : {}),
      ...(finalCursors.aftersaleWatermarkSec ? { aftersaleWatermarkSec: finalCursors.aftersaleWatermarkSec } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
    },
    overflowWarning,
    ...(committedSummary ? { committedSummary } : {}),
  };
}

export async function reconcileParcelsAndBillsOp(deps: {
  cloud?: WorkstationCloudClient;
  walPath: string | null | undefined;
  nowFn?: () => number;
  getCurrentShopId: () => string | undefined;
  getCloudEnvStage?: () => EnvStage | undefined;
  getShouldAbort: () => (() => boolean) | undefined;
  getSyncCursors: () => SyncCursorsState;
  updateSyncCursors: (patch: SyncCursorsState) => void;
  cutoffSec: (nowSec: number, lookbackDays: number, watermark?: number) => number;
  captureEndpoint: CaptureEndpointFn;
  cancelScheduledPickup?: WalReshipCancelPickupFn;
}): Promise<ParcelsReconcileResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const checkAbort = () => { if (deps.getShouldAbort()?.()) throw new Error("ABORTED: 收到停止指令，已中止包裹与运费对账"); };
  checkAbort();
  const cursors = deps.getSyncCursors();
  const parcelStopSec = Math.min(deps.cutoffSec(nowSec, 14, cursors.parcelWatermarkSec), nowSec - 14 * 86400);
  const parcelCap = await deps.captureEndpoint("parcelCenter", "包裹中心", { paginate: true, maxPages: 60, preferMaxPageSize: true, stopBeforeEpochSec: parcelStopSec });
  assertCaptureHealthy(parcelCap, "包裹中心");
  const parcelResps = assertMatchedJson(parcelCap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "包裹中心", "包裹", "按 Fail-Closed 中止对账");
  if (parcelCap.truncated) throw new Error("包裹中心分页采集不完整（truncated），按 Fail-Closed 中止对账");
  checkAbort();
  const signedCap = await deps.captureEndpoint("parcelCenter", "包裹中心(21天签收)", { paginate: true, maxPages: 60, preferMaxPageSize: true, packageState: "3", stopBeforeEpochSec: nowSec - 21 * 86400 });
  assertCaptureHealthy(signedCap, "包裹中心(21天签收)");
  const signedResps = assertMatchedJson(signedCap, DOUDIAN_API_ENDPOINTS.parcelPackageList, "包裹中心(21天签收)", "已签收包裹", "按 Fail-Closed 中止对账");
  if (signedCap.truncated) throw new Error("包裹中心 21 天签收分页采集不完整（truncated），按 Fail-Closed 中止对账");
  const parcelMerged = mergeDoudianParcelResponses([...parcelResps, ...signedResps]);
  let newlyPickedUp = parcelMerged.pickedUpCount, newlySigned = parcelMerged.signedCount;
  let anomaliesReported = parcelMerged.anomalyItems.length, billsReconciled = 0, billsNotFound = 0;
  let parcelsNotFound = 0, parcelCasConflictCount = 0, billCasConflictCount = 0, billSkippedReversals = 0, billNegativeNetCount = 0;

  if (deps.cloud) {
    let sumS = 0, sumSg = 0, sawS = false, sawSg = false, sumAnom = 0, sawAnom = false;
    const failedLogisticsOrderIds = new Set<string>();
    for (const chunk of chunkArray(parcelMerged.logisticsRows, 250)) {
      if (chunk.length === 0) continue;
      const r = await deps.cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
      if (typeof r?.shippedUpdated === "number") { sawS = true; sumS += r.shippedUpdated; }
      if (typeof r?.signedUpdated === "number") { sawSg = true; sumSg += r.signedUpdated; }
      const parsed = extractFailedLogisticsImportIds(r, chunk.map((row) => row.externalOrderId));
      parcelsNotFound += parsed.notFoundCount;
      parcelCasConflictCount += parsed.casConflictCount;
      for (const id of parsed.failedExternalOrderIds) failedLogisticsOrderIds.add(id);
    }
    if (sawS) newlyPickedUp = sumS;
    if (sawSg) newlySigned = sumSg;
    await reconcileWalAfterParcelsImport({
      walPath: deps.walPath,
      logisticsRows: parcelMerged.logisticsRows,
      failedLogisticsOrderIds,
      cloud: deps.cloud,
      ...(deps.cancelScheduledPickup ? { cancelScheduledPickup: deps.cancelScheduledPickup } : {}),
      ...(deps.nowFn ? { nowFn: deps.nowFn } : {}),
      currentShopId: deps.getCurrentShopId(),
      currentEnvStage: deps.getCloudEnvStage?.(),
    });
    for (const chunk of chunkArray(parcelMerged.anomalyItems, 200)) {
      if (chunk.length === 0) continue;
      const r = await deps.cloud.invoke("admin.reportDoudianAnomalies", { items: chunk });
      if (typeof r?.ticketsCreated === "number") { sawAnom = true; sumAnom += r.ticketsCreated; }
    }
    if (sawAnom) anomaliesReported = sumAnom;
    if ((parcelMerged.cancelledTrackingNos?.length ?? 0) > 0) {
      try {
        const cancelledSet = new Set(parcelMerged.cancelledTrackingNos), activeOrderSet = new Set(parcelMerged.logisticsRows.map((r) => r.externalOrderId));
        const shopId = deps.getCurrentShopId();
        const qRes = await deps.cloud.invoke("admin.listDoudianDispatchQueue", { ...(shopId ? { doudianShopId: shopId } : {}), onlyEligibleNow: false });
        for (const g of qRes?.groups ?? []) {
          for (const p of g.packages ?? []) {
            const tNo = String(p.trackingNo ?? "").trim();
            if (!tNo || p.shipmentStatus !== "pickup_scheduled" || !cancelledSet.has(tNo) || (p.externalOrderIds ?? []).some((oid) => activeOrderSet.has(oid))) continue;
            try {
              await deps.cloud.invoke("admin.resetCancelledDouyinPickup", { packageId: p.packageId, trackingNo: tNo, reason: "抖店包裹中心检测到运单已取消寄件，自动重置待重发" });
            } catch (err) {
              console.warn(`[cdp] resetCancelledDouyinPickup skipped for ${p.packageId} (${tNo}): ${errMsg(err)}`);
            }
          }
        }
      } catch (err) {
        console.warn(`[cdp] cancelled pickup reset scan failed: ${errMsg(err)}`);
      }
    }
  }
  const nextParcelWm = parcelCasConflictCount > 0 ? undefined : (parcelCap.newestItemEpochSec ?? signedCap.newestItemEpochSec);
  if (nextParcelWm) deps.updateSyncCursors({ parcelWatermarkSec: nextParcelWm });

  checkAbort();
  const billCap = await deps.captureEndpoint("shippingBill", "运费账单", { paginate: true, maxPages: 60, preferMaxPageSize: true, stopBeforeEpochSec: deps.cutoffSec(nowSec, 14, cursors.shippingBillWatermarkSec) });
  assertCaptureHealthy(billCap, "运费账单");
  const billResps = assertMatchedJson(billCap, "QuerySettlementList", "运费账单", "运费账单", "按 Fail-Closed 中止核对运费");
  if (billCap.truncated) throw new Error("运费账单分页采集不完整（truncated），按 Fail-Closed 中止核对运费");
  const billMerged = mergeDoudianShippingBillResponses(billResps);
  if (billMerged.errors.length > 0) throw new Error(`运费账单解析失败（${billMerged.errors.slice(0, 3).join("；")}）`);
  billsReconciled = billMerged.bills.length;

  if (deps.cloud) {
    let sumUpd = 0, sawUpd = false;
    for (const chunk of chunkShippingBillsByTrackingNo(billMerged.bills, 250)) {
      if (chunk.length === 0) continue;
      try {
        const r = await deps.cloud.invoke("admin.reconcileDouyinShippingBills", { bills: chunk, tolerateNegativeNet: true });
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
  if (nextBillWm) deps.updateSyncCursors({ shippingBillWatermarkSec: nextBillWm });
  return {
    driver: "ego_cdp", newlyPickedUp, newlySigned, pickupScheduledOnly: parcelMerged.pickupScheduledOnlyCount,
    anomaliesReported, billsReconciled, billsNotFound, parcelsNotFound,
    parcelCasConflictCount,
    billCasConflictCount: billCasConflictCount + billNegativeNetCount,
  };
}
