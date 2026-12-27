import { isRecord, readErrorMessage } from "./clientPrimitives.ts";

export const ENV_STAGES = ["local", "staging", "prod"] as const;
export type EnvStage = (typeof ENV_STAGES)[number];

export type LiveDoudianWritePolicy = "deny" | "allowlist" | "allow_all";

export interface EnvStageMeta {
  readonly stage: EnvStage;
  readonly label: string;
  readonly shortLabel: string;
  readonly allowsTestSeed: boolean;
  readonly liveDoudianWritePolicy: LiveDoudianWritePolicy;
}

export const ENV_STAGE_META: Readonly<Record<EnvStage, EnvStageMeta>> = Object.freeze({
  local: {
    stage: "local",
    label: "本机测试库（演练环境）",
    shortLabel: "本机测试",
    allowsTestSeed: true,
    liveDoudianWritePolicy: "deny",
  },
  staging: {
    stage: "staging",
    label: "线上测试库（云端预发）",
    shortLabel: "线上测试",
    allowsTestSeed: true,
    liveDoudianWritePolicy: "allowlist",
  },
  prod: {
    stage: "prod",
    label: "线上正式库（生产环境）",
    shortLabel: "线上正式",
    allowsTestSeed: false,
    liveDoudianWritePolicy: "allow_all",
  },
});

export const DEFAULT_PROD_ENV_ID = "cloud1-d8g0zdtwsc86f0ed8";
export const DEFAULT_PROD_API_URL =
  `https://${DEFAULT_PROD_ENV_ID}-1557746601.ap-shanghai.app.tcloudbase.com/wxtz-api`;
export const DEFAULT_STAGING_ENV_ID = "wxtz-staging-disabled";
export const DEFAULT_STAGING_API_URL =
  `https://${DEFAULT_STAGING_ENV_ID}.ap-shanghai.app.tcloudbase.com/wxtz-api`;

export interface StagingDoudianAllowlist {
  readonly productIds: readonly string[];
  readonly skuCodes: readonly string[];
  readonly weaverNos: readonly string[];
}

export const DEFAULT_STAGING_DOUDIAN_ALLOWLIST: StagingDoudianAllowlist = Object.freeze({
  productIds: Object.freeze(["3858465159429357869"]),
  skuCodes: Object.freeze(["TZ-TEST-01"]),
  weaverNos: Object.freeze(["ZJ26901", "ZJ26902", "熊妈妈", "猫三的小花园"]),
});

export function parseEnvStage(raw: unknown): EnvStage | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "local" || norm === "staging" || norm === "prod") return norm;
  return undefined;
}

export function resolveEnvStageFromEnv(
  env: Readonly<Record<string, string | undefined>> = {},
  fallback?: EnvStage,
): EnvStage {
  const rawExplicit = typeof env.WXTZ_ENV_STAGE === "string" ? env.WXTZ_ENV_STAGE.trim() : "";
  const explicit = parseEnvStage(rawExplicit);
  if (explicit) return explicit;
  if (rawExplicit) return "local";
  const tcbEnvId = String(env.WXTZ_TCB_ENV_ID ?? env.TCB_ENV ?? env.SCF_NAMESPACE ?? "").trim();
  if (tcbEnvId && tcbEnvId === DEFAULT_STAGING_ENV_ID) return "staging";
  if (fallback) return fallback;
  return String(env.NODE_ENV ?? "").trim().toLowerCase() === "production" ? "prod" : "local";
}

const EXACT_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0", "::", "::ffff:127.0.0.1"]);

export function isLoopbackHostname(rawHostname: string): boolean {
  const norm = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!norm) return false;
  const bare = norm.startsWith("[") && norm.endsWith("]") ? norm.slice(1, -1) : norm;
  if (EXACT_LOOPBACK_HOSTS.has(bare) || bare.endsWith(".localhost")) return true;
  const v4 = /^(?:::ffff:)?127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4 && [v4[1], v4[2], v4[3]].every((x) => Number(x) <= 255)) return true;
  return /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(bare);
}

const PRIVATE_OR_TUNNEL_HOST_SUFFIXES = [
  ".local", ".lan", ".internal", ".invalid", ".ts.net", ".ngrok-free.app", ".ngrok.io", ".ngrok.app", ".trycloudflare.com", ".loca.lt",
] as const;

export function isPrivateOrTunnelHostname(rawHostname: string): boolean {
  const norm = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!norm) return true;
  const bare = norm.startsWith("[") && norm.endsWith("]") ? norm.slice(1, -1) : norm;
  if (isLoopbackHostname(bare)) return true;
  if (PRIVATE_OR_TUNNEL_HOST_SUFFIXES.some((s) => bare.endsWith(s))) return true;
  const isPrivateIpv4Octets = (a: number, b: number, c: number, d: number): boolean => {
    if (![a, b, c, d].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  };
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4 && isPrivateIpv4Octets(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]))) {
    return true;
  }
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
  if (hexMapped) {
    const hi = Number.parseInt(hexMapped[1]!, 16);
    const lo = Number.parseInt(hexMapped[2]!, 16);
    if (isPrivateIpv4Octets((hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff)) {
      return true;
    }
  }
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(bare) || /^fe[89ab][0-9a-f]:/i.test(bare)) return true;
  return false;
}

function normalizeComparableUrl(rawUrl: string): string {
  const clean = rawUrl.trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return clean.toLowerCase().replace(/\/+$/, "");
  }
}

export function inferEnvStageFromUrl(
  url: string,
  opts?: {
    readonly stagingUrls?: readonly string[];
    readonly prodUrls?: readonly string[];
    readonly stagingEnvIds?: readonly string[];
  },
): EnvStage {
  const clean = String(url ?? "").trim();
  if (!clean || !URL.canParse(clean)) return "local";
  const parsed = new URL(clean);
  if (isLoopbackHostname(parsed.hostname)) return "local";
  const norm = normalizeComparableUrl(clean);
  if (opts?.prodUrls?.some((u) => u && normalizeComparableUrl(u) === norm)) return "prod";
  if (opts?.stagingUrls?.some((u) => u && normalizeComparableUrl(u) === norm)) return "staging";
  if (parsed.protocol !== "https:" || !parsed.hostname || isPrivateOrTunnelHostname(parsed.hostname)) return "local";
  const host = parsed.hostname.toLowerCase();
  const stagingIds = [DEFAULT_STAGING_ENV_ID, ...(opts?.stagingEnvIds ?? [])]
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  if (stagingIds.some((id) => host.includes(id))) return "staging";
  return "prod";
}

function parseCsvTokens(raw: string | undefined, fallback: readonly string[]): readonly string[] {
  if (raw === undefined) return fallback;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadStagingDoudianAllowlistFromEnv(
  env: Readonly<Record<string, string | undefined>> = {},
): StagingDoudianAllowlist {
  return {
    productIds: parseCsvTokens(env.WXTZ_STAGING_DOUDIAN_ALLOW_PRODUCT_IDS, DEFAULT_STAGING_DOUDIAN_ALLOWLIST.productIds),
    skuCodes: parseCsvTokens(env.WXTZ_STAGING_DOUDIAN_ALLOW_SKU_CODES, DEFAULT_STAGING_DOUDIAN_ALLOWLIST.skuCodes),
    weaverNos: parseCsvTokens(env.WXTZ_STAGING_DOUDIAN_ALLOW_WEAVER_NOS, DEFAULT_STAGING_DOUDIAN_ALLOWLIST.weaverNos),
  };
}

export interface TestFixtureContaminationHit {
  readonly kind: "weaver" | "style" | "product" | "reviewer" | "order" | "yarn";
  readonly value: string;
  readonly reason: string;
}

export interface TestFixtureContaminationInput {
  readonly weaverIds?: readonly string[];
  readonly weaverNos?: readonly string[];
  readonly skuCodes?: readonly string[];
  readonly productIds?: readonly string[];
  readonly reviewerUsernames?: readonly string[];
  readonly externalOrderIds?: readonly string[];
  readonly yarnIds?: readonly string[];
}

const CONTAMINATION_RULES: ReadonlyArray<{
  readonly kind: TestFixtureContaminationHit["kind"];
  readonly field: keyof TestFixtureContaminationInput;
  readonly pattern: RegExp;
  readonly reason: string;
}> = [
  { kind: "weaver", field: "weaverIds", pattern: /^(?:usr_e2e_|usr_smoke_|usr_w_live_01$|usr_w_mp_02$|usr_hz_candidate_01$)/i, reason: "测试/演示织女 ID" },
  { kind: "weaver", field: "weaverNos", pattern: /^(?:ZJ269\d{2}|JS269\d{2}|WV-JZH-00[12])$/i, reason: "测试/演示织女编号" },
  { kind: "style", field: "skuCodes", pattern: /^(?:TZ-TEST-|TZ-SMOKE-|TZ-EX-)/i, reason: "测试/冒烟款式编码" },
  { kind: "product", field: "productIds", pattern: /^(?:prod_test_|prod_smoke_|prod_ex_|prod_tz_test_)/i, reason: "测试/冒烟商品 ID" },
  { kind: "reviewer", field: "reviewerUsernames", pattern: /^(?:rev_e2e_|rev_smoke_|rev_01$)/i, reason: "测试审照员账号" },
  { kind: "order", field: "externalOrderIds", pattern: /^(?:DY_SMOKE_|DY_S4_|DY_SEED_|DY_QUEUE_DEMO_)/i, reason: "测试/种子外部单号" },
  { kind: "yarn", field: "yarnIds", pattern: /^(?:YRN-SMK-|YRN-EX-)/i, reason: "测试/冒烟线材 ID" },
];

export function detectTestFixtureContamination(input: TestFixtureContaminationInput): TestFixtureContaminationHit[] {
  const hits: TestFixtureContaminationHit[] = [];
  const seen = new Set<string>();
  for (const rule of CONTAMINATION_RULES) {
    const items = input[rule.field] ?? [];
    for (const raw of items) {
      const val = String(raw ?? "").trim();
      if (!val || !rule.pattern.test(val)) continue;
      const dedupKey = `${rule.kind}:${val}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      hits.push({ kind: rule.kind, value: val, reason: rule.reason });
    }
  }
  return hits;
}

export const DOUDIAN_SHOP_ROLES = ["sim", "test_shop", "prod_shop"] as const;
export type DoudianShopRole = (typeof DOUDIAN_SHOP_ROLES)[number];

export const WORKSTATION_RUNTIME_MODES = ["dev_sim", "test_shop", "prod"] as const;
export type WorkstationRuntimeMode = (typeof WORKSTATION_RUNTIME_MODES)[number];

export const DEFAULT_TEST_SHOP_SLOT = "FLEVER";

export interface DoudianShopProfile {
  readonly logicalShopId: string;
  readonly role: DoudianShopRole;
  readonly platformShopId?: string;
  readonly templateProductId?: string;
  readonly leafCategoryId?: string;
  readonly label?: string;
}

export interface VerifiedTestShopTargetInput {
  readonly logicalShopId?: string;
  readonly observedShopId?: unknown;
  readonly profiles?: Readonly<Record<string, DoudianShopProfile>>;
  readonly extraProdShopIds?: readonly unknown[];
}

export function parseDoudianShopRole(raw: unknown): DoudianShopRole | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "sim" || norm === "test_shop" || norm === "prod_shop") return norm;
  return undefined;
}

export function normalizeDoudianShopSlot(raw?: unknown): string {
  const clean = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  return clean || "D1";
}

export function normalizeDoudianPlatformShopId(raw: unknown): string | undefined {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim();
  const lower = clean.toLowerCase();
  if (!clean || clean === "0" || lower === "null" || lower === "undefined" || lower === "nan" || clean.length > 64) {
    return undefined;
  }
  return clean;
}

function normalizeProfileLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim();
  return clean ? clean.slice(0, 80) : undefined;
}

function isLoopbackOriginUrl(rawUrl: string | undefined): boolean {
  const clean = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!clean || !URL.canParse(clean)) return false;
  const parsed = new URL(clean);
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackHostname(parsed.hostname);
}

function mergeShopProfile(
  existing: DoudianShopProfile | undefined,
  slot: string,
  patch: {
    readonly role: DoudianShopRole;
    readonly platformShopId?: string;
    readonly templateProductId?: string;
    readonly leafCategoryId?: string;
    readonly label?: string;
  },
): DoudianShopProfile {
  const platformShopId = patch.platformShopId ?? existing?.platformShopId;
  const templateProductId = patch.templateProductId ?? existing?.templateProductId;
  const leafCategoryId = patch.leafCategoryId ?? existing?.leafCategoryId;
  const label = patch.label ?? existing?.label;
  return {
    logicalShopId: slot,
    role: patch.role,
    ...(platformShopId ? { platformShopId } : {}),
    ...(templateProductId ? { templateProductId } : {}),
    ...(leafCategoryId ? { leafCategoryId } : {}),
    ...(label ? { label } : {}),
  };
}

function matchesShopSlot(rawKey: string, profile: DoudianShopProfile, targetSlot: string): boolean {
  const keySlot = rawKey.trim() ? normalizeDoudianShopSlot(rawKey) : "";
  const profileSlot = typeof profile.logicalShopId === "string" && profile.logicalShopId.trim()
    ? normalizeDoudianShopSlot(profile.logicalShopId)
    : keySlot;
  return keySlot === targetSlot || profileSlot === targetSlot;
}

export function resolveDoudianShopRole(
  logicalShopId: string | undefined,
  profiles?: Readonly<Record<string, DoudianShopProfile>>,
  opts?: { readonly doudianOrigin?: string },
): DoudianShopRole {
  if (isLoopbackOriginUrl(opts?.doudianOrigin)) return "sim";
  if (!profiles) return "prod_shop";
  const targetSlot = normalizeDoudianShopSlot(logicalShopId);
  let matchedRole: DoudianShopRole | undefined;
  for (const [rawKey, profile] of Object.entries(profiles)) {
    if (!profile || !matchesShopSlot(rawKey, profile, targetSlot)) continue;
    const role = parseDoudianShopRole(profile.role) ?? "prod_shop";
    if (role === "prod_shop") return "prod_shop";
    if (role === "test_shop" || matchedRole === undefined) matchedRole = role;
  }
  return matchedRole ?? "prod_shop";
}

export function loadDoudianShopProfilesFromEnv(
  env: Readonly<Record<string, string | undefined>> = {},
): Record<string, DoudianShopProfile> {
  const out: Record<string, DoudianShopProfile> = {};

  const rawBindings = typeof env.WXTZ_DOUDIAN_SHOP_BINDINGS === "string" ? env.WXTZ_DOUDIAN_SHOP_BINDINGS.trim() : "";
  if (rawBindings) {
    try {
      const parsed: unknown = JSON.parse(rawBindings);
      if (isRecord(parsed)) {
        for (const [rawKey, rawVal] of Object.entries(parsed)) {
          if (!rawKey.trim()) continue;
          const slot = normalizeDoudianShopSlot(rawKey);
          const pid = normalizeDoudianPlatformShopId(rawVal);
          if (pid) out[slot] = mergeShopProfile(out[slot], slot, { role: "prod_shop", platformShopId: pid });
        }
      }
    } catch (err) {
      console.warn("[envStage] parse WXTZ_DOUDIAN_SHOP_BINDINGS failed:", readErrorMessage(err, String(err)));
    }
  }

  const rawProfiles = typeof env.WXTZ_DOUDIAN_SHOP_PROFILES === "string" ? env.WXTZ_DOUDIAN_SHOP_PROFILES.trim() : "";
  if (rawProfiles) {
    try {
      const parsed: unknown = JSON.parse(rawProfiles);
      const entries: Array<[string, Record<string, unknown>]> = [];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isRecord(item) && typeof item.logicalShopId === "string" && item.logicalShopId.trim()) {
            entries.push([item.logicalShopId, item]);
          }
        }
      } else if (isRecord(parsed)) {
        for (const [rawKey, rawVal] of Object.entries(parsed)) {
          if (!isRecord(rawVal)) continue;
          const candidateSlot = rawKey.trim() || (typeof rawVal.logicalShopId === "string" ? rawVal.logicalShopId.trim() : "");
          if (candidateSlot) entries.push([candidateSlot, rawVal]);
        }
      }
      for (const [rawSlot, entry] of entries) {
        const slot = normalizeDoudianShopSlot(rawSlot);
        const role = parseDoudianShopRole(entry.role) ?? "prod_shop";
        const platformShopId = normalizeDoudianPlatformShopId(entry.platformShopId);
        const templateProductId = normalizeDoudianPlatformShopId(entry.templateProductId);
        const leafCategoryId = normalizeDoudianPlatformShopId(entry.leafCategoryId);
        const label = normalizeProfileLabel(entry.label);
        out[slot] = mergeShopProfile(out[slot], slot, {
          role,
          ...(platformShopId ? { platformShopId } : {}),
          ...(templateProductId ? { templateProductId } : {}),
          ...(leafCategoryId ? { leafCategoryId } : {}),
          ...(label ? { label } : {}),
        });
      }
    } catch (err) {
      console.warn("[envStage] parse WXTZ_DOUDIAN_SHOP_PROFILES failed:", readErrorMessage(err, String(err)));
    }
  }

  const d1 = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D1 ?? env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID);
  if (d1) out.D1 = mergeShopProfile(out.D1, "D1", { role: "prod_shop", platformShopId: d1 });
  const d2 = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_PLATFORM_SHOP_ID_D2);
  if (d2) out.D2 = mergeShopProfile(out.D2, "D2", { role: "prod_shop", platformShopId: d2 });

  const rawTestSlot = typeof env.WXTZ_DOUDIAN_TEST_SHOP_SLOT === "string" ? env.WXTZ_DOUDIAN_TEST_SHOP_SLOT.trim() : "";
  const testShopId = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_TEST_SHOP_ID);
  const testTemplateId = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_TEST_TEMPLATE_PRODUCT_ID);
  const testLeafCategoryId = normalizeDoudianPlatformShopId(env.WXTZ_DOUDIAN_TEST_LEAF_CATEGORY_ID);
  if (rawTestSlot || testShopId || testTemplateId || testLeafCategoryId) {
    const testSlot = rawTestSlot ? normalizeDoudianShopSlot(rawTestSlot) : DEFAULT_TEST_SHOP_SLOT;
    if (out[testSlot]?.role !== "prod_shop") {
      out[testSlot] = mergeShopProfile(out[testSlot], testSlot, {
        role: "test_shop",
        ...(testShopId ? { platformShopId: testShopId } : {}),
        ...(testTemplateId ? { templateProductId: testTemplateId } : {}),
        ...(testLeafCategoryId ? { leafCategoryId: testLeafCategoryId } : {}),
      });
    }
  }

  return out;
}

export function isVerifiedTestShopTarget(input: VerifiedTestShopTargetInput): boolean {
  if (!input.profiles) return false;
  const rawSlot = typeof input.logicalShopId === "string" ? input.logicalShopId.trim() : "";
  if (!rawSlot) return false;
  const targetSlot = normalizeDoudianShopSlot(rawSlot);
  const observed = normalizeDoudianPlatformShopId(input.observedShopId);
  if (!observed) return false;

  const prodPlatformIds = new Set<string>();
  for (const rawExtra of input.extraProdShopIds ?? []) {
    const pid = normalizeDoudianPlatformShopId(rawExtra);
    if (pid) prodPlatformIds.add(pid);
  }

  let boundPid: string | undefined;
  for (const [rawKey, profile] of Object.entries(input.profiles)) {
    if (!profile) continue;
    const effectiveRole = parseDoudianShopRole(profile.role) ?? "prod_shop";
    const pid = normalizeDoudianPlatformShopId(profile.platformShopId);

    if (effectiveRole === "prod_shop" && pid) {
      prodPlatformIds.add(pid);
    }
    if (matchesShopSlot(rawKey, profile, targetSlot)) {
      if (effectiveRole !== "test_shop" || !pid) return false;
      if (boundPid !== undefined && boundPid !== pid) return false;
      boundPid = pid;
    }
  }

  if (!boundPid || boundPid !== observed) return false;
  return !prodPlatformIds.has(boundPid);
}
