import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CST_OFFSET_MS,
  DOUDIAN_API_ENDPOINTS,
  DOUDIAN_ORIGIN,
  formatCstYmd,
  inferEnvStageFromUrl,
  isVerifiedTestShopTarget,
  loadDoudianShopProfilesFromEnv,
  loadStagingDoudianAllowlistFromEnv,
  normalizeDoudianPlatformShopId,
  normalizeDoudianShopSlot,
  parseDoudianShopRole,
  redactSensitiveText as sharedRedactSensitiveText,
  resolveDoudianGoldenTemplate,
  resolveDoudianShopRole,
  type DoudianGoldenTemplateTarget,
  type DoudianShopProfile,
  type DoudianShopRole,
  type EnvStage,
  type StagingDoudianAllowlist,
  type WorkstationRuntimeMode,
} from "@wxtz/shared";
import { asNonNegInt, asPosInt, errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "../fsUtils.ts";
import { evalForensicsDrain, evalInPage, serializeSafeEvalArg } from "./in-page/pageCommon.ts";

export type DoudianOutboundWriteAction = "dispatch_submit" | "cancel_pickup" | "stock_update" | "product_clone" | "address_sync";
export type DoudianOutboundReadAction = "pull_orders" | "reconcile_parcels" | "export_report";

export interface OutboundRateBudgetConfig {
  maxPer10s: number; maxPer60s: number; maxHeavyGoodsPer60s: number; heavyPathPrefixes?: readonly string[];
}
export const STEALTH_PAGE_STATE_SYMBOL_KEY = "app.net.state.v1";
export function isStealthSessionStateEnabled(): boolean {
  return process.env.WXTZ_STEALTH_SESSION_STATE !== "0";
}

export type ForensicsCaptchaDetectMode = "none" | "out" | "error_text" | "detail_text" | "rpc_booking" | "export_verify";
const VALID_CAPTCHA_MODES = new Set<string>(["none", "out", "error_text", "detail_text", "rpc_booking", "export_verify"]);
export interface ForensicsDrainRuntimeParams {
  incidentsDir: string; captchaMode: ForensicsCaptchaDetectMode; captchaErrRe: string;
  drain: { stateKey: string; legacyFlightKey?: string; legacyDeltaKey?: string };
}

export function buildForensicsDrainParams(
  incidentsDir: string | null | undefined,
  captchaMode: ForensicsCaptchaDetectMode,
  captchaErrRe: string,
  stealthState = isStealthSessionStateEnabled(),
): ForensicsDrainRuntimeParams {
  if (!VALID_CAPTCHA_MODES.has(captchaMode)) throw new TypeError(`Invalid forensics captchaMode: ${String(captchaMode)}`);
  return {
    incidentsDir: incidentsDir?.trim() || "", captchaMode, captchaErrRe,
    drain: {
      stateKey: STEALTH_PAGE_STATE_SYMBOL_KEY,
      ...(stealthState ? {} : { legacyFlightKey: "__wx" + "tzFlightLog", legacyDeltaKey: "__wx" + "tzRateLimiterDelta" }),
    },
  };
}

const READ_PAGE_SHOP_ID_EVAL = evalInPage(() => {
  try {
    const w = window as unknown as {
      __INITIAL_USER_INFO__?: { shop_id?: unknown; shopId?: unknown; data?: { shop_id?: unknown; shopId?: unknown; shop_info?: { shop_id?: unknown } } };
      __INITIAL_STATE__?: { user?: { shop_id?: unknown; shopId?: unknown }; shop?: { shop_id?: unknown; shopId?: unknown } };
    };
    const ui = w.__INITIAL_USER_INFO__, st = w.__INITIAL_STATE__;
    const candidates = [ui?.data?.shop_id, ui?.data?.shopId, ui?.data?.shop_info?.shop_id, ui?.shop_id, ui?.shopId, st?.user?.shop_id, st?.user?.shopId, st?.shop?.shop_id, st?.shop?.shopId];
    for (const c of candidates) {
      const s = String(c ?? "").trim();
      if (s && s !== "0" && s !== "null" && s !== "undefined") return s;
    }
    const ck = typeof document !== "undefined" ? String(document.cookie || "") : "";
    const m = /(?:^|;\s*)(?:shop_id|fxg_shop_id)=([^;\s]+)/i.exec(ck);
    if (m?.[1] && m[1] !== "0") return decodeURIComponent(m[1]).trim();
    const qs = (new URLSearchParams(String(location.search || "")).get("shop_id") || new URLSearchParams(String(location.search || "")).get("shopId") || "").trim();
    if (qs && qs !== "0") return qs;
  } catch (err) {
    console.warn("[forensics] read shop_id failed:", err instanceof Error ? err.message : String(err));
  }
  return "";
});

function renderForensicsDrainBody(cfgExpr: string): string {
  return `
const _forensicsSnap = await (async (_fCfg) => {
  let flightLog = [], rateDelta = { timestamps: [], heavyTimestamps: [] }, pageUrl = "", triggerPath = "", verifyType = "", screenshotPath = "", observedShopId = "";
  try {
    const drained = await ${evalForensicsDrain("_fCfg.drain")};
    if (drained && typeof drained === "object") {
      if (Array.isArray(drained.flightLog)) flightLog = drained.flightLog;
      if (drained.rateDelta && typeof drained.rateDelta === "object") rateDelta = drained.rateDelta;
      if (typeof drained.pageUrl === "string") pageUrl = drained.pageUrl;
      if (typeof drained.triggerPath === "string") triggerPath = drained.triggerPath;
      if (typeof drained.verifyType === "string") verifyType = drained.verifyType;
    }
    const rawShopId = await ${READ_PAGE_SHOP_ID_EVAL}.catch((err) => { console.warn("[forensics] eval shop_id failed:", err instanceof Error ? err.message : String(err)); return ""; });
    if (typeof rawShopId === "string" && rawShopId.trim()) observedShopId = rawShopId.trim();
  } catch (err) { console.warn("[forensics] drain failed:", err instanceof Error ? err.message : String(err)); }
  const _parseRe = (raw) => {
    const s = String(raw || ""), i = s.lastIndexOf("/");
    return i > 0 && s.startsWith("/") ? new RegExp(s.slice(1, i), s.slice(i + 1)) : new RegExp(s);
  };
  const _hasCaptcha = (() => {
    const m = _fCfg.captchaMode;
    if (m === "out") return Boolean(_out?.captchaDetected);
    if (m === "error_text") return Boolean(_out?.captchaDetected || (_out?.error && _parseRe(_fCfg.captchaErrRe).test(String(_out.error))));
    if (m === "detail_text") return Boolean(_out?.detail && _parseRe(_fCfg.captchaErrRe).test(String(_out.detail)));
    if (m === "rpc_booking") return Boolean(_out?.bookRes?.captchaDetected || _out?.verifyRes?.captchaDetected);
    if (m === "export_verify") return Boolean(_out?.status === "needs_human_verify" && _out?.verifyType !== "auth_expired");
    return false;
  })();
  if (_fCfg.incidentsDir && _hasCaptcha) {
    try {
      const pathMod = await import("node:path"), tsNow = Date.now();
      const shotDir = pathMod.join(_fCfg.incidentsDir, new Date(tsNow + ${CST_OFFSET_MS}).toISOString().slice(0, 10));
      fs.mkdirSync(shotDir, { recursive: true });
      const shotFile = pathMod.join(shotDir, "cap_" + tsNow + ".png");
      if (typeof page.screenshot === "function") { await page.screenshot({ path: shotFile, timeout: 4000 }); if (fs.existsSync(shotFile)) screenshotPath = shotFile; }
    } catch (err) { console.warn("[forensics] screenshot failed:", err instanceof Error ? err.message : String(err)); }
  }
  return { flightLog, rateDelta, ...(pageUrl ? { pageUrl } : {}), ...(triggerPath ? { triggerPath } : {}), ...(verifyType ? { verifyType } : {}), ...(screenshotPath ? { screenshotPath } : {}), ...(observedShopId ? { observedShopId } : {}) };
})(${cfgExpr});`;
}

export const FORENSICS_DRAIN_AND_SCREENSHOT_JS = renderForensicsDrainBody("__P._sys.forensics");

export function buildForensicsDrainAndScreenshotSnippet(
  incidentsDir: string | null | undefined,
  captchaModeOrFlag: ForensicsCaptchaDetectMode | "false" = "none",
  stealthState = isStealthSessionStateEnabled(),
  captchaErrRe = "/captcha/i",
): string {
  const mode: ForensicsCaptchaDetectMode = captchaModeOrFlag === "false" ? "none" : captchaModeOrFlag;
  const params = buildForensicsDrainParams(incidentsDir, mode, captchaErrRe, stealthState);
  return renderForensicsDrainBody(serializeSafeEvalArg(params));
}

export const OUTBOUND_RATE_WINDOW_GUARD_MS = 350;
export const DEFAULT_OUTBOUND_RATE_BUDGET: Readonly<OutboundRateBudgetConfig> = {
  maxPer10s: 6, maxPer60s: 25, maxHeavyGoodsPer60s: 4,
  heavyPathPrefixes: [DOUDIAN_API_ENDPOINTS.productPreviewOnline, DOUDIAN_API_ENDPOINTS.stockManageEdit, DOUDIAN_API_ENDPOINTS.productUpdateStock, DOUDIAN_API_ENDPOINTS.productCreate],
};
export interface FlightRecordEntry {
  ts: number; method: string; path: string; status: number; durationMs: number;
  bizCode?: string; riskKind: "ok" | "captcha" | "auth_expired"; verifyType?: string;
  gapSincePrevMs: number | null; heavyGoods: boolean;
}
export interface RiskIncidentStats {
  reqLast10s: number; reqLast60s: number; reqLast10m: number; heavyGoodsLast60s: number;
  topPaths: Array<{ path: string; count: number }>;
}
export interface RiskIncidentSummary {
  incidentId: string; kind: "captcha" | "auth_expired"; reason: string; verifyType?: string;
  triggeredAt: number; triggerPhase: string; triggerSource?: string; triggerPath?: string;
  screenshotPath?: string; stats: RiskIncidentStats;
  resolvedAt?: number; durationMs?: number; recoveryMethod?: "auto_probe" | "manual_resume";
}
export interface RiskIncidentRecord extends RiskIncidentSummary {
  pageUrl?: string; recentRequests: FlightRecordEntry[];
  recentLogs: Array<{ ts: number; level: string; text: string }>; configSnapshot: Record<string, unknown>;
}
export interface TransientRiskContext {
  kind: "captcha" | "auth_expired"; reason?: string; triggerSource?: string; triggerPath?: string;
  pageUrl?: string; verifyType?: string; screenshotPath?: string; ts: number;
}

export const SENSITIVE_QUERY_KEYS = new Set([
  "__token", "mstoken", "verifyfp", "fp", "cookie", "token", "authorization",
  "passcode", "phone", "mobile", "tel", "post_tel", "address", "receiver", "secret", "a_bogus",
  "x-bogus", "x_bogus", "access_token", "refresh_token", "admintoken",
  "search_receiver", "receiver_address", "_signature", "signature", "sessionid",
  "session_id", "sid_tt", "sid_guard", "uid_tt", "ttwid", "csrftoken", "csrf_token",
  "passport_csrf_token", "x-secsdk-csrf-token",
]);

const SENSITIVE_CONFIG_KEY_RE = /token|secret|password|passcode|cookie|authorization|apikey|api_key|session_?id|sid_tt|signature|csrf|webhook/i;
const AUTH_SCHEME_RE = /\b(authorization\s*[:=]\s*["']?(?:Bearer|Basic|Token|Digest)\s+)[A-Za-z0-9._~+/=-]{4,}/gi;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,})?\b/g;
const MOBILE_RE = /(?<!\d)((?:\+?86[\s-]?)?)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;
const JSON_COOKIE_RE = /(["'](?:set-)?cookie["']\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\r\n])*\2/gi;
const COOKIE_HEADER_RE = /(^|[\s,;])((?:set-)?cookie\s*[:=]\s*)([^;\r\n]+(?:\s*;\s*(?:Expires=[^;\r\n]+|[^=\s;\r\n]+=[^;\s\r\n]*|[A-Za-z0-9_-]+(?=\s*(?:;|$|\r|\n))))*)/gi;
const KV_SECRET_RE =
  /((?:["']?[A-Za-z0-9_-]*(?:__token|token|secret|password|passcode|cookie|authorization|csrf|xsrf|session_?id|sid_tt|sid_guard|uid_tt|ttwid|a_bogus|x-bogus|x_bogus|verifyfp|_?signature|api_?key)["']?)(?:\s*[:=]\s*["']?|%3[dDaA](?:%22|%27)?))((?:(?!(?:%26|%23|%20|%22|%27))[^&\s"',;}{])+)/gi;
const EXACT_LOOPBACK_HOSTS = new Set([
  "localhost", "0.0.0.0", "::1", "::", "0:0:0:0:0:0:0:1", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0", "::ffff:0:0",
]);

const finNum = (v: unknown, fb = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fb);
const optNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const decodeSafe = (raw: string): string => { try { return decodeURIComponent(raw); } catch { return raw; } };

function isLoopbackOrUnspecifiedHostname(rawHostname: string): boolean {
  const norm = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!norm) return false;
  const bare = norm.startsWith("[") && norm.endsWith("]") ? norm.slice(1, -1) : norm;
  if (EXACT_LOOPBACK_HOSTS.has(bare) || bare.endsWith(".localhost")) return true;
  const v4 = /^(?:::ffff:)?127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4 && [v4[1], v4[2], v4[3]].every((x) => Number(x) <= 255)) return true;
  return /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(bare);
}

export function isLoopbackHttpUrl(url: string): boolean {
  const clean = String(url ?? "").trim();
  if (!clean || !URL.canParse(clean)) return false;
  const parsed = new URL(clean);
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackOrUnspecifiedHostname(parsed.hostname);
}

export interface LiveDoudianWriteTarget { readonly productIds?: readonly string[]; readonly skuCodes?: readonly string[]; readonly weaverNos?: readonly string[]; }
export interface LiveDoudianShopGuardInput {
  readonly logicalShopId?: string; readonly observedShopId?: unknown;
  readonly shopProfiles?: Readonly<Record<string, DoudianShopProfile>>; readonly shopBindings?: Readonly<Record<string, string>>;
}
export interface ActiveShopProfileSnapshot {
  logicalShopId: string; role: DoudianShopRole; label: string;
  platformShopIdBound: boolean; templateProductId: string; leafCategoryId: string;
}

export function findDoudianShopProfile(logicalShopId: string | undefined, profiles?: Readonly<Record<string, DoudianShopProfile>>): DoudianShopProfile | undefined {
  if (!profiles) return undefined;
  const targetSlot = normalizeDoudianShopSlot(logicalShopId);
  let matched: DoudianShopProfile | undefined;
  for (const [rawKey, profile] of Object.entries(profiles)) {
    if (!profile) continue;
    const keySlot = rawKey.trim() ? normalizeDoudianShopSlot(rawKey) : "";
    const profSlot = typeof profile.logicalShopId === "string" && profile.logicalShopId.trim() ? normalizeDoudianShopSlot(profile.logicalShopId) : keySlot;
    if (keySlot !== targetSlot && profSlot !== targetSlot) continue;
    if ((parseDoudianShopRole(profile.role) ?? "prod_shop") === "prod_shop") return profile;
    matched ??= profile;
  }
  return matched;
}

export function collectProdShopPlatformIds(profiles?: Readonly<Record<string, DoudianShopProfile>>, shopBindings?: Readonly<Record<string, string>>): Set<string> {
  const prodIds = new Set<string>();
  for (const profile of Object.values(profiles ?? {})) {
    const pid = profile ? normalizeDoudianPlatformShopId(profile.platformShopId) : undefined;
    if (profile && (parseDoudianShopRole(profile.role) ?? "prod_shop") === "prod_shop" && pid) prodIds.add(pid);
  }
  for (const [rawSlot, rawPid] of Object.entries(shopBindings ?? {})) {
    const pid = normalizeDoudianPlatformShopId(rawPid);
    if (pid && resolveDoudianShopRole(normalizeDoudianShopSlot(rawSlot), profiles) === "prod_shop") prodIds.add(pid);
  }
  return prodIds;
}

function findRegisteredTestShopByPlatformId(observedShopId: string, profiles?: Readonly<Record<string, DoudianShopProfile>>): DoudianShopProfile | undefined {
  for (const [rawKey, profile] of Object.entries(profiles ?? {})) {
    if (profile && parseDoudianShopRole(profile.role) === "test_shop" && normalizeDoudianPlatformShopId(profile.platformShopId) === observedShopId) {
      return { ...profile, logicalShopId: normalizeDoudianShopSlot(profile.logicalShopId || rawKey) };
    }
  }
  return undefined;
}

export function resolveWorkstationRuntimeMode(input: { cloudEnvStage: EnvStage; doudianOrigin?: string; logicalShopId?: string; shopProfiles?: Readonly<Record<string, DoudianShopProfile>> }): WorkstationRuntimeMode {
  if (input.cloudEnvStage === "prod") return "prod";
  const origin = String(input.doudianOrigin ?? "").trim();
  if (origin && isLoopbackHttpUrl(origin)) return "dev_sim";
  const profiles = input.shopProfiles ?? loadDoudianShopProfilesFromEnv(process.env);
  return resolveDoudianShopRole(input.logicalShopId, profiles, origin ? { doudianOrigin: origin } : undefined) === "test_shop" ? "test_shop" : "dev_sim";
}

export function buildActiveShopProfileSnapshot(input: {
  logicalShopId?: string; doudianOrigin?: string; shopProfiles?: Readonly<Record<string, DoudianShopProfile>>;
  shopBindings?: Readonly<Record<string, string>>; templateFallback?: Partial<DoudianGoldenTemplateTarget>;
}): ActiveShopProfileSnapshot {
  const logicalShopId = normalizeDoudianShopSlot(input.logicalShopId), origin = String(input.doudianOrigin ?? "").trim();
  const profiles = input.shopProfiles ?? loadDoudianShopProfilesFromEnv(process.env);
  const profile = findDoudianShopProfile(logicalShopId, profiles);
  const role = resolveDoudianShopRole(logicalShopId, profiles, origin ? { doudianOrigin: origin } : undefined);
  const boundPid = normalizeDoudianPlatformShopId(profile?.platformShopId ?? input.shopBindings?.[logicalShopId]);
  const template = resolveDoudianGoldenTemplate(profile, input.templateFallback);
  const defaultLabel = role === "sim" ? `${logicalShopId}（本地仿真）` : role === "test_shop" ? `${logicalShopId}（测试备店）` : `${logicalShopId}（正式店铺）`;
  return { logicalShopId, role, label: profile?.label?.trim() || defaultLabel, platformShopIdBound: Boolean(boundPid), templateProductId: template.templateProductId, leafCategoryId: template.leafCategoryId };
}

function isValidHttpsUrl(rawUrl: string): boolean {
  const clean = String(rawUrl ?? "").trim();
  if (!clean || !URL.canParse(clean)) return false;
  const parsed = new URL(clean);
  return parsed.protocol === "https:" && Boolean(parsed.hostname);
}

export function resolveStagingUrlsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const add = (raw?: string) => {
    const clean = String(raw ?? "").trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  add(env.WXTZ_STAGING_API_URL);
  for (const part of String(env.WXTZ_STAGING_API_URLS ?? "").split(",")) add(part);
  return out;
}

export function resolveEffectiveWriteStage(input: {
  cloudEndpointUrl: string;
  sourceCloudEndpointUrl?: string;
  envStage?: EnvStage;
  sourceEnvStage?: EnvStage;
  stagingUrls?: readonly string[];
}): EnvStage {
  const cloudUrl = String(input.cloudEndpointUrl ?? "").trim();
  const sourceUrl = String(input.sourceCloudEndpointUrl ?? "").trim();
  const stagingUrls = [...new Set([...resolveStagingUrlsFromEnv(), ...(input.stagingUrls ?? [])].map((u) => String(u ?? "").trim()).filter(Boolean))];
  const inferOpts = stagingUrls.length > 0 ? { stagingUrls } : undefined;
  const cloudUrlStage = inferEnvStageFromUrl(cloudUrl, inferOpts);
  const sourceUrlStage = sourceUrl ? inferEnvStageFromUrl(sourceUrl, inferOpts) : undefined;
  if (
    !isValidHttpsUrl(cloudUrl) ||
    cloudUrlStage === "local" ||
    isLoopbackHttpUrl(cloudUrl) ||
    (Boolean(sourceUrl) && (!isValidHttpsUrl(sourceUrl) || sourceUrlStage === "local" || isLoopbackHttpUrl(sourceUrl))) ||
    input.envStage === "local" ||
    input.sourceEnvStage === "local"
  ) {
    return "local";
  }
  if (
    input.envStage === "staging" ||
    input.sourceEnvStage === "staging" ||
    cloudUrlStage === "staging" ||
    sourceUrlStage === "staging"
  ) {
    return "staging";
  }
  return "prod";
}

function assertProdNotTargetingTestShop(action: string, input: LiveDoudianShopGuardInput, profiles: Readonly<Record<string, DoudianShopProfile>>): void {
  const rawSlot = typeof input.logicalShopId === "string" ? input.logicalShopId.trim() : "";
  if (rawSlot && resolveDoudianShopRole(rawSlot, profiles) === "test_shop") {
    throw new Error(`SHOP_MISMATCH: 安全红线拦截（${action}）：当前连接线上正式库（prod），严禁操作测试备店 ${normalizeDoudianShopSlot(rawSlot)}（role=test_shop），请切回正式主店（如 D1）或改连本机测试库`);
  }
  const observed = normalizeDoudianPlatformShopId(input.observedShopId);
  const hitTest = observed ? findRegisteredTestShopByPlatformId(observed, profiles) : undefined;
  if (hitTest) {
    throw new Error(`SHOP_MISMATCH: 安全红线拦截（${action}）：当前连接线上正式库（prod），但浏览器实测 shop_id=${observed} 属于已登记测试备店 ${hitTest.logicalShopId}，已立即阻断防测试备店串入正式云库`);
  }
}

function isLocalVerifiedTestShopAllowed(input: LiveDoudianShopGuardInput, profiles: Readonly<Record<string, DoudianShopProfile>>): { allowed: boolean; detail?: string } {
  const extraProdShopIds = [...collectProdShopPlatformIds(profiles, input.shopBindings)];
  if (isVerifiedTestShopTarget({ logicalShopId: input.logicalShopId, observedShopId: input.observedShopId, profiles, extraProdShopIds })) return { allowed: true };
  const rawSlot = typeof input.logicalShopId === "string" ? input.logicalShopId.trim() : "";
  if (rawSlot && resolveDoudianShopRole(rawSlot, profiles) === "test_shop") {
    const slot = normalizeDoudianShopSlot(rawSlot), observed = normalizeDoudianPlatformShopId(input.observedShopId);
    const boundPid = normalizeDoudianPlatformShopId(findDoudianShopProfile(slot, profiles)?.platformShopId);
    if (!boundPid) return { allowed: false, detail: `测试备店 ${slot} 未锁定 platformShopId` };
    if (extraProdShopIds.includes(boundPid)) return { allowed: false, detail: `测试备店 ${slot} 的 platformShopId=${boundPid} 与正式店冲突` };
    if (!observed) return { allowed: false, detail: `测试备店 ${slot} 尚未完成浏览器 shop_id 实测校验` };
    return { allowed: false, detail: `测试备店 ${slot} 锁定 shop_id=${boundPid} 与浏览器实测 shop_id=${observed} 不一致` };
  }
  return { allowed: false };
}

export function assertLiveDoudianPullAllowed(input: {
  cloudEndpointUrl: string; sourceCloudEndpointUrl?: string; doudianOrigin: string; action: DoudianOutboundReadAction;
  allowOverride?: boolean; envStage?: EnvStage; sourceEnvStage?: EnvStage; stagingUrls?: readonly string[];
} & LiveDoudianShopGuardInput): void {
  const origin = String(input.doudianOrigin || DOUDIAN_ORIGIN).trim();
  if (isLoopbackHttpUrl(origin)) return;
  const effectiveStage = resolveEffectiveWriteStage({
    cloudEndpointUrl: input.cloudEndpointUrl, ...(input.sourceCloudEndpointUrl ? { sourceCloudEndpointUrl: input.sourceCloudEndpointUrl } : {}),
    ...(input.envStage ? { envStage: input.envStage } : {}), ...(input.sourceEnvStage ? { sourceEnvStage: input.sourceEnvStage } : {}),
    ...(input.stagingUrls?.length ? { stagingUrls: input.stagingUrls } : {}),
  });
  const profiles = input.shopProfiles ?? loadDoudianShopProfilesFromEnv(process.env);
  if (effectiveStage === "prod") { assertProdNotTargetingTestShop(input.action, input, profiles); return; }
  if (input.allowOverride === true || process.env.WXTZ_ALLOW_LOCAL_DB_LIVE_DOUDIAN_PULL === "1") return;
  if (effectiveStage === "local") {
    const check = isLocalVerifiedTestShopAllowed(input, profiles);
    if (check.allowed) return;
    throw new Error(`LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB: 安全红线拦截（${input.action}）：当前连接本机测试库（local）${check.detail ? `，${check.detail}` : ""}，严禁从真实抖店拉取订单/售后/包裹或下载真实报表写入测试库，请先确认已实测锁定测试备店或切回正式库/仿真抖店`);
  }
  if (effectiveStage === "staging") {
    throw new Error(`LIVE_DOUDIAN_PULL_BLOCKED_ON_STAGING_DB: 安全红线拦截（${input.action}）：当前连接线上测试库（staging），严禁从真实抖店拉取真实订单/售后/包裹或下载真实报表写入测试库，请先切回正式库或连接仿真抖店`);
  }
}

export const normalizeLogicalShopSlot = (raw?: string): string => normalizeDoudianShopSlot(raw);
export const normalizePlatformShopId = (raw: unknown): string | undefined => normalizeDoudianPlatformShopId(raw);
export function loadDoudianShopBindingsFromEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [slot, profile] of Object.entries(loadDoudianShopProfilesFromEnv(env))) {
    const pid = normalizePlatformShopId(profile.platformShopId);
    if (pid) out[normalizeLogicalShopSlot(slot)] = pid;
  }
  return out;
}

export function extractPlatformShopIdFromUrl(rawUrl: string): string | undefined {
  const clean = String(rawUrl ?? "").trim();
  if (!clean || !URL.canParse(clean, DOUDIAN_ORIGIN)) return undefined;
  const parsed = new URL(clean, DOUDIAN_ORIGIN);
  return normalizePlatformShopId(
    parsed.searchParams.get("shop_id") ??
    parsed.searchParams.get("shopId") ??
    parsed.searchParams.get("seller_shop_id"),
  );
}

export function extractPlatformShopIdFromPayload(body: unknown, maxDepth = 4): string | undefined {
  const walk = (node: unknown, depth: number): string | undefined => {
    if (!node || depth > maxDepth) return undefined;
    if (Array.isArray(node)) {
      for (let i = 0; i < Math.min(node.length, 3); i++) {
        const hit = walk(node[i], depth + 1);
        if (hit) return hit;
      }
      return undefined;
    }
    if (!isRecord(node)) return undefined;
    for (const k of ["shop_id", "shopId", "seller_shop_id", "sellerShopId", "observedShopId", "platformShopId"]) {
      const pid = normalizePlatformShopId(node[k]);
      if (pid) return pid;
    }
    for (const nest of ["shop_info", "shopInfo", "user_info", "userInfo", "order_info", "after_sale_info", "data", "list", "items", "extra"]) {
      if (nest in node) {
        const hit = walk(node[nest], depth + 1);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  return walk(body, 0);
}

export function evaluateShopIdentityGuard(input: {
  logicalShopId?: string; observedShopId?: string; bindings: Readonly<Record<string, string>>;
  contextLabel: string; envStage?: EnvStage; shopProfiles?: Readonly<Record<string, DoudianShopProfile>>;
}):
  | { ok: true; learned?: { logicalShopId: string; platformShopId: string } }
  | { ok: false; code: "SHOP_MISMATCH"; message: string } {
  const mismatch = (message: string) => ({ ok: false as const, code: "SHOP_MISMATCH" as const, message });
  const profiles = input.shopProfiles ?? loadDoudianShopProfilesFromEnv(process.env);
  const slot = normalizeLogicalShopSlot(input.logicalShopId), slotRole = resolveDoudianShopRole(slot, profiles);
  const observed = normalizePlatformShopId(input.observedShopId);

  if (input.envStage === "prod") {
    if (slotRole === "test_shop") return mismatch(`SHOP_MISMATCH: ${input.contextLabel}检测到线上正式库（prod）配置了测试备店 ${slot}（role=test_shop），已立即阻断防止测试备店串入正式云库`);
    const hitTest = observed ? findRegisteredTestShopByPlatformId(observed, profiles) : undefined;
    if (hitTest) return mismatch(`SHOP_MISMATCH: ${input.contextLabel}检测到线上正式库（prod）连接的浏览器页面 shop_id=${observed} 属于已登记测试备店 ${hitTest.logicalShopId}，已立即阻断防止测试备店串入正式云库`);
  }
  if (!observed) return { ok: true };

  const effectiveBindings: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.bindings)) {
    const pid = normalizePlatformShopId(v);
    if (pid) effectiveBindings[normalizeLogicalShopSlot(k)] = pid;
  }
  for (const [k, profile] of Object.entries(profiles)) {
    const pid = profile ? normalizePlatformShopId(profile.platformShopId) : undefined;
    if (profile && pid) effectiveBindings[normalizeLogicalShopSlot(profile.logicalShopId || k)] ??= pid;
  }

  if (slotRole === "test_shop") {
    const boundForTest = normalizePlatformShopId(findDoudianShopProfile(slot, profiles)?.platformShopId ?? effectiveBindings[slot]);
    const prodIds = collectProdShopPlatformIds(profiles, input.bindings);
    if (!boundForTest) return mismatch(`SHOP_MISMATCH: ${input.contextLabel}检测到测试备店 ${slot} 未锁定 platformShopId，禁止自动学习或放行（observed=${observed}）`);
    if (prodIds.has(boundForTest) || prodIds.has(observed)) return mismatch(`SHOP_MISMATCH: ${input.contextLabel}检测到测试备店 ${slot}（platformShopId=${boundForTest} / observed=${observed}）与正式店铺 ID 碰撞，已立即阻断`);
    if (boundForTest !== observed) return mismatch(`SHOP_MISMATCH: ${input.contextLabel}检测到抖店店铺身份不匹配 — 测试备店 ${slot} 已锁定 platformShopId=${boundForTest}，但浏览器页面/接口返回 shop_id=${observed}，已立即阻断`);
    return { ok: true };
  }

  const boundForSlot = effectiveBindings[slot];
  if (boundForSlot) {
    return boundForSlot === observed
      ? { ok: true }
      : mismatch(`SHOP_MISMATCH: ${input.contextLabel}检测到抖店店铺身份不匹配 — 当前配置逻辑店铺 ${slot} 已锁定 platformShopId=${boundForSlot}，但浏览器页面/接口返回 shop_id=${observed}，已立即阻断操作防止跨店串单/误发件`);
  }
  for (const [otherSlot, otherPid] of Object.entries(effectiveBindings)) {
    if (otherSlot !== slot && otherPid === observed) {
      return mismatch(`SHOP_MISMATCH: ${input.contextLabel}检测到抖店店铺身份冲突 — 当前页面 shop_id=${observed} 已锁定归属逻辑店铺 ${otherSlot}，禁止在逻辑店铺 ${slot} 下操作`);
    }
  }
  return { ok: true, learned: { logicalShopId: slot, platformShopId: observed } };
}

function normalizeTargetTokens(items?: readonly string[]): string[] {
  return [...new Set((items ?? []).map((s) => String(s ?? "").trim()).filter(Boolean))];
}

export function assertLiveDoudianWriteAllowed(input: {
  cloudEndpointUrl: string;
  sourceCloudEndpointUrl?: string;
  doudianOrigin: string;
  action: DoudianOutboundWriteAction;
  allowOverride?: boolean;
  envStage?: EnvStage;
  sourceEnvStage?: EnvStage;
  stagingUrls?: readonly string[];
  target?: LiveDoudianWriteTarget;
  stagingAllowlist?: StagingDoudianAllowlist;
} & LiveDoudianShopGuardInput): void {
  const origin = String(input.doudianOrigin || DOUDIAN_ORIGIN).trim();
  if (isLoopbackHttpUrl(origin)) return;

  const effectiveStage = resolveEffectiveWriteStage({
    cloudEndpointUrl: input.cloudEndpointUrl,
    ...(input.sourceCloudEndpointUrl ? { sourceCloudEndpointUrl: input.sourceCloudEndpointUrl } : {}),
    ...(input.envStage ? { envStage: input.envStage } : {}),
    ...(input.sourceEnvStage ? { sourceEnvStage: input.sourceEnvStage } : {}),
    ...(input.stagingUrls?.length ? { stagingUrls: input.stagingUrls } : {}),
  });
  const profiles = input.shopProfiles ?? loadDoudianShopProfilesFromEnv(process.env);

  if (effectiveStage === "prod") {
    assertProdNotTargetingTestShop(input.action, input, profiles);
    return;
  }
  if (input.allowOverride === true || process.env.WXTZ_ALLOW_LOCAL_DB_LIVE_DOUDIAN_WRITE === "1") return;

  if (effectiveStage === "local") {
    const check = isLocalVerifiedTestShopAllowed(input, profiles);
    if (check.allowed) return;
    throw new Error(
      `LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB: 安全红线拦截（${input.action}）：当前连接本机测试库${check.detail ? `（${check.detail}）` : ""}，严禁向真实抖店发起真实发件/改库存/撤件/建品写操作，请先确认已实测锁定测试备店或切回正式库/仿真抖店`,
    );
  }

  if (effectiveStage === "staging") {
    const allowlist = input.stagingAllowlist ?? loadStagingDoudianAllowlistFromEnv(process.env);
    const productIds = normalizeTargetTokens(input.target?.productIds);
    const skuCodes = normalizeTargetTokens(input.target?.skuCodes);
    const weaverNos = normalizeTargetTokens(input.target?.weaverNos);

    if (productIds.length === 0 && skuCodes.length === 0 && weaverNos.length === 0) {
      throw new Error(
        `LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB: 安全红线拦截（${input.action}）：当前连接线上测试库（staging），仅允许对白名单测试款/测试织女发起真实抖店写操作，已拦截未声明目标的写操作`,
      );
    }

    const allowProducts = new Set(normalizeTargetTokens(allowlist.productIds));
    const allowSkus = new Set(normalizeTargetTokens(allowlist.skuCodes).map((s) => s.toUpperCase()));
    const allowWeavers = new Set(normalizeTargetTokens(allowlist.weaverNos).map((s) => s.toUpperCase()));

    if (input.action === "stock_update" || input.action === "product_clone") {
      if (productIds.length === 0 && skuCodes.length === 0) {
        throw new Error(
          `LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB: 安全红线拦截（${input.action}）：当前连接线上测试库（staging），缺少白名单测试商品或款号，已拦截真实抖店写操作`,
        );
      }
      const badPid = productIds.find((id) => !allowProducts.has(id));
      if (badPid) {
        throw new Error(
          `LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB: 安全红线拦截（${input.action}）：当前连接线上测试库（staging），商品 ID ${badPid} 不在测试白名单内，已禁止写入真实抖店`,
        );
      }
      const badSku = skuCodes.find((code) => !allowSkus.has(code.toUpperCase()));
      if (badSku) {
        throw new Error(
          `LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB: 安全红线拦截（${input.action}）：当前连接线上测试库（staging），款式编码 ${badSku} 不在测试白名单内，已禁止写入真实抖店`,
        );
      }
      return;
    }

    if (weaverNos.length === 0) {
      throw new Error(
        `LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB: 安全红线拦截（${input.action}）：当前连接线上测试库（staging），缺少测试织女白名单编号，已拦截真实抖店写操作`,
      );
    }
    const badWeaver = weaverNos.find((no) => !allowWeavers.has(no.toUpperCase()));
    if (badWeaver) {
      throw new Error(
        `LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB: 安全红线拦截（${input.action}）：当前连接线上测试库（staging），织女编号 ${badWeaver} 不在测试白名单内，已禁止写入真实抖店`,
      );
    }
    const badSku = skuCodes.find((code) => !allowSkus.has(code.toUpperCase()));
    if (badSku) {
      throw new Error(
        `LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB: 安全红线拦截（${input.action}）：当前连接线上测试库（staging），款式编码 ${badSku} 不在测试白名单内，已禁止写入真实抖店`,
      );
    }
  }
}

export function redactSensitiveText(input: string): string {
  const raw = String(input ?? "");
  if (!raw) return "";
  return sharedRedactSensitiveText(
    raw
      .replace(AUTH_SCHEME_RE, "$1[REDACTED]")
      .replace(BEARER_RE, "$1 [REDACTED]")
      .replace(JWT_RE, "[REDACTED_JWT]")
      .replace(JSON_COOKIE_RE, "$1$2[REDACTED_COOKIE]$2")
      .replace(COOKIE_HEADER_RE, "$1$2[REDACTED_COOKIE]")
      .replace(KV_SECRET_RE, "$1[REDACTED]")
      .replace(MOBILE_RE, "$1$2****$3"),
  );
}

function isSensitiveQueryKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  return Boolean(
    lower && (
      SENSITIVE_QUERY_KEYS.has(lower) ||
      /(?:token|secret|cookie|csrf|signature|session_?id|sid_tt|bogus|verifyfp|authorization)/.test(lower) ||
      /(?:^|_|-)(?:passcode|phone|mobile|tel|address|receiver)(?:$|_|-)/.test(lower)
    ),
  );
}

export function sanitizeDoudianUrlPath(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed, DOUDIAN_ORIGIN);
    const cleanPath = parsed.pathname.split("/").map((seg) => (seg ? redactSensitiveText(decodeSafe(seg)) : seg)).join("/");
    const kept = [...parsed.searchParams.entries()]
      .filter(([k]) => !isSensitiveQueryKey(k))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(redactSensitiveText(v))}`);
    return kept.length > 0 ? `${cleanPath}?${kept.join("&")}` : cleanPath;
  } catch {
    const [base, query] = trimmed.split("?", 2);
    const cleanBase = redactSensitiveText(decodeSafe(base ?? trimmed));
    if (!query) return cleanBase;
    const kept = query.split("&").map((pair) => {
      const eq = pair.indexOf("=");
      return isSensitiveQueryKey(decodeSafe(eq >= 0 ? pair.slice(0, eq) : pair)) ? null : redactSensitiveText(decodeSafe(pair));
    }).filter((p): p is string => Boolean(p));
    return kept.length > 0 ? `${cleanBase}?${kept.join("&")}` : cleanBase;
  }
}

export function sanitizeExportPageUrl(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  if (URL.canParse(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin}${sanitizeDoudianUrlPath(trimmed)}`;
    }
  }
  return sanitizeDoudianUrlPath(trimmed);
}

export function isHeavyGoodsDoudianPath(
  rawPath: string,
  prefixes: readonly string[] = DEFAULT_OUTBOUND_RATE_BUDGET.heavyPathPrefixes ?? [],
): boolean {
  const clean = String(rawPath ?? "").trim();
  if (!clean) return false;
  let pathname = clean;
  try { pathname = new URL(clean, DOUDIAN_ORIGIN).pathname; } catch { pathname = clean.split("?", 1)[0] ?? clean; }
  return prefixes.some((prefix) => pathname.startsWith(prefix) || pathname.includes(prefix));
}

export class DoudianOutboundLimiter {
  private readonly maxPer10s: number;
  private readonly maxPer60s: number;
  private readonly maxHeavyGoodsPer60s: number;
  private readonly heavyPathPrefixes: readonly string[];
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private timestamps: number[] = [];
  private heavyTimestamps: number[] = [];

  constructor(config: Partial<OutboundRateBudgetConfig> = {}, opts: { nowFn?: () => number; sleepFn?: (ms: number) => Promise<void> } = {}) {
    this.maxPer10s = asPosInt(config.maxPer10s) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer10s;
    this.maxPer60s = asPosInt(config.maxPer60s) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer60s;
    this.maxHeavyGoodsPer60s = asPosInt(config.maxHeavyGoodsPer60s) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxHeavyGoodsPer60s;
    this.heavyPathPrefixes = config.heavyPathPrefixes ?? DEFAULT_OUTBOUND_RATE_BUDGET.heavyPathPrefixes ?? [];
    this.nowFn = opts.nowFn ?? Date.now;
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  checkDelayMs(rawPath: string, nowMs: number = this.nowFn()): number {
    const windows: Array<[number[], number, number]> = [[this.timestamps, 10_000, this.maxPer10s], [this.timestamps, 60_000, this.maxPer60s]];
    if (isHeavyGoodsDoudianPath(rawPath, this.heavyPathPrefixes)) windows.push([this.heavyTimestamps, 60_000, this.maxHeavyGoodsPer60s]);
    let delay = 0;
    for (const [list, winMs, maxCount] of windows) {
      const effWinMs = winMs + OUTBOUND_RATE_WINDOW_GUARD_MS;
      const active = list.filter((t) => t >= nowMs - effWinMs && t <= nowMs);
      if (active.length >= maxCount) delay = Math.max(delay, Math.max(1, active[active.length - maxCount]! + effWinMs - nowMs + 1));
    }
    return delay;
  }

  async acquire(rawPath: string, opts?: { shouldAbort?: () => boolean }): Promise<{ waitedMs: number; aborted: boolean; tokenTs?: number; heavy?: boolean }> {
    let waitedMs = 0;
    const heavy = isHeavyGoodsDoudianPath(rawPath, this.heavyPathPrefixes);
    const commit = (now: number) => {
      this.prune(now);
      this.timestamps.push(now);
      if (heavy) this.heavyTimestamps.push(now);
      return { waitedMs, aborted: false, tokenTs: now, heavy };
    };
    for (let guard = 0; guard < 2000; guard++) {
      if (opts?.shouldAbort?.()) return { waitedMs, aborted: true };
      const now = this.nowFn();
      const delay = this.checkDelayMs(rawPath, now);
      if (delay <= 0) return commit(now);
      const stepMs = opts?.shouldAbort ? Math.min(delay, 250) : delay;
      const before = this.nowFn();
      await this.sleepFn(stepMs);
      waitedMs += stepMs;
      if (opts?.shouldAbort?.()) return { waitedMs, aborted: true };
      if (this.nowFn() <= before && stepMs > 0) break;
    }
    return commit(this.nowFn());
  }

  exportState(nowMs: number = this.nowFn()): { timestamps: number[]; heavyTimestamps: number[] } {
    this.prune(nowMs);
    return { timestamps: [...this.timestamps], heavyTimestamps: [...this.heavyTimestamps] };
  }

  reconcileInPageDelta(
    placeholder: { tokenTs?: number; heavy?: boolean } | undefined,
    delta: { timestamps?: readonly number[]; heavyTimestamps?: readonly number[] } | undefined,
    nowMs: number = this.nowFn(),
  ): void {
    const clean = (a?: readonly number[]) => (Array.isArray(a) ? a.filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0) : []);
    const cleanTs = clean(delta?.timestamps), cleanHeavy = clean(delta?.heavyTimestamps);
    if (cleanTs.length === 0 && cleanHeavy.length === 0) return;
    if (placeholder?.tokenTs !== undefined) {
      const rm = (arr: number[], v: number) => { const i = arr.indexOf(v); if (i >= 0) arr.splice(i, 1); };
      rm(this.timestamps, placeholder.tokenTs);
      if (placeholder.heavy) rm(this.heavyTimestamps, placeholder.tokenTs);
    }
    this.timestamps.push(...cleanTs);
    this.heavyTimestamps.push(...cleanHeavy);
    this.timestamps.sort((a, b) => a - b);
    this.heavyTimestamps.sort((a, b) => a - b);
    this.prune(nowMs);
  }

  getWindowCounts(nowMs: number = this.nowFn()): { reqLast10s: number; reqLast60s: number; heavyGoodsLast60s: number } {
    return {
      reqLast10s: this.timestamps.filter((t) => t > nowMs - 10_000 && t <= nowMs).length,
      reqLast60s: this.timestamps.filter((t) => t > nowMs - 60_000 && t <= nowMs).length,
      heavyGoodsLast60s: this.heavyTimestamps.filter((t) => t > nowMs - 60_000 && t <= nowMs).length,
    };
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - (60_000 + OUTBOUND_RATE_WINDOW_GUARD_MS);
    if (this.timestamps.length > 0) this.timestamps = this.timestamps.filter((t) => t >= cutoff);
    if (this.heavyTimestamps.length > 0) this.heavyTimestamps = this.heavyTimestamps.filter((t) => t >= cutoff);
  }
}

function sanitizeConfigSnapshot(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (SENSITIVE_CONFIG_KEY_RE.test(k)) continue;
    if (typeof v === "string") out[k] = redactSensitiveText(v);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.map((item) => (typeof item === "string" ? redactSensitiveText(item) : item));
    else if (isRecord(v)) out[k] = sanitizeConfigSnapshot(v);
  }
  return out;
}

function toIncidentSummary(rec: RiskIncidentRecord): RiskIncidentSummary {
  const { recentRequests: _r, recentLogs: _l, configSnapshot: _c, pageUrl: _p, ...summary } = rec;
  return summary;
}

const optStr = (v: unknown, fn: (s: string) => string = redactSensitiveText): string | undefined =>
  typeof v === "string" && v ? fn(v) : undefined;

function normalizeIncidentRecord(raw: unknown): RiskIncidentRecord | null {
  if (!isRecord(raw) || typeof raw.incidentId !== "string" || !raw.incidentId.trim()) return null;
  if (raw.kind !== "captcha" && raw.kind !== "auth_expired") return null;
  const triggeredAt = asPosInt(raw.triggeredAt);
  if (triggeredAt === undefined) return null;
  if ((raw.recentRequests !== undefined && !Array.isArray(raw.recentRequests)) ||
      (raw.recentLogs !== undefined && !Array.isArray(raw.recentLogs)) ||
      (raw.configSnapshot !== undefined && !isRecord(raw.configSnapshot))) return null;

  const rs = isRecord(raw.stats) ? raw.stats : {};
  const stats: RiskIncidentStats = {
    reqLast10s: finNum(rs.reqLast10s), reqLast60s: finNum(rs.reqLast60s),
    reqLast10m: finNum(rs.reqLast10m), heavyGoodsLast60s: finNum(rs.heavyGoodsLast60s),
    topPaths: (Array.isArray(rs.topPaths) ? rs.topPaths : [])
      .filter((tp): tp is { path: string; count: number } => isRecord(tp) && typeof tp.path === "string" && typeof tp.count === "number")
      .map((tp) => ({ path: sanitizeDoudianUrlPath(tp.path), count: tp.count })),
  };
  const recentRequests: FlightRecordEntry[] = (Array.isArray(raw.recentRequests) ? raw.recentRequests : []).filter(isRecord).map((i) => ({
    ts: finNum(i.ts, triggeredAt), method: typeof i.method === "string" ? i.method : "GET",
    path: sanitizeDoudianUrlPath(typeof i.path === "string" ? i.path : ""),
    status: finNum(i.status), durationMs: finNum(i.durationMs),
    ...(optStr(i.bizCode) ? { bizCode: optStr(i.bizCode)! } : {}),
    riskKind: i.riskKind === "captcha" || i.riskKind === "auth_expired" ? i.riskKind : "ok",
    ...(optStr(i.verifyType) ? { verifyType: optStr(i.verifyType)! } : {}),
    gapSincePrevMs: optNum(i.gapSincePrevMs) ?? null, heavyGoods: i.heavyGoods === true,
  }));
  const recentLogs = (Array.isArray(raw.recentLogs) ? raw.recentLogs : []).filter(isRecord).map((i) => ({
    ts: finNum(i.ts, triggeredAt), level: typeof i.level === "string" ? i.level : "info",
    text: redactSensitiveText(typeof i.text === "string" ? i.text : ""),
  }));
  const resolvedAt = optNum(raw.resolvedAt), durationMs = optNum(raw.durationMs);
  return {
    incidentId: raw.incidentId.trim(), kind: raw.kind,
    reason: redactSensitiveText(typeof raw.reason === "string" ? raw.reason : ""),
    ...(optStr(raw.verifyType) ? { verifyType: optStr(raw.verifyType)! } : {}),
    triggeredAt, triggerPhase: typeof raw.triggerPhase === "string" && raw.triggerPhase ? raw.triggerPhase : "idle",
    ...(optStr(raw.triggerSource) ? { triggerSource: optStr(raw.triggerSource)! } : {}),
    ...(optStr(raw.triggerPath, sanitizeDoudianUrlPath) ? { triggerPath: optStr(raw.triggerPath, sanitizeDoudianUrlPath)! } : {}),
    ...(optStr(raw.pageUrl, sanitizeDoudianUrlPath) ? { pageUrl: optStr(raw.pageUrl, sanitizeDoudianUrlPath)! } : {}),
    ...(typeof raw.screenshotPath === "string" && raw.screenshotPath ? { screenshotPath: raw.screenshotPath } : {}),
    stats, recentRequests, recentLogs,
    configSnapshot: sanitizeConfigSnapshot(isRecord(raw.configSnapshot) ? raw.configSnapshot : {}),
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(raw.recoveryMethod === "auto_probe" || raw.recoveryMethod === "manual_resume" ? { recoveryMethod: raw.recoveryMethod } : {}),
  };
}

export class RiskForensicsStore {
  private readonly incidentsDir: string | null;
  private readonly maxEntries: number;
  private readonly maxFiles: number;
  private readonly nowFn: () => number;
  private flightBuffer: FlightRecordEntry[] = [];
  private history10m: Array<{ ts: number; path: string; heavyGoods: boolean }> = [];
  private flightDedupeKeys = new Set<string>();
  private recentIncidents: RiskIncidentRecord[] = [];
  private lastRiskContext?: TransientRiskContext;
  private lastObservedShop?: { shopId: string; ts: number };

  constructor(opts: { incidentsDir: string | null; maxEntries?: number; maxFiles?: number; nowFn?: () => number }) {
    this.incidentsDir = opts.incidentsDir?.trim() || null;
    this.maxEntries = asPosInt(opts.maxEntries) ?? 60;
    this.maxFiles = asPosInt(opts.maxFiles) ?? 200;
    this.nowFn = opts.nowFn ?? Date.now;
  }

  getIncidentsDir(): string | null { return this.incidentsDir; }

  recordObservedShopId(rawShopId: unknown, ts?: number): void {
    const pid = normalizePlatformShopId(rawShopId);
    if (!pid) return;
    this.lastObservedShop = { shopId: pid, ts: asPosInt(ts) ?? this.nowFn() };
  }

  getRecentObservedShopId(maxAgeMs = 120_000): string | undefined {
    const cur = this.lastObservedShop;
    if (!cur) return undefined;
    return Math.abs(this.nowFn() - cur.ts) <= maxAgeMs ? cur.shopId : undefined;
  }

  clearObservedShopId(): void {
    this.lastObservedShop = undefined;
  }

  recordLastRiskContext(ctx: Omit<TransientRiskContext, "ts"> & { ts?: number }): void {
    const cleanPath = ctx.triggerPath ? sanitizeDoudianUrlPath(ctx.triggerPath) : undefined;
    const cleanPage = ctx.pageUrl ? sanitizeDoudianUrlPath(ctx.pageUrl) : undefined;
    this.lastRiskContext = {
      kind: ctx.kind,
      ...(ctx.reason ? { reason: redactSensitiveText(ctx.reason).slice(0, 300) } : {}),
      ...(ctx.triggerSource ? { triggerSource: ctx.triggerSource } : {}),
      ...(cleanPath ? { triggerPath: cleanPath } : {}),
      ...(cleanPage ? { pageUrl: cleanPage } : {}),
      ...(ctx.verifyType ? { verifyType: ctx.verifyType } : {}),
      ...(ctx.screenshotPath ? { screenshotPath: ctx.screenshotPath } : {}),
      ts: asPosInt(ctx.ts) ?? this.nowFn(),
    };
  }

  consumeRecentRiskContext(maxAgeMs = 30_000): TransientRiskContext | undefined {
    const ctx = this.lastRiskContext;
    this.lastRiskContext = undefined;
    return ctx && Math.abs(this.nowFn() - ctx.ts) <= maxAgeMs ? ctx : undefined;
  }

  recordFlight(entry: Omit<FlightRecordEntry, "gapSincePrevMs" | "heavyGoods"> & { rawUrl?: string }): FlightRecordEntry {
    const ts = asPosInt(entry.ts) ?? this.nowFn();
    const sanitizedPath = sanitizeDoudianUrlPath(entry.rawUrl ?? entry.path);
    const prev = this.flightBuffer[this.flightBuffer.length - 1];
    const full: FlightRecordEntry = {
      ts, method: String(entry.method || "GET").trim().toUpperCase().slice(0, 16) || "GET",
      path: sanitizedPath, status: Math.floor(finNum(entry.status)), durationMs: asNonNegInt(entry.durationMs) ?? 0,
      ...(entry.bizCode ? { bizCode: redactSensitiveText(String(entry.bizCode)).slice(0, 64) } : {}),
      riskKind: entry.riskKind === "captcha" || entry.riskKind === "auth_expired" ? entry.riskKind : "ok",
      ...(entry.verifyType ? { verifyType: redactSensitiveText(String(entry.verifyType)).slice(0, 64) } : {}),
      gapSincePrevMs: prev ? Math.max(0, ts - prev.ts) : null, heavyGoods: isHeavyGoodsDoudianPath(sanitizedPath),
    };
    this.flightBuffer.push(full);
    this.flightDedupeKeys.add(`${full.ts}|${full.path}|${full.status}`);
    if (this.flightBuffer.length > this.maxEntries) {
      this.flightBuffer.splice(0, this.flightBuffer.length - this.maxEntries);
      this.flightDedupeKeys = new Set(this.flightBuffer.map((e) => `${e.ts}|${e.path}|${e.status}`));
    }
    this.history10m.push({ ts: full.ts, path: full.path, heavyGoods: full.heavyGoods });
    this.pruneHistory10m(Math.max(ts, this.nowFn()));
    return full;
  }

  ingestFlightBatch(entries: ReadonlyArray<Record<string, unknown>>): void {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const parsed: Array<Omit<FlightRecordEntry, "gapSincePrevMs" | "heavyGoods">> = [];
    const batchSeen = new Set<string>();
    for (const raw of entries) {
      if (!isRecord(raw)) continue;
      const ts = asPosInt(raw.ts) ?? 0;
      const cleanPath = sanitizeDoudianUrlPath(typeof raw.path === "string" ? raw.path : typeof raw.url === "string" ? raw.url : "");
      if (!ts || !cleanPath) continue;
      const status = Math.floor(finNum(raw.status));
      const key = `${ts}|${cleanPath}|${status}`;
      if (this.flightDedupeKeys.has(key) || batchSeen.has(key)) continue;
      batchSeen.add(key);
      const bizCode = raw.bizCode !== undefined && raw.bizCode !== null ? String(raw.bizCode).trim() : "";
      const verifyType = typeof raw.verifyType === "string" ? raw.verifyType.trim() : "";
      parsed.push({
        ts, method: typeof raw.method === "string" && raw.method.trim() ? raw.method.trim().toUpperCase() : "GET",
        path: cleanPath, status, durationMs: asNonNegInt(raw.durationMs) ?? 0,
        ...(bizCode ? { bizCode } : {}), ...(verifyType ? { verifyType } : {}),
        riskKind: raw.riskKind === "captcha" || raw.riskKind === "auth_expired" ? raw.riskKind : "ok",
      });
    }
    for (const item of parsed.sort((a, b) => a.ts - b.ts)) this.recordFlight(item);
  }

  getFlightBuffer(): FlightRecordEntry[] { return this.flightBuffer.map((e) => ({ ...e })); }

  private incidentPath(triggeredAt: number, incidentId: string): string {
    return path.join(this.incidentsDir!, formatCstYmd(triggeredAt), `${incidentId}.json`);
  }
  private readIndexLines(indexPath: string): string[] {
    return fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8").split("\n").filter((l) => l.trim().length > 0) : [];
  }

  recordIncident(input: {
    kind: "captcha" | "auth_expired"; reason: string; verifyType?: string; triggerPhase: string;
    triggerSource?: string; triggerPath?: string; pageUrl?: string; screenshotPath?: string;
    recentLogs: Array<{ ts: number; level: string; text: string }>; config: Record<string, unknown>;
  }): RiskIncidentRecord {
    const triggeredAt = this.nowFn(), incidentId = `inc_${triggeredAt}_${crypto.randomBytes(3).toString("hex")}`;
    const record: RiskIncidentRecord = {
      incidentId, kind: input.kind, reason: redactSensitiveText(input.reason || "未知风控或登录异常").slice(0, 500),
      ...(input.verifyType ? { verifyType: redactSensitiveText(input.verifyType).slice(0, 80) } : {}),
      triggeredAt, triggerPhase: String(input.triggerPhase || "idle"),
      ...(input.triggerSource ? { triggerSource: redactSensitiveText(input.triggerSource).slice(0, 80) } : {}),
      ...(input.triggerPath ? { triggerPath: sanitizeDoudianUrlPath(input.triggerPath) } : {}),
      ...(input.pageUrl ? { pageUrl: sanitizeDoudianUrlPath(input.pageUrl) } : {}),
      ...(input.screenshotPath ? { screenshotPath: input.screenshotPath } : {}),
      stats: this.computeStats(triggeredAt),
      recentRequests: this.flightBuffer.slice(-this.maxEntries).map((r) => ({ ...r })),
      recentLogs: (input.recentLogs ?? []).slice(0, 30).map((l) => ({
        ts: finNum(l.ts, triggeredAt), level: String(l.level || "info"), text: redactSensitiveText(String(l.text ?? "")).slice(0, 500),
      })),
      configSnapshot: sanitizeConfigSnapshot(input.config ?? {}),
    };
    this.recentIncidents.unshift(record);
    if (this.recentIncidents.length > 30) this.recentIncidents.length = 30;
    if (this.incidentsDir) {
      try {
        writeFileAtomic0600(this.incidentPath(triggeredAt, incidentId), JSON.stringify(record, null, 2), { throwOnError: true });
        fs.mkdirSync(this.incidentsDir, { recursive: true });
        fs.appendFileSync(path.join(this.incidentsDir, "index.jsonl"), `${JSON.stringify(toIncidentSummary(record))}\n`, { encoding: "utf8", mode: 0o600 });
        this.pruneDiskFiles();
      } catch (err) {
        console.warn("[forensics] persist incident failed:", redactSensitiveText(errMsg(err)));
      }
    }
    return record;
  }

  markIncidentResolved(incidentId: string, recoveryMethod: "auto_probe" | "manual_resume"): RiskIncidentRecord | null {
    const cleanId = String(incidentId ?? "").trim();
    if (!cleanId) return null;
    let rec = this.recentIncidents.find((r) => r.incidentId === cleanId) ?? null;
    if (!rec && this.incidentsDir) {
      rec = this.loadIncidentFromDiskById(cleanId);
      if (rec) { this.recentIncidents.unshift(rec); if (this.recentIncidents.length > 30) this.recentIncidents.length = 30; }
    }
    if (!rec) return null;
    rec.resolvedAt = this.nowFn();
    rec.durationMs = Math.max(0, rec.resolvedAt - rec.triggeredAt);
    rec.recoveryMethod = recoveryMethod;
    if (this.incidentsDir) {
      try {
        writeFileAtomic0600(this.incidentPath(rec.triggeredAt, rec.incidentId), JSON.stringify(rec, null, 2));
        this.updateIndexJsonlLine(rec);
      } catch (err) {
        console.warn("[forensics] persist resolved incident failed:", redactSensitiveText(errMsg(err)));
      }
    }
    return { ...rec };
  }

  listRecentIncidents(limit = 20): RiskIncidentRecord[] {
    const clamped = Math.max(1, Math.min(50, Math.floor(finNum(limit, 20))));
    const byId = new Map<string, RiskIncidentRecord>();
    for (const rec of this.readDiskIncidents(clamped * 2)) byId.set(rec.incidentId, rec);
    for (const mem of this.recentIncidents) byId.set(mem.incidentId, mem);
    return [...byId.values()].sort((a, b) => b.triggeredAt - a.triggeredAt).slice(0, clamped).map((rec) => normalizeIncidentRecord(rec) ?? rec);
  }

  private pruneHistory10m(nowMs: number): void {
    const cutoff = nowMs - 10 * 60_000;
    if (this.history10m.length > 0) this.history10m = this.history10m.filter((h) => h.ts > cutoff);
    if (this.history10m.length > 1000) this.history10m.splice(0, this.history10m.length - 1000);
  }

  private computeStats(nowMs: number): RiskIncidentStats {
    this.pruneHistory10m(nowMs);
    let reqLast10s = 0, reqLast60s = 0, reqLast10m = 0, heavyGoodsLast60s = 0;
    const pathCounts = new Map<string, number>();
    for (const h of this.history10m) {
      const age = nowMs - h.ts;
      if (age < 0 || age > 10 * 60_000) continue;
      reqLast10m++;
      if (age <= 60_000) { reqLast60s++; if (h.heavyGoods) heavyGoodsLast60s++; }
      if (age <= 10_000) reqLast10s++;
      const basePath = h.path.split("?", 1)[0] || h.path;
      pathCounts.set(basePath, (pathCounts.get(basePath) ?? 0) + 1);
    }
    const topPaths = [...pathCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([p, count]) => ({ path: p, count }));
    return { reqLast10s, reqLast60s, reqLast10m, heavyGoodsLast60s, topPaths };
  }

  private listDateDirsDesc(): string[] {
    if (!this.incidentsDir || !fs.existsSync(this.incidentsDir)) return [];
    try {
      return fs.readdirSync(this.incidentsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name)).map((e) => e.name).sort().reverse();
    } catch (err) {
      console.warn("[forensics] list date dirs failed:", redactSensitiveText(errMsg(err)));
      return [];
    }
  }

  private loadIncidentFromDiskById(incidentId: string): RiskIncidentRecord | null {
    for (const dirName of this.listDateDirsDesc()) {
      const norm = normalizeIncidentRecord(readJsonSafe(path.join(this.incidentsDir!, dirName, `${incidentId}.json`)));
      if (norm) return norm;
    }
    return null;
  }

  private readDiskIncidents(maxToRead: number): RiskIncidentRecord[] {
    const results: RiskIncidentRecord[] = [];
    for (const dirName of this.listDateDirsDesc()) {
      const dirPath = path.join(this.incidentsDir!, dirName);
      let files: string[];
      try { files = fs.readdirSync(dirPath).filter((f) => f.endsWith(".json")).sort().reverse(); } catch (err) { console.warn("[forensics] read incident dir failed:", redactSensitiveText(errMsg(err))); continue; }
      for (const f of files) {
        const norm = normalizeIncidentRecord(readJsonSafe(path.join(dirPath, f)));
        if (norm) results.push(norm);
        if (results.length >= maxToRead) return results;
      }
    }
    return results;
  }

  private updateIndexJsonlLine(rec: RiskIncidentRecord): void {
    if (!this.incidentsDir) return;
    const indexPath = path.join(this.incidentsDir, "index.jsonl");
    if (!fs.existsSync(indexPath)) return;
    try {
      const summaryLine = JSON.stringify(toIncidentSummary(rec));
      let replaced = false;
      const updated = this.readIndexLines(indexPath).map((line) => {
        try { const p = JSON.parse(line) as unknown; if (isRecord(p) && p.incidentId === rec.incidentId) { replaced = true; return summaryLine; } } catch (err) { console.warn("[forensics] skip corrupt index line:", redactSensitiveText(errMsg(err))); }
        return line;
      });
      if (!replaced) updated.push(summaryLine);
      writeFileAtomic0600(indexPath, `${(updated.length > this.maxFiles ? updated.slice(-this.maxFiles) : updated).join("\n")}\n`);
    } catch (err) {
      console.warn("[forensics] update index.jsonl failed:", redactSensitiveText(errMsg(err)));
    }
  }

  private pruneDiskFiles(): void {
    if (!this.incidentsDir || !fs.existsSync(this.incidentsDir)) return;
    try {
      const allFiles: Array<{ filePath: string; mtimeMs: number }> = [];
      for (const dirName of this.listDateDirsDesc()) {
        const dirPath = path.join(this.incidentsDir, dirName);
        for (const name of fs.readdirSync(dirPath)) {
          if (!name.endsWith(".json") && !name.endsWith(".png")) continue;
          const filePath = path.join(dirPath, name);
          try { allFiles.push({ filePath, mtimeMs: fs.statSync(filePath).mtimeMs }); } catch (err) { console.warn("[forensics] stat file during prune failed:", redactSensitiveText(errMsg(err))); }
        }
      }
      if (allFiles.length > this.maxFiles) {
        allFiles.sort((a, b) => a.mtimeMs - b.mtimeMs || a.filePath.localeCompare(b.filePath));
        for (let i = 0; i < allFiles.length - this.maxFiles; i++) try { fs.rmSync(allFiles[i]!.filePath, { force: true }); } catch (err) { console.warn("[forensics] prune remove file failed:", redactSensitiveText(errMsg(err))); }
      }
      const indexPath = path.join(this.incidentsDir, "index.jsonl"), lines = this.readIndexLines(indexPath);
      if (lines.length > this.maxFiles) writeFileAtomic0600(indexPath, `${lines.slice(-this.maxFiles).join("\n")}\n`);
    } catch (err) {
      console.warn("[forensics] prune disk files failed:", redactSensitiveText(errMsg(err)));
    }
  }
}
