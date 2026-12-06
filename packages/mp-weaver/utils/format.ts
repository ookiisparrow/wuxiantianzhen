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
  stepIndex: number;
  statusText: string;
  isHeadMaking: boolean;
}

export const YARN_SWATCH_MAP: Readonly<Record<string, { name: string; hex: string }>> = {
  "YARN-WHITE-01": { name: "奶白", hex: "#FAF8F3" },
  "YARN-PINK-02": { name: "粉色", hex: "#EBB7BE" },
  "YARN-CREAM-03": { name: "米黄", hex: "#E6DAC7" },
  "YARN-TAN-04": { name: "浅棕", hex: "#B47449" },
  "YARN-RED-05": { name: "大红", hex: "#B85542" },
  "YARN-YELLOW-06": { name: "鹅黄", hex: "#EED27E" },
  "YARN-GREEN-07": { name: "浅绿", hex: "#7B9C87" },
  "YARN-BLUE-08": { name: "浅蓝", hex: "#88A4B8" },
  "YARN-PURPLE-09": { name: "浅紫", hex: "#AEA0B8" },
  "YARN-GRAY-10": { name: "浅灰", hex: "#C5C7CC" },
  "YARN-BROWN-11": { name: "深棕", hex: "#5A4438" },
  "YARN-BLACK-12": { name: "黑色", hex: "#2B2D33" },
};

export function resolveYarnSwatch(code: string, fallbackName?: string): YarnColorMeta {
  const hit = YARN_SWATCH_MAP[code];
  if (hit) return { code, name: hit.name, hex: hit.hex };
  const key = `${code} ${fallbackName || ""}`.toLowerCase();
  if (key.includes("白")) return { code, name: fallbackName || "奶白", hex: "#FAF8F3" };
  if (key.includes("粉")) return { code, name: fallbackName || "粉色", hex: "#EBB7BE" };
  if (key.includes("米")) return { code, name: fallbackName || "米黄", hex: "#E6DAC7" };
  if (key.includes("浅棕")) return { code, name: fallbackName || "浅棕", hex: "#B47449" };
  if (key.includes("红")) return { code, name: fallbackName || "大红", hex: "#B85542" };
  if (key.includes("黄")) return { code, name: fallbackName || "鹅黄", hex: "#EED27E" };
  if (key.includes("绿")) return { code, name: fallbackName || "浅绿", hex: "#7B9C87" };
  if (key.includes("蓝")) return { code, name: fallbackName || "浅蓝", hex: "#88A4B8" };
  if (key.includes("紫")) return { code, name: fallbackName || "浅紫", hex: "#AEA0B8" };
  if (key.includes("灰")) return { code, name: fallbackName || "浅灰", hex: "#C5C7CC" };
  if (key.includes("深棕")) return { code, name: fallbackName || "深棕", hex: "#5A4438" };
  if (key.includes("黑")) return { code, name: fallbackName || "黑色", hex: "#2B2D33" };
  return { code, name: fallbackName || code, hex: "#D4DCE8" };
}

export function formatDueDateText(dueAt?: number, isReadyStockReuse?: boolean): string {
  if (isReadyStockReuse) return "现成款式直接装袋 · 今天内装袋寄出";
  if (!dueAt || !Number.isFinite(dueAt)) return "3 天内做好";
  const d = new Date(dueAt);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日前做好`;
}

export function formatShortYuan(fen: number): string {
  const n = Number.isFinite(fen) ? fen : 0;
  return n % 100 === 0 ? String(Math.round(n / 100)) : fenToYuanText(n);
}

export function formatPauseUntilLabel(pauseUntil?: number, nowMs = Date.now()): string {
  if (!pauseUntil || !Number.isFinite(pauseUntil) || pauseUntil <= nowMs) {
    return "手动恢复前暂停";
  }
  const diffHours = (pauseUntil - nowMs) / (60 * 60 * 1000);
  if (diffHours <= 30) return "明早 8 点自动恢复";
  const d = new Date(pauseUntil);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日自动恢复`;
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
  const firstItem = items[0] || {};
  const totalQty = items.reduce((s, it) => s + Number(it.qty || 1), 0);
  const craftFen = items.reduce(
    (s, it) => s + Number(it.craftFeeFen || 0) * Number(it.qty || 1),
    0,
  );
  const seen = new Set<string>();
  const colorDots: YarnColorMeta[] = [];
  for (const it of items) {
    for (const bom of it.yarnBomSnapshot || []) {
      const code = String(bom.yarnCode || "");
      if (!code || seen.has(code)) continue;
      seen.add(code);
      colorDots.push(resolveYarnSwatch(code));
    }
  }
  const yarnNamesText = colorDots.map((c) => c.name).join(" · ");
  const dueText = formatDueDateText(p.dueAt, p.isReadyStockReuse);
  const stepIndex =
    p.status === "making"
      ? 1
      : p.status === "photo_review"
        ? 2
        : p.status === "awaiting_seal" || p.status === "ready_to_ship"
          ? 3
          : 1;
  const channel: "mp_wechat" | "douyin_online" = p.channel === "douyin_online" ? "douyin_online" : "mp_wechat";
  const bagQrCode = String(p.bagQrCode || "").trim();
  const tailDigits = /(\d{3})$/.exec(bagQrCode)?.[1];
  const bagShortDisplay = tailDigits || bagQrCode || "待贴号";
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
    bagShortDisplay,
    boundTrackingNo,
    labelVerified,
    buyerProvince: p.buyerProvince || "",
    buyerCity: p.buyerCity || "",
    title: firstItem.skuName || firstItem.skuCode || "手工挂件",
    totalQty,
    craftFen,
    craftYuan: fenToYuanText(craftFen),
    craftYuanShort: formatShortYuan(craftFen),
    colorDots,
    yarnNamesText,
    dueText,
    stepIndex,
    statusText: statusMap[p.status] || p.status,
    isHeadMaking: p.status === "making" && p.queueSeq === 1,
  };
}

export function syncWeaverTabBadges(offerCount: number, redeemableSkeins: number): void {
  if (!wx?.setTabBarBadge || !wx?.removeTabBarBadge) return;
  try {
    if (offerCount > 0) {
      wx.setTabBarBadge({ index: 0, text: String(offerCount > 99 ? "99+" : offerCount) });
    } else {
      wx.removeTabBarBadge({ index: 0 });
    }
    if (redeemableSkeins > 0) {
      wx.setTabBarBadge({ index: 2, text: String(redeemableSkeins > 99 ? "99+" : redeemableSkeins) });
    } else {
      wx.removeTabBarBadge({ index: 2 });
    }
  } catch {
    // Ignore when called outside tabBar pages
  }
}
