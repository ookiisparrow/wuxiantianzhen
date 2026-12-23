import type { RegionCode, UserDoc } from "./schemas.ts";
export const REGION_LABELS: Readonly<Record<RegionCode, string>> = {
  jzh: "江浙沪核心区", north: "北方区域", sw_ygc: "云贵川西南区", nw: "西北方向", south_central: "华南华中区",
};
export const PROVINCE_SHORT_CODES = {
  上海: "SH", 江苏: "JS", 浙江: "ZJ", 安徽: "AH",
  北京: "BJ", 天津: "TJ", 河北: "HE", 山西: "SX", 内蒙古: "NM",
  辽宁: "LN", 吉林: "JL", 黑龙江: "HL", 山东: "SD", 河南: "HA",
  重庆: "CQ", 四川: "SC", 贵州: "GZ", 云南: "YN",
  西藏: "XZ", 陕西: "SN", 甘肃: "GS", 青海: "QH", 宁夏: "NX", 新疆: "XJ",
  福建: "FJ", 江西: "JX", 湖北: "HB", 湖南: "HN", 广东: "GD", 广西: "GX", 海南: "HI",
} as const;
export type ProvinceShortCode = (typeof PROVINCE_SHORT_CODES)[keyof typeof PROVINCE_SHORT_CODES];
const REGION_PROVINCES: Readonly<Record<RegionCode, readonly (keyof typeof PROVINCE_SHORT_CODES)[]>> = {
  jzh: ["上海", "江苏", "浙江", "安徽"],
  north: ["北京", "天津", "河北", "山西", "内蒙古", "辽宁", "吉林", "黑龙江", "山东", "河南"],
  sw_ygc: ["重庆", "四川", "贵州", "云南"],
  nw: ["西藏", "陕西", "甘肃", "青海", "宁夏", "新疆"],
  south_central: ["福建", "江西", "湖北", "湖南", "广东", "广西", "海南"],
};
const PROVINCE_TO_REGION: Record<string, RegionCode> = {};
for (const [r, ps] of Object.entries(REGION_PROVINCES) as [RegionCode, readonly string[]][]) {
  for (const p of ps) PROVINCE_TO_REGION[p] = r;
}
const REGION_FALLBACK_PROVINCE_CODE: Readonly<Record<RegionCode, ProvinceShortCode>> = {
  jzh: "ZJ", north: "BJ", sw_ygc: "SC", nw: "SN", south_central: "GD",
};
export const VALID_PROVINCE_SHORT_CODES: ReadonlySet<string> = new Set(Object.values(PROVINCE_SHORT_CODES));
export const WEAVER_SHORT_CODE_RE = /^[A-Z]{2}\d{2}[1-35-9][0-35-9]{2}$/;
const PROVINCE_SUFFIX_RE = /(?:壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区|省|市)$/;
export const isValidWeaverShortCode = (code: string): boolean =>
  WEAVER_SHORT_CODE_RE.test(code) && VALID_PROVINCE_SHORT_CODES.has(code.slice(0, 2)) && Number(code.slice(4)) >= 101;
export const normalizeProvinceBase = (province: string): string => String(province ?? "").trim().replace(PROVINCE_SUFFIX_RE, "");
export const tryInferRegionFromProvince = (province: string): RegionCode | null => {
  const base = normalizeProvinceBase(province);
  return base ? (PROVINCE_TO_REGION[base] ?? null) : null;
};
export const inferRegionFromProvince = (province: string): RegionCode => tryInferRegionFromProvince(province) ?? "south_central";
export function inferProvinceShortCode(province: string | undefined, fallbackRegion: RegionCode = "jzh"): ProvinceShortCode {
  const base = normalizeProvinceBase(province ?? "");
  return base && base in PROVINCE_SHORT_CODES ? PROVINCE_SHORT_CODES[base as keyof typeof PROVINCE_SHORT_CODES] : REGION_FALLBACK_PROVINCE_CODE[fallbackRegion];
}
export function nextNonFourShortSeq(seq: number): number {
  let n = Math.max(101, Math.trunc(seq));
  while (n <= 999 && String(n).includes("4")) n++;
  return n;
}
export function formatWeaverShortCode(provinceCode: ProvinceShortCode, yearTwoDigits: number, seqNo: number): string {
  const yy = String(Math.abs(Math.trunc(yearTwoDigits)) % 100).padStart(2, "0");
  const safeSeq = nextNonFourShortSeq(seqNo);
  if (safeSeq > 999) throw new RangeError(`Province ${provinceCode} yearly short-code sequence exhausted (>999)`);
  return `${provinceCode}${yy}${String(safeSeq).padStart(3, "0")}`;
}
export function formatDoudianAddressAlias(params: { shopId?: string; weaverNo: string; realName: string; fallbackCarrierTag?: string }): string {
  const clean = (s: unknown, fb = "") => String(s ?? fb).trim().replace(/[-\s]+/g, "") || fb;
  const parts = [clean(params.shopId, "D1"), String(params.weaverNo).trim().replace(/\s+/g, ""), clean(params.realName, "织女")];
  const carrier = clean(params.fallbackCarrierTag);
  if (carrier) parts.push(carrier);
  return parts.join("-");
}
const PROVINCE_BY_SHORT_CODE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PROVINCE_SHORT_CODES).map(([prov, code]) => [code, prov]),
);
export interface DoubleBlindWeaverProjection {
  weaverProvince?: string;
  weaverShortCode?: string;
  weaverDisplayLabel?: string;
}
export function projectDoubleBlindWeaverIdentity(
  weaver: Pick<UserDoc, "weaverNo" | "cityQuotaKey"> | undefined,
): DoubleBlindWeaverProjection {
  if (!weaver) return {};
  const weaverShortCode = weaver.weaverNo?.trim().toUpperCase() || undefined;
  const fromQuota = normalizeProvinceBase(weaver.cityQuotaKey?.split("-")[0] ?? "");
  const fromCode = weaverShortCode && weaverShortCode.length >= 2 ? PROVINCE_BY_SHORT_CODE[weaverShortCode.slice(0, 2)] : undefined;
  const weaverProvince = fromQuota || fromCode || undefined;
  const weaverDisplayLabel = weaverProvince && weaverShortCode ? `${weaverProvince} · ${weaverShortCode}` : (weaverShortCode ?? weaverProvince);
  return {
    ...(weaverProvince ? { weaverProvince } : {}),
    ...(weaverShortCode ? { weaverShortCode } : {}),
    ...(weaverDisplayLabel ? { weaverDisplayLabel } : {}),
  };
}
export const normalizeDoudianShopId = (shopId?: string): string => (typeof shopId === "string" ? shopId.trim() : "") || "D1";
export function isDoudianDispatchEligibleWeaver(
  w: Pick<UserDoc, "pool" | "funnelStage" | "acceptingOrders" | "shippingMode" | "doudianAddrSyncState" | "doudianShopId">,
  requiredShopId?: string,
  opts?: { ignoreAcceptingOrders?: boolean },
): boolean {
  if (
    w.pool !== "live" || w.funnelStage !== "approved" || (!opts?.ignoreAcceptingOrders && !w.acceptingOrders) ||
    (w.shippingMode ?? "auto_pickup") !== "auto_pickup" || w.doudianAddrSyncState !== "synced"
  ) return false;
  return !requiredShopId?.trim() || normalizeDoudianShopId(w.doudianShopId) === normalizeDoudianShopId(requiredShopId);
}
