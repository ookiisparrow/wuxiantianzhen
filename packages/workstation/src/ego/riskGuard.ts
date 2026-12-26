import {
  DOUDIAN_AUTH_BIZ_CODE_PATTERN_SRC,
  DOUDIAN_BIZ_CODE_JS_SNIPPET,
  DOUDIAN_CAPTCHA_BIZ_CODE,
  DOUDIAN_CAPTCHA_HTML_SNIPPET_RE,
  DOUDIAN_DECISION_KEYWORD_RE_SRC,
  DOUDIAN_ORIGIN,
  DOUDIAN_RATE_LIMIT_BIZ_CODE,
  DOUDIAN_WEB_AUTH_BIZ_CODES,
} from "@wxtz/shared";
import { asPosInt } from "../fsUtils.ts";
import {
  DOUDIAN_AUTH_REDIRECT_URL_RE,
  DOUDIAN_LOGIN_URL_RE,
  DOUDIAN_VERIFY_REDIRECT_URL_RE,
} from "../rules/doudianRiskRules.ts";
import { serializeSafeEvalArg } from "./in-page/pageCommon.ts";
import {
  DEFAULT_OUTBOUND_RATE_BUDGET,
  OUTBOUND_RATE_WINDOW_GUARD_MS,
  SENSITIVE_QUERY_KEYS,
  STEALTH_PAGE_STATE_SYMBOL_KEY,
  isStealthSessionStateEnabled,
} from "./riskForensics.ts";
export { STEALTH_PAGE_STATE_SYMBOL_KEY, isStealthSessionStateEnabled };

export type DoudianApiRiskKind = "ok" | "captcha" | "auth_expired";
export interface DoudianApiRiskClassification { kind: DoudianApiRiskKind; reason?: string; verifyType?: string; }
export interface DoudianApiRiskInput { status?: number; verifyHeader?: string | null; body?: unknown; vcIsRender?: boolean; }

export const RISK_CLASSIFIER_JS = `
${DOUDIAN_BIZ_CODE_JS_SNIPPET}
const AUTH_CODE_SET = new Set(${JSON.stringify(DOUDIAN_WEB_AUTH_BIZ_CODES)});
const AUTH_CODE_RE = ${new RegExp(`^${DOUDIAN_AUTH_BIZ_CODE_PATTERN_SRC}$`).toString()};
const CAPTCHA_BIZ_CODE = ${JSON.stringify(DOUDIAN_CAPTCHA_BIZ_CODE)};
const RATE_LIMIT_BIZ_CODE = ${JSON.stringify(DOUDIAN_RATE_LIMIT_BIZ_CODE)};
const DECISION_RISK_RE = ${new RegExp(DOUDIAN_DECISION_KEYWORD_RE_SRC, "i").toString()};
function parseVerifyHeaderType(rawHeader) {
  const trimmed = String(rawHeader || "").trim();
  if (!trimmed) return "bdturing_header";
  const tryJson = (text) => {
    try {
      const p = JSON.parse(text);
      if (p && typeof p === "object" && !Array.isArray(p)) return String(p.subtype ?? p.verify_type ?? p.type ?? "").trim() || "";
    } catch (err) { console.warn("[riskGuard] parse verify header JSON failed:", err?.message || err); }
    return "";
  };
  const direct = tryJson(trimmed);
  if (direct) return direct;
  try {
    const dec = typeof Buffer !== "undefined" ? Buffer.from(trimmed, "base64").toString("utf8") : (typeof atob === "function" ? atob(trimmed) : "");
    const fromB64 = dec ? tryJson(dec) : "";
    if (fromB64) return fromB64;
  } catch (err) { console.warn("[riskGuard] decode verify header base64 failed:", err?.message || err); }
  return "bdturing_header";
}
function classifyInPageRisk(status, verifyHeader, body, vcActive) {
  if (vcActive === true) return { kind: "captcha", reason: "vc_is_render", verifyType: "captcha" };
  if (typeof verifyHeader === "string" && verifyHeader.trim()) return { kind: "captcha", reason: "bdturing_verify_header", verifyType: parseVerifyHeaderType(verifyHeader) };
  if (typeof status === "number" && Number.isFinite(status)) {
    if (status === 401) return { kind: "auth_expired", reason: "http_401" };
    if (status === 403 || status === 429) return { kind: "captcha", reason: "http_" + status, verifyType: status === 429 ? "rate_limit" : "block" };
  }
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const data = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : null;
    if (body.login_code === 1 || String(body.login_code ?? "").trim() === "1") return { kind: "auth_expired", reason: "login_code_1" };
    for (const cs of extractDoudianBizCodes(body)) {
      if (cs === "0") continue;
      if (AUTH_CODE_SET.has(cs) || AUTH_CODE_RE.test(cs)) return { kind: "auth_expired", reason: "biz_code_" + cs };
      if (cs === CAPTCHA_BIZ_CODE) return { kind: "captcha", reason: "biz_code_" + CAPTCHA_BIZ_CODE, verifyType: "verify_center" };
      if (cs === RATE_LIMIT_BIZ_CODE) return { kind: "captcha", reason: "biz_code_" + RATE_LIMIT_BIZ_CODE, verifyType: "rate_limit" };
    }
    const rawVt = String(data?.verify_type ?? body.verify_type ?? "").trim();
    if (rawVt && rawVt !== "0") return { kind: "captcha", reason: "verify_type_" + rawVt, verifyType: rawVt };
    const isNonEmptyVerifyPayload = (v) => {
      if (!v) return false;
      if (typeof v === "string") {
        const s = v.trim();
        if (!s || s === "0" || s === "false" || s === "null" || s === "{}" || s === "[]") return false;
        return true;
      }
      if (typeof v === "boolean") return v === true;
      if (typeof v === "number") return Number.isFinite(v) && v !== 0;
      if (Array.isArray(v)) return v.length > 0;
      if (typeof v === "object") return Object.keys(v).length > 0;
      return false;
    };
    const rawVerifyData = isNonEmptyVerifyPayload(data?.verify_data) ? data.verify_data : (isNonEmptyVerifyPayload(body.verify_data) ? body.verify_data : null);
    if (rawVerifyData) {
      const vd = rawVerifyData && typeof rawVerifyData === "object" ? rawVerifyData : null;
      return { kind: "captcha", reason: "verify_data", verifyType: String(vd?.subtype ?? vd?.type ?? "verify_data").trim() || "verify_data" };
    }
    if (isNonEmptyVerifyPayload(body.verify_center) || isNonEmptyVerifyPayload(data?.verify_center)) return { kind: "captcha", reason: "verify_center", verifyType: "verify_center" };
    if (body.need_verify === true || data?.need_verify === true) return { kind: "captcha", reason: "need_verify", verifyType: "verify_center" };
    const decision = String(data?.decision ?? body.decision ?? "").trim();
    if (decision && DECISION_RISK_RE.test(decision)) return { kind: "captcha", reason: "decision_" + decision, verifyType: decision };
  }
  return { kind: "ok" };
}
`;

const compiledClassifyRisk = new Function(`${RISK_CLASSIFIER_JS}\nreturn classifyInPageRisk;`)() as (
  status?: number, verifyHeader?: string | null, body?: unknown, vcActive?: boolean,
) => DoudianApiRiskClassification;

export function classifyDoudianApiRisk(input: DoudianApiRiskInput): DoudianApiRiskClassification {
  return compiledClassifyRisk(input.status, input.verifyHeader, input.body, input.vcIsRender);
}

export interface InPageRiskFetchOptions {
  maxPer10s?: number; maxPer60s?: number; maxHeavyGoodsPer60s?: number;
  heavyPathPrefixes?: readonly string[]; initialTimestamps?: readonly number[]; initialHeavyTimestamps?: readonly number[];
  stealthState?: boolean;
}

export function buildInPageRiskFetchSnippet(opts: InPageRiskFetchOptions = {}): string {
  const maxPer10s = asPosInt(opts.maxPer10s) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer10s;
  const maxPer60s = asPosInt(opts.maxPer60s) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer60s;
  const maxHeavyGoodsPer60s = asPosInt(opts.maxHeavyGoodsPer60s) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxHeavyGoodsPer60s;
  const heavyPrefixes = opts.heavyPathPrefixes ?? DEFAULT_OUTBOUND_RATE_BUDGET.heavyPathPrefixes ?? [];
  const stealthState = opts.stealthState ?? isStealthSessionStateEnabled();
  const cleanArr = (arr?: readonly number[]) => (Array.isArray(arr) ? arr.filter((t) => typeof t === "number" && Number.isFinite(t) && t > 0) : []);

  const legacyRateKeyExpr = stealthState ? `["__wx", "tz_rate_limiter_v1"].join("")` : `"__wxtz_rate_limiter_v1"`;
  const deltaInitExpr = stealthState
    ? `(() => {
      const st = _getStealthStore();
      if (!st.rateLimiterDelta || typeof st.rateLimiterDelta !== "object") st.rateLimiterDelta = { timestamps: [], heavyTimestamps: [] };
      return st.rateLimiterDelta;
    })()`
    : `((window.__wxtzRateLimiterDelta && typeof window.__wxtzRateLimiterDelta === "object")
      ? window.__wxtzRateLimiterDelta
      : (window.__wxtzRateLimiterDelta = { timestamps: [], heavyTimestamps: [] }))`;
  const flightLogBody = stealthState
    ? `const st = _getStealthStore();
  if (!Array.isArray(st.flightLog)) st.flightLog = [];
  return st.flightLog;`
    : `if (!Array.isArray(window.__wxtzFlightLog)) window.__wxtzFlightLog = [];
  return window.__wxtzFlightLog;`;
  const rateHolderExpr = stealthState ? `_getStealthStore()` : `window`;
  const rateKeyExpr = stealthState ? `"rateLimiter"` : `"__wxtzRateLimiter"`;
  const storagePurgeStmt = stealthState
    ? `if (raw && typeof localStorage !== "undefined" && localStorage && typeof localStorage.removeItem === "function") { localStorage.removeItem(_LEGACY_RATE_KEY); }`
    : ``;
  const storagePersistStmt = stealthState
    ? ``
    : `try { if (typeof localStorage !== "undefined" && localStorage) localStorage.setItem(_LEGACY_RATE_KEY, JSON.stringify({ timestamps: st.timestamps, heavyTimestamps: st.heavyTimestamps })); } catch (err) { console.warn("[riskGuard] persist legacy rate state failed:", err?.message || err); }`;
  const csrfHolderExpr = stealthState ? `_getStealthStore()` : `window`;
  const csrfKeyExpr = stealthState ? `"csrfRefreshInFlight"` : `"__wxtzCsrfRefreshInFlight"`;

  const safeHeavyPrefixes = serializeSafeEvalArg([...heavyPrefixes]).replaceAll(
    DOUDIAN_ORIGIN,
    `https:\\u002f\\u002f${DOUDIAN_ORIGIN.slice("https://".length)}`,
  );
  return `
const CAPTCHA_DOM_SELECTOR = "#captcha_container, #vc_captcha_wrapper, #vc_loading, .captcha_verify_container, iframe[src*='verifycenter'], iframe[src*='bdturing'], [class*='secsdk-captcha'], [id*='secsdk-captcha']";
const CSRF_REFRESH_RE = /^6\\d{4}0902$/;
const _NET_AUTH_REDIRECT_URL_RE = ${DOUDIAN_AUTH_REDIRECT_URL_RE.toString()};
const _NET_VERIFY_REDIRECT_URL_RE = ${DOUDIAN_VERIFY_REDIRECT_URL_RE.toString()};
const _NET_LOGIN_URL_RE = ${DOUDIAN_LOGIN_URL_RE.toString()};
const _NET_CAPTCHA_HTML_RE = ${DOUDIAN_CAPTCHA_HTML_SNIPPET_RE.toString()};
const _NET_RATE_CFG = {
  maxPer10s: ${maxPer10s},
  maxPer60s: ${maxPer60s},
  maxHeavyGoodsPer60s: ${maxHeavyGoodsPer60s},
  heavyPathPrefixes: ${safeHeavyPrefixes},
};
const _NET_RATE_GUARD_MS = ${OUTBOUND_RATE_WINDOW_GUARD_MS};
const _NET_RATE_SEED = {
  timestamps: ${JSON.stringify(cleanArr(opts.initialTimestamps))},
  heavyTimestamps: ${JSON.stringify(cleanArr(opts.initialHeavyTimestamps))},
};
const _LEGACY_RATE_KEY = ${legacyRateKeyExpr};
const _STEALTH_SYM = Symbol.for(${JSON.stringify(STEALTH_PAGE_STATE_SYMBOL_KEY)});
function _getStealthStore() {
  let st = window[_STEALTH_SYM];
  if (!st || typeof st !== "object") {
    st = { rateLimiter: null, rateLimiterDelta: { timestamps: [], heavyTimestamps: [] }, flightLog: [] };
    try { Object.defineProperty(window, _STEALTH_SYM, { value: st, enumerable: false, configurable: true, writable: true }); }
    catch { window[_STEALTH_SYM] = st; }
  }
  return st;
}
const _netCallRateDelta = ${deltaInitExpr};
if (!Array.isArray(_netCallRateDelta.timestamps)) _netCallRateDelta.timestamps = [];
if (!Array.isArray(_netCallRateDelta.heavyTimestamps)) _netCallRateDelta.heavyTimestamps = [];
const SENSITIVE_QUERY_KEY_SET = new Set(${JSON.stringify([...SENSITIVE_QUERY_KEYS])});
const _originBase = () => (typeof location !== "undefined" && location.origin && location.origin !== "null" ? location.origin : ${JSON.stringify(DOUDIAN_ORIGIN)});
${RISK_CLASSIFIER_JS}

const _RT_TOKEN_RE = new RegExp("\\\\b" + "wx" + "tzrt_[A-Za-z0-9_-]{8,}\\\\b", "g");
const _PAIR_TOKEN_RE = new RegExp("\\\\b" + "wx" + "tz-pair:[A-Za-z0-9_+=/\\\\-]{12,}", "g");
function redactInPageValue(v) {
  return String(v || "")
    .replace(/\\b(Bearer)\\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(/\\beyJ[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]{4,}(?:\\.[A-Za-z0-9_-]{4,})?\\b/g, "[REDACTED_JWT]")
    .replace(_RT_TOKEN_RE, "[REDACTED_RT]")
    .replace(_PAIR_TOKEN_RE, "[REDACTED_PAIR]")
    .replace(/((?:["']?[A-Za-z0-9_-]*(?:__token|token|secret|password|passcode|cookie|authorization|csrf|xsrf|session_?id|sid_tt|sid_guard|uid_tt|ttwid|a_bogus|x-bogus|x_bogus|verifyfp|_?signature|api_?key)["']?)(?:\\s*[:=]\\s*["']?|%3[dDaA](?:%22|%27)?))((?:(?!(?:%26|%23|%20|%22|%27))[^&\\s"',;}{])+)/gi, "$1[REDACTED]")
    .replace(/(?<!\\d)((?:\\+?86[\\s-]?)?)(1[3-9]\\d)\\d{4}(\\d{4})(?!\\d)/g, "$1$2****$3");
}
function sanitizeFlightUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw, _originBase());
    const cleanPath = u.pathname.split("/").map((seg) => {
      if (!seg) return seg;
      try { return redactInPageValue(decodeURIComponent(seg)); } catch { return redactInPageValue(seg); }
    }).join("/");
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lk = String(k || "").trim().toLowerCase();
      if (SENSITIVE_QUERY_KEY_SET.has(lk) || /(?:token|secret|cookie|csrf|signature|session_?id|sid_tt|bogus|verifyfp|authorization)/.test(lk) || /(?:^|_|-)(?:passcode|phone|mobile|tel|address|receiver)(?:$|_|-)/.test(lk)) continue;
      kept.push(encodeURIComponent(k) + "=" + encodeURIComponent(redactInPageValue(v)));
    }
    return kept.length > 0 ? cleanPath + "?" + kept.join("&") : cleanPath;
  } catch { return redactInPageValue(raw.split("?", 1)[0] || ""); }
}
function isHeavyGoodsPathInPage(rawUrl) {
  let p = String(rawUrl || "");
  try { p = new URL(p, _originBase()).pathname; } catch (err) { console.warn("[riskGuard] parse path failed:", err?.message || err); }
  return _NET_RATE_CFG.heavyPathPrefixes.some((pref) => p.startsWith(pref) || p.includes(pref));
}
function _getNetFlightLog() {
  ${flightLogBody}
}
function _pushNetFlightRecord(rec) { try { const log = _getNetFlightLog(); log.push(rec); if (log.length > 60) log.splice(0, log.length - 60); } catch (err) { console.warn("[riskGuard] push flight record failed:", err?.message || err); } }

function _getNetRateState() {
  const now = Date.now();
  const win60 = 60000 + _NET_RATE_GUARD_MS;
  const filt = (a) => (Array.isArray(a) ? a.filter((t) => typeof t === "number" && Number.isFinite(t) && t >= now - win60 && t <= now) : []);
  const seedTs = filt(_NET_RATE_SEED.timestamps), seedHts = filt(_NET_RATE_SEED.heavyTimestamps);
  const holder = ${rateHolderExpr};
  const key = ${rateKeyExpr};
  if (!holder[key] || typeof holder[key] !== "object") {
    let stored = null;
    try {
      const raw = typeof localStorage !== "undefined" && localStorage ? localStorage.getItem(_LEGACY_RATE_KEY) : null;
      if (raw) { const p = JSON.parse(raw); if (p && typeof p === "object") stored = { timestamps: filt(p.timestamps), heavyTimestamps: filt(p.heavyTimestamps) }; }
      ${storagePurgeStmt}
    } catch (err) { console.warn("[riskGuard] read legacy rate state failed:", err?.message || err); }
    const mergeUnion = (a, b) => [...new Set([...(a || []), ...(b || [])])].sort((x, y) => x - y);
    const baseTs = mergeUnion(stored?.timestamps, seedTs);
    const baseHts = mergeUnion(stored?.heavyTimestamps, seedHts);
    holder[key] = { timestamps: baseTs, heavyTimestamps: baseHts, syncedMaxTs: baseTs.reduce((m, t) => (t > m ? t : m), 0) };
  } else {
    const rl = holder[key];
    if (!Array.isArray(rl.timestamps)) rl.timestamps = [];
    if (!Array.isArray(rl.heavyTimestamps)) rl.heavyTimestamps = [];
    const prev = typeof rl.syncedMaxTs === "number" ? rl.syncedMaxTs : 0;
    const nTs = seedTs.filter((t) => t > prev), nHts = seedHts.filter((t) => t > prev);
    if (nTs.length > 0) { rl.timestamps.push(...nTs); rl.timestamps.sort((a, b) => a - b); }
    if (nHts.length > 0) { rl.heavyTimestamps.push(...nHts); rl.heavyTimestamps.sort((a, b) => a - b); }
    rl.syncedMaxTs = seedTs.reduce((m, t) => (t > m ? t : m), prev);
  }
  return holder[key];
}
function _peekNetRateWaitMs(rawUrl, allowVerifyCenterRecovery = false) {
  const blockedByVc = allowVerifyCenterRecovery ? isCaptchaDomVisible() : isVerifyCenterActive();
  if (blockedByVc) return { abortedByCaptcha: true, waitMs: 0 };
  const st = _getNetRateState(), isHeavy = isHeavyGoodsPathInPage(rawUrl), now = Date.now();
  const win10 = 10000 + _NET_RATE_GUARD_MS, win60 = 60000 + _NET_RATE_GUARD_MS;
  st.timestamps = st.timestamps.filter((t) => t >= now - win60 && t <= now);
  st.heavyTimestamps = st.heavyTimestamps.filter((t) => t >= now - win60 && t <= now);
  const checks = [[st.timestamps.filter((t) => t >= now - win10), win10, _NET_RATE_CFG.maxPer10s], [st.timestamps, win60, _NET_RATE_CFG.maxPer60s]];
  if (isHeavy) checks.push([st.heavyTimestamps, win60, _NET_RATE_CFG.maxHeavyGoodsPer60s]);
  let waitMs = 0;
  for (const [arr, win, lim] of checks) if (arr.length >= lim) waitMs = Math.max(waitMs, Math.max(1, arr[arr.length - lim] + win - now + 1));
  return { abortedByCaptcha: false, waitMs };
}
async function acquireInPageRateSlot(rawUrl, allowVerifyCenterRecovery = false) {
  const st = _getNetRateState(), isHeavy = isHeavyGoodsPathInPage(rawUrl);
  const recordSlot = (now) => {
    st.timestamps.push(now); _netCallRateDelta.timestamps.push(now);
    if (isHeavy) { st.heavyTimestamps.push(now); _netCallRateDelta.heavyTimestamps.push(now); }
    st.syncedMaxTs = Math.max(st.syncedMaxTs || 0, now);
    ${storagePersistStmt}
    return { abortedByCaptcha: false };
  };
  for (let guard = 0; guard < 1200; guard++) {
    const peek = _peekNetRateWaitMs(rawUrl, allowVerifyCenterRecovery);
    if (peek.abortedByCaptcha) return { abortedByCaptcha: true };
    if (peek.waitMs <= 0) return recordSlot(Date.now());
    await new Promise((r) => setTimeout(r, Math.min(peek.waitMs, 250)));
  }
  return recordSlot(Date.now());
}
function isCaptchaDomVisible() {
  try {
    for (const el of document.querySelectorAll(CAPTCHA_DOM_SELECTOR)) {
      if (!(el instanceof HTMLElement)) return true;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number.parseFloat(st.opacity || "1") === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
    }
  } catch (err) { console.warn("[riskGuard] captcha DOM check failed:", err?.message || err); }
  return false;
}
function isVerifyCenterActive() { return window.__vc_is_render__ === true || isCaptchaDomVisible(); }
function getDoudianInitialToken() { try { return String(window.__INITIAL_USER_INFO__?.data?.token || window.__INITIAL_USER_INFO__?.token || "").trim(); } catch (err) { console.warn("[riskGuard] read initial token failed:", err?.message || err); return ""; } }
function hasTokenInInit(initObj) {
  try {
    if (!initObj || typeof initObj !== "object") return false;
    const h = initObj.headers;
    if (h) {
      if (typeof Headers !== "undefined" && h instanceof Headers) { if (h.get("__token") || h.get("x-__token")) return true; }
      else if (typeof h === "object") { for (const [k, v] of Object.entries(h)) if (/^(?:x-)?__token$/i.test(k) && String(v || "").trim()) return true; }
    }
    if (typeof initObj.body === "string" && /(?:^|[?&])__token=|["']__token["']\\s*:/.test(initObj.body)) return true;
  } catch (err) { console.warn("[riskGuard] inspect init token failed:", err?.message || err); }
  return false;
}
function withDoudianToken(rawUrl, token) {
  const enc = encodeURIComponent(token);
  if (/[?&]__token=/.test(rawUrl)) return rawUrl.replace(/([?&]__token=)[^&#]*/, "$1" + enc);
  const hi = rawUrl.indexOf("#"), base = hi >= 0 ? rawUrl.slice(0, hi) : rawUrl;
  return base + (base.includes("?") ? "&" : "?") + "__token=" + enc + (hi >= 0 ? rawUrl.slice(hi) : "");
}
function replaceTokenInInit(initObj, token) {
  if (!initObj || typeof initObj !== "object") return initObj;
  const next = { ...initObj };
  try {
    if (initObj.headers) {
      if (typeof Headers !== "undefined" && initObj.headers instanceof Headers) {
        const h = new Headers(initObj.headers);
        if (h.has("__token")) h.set("__token", token);
        if (h.has("x-__token")) h.set("x-__token", token);
        next.headers = h;
      } else if (typeof initObj.headers === "object") {
        const h = { ...initObj.headers };
        for (const k of Object.keys(h)) if (/^(?:x-)?__token$/i.test(k)) h[k] = token;
        next.headers = h;
      }
    }
    if (typeof initObj.body === "string") {
      if (/(?:^|&)__token=/.test(initObj.body)) next.body = initObj.body.replace(/((?:^|&)__token=)[^&]*/, "$1" + encodeURIComponent(token));
      else if (/["']__token["']\\s*:/.test(initObj.body)) {
        try { const p = JSON.parse(initObj.body); if (p && typeof p === "object" && "__token" in p) { p.__token = token; next.body = JSON.stringify(p); } } catch (err) { console.warn("[riskGuard] replace JSON body token failed:", err?.message || err); }
      }
    }
  } catch (err) { console.warn("[riskGuard] replace init token failed:", err?.message || err); }
  return next;
}
async function runWithVerifySentinel(timeoutMs, work, vcCheckFn = isVerifyCenterActive) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  let settled = false, timer = null;
  const stop = () => { if (timer !== null) { window.clearInterval(timer); timer = null; } };
  const sentinel = new Promise((resolve) => {
    const started = Date.now();
    timer = window.setInterval(() => {
      if (settled) { stop(); return; }
      if (vcCheckFn()) { settled = true; stop(); resolve({ _sentinel: "captcha" }); }
      else if (Date.now() - started >= timeoutMs) { settled = true; stop(); try { ctrl?.abort(); } catch (err) { console.warn("[riskGuard] abort timed out fetch failed:", err?.message || err); } resolve({ _sentinel: "timeout" }); }
    }, Math.min(100, Math.max(15, Math.floor(timeoutMs / 2) || 15)));
  });
  const runner = (async () => {
    try { return await work(ctrl, () => settled, () => { settled = true; stop(); }); }
    catch (err) { if (settled) return null; settled = true; stop(); return { _error: err }; }
  })();
  const out = await Promise.race([runner, sentinel]);
  stop();
  return out;
}
async function safeFetchJson(url, init = {}, timeoutMs = 15000, _csrfRetried = false, _allowLoginPage = false) {
  let reqUrl = String(url || "");
  if (!_csrfRetried && !/[?&]__token=/.test(reqUrl) && !hasTokenInInit(init)) {
    const t = getDoudianInitialToken();
    if (t) reqUrl = withDoudianToken(reqUrl, t);
  }
  const reqMethod = String((init && typeof init === "object" && init.method) || "GET").toUpperCase();
  const safeReqPath = sanitizeFlightUrl(reqUrl);
  let reqStartedAt = Date.now();
  const fail = (extra) => ({ ok: false, status: 0, body: null, captchaDetected: false, authRedirected: false, ...extra });
  const finalize = (resObj) => {
    const r = resObj || fail({ captchaDetected: isVerifyCenterActive(), reason: "unknown" });
    let bizCode = "";
    try {
      if (r.body && typeof r.body === "object" && !Array.isArray(r.body)) {
        const codes = extractDoudianBizCodes(r.body);
        bizCode = codes.find((c) => c !== "0") ?? codes[0] ?? "";
      }
    } catch (err) { console.warn("[riskGuard] extract bizCode failed:", err?.message || err); }
    _pushNetFlightRecord({
      ts: Date.now(), method: reqMethod, path: safeReqPath, status: Number(r.status || 0),
      durationMs: Math.max(0, Date.now() - reqStartedAt), ...(bizCode ? { bizCode } : {}),
      riskKind: r.captchaDetected ? "captcha" : r.authRedirected ? "auth_expired" : "ok",
      ...(r.verifyType ? { verifyType: String(r.verifyType) } : {}),
    });
    return (r.captchaDetected || r.authRedirected)
      ? { ...r, pageUrl: sanitizeFlightUrl(String(location.href || "")), triggerPath: safeReqPath, flightLog: _getNetFlightLog().slice(-60) } : r;
  };
  const onVerifyCenterPage = _NET_VERIFY_REDIRECT_URL_RE.test(String(location.href || ""));
  const allowVerifyCenterRecovery = Boolean(_allowLoginPage && onVerifyCenterPage && !isCaptchaDomVisible());
  const isVcBlockedNow = () => (allowVerifyCenterRecovery ? isCaptchaDomVisible() : isVerifyCenterActive());
  if (!_allowLoginPage && onVerifyCenterPage) return finalize(fail({ captchaDetected: true, reason: "verify_center_page", verifyType: "verify_center" }));
  if (!_allowLoginPage && _NET_AUTH_REDIRECT_URL_RE.test(String(location.href || ""))) return finalize(fail({ authRedirected: true, reason: "auth_login_page" }));
  if (isVcBlockedNow()) return finalize(fail({ captchaDetected: true, reason: "vc_is_render_preflight", verifyType: "captcha" }));
  const rateSlot = await acquireInPageRateSlot(reqUrl, allowVerifyCenterRecovery);
  if (rateSlot.abortedByCaptcha) return finalize(fail({ captchaDetected: true, reason: "vc_is_render_during_rate_wait", verifyType: "captcha" }));
  reqStartedAt = Date.now();

  const winner = await runWithVerifySentinel(timeoutMs, async (ctrl, isSettled, settle) => {
    const fetchInit = { credentials: "include", ...(init && typeof init === "object" ? init : {}), ...(ctrl && !(init && init.signal) ? { signal: ctrl.signal } : {}) };
    const resp = await window.fetch(reqUrl, fetchInit);
    if (isSettled()) return null;
    const vh = resp.headers.get("bdturing-verify") || resp.headers.get("x-vc-bdturing-parameters") || null;
    const hr = classifyInPageRisk(resp.status, vh, null, isVcBlockedNow());
    if (hr.kind === "captcha" || (resp.redirected && _NET_VERIFY_REDIRECT_URL_RE.test(String(resp.url || "")))) {
      settle();
      return fail({ status: resp.status, captchaDetected: true, reason: hr.kind === "captcha" ? hr.reason : "verify_center_redirected", verifyType: hr.kind === "captcha" ? hr.verifyType : "verify_center" });
    }
    if (hr.kind === "auth_expired" || (resp.redirected && _NET_AUTH_REDIRECT_URL_RE.test(String(resp.url || "")))) {
      settle();
      return fail({ status: resp.status, authRedirected: true, reason: hr.reason || "auth_redirected" });
    }
    if (resp.status !== 200) { settle(); return fail({ status: resp.status, reason: "http_" + resp.status }); }
    const rawText = await resp.text();
    if (isSettled()) return null;
    let body = null;
    try { body = JSON.parse(rawText); } catch {
      settle();
      const head = rawText.slice(0, 1500);
      if (_NET_CAPTCHA_HTML_RE.test(head)) {
        return fail({ status: resp.status, captchaDetected: true, reason: "captcha_html_response", verifyType: "captcha" });
      }
      const isLoginHtml = /<html|<!doctype/i.test(rawText.slice(0, 200)) && _NET_LOGIN_URL_RE.test(head);
      return fail({ status: resp.status, authRedirected: isLoginHtml, reason: isLoginHtml ? "auth_html_response" : "invalid_json" });
    }
    const br = classifyInPageRisk(resp.status, vh, body, isVcBlockedNow());
    if (br.kind === "captcha") { settle(); return fail({ status: resp.status, body, captchaDetected: true, reason: br.reason, verifyType: br.verifyType }); }
    if (br.kind === "auth_expired") { settle(); return fail({ status: resp.status, body, authRedirected: true, reason: br.reason }); }
    const csrfCodes = extractDoudianBizCodes(body);
    if (!_csrfRetried && csrfCodes.some((cs) => cs === "10010" || CSRF_REFRESH_RE.test(cs))) {
      try {
        if (isVcBlockedNow()) { settle(); return fail({ status: resp.status, body, captchaDetected: true, reason: "vc_is_render_before_csrf_refresh", verifyType: "captcha" }); }
        const _csrfHolder = ${csrfHolderExpr};
        const _csrfKey = ${csrfKeyExpr};
        if (!_csrfHolder[_csrfKey]) {
          _csrfHolder[_csrfKey] = (async () => {
            try {
              if ((await acquireInPageRateSlot("/common/index/index", allowVerifyCenterRecovery)).abortedByCaptcha) {
                return { token: "", captchaDetected: true, reason: "vc_is_render_during_csrf_rate_wait", verifyType: "captcha" };
              }
              const csrfResp = await window.fetch("/common/index/index?_lib=" + Date.now() + "&appid=1", {
                credentials: "include",
                ...(ctrl ? { signal: ctrl.signal } : {}),
              });
              const csrfVh = csrfResp.headers.get("bdturing-verify") || csrfResp.headers.get("x-vc-bdturing-parameters") || null;
              const csrfHr = classifyInPageRisk(csrfResp.status, csrfVh, null, isVcBlockedNow());
              if (csrfHr.kind === "captcha" || (csrfResp.redirected && _NET_VERIFY_REDIRECT_URL_RE.test(String(csrfResp.url || "")))) {
                return { token: "", status: csrfResp.status, captchaDetected: true, reason: csrfHr.kind === "captcha" ? csrfHr.reason : "verify_center_redirected", verifyType: csrfHr.kind === "captcha" ? csrfHr.verifyType : "verify_center" };
              }
              if (csrfHr.kind === "auth_expired" || (csrfResp.redirected && _NET_AUTH_REDIRECT_URL_RE.test(String(csrfResp.url || "")))) {
                return { token: "", status: csrfResp.status, authRedirected: true, reason: csrfHr.reason || "auth_redirected" };
              }
              if (csrfResp.status !== 200) return { token: "", status: csrfResp.status, reason: "csrf_http_" + csrfResp.status };
              const csrfText = await csrfResp.text();
              let j = null;
              try { j = JSON.parse(csrfText); } catch {
                const head = csrfText.slice(0, 1500);
                if (_NET_CAPTCHA_HTML_RE.test(head)) {
                  return { token: "", status: csrfResp.status, captchaDetected: true, reason: "captcha_html_response", verifyType: "captcha" };
                }
                const isLoginHtml = /<html|<!doctype/i.test(csrfText.slice(0, 200)) && _NET_LOGIN_URL_RE.test(head);
                if (isLoginHtml) return { token: "", status: csrfResp.status, authRedirected: true, reason: "auth_html_response" };
                return { token: "", status: csrfResp.status };
              }
              const csrfBr = classifyInPageRisk(csrfResp.status, csrfVh, j, isVcBlockedNow());
              if (csrfBr.kind === "captcha") return { token: "", status: csrfResp.status, captchaDetected: true, reason: csrfBr.reason, verifyType: csrfBr.verifyType };
              if (csrfBr.kind === "auth_expired") return { token: "", status: csrfResp.status, authRedirected: true, reason: csrfBr.reason };
              const tok = String(j?.data?.token || "").trim();
              if (tok) try {
                if (!window.__INITIAL_USER_INFO__ || typeof window.__INITIAL_USER_INFO__ !== "object") window.__INITIAL_USER_INFO__ = { data: { token: tok } };
                else if (!window.__INITIAL_USER_INFO__.data || typeof window.__INITIAL_USER_INFO__.data !== "object") window.__INITIAL_USER_INFO__.data = { token: tok };
                else window.__INITIAL_USER_INFO__.data.token = tok;
              } catch (err) { console.warn("[riskGuard] cache refreshed token failed:", err?.message || err); }
              return { token: tok, status: csrfResp.status };
            } catch (err) { return { token: "", error: err }; } finally { _csrfHolder[_csrfKey] = null; }
          })();
        }
        const csrfOut = await _csrfHolder[_csrfKey];
        if (isSettled()) return null;
        if (isVcBlockedNow()) { settle(); return fail({ status: resp.status, body, captchaDetected: true, reason: "vc_is_render_after_csrf_refresh", verifyType: "captcha" }); }
        if (csrfOut?.captchaDetected) { settle(); return fail({ status: csrfOut.status || resp.status, body, captchaDetected: true, reason: csrfOut.reason, verifyType: csrfOut.verifyType }); }
        if (csrfOut?.authRedirected) { settle(); return fail({ status: csrfOut.status || resp.status, body, authRedirected: true, reason: csrfOut.reason }); }
        const freshToken = String(csrfOut?.token || "").trim();
        if (freshToken) {
          const remainingMs = timeoutMs - (Date.now() - reqStartedAt);
          if (remainingMs <= 0) { settle(); return fail({ reason: "fetch_timeout" }); }
          settle();
          return { __alreadyFinalized: true, result: await safeFetchJson(withDoudianToken(reqUrl, freshToken), replaceTokenInInit(init, freshToken), remainingMs, true, _allowLoginPage) };
        }
      } catch (err) { console.warn("[riskGuard] csrf refresh failed:", err?.message || err); }
    }
    settle();
    return { ok: true, status: resp.status, body, captchaDetected: false, authRedirected: false };
  }, isVcBlockedNow);
  if (winner?.__alreadyFinalized) return winner.result;
  if (winner?._sentinel === "captcha") return finalize(fail({ captchaDetected: true, reason: "vc_is_render_intercepted", verifyType: "captcha" }));
  if (winner?._sentinel === "timeout") return finalize(fail({ reason: "fetch_timeout" }));
  if (winner?._error) {
    if (isVcBlockedNow()) return finalize(fail({ captchaDetected: true, reason: "vc_is_render_on_error", verifyType: "captcha" }));
    return finalize(fail({ reason: "fetch_error:" + (winner._error?.message ? String(winner._error.message).slice(0, 80) : "unknown") }));
  }
  return finalize(winner);
}
`;
}
