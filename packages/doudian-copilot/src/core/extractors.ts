import type {
  AddressDeleteLockItem,
  AddressDeleteLockReport,
  DailyProgressRecord,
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

/**
 * Strictly extracts 18–22 digit Doudian order IDs WITHOUT word boundaries `\b`,
 * because 2026-12-06 live probe confirmed `已寄件` concatenates the 19-digit order ID
 * directly against masked buyer nicknames (e.g. `6941234567890123456周*`).
 */
const DOUDIAN_ORDER_ID_RE = /(?<!\d)\d{18,22}(?!\d)/g;

/** 7-char GB province permanent short code (e.g. `ZJ26108`) or legacy `WV-JZH-001`. */
const SHORT_CODE_RE = /(?<![A-Z0-9])([A-Z]{2}\d{5}|WV-[A-Z0-9]{2,4}-\d{3,4})(?![A-Z0-9])/i;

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
  "即将揽收超时",
  "即将发运超时",
  "揽收超时",
  "发运超时",
  "揽收失败",
  "滞留",
  "派送异常",
  "物流异常",
  "虚假发货",
];

export function classifyPageUrl(rawUrl: string): DoudianPageKind {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return "unsupported";
  }
  const host = u.hostname.toLowerCase();
  const path = u.pathname.toLowerCase();

  if (host !== "fxg.jinritemai.com") {
    return "unsupported";
  }
  if (path.includes("/logistics/online-post")) return "online_post";
  if (path.includes("/logistics/parcelcenter")) return "parcel_center";
  if (path.includes("/morder/order/list") || path.includes("/morder/order/export")) return "order_list";
  if (path.includes("/aftersale")) return "aftersale_list";
  if (path.includes("/settlement_center/merchant-shipping")) return "shipping_bill";
  if (path.includes("/logistics/address-list")) return "address_list";
  if (path.includes("/online-express/price-inquiry")) return "price_inquiry";
  if (path.includes("/ffa/g/list") || path.includes("/ffa/g/")) return "goods_list";
  return "unsupported";
}

export function extractOrderIdsFromText(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of String(text).matchAll(DOUDIAN_ORDER_ID_RE)) {
    const id = m[0];
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function extractWeaverShortCode(text: string): string | undefined {
  if (!text) return undefined;
  const m = SHORT_CODE_RE.exec(text.toUpperCase());
  return m?.[1];
}

/**
 * Extracts SKU code from a Doudian order-list row text in strict priority order:
 *  1. Explicit merchant code (`商家编码` / `SKU编码` / `货号`);
 *  2. Explicit bracketed alphanumeric SKU code (e.g. `【TZ-SASA-01】`);
 *  3. Bracketed numeric style tag (e.g. `【钩织花】【004号】` -> `SKU-004`).
 * Returns empty string when none is found so backend dry-run still fails closed.
 */
export function extractSkuCodeFromOrderRowText(text: string): string {
  const s = String(text ?? "");
  const explicit = /(?:商家编码|SKU编码|货号)[：:\s]*([A-Za-z0-9_-]{3,40})/.exec(s);
  if (explicit?.[1]) return explicit[1].trim();
  const bracketSku = /[【\[]([A-Za-z]{2,8}-[A-Za-z0-9_-]{2,24})[】\]]/.exec(s);
  if (bracketSku?.[1]) return bracketSku[1].trim();
  const bracketNum = /[【\[](\d{2,6})号?[】\]]/.exec(s);
  if (bracketNum?.[1]) return `SKU-${bracketNum[1]}`;
  return "";
}

/**
 * Extracts masked buyer name (e.g. `熊*`) from compact Doudian order-list text where price
 * directly precedes name (`¥1.00熊*，1**********`).
 */
export function extractMaskedBuyerNameFromOrderRowText(text: string): string {
  const s = String(text ?? "");
  const m = /(?:^|[\s|，,\d.])([\u4e00-\u9fa5A-Za-z]{1,4}\*{1,3})\s*[，,]\s*1(?:\d{2}\*{4}\d{4}|\*{6,10})/.exec(s);
  return m?.[1] ?? "买家*";
}

export function normalizeCarrierCode(raw: string | undefined): string | undefined {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (!clean) return undefined;
  for (const [code, aliases] of CARRIER_ALIASES) {
    if (aliases.some((a) => clean.includes(a))) return code;
  }
  return clean;
}

export function parseYuanTextToFen(raw: string | undefined): number | null {
  const s = String(raw ?? "")
    .replace(/[¥￥,\s元]/g, "")
    .trim();
  if (!s) return null;
  const m = /^([+-]?\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const sign = m[1]!.startsWith("-") ? -1 : 1;
  const whole = Math.abs(Number.parseInt(m[1]!, 10));
  const frac = Number.parseInt((m[2] ?? "").padEnd(2, "0"), 10);
  const fen = sign * (whole * 100 + frac);
  return Number.isSafeInteger(fen) ? fen : null;
}

export function parseCstDateTimeMs(raw: string | undefined): number | undefined {
  const s = String(raw ?? "").trim();
  if (!s || s === "-" || s === "--") return undefined;
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(s);
  if (!m) return undefined;
  const y = m[1]!;
  const mo = m[2]!.padStart(2, "0");
  const d = m[3]!.padStart(2, "0");
  const hh = (m[4] ?? "00").padStart(2, "0");
  const mm = (m[5] ?? "00").padStart(2, "0");
  const ss = (m[6] ?? "00").padStart(2, "0");
  const ms = Date.parse(`${y}-${mo}-${d}T${hh}:${mm}:${ss}+08:00`);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * P0-1: 4-Gate Hard Assertion Engine (`docs/06` §1.6).
 * Strictly read-only verifier — returns green ONLY when all 4 invariants hold simultaneously.
 * The human operator MUST click the final Doudian submit button after reviewing these 4 lamps.
 */
export function evaluateFourDispatchGates(input: {
  targetOrderIds: readonly string[];
  selectedOrderIds: readonly string[];
  weaverNo: string;
  matchedAddressOptions: readonly string[];
  selectedAddressText?: string;
  selectedCarrierText: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  estimatedFreightFen: number | null;
  maxFreightFen: number;
  blockingAlerts: readonly string[];
  knownRefundedOrderIds?: readonly string[];
  rowRefundedOrderIds?: readonly string[];
}): FourGateAssertionReport {
  const targetSet = new Set(input.targetOrderIds.map((s) => s.trim()).filter(Boolean));
  const selectedSet = new Set(input.selectedOrderIds.map((s) => s.trim()).filter(Boolean));
  const missingOrders = [...targetSet].filter((id) => !selectedSet.has(id));
  const extraOrders = [...selectedSet].filter((id) => !targetSet.has(id));
  const gate1Passed = targetSet.size > 0 && missingOrders.length === 0 && extraOrders.length === 0;

  const cleanNo = input.weaverNo.trim().toUpperCase();
  const normalizedOptions = input.matchedAddressOptions.map((s) => s.trim()).filter(Boolean);
  const selectedAddr = (input.selectedAddressText ?? "").trim();
  const addrContainsNo = (txt: string): boolean => cleanNo.length > 0 && txt.toUpperCase().includes(cleanNo);
  const gate2Passed =
    (normalizedOptions.length === 1 && addrContainsNo(normalizedOptions[0]!)) ||
    (normalizedOptions.length === 0 && addrContainsNo(selectedAddr));
  const matchedAddressText = normalizedOptions[0] ?? selectedAddr;

  const allowedCarriers = [
    normalizeCarrierCode(input.primaryCarrier),
    normalizeCarrierCode(input.fallbackCarrier),
  ].filter((c): c is string => Boolean(c));
  const selectedCarrierCode = normalizeCarrierCode(input.selectedCarrierText);
  const gate3Passed = Boolean(selectedCarrierCode) && allowedCarriers.includes(selectedCarrierCode!);

  const cleanAlerts = input.blockingAlerts.map((a) => a.trim()).filter(Boolean);
  const freightOk =
    input.estimatedFreightFen !== null &&
    input.estimatedFreightFen > 0 &&
    input.estimatedFreightFen <= input.maxFreightFen;
  const gate4Passed = freightOk && cleanAlerts.length === 0;

  const knownRefundSet = new Set((input.knownRefundedOrderIds ?? []).map((s) => s.trim()).filter(Boolean));
  const rowRefundSet = new Set((input.rowRefundedOrderIds ?? []).map((s) => s.trim()).filter(Boolean));
  const refundedOrderIds = [
    ...new Set([
      ...[...targetSet].filter((id) => knownRefundSet.has(id) || rowRefundSet.has(id)),
      ...[...selectedSet].filter((id) => knownRefundSet.has(id) || rowRefundSet.has(id)),
    ]),
  ];
  const gate5Passed = refundedOrderIds.length === 0;

  const gates: GateCheckItem[] = [
    {
      id: "orders_exact",
      label: "1. 订单全等校验",
      passed: gate1Passed,
      detail: gate1Passed
        ? `已精准命中全部 ${targetSet.size} 笔目标订单，无漏选/多选`
        : `目标 ${targetSet.size} 笔，当前选中 ${selectedSet.size} 笔（漏 ${missingOrders.length} / 多 ${extraOrders.length}）`,
    },
    {
      id: "address_unique",
      label: "2. 短码唯一地址锁",
      passed: gate2Passed,
      detail: gate2Passed
        ? `唯一命中短码 ${cleanNo}：${matchedAddressText.slice(0, 48)}`
        : normalizedOptions.length > 1
          ? `危险：短码 ${cleanNo} 命中 ${normalizedOptions.length} 条地址，禁止下单！`
          : `未唯一命中短码 ${cleanNo}（当前：${matchedAddressText || "未选择"}）`,
    },
    {
      id: "carrier_rule",
      label: "3. 主/兜底快递聚单规则",
      passed: gate3Passed,
      detail: gate3Passed
        ? `当前物流商「${input.selectedCarrierText.trim()}」符合聚单阶梯规则`
        : `当前物流商「${input.selectedCarrierText.trim() || "未选"}」不在允许名单（${[input.primaryCarrier, input.fallbackCarrier].filter(Boolean).join(" / ")}）`,
    },
    {
      id: "freight_and_clean",
      label: "4. 预估运费上限 & 零弹窗",
      passed: gate4Passed,
      detail:
        cleanAlerts.length > 0
          ? `检测到页面异常弹窗：${cleanAlerts.join("；")}`
          : input.estimatedFreightFen === null
            ? `尚未读取到页面预估运费（请先点选快递商触发计价；阈值 ≤ ¥${(input.maxFreightFen / 100).toFixed(2)}）`
            : input.estimatedFreightFen > input.maxFreightFen
              ? `预估运费 ¥${(input.estimatedFreightFen / 100).toFixed(2)} 超出上限 ¥${(input.maxFreightFen / 100).toFixed(2)}`
              : `预估运费 ¥${(input.estimatedFreightFen / 100).toFixed(2)} ≤ 上限 ¥${(input.maxFreightFen / 100).toFixed(2)}，无拦截弹窗`,
    },
    {
      id: "no_refunded_orders",
      label: "5. 零退货/退款防发锁",
      passed: gate5Passed,
      detail: gate5Passed
        ? "核验全部目标单无退款/售后标记，可安全发件"
        : `⛔ 禁止发货！检测到退货/退款单：${refundedOrderIds.join("、")}`,
    },
  ];

  return {
    allGreen: gates.every((g) => g.passed),
    gates,
    matchedOrderIds: [...selectedSet],
    matchedAddressText,
    selectedCarrierText: input.selectedCarrierText.trim(),
    estimatedFreightFen: input.estimatedFreightFen,
    blockingAlerts: cleanAlerts,
    refundedOrderIds,
  };
}

/**
 * P0-2 / P0-3 / P1-4: Converts scraped `已寄件` or `包裹中心` DOM rows into deduplicated
 * `admin.importDouyinLogistics` payload rows.
 * Strictly enforces: ONLY non-empty `pickedUpAtMs` (`揽件时间`) advances `ready_to_ship -> shipped`.
 */
export function deduplicateScrapedLogistics(rows: readonly ScrapedShippedRow[]): {
  rows: Array<{
    externalOrderId: string;
    trackingNo: string;
    carrierCode?: string;
    pickedUpAtMs?: number;
    signedAtMs?: number;
    anomalyTypes?: string[];
    anomalyDesc?: string;
  }>;
  mergedDuplicatesCount: number;
} {
  const byKey = new Map<
    string,
    {
      externalOrderId: string;
      trackingNo: string;
      carrierCode?: string;
      pickedUpAtMs?: number;
      signedAtMs?: number;
      anomalyTypes?: string[];
      anomalyDesc?: string;
    }
  >();
  let mergedDuplicatesCount = 0;

  for (const r of rows) {
    const trackingNo = String(r.trackingNo ?? "").trim();
    if (!trackingNo) continue;
    const carrierCode = r.carrierCode ?? normalizeCarrierCode(r.carrierLabel);
    const pickedUpAtMs = r.pickedUpAtMs ?? parseCstDateTimeMs(r.pickedUpAtText);
    const signedAtMs = r.signedAtMs ?? parseCstDateTimeMs(r.signedAtText);
    const anomalies = (r.anomalyTypes ?? []).map((s) => s.trim()).filter(Boolean);

    for (const rawOrd of r.externalOrderIds) {
      const externalOrderId = String(rawOrd ?? "").trim();
      if (!externalOrderId) continue;
      const key = `${externalOrderId}::${trackingNo}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          externalOrderId,
          trackingNo,
          ...(carrierCode ? { carrierCode } : {}),
          ...(pickedUpAtMs !== undefined ? { pickedUpAtMs } : {}),
          ...(signedAtMs !== undefined ? { signedAtMs } : {}),
          ...(anomalies.length > 0 ? { anomalyTypes: [...new Set(anomalies)] } : {}),
          ...(r.anomalyDesc?.trim() ? { anomalyDesc: r.anomalyDesc.trim() } : {}),
        });
      } else {
        mergedDuplicatesCount++;
        if (!existing.carrierCode && carrierCode) existing.carrierCode = carrierCode;
        if (pickedUpAtMs !== undefined) {
          existing.pickedUpAtMs =
            existing.pickedUpAtMs !== undefined ? Math.min(existing.pickedUpAtMs, pickedUpAtMs) : pickedUpAtMs;
        }
        if (signedAtMs !== undefined) {
          existing.signedAtMs =
            existing.signedAtMs !== undefined ? Math.max(existing.signedAtMs, signedAtMs) : signedAtMs;
        }
        if (anomalies.length > 0) {
          const set = new Set(existing.anomalyTypes ?? []);
          for (const a of anomalies) set.add(a);
          existing.anomalyTypes = [...set];
        }
        if (r.anomalyDesc?.trim() && !existing.anomalyDesc) {
          existing.anomalyDesc = r.anomalyDesc.trim();
        }
      }
    }
  }

  return { rows: [...byKey.values()], mergedDuplicatesCount };
}

/** P0-3: Aggregates pre-deducted (`配送费（预扣）`) + next-day weight diff (`配送费`) DOM rows by `trackingNo`. */
export function aggregateScrapedBills(rows: readonly ScrapedBillDomRow[]): {
  bills: Array<{ trackingNo: string; totalCostFen: number; lineCount: number }>;
  errors: string[];
} {
  const byTrack = new Map<string, { trackingNo: string; totalCostFen: number; lineCount: number }>();
  const errors: string[] = [];

  for (const r of rows) {
    const trackingNo = String(r.trackingNo ?? "").trim();
    if (!trackingNo) continue;
    if (!Number.isSafeInteger(r.amountFen)) {
      errors.push(`运单 ${trackingNo} 运费金额非法`);
      continue;
    }
    const prev = byTrack.get(trackingNo);
    if (!prev) {
      byTrack.set(trackingNo, { trackingNo, totalCostFen: r.amountFen, lineCount: 1 });
    } else {
      prev.totalCostFen += r.amountFen;
      prev.lineCount += 1;
    }
  }

  const bills = [...byTrack.values()];
  for (const b of bills) {
    if (b.totalCostFen < 0) {
      errors.push(`运单 ${b.trackingNo} 聚合运费为负（${b.totalCostFen} 分），请核对退款冲正行`);
    }
  }
  return errors.length > 0 ? { bills: [], errors } : { bills, errors: [] };
}

/** P1-2: After-sales refund guard — flags red alert if custom/handmade order has already entered making or beyond. */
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
  const bullets: string[] = [
    `包裹号：${card.packageId ?? "-"} · 状态：${card.packageStatus ?? "-"} · 织女短码：${card.weaverNo ?? "未派"}`,
    `款式：${card.skuSummary ?? "-"}`,
  ];
  if (card.startedMakingAt) {
    bullets.push(`开工时间：${new Date(card.startedMakingAt).toLocaleString("zh-CN")}`);
  }
  if (card.bagQrCode) bullets.push(`唯一袋码：${card.bagQrCode}`);
  if (card.trackingNo) {
    bullets.push(`运单号：${card.trackingNo}（${card.shipmentStatus ?? "-"}）`);
  }
  if (card.qcPhotos?.frontOnScaleCard || card.qcPhotos?.sidePlumpness) {
    bullets.push("已有正/侧 2 张质检留底照片，可直接下载举证");
  }
  if (card.sealedPhotoFileId) {
    bullets.push("已有封签封袋留痕照片");
  }
  if (card.anomalyTypes?.length) {
    bullets.push(`物流异常记录：${card.anomalyTypes.join("、")}`);
  }

  if (card.isMakingOrPast) {
    return {
      severity: "danger",
      headline: "⛔ 严防手滑误同意：该订单已开工或已发出！请核查是否定制不可退 / 须退回平台站点检品！",
      bullets,
    };
  }
  return {
    severity: "safe",
    headline: "✅ 尚未开工：可安全同意退款（同步导入售后表将自动秒拦停派）",
    bullets,
  };
}

/** P1-3: Audits the 4 mandatory Doudian shop safety switches (using ONLY visible modal/page state). */
export function evaluateShopSafetySwitches(snapshot: ShopSwitchSnapshot): ShopSwitchAuditReport {
  const items: ShopSwitchAuditItem[] = [];

  if (!snapshot.autoMergeVisible || snapshot.autoMergeEnabled === null) {
    items.push({
      id: "auto_merge",
      label: "1. 合并寄件设置 · 自动合并 = 关",
      status: "not_on_page",
      detail: "请打开「在线寄件 → 合并寄件设置」弹窗后再点巡检",
    });
  } else if (snapshot.autoMergeEnabled) {
    items.push({
      id: "auto_merge",
      label: "1. 合并寄件设置 · 自动合并 = 关",
      status: "violation",
      detail: "⛔ 当前为【开启】状态！跨织女同买家订单会自动合单撞车，请立即关闭！",
    });
  } else {
    items.push({
      id: "auto_merge",
      label: "1. 合并寄件设置 · 自动合并 = 关",
      status: "ok",
      detail: "✅ 已关闭（安全）",
    });
  }

  const originTxt = snapshot.shipOriginText.trim();
  if (!originTxt) {
    items.push({
      id: "ship_origin",
      label: "2. 发货地配置 = 系统计算发货地",
      status: "not_on_page",
      detail: "请在「地址库 → 发货地配置」页面巡检",
    });
  } else if (originTxt.includes("系统计算")) {
    items.push({
      id: "ship_origin",
      label: "2. 发货地配置 = 系统计算发货地",
      status: "ok",
      detail: `✅ 当前为「${originTxt}」`,
    });
  } else {
    items.push({
      id: "ship_origin",
      label: "2. 发货地配置 = 系统计算发货地",
      status: "violation",
      detail: `⛔ 当前为「${originTxt}」，异地织女发货易触发发货地准确率低风控，请改为「系统计算发货地」！`,
    });
  }

  if (!snapshot.autoShipVisible || snapshot.autoShipEnabled === null) {
    items.push({
      id: "auto_ship",
      label: "3. 自动发货设置（一品一件揽收自动发）= 开",
      status: "not_on_page",
      detail: "请在「在线寄件 → 自动发货设置」弹窗巡检",
    });
  } else if (snapshot.autoShipEnabled) {
    items.push({
      id: "auto_ship",
      label: "3. 自动发货设置（一品一件揽收自动发）= 开",
      status: "ok",
      detail: "✅ 已开启",
    });
  } else {
    items.push({
      id: "auto_ship",
      label: "3. 自动发货设置（一品一件揽收自动发）= 开",
      status: "violation",
      detail: "⚠️ 当前关闭，建议开启以防 24 小时揽收超时罚单",
    });
  }

  const retTxt = snapshot.defaultReturnAddressText.trim();
  if (!retTxt) {
    items.push({
      id: "default_return",
      label: "4. 默认退货地址 = 平台退货仓",
      status: "not_on_page",
      detail: "请在「地址库」页面核对带有「默认退货地址」标记的记录",
    });
  } else if (SHORT_CODE_RE.test(retTxt.toUpperCase())) {
    items.push({
      id: "default_return",
      label: "4. 默认退货地址 = 平台退货仓",
      status: "violation",
      detail: `⛔ 危险：默认退货地址疑似指向织女短码（${retTxt.slice(0, 40)}），请改回平台退货站点！`,
    });
  } else {
    items.push({
      id: "default_return",
      label: "4. 默认退货地址 = 平台退货仓",
      status: "ok",
      detail: `✅ 当前默认退货地址：${retTxt.slice(0, 48)}`,
    });
  }

  return {
    hasViolation: items.some((i) => i.status === "violation"),
    items,
  };
}

/** P1-3: Diffs Admin live safe stock plan vs visible Doudian shelf stocks. */
export function diffStockWaterlines(
  plan: Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }>,
  shelfRows: readonly ScrapedGoodsStockRow[],
): Array<{
  skuCode: string;
  title: string;
  shelfStock: number | null;
  safeStock: number;
  readyStock: number;
  craftCapacity: number;
  oversellRisk: boolean;
}> {
  const shelfMap = new Map<string, ScrapedGoodsStockRow>();
  for (const r of shelfRows) {
    const code = r.skuCode.trim().toUpperCase();
    if (code) shelfMap.set(code, r);
  }
  return Object.entries(plan).map(([skuCode, v]) => {
    const hit = shelfMap.get(skuCode.trim().toUpperCase());
    const shelfStock = hit ? hit.shelfStock : null;
    return {
      skuCode,
      title: hit?.title ?? skuCode,
      shelfStock,
      safeStock: v.totalSafeQty,
      readyStock: v.readyStock,
      craftCapacity: v.craftCapacity,
      oversellRisk: shelfStock !== null && shelfStock > v.totalSafeQty,
    };
  });
}

/**
 * P1-5: Pre-validates new address fields BEFORE filling Doudian `新建地址` modal
 * (prevents triggering Doudian's 5x format-error daily ban, and strictly enforces empty `aftersaleRemark`).
 */
export function validateNewAddressForm(form: {
  alias: string;
  contactPhone: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  aftersaleRemark?: string;
}): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!form.alias.trim()) errors.push("联系人别名不能为空（格式应为 D1-ZJ26108-姓名）");
  if (!/^1\d{10}$/.test(form.contactPhone.trim())) errors.push("手机号必须为 11 位大陆手机号");
  if (!form.province.trim() || !form.city.trim()) errors.push("省市不能为空");
  const detail = form.detail.trim();
  if (detail.length < 5) {
    errors.push("详细地址过短（须含街道/小区/门牌号 ≥5 字，防抖店报错 5 次当日锁死）");
  }
  if (/[*<>]/.test(detail)) {
    errors.push("详细地址含非法掩码或特殊符号");
  }
  if ((form.aftersaleRemark ?? "").trim().length > 0) {
    errors.push("严禁填写「售后备注」（该字段直接展示给买家，必须留空！）");
  }
  return { valid: errors.length === 0, errors };
}

/**
 * P1-5: 3-Lock Safe-Delete Preflight for Doudian 500 address-book eviction (`docs/06` §1.6 & 2026-12-06 probe):
 *  - Lock 1: Backend zero-in-flight Doudian packages (`inFlightPackageCount === 0`);
 *  - Lock 2: `first5ColsText` MUST NOT match `/默认/` (default row STILL renders a `删除` button in Doudian!);
 *  - Lock 3: Exactly 1 visible row matching `targetWeaverNo`.
 * Also surfaces any `偏远无记录` anomaly rows on the page.
 */
export function evaluateAddressDeleteLocks(input: {
  targetWeaverNo: string;
  inFlightPackageCount: number;
  rows: readonly ScrapedAddressRow[];
}): AddressDeleteLockReport {
  const cleanNo = input.targetWeaverNo.trim().toUpperCase();
  const matching = input.rows.filter(
    (r) =>
      cleanNo.length > 0 &&
      (r.weaverNo?.toUpperCase() === cleanNo || r.fullRowText.toUpperCase().includes(cleanNo)),
  );
  const remoteNoRecordRows = input.rows.filter((r) => r.isRemoteNoRecord);
  const singleRow = matching.length === 1 ? matching[0] : undefined;

  const lock1Passed = input.inFlightPackageCount === 0;
  const lock2Passed = Boolean(singleRow) && !singleRow!.isDefaultAddress && !/默认/.test(singleRow!.first5ColsText);
  const lock3Passed = matching.length === 1;

  const locks: AddressDeleteLockItem[] = [
    {
      lockNo: 1,
      label: "锁 1 · 后台零在途抖店包裹",
      passed: lock1Passed,
      detail: lock1Passed
        ? "✅ 后台核验无在途抖店包裹"
        : `⛔ 仍有 ${input.inFlightPackageCount} 笔在途抖店包裹，严禁删址或冷降级！`,
    },
    {
      lockNo: 2,
      label: "锁 2 · 非默认发/退货地址（前 5 列不含「默认」）",
      passed: lock2Passed,
      detail: !singleRow
        ? "等待锁 3 唯一命中目标行后核验"
        : lock2Passed
          ? "✅ 前 5 列不含「默认」字样，确认非默认发/退货地址"
          : "⛔ 危险：该行前 5 列含「默认」标签（抖店默认地址仍显示删除按钮），严禁删除！",
    },
    {
      lockNo: 3,
      label: "锁 3 · 短码唯一命中 1 条记录",
      passed: lock3Passed,
      detail: lock3Passed
        ? `✅ 唯一命中 rowKey=${singleRow!.rowKey}（${cleanNo}）`
        : matching.length === 0
          ? `未在当前页找到短码 ${cleanNo}（请翻页或搜索该短码后再检）`
          : `⛔ 危险：短码 ${cleanNo} 命中 ${matching.length} 条记录，禁止删除！`,
    },
  ];

  return {
    safeToDelete: locks.every((l) => l.passed),
    locks,
    targetRowKey: singleRow?.rowKey,
    remoteNoRecordRows,
  };
}

/** Returns CST (`Asia/Shanghai`, UTC+8) date string `YYYY-MM-DD` for daily progress resets. */
export function getCstDateKey(nowMs: number = Date.now()): string {
  const cst = new Date(nowMs + 8 * 3_600_000);
  const y = cst.getUTCFullYear();
  const m = String(cst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(cst.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Formats epoch ms into short CST `HH:mm` for plain operator timestamps. */
export function formatCstHm(tsMs: number): string {
  const cst = new Date(tsMs + 8 * 3_600_000);
  const hh = String(cst.getUTCHours()).padStart(2, "0");
  const mm = String(cst.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export interface NextActionGuide {
  tone: "primary" | "warn" | "ok";
  title: string;
  subtitle: string;
  ctaLabel: string;
  actionId: "open_settings" | "sync_orders" | "go_ship" | "reconcile_parcels" | "go_addresses" | "all_done";
}

/**
 * Pure decision helper for the "今日任务" home hero banner:
 * recommends the single highest-priority next step in plain Chinese based on live state.
 */
export function buildNextActionGuide(input: {
  connected: boolean;
  pendingDispatchWeavers: number;
  pendingDispatchPackages: number;
  pendingAddressTodos: number;
  progress: DailyProgressRecord;
}): NextActionGuide {
  if (!input.connected) {
    return {
      tone: "warn",
      title: "先登录后台，再开始今天的工作",
      subtitle: "输入运营口令即可自动连上后台，之后不用再配。",
      ctaLabel: "去输入口令登录",
      actionId: "open_settings",
    };
  }
  if (input.pendingDispatchWeavers > 0) {
    return {
      tone: "primary",
      title: `现在有 ${input.pendingDispatchWeavers} 位织女（共 ${input.pendingDispatchPackages} 个包裹）等你发件`,
      subtitle: "插件会帮你自动跳去「在线寄件」并填好单号和地址，你只管看绿灯点下单。",
      ctaLabel: "开始逐个发件",
      actionId: "go_ship",
    };
  }
  if (!input.progress.parcelsAt) {
    return {
      tone: "primary",
      title: "先做早盘收尾：同步包裹揽收 & 异常转工单",
      subtitle: "点一下自动去包裹中心同步已揽收/签收单，顺手把超时异常转给后台。",
      ctaLabel: "一键同步包裹与异常",
      actionId: "reconcile_parcels",
    };
  }
  if (!input.progress.ordersSyncedAt) {
    return {
      tone: "primary",
      title: "把今天的新订单和退单导进后台",
      subtitle: "点一下自动抓订单页 + 售后页，免短信验证码，预检没问题再入库。",
      ctaLabel: "一键抓取新单与售后",
      actionId: "sync_orders",
    };
  }
  if (input.pendingAddressTodos > 0) {
    return {
      tone: "warn",
      title: `有 ${input.pendingAddressTodos} 位新织女待录抖店发件地址`,
      subtitle: "录好后她才能接抖店订单；插件会自动帮你把姓名、手机、地址都填好。",
      ctaLabel: "去录新织女地址",
      actionId: "go_addresses",
    };
  }
  return {
    tone: "ok",
    title: "今日主线任务已全部清零",
    subtitle: "可以随时打开抖店「售后管理」让插件自动亮红绿灯防误退，或等下一波新单。",
    ctaLabel: "刷新看看新动态",
    actionId: "all_done",
  };
}

/** Partitions batch-checked after-sale fulfillment cards so red danger alerts always float to the top. */
export function categorizeAftersaleCards(cards: readonly OrderFulfillmentCard[]): {
  danger: OrderFulfillmentCard[];
  safe: OrderFulfillmentCard[];
  unmatched: OrderFulfillmentCard[];
} {
  const danger: OrderFulfillmentCard[] = [];
  const safe: OrderFulfillmentCard[] = [];
  const unmatched: OrderFulfillmentCard[] = [];
  for (const c of cards) {
    if (!c.found) {
      unmatched.push(c);
    } else if (c.isMakingOrPast) {
      danger.push(c);
    } else {
      safe.push(c);
    }
  }
  return { danger, safe, unmatched };
}
