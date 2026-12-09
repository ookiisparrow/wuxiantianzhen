import { AppError, ERROR_CODES } from "./errors.ts";
import type { OrderFulfillmentCard } from "./doudian/types.ts";

export type ChannelDriverKind = "ego_cdp" | "doudian_openapi";

export type WorkstationSyncMode = "auto" | "page_json" | "scheduled_csv";

export type DoudianExportReportKind = "orders" | "aftersales" | "parcels" | "shipping_bills";

export interface DoudianDeltaProbeSnapshot {
  ok: boolean;
  checkedAt: number;
  stockUpOrders?: number;
  expShipOrders?: number;
  aftersaleWaitAuditCount?: number;
  aftersalePlatformAutoCount?: number;
  aftersaleAggregateTotal?: number;
  aftersaleListTotal?: number;
  latestAftersaleId?: string;
  parcelTotal?: number;
  parcelShippedCount?: number;
  parcelSignedCount?: number;
  parcelAnomalyCount?: number;
  authRedirected?: boolean;
  captchaDetected?: boolean;
  durationMs?: number;
}

export interface FrontierPushEvent {
  id: string;
  ts: number;
  kind: "new_order" | "aftersale_alert" | "todo_update" | "export_ready" | "urgent_ship" | "other";
  summary: string;
  rawType?: string;
  taskId?: string;
  todoNum?: number;
}

export interface DoudianExportTriggerResult {
  ok: boolean;
  reportKind: DoudianExportReportKind;
  status: "downloaded" | "queued" | "needs_human_verify" | "cooldown" | "failed";
  verifyType?: string;
  exportPageUrl?: string;
  taskId?: string;
  fileName?: string;
  savedPath?: string;
  reason?: string;
}

export type DoudianPublishAction = "save_draft" | "pause_before_publish" | "submit_publish";

export type DoudianShipMode =
  | { kind: "spot"; hours: 24 | 48 }
  | { kind: "presale"; days: number };

export interface DoudianListingSkuSpec {
  specLabel?: string;
  skuCode: string;
  priceFen: number;
  initialSafeStock: number;
}

export interface DoudianListingDraftSpec {
  skuCode: string;
  templateProductId: string;
  leafCategoryId: string;
  title: string;
  mainImagePaths: string[];
  detailImagePaths: string[];
  shipMode: DoudianShipMode;
  skus: DoudianListingSkuSpec[];
  publishAction: DoudianPublishAction;
}

export interface DoudianListingReadback {
  title: string;
  skuCodes: string[];
  pricesFen: number[];
  stocks: number[];
}

export interface DoudianListingResult {
  ok: boolean;
  driver: ChannelDriverKind;
  mode: "SaveDraft" | "ReadyForHumanPublish" | "SubmittedForReview" | "XlsxFallback";
  productId?: string;
  readbackVerified: DoudianListingReadback;
  warnings?: string[];
  fallbackXlsxFileName?: string;
}

export interface StockSyncTarget {
  productId?: string;
  skuCode: string;
  targetStock: number;
  currentShelfStock?: number;
  /** When false, never auto-increase shelf stock (only emergency decrease to prevent overselling). */
  allowAutoIncrease?: boolean;
}

export interface StockSyncResult {
  driver: ChannelDriverKind;
  updated: number;
  skippedAligned: number;
  readbackMismatches: string[];
  details: Array<{
    skuCode: string;
    productId?: string;
    previousStock?: number;
    targetStock: number;
    action: "updated" | "skipped_aligned" | "skipped_not_found" | "mismatch" | "xlsx_fallback";
    message?: string;
  }>;
}

export interface OrdersPullResult {
  driver: ChannelDriverKind;
  ordersCount: number;
  aftersalesCount: number;
  skippedClosedAftersales: number;
  highRiskMakingRefunds: string[];
  /** Optional pre-fetched fulfillment cards keyed by externalOrderId so AutopilotEngine avoids duplicate lookups. */
  highRiskMakingRefundCards?: Record<string, OrderFulfillmentCard>;
  captureMetrics?: {
    orderPagesCaptured?: number;
    orderPageSize?: number;
    orderStopReason?: string;
    orderCaptureMethod?: "direct_fetch" | "passive_cdp" | "scheduled_csv" | "delta_skipped";
    aftersalePagesCaptured?: number;
    aftersalePageSize?: number;
    aftersaleStopReason?: string;
    aftersaleCaptureMethod?: "direct_fetch" | "passive_cdp" | "scheduled_csv" | "delta_skipped";
    aftersaleWatermarkSec?: number;
    deltaProbeShortCircuited?: boolean;
    durationMs?: number;
  };
  overflowWarning?: {
    overflow: boolean;
    recommendedMode: "page_json" | "scheduled_csv";
    reason?: string;
    utilizationPct: number;
  };
  committedSummary?: {
    createdPackages: number;
    mergedOrders: number;
    cancelledPreMake: number;
    autoDispatchedCount?: number;
    cancelPickupPendingPackageIds?: string[];
  };
}

export interface DispatchWaveOptions {
  singleWeaverId?: string;
  mode?: "assist_fill" | "confirm_once" | "full_auto";
  overrideMaxFreightFen?: number;
}

export interface DispatchWaveResult {
  driver: ChannelDriverKind;
  dispatchedWeavers: number;
  capturedWaybills: number;
  blockedExceptions: number;
  awaitingConfirmWeaverId?: string;
  details?: Array<{
    weaverId: string;
    weaverNo: string;
    outcome: "submitted" | "awaiting_confirm" | "assist_filled" | "blocked" | "skipped";
    reason?: string;
    trackingNos?: string[];
  }>;
}

export interface ParcelsReconcileResult {
  driver: ChannelDriverKind;
  newlyPickedUp: number;
  newlySigned: number;
  pickupScheduledOnly: number;
  anomaliesReported: number;
  billsReconciled: number;
  billsNotFound: number;
}

export type WeaverAddressSyncAction =
  | {
      kind: "prefill_new";
      weaverId: string;
      weaverNo?: string;
      alias?: string;
      contactPhone?: string;
      province?: string;
      city?: string;
      district?: string;
      detail?: string;
      smartFillLine?: string;
    }
  | {
      kind: "verify_delete_3locks";
      weaverId?: string;
      weaverNo: string;
      inFlightPackageCount?: number | null;
    };

export interface WeaverAddressSyncResult {
  driver: ChannelDriverKind;
  readyForSmsInput?: boolean;
  safeToDelete?: boolean;
  blockReason?: string;
  addAddressBlockedToday?: boolean;
  normalAddressCount?: number;
  locks?: Array<{ lockNo: 1 | 2 | 3; label: string; passed: boolean; detail: string }>;
}

export interface SalesChannelPort {
  readonly driverKind: ChannelDriverKind;

  /** 1. 建品：黄金母版克隆直达 + 硬锁商家编码读回校验（附官方 .xlsx 导出） */
  createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult>;

  /** 2. 控库存：按织女实时净可用工时与免税红线，免审校准在架库存 */
  syncProductSafeStocks(targets: StockSyncTarget[]): Promise<StockSyncResult>;

  /** 3. 抓单与拦退：CDP 旁路读取订单 + 售后成对原子入库 */
  pullOrdersAndAftersales(): Promise<OrdersPullResult>;

  /** 4. 在线寄件与秒回运单：发前现扫退单 + 5 重数学硬锁 + 500ms 双快照 + 回读运单 */
  executeDispatchWave(opts?: DispatchWaveOptions): Promise<DispatchWaveResult>;

  /** 5. 揽收/异常/双笔运费对账：仅认 collectTime > 0 为真揽收 + 运费结算聚合 */
  reconcileParcelsAndBills(): Promise<ParcelsReconcileResult>;

  /** 6. 织女地址池穿透：新建预填等短信码 / JSON 3 锁安全删旧 */
  prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult>;
}

/** 抖店黄金母版默认配置（个体店专用 [母版勿删]）。 */
export const DEFAULT_DOUDIAN_GOLDEN_TEMPLATE = Object.freeze({
  templateProductId: "3858030749064233873",
  leafCategoryId: "1000005698",
  markerTag: "[母版勿删]",
});

export const DOUDIAN_TITLE_MIN_BYTES = 15;
export const DOUDIAN_TITLE_MAX_BYTES = 60;

/** 抖店平台违禁极限词 + 无限天真业务合规红线禁用词。 */
export const DOUDIAN_FORBIDDEN_TITLE_WORDS: readonly string[] = Object.freeze([
  "零抽佣",
  "公益",
  "慈善",
  "助残",
  "儿童玩具",
  "婴幼儿玩具",
  "国家级",
  "世界级",
  "最高级",
  "第一品牌",
  "全网第一",
  "全网最低",
  "最便宜",
  "绝对",
  "极品",
  "顶级",
  "万能",
  "秒杀全网",
]);

const SKU_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/;

/**
 * 按抖店发品页 `#pg-title-input` 实测规则计算标题双字节长度：
 * ASCII 字符（<= 0x7F）计 1 字节，中文/全角等非 ASCII 字符计 2 字节。
 */
export function computeDoudianTitleByteLength(title: string): number {
  let bytes = 0;
  for (const ch of String(title ?? "").trim()) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp <= 0x7f ? 1 : 2;
  }
  return bytes;
}

/** 检测标题中命中的合规红线词或极限词。 */
export function findForbiddenTitleWords(title: string): string[] {
  const clean = String(title ?? "").trim();
  if (!clean) return [];
  const hits: string[] = [];
  for (const word of DOUDIAN_FORBIDDEN_TITLE_WORDS) {
    if (clean.includes(word)) hits.push(word);
  }
  return hits;
}

export interface ListingPricingGuardInput {
  craftFeeFen: number;
  materialCostFen: number;
  yarnPoolAccrualFen: number;
  weaverShipShareFen?: number;
  platformOverheadFen?: number;
}

export interface DoudianListingValidationResult {
  valid: boolean;
  byteLen: number;
  forbiddenWords: string[];
  errors: string[];
  warnings: string[];
}

/**
 * 建品前 3 道确定性硬预检：
 * 1) 标题双字节长度锁（15–60 字节，约 8–30 汉字）；
 * 2) 合规红线词 / 极限词锁；
 * 3) SKU 编码 + 线材池不亏空与售价覆盖锁。
 */
export function validateDoudianListingDraft(
  spec: DoudianListingDraftSpec,
  pricingGuard?: ListingPricingGuardInput,
): DoudianListingValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const title = String(spec.title ?? "").trim();
  const byteLen = computeDoudianTitleByteLength(title);
  if (byteLen < DOUDIAN_TITLE_MIN_BYTES) {
    const needChars = Math.ceil((DOUDIAN_TITLE_MIN_BYTES - byteLen) / 2);
    errors.push(`商品标题仅 ${byteLen} 字节，低于抖店下限 ${DOUDIAN_TITLE_MIN_BYTES} 字节（至少还差约 ${needChars} 个汉字）`);
  } else if (byteLen > DOUDIAN_TITLE_MAX_BYTES) {
    const overChars = Math.ceil((byteLen - DOUDIAN_TITLE_MAX_BYTES) / 2);
    errors.push(`商品标题共 ${byteLen} 字节，超出抖店上限 ${DOUDIAN_TITLE_MAX_BYTES} 字节（需删减约 ${overChars} 个汉字）`);
  }

  const forbiddenWords = findForbiddenTitleWords(title);
  if (forbiddenWords.length > 0) {
    errors.push(`商品标题包含违规/红线禁用词：${forbiddenWords.join("、")}`);
  }

  const skuCode = String(spec.skuCode ?? "").trim();
  if (!SKU_CODE_RE.test(skuCode)) {
    errors.push(`商家编码 skuCode 格式非法（须为 3–40 位字母/数字/横杠/下划线）：${skuCode || "(空)"}`);
  }

  if (!String(spec.templateProductId ?? "").trim()) {
    errors.push("缺少黄金母版商品 ID（templateProductId）");
  }
  if (!String(spec.leafCategoryId ?? "").trim()) {
    errors.push("缺少母版叶子类目 ID（leafCategoryId）");
  }

  if (!Array.isArray(spec.skus) || spec.skus.length === 0) {
    errors.push("至少需要配置 1 个商品规格 SKU");
  } else {
    const seenSkuCodes = new Set<string>();
    for (let i = 0; i < spec.skus.length; i++) {
      const s = spec.skus[i]!;
      const code = String(s.skuCode ?? "").trim();
      if (!SKU_CODE_RE.test(code)) {
        errors.push(`第 ${i + 1} 个规格的商家编码非法：${code || "(空)"}`);
      } else if (seenSkuCodes.has(code)) {
        errors.push(`规格商家编码重复：${code}`);
      } else {
        seenSkuCodes.add(code);
      }
      if (!Number.isSafeInteger(s.priceFen) || s.priceFen <= 0) {
        errors.push(`规格 ${code || i + 1} 售价须为正整数分`);
      }
      if (!Number.isSafeInteger(s.initialSafeStock) || s.initialSafeStock < 0) {
        errors.push(`规格 ${code || i + 1} 初始库存须为非负整数`);
      }
    }
  }

  if (spec.shipMode.kind === "presale") {
    if (!Number.isSafeInteger(spec.shipMode.days) || spec.shipMode.days < 2 || spec.shipMode.days > 45) {
      errors.push(`预售发货天数须为 2–45 天的整数（当前：${spec.shipMode.days}）`);
    }
  } else if (spec.shipMode.hours !== 24 && spec.shipMode.hours !== 48) {
    errors.push("现货发货时效仅支持 24 或 48 小时");
  }

  if (pricingGuard) {
    const {
      craftFeeFen,
      materialCostFen,
      yarnPoolAccrualFen,
      weaverShipShareFen = 300,
      platformOverheadFen = 0,
    } = pricingGuard;
    if (yarnPoolAccrualFen < materialCostFen) {
      errors.push(
        `线材池计提（¥${(yarnPoolAccrualFen / 100).toFixed(2)}）低于 BOM 核算材料费（¥${(materialCostFen / 100).toFixed(2)}），严防线材池亏空`,
      );
    }
    const minPriceFen = craftFeeFen + yarnPoolAccrualFen + weaverShipShareFen + platformOverheadFen;
    for (const s of spec.skus ?? []) {
      if (Number.isSafeInteger(s.priceFen) && s.priceFen < minPriceFen) {
        errors.push(
          `规格 ${s.skuCode} 售价（¥${(s.priceFen / 100).toFixed(2)}）低于成本底线（工价+线材池+织女运费分摊+平台杂费 = ¥${(minPriceFen / 100).toFixed(2)}）`,
        );
      }
    }
  }

  if (!Array.isArray(spec.mainImagePaths) || spec.mainImagePaths.length === 0) {
    warnings.push("未提供本地主图路径，抖店克隆建品时将保留母版主图或需人工补传");
  } else if (spec.mainImagePaths.length < 3) {
    warnings.push(`当前仅 ${spec.mainImagePaths.length} 张主图，建议配齐 3–5 张 1:1 主图提升商品卡转化`);
  }

  return {
    valid: errors.length === 0,
    byteLen,
    forbiddenWords,
    errors,
    warnings,
  };
}

/** 构造母版克隆直达 URL，彻底绕过商品列表页与渠道品诱导弹窗。 */
export function buildDoudianTemplateCloneUrl(templateProductId: string, leafCategoryId: string): string {
  const copyId = String(templateProductId ?? "").trim();
  const cid = String(leafCategoryId ?? "").trim();
  if (!copyId || !cid) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "母版商品 ID 与叶子类目 ID 均不能为空");
  }
  const params = new URLSearchParams({
    copyid: copyId,
    cid,
    entrance: "copy",
  });
  return `https://fxg.jinritemai.com/ffa/g/create?${params.toString()}`;
}

export interface TaxBrakeStockResult {
  adjustedSafeQty: number;
  craftCapQty: number;
  readyStockQty: number;
  brakeLevel: "normal" | "throttle" | "hard_stop";
  reason?: string;
}

/**
 * 个体户小规模月度免税红线自动刹车算法（默认预警 ¥80,000，硬刹 ¥95,000，月限 ¥100,000）：
 * - < ¥80,000：全额释放安全产能；
 * - ¥80,000 ~ ¥95,000：按剩余安全额度占预警区间的比例线性收窄新增排产上限，且不超过剩余额度可售件数；
 * - >= ¥95,000：新增排产水位压至 0（仅允许消化已有现货余货或提示切企业店）。
 */
export function computeTaxBrakeSafeStock(input: {
  baseSafeQty: number;
  readyStockQty: number;
  currentMonthSalesFen: number;
  unitPriceFen: number;
  warnThresholdFen?: number;
  hardStopFen?: number;
}): TaxBrakeStockResult {
  const ready = Math.max(0, Math.floor(input.readyStockQty));
  const baseCraft = Math.max(0, Math.floor(input.baseSafeQty) - ready);
  const sales = Math.max(0, Math.floor(input.currentMonthSalesFen));
  const warn = input.warnThresholdFen ?? 8_000_000;
  const hardStop = input.hardStopFen ?? 9_500_000;
  const price = Math.max(1, Math.floor(input.unitPriceFen));

  if (sales >= hardStop) {
    return {
      adjustedSafeQty: ready,
      craftCapQty: 0,
      readyStockQty: ready,
      brakeLevel: "hard_stop",
      reason: `本月已确认销售额 ¥${(sales / 100).toFixed(2)} 已达免税硬刹线 ¥${(hardStop / 100).toFixed(2)}，新增排产水位已自动压至 0（仅售现货或请切企业店）`,
    };
  }
  if (sales >= warn) {
    const span = Math.max(1, hardStop - warn);
    const remainingFen = Math.max(0, hardStop - sales);
    const ratio = remainingFen / span;
    const byRatio = Math.floor(baseCraft * ratio);
    const byQuota = Math.floor(remainingFen / price);
    const craftCapQty = Math.max(0, Math.min(baseCraft, byRatio, byQuota));
    return {
      adjustedSafeQty: ready + craftCapQty,
      craftCapQty,
      readyStockQty: ready,
      brakeLevel: "throttle",
      reason: `本月已确认销售额 ¥${(sales / 100).toFixed(2)} 超过 80% 预警线，排产挂车上限已按剩余额度自动收窄至 ${craftCapQty} 件`,
    };
  }
  return {
    adjustedSafeQty: ready + baseCraft,
    craftCapQty: baseCraft,
    readyStockQty: ready,
    brakeLevel: "normal",
  };
}
