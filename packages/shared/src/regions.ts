import type { RegionCode, UserDoc } from "./schemas.ts";

/**
 * National regional concentric expansion mapping (docs/07 §1.1).
 * Phase 1 activates `['jzh']` (Jiang-Zhe-Hu hub around the main yarn supplier),
 * then progressively unlocks `north`, `sw_ygc`, `nw`, and `south_central`.
 */
export const REGION_LABELS: Readonly<Record<RegionCode, string>> = {
  jzh: "江浙沪核心区",
  north: "北方区域",
  sw_ygc: "云贵川西南区",
  nw: "西北方向",
  south_central: "华南华中区",
};

/**
 * 31 Chinese mainland provincial 2-letter GB/T 2260 / ISO 3166-2:CN codes (docs/07 §3.1.1).
 * Guaranteed unique across all 31 provinces/municipalities/autonomous regions.
 */
export const PROVINCE_SHORT_CODES = {
  // 江浙沪核心区 (jzh)
  上海: "SH",
  江苏: "JS",
  浙江: "ZJ",
  安徽: "AH",
  // 北方区域 (north)
  北京: "BJ",
  天津: "TJ",
  河北: "HE",
  山西: "SX",
  内蒙古: "NM",
  辽宁: "LN",
  吉林: "JL",
  黑龙江: "HL",
  山东: "SD",
  河南: "HA",
  // 云贵川西南区 (sw_ygc)
  重庆: "CQ",
  四川: "SC",
  贵州: "GZ",
  云南: "YN",
  // 西北方向 (nw)
  西藏: "XZ",
  陕西: "SN",
  甘肃: "GS",
  青海: "QH",
  宁夏: "NX",
  新疆: "XJ",
  // 华南华中区 (south_central)
  福建: "FJ",
  江西: "JX",
  湖北: "HB",
  湖南: "HN",
  广东: "GD",
  广西: "GX",
  海南: "HI",
} as const;

export type ProvinceShortCode = (typeof PROVINCE_SHORT_CODES)[keyof typeof PROVINCE_SHORT_CODES];

const REGION_FALLBACK_PROVINCE_CODE: Readonly<Record<RegionCode, ProvinceShortCode>> = {
  jzh: "ZJ",
  north: "BJ",
  sw_ygc: "SC",
  nw: "SN",
  south_central: "GD",
};

/** 7-char permanent weaver short code format: 2 uppercase GB province letters + 2-digit year + 3 digits skipping '4' (e.g. ZJ26108). */
export const WEAVER_SHORT_CODE_RE = /^[A-Z]{2}\d{2}[1-35-9][0-35-9]{2}$/;
export const WEAVER_SHORT_CODE_INLINE_RE = /(?<![A-Z0-9])[A-Z]{2}\d{5}(?!\d)/;

const PROVINCE_TO_REGION: Readonly<Record<string, RegionCode>> = {
  上海市: "jzh",
  上海: "jzh",
  江苏省: "jzh",
  江苏: "jzh",
  浙江省: "jzh",
  浙江: "jzh",
  安徽省: "jzh",
  安徽: "jzh",

  北京市: "north",
  北京: "north",
  天津市: "north",
  天津: "north",
  河北省: "north",
  河北: "north",
  山西省: "north",
  山西: "north",
  内蒙古自治区: "north",
  内蒙古: "north",
  辽宁省: "north",
  辽宁: "north",
  吉林省: "north",
  吉林: "north",
  黑龙江省: "north",
  黑龙江: "north",
  山东省: "north",
  山东: "north",
  河南省: "north",
  河南: "north",

  云南省: "sw_ygc",
  云南: "sw_ygc",
  贵州省: "sw_ygc",
  贵州: "sw_ygc",
  四川省: "sw_ygc",
  四川: "sw_ygc",
  重庆市: "sw_ygc",
  重庆: "sw_ygc",

  陕西省: "nw",
  陕西: "nw",
  甘肃省: "nw",
  甘肃: "nw",
  青海省: "nw",
  青海: "nw",
  宁夏回族自治区: "nw",
  宁夏: "nw",
  新疆维吾尔自治区: "nw",
  新疆: "nw",
  西藏自治区: "nw",
  西藏: "nw",
};

const PROVINCE_SUFFIX_RE = /(?:壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区|省|市)$/;

export function normalizeProvinceBase(province: string): string {
  return String(province ?? "").trim().replace(PROVINCE_SUFFIX_RE, "");
}

export function inferRegionFromProvince(province: string): RegionCode {
  const trimmed = String(province ?? "").trim();
  const direct = PROVINCE_TO_REGION[trimmed];
  if (direct) return direct;
  const stripped = normalizeProvinceBase(trimmed);
  return PROVINCE_TO_REGION[stripped] ?? "south_central";
}

export function inferProvinceShortCode(
  province: string | undefined,
  fallbackRegion: RegionCode = "jzh",
): ProvinceShortCode {
  const base = normalizeProvinceBase(province ?? "");
  if (base && base in PROVINCE_SHORT_CODES) {
    return PROVINCE_SHORT_CODES[base as keyof typeof PROVINCE_SHORT_CODES];
  }
  return REGION_FALLBACK_PROVINCE_CODE[fallbackRegion];
}

/**
 * Advances `seq` to the smallest integer >= max(101, seq) that contains no digit '4' (docs/07 §3.1.1).
 */
export function nextNonFourShortSeq(seq: number): number {
  let n = Math.max(101, Math.trunc(seq));
  while (n <= 999 && String(n).includes("4")) {
    n++;
  }
  return n;
}

/**
 * Formats a 7-char permanent weaver short code (`ZJ26108`) avoiding digit '4' in the 3-digit sequence.
 */
export function formatWeaverShortCode(
  provinceCode: ProvinceShortCode,
  yearTwoDigits: number,
  seqNo: number,
): string {
  const yy = String(Math.abs(Math.trunc(yearTwoDigits)) % 100).padStart(2, "0");
  const safeSeq = nextNonFourShortSeq(seqNo);
  if (safeSeq > 999) {
    throw new RangeError(`Province ${provinceCode} yearly short-code sequence exhausted (>999)`);
  }
  return `${provinceCode}${yy}${String(safeSeq).padStart(3, "0")}`;
}

/**
 * Formats the Doudian dynamic sender-address contact alias (`docs/07` §3.1.1):
 *   - Default main carrier: `D1-ZJ26108-王秀英`
 *   - Township fallback / custom carrier: `D1-ZJ26108-王秀英-邮`
 */
export function formatDoudianAddressAlias(params: {
  shopId?: string;
  weaverNo: string;
  realName: string;
  fallbackCarrierTag?: string;
}): string {
  const shop = String(params.shopId ?? "D1").trim().replace(/[-\s]+/g, "") || "D1";
  const code = String(params.weaverNo).trim().replace(/\s+/g, "");
  const name = String(params.realName).trim().replace(/[-\s]+/g, "") || "织女";
  const carrier = String(params.fallbackCarrierTag ?? "").trim().replace(/[-\s]+/g, "");
  return carrier ? `${shop}-${code}-${name}-${carrier}` : `${shop}-${code}-${name}`;
}

/**
 * Single source of truth for Doudian primary-pool dispatch & safe-stock eligibility (`docs/07` §3.1 & §4.1):
 * requires `pool === 'live'`, `shippingMode === 'auto_pickup'`, `doudianAddrSyncState === 'synced'`,
 * and matching `doudianShopId` when a specific shop is targeted.
 */
export function isDoudianDispatchEligibleWeaver(
  w: Pick<
    UserDoc,
    "pool" | "funnelStage" | "acceptingOrders" | "shippingMode" | "doudianAddrSyncState" | "doudianShopId"
  >,
  requiredShopId?: string,
): boolean {
  if (w.pool !== "live") return false;
  if (w.funnelStage !== "approved") return false;
  if (!w.acceptingOrders) return false;
  if ((w.shippingMode ?? "auto_pickup") !== "auto_pickup") return false;
  if (w.doudianAddrSyncState !== "synced") return false;
  if (requiredShopId && w.doudianShopId && w.doudianShopId !== requiredShopId) return false;
  return true;
}
