// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/doudian/rulesCore.ts — DO NOT EDIT.
// Run: node scripts/sync-shared-browser.mjs

export const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;

export const toCstDate = (utcMs        )       => new Date(utcMs + CST_OFFSET_MS);

export const excelSerialToCstUtcMs = (serial        )         =>
  Math.round((serial - 25569) * DAY_MS) - CST_OFFSET_MS;

export const isRecord = (v         )                               =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function readErrorMessage(err         , fallback = "")         {
  if (typeof err === "string" && err) return err;
  if (isRecord(err)) {
    if (typeof err.message === "string" && err.message) return err.message;
    if (typeof err.errMsg === "string" && err.errMsg) return err.errMsg;
  }
  return fallback;
}

export const readErrorCode = (err         )         =>
  isRecord(err) && typeof err.code === "string" ? err.code : "";

export const isWeChatCancelError = (err         )          =>
  isRecord(err) && String(err.errMsg || err.message || "").toLowerCase().includes("cancel");

export const normalizePhoneDigits = (raw        )         => {
  const d = String(raw || "").replace(/\D+/g, "");
  return (d.length === 13 && d.startsWith("86") ? d.slice(2) : d).slice(0, 11);
};

export const fenToYuanText = (fen                           )         =>
  (typeof fen === "number" && Number.isFinite(fen) ? fen / 100 : 0).toFixed(2);

// Single-source pure Doudian rules shared across @wxtz/shared, @wxtz/cloud, @wxtz/workstation (Node + Chromium in-page), and @wxtz/admin.
// MUST only import from ../clientPrimitives.ts so scripts/sync-shared-browser.mjs can strip types directly for browser ESM and in-page injection.

const RULES_REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

export const DOUDIAN_FALLBACK_CARRIER_ALLOWLIST                    = ["yunda", "zhongtong", "jtexpress", "yuantong", "shentong", "jd"];
export const CANCELLED_DOUDIAN_TRACK_STATUSES                      = new Set([
  "shop_canceled", "logistics_canceled", "canceled", "cancelled", "buyer_canceled", "platform_canceled", "courier_canceled",
]);
export const CARRIER_ALIASES                                                                                = [
  { code: "zhongtong", aliases: ["中通", "zto", "zhongtong"] },
  { code: "yunda", aliases: ["韵达", "yd", "yunda"] },
  { code: "yuantong", aliases: ["圆通", "yto", "yuantong"] },
  { code: "shentong", aliases: ["申通", "sto", "shentong"] },
  { code: "jtexpress", aliases: ["极兔", "jt", "j&t", "jtexpress"] },
  { code: "jd", aliases: ["京东", "jd"] },
  { code: "shunfeng", aliases: ["顺丰", "sf", "shunfeng"] },
  { code: "ems", aliases: ["邮政", "ems", "youzhengkd", "中国邮政"] },
  { code: "debangwuliu", aliases: ["德邦", "dbl", "debang", "debangwuliu"] },
  { code: "huitongkuaidi", aliases: ["百世", "htky", "baishi", "huitongkuaidi"] },
  { code: "kuayuesuyun", aliases: ["跨越", "kye", "kuayue", "kuayuesuyun"] },
  { code: "cainiaosudi", aliases: ["菜鸟", "菜鸟速递", "cnsd", "cainiaosudi"] },
  { code: "annengwuliu", aliases: ["安能", "ane", "anneng", "annengwuliu"] },
  { code: "zhaijisong", aliases: ["宅急送", "zjs", "zhaijisong"] },
  { code: "fengwang", aliases: ["丰网", "fwx", "fengwang"] },
];

export const ORDER_ROW_RISK_TAG_RULES                                                                 = [
  { re: /已改地址|修改地址|地址修改|地址变更|改址|改地址|转寄|换地址|地址异常|超区|停发|不可达|modify_addr|address_modify/i, label: "已改地址" },
  { re: /双地址/, label: "双地址" },
  { re: /地址不详/, label: "地址不详" },
  { re: /推迟发货/, label: "推迟发货" },
  { re: /预约发货/, label: "预约发货" },
  { re: /催发货/, label: "催发货" },
  { re: /明日达/, label: "明日达" },
  { re: /优先发货/, label: "优先发货" },
  { re: /超时未发货/, label: "超时未发货" },
  { re: /风控审核|平台风控|平台拦截|物流拦截|拦截中|拦截|延迟发货审核/, label: "平台风控/拦截" },
];

export const AFTERSALE_INTERVENTION_RE = /(待平台处理|待平台介入|平台介入中|客服介入中|仲裁中)/;
export const AFTERSALE_COUNTDOWN_PAREN_RE = /[（(][^（）()]{0,48}(?:自动关闭|超时|剩余|天后|小时后|分钟后|秒后)[^（）()]{0,48}[）)]/g;
export const AFTERSALE_COUNTDOWN_CLAUSE_RE = /(?:剩余|还有|\d+\s*(?:天|小时|分钟|秒)后)[^，,;；。]{0,20}自动关闭/g;
export const AFTERSALE_CLOSED_SUCCESS_RE = /(?:撤销|撤回|取消申请|关闭|拒绝|驳回)\s*(?:成功|完成)/;
export const AFTERSALE_DONE_CELL_RE = /(?:退款成功|售后完成|已退款|退货退款成功|仅退款成功|退货成功|售后成功|退款完成|成功|完成)/;
export const AFTERSALE_EXPLICIT_ACTIVE_CELL_RE =
  /(?:待商家|等待商家|待平台|待买家|等待买家|待审核|待处理|待退货|待收货|待修改|修改申请|退款中|退货中|处理中|售后中|换货中|补发中|退款申请中|退货申请中|补寄|维修|上门取件|待取件|协商|待仲裁|仲裁|拦截中|退款失败)/;
export const AFTERSALE_FALLBACK_ACTIVE_CELL_RE = /申请|退货/;
export const AFTERSALE_CLOSED_STAGE_RE = /关闭|撤销|撤回|取消|驳回|审核不通过|平台(?:已)?拒绝/;
export const AFTERSALE_CONFIRMED_REFUNDING_RE = /(?:待平台|平台介入|客服介入|仲裁|待买家退货|等待买家退货|待买家寄回|待商家收货|等待商家收货|待退货|待收货|退货中|已同意)/;
export const AFTERSALE_PENDING_REVIEW_STAGE_RE = /(?:待商家|等待商家|待审核|待处理|待修改|待买家修改|等待买家修改|待买家处理|等待买家处理|待买家|等待买家|修改申请|协商|退款失败|申请|商家(?:已)?拒绝)/;
export const AFTERSALE_CLOSED_STATUS_CODES                      = new Set([14, 28]);
export const AFTERSALE_ACTIVE_STATUS_CODES                      = new Set([6, 7, 11, 12, 27, 29, 39]);
export const AFTERSALE_CLOSED_TEXT_STRIP_RE = /售后(?:已)?关闭|退款(?:已)?关闭|维权关闭|已撤销/g;
export const CLOSED_CHILD_SKU_STATUS_RE = /已关闭|退款成功|已取消/;
export const ORDER_CLOSED_TEXT_RE = /订单已关闭|交易关闭|已取消/;
export const DOUDIAN_PENDING_ORDER_STATUS_CODE = 2;
export const DOUDIAN_PENDING_ORDER_STATUS_RE = /备货中|待发货/;
export const DOUDIAN_ORDER_CLOSED_STATUS_RE = /已关闭|已取消|退款成功/;

export const DOUDIAN_FORBIDDEN_TITLE_WORDS                    = Object.freeze([
  "零抽佣", "公益", "慈善", "助残",
  "宝宝", "婴儿", "婴童", "幼童", "儿童", "少儿", "玩具", "安抚偶", "儿童玩具", "婴幼儿玩具",
  "国家级", "世界级", "最高级", "第一品牌", "全网第一", "全网最低", "最便宜", "绝对", "极品", "顶级", "万能", "秒杀全网",
]);

export function computeDoudianTitleByteLength(title        )         {
  let bytes = 0;
  for (const ch of String(title ?? "").trim()) bytes += (ch.codePointAt(0) ?? 0) <= 0x7f ? 1 : 2;
  return bytes;
}

export function findForbiddenTitleWords(title        )           {
  const clean = String(title ?? "").trim();
  return clean ? DOUDIAN_FORBIDDEN_TITLE_WORDS.filter((w) => clean.includes(w)) : [];
}

export function classifyDoudianOrderStatus(statusCode          , statusText          )                             {
  const text = String(statusText ?? "").trim();
  const hasCode = statusCode !== undefined && statusCode !== null && String(statusCode).trim() !== "";
  const codeNum = hasCode ? Number(statusCode) : Number.NaN;
  const validCode = Number.isInteger(codeNum);
  if (validCode && codeNum === 4) return "closed";
  if (text && DOUDIAN_ORDER_CLOSED_STATUS_RE.test(text)) return "closed";
  if (validCode && codeNum !== DOUDIAN_PENDING_ORDER_STATUS_CODE) return "non_pending";
  if (text && !DOUDIAN_PENDING_ORDER_STATUS_RE.test(text)) return "non_pending";
  return "pending";
}

export function matchKnownCarrierCode(raw                    )         {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  const clean = trimmed.toLowerCase();
  for (const { code, aliases } of CARRIER_ALIASES) {
    if (
      aliases.some((a) =>
        /^[a-z0-9&]+$/i.test(a)
          ? new RegExp(`(?<![a-z0-9_-])${a.replace(RULES_REGEX_META_RE, "\\$&")}(?![a-z0-9_-])`, "i").test(clean)
          : clean.includes(a),
      )
    ) {
      return code;
    }
  }
  return "";
}

export function normalizeCarrierCodeRaw(raw                    , preserveUnknownCase = false)                     {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return undefined;
  const known = matchKnownCarrierCode(trimmed);
  if (known) return known;
  return preserveUnknownCase ? trimmed : trimmed.toLowerCase();
}

export const normalizeCarrierCode = (raw                    )                     => normalizeCarrierCodeRaw(raw, false);
export const normalizeCarrierCodeForCsv = (raw                    )                     => normalizeCarrierCodeRaw(raw, true);

export function inferCarrierCodeFromTrackingNo(trackingNo                    )                     {
  const s = String(trackingNo ?? "").trim().toUpperCase();
  if (s.length < 6 || s.length > 40) return undefined;
  if (/^SF\d{10,15}$/.test(s)) return "shunfeng";
  if (/^JD(?:VA|V|X)?[A-Z0-9]{9,16}$/.test(s)) return "jd";
  if (/^YT\d{11,15}$/.test(s)) return "yuantong";
  if (/^JT\d{11,15}$/.test(s)) return "jtexpress";
  if (/^(?:E[A-Z]\d{9}CN|9[6789]\d{11})$/.test(s)) return "ems";
  if (/^77\d{11,13}$/.test(s)) return "shentong";
  if (/^(?:75|78)\d{10,12}$|^ZT[A-Z0-9_-]{4,38}$/.test(s)) return "zhongtong";
  if (/^(?:31|43|46)\d{11,13}$|^YD[A-Z0-9_-]{4,38}$/.test(s)) return "yunda";
  return undefined;
}

export function normalizeCstBillTimeText(raw                             )         {
  const s = String(raw ?? "").trim();
  if (!s || s === "-" || s === "--") return "";
  const fmtCst = (utcMs        )         => {
    const d = toCstDate(utcMs);
    const p2 = (n        ) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
  };
  if (/^\d{10}$/.test(s)) {
    const sec = Number(s);
    if (Number.isFinite(sec) && sec > 1_000_000_000) return fmtCst(sec * 1000);
  }
  if (/^\d{13}$/.test(s)) {
    const ms = Number(s);
    if (Number.isFinite(ms) && ms > 1_000_000_000_000) return fmtCst(ms);
  }
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (Number.isFinite(serial) && serial > 30000 && serial < 80000) {
      return fmtCst(excelSerialToCstUtcMs(serial));
    }
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?)?$/.exec(s);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]);
    const hh = Number(m[4] ?? 0), mm = Number(m[5] ?? 0), ss = Number(m[6] ?? 0);
    if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31 && hh <= 23 && mm <= 59 && ss <= 59) {
      const p2 = (n        ) => String(n).padStart(2, "0");
      return `${y}-${p2(mo)}-${p2(day)} ${p2(hh)}:${p2(mm)}:${p2(ss)}`;
    }
  }
  return s.replace(/\//g, "-");
}

export function extractDoudianOrderTags(rowText        )           {
  const text = String(rowText ?? "");
  return [...new Set(ORDER_ROW_RISK_TAG_RULES.filter(({ re }) => re.test(text)).map(({ label }) => label))];
}

export function isCorruptedExcelOrderId(rawId        )          {
  const s = String(rawId ?? "").trim();
  return !s || /\de[+-]?\d+$/i.test(s) || /e\+/i.test(s) || /^\d{14,15}0{4,}$/.test(s);
}

export function classifyDoudianAftersaleStage(statusCode         , text         )                                 {
  const src = String(text ?? "").replace(/\s+/g, " ").trim();
  const scan = src
    .replace(AFTERSALE_COUNTDOWN_PAREN_RE, " ")
    .replace(AFTERSALE_COUNTDOWN_CLAUSE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (typeof statusCode === "number" && Number.isInteger(statusCode)) {
    if (statusCode === 14 || statusCode === 28) return { kind: "closed" };
    if (statusCode === 12 || statusCode === 39) return { kind: "active", refundStatus: "refunded", stage: "confirmed" };
    if (statusCode === 27 || statusCode === 29) return { kind: "active", refundStatus: "refunding", stage: "pending_review" };
    if (statusCode === 7 || statusCode === 11) return { kind: "active", refundStatus: "refunding", stage: "confirmed" };
    if (statusCode === 6) {
      const confirmed = Boolean(scan && (AFTERSALE_INTERVENTION_RE.test(scan) || AFTERSALE_CONFIRMED_REFUNDING_RE.test(scan)));
      return { kind: "active", refundStatus: "refunding", stage: confirmed ? "confirmed" : "pending_review" };
    }
  }
  if (!scan) return { kind: "unknown" };
  const stageOf = ()                                 =>
    AFTERSALE_CONFIRMED_REFUNDING_RE.test(scan) ? "confirmed" : AFTERSALE_PENDING_REVIEW_STAGE_RE.test(scan) ? "pending_review" : "confirmed";
  if (!AFTERSALE_CLOSED_SUCCESS_RE.test(scan) && AFTERSALE_DONE_CELL_RE.test(scan)) return { kind: "active", refundStatus: "refunded", stage: "confirmed" };
  if (AFTERSALE_CLOSED_SUCCESS_RE.test(scan) || AFTERSALE_CLOSED_STAGE_RE.test(scan)) return { kind: "closed" };
  if (AFTERSALE_INTERVENTION_RE.test(scan)) return { kind: "active", refundStatus: "refunding", stage: "confirmed" };
  if (AFTERSALE_CONFIRMED_REFUNDING_RE.test(scan)) return { kind: "active", refundStatus: "refunding", stage: "confirmed" };
  if (AFTERSALE_EXPLICIT_ACTIVE_CELL_RE.test(scan)) return { kind: "active", refundStatus: "refunding", stage: stageOf() };
  if (/拒绝/.test(scan)) return { kind: "active", refundStatus: "refunding", stage: "pending_review" };
  if (AFTERSALE_FALLBACK_ACTIVE_CELL_RE.test(scan)) return { kind: "active", refundStatus: "refunding", stage: stageOf() };
  return { kind: "unknown" };
}

export function classifyAftersaleStatusText(rawText        , opts                              )                                {
  const clean = String(rawText ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return { status: "unknown", rawStatusText: "" };
  const withoutCountdown = clean.replace(AFTERSALE_COUNTDOWN_PAREN_RE, " ").replace(/\s+/g, " ").trim();
  const scan = opts?.isFullRowText ? withoutCountdown.replace(/(?:原因|理由)[：:\s]*[^|，,\n]{1,40}/g, " ") : withoutCountdown;
  const label = scan.slice(0, 32);
  const stage = classifyDoudianAftersaleStage(undefined, scan);
  if (stage.kind === "active") return { status: stage.refundStatus, rawStatusText: label };
  if (stage.kind === "closed") return { status: "closed", rawStatusText: label };
  return { status: "unknown", rawStatusText: label };
}

export function isClosedDoudianChildSkuItem(p         )          {
  if (!p || typeof p !== "object") return false;
  const item = p                           ;
  if (Number(item.sku_order_status) === 4) return true;
  const si = item.sku_order_status_info && typeof item.sku_order_status_info === "object" ? (item.sku_order_status_info                           ) : null;
  if (si) {
    if (Number(si.order_status ?? si.status) === 4) return true;
    const siText = String(si.order_status_text ?? si.status_text ?? si.text ?? si.desc ?? "").trim();
    if (siText && CLOSED_CHILD_SKU_STATUS_RE.test(siText.replace(AFTERSALE_CLOSED_TEXT_STRIP_RE, ""))) return true;
  }
  const ai = item.after_sale_info && typeof item.after_sale_info === "object" ? (item.after_sale_info                           ) : null;
  if (ai) {
    const asCode = Number(item.aftersale_status ?? ai.after_sale_status ?? 0);
    if (asCode === 12 || asCode === 39) return true;
    const aiText = [ai.after_sale_status_desc, ai.status_text, ai.after_sale_type_text, ai.after_sale_text]
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .join(" ");
    if (/退款成功|已退款/.test(aiText.replace(AFTERSALE_CLOSED_TEXT_STRIP_RE, ""))) return true;
  }
  return false;
}

export function hasActiveDoudianItemAftersale(p         )          {
  if (!p || typeof p !== "object") return false;
  const item = p                           ;
  const ai = item.after_sale_info && typeof item.after_sale_info === "object" ? (item.after_sale_info                           ) : null;
  const rawCode = item.aftersale_status ?? ai?.after_sale_status ?? 0;
  const asCode = Number(rawCode);
  if (AFTERSALE_CLOSED_STATUS_CODES.has(asCode)) return false;
  const aiText = [ai?.after_sale_status_desc, ai?.status_text, ai?.after_sale_type_text, ai?.after_sale_text]
    .map((x) => String(x || "").trim())
    .filter(Boolean)
    .join(" ");
  if (Number.isFinite(asCode) && AFTERSALE_ACTIVE_STATUS_CODES.has(asCode)) return true;
  const textClassified = aiText ? classifyDoudianAftersaleStage(undefined, aiText) : { kind: "unknown"          };
  if (Number.isFinite(asCode) && asCode > 0) {
    if (textClassified.kind === "closed") return false;
    return true;
  }
  if (textClassified.kind === "active") return true;
  const cleanAiText = aiText.replace(AFTERSALE_CLOSED_TEXT_STRIP_RE, "");
  return ORDER_CLOSED_TEXT_RE.test(cleanAiText);
}
