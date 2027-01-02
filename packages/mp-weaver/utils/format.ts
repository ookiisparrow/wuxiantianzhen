import { fenToYuanText, readErrorCode, type WeaverPackageRaw } from "./cloud";
import { DAY_MS, toCstDate } from "./sharedPrimitives";

export const APP_VERSION = "1.1.1";
export const APP_BUILD_DATE = "2026-12-31";
export const WEAVER_APP_VERSION_TEXT = `无限天真 · v${APP_VERSION}`;
export const REVIEWER_ENTRY_TAP_WINDOW_MS = 1800;
export const REVIEWER_ENTRY_REQUIRED_TAPS = 5;

export type YarnColorMeta = { code: string; name: string; hex: string };
export type FormattedPackage = {
  _id: string; channel: "mp_wechat" | "douyin_online"; status: string; queueSeq?: number; reviewMode: string;
  isReadyStockReuse: boolean; bagQrCode: string; bagShortDisplay: string; shipmentStatus: string; boundTrackingNo: string; trackingLast4: string;
  expectedPickupText: string; courierName: string; courierPhone: string; reshipRequested: boolean; earlyRefundPending: boolean; pendingStockQc: boolean; isStallPrompted: boolean;
  photoManualCheck: boolean;
  stockQcReviewStatus?: "pending" | "needs_admin" | "rejected";
  aftersaleState: string; aftersaleNoticeText: string; isFrozen: boolean; hasRejectionHint: boolean; rejectTagsText: string; rejectReasonText: string; rejectBannerText: string;
  labelVerified: boolean; buyerProvince: string; buyerCity: string; title: string; totalQty: number; craftFen: number;
  craftYuan: string; craftYuanShort: string; colorDots: YarnColorMeta[]; yarnNamesText: string; dueText: string;
  offerExpireAt?: number; stepIndex: number; statusText: string; isHeadMaking: boolean;
};

const SWATCH_ROWS: ReadonlyArray<readonly [string, string, string, string]> = [
  ["YARN-WHITE-01", "白", "奶白", "#FAF8F3"], ["YARN-PINK-02", "粉", "粉色", "#EBB7BE"], ["YARN-CREAM-03", "米", "米黄", "#E6DAC7"],
  ["YARN-TAN-04", "浅棕", "浅棕", "#B47449"], ["YARN-RED-05", "红", "大红", "#B85542"], ["YARN-YELLOW-06", "黄", "鹅黄", "#EED27E"],
  ["YARN-GREEN-07", "绿", "浅绿", "#7B9C87"], ["YARN-BLUE-08", "蓝", "浅蓝", "#88A4B8"], ["YARN-PURPLE-09", "紫", "浅紫", "#AEA0B8"],
  ["YARN-GRAY-10", "灰", "浅灰", "#C5C7CC"], ["YARN-BROWN-11", "深棕", "深棕", "#5A4438"], ["YARN-BLACK-12", "黑", "黑色", "#2B2D33"],
];
export const YARN_SWATCH_MAP: Readonly<Record<string, { name: string; hex: string }>> = Object.fromEntries(SWATCH_ROWS.map(([c, , name, hex]) => [c, { name, hex }]));

export function resolveYarnSwatch(code: string, fallbackName?: string): YarnColorMeta {
  if (YARN_SWATCH_MAP[code]) return { code, ...YARN_SWATCH_MAP[code]! };
  const key = `${code} ${fallbackName || ""}`.toLowerCase();
  const row = SWATCH_ROWS.find(([, kw]) => key.includes(kw));
  return row ? { code, name: fallbackName || row[2], hex: row[3] } : { code, name: fallbackName || code, hex: "#D4DCE8" };
}

export const PICKUP_OPEN_MINUTE_OF_DAY_CST = 8 * 60 + 30;
export const STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST = 15 * 60 + 25;

export function computeLocalDouyinPickupEtaText(nowMs = Date.now()): string {
  const cst = toCstDate(nowMs);
  const m = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  return m < PICKUP_OPEN_MINUTE_OF_DAY_CST
    ? "预计今天上午 9 点后上门取件"
    : m <= STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST
      ? "预计今天下午 5 点前上门取件"
      : "已过今天取件时间，明天上午上门取件";
}

export function formatDueDateText(dueAt?: number, isReadyStockReuse?: boolean): string {
  if (isReadyStockReuse) return "现成款式直接装袋 · 今天内装袋寄出";
  if (!dueAt || !Number.isFinite(dueAt)) return "3 天内做好";
  const d = new Date(dueAt);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日前做好`;
}

export const formatShortYuan = (fen: number): string => { const n = Number.isFinite(fen) ? fen : 0; return n % 100 === 0 ? String(Math.round(n / 100)) : fenToYuanText(n); };

export type FormattedIncomeEntry = { packageId: string; title: string; qty: number; craftYuanShort: string; subText: string; valClass: string };

export function formatWeaverIncomeEntry(
  e: { packageId: string; title?: string; qty?: number; craftFeeFen?: number; paidCraftFeeFen?: number; returnPayoutStage?: string; status: string },
  hasBankCard: boolean,
): FormattedIncomeEntry {
  const craftFen = Math.max(0, Number(e.craftFeeFen || 0));
  const paidFen = Math.max(0, Math.min(craftFen, Number(e.paidCraftFeeFen || 0)));
  const payoutSuffix = hasBankCard ? "等待下个打款日自动打款" : "绑卡后一并打款";
  let subText: string;
  let valClass: string;
  if (e.status === "signed") {
    subText = "买家已签收 · 满 7 天计入待打款";
    valClass = "c-muted";
  } else if (
    e.status === "settled" ||
    (e.status === "returned" && (e.returnPayoutStage === "settled" || (craftFen > 0 && paidFen >= craftFen)))
  ) {
    subText = "已打款到你的收款储蓄卡";
    valClass = "c-ok";
  } else if (
    e.status === "returned" &&
    (e.returnPayoutStage === "partial_paid" || (paidFen > 0 && paidFen < craftFen))
  ) {
    subText = `已打款 ¥${formatShortYuan(paidFen)} · 剩余 ¥${formatShortYuan(craftFen - paidFen)} ${payoutSuffix}`;
    valClass = "c-brand";
  } else if (e.status === "returned") {
    const prefix = e.returnPayoutStage === "advance_unpaid"
      ? "退货先付一半"
      : e.returnPayoutStage === "resale_unpaid"
        ? "退货重卖手工费"
        : "退货处理中";
    subText = `${prefix} · ${payoutSuffix}`;
    valClass = "c-brand";
  } else {
    subText = `已满 7 天 · ${payoutSuffix}`;
    valClass = "c-brand";
  }
  return {
    packageId: e.packageId,
    title: e.title || "手工挂件",
    qty: Number(e.qty || 1),
    craftYuanShort: formatShortYuan(craftFen),
    subText,
    valClass,
  };
}

export function formatPauseUntilLabel(pauseUntil?: number, nowMs = Date.now()): string {
  if (!pauseUntil || !Number.isFinite(pauseUntil) || pauseUntil <= nowMs) return "手动恢复前暂停";
  const t = toCstDate(pauseUntil), tm = toCstDate(nowMs + DAY_MS);
  return t.getUTCFullYear() === tm.getUTCFullYear() && t.getUTCMonth() === tm.getUTCMonth() && t.getUTCDate() === tm.getUTCDate()
    ? "明早 8 点自动恢复"
    : `${t.getUTCMonth() + 1} 月 ${t.getUTCDate()} 日自动恢复`;
}

export function safeDecodeQueryParam(raw: unknown): string {
  const str = typeof raw === "string" ? raw : "";
  if (!str) return "";
  try { return decodeURIComponent(str); } catch { return str; }
}

export function shouldShowLoadError(err: unknown): boolean {
  const code = readErrorCode(err);
  return code !== "UNAUTHORIZED" && code !== "FORBIDDEN" && code !== "PHONE_REQUIRED";
}

export const shortBagTail = (code: string): string => /(\d{3})$/.exec(code)?.[1] || code || "待贴号";

export function formatRejectBannerDetail(rejectTagsText: string, rejectReasonText: string): string {
  const tags = String(rejectTagsText || "").trim();
  const reason = String(rejectReasonText || "").trim();
  if (tags && reason) {
    if (reason === tags || reason.includes(tags)) return reason;
    if (tags.includes(reason)) return tags;
    return `${tags} · ${reason}`;
  }
  return tags || reason || "请调整后重拍上传";
}

export function formatPackageForV10(p: WeaverPackageRaw): FormattedPackage {
  const items = Array.isArray(p.itemsSnapshot) ? p.itemsSnapshot : [];
  const title = items.length > 1
    ? items.map((it) => `${it.skuName || it.skuCode || "手工挂件"}${Number(it.qty || 1) > 1 ? `×${it.qty}` : ""}`).join(" + ")
    : items[0]?.skuName || items[0]?.skuCode || "手工挂件";
  const isPendingStockQc = p.status === "cancelled_made" && Boolean(p.pendingStockQcAt);
  const stockQcReviewStatus = isPendingStockQc ? p.stockQcReviewStatus : undefined;
  const rawRejectTags = isPendingStockQc ? (p.stockQcRejectPartTags || p.latestRejectPartTags || []) : (p.latestRejectPartTags || []);
  const rawRejectReason = isPendingStockQc ? (p.stockQcRejectReason ?? p.latestRejectReason ?? "") : (p.latestRejectReason || "");
  const rejectTagsText = rawRejectTags.map((t) => String(t || "").trim()).filter(Boolean).join("、");
  const rejectReasonText = String(rawRejectReason || "").trim();
  const totalQty = items.reduce((s, it) => s + Number(it.qty || 1), 0);
  const craftFen = items.reduce((s, it) => s + Number(it.craftFeeFen || 0) * Number(it.qty || 1), 0);
  const seen = new Set<string>(), colorDots: YarnColorMeta[] = [];
  for (const it of items) for (const bom of it.yarnBomSnapshot || []) {
    const code = String(bom.yarnCode || "");
    if (code && !seen.has(code)) { seen.add(code); colorDots.push(resolveYarnSwatch(code)); }
  }
  const channel: "mp_wechat" | "douyin_online" = p.channel === "douyin_online" ? "douyin_online" : "mp_wechat";
  const bagQrCode = String(p.bagQrCode || "").trim(), sp = p.shipmentPreview;
  const boundTrackingNo = String(sp?.trackingNo || "").trim(), labelVerified = Boolean(sp?.labelVerifiedAt);
  const photoManualCheck = Boolean(
    (p.status === "photo_review" && p.photoManualCheck)
    || (isPendingStockQc && (stockQcReviewStatus === "needs_admin" || p.photoManualCheck)),
  );
  const stockStatusText = !p.pendingStockQcAt
    ? "已取消"
    : stockQcReviewStatus === "needs_admin"
      ? "人工核对中"
      : stockQcReviewStatus === "pending"
        ? "照片查看中"
        : stockQcReviewStatus === "rejected"
          ? "需调整重拍"
          : "待交图入成品库";
  const statusMap: Record<string, string> = {
    offered: "待确认", making: p.queueSeq === 1 ? "正在做" : `排在第 ${p.queueSeq || 2} 位`, photo_review: photoManualCheck ? "人工核对中" : "照片查看中",
    awaiting_seal: "照片已通过",
    cancelled_made: stockStatusText,
    ready_to_ship: channel === "douyin_online"
      ? (labelVerified ? "面单已核对" : "等快递上门")
      : String(sp?.status || "") === "pickup_scheduled" ? "已约上门取件"
        : String(sp?.status || "") === "in_transit" ? "已寄出"
          : "待预约上门取件",
  };
  const asState = String(p.aftersaleState || "");
  const isFrozen = Boolean(p.earlyRefundPendingAt) || Boolean(asState && asState !== "resolved");
  const aftersaleNoticeText = asState === "pending_review" ? "买家申请退单，请先别寄出，等客服通知"
    : asState === "cancel_pickup_pending" ? "买家已退单，不用交给快递员，留着下次卖"
    : asState === "in_transit_intercept" || asState === "signed_return_pending" ? "买家申请退货，客服正在处理中" : "";
  return {
    _id: p._id, channel, status: p.status, ...(p.queueSeq !== undefined ? { queueSeq: p.queueSeq } : {}),
    reviewMode: p.reviewMode || "required", isReadyStockReuse: Boolean(p.isReadyStockReuse), bagQrCode,
    bagShortDisplay: shortBagTail(bagQrCode), shipmentStatus: String(sp?.status || "").trim(), boundTrackingNo,
    trackingLast4: boundTrackingNo.length >= 4 ? boundTrackingNo.slice(-4) : boundTrackingNo,
    expectedPickupText: String(sp?.expectedPickupText || "").trim() || (channel === "douyin_online" && p.status === "ready_to_ship" ? computeLocalDouyinPickupEtaText() : ""),
    courierName: String(sp?.courierName || "").trim(), courierPhone: String(sp?.courierPhone || sp?.stationPhone || "").trim(),
    reshipRequested: Boolean(sp?.reshipRequestedAt), earlyRefundPending: Boolean(p.earlyRefundPendingAt), pendingStockQc: Boolean(p.pendingStockQcAt), isStallPrompted: Boolean(p.stallPromptedAt),
    photoManualCheck,
    ...(stockQcReviewStatus ? { stockQcReviewStatus } : {}),
    aftersaleState: asState, aftersaleNoticeText, isFrozen, hasRejectionHint: Boolean(rejectTagsText || rejectReasonText || stockQcReviewStatus === "rejected"),
    rejectTagsText, rejectReasonText, rejectBannerText: formatRejectBannerDetail(rejectTagsText, rejectReasonText), labelVerified, buyerProvince: p.buyerProvince || "", buyerCity: p.buyerCity || "",
    title, totalQty, craftFen, craftYuan: fenToYuanText(craftFen), craftYuanShort: formatShortYuan(craftFen),
    colorDots, yarnNamesText: colorDots.map((c) => c.name).join(" · "), dueText: formatDueDateText(p.dueAt, p.isReadyStockReuse),
    ...(typeof p.offerExpireAt === "number" && Number.isFinite(p.offerExpireAt) ? { offerExpireAt: p.offerExpireAt } : {}),
    stepIndex: p.status === "photo_review" || (isPendingStockQc && (stockQcReviewStatus === "pending" || stockQcReviewStatus === "needs_admin"))
      ? 2
      : p.status === "awaiting_seal" || p.status === "ready_to_ship" ? 3 : 1,
    statusText: statusMap[p.status] || p.status, isHeadMaking: p.status === "making" && p.queueSeq === 1 && !isFrozen,
  };
}

export function syncWeaverTabBadges(offerCount: number, redeemableSkeins: number): void {
  if (!wx?.setTabBarBadge || !wx?.removeTabBarBadge) return;
  try {
    for (const [index, count] of [[0, offerCount], [2, redeemableSkeins]] as const) {
      if (count > 0) wx.setTabBarBadge({ index, text: String(count > 99 ? "99+" : count) });
      else wx.removeTabBarBadge({ index });
    }
  } catch (err) {
    console.warn("[format] syncWeaverTabBadges failed:", err);
  }
}
