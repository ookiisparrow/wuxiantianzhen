import type {
  AddressDeleteLockReport,
  DoudianPageKind,
  FourGateAssertionReport,
  GateCheckItem,
  OrderFulfillmentCard,
  ScrapedAddressRow,
  ScrapedBillDomRow,
  ScrapedGoodsStockRow,
  ScrapedShippedRow,
  ShopSwitchAuditItem,
  ShopSwitchAuditReport,
  ShopSwitchSnapshot,
} from "./types.ts";

/** Extracts 18–22 digit Doudian order IDs without `\b` (handles `694...周*` concatenation). */
const DOUDIAN_ORDER_ID_RE = /(?<!\d)\d{18,22}(?!\d)/g;
const SHORT_CODE_RE = /(?<![A-Z0-9])([A-Z]{2}\d{5}|WV-[A-Z0-9]{2,4}-\d{3,4})(?![A-Z0-9])/i;

export const BLOCKING_MODAL_RE =
  /验证码|滑块|安全验证|余额不足|欠费|超区|停发|无法下单|下单失败|寄件失败|报错|限制|风险提示|锁死|登录抖店|扫码登录|登录已过期|登录失效|请先登录|跳转登录/;
export const AUTH_REDIRECT_ALERT_RE = /登录抖店|扫码登录|登录已过期|登录失效|请先登录|跳转登录|\/login/i;

const CARRIER_ALIASES: ReadonlyArray<readonly [string, string[]]> = [
  ["zhongtong", ["中通", "zto", "zhongtong"]],
  ["yunda", ["韵达", "yd", "yunda"]],
  ["yuantong", ["圆通", "yto", "yuantong"]],
  ["shentong", ["申通", "sto", "shentong"]],
  ["jtexpress", ["极兔", "jt", "j&t", "jtexpress"]],
  ["jd", ["京东", "jd"]],
  ["shunfeng", ["顺丰", "sf", "shunfeng"]],
  ["ems", ["邮政", "ems"]],
];

export const ANOMALY_KEYWORDS: readonly string[] = [
  "即将揽收超时", "即将发运超时", "揽收超时", "发运超时", "揽收失败", "滞留", "派送异常", "物流异常", "虚假发货",
];

const AUTONOMOUS_REGION_SUFFIX: Record<string, string> = {
  北京: "北京市", 天津: "天津市", 上海: "上海市", 重庆: "重庆市",
  内蒙古: "内蒙古自治区", 广西: "广西壮族自治区", 西藏: "西藏自治区", 宁夏: "宁夏回族自治区", 新疆: "新疆维吾尔自治区",
};

const PAGE_PATH_ROUTES: ReadonlyArray<readonly [string, DoudianPageKind]> = [
  ["/logistics/online-post", "online_post"],
  ["/logistics/parcelcenter", "parcel_center"],
  ["/morder/order/list", "order_list"],
  ["/morder/order/export", "order_list"],
  ["/aftersale", "aftersale_list"],
  ["/settlement_center/merchant-shipping", "shipping_bill"],
  ["/logistics/address-list", "address_list"],
  ["/online-express/price-inquiry", "price_inquiry"],
  ["/ffa/g/", "goods_list"],
];

const fmtYuan = (fen: number): string => (fen / 100).toFixed(2);
const pad2 = (v: string | number): string => String(v).padStart(2, "0");

export function normalizeProvinceName(rawProvinceBase: string): string {
  const base = rawProvinceBase.trim();
  return base ? (AUTONOMOUS_REGION_SUFFIX[base] ?? `${base}省`) : "";
}

export function classifyPageUrl(rawUrl: string): DoudianPageKind {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.toLowerCase() !== "fxg.jinritemai.com") return "unsupported";
    const p = u.pathname.toLowerCase();
    return PAGE_PATH_ROUTES.find(([seg]) => p.includes(seg))?.[1] ?? "unsupported";
  } catch {
    return "unsupported";
  }
}

export function extractOrderIdsFromText(text: string): string[] {
  return text ? [...new Set([...String(text).matchAll(DOUDIAN_ORDER_ID_RE)].map((m) => m[0]))] : [];
}

export function extractAftersaleOrderIdsFromRowText(text: string): string[] {
  if (!text) return [];
  const raw = String(text);
  const explicitRe = /(?:^|[^\u4e00-\u9fa5])(?:主?订单|关联订单)(?:编号|号)?[：:\s]*(\d{18,22})(?!\d)/g;
  const explicit = [...raw.matchAll(explicitRe)].map((m) => m[1] ?? "").filter(Boolean);
  const stripped = raw.replace(/售后(?:服务)?单?(?:编号|号)?[：:\s]*\d{18,22}(?!\d)/g, " ");
  return [...new Set([...explicit, ...extractOrderIdsFromText(stripped)])];
}

const ORDER_ROW_RISK_TAG_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/已改地址|修改地址/, "已改地址"],
  [/双地址/, "双地址"],
  [/地址不详/, "地址不详"],
  [/推迟发货/, "推迟发货"],
  [/预约发货/, "预约发货"],
  [/催发货/, "催发货"],
  [/明日达/, "明日达"],
  [/优先发货/, "优先发货"],
  [/超时未发货/, "超时未发货"],
  [/风控审核|平台拦截|拦截中|延迟发货审核/, "平台风控/拦截"],
];

// Match cancelled waybill STATUS phrases only — never match the bare action button label `取消寄件` shown on active 待揽收 rows!
const CANCELLED_SHIPPED_WAYBILL_RE = /商家取消|已取消|已取消寄件|取消寄件成功|运单已作废|已作废|已关闭|退款成功/;

/** Extracts Doudian's exact promised shipping deadline from row countdown text like `承诺发货27小时07分钟59秒内发货及揽收`. */
export function parsePromisedShipDeadlineMs(rowText: string, nowMs: number = Date.now()): number | undefined {
  const s = String(rowText ?? "");
  const dhm = /承诺发货[^\d]{0,6}(?:(\d+)\s*天)?\s*(?:(\d+)\s*小时)?\s*(?:(\d+)\s*分(?:钟)?)?\s*(?:(\d+)\s*秒)?/.exec(s);
  if (dhm && (dhm[1] || dhm[2] || dhm[3] || dhm[4])) {
    const days = Number.parseInt(dhm[1] ?? "0", 10);
    const hours = Number.parseInt(dhm[2] ?? "0", 10);
    const mins = Number.parseInt(dhm[3] ?? "0", 10);
    const secs = Number.parseInt(dhm[4] ?? "0", 10);
    const deltaMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (deltaMs > 0) return nowMs + deltaMs;
  }
  return undefined;
}

/** Extracts courier name, mobile phone, and station phone from a `已寄件` row text. */
export function extractCourierMetaFromShippedRowText(rowText: string): {
  courierName?: string;
  courierPhone?: string;
  stationPhone?: string;
} {
  const s = String(rowText ?? "");
  const mCourier = /快递员[：:\s]*([\u4e00-\u9fa5A-Za-z·]{1,12})[，,\s]+(1[3-9]\d{9})/.exec(s);
  const mPhoneOnly = !mCourier ? /快递员[^1]{0,16}(1[3-9]\d{9})/.exec(s) : null;
  const mStation = /网点电话[：:\s]*([0-9-]{5,18})/.exec(s);
  return {
    ...(mCourier?.[1] ? { courierName: mCourier[1].trim() } : {}),
    ...(mCourier?.[2] ? { courierPhone: mCourier[2] } : mPhoneOnly?.[1] ? { courierPhone: mPhoneOnly[1] } : {}),
    ...(mStation?.[1] ? { stationPhone: mStation[1] } : {}),
  };
}

/** Extracts dynamic carrier same-day cutoff time (e.g. `19:30前下单，当日揽收`) from a drawer carrier card. */
export function extractCarrierCutoffFromCardText(cardText: string): { hour: number; minute: number } | undefined {
  const m = /(\d{1,2}):(\d{2})\s*前下单/.exec(String(cardText ?? ""));
  if (!m) return undefined;
  const hour = Number.parseInt(m[1]!, 10);
  const minute = Number.parseInt(m[2]!, 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  return { hour, minute };
}

/** Pure set-difference between live Doudian `待寄件` orders and cloud known active unshipped orders. */
export function computeStateDiffOrderSets(
  doudianPendingIds: readonly string[],
  cloudKnownActiveIds: readonly string[],
): { newOrderIds: string[]; vanishedOrderIds: string[] } {
  const pendingSet = new Set(doudianPendingIds.map((s) => s.trim()).filter(Boolean));
  const cloudSet = new Set(cloudKnownActiveIds.map((s) => s.trim()).filter(Boolean));
  return {
    newOrderIds: [...pendingSet].filter((id) => !cloudSet.has(id)),
    vanishedOrderIds: [...cloudSet].filter((id) => !pendingSet.has(id)),
  };
}

export interface DrawerCarrierCardInfo {
  carrierName: string;
  carrierCode: string;
  priceFen: number | null;
  cutoff?: { hour: number; minute: number };
}

/** Picks the best available carrier card honoring JD urgent evening relay, blocked/excluded lists, and price order. */
export function selectBestAllowedCarrierFromCards(
  cards: readonly DrawerCarrierCardInfo[],
  opts: {
    primaryCarrier?: string;
    fallbackCarrier?: string;
    blockedCarriers?: readonly string[];
    excludedCarriers?: readonly string[];
    preferJdUrgentRelay?: boolean;
  },
): DrawerCarrierCardInfo | null {
  const forbidden = new Set(
    [...(opts.blockedCarriers ?? []), ...(opts.excludedCarriers ?? [])]
      .map((c) => normalizeCarrierCode(c))
      .filter((c): c is string => Boolean(c)),
  );
  const eligible = cards.filter((c) => !forbidden.has(c.carrierCode));
  if (eligible.length === 0) return null;

  if (opts.preferJdUrgentRelay) {
    const jd = eligible.find((c) => c.carrierCode === "jd");
    if (jd) return jd;
  }

  const primaryCode = normalizeCarrierCode(opts.primaryCarrier);
  const fallbackCode = normalizeCarrierCode(opts.fallbackCarrier);
  const byPrimary = primaryCode ? eligible.find((c) => c.carrierCode === primaryCode) : undefined;
  if (byPrimary) return byPrimary;

  const byFallback = fallbackCode ? eligible.find((c) => c.carrierCode === fallbackCode) : undefined;
  if (byFallback) return byFallback;

  // Fall back to cheapest available non-excluded carrier card (cards already sorted cheapest-first in Doudian)
  return [...eligible].sort((a, b) => (a.priceFen ?? Number.MAX_SAFE_INTEGER) - (b.priceFen ?? Number.MAX_SAFE_INTEGER))[0] ?? null;
}

/** Detects buyer remarks or Doudian shipping-risk tags on a pending `online-post` row. */
export function detectOrderRowRiskFlags(rowText: string, noteCellText?: string): string[] {
  const flags: string[] = [];
  const cleanNote = String(noteCellText ?? "")
    .replace(/添加备注|编辑备注|备注|留言|-/g, "")
    .replace(/\s+/g, "")
    .trim();
  if (cleanNote.length > 0) flags.push(`存在留言/备注（${cleanNote.slice(0, 24)}）`);
  const text = String(rowText ?? "");
  for (const [re, label] of ORDER_ROW_RISK_TAG_RULES) {
    if (re.test(text) && !/催发货|明日达|优先发货|超时未发货/.test(label)) flags.push(label);
  }
  return [...new Set(flags)];
}

/** Extracts ALL Doudian order tags (including urgent labels like `催发货` / `明日达`) for cloud priority dispatch. */
export function extractDoudianOrderTags(rowText: string): string[] {
  const text = String(rowText ?? "");
  const tags: string[] = [];
  for (const [re, label] of ORDER_ROW_RISK_TAG_RULES) {
    if (re.test(text)) tags.push(label);
  }
  return [...new Set(tags)];
}

/** Returns true when a row in `已寄件` represents a cancelled/voided waybill that must not be synced to weavers. */
export function isCancelledShippedWaybillText(rowText: string): boolean {
  return CANCELLED_SHIPPED_WAYBILL_RE.test(String(rowText ?? ""));
}

/** Extracts only active (non-completed) anomaly labels from `包裹中心`, ignoring historical `已完结` tags. */
export function extractActiveParcelAnomalies(rawAnomalyCell: string, fullText = ""): string[] {
  const base = String(rawAnomalyCell ?? "").trim();
  const source = base || String(fullText ?? "");
  if (!source || source === "-" || source === "--" || /^无异常?$|^无$/.test(source)) return [];

  let scan = source;
  for (const kw of ANOMALY_KEYWORDS) {
    scan = scan.replace(new RegExp(`${kw}\\s*(?:已完结|已处理|已忽略)`, "g"), " ");
  }
  const detected = new Set<string>();
  for (const kw of ANOMALY_KEYWORDS) {
    if (scan.includes(kw)) {
      detected.add(kw);
      scan = scan.split(kw).join(" ");
    }
  }
  if (detected.size === 0 && base) {
    const cleaned = scan.replace(/已完结|已处理|已忽略|无异常|无/g, "").replace(/\s+/g, " ").trim();
    if (cleaned && cleaned !== "-" && cleaned !== "--") detected.add(cleaned);
  }
  return [...detected];
}

export type AftersaleStatusClassification =
  | { status: "refunded"; rawStatusText: string }
  | { status: "refunding"; rawStatusText: string }
  | { status: "closed"; rawStatusText: string }
  | { status: "unknown"; rawStatusText: string };

const AFTERSALE_INTERVENTION_RE = /(待平台处理|待平台介入|平台介入中|客服介入中|仲裁中)/;
const AFTERSALE_COUNTDOWN_PAREN_RE = /[（(][^（）()]{0,48}(?:自动关闭|超时|剩余|天后|小时后|分钟后|秒后)[^（）()]{0,48}[）)]/g;
const AFTERSALE_CLOSED_SUCCESS_RE = /(?:撤销|取消申请|关闭|拒绝|驳回)\s*(?:成功|完成)/;
const AFTERSALE_DONE_CELL_RE = /(?:退款成功|售后完成|已退款|退货退款成功|仅退款成功|退货成功|售后成功|退款完成|成功|完成)/;
const AFTERSALE_EXPLICIT_ACTIVE_CELL_RE =
  /(?:待商家|等待商家|待平台|待买家|等待买家|待退货|待收货|待修改|修改申请|退款中|退货中|处理中|售后中|换货中|补发中|退款申请中|退货申请中|补寄|维修|上门取件|待取件|协商|待仲裁|仲裁|拦截中|退款失败)/;
const AFTERSALE_CLOSED_CELL_RE = /关闭|撤销|取消|拒绝|驳回|审核不通过/;
const AFTERSALE_FALLBACK_ACTIVE_CELL_RE = /申请|退货/;
const AFTERSALE_DONE_ROW_RE = /(退款成功|售后完成|已退款|退货退款成功|仅退款成功|退货成功|售后成功|退款完成)/;
const AFTERSALE_CLOSED_ROW_RE =
  /(售后关闭|退款关闭|维权关闭|换货关闭|售后已关闭|退款已关闭|已关闭|买家已撤销|买家撤销|用户撤销|售后已撤销|售后撤销|申请已撤销|已撤销|售后取消|退款取消|售后已取消|已取消申请|商家已拒绝|商家拒绝|已拒绝|审核不通过|售后驳回|已驳回)/;
const AFTERSALE_ACTIVE_ROW_RE =
  /(待商家处理|待商家审核|待商家收货|待商家同意|等待商家处理|等待商家收货|退款中|售后处理中|售后中|待买家退货|待买家寄回|待买家修改|等待买家退货|退货中|待退货|待收货|退款申请中|退货申请中|换货中|补发中|补寄|维修|上门取件|待取件|协商|待仲裁|仲裁|拦截中|退款失败)/;

/** Classifies a Doudian aftersale status cell or row text in parity with CSV `mapDouyinRefundRows`. */
export function classifyAftersaleStatusText(
  rawText: string,
  opts?: { isFullRowText?: boolean },
): AftersaleStatusClassification {
  const clean = String(rawText ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return { status: "unknown", rawStatusText: "" };

  const withoutCountdown = clean.replace(AFTERSALE_COUNTDOWN_PAREN_RE, " ").replace(/\s+/g, " ").trim();
  const scan = opts?.isFullRowText
    ? withoutCountdown.replace(/(?:原因|理由)[：:\s]*[^|，,\n]{1,40}/g, " ")
    : withoutCountdown;
  const intervention = AFTERSALE_INTERVENTION_RE.exec(scan)?.[1];
  if (intervention) return { status: "refunding", rawStatusText: intervention };

  if (!opts?.isFullRowText) {
    if (!AFTERSALE_CLOSED_SUCCESS_RE.test(scan) && AFTERSALE_DONE_CELL_RE.test(scan)) {
      return { status: "refunded", rawStatusText: scan.slice(0, 32) };
    }
    if (AFTERSALE_EXPLICIT_ACTIVE_CELL_RE.test(scan)) {
      return { status: "refunding", rawStatusText: scan.slice(0, 32) };
    }
    if (AFTERSALE_CLOSED_CELL_RE.test(scan)) {
      return { status: "closed", rawStatusText: scan.slice(0, 32) };
    }
    if (AFTERSALE_FALLBACK_ACTIVE_CELL_RE.test(scan)) {
      return { status: "refunding", rawStatusText: scan.slice(0, 32) };
    }
    return { status: "unknown", rawStatusText: scan.slice(0, 32) };
  }

  const done = !AFTERSALE_CLOSED_SUCCESS_RE.test(scan) ? AFTERSALE_DONE_ROW_RE.exec(scan)?.[1] : undefined;
  if (done) return { status: "refunded", rawStatusText: done };
  const active = AFTERSALE_ACTIVE_ROW_RE.exec(scan)?.[1];
  if (active) return { status: "refunding", rawStatusText: active };
  const closed = AFTERSALE_CLOSED_ROW_RE.exec(scan)?.[1];
  if (closed) return { status: "closed", rawStatusText: closed };
  return { status: "unknown", rawStatusText: scan.slice(0, 32) };
}

export function extractWeaverShortCode(text: string): string | undefined {
  return text ? SHORT_CODE_RE.exec(text.toUpperCase())?.[1] : undefined;
}

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

/**
 * Strict unique address option matcher supporting BOTH:
 * 1) Standard weaver short codes (`ZJ26108` / `WV-JZH-001`) via exact token match (zero prefix collision);
 * 2) Custom Chinese/text weaver aliases (`猫三的小花园`, `熊妈妈`) via strict token/contact boundary match.
 */
export function matchesWeaverAddressOption(optionText: string, weaverNo: string): boolean {
  const cleanNo = String(weaverNo ?? "").trim().toUpperCase();
  const rawOpt = String(optionText ?? "").trim().toUpperCase();
  if (!cleanNo || !rawOpt) return false;
  if (extractWeaverShortCode(cleanNo) === cleanNo) {
    return extractWeaverShortCode(rawOpt) === cleanNo;
  }
  if (cleanNo.length < 2) return false;
  const esc = cleanNo.replace(REGEX_META_RE, "\\$&");
  const boundaryRe = new RegExp(`(?:^|[\\s,，|｜\\-·：:（）()])${esc}(?:$|[\\s,，|｜\\-·：:（(）)\\d])`, "i");
  return boundaryRe.test(rawOpt);
}

export function extractAllSkuCodesFromOrderRowText(text: string): string[] {
  const s = String(text ?? "");
  const explicit = [...s.matchAll(/(?:商家编码|SKU编码|货号)[：:\s]*([A-Za-z0-9_-]{3,40})/g)]
    .map((m) => (m[1] ?? "").trim())
    .filter(Boolean);
  if (explicit.length > 0) return [...new Set(explicit)];

  const bracketSku = [...s.matchAll(/[【\[]([A-Za-z]{2,8}-[A-Za-z0-9_-]{2,24})[】\]]/g)]
    .map((m) => (m[1] ?? "").trim())
    .filter(Boolean);
  if (bracketSku.length > 0) return [...new Set(bracketSku)];

  const bracketNum = [...s.matchAll(/[【\[](\d{2,6})号?[】\]]/g)]
    .map((m) => (m[1] ? `SKU-${m[1].trim()}` : ""))
    .filter(Boolean);
  return [...new Set(bracketNum)];
}

export function extractSkuCodeFromOrderRowText(text: string): string {
  return extractAllSkuCodesFromOrderRowText(text)[0] ?? "";
}

/** Rejects Excel scientific notation (`6.91e18` / `6.91E+18`) and 15-digit IEEE-754 zero-truncated 19-digit IDs (`...0000`). */
export function isCorruptedExcelOrderId(rawId: string): boolean {
  const s = String(rawId ?? "").trim();
  if (!s) return true;
  if (/\de[+-]?\d+$/i.test(s) || /e\+/i.test(s)) return true;
  if (/^\d{14,15}0{4,}$/.test(s)) return true;
  return false;
}

export function extractMaskedBuyerNameFromOrderRowText(text: string, fallbackOrderId?: string): string {
  const m = /(?:^|[\s|，,\d.])([\u4e00-\u9fa5A-Za-z]{1,4}\*{1,3})\s*[，,]\s*1(?:\d{2}\*{4}\d{4}|\*{6,10})/.exec(String(text ?? ""));
  if (m?.[1]) return m[1];
  return fallbackOrderId ? `买家_${fallbackOrderId.slice(-6)}*` : "买家*";
}

export function normalizeCarrierCode(raw: string | undefined): string | undefined {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (!clean) return undefined;
  for (const [code, aliases] of CARRIER_ALIASES) {
    if (
      aliases.some((a) =>
        /^[a-z0-9&]+$/i.test(a)
          ? new RegExp(`(?<![a-z0-9])${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(clean)
          : clean.includes(a),
      )
    ) {
      return code;
    }
  }
  return clean;
}

export function parseYuanTextToFen(raw: string | undefined): number | null {
  const m = /^([+-]?\d+)(?:\.(\d{1,2}))?$/.exec(String(raw ?? "").replace(/[¥￥,\s元]/g, "").trim());
  if (!m) return null;
  const sign = m[1]!.startsWith("-") ? -1 : 1;
  const fen = sign * (Math.abs(Number.parseInt(m[1]!, 10)) * 100 + Number.parseInt((m[2] ?? "").padEnd(2, "0"), 10));
  return Number.isSafeInteger(fen) ? fen : null;
}

export function parseCstDateTimeMs(raw: string | undefined): number | undefined {
  const s = String(raw ?? "").trim();
  if (!s || s === "-" || s === "--") return undefined;
  const m = /(?<!\d)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?(?!\d)/.exec(s);
  if (!m) return undefined;
  const [mo, d] = [Number.parseInt(m[2]!, 10), Number.parseInt(m[3]!, 10)];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  const ms = Date.parse(`${m[1]}-${pad2(mo)}-${pad2(d)}T${pad2(m[4] ?? "00")}:${pad2(m[5] ?? "00")}:${pad2(m[6] ?? "00")}+08:00`);
  return Number.isFinite(ms) ? ms : undefined;
}

/** 5-Gate Hard Assertion Engine (`S6-03` + `S6-16`): read-only verifier returning green only when all 5 locks hold. */
export function evaluateFourDispatchGates(input: {
  targetOrderIds: readonly string[];
  selectedOrderIds: readonly string[];
  weaverNo: string;
  matchedAddressOptions: readonly string[];
  selectedAddressText?: string;
  duplicateAddressDetected?: boolean;
  verifiedUniqueCount?: number;
  selectedCarrierText: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  blockedCarriers?: readonly string[];
  excludedCarriers?: readonly string[];
  preferJdUrgentRelay?: boolean;
  estimatedFreightFen: number | null;
  perPackageFreightFen?: readonly number[];
  maxFreightFen: number;
  blockingAlerts: readonly string[];
  knownRefundedOrderIds?: readonly string[];
  rowRefundedOrderIds?: readonly string[];
}): FourGateAssertionReport {
  const toSet = (arr?: readonly string[]) => new Set((arr ?? []).map((s) => s.trim()).filter(Boolean));
  const targetSet = toSet(input.targetOrderIds);
  const selectedSet = toSet(input.selectedOrderIds);
  const missing = [...targetSet].filter((id) => !selectedSet.has(id)).length;
  const extra = [...selectedSet].filter((id) => !targetSet.has(id)).length;
  const gate1 = targetSet.size > 0 && missing === 0 && extra === 0;

  const cleanNo = input.weaverNo.trim().toUpperCase();
  const options = input.matchedAddressOptions.map((s) => s.trim()).filter(Boolean);
  const selectedAddr = (input.selectedAddressText ?? "").trim();
  const dup = Boolean(input.duplicateAddressDetected) || options.length > 1;
  const uniqueOk =
    !dup &&
    ((options.length === 1 && matchesWeaverAddressOption(options[0]!, cleanNo)) ||
      (options.length === 0 && input.verifiedUniqueCount === 1));
  const addrMatch = cleanNo.length > 0 && matchesWeaverAddressOption(selectedAddr, cleanNo);
  const gate2 = uniqueOk && addrMatch;

  const forbiddenCarriers = new Set(
    [...(input.blockedCarriers ?? []), ...(input.excludedCarriers ?? [])]
      .map(normalizeCarrierCode)
      .filter((c): c is string => Boolean(c)),
  );
  const baseAllowed = [
    input.primaryCarrier,
    input.fallbackCarrier,
    ...(input.preferJdUrgentRelay ? ["jd"] : []),
  ]
    .map(normalizeCarrierCode)
    .filter((c): c is string => typeof c === "string" && c.length > 0 && !forbiddenCarriers.has(c));
  const allowedCarriers =
    baseAllowed.length > 0
      ? baseAllowed
      : ["yunda", "zhongtong", "jtexpress", "yuantong", "shentong", "jd"].filter((c) => !forbiddenCarriers.has(c));
  const carrierCode = normalizeCarrierCode(input.selectedCarrierText);
  const gate3 = Boolean(carrierCode) && !forbiddenCarriers.has(carrierCode!) && allowedCarriers.includes(carrierCode!);

  const cleanAlerts = input.blockingAlerts.map((a) => a.trim()).filter(Boolean);
  const fen = input.estimatedFreightFen;
  const pkgCount = Math.max(1, targetSet.size);
  const effectiveMaxFreightFen = input.preferJdUrgentRelay && carrierCode === "jd" ? Math.max(input.maxFreightFen, 950) : input.maxFreightFen;
  const rawPerPkg = input.perPackageFreightFen ?? [];
  const perPkg = rawPerPkg.filter((n) => typeof n === "number" && Number.isSafeInteger(n));
  const perPkgHasInvalid = perPkg.length !== rawPerPkg.length;
  const hasPerPkg = perPkg.length > 0;
  const perPkgAllPositive = hasPerPkg && perPkg.every((n) => n > 0);
  const maxSingleFen = hasPerPkg ? Math.max(...perPkg) : (fen !== null && fen > 0 ? Math.ceil(fen / pkgCount) : null);
  const batchLimitFen = effectiveMaxFreightFen * pkgCount;
  const perPkgSum = perPkg.reduce((a, b) => a + b, 0);
  const perPkgConsistent =
    !perPkgHasInvalid &&
    (!hasPerPkg ||
      (perPkg.length <= pkgCount &&
        (fen === null
          ? perPkg.length === pkgCount
          : perPkg.length !== pkgCount || Math.abs(perPkgSum - fen) <= Math.max(5, pkgCount * 2))));

  let freightOk = false;
  let freightDetail = "";
  const limitYuan = fmtYuan(effectiveMaxFreightFen);
  if (cleanAlerts.length > 0) {
    freightDetail = `检测到页面异常弹窗：${cleanAlerts.join("；")}`;
  } else if (perPkgHasInvalid) {
    freightDetail = "逐包预估运费存在非整数或无效值，禁止下单";
  } else if (fen === null && !hasPerPkg) {
    freightDetail = `尚未读取到页面预估运费（请先点选快递商触发计价；单包阈值 ≤ ¥${limitYuan}）`;
  } else if ((fen !== null && fen <= 0) || (hasPerPkg && !perPkgAllPositive)) {
    freightDetail = `预估运费为 ¥${fmtYuan(fen ?? 0)}（计价异常或未出价，禁止下单）`;
  } else if (!perPkgConsistent) {
    freightDetail = `逐包运费条数（${perPkg.length}/${pkgCount}）或合计 ¥${fmtYuan(perPkgSum)} 与总报价 ¥${fmtYuan(fen ?? 0)} 不一致，请核对页面计价`;
  } else if (hasPerPkg && maxSingleFen !== null && maxSingleFen > effectiveMaxFreightFen) {
    freightDetail = `单包最高运费 ¥${fmtYuan(maxSingleFen)} 超出单包上限 ¥${limitYuan}（共 ${pkgCount} 包，总报价 ¥${fmtYuan(fen ?? perPkgSum)}）`;
  } else if (fen !== null && fen > batchLimitFen) {
    freightDetail = pkgCount > 1
      ? `总报价 ¥${fmtYuan(fen)} 超出 ${pkgCount} 包上限 ¥${fmtYuan(batchLimitFen)}（单包上限 ¥${limitYuan}）`
      : `预估运费 ¥${fmtYuan(fen)} 超出上限 ¥${limitYuan}`;
  } else {
    freightOk = true;
    freightDetail = pkgCount > 1
      ? `总报价 ¥${fmtYuan(fen ?? perPkgSum)}（${pkgCount} 包，单包最高 ¥${fmtYuan(maxSingleFen ?? 0)} ≤ 上限 ¥${limitYuan}），无拦截弹窗`
      : `预估运费 ¥${fmtYuan(fen ?? perPkgSum)} ≤ 上限 ¥${limitYuan}，无拦截弹窗`;
  }
  const gate4 = freightOk && cleanAlerts.length === 0;

  const refundSet = new Set([...toSet(input.knownRefundedOrderIds), ...toSet(input.rowRefundedOrderIds)]);
  const refundedOrderIds = [...new Set([...targetSet, ...selectedSet])].filter((id) => refundSet.has(id));
  const gate5 = refundedOrderIds.length === 0;

  const gates: GateCheckItem[] = [
    {
      id: "orders_exact",
      label: "1. 订单全等校验",
      passed: gate1,
      detail: gate1
        ? `已精准命中全部 ${targetSet.size} 笔目标订单，无漏选/多选`
        : selectedSet.size === 0
          ? `抖店页面未找到这 ${targetSet.size} 笔待寄订单（可能已发货、已退款或尚未加载）`
          : `应选 ${targetSet.size} 笔，实际勾选 ${selectedSet.size} 笔（缺 ${missing} 笔${extra > 0 ? `，多选 ${extra} 笔` : ""}）`,
    },
    {
      id: "address_unique",
      label: "2. 短码唯一地址锁",
      passed: gate2,
      detail: gate2
        ? `唯一命中短码 ${cleanNo}：${selectedAddr.slice(0, 48)}`
        : dup
          ? `危险：短码 ${cleanNo} 命中 ${options.length > 1 ? options.length : (input.verifiedUniqueCount ?? 2)} 条重复地址，禁止下单！`
          : !addrMatch
            ? `已选发件地址未严格匹配短码 ${cleanNo}（当前框内：${selectedAddr || "未选择"}）`
            : `尚未完成下拉唯一地址扫描校验（短码 ${cleanNo}，选项数 ${options.length}）`,
    },
    {
      id: "carrier_rule",
      label: "3. 主/兜底快递聚单规则",
      passed: gate3,
      detail: gate3
        ? `当前物流商「${input.selectedCarrierText.trim()}」符合聚单阶梯规则`
        : `当前物流商「${input.selectedCarrierText.trim() || "未选"}」不在允许名单（${[input.primaryCarrier, input.fallbackCarrier].filter(Boolean).join(" / ")}）`,
    },
    {
      id: "freight_and_clean",
      label: "4. 预估运费上限 & 零弹窗",
      passed: gate4,
      detail: freightDetail,
    },
    {
      id: "no_refunded_orders",
      label: "5. 零退货/退款防发锁",
      passed: gate5,
      detail: gate5 ? "核验全部目标单无退款/售后标记，可安全发件" : `⛔ 禁止发货！检测到退货/退款单：${refundedOrderIds.join("、")}`,
    },
  ];

  return {
    allGreen: gates.every((g) => g.passed),
    gates,
    matchedOrderIds: [...selectedSet],
    matchedAddressText: selectedAddr || options[0] || "",
    selectedCarrierText: input.selectedCarrierText.trim(),
    estimatedFreightFen: fen,
    ...(hasPerPkg ? { perPackageFreightFen: perPkg } : {}),
    maxSinglePackageFreightFen: maxSingleFen,
    blockingAlerts: cleanAlerts,
    refundedOrderIds,
  };
}

interface DedupedLogisticsRow {
  externalOrderId: string;
  trackingNo: string;
  carrierCode?: string;
  courierName?: string;
  courierPhone?: string;
  stationPhone?: string;
  pickedUpAtMs?: number;
  signedAtMs?: number;
  anomalyTypes?: string[];
  anomalyDesc?: string;
}

export function deduplicateScrapedLogistics(rows: readonly ScrapedShippedRow[]): {
  rows: DedupedLogisticsRow[];
  mergedDuplicatesCount: number;
} {
  const byKey = new Map<string, DedupedLogisticsRow>();
  let mergedDuplicatesCount = 0;

  for (const r of rows) {
    const trackingNo = String(r.trackingNo ?? "").trim();
    if (!trackingNo) continue;
    const carrierCode = r.carrierCode ?? normalizeCarrierCode(r.carrierLabel);
    const courierName = r.courierName?.trim() || undefined;
    const courierPhone = r.courierPhone?.trim() || undefined;
    const stationPhone = r.stationPhone?.trim() || undefined;
    const pickedUpAtMs = r.pickedUpAtMs ?? parseCstDateTimeMs(r.pickedUpAtText);
    const signedAtMs = r.signedAtMs ?? parseCstDateTimeMs(r.signedAtText);
    const anomalies = (r.anomalyTypes ?? []).map((s) => s.trim()).filter(Boolean);
    const anomalyDesc = r.anomalyDesc?.trim();

    for (const rawOrd of r.externalOrderIds) {
      const externalOrderId = String(rawOrd ?? "").trim();
      if (!externalOrderId) continue;
      const key = `${externalOrderId}::${trackingNo}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, {
          externalOrderId,
          trackingNo,
          ...(carrierCode ? { carrierCode } : {}),
          ...(courierName ? { courierName } : {}),
          ...(courierPhone ? { courierPhone } : {}),
          ...(stationPhone ? { stationPhone } : {}),
          ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}),
          ...(signedAtMs !== undefined ? { signedAtMs } : {}),
          ...(anomalies.length > 0 ? { anomalyTypes: [...new Set(anomalies)] } : {}),
          ...(anomalyDesc ? { anomalyDesc } : {}),
        });
      } else {
        mergedDuplicatesCount++;
        if (!prev.carrierCode && carrierCode) prev.carrierCode = carrierCode;
        if (!prev.courierName && courierName) prev.courierName = courierName;
        if (!prev.courierPhone && courierPhone) prev.courierPhone = courierPhone;
        if (!prev.stationPhone && stationPhone) prev.stationPhone = stationPhone;
        if (pickedUpAtMs !== undefined) prev.pickedUpAtMs = prev.pickedUpAtMs !== undefined ? Math.min(prev.pickedUpAtMs, pickedUpAtMs) : pickedUpAtMs;
        if (signedAtMs !== undefined) prev.signedAtMs = prev.signedAtMs !== undefined ? Math.max(prev.signedAtMs, signedAtMs) : signedAtMs;
        if (anomalies.length > 0) prev.anomalyTypes = [...new Set([...(prev.anomalyTypes ?? []), ...anomalies])];
        if (anomalyDesc && !prev.anomalyDesc) prev.anomalyDesc = anomalyDesc;
      }
    }
  }
  return { rows: [...byKey.values()], mergedDuplicatesCount };
}

export function extractPerLineScrapedBills(rows: readonly ScrapedBillDomRow[]): {
  bills: Array<{ trackingNo: string; totalCostFen: number; billKey: string; lineCount: number }>;
  errors: string[];
  duplicatesSkipped: number;
} {
  const bills: Array<{ trackingNo: string; totalCostFen: number; billKey: string; lineCount: number }> = [];
  const seen = new Set<string>();
  const errors: string[] = [];
  let duplicatesSkipped = 0;

  for (const r of rows) {
    const trackingNo = String(r.trackingNo ?? "").trim();
    if (!trackingNo) continue;
    if (!Number.isSafeInteger(r.amountFen)) {
      errors.push(`运单 ${trackingNo} 运费金额非法`);
      continue;
    }
    const rawBillId = String(r.billId ?? "").trim();
    const rawFeeType = String(r.feeType ?? "").trim();
    const rawTs = String(r.settlementTimestamp ?? "").trim();
    const billKey = rawBillId
      ? `${trackingNo}|id:${rawBillId}`
      : `${trackingNo}|${rawFeeType}|${r.amountFen}|${rawTs}`;
    if (seen.has(billKey)) {
      duplicatesSkipped++;
      continue;
    }
    seen.add(billKey);
    bills.push({ trackingNo, totalCostFen: r.amountFen, billKey, lineCount: 1 });
  }

  return errors.length > 0 ? { bills: [], errors, duplicatesSkipped } : { bills, errors: [], duplicatesSkipped };
}

export function aggregateScrapedBills(rows: readonly ScrapedBillDomRow[]): {
  bills: Array<{ trackingNo: string; totalCostFen: number; lineCount: number }>;
  errors: string[];
  duplicatesSkipped: number;
} {
  const byTrack = new Map<string, { trackingNo: string; totalCostFen: number; lineCount: number }>();
  const seen = new Set<string>();
  const errors: string[] = [];
  let duplicatesSkipped = 0;

  for (const r of rows) {
    const trackingNo = String(r.trackingNo ?? "").trim();
    if (!trackingNo) continue;
    if (!Number.isSafeInteger(r.amountFen)) {
      errors.push(`运单 ${trackingNo} 运费金额非法`);
      continue;
    }
    const key = [trackingNo, r.feeType ?? "", r.amountFen, r.settlementTimestamp ?? "", r.billId ?? ""].map((v) => String(v).trim()).join("|");
    if (seen.has(key)) {
      duplicatesSkipped++;
      continue;
    }
    seen.add(key);
    const prev = byTrack.get(trackingNo);
    if (prev) {
      prev.totalCostFen += r.amountFen;
      prev.lineCount += 1;
    } else {
      byTrack.set(trackingNo, { trackingNo, totalCostFen: r.amountFen, lineCount: 1 });
    }
  }

  const bills = [...byTrack.values()];
  for (const b of bills) {
    if (b.totalCostFen < 0) errors.push(`运单 ${b.trackingNo} 聚合运费为负（${b.totalCostFen} 分），请核对退款冲正行`);
  }
  return errors.length > 0 ? { bills: [], errors, duplicatesSkipped } : { bills, errors: [], duplicatesSkipped };
}

export function evaluateAftersaleGuard(card: OrderFulfillmentCard): {
  severity: "danger" | "warn" | "safe";
  headline: string;
  bullets: string[];
} {
  if (!card.found) {
    return {
      severity: "warn",
      headline: "后台暂未查到此订单号（可能尚未导单或非本平台单）",
      bullets: ["请先核实是否已在「导单」Tab 导入最新订单表，避免漏拦未开工退款。"],
    };
  }
  const bullets = [
    `包裹号：${card.packageId ?? "-"} · 状态：${card.packageStatus ?? "-"} · 织女短码：${card.weaverNo ?? "未派"}`,
    `款式：${card.skuSummary ?? "-"}`,
    card.startedMakingAt ? `开工时间：${new Date(card.startedMakingAt).toLocaleString("zh-CN")}` : "",
    card.bagQrCode ? `唯一袋码：${card.bagQrCode}` : "",
    card.trackingNo ? `运单号：${card.trackingNo}（${card.shipmentStatus ?? "-"}）` : "",
    card.qcPhotos?.frontOnScaleCard || card.qcPhotos?.sidePlumpness ? "已有正/侧 2 张质检留底照片，可直接下载举证" : "",
    card.sealedPhotoFileId ? "已有封签封袋留痕照片" : "",
    card.anomalyTypes?.length ? `物流异常记录：${card.anomalyTypes.join("、")}` : "",
  ].filter(Boolean);

  return card.isMakingOrPast
    ? { severity: "danger", headline: "⛔ 严防手滑误同意：该订单已开工或已发出！请核查是否定制不可退 / 须退回平台站点检品！", bullets }
    : { severity: "safe", headline: "✅ 尚未开工：可安全同意退款（同步导入售后表将自动秒拦停派）", bullets };
}

export function evaluateShopSafetySwitches(s: ShopSwitchSnapshot): ShopSwitchAuditReport {
  const origin = s.shipOriginText.trim();
  const ret = s.defaultReturnAddressText.trim();
  const rows: Array<[ShopSwitchAuditItem["id"], string, boolean, boolean, string, string, string]> = [
    ["auto_merge", "1. 合并寄件设置 · 自动合并 = 关", s.autoMergeVisible && s.autoMergeEnabled !== null, s.autoMergeEnabled === false, "请打开「在线寄件 → 合并寄件设置」弹窗后再点巡检", "✅ 已关闭（安全）", "⛔ 当前为【开启】状态！跨织女同买家订单会自动合单撞车，请立即关闭！"],
    ["ship_origin", "2. 发货地配置 = 系统计算发货地", Boolean(origin), origin.includes("系统计算"), "请在「地址库 → 发货地配置」页面巡检", `✅ 当前为「${origin}」`, `⛔ 当前为「${origin}」，异地织女发货易触发发货地准确率低风控，请改为「系统计算发货地」！`],
    ["auto_ship", "3. 自动发货设置（一品一件揽收自动发）= 开", s.autoShipVisible && s.autoShipEnabled !== null, s.autoShipEnabled === true, "请在「在线寄件 → 自动发货设置」弹窗巡检", "✅ 已开启", "⚠️ 当前关闭，建议开启以防 24 小时揽收超时罚单"],
    ["default_return", "4. 默认退货地址 = 平台退货仓", Boolean(ret), !SHORT_CODE_RE.test(ret.toUpperCase()), "请在「地址库」页面核对带有「默认退货地址」标记的记录", `✅ 当前默认退货地址：${ret.slice(0, 48)}`, `⛔ 危险：默认退货地址疑似指向织女短码（${ret.slice(0, 40)}），请改回平台退货站点！`],
  ];
  const items: ShopSwitchAuditItem[] = rows.map(([id, label, vis, ok, miss, okMsg, badMsg]) => ({
    id,
    label,
    status: !vis ? "not_on_page" : ok ? "ok" : "violation",
    detail: !vis ? miss : ok ? okMsg : badMsg,
  }));
  return { hasViolation: items.some((i) => i.status === "violation"), items };
}

export function diffStockWaterlines(
  plan: Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }>,
  shelfRows: readonly ScrapedGoodsStockRow[],
): Array<{ skuCode: string; title: string; shelfStock: number | null; safeStock: number; readyStock: number; craftCapacity: number; oversellRisk: boolean }> {
  const shelfMap = new Map<string, ScrapedGoodsStockRow>();
  for (const r of shelfRows) {
    const k = r.skuCode.trim().toUpperCase();
    if (k) shelfMap.set(k, r);
  }
  return Object.entries(plan).map(([skuCode, v]) => {
    const hit = shelfMap.get(skuCode.trim().toUpperCase());
    const shelfStock = hit ? hit.shelfStock : null;
    return { skuCode, title: hit?.title ?? skuCode, shelfStock, safeStock: v.totalSafeQty, readyStock: v.readyStock, craftCapacity: v.craftCapacity, oversellRisk: shelfStock !== null && shelfStock > v.totalSafeQty };
  });
}

export function validateNewAddressForm(form: {
  alias: string;
  contactPhone: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  aftersaleRemark?: string;
}): { valid: boolean; errors: string[] } {
  const detail = form.detail.trim();
  const errors = [
    !form.alias.trim() && "联系人别名不能为空（格式应为 D1-ZJ26108-姓名）",
    !/^1\d{10}$/.test(form.contactPhone.trim()) && "手机号必须为 11 位大陆手机号",
    (!form.province.trim() || !form.city.trim()) && "省市不能为空",
    detail.length < 5 && "详细地址过短（须含街道/小区/门牌号 ≥5 字，防抖店报错 5 次当日锁死）",
    /[*<>]/.test(detail) && "详细地址含非法掩码或特殊符号",
    (form.aftersaleRemark ?? "").trim().length > 0 && "严禁填写「售后备注」（该字段直接展示给买家，必须留空！）",
  ].filter((x): x is string => Boolean(x));
  return { valid: errors.length === 0, errors };
}

export function evaluateAddressDeleteLocks(input: {
  targetWeaverNo: string;
  inFlightPackageCount: number | null;
  lock1UnknownReason?: string;
  rows: readonly ScrapedAddressRow[];
}): AddressDeleteLockReport {
  const cleanNo = input.targetWeaverNo.trim().toUpperCase();
  const matching = input.rows.filter((r) => cleanNo.length > 0 && (r.weaverNo?.toUpperCase() === cleanNo || extractWeaverShortCode(r.fullRowText) === cleanNo));
  const single = matching.length === 1 ? matching[0] : undefined;
  const known = typeof input.inFlightPackageCount === "number" && Number.isSafeInteger(input.inFlightPackageCount) && input.inFlightPackageCount >= 0;
  const lock1 = known && input.inFlightPackageCount === 0;
  const lock2 = Boolean(single) && !single!.isDefaultAddress && !/默认/.test(single!.first5ColsText);
  const lock3 = matching.length === 1;

  const locks: AddressDeleteLockReport["locks"] = [
    {
      lockNo: 1,
      label: "锁 1 · 后台零在途抖店包裹",
      passed: lock1,
      detail: !known
        ? `⛔ ${input.lock1UnknownReason || "无法确认后台在途包裹数（离线或后台未返回），按安全默认禁止删除！"}`
        : lock1 ? "✅ 后台核验全链路无在途抖店包裹" : `⛔ 仍有 ${input.inFlightPackageCount} 笔在途抖店包裹，严禁删址或冷降级！`,
    },
    {
      lockNo: 2,
      label: "锁 2 · 非默认发/退货地址（前 5 列不含「默认」）",
      passed: lock2,
      detail: !single
        ? "等待锁 3 唯一命中目标行后核验"
        : lock2 ? "✅ 前 5 列不含「默认」字样，确认非默认发/退货地址" : "⛔ 危险：该行前 5 列含「默认」标签（抖店默认地址仍显示删除按钮），严禁删除！",
    },
    {
      lockNo: 3,
      label: "锁 3 · 短码唯一命中 1 条记录",
      passed: lock3,
      detail: lock3
        ? `✅ 唯一命中 rowKey=${single!.rowKey}（${cleanNo}）`
        : matching.length === 0 ? `未在地址库找到短码 ${cleanNo}（请核对短码或检查是否已被删除）` : `⛔ 危险：短码 ${cleanNo} 命中 ${matching.length} 条记录，禁止删除！`,
    },
  ];
  return { safeToDelete: locks.every((l) => l.passed), locks, targetRowKey: single?.rowKey, remoteNoRecordRows: input.rows.filter((r) => r.isRemoteNoRecord) };
}

export function getCstDateKey(nowMs: number = Date.now()): string {
  const cst = new Date(nowMs + 8 * 3_600_000);
  return `${cst.getUTCFullYear()}-${pad2(cst.getUTCMonth() + 1)}-${pad2(cst.getUTCDate())}`;
}

export function formatCstHm(tsMs: number): string {
  const cst = new Date(tsMs + 8 * 3_600_000);
  return `${pad2(cst.getUTCHours())}:${pad2(cst.getUTCMinutes())}`;
}
