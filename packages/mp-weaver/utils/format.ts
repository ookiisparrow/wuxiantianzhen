import { fenToYuanText, type WeaverPackageRaw } from "./cloud";

export const WEAVER_APP_VERSION_TEXT = "无限天真 · v1.0.2";
export const REVIEWER_ENTRY_TAP_WINDOW_MS = 1800;
export const REVIEWER_ENTRY_REQUIRED_TAPS = 5;

export interface YarnColorMeta {
  code: string;
  name: string;
  hex: string;
}

export interface FormattedPackage {
  _id: string;
  channel: "mp_wechat" | "douyin_online";
  status: string;
  queueSeq?: number;
  reviewMode: string;
  isReadyStockReuse: boolean;
  bagQrCode: string;
  bagShortDisplay: string;
  boundTrackingNo: string;
  trackingLast4: string;
  expectedPickupText: string;
  courierName: string;
  courierPhone: string;
  reshipRequested: boolean;
  earlyRefundPending: boolean;
  aftersaleState: string;
  aftersaleNoticeText: string;
  hasRejectionHint: boolean;
  rejectTagsText: string;
  rejectReasonText: string;
  labelVerified: boolean;
  buyerProvince: string;
  buyerCity: string;
  title: string;
  totalQty: number;
  craftFen: number;
  craftYuan: string;
  craftYuanShort: string;
  colorDots: YarnColorMeta[];
  yarnNamesText: string;
  dueText: string;
  offerExpireAt?: number;
  stepIndex: number;
  statusText: string;
  isHeadMaking: boolean;
}

const SWATCH_ROWS: ReadonlyArray<readonly [string, string, string, string]> = [
  ["YARN-WHITE-01", "白", "奶白", "#FAF8F3"],
  ["YARN-PINK-02", "粉", "粉色", "#EBB7BE"],
  ["YARN-CREAM-03", "米", "米黄", "#E6DAC7"],
  ["YARN-TAN-04", "浅棕", "浅棕", "#B47449"],
  ["YARN-RED-05", "红", "大红", "#B85542"],
  ["YARN-YELLOW-06", "黄", "鹅黄", "#EED27E"],
  ["YARN-GREEN-07", "绿", "浅绿", "#7B9C87"],
  ["YARN-BLUE-08", "蓝", "浅蓝", "#88A4B8"],
  ["YARN-PURPLE-09", "紫", "浅紫", "#AEA0B8"],
  ["YARN-GRAY-10", "灰", "浅灰", "#C5C7CC"],
  ["YARN-BROWN-11", "深棕", "深棕", "#5A4438"],
  ["YARN-BLACK-12", "黑", "黑色", "#2B2D33"],
];

export const YARN_SWATCH_MAP: Readonly<Record<string, { name: string; hex: string }>> = Object.fromEntries(
  SWATCH_ROWS.map(([code, , name, hex]) => [code, { name, hex }]),
);

export function resolveYarnSwatch(code: string, fallbackName?: string): YarnColorMeta {
  const hit = YARN_SWATCH_MAP[code];
  if (hit) return { code, ...hit };
  const key = `${code} ${fallbackName || ""}`.toLowerCase();
  const row = SWATCH_ROWS.find(([, kw]) => key.includes(kw));
  return row ? { code, name: fallbackName || row[2], hex: row[3] } : { code, name: fallbackName || code, hex: "#D4DCE8" };
}

export function computeLocalDouyinPickupEtaText(nowMs = Date.now()): string {
  const CST_MS = 8 * 60 * 60 * 1000;
  const cst = new Date(nowMs + CST_MS);
  const minuteOfDay = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  if (minuteOfDay < 8 * 60 + 30) return "预计今天上午 9 点后上门取件";
  if (minuteOfDay <= 16 * 60 + 45) return "预计今天下午 5 点前上门取件";
  return "已过今天取件时间，明天上午上门取件";
}

export function formatDueDateText(dueAt?: number, isReadyStockReuse?: boolean): string {
  if (isReadyStockReuse) return "现成款式直接装袋 · 今天内装袋寄出";
  if (!dueAt || !Number.isFinite(dueAt)) return "3 天内做好";
  const d = new Date(dueAt);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日前做好`;
}

export const formatShortYuan = (fen: number): string => {
  const n = Number.isFinite(fen) ? fen : 0;
  return n % 100 === 0 ? String(Math.round(n / 100)) : fenToYuanText(n);
};

export function formatPauseUntilLabel(pauseUntil?: number, nowMs = Date.now()): string {
  if (!pauseUntil || !Number.isFinite(pauseUntil) || pauseUntil <= nowMs) return "手动恢复前暂停";
  const CST_MS = 8 * 60 * 60 * 1000;
  const target = new Date(pauseUntil + CST_MS);
  const tomorrow = new Date(nowMs + CST_MS + 24 * 60 * 60 * 1000);
  if (
    target.getUTCFullYear() === tomorrow.getUTCFullYear() &&
    target.getUTCMonth() === tomorrow.getUTCMonth() &&
    target.getUTCDate() === tomorrow.getUTCDate()
  ) {
    return "明早 8 点自动恢复";
  }
  return `${target.getUTCMonth() + 1} 月 ${target.getUTCDate()} 日自动恢复`;
}

export function safeDecodeQueryParam(raw: unknown): string {
  const str = typeof raw === "string" ? raw : "";
  if (!str) return "";
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

export function shouldShowLoadError(err: unknown): boolean {
  const code = String((err as any)?.code || "");
  return code !== "UNAUTHORIZED" && code !== "FORBIDDEN" && code !== "PHONE_REQUIRED";
}

export function formatPackageForV10(p: WeaverPackageRaw): FormattedPackage {
  const items = Array.isArray(p.itemsSnapshot) ? p.itemsSnapshot : [];
  const first = items[0];
  const title = items.length > 1
    ? items.map((it) => `${it.skuName || it.skuCode || "手工挂件"}${Number(it.qty || 1) > 1 ? `×${it.qty}` : ""}`).join(" + ")
    : first?.skuName || first?.skuCode || "手工挂件";
  const rejectTags = (p.latestRejectPartTags || []).map((t) => String(t || "").trim()).filter(Boolean);
  const rejectTagsText = rejectTags.join("、");
  const rejectReasonText = String(p.latestRejectReason || "").trim();
  const hasRejectionHint = Boolean(rejectTagsText || rejectReasonText);
  const totalQty = items.reduce((s, it) => s + Number(it.qty || 1), 0);
  const craftFen = items.reduce((s, it) => s + Number(it.craftFeeFen || 0) * Number(it.qty || 1), 0);
  const seen = new Set<string>();
  const colorDots: YarnColorMeta[] = [];
  for (const it of items) {
    for (const bom of it.yarnBomSnapshot || []) {
      const code = String(bom.yarnCode || "");
      if (code && !seen.has(code)) {
        seen.add(code);
        colorDots.push(resolveYarnSwatch(code));
      }
    }
  }
  const channel: "mp_wechat" | "douyin_online" = p.channel === "douyin_online" ? "douyin_online" : "mp_wechat";
  const bagQrCode = String(p.bagQrCode || "").trim();
  const boundTrackingNo = String(p.shipmentPreview?.trackingNo || "").trim();
  const labelVerified = Boolean(p.shipmentPreview?.labelVerifiedAt);
  const statusMap: Record<string, string> = {
    offered: "待确认",
    making: p.queueSeq === 1 ? "正在做" : `排在第 ${p.queueSeq || 2} 位`,
    photo_review: "照片查看中",
    awaiting_seal: "照片已通过",
    ready_to_ship: channel === "douyin_online" ? (labelVerified ? "面单已核对" : "等快递上门") : "已约上门取件",
  };
  return {
    _id: p._id,
    channel,
    status: p.status,
    ...(p.queueSeq !== undefined ? { queueSeq: p.queueSeq } : {}),
    reviewMode: p.reviewMode || "required",
    isReadyStockReuse: Boolean(p.isReadyStockReuse),
    bagQrCode,
    bagShortDisplay: /(\d{3})$/.exec(bagQrCode)?.[1] || bagQrCode || "待贴号",
    boundTrackingNo,
    trackingLast4: boundTrackingNo.length >= 4 ? boundTrackingNo.slice(-4) : boundTrackingNo,
    expectedPickupText: String(p.shipmentPreview?.expectedPickupText || "").trim() || (channel === "douyin_online" && p.status === "ready_to_ship" ? computeLocalDouyinPickupEtaText() : ""),
    courierName: String(p.shipmentPreview?.courierName || "").trim(),
    courierPhone: String(p.shipmentPreview?.courierPhone || p.shipmentPreview?.stationPhone || "").trim(),
    reshipRequested: Boolean(p.shipmentPreview?.reshipRequestedAt),
    earlyRefundPending: Boolean(p.earlyRefundPendingAt),
    aftersaleState: String(p.aftersaleState || ""),
    aftersaleNoticeText:
      p.aftersaleState === "pending_review"
        ? "买家申请退单，请先别寄出，等客服通知"
        : p.aftersaleState === "cancel_pickup_pending"
          ? "买家已退单，不用交给快递员，留着下次卖"
          : p.aftersaleState === "in_transit_intercept" || p.aftersaleState === "signed_return_pending"
            ? "买家申请退货，客服正在处理中"
            : "",
    hasRejectionHint,
    rejectTagsText,
    rejectReasonText,
    labelVerified,
    buyerProvince: p.buyerProvince || "",
    buyerCity: p.buyerCity || "",
    title,
    totalQty,
    craftFen,
    craftYuan: fenToYuanText(craftFen),
    craftYuanShort: formatShortYuan(craftFen),
    colorDots,
    yarnNamesText: colorDots.map((c) => c.name).join(" · "),
    dueText: formatDueDateText(p.dueAt, p.isReadyStockReuse),
    ...(typeof p.offerExpireAt === "number" && Number.isFinite(p.offerExpireAt) ? { offerExpireAt: p.offerExpireAt } : {}),
    stepIndex: p.status === "photo_review" ? 2 : p.status === "awaiting_seal" || p.status === "ready_to_ship" ? 3 : 1,
    statusText: statusMap[p.status] || p.status,
    isHeadMaking: p.status === "making" && p.queueSeq === 1,
  };
}

export function syncWeaverTabBadges(offerCount: number, redeemableSkeins: number): void {
  if (!wx?.setTabBarBadge || !wx?.removeTabBarBadge) return;
  try {
    for (const [index, count] of [[0, offerCount], [2, redeemableSkeins]] as const) {
      if (count > 0) wx.setTabBarBadge({ index, text: String(count > 99 ? "99+" : count) });
      else wx.removeTabBarBadge({ index });
    }
  } catch {}
}
