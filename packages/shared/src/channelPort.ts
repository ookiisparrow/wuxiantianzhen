import { DOUDIAN_PAGE_URLS } from "./doudian/urls.ts";
import { DOUDIAN_FORBIDDEN_TITLE_WORDS, computeDoudianTitleByteLength, findForbiddenTitleWords } from "./doudian/rulesCore.ts";
import { AppError, ERROR_CODES } from "./errors.ts";
import type { DoudianOutboundOrderId } from "./doudian/orderIdentity.ts";
import type { EscalationDecision } from "./doudian/autonomy.ts";
import type { OrderFulfillmentCard } from "./doudian/types.ts";
import type { DoudianShopProfile } from "./envStage.ts";
export type ChannelDriverKind = "ego_cdp" | "doudian_openapi";
export type WorkstationSyncMode = "auto" | "page_json" | "scheduled_csv";
export type DoudianExportReportKind = "orders" | "aftersales" | "parcels" | "shipping_bills";
export type DoudianPublishAction = "save_draft" | "pause_before_publish" | "submit_publish";
export type DoudianShipMode = { kind: "spot"; hours: 24 | 48 } | { kind: "presale"; days: number };
export interface DoudianDeltaProbeSnapshot {
  ok: boolean; checkedAt: number; stockUpOrders?: number; expShipOrders?: number;
  aftersaleWaitAuditCount?: number; aftersalePlatformAutoCount?: number; aftersaleAggregateTotal?: number;
  aftersaleCategoryCounts?: Record<string, number>;
  aftersaleListTotal?: number; latestAftersaleId?: string;
  parcelTotal?: number; parcelShippedCount?: number; parcelSignedCount?: number; parcelAnomalyCount?: number;
  authRedirected?: boolean; captchaDetected?: boolean; durationMs?: number; errorDetail?: string;
}
export interface FrontierPushEvent {
  id: string; ts: number;
  kind: "new_order" | "aftersale_alert" | "todo_update" | "export_ready" | "urgent_ship" | "other";
  summary: string; rawType?: string; taskId?: string; todoNum?: number;
}
export interface DoudianExportTriggerParams {
  reportKind: DoudianExportReportKind; startSec: number; endSec: number; saveDir: string; resumeTaskId?: string;
}
export interface DoudianExportTriggerResult {
  ok: boolean; reportKind: DoudianExportReportKind;
  status: "downloaded" | "queued" | "needs_human_verify" | "cooldown" | "failed";
  verifyType?: string; exportPageUrl?: string; taskId?: string; fileName?: string; savedPath?: string; reason?: string;
}
export interface DoudianListingSkuSpec { specLabel?: string; skuCode: string; priceFen: number; initialSafeStock: number }
export interface DoudianListingDraftSpec {
  skuCode: string; templateProductId: string; leafCategoryId: string; title: string;
  mainImagePaths: string[]; detailImagePaths: string[];
  shipMode: DoudianShipMode; skus: DoudianListingSkuSpec[]; publishAction: DoudianPublishAction;
  applicableAge?: string;
}
export interface DoudianListingReadback {
  title: string; skuCodes: string[]; pricesFen: number[]; stocks: number[];
  shipModeKind?: "spot" | "presale"; presaleDays?: number | null;
}
export interface DoudianListingResult {
  ok: boolean; driver: ChannelDriverKind;
  mode: "SaveDraft" | "ReadyForHumanPublish" | "SubmittedForReview" | "XlsxFallback";
  productId?: string; readbackVerified: DoudianListingReadback; warnings?: string[]; fallbackXlsxFileName?: string;
}
export interface StockSyncTarget {
  productId?: string; skuCode: string; targetStock: number; currentShelfStock?: number; allowAutoIncrease?: boolean;
}
export interface StockSyncResult {
  driver: ChannelDriverKind; updated: number; skippedAligned: number; readbackMismatches: string[];
  details: Array<{
    skuCode: string; productId?: string; previousStock?: number; targetStock: number;
    action: "updated" | "skipped_aligned" | "skipped_not_found" | "mismatch" | "xlsx_fallback"; message?: string;
  }>;
}
export interface OrdersPullResult {
  driver: ChannelDriverKind; ordersCount: number; aftersalesCount: number;
  skippedClosedAftersales: number; highRiskMakingRefunds: string[];
  highRiskMakingRefundCards?: Record<string, OrderFulfillmentCard>;
  missingSkuOrderIds?: string[];
  isolatedOrderIds?: string[];
  captureMetrics?: {
    orderPagesCaptured?: number; orderPageSize?: number; orderStopReason?: string;
    orderCaptureMethod?: "direct_fetch" | "passive_cdp" | "scheduled_csv" | "delta_skipped";
    aftersalePagesCaptured?: number; aftersalePageSize?: number; aftersaleStopReason?: string;
    aftersaleCaptureMethod?: "direct_fetch" | "passive_cdp" | "scheduled_csv" | "delta_skipped";
    aftersaleWatermarkSec?: number; deltaProbeShortCircuited?: boolean; durationMs?: number;
  };
  overflowWarning?: { overflow: boolean; recommendedMode: "page_json" | "scheduled_csv"; reason?: string; utilizationPct: number };
  committedSummary?: {
    createdPackages: number; mergedOrders: number; cancelledPreMake: number;
    autoDispatchedCount?: number; cancelPickupPendingPackageIds?: string[];
    skippedOrderErrors?: Array<{ externalOrderId: string; parentExternalOrderId?: string; reason: string }>;
  };
}
export interface DispatchWaveOptions {
  singleWeaverId?: string; mode?: "assist_fill" | "confirm_once" | "full_auto"; overrideMaxFreightFen?: number;
}
export type DispatchWaveBlockKind = Extract<EscalationDecision, { route: "escalate_l3" }>["kind"] | "blast_breaker_open" | "partial_dispatch_failed";
export interface DispatchWaveDetail {
  weaverId: string; weaverNo: string;
  outcome: "submitted" | "awaiting_confirm" | "assist_filled" | "blocked" | "skipped";
  reason?: string; trackingNos?: string[];
  failedOrderIds?: string[]; suggestedFreightFen?: number; blockKind?: DispatchWaveBlockKind | (string & {});
}
export interface DispatchWaveResult {
  driver: ChannelDriverKind; dispatchedWeavers: number; capturedWaybills: number;
  blockedExceptions: number; awaitingConfirmWeaverId?: string;
  awaitingConfirmWeaverIds?: string[];
  unresolvedWaybillOrderIds?: string[];
  haltedEarly?: boolean;
  details?: DispatchWaveDetail[];
}
export interface ParcelsReconcileResult {
  driver: ChannelDriverKind; newlyPickedUp: number; newlySigned: number;
  pickupScheduledOnly: number; anomaliesReported: number; billsReconciled: number; billsNotFound: number;
  parcelsNotFound?: number;
  parcelCasConflictCount?: number;
  billCasConflictCount?: number;
  billSkippedReversals?: number;
  billNegativeNetCount?: number;
}
export type WeaverAddressSyncAction =
  | { kind: "prefill_new"; weaverId: string; weaverNo?: string; alias?: string; contactPhone?: string; province?: string; city?: string; district?: string; detail?: string; smartFillLine?: string; allowDirtyAddressReplace?: boolean }
  | { kind: "verify_delete_3locks"; weaverId?: string; weaverNo: string; inFlightPackageCount?: number | null; allowDirtyAddressReplace?: boolean };
export interface WeaverAddressSyncResult {
  driver: ChannelDriverKind; readyForSmsInput?: boolean; syncedDirectly?: boolean; safeToDelete?: boolean; deleted?: boolean; blockReason?: string;
  addAddressBlockedToday?: boolean; normalAddressCount?: number;
  locks?: Array<{ lockNo: 1 | 2 | 3; label: string; passed: boolean; detail: string }>;
}
export interface SalesChannelPort {
  readonly driverKind: ChannelDriverKind;
  createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult>;
  syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult>;
  pullOrdersAndAftersales(): Promise<OrdersPullResult>;
  executeDispatchWave(opts?: DispatchWaveOptions): Promise<DispatchWaveResult>;
  reconcileParcelsAndBills(): Promise<ParcelsReconcileResult>;
  prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult>;
  triggerExportReport?(params: DoudianExportTriggerParams): Promise<DoudianExportTriggerResult>;
  cancelScheduledPickup?(params: { externalOrderId: DoudianOutboundOrderId; trackingNo?: string; weaverNo?: string }): Promise<{ outcome: "cancelled" | "already_picked_up" | "cancel_failed"; trackingNo?: string; detail: string }>;
  executeAutoReshipTasks?(opts?: { assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo?: string) => void; checkSameCloudEnv?: () => boolean }): Promise<{ attempted: number; reshipped: number; alreadyPickedUp: number; failed: number; details: Array<{ packageId: string; weaverNo: string; oldTrackingNo: string; newTrackingNo?: string; newCarrierCode?: string; outcome: "reshipped" | "already_picked_up" | "cancel_failed" | "rebook_failed"; reason?: string }> }>;
}
export const DEFAULT_DOUDIAN_GOLDEN_TEMPLATE = Object.freeze({
  templateProductId: "3858030749064233873", leafCategoryId: "1000005698", markerTag: "[母版勿删]",
});
export interface DoudianGoldenTemplateTarget {
  readonly templateProductId: string;
  readonly leafCategoryId: string;
}
export function resolveDoudianGoldenTemplate(
  profile?: Pick<DoudianShopProfile, "templateProductId" | "leafCategoryId">,
  fallback?: Partial<DoudianGoldenTemplateTarget>,
): DoudianGoldenTemplateTarget {
  const templateProductId =
    profile?.templateProductId?.trim() ||
    fallback?.templateProductId?.trim() ||
    DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId;
  const leafCategoryId =
    profile?.leafCategoryId?.trim() ||
    fallback?.leafCategoryId?.trim() ||
    DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId;
  return { templateProductId, leafCategoryId };
}
export const DOUDIAN_TITLE_MIN_BYTES = 15;
export const DOUDIAN_TITLE_MAX_BYTES = 60;
export const MAX_DOUDIAN_PRESALE_DAYS = 14;
export const REQUIRED_APPLICABLE_AGE = "14岁及以上";
export const DEFAULT_PLATFORM_TECH_FEE_BP = 500;
export const ZERO_PROFIT_MAX_MARGIN_FEN = 200;

export { DOUDIAN_FORBIDDEN_TITLE_WORDS, computeDoudianTitleByteLength, findForbiddenTitleWords };

const SKU_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/;
export interface ListingPricingGuardInput {
  craftFeeFen: number; materialCostFen: number; yarnPoolAccrualFen: number;
  weaverShipShareFen?: number; platformOverheadFen?: number;
  royaltyFen?: number; creatorQcFeeFen?: number; trafficCommissionBp?: number;
  platformTechFeeBp?: number; isZeroProfitSku?: boolean; customCraftBonusFen?: number;
  mpPriceFen?: number;
}
export interface DoudianListingValidationResult {
  valid: boolean; byteLen: number; forbiddenWords: string[]; errors: string[]; warnings: string[];
}

export function computeMinBreakEvenPriceFen(
  guard: Pick<
    ListingPricingGuardInput,
    "craftFeeFen" | "yarnPoolAccrualFen" | "weaverShipShareFen" | "platformOverheadFen" | "royaltyFen" | "creatorQcFeeFen" | "trafficCommissionBp" | "platformTechFeeBp"
  >,
  opts?: { extraCraftFeeFen?: number },
): number {
  const fixedFen =
    Math.max(0, Number(guard.craftFeeFen) || 0) +
    Math.max(0, Number(opts?.extraCraftFeeFen) || 0) +
    Math.max(0, Number(guard.yarnPoolAccrualFen) || 0) +
    Math.max(0, guard.weaverShipShareFen !== undefined ? Number(guard.weaverShipShareFen) : 300) +
    Math.max(0, Number(guard.platformOverheadFen) || 0) +
    Math.max(0, Number(guard.royaltyFen) || 0) +
    Math.max(0, Number(guard.creatorQcFeeFen) || 0);
  const techBp = Math.max(0, guard.platformTechFeeBp !== undefined ? Number(guard.platformTechFeeBp) : DEFAULT_PLATFORM_TECH_FEE_BP);
  const trafficBp = Math.max(0, Number(guard.trafficCommissionBp) || 0);
  const totalFeeBp = techBp + trafficBp;
  if (totalFeeBp >= 10_000) return Number.POSITIVE_INFINITY;
  return Math.ceil((fixedFen * 10_000) / (10_000 - totalFeeBp));
}

export function validateDoudianListingDraft(
  spec: DoudianListingDraftSpec,
  pricingGuard?: ListingPricingGuardInput,
): DoudianListingValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const title = String(spec.title ?? "").trim();
  const byteLen = computeDoudianTitleByteLength(title);

  if (byteLen < DOUDIAN_TITLE_MIN_BYTES) {
    errors.push(`商品标题仅 ${byteLen} 字节，低于抖店下限 ${DOUDIAN_TITLE_MIN_BYTES} 字节（至少还差约 ${Math.ceil((DOUDIAN_TITLE_MIN_BYTES - byteLen) / 2)} 个汉字）`);
  } else if (byteLen > DOUDIAN_TITLE_MAX_BYTES) {
    errors.push(`商品标题共 ${byteLen} 字节，超出抖店上限 ${DOUDIAN_TITLE_MAX_BYTES} 字节（需删减约 ${Math.ceil((byteLen - DOUDIAN_TITLE_MAX_BYTES) / 2)} 个汉字）`);
  }

  const forbiddenWords = findForbiddenTitleWords(title);
  if (forbiddenWords.length > 0) errors.push(`商品标题包含违规/红线禁用词：${forbiddenWords.join("、")}`);

  const skuCode = String(spec.skuCode ?? "").trim();
  if (!SKU_CODE_RE.test(skuCode)) errors.push(`商家编码 skuCode 格式非法（须为 3–40 位字母/数字/横杠/下划线）：${skuCode || "(空)"}`);
  if (!String(spec.templateProductId ?? "").trim()) errors.push("缺少黄金母版商品 ID（templateProductId）");
  if (!String(spec.leafCategoryId ?? "").trim()) errors.push("缺少母版叶子类目 ID（leafCategoryId）");

  if (!Array.isArray(spec.skus) || spec.skus.length === 0) {
    errors.push("至少需要配置 1 个商品规格 SKU");
  } else {
    const seen = new Set<string>();
    spec.skus.forEach((s, i) => {
      const code = String(s.skuCode ?? "").trim();
      if (!SKU_CODE_RE.test(code)) errors.push(`第 ${i + 1} 个规格的商家编码非法：${code || "(空)"}`);
      else if (seen.has(code)) errors.push(`规格商家编码重复：${code}`);
      else seen.add(code);
      if (!Number.isSafeInteger(s.priceFen) || s.priceFen <= 0) errors.push(`规格 ${code || i + 1} 售价须为正整数分`);
      if (!Number.isSafeInteger(s.initialSafeStock) || s.initialSafeStock < 0) errors.push(`规格 ${code || i + 1} 初始库存须为非负整数`);
    });
  }

  if (spec.shipMode.kind === "presale") {
    if (!Number.isSafeInteger(spec.shipMode.days) || spec.shipMode.days < 2 || spec.shipMode.days > MAX_DOUDIAN_PRESALE_DAYS) {
      errors.push(`预售发货天数须为 2–${MAX_DOUDIAN_PRESALE_DAYS} 天的整数（抖店 15 天规则内预留 24 小时揽收缓冲，当前：${spec.shipMode.days}）`);
    }
  } else if (spec.shipMode.hours !== 24 && spec.shipMode.hours !== 48) {
    errors.push("现货发货时效仅支持 24 或 48 小时");
  }

  if (spec.applicableAge !== undefined && spec.applicableAge.trim() !== REQUIRED_APPLICABLE_AGE) {
    errors.push(`适用年龄属性必须为「${REQUIRED_APPLICABLE_AGE}」（防触及儿童玩具 3C 红线，当前：${spec.applicableAge.trim() || "(空)"}）`);
  }

  if (pricingGuard) {
    const { materialCostFen, yarnPoolAccrualFen } = pricingGuard;
    if (yarnPoolAccrualFen < materialCostFen) {
      errors.push(`线材池计提（¥${(yarnPoolAccrualFen / 100).toFixed(2)}）低于 BOM 核算材料费（¥${(materialCostFen / 100).toFixed(2)}），严防线材池亏空`);
    }
    const baseMinPriceFen = computeMinBreakEvenPriceFen(pricingGuard);
    if (!Number.isFinite(baseMinPriceFen)) {
      errors.push("平台技术服务费与达人分佣比例之和不得达到或超过 100%");
    } else {
      for (const s of spec.skus ?? []) {
        const extraCraftFeeFen = String(s.skuCode ?? "").trim().endsWith("-CUST") ? (pricingGuard.customCraftBonusFen ?? 0) : 0;
        const minPriceFen = extraCraftFeeFen > 0 ? computeMinBreakEvenPriceFen(pricingGuard, { extraCraftFeeFen }) : baseMinPriceFen;
        if (Number.isSafeInteger(s.priceFen) && s.priceFen < minPriceFen) {
          errors.push(`规格 ${s.skuCode} 售价（¥${(s.priceFen / 100).toFixed(2)}）低于成本底线（含版权/审照/分佣/技术服务费保本底线 ¥${(minPriceFen / 100).toFixed(2)}）`);
        } else if (pricingGuard.isZeroProfitSku === true && Number.isSafeInteger(s.priceFen) && s.priceFen > minPriceFen + ZERO_PROFIT_MAX_MARGIN_FEN) {
          errors.push(`无利润公开账目专款（isZeroProfitSku）规格 ${s.skuCode} 售价（¥${(s.priceFen / 100).toFixed(2)}）超出保本容差上限（¥${((minPriceFen + ZERO_PROFIT_MAX_MARGIN_FEN) / 100).toFixed(2)}）`);
        }
      }
      if (pricingGuard.mpPriceFen !== undefined) {
        const baseSku = (spec.skus ?? []).find((s) => String(s.skuCode ?? "").trim() === skuCode) ?? spec.skus?.[0];
        if (baseSku && Number.isSafeInteger(baseSku.priceFen) && baseSku.priceFen !== pricingGuard.mpPriceFen) {
          errors.push(`双端同价拦截：抖店售价（¥${(baseSku.priceFen / 100).toFixed(2)}）与小程序售价（¥${(pricingGuard.mpPriceFen / 100).toFixed(2)}）不一致`);
        }
      }
    }
  }

  if (!Array.isArray(spec.mainImagePaths) || spec.mainImagePaths.length === 0) {
    warnings.push("未提供本地主图路径，抖店克隆建品时将保留母版主图或需人工补传");
  } else if (spec.mainImagePaths.length < 3) {
    warnings.push(`当前仅 ${spec.mainImagePaths.length} 张主图，建议配齐 3–5 张 1:1 主图提升商品卡转化`);
  }

  return { valid: errors.length === 0, byteLen, forbiddenWords, errors, warnings };
}

export function buildDoudianTemplateCloneUrl(templateProductId: string, leafCategoryId: string): string {
  const copyId = String(templateProductId ?? "").trim();
  const cid = String(leafCategoryId ?? "").trim();
  if (!copyId || !cid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "母版商品 ID 与叶子类目 ID 均不能为空");
  return `${DOUDIAN_PAGE_URLS.goodsCreate}?${new URLSearchParams({ copyid: copyId, cid, entrance: "copy" }).toString()}`;
}
export interface TaxBrakeStockResult {
  adjustedSafeQty: number; craftCapQty: number; readyStockQty: number;
  brakeLevel: "normal" | "throttle" | "hard_stop"; reason?: string;
}

export function computeTaxBrakeSafeStock(input: {
  baseSafeQty: number; readyStockQty: number; currentMonthSalesFen: number;
  unitPriceFen: number; warnThresholdFen?: number; hardStopFen?: number;
  remainingBudgetOverrideFen?: number;
}): TaxBrakeStockResult {
  const ready = Number.isFinite(input.readyStockQty) ? Math.max(0, Math.floor(input.readyStockQty)) : 0;
  const allFinite =
    Number.isFinite(input.baseSafeQty) &&
    Number.isFinite(input.readyStockQty) &&
    Number.isFinite(input.currentMonthSalesFen) &&
    Number.isFinite(input.unitPriceFen) &&
    (input.warnThresholdFen === undefined || Number.isFinite(input.warnThresholdFen)) &&
    (input.hardStopFen === undefined || Number.isFinite(input.hardStopFen)) &&
    (input.remainingBudgetOverrideFen === undefined || Number.isFinite(input.remainingBudgetOverrideFen));
  if (!allFinite || Math.floor(input.unitPriceFen) <= 0) {
    return {
      adjustedSafeQty: ready, craftCapQty: 0, readyStockQty: ready, brakeLevel: "hard_stop",
      reason: "免税刹车参数非法（单价<=0或非有限数），按 Fail-Closed 压零新增排产水位",
    };
  }
  const baseCraft = Math.max(0, Math.floor(input.baseSafeQty) - ready);
  const sales = Math.max(0, Math.floor(input.currentMonthSalesFen));
  const warn = Math.max(0, Math.floor(input.warnThresholdFen ?? 8_000_000));
  const hardStop = Math.max(0, Math.floor(input.hardStopFen ?? 9_500_000));
  const price = Math.floor(input.unitPriceFen);
  const rawRemainingFen = Math.max(0, hardStop - sales);
  const budgetFen = input.remainingBudgetOverrideFen !== undefined
    ? Math.max(0, Math.min(rawRemainingFen, Math.floor(input.remainingBudgetOverrideFen)))
    : rawRemainingFen;
  const affordableCap = Math.floor(budgetFen / price);

  if (sales >= hardStop || (input.remainingBudgetOverrideFen !== undefined && budgetFen <= 0)) {
    return {
      adjustedSafeQty: ready, craftCapQty: 0, readyStockQty: ready, brakeLevel: "hard_stop",
      reason: `本月已确认销售额 ¥${(sales / 100).toFixed(2)} 已达免税硬刹线 ¥${(hardStop / 100).toFixed(2)}，新增排产水位已自动压至 0（仅售现货或请切企业店）`,
    };
  }
  if (sales >= warn) {
    const linearCap = Math.floor(baseCraft * (rawRemainingFen / Math.max(1, hardStop - warn)));
    const craftCapQty = Math.max(0, Math.min(baseCraft, linearCap, affordableCap));
    return {
      adjustedSafeQty: ready + craftCapQty, craftCapQty, readyStockQty: ready, brakeLevel: "throttle",
      reason: `本月已确认销售额 ¥${(sales / 100).toFixed(2)} 超过 80% 预警线，排产挂车上限已按剩余额度自动收窄至 ${craftCapQty} 件`,
    };
  }
  const craftCapQty = Math.max(0, Math.min(baseCraft, affordableCap));
  if (craftCapQty < baseCraft) {
    return {
      adjustedSafeQty: ready + craftCapQty, craftCapQty, readyStockQty: ready, brakeLevel: "throttle",
      reason: `按剩余免税额度 ¥${(budgetFen / 100).toFixed(2)} 折算，排产挂车上限已自动收窄至 ${craftCapQty} 件`,
    };
  }
  return { adjustedSafeQty: ready + baseCraft, craftCapQty: baseCraft, readyStockQty: ready, brakeLevel: "normal" };
}
