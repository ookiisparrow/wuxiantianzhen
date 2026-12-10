export type DoudianApiRiskKind = "ok" | "captcha" | "auth_expired";

export interface DoudianApiRiskClassification {
  kind: DoudianApiRiskKind;
  reason?: string;
  verifyType?: string;
}

export interface DoudianApiRiskInput {
  status?: number;
  verifyHeader?: string | null;
  body?: unknown;
  vcIsRender?: boolean;
}

const AUTH_EXPIRED_CODES = new Set(["10005", "10008", "401", "80200", "80302"]);
const AUTH_EXPIRED_CODE_RE = /^6\d{4}0901$/;
const CAPTCHA_BIZ_CODES = new Set(["400012"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseVerifyHeaderType(rawHeader: string): string {
  const trimmed = rawHeader.trim();
  if (!trimmed) return "bdturing_header";
  const tryJson = (text: string): string | undefined => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const sub = String(parsed.subtype ?? parsed.verify_type ?? parsed.type ?? "").trim();
        if (sub) return sub;
      }
    } catch {
      // ignore non-JSON header
    }
    return undefined;
  };
  const direct = tryJson(trimmed);
  if (direct) return direct;
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    const fromB64 = tryJson(decoded);
    if (fromB64) return fromB64;
  } catch {
    // ignore invalid base64
  }
  return "bdturing_header";
}

function extractBizCodeString(rec: Record<string, unknown>): string {
  const raw = rec.code ?? rec.err_no ?? rec.errno ?? rec.st ?? rec.status_code;
  if (raw === undefined || raw === null) return "";
  return String(raw).trim();
}

/**
 * Pure Node classifier for Doudian API HTTP responses, VerifyCenter headers, and in-band JSON risk/auth challenges.
 * Fail-closed: never attempts to retry or bypass any risk/auth gate.
 */
export function classifyDoudianApiRisk(input: DoudianApiRiskInput): DoudianApiRiskClassification {
  if (input.vcIsRender === true) {
    return {
      kind: "captcha",
      reason: "vc_is_render",
      verifyType: "captcha",
    };
  }

  const headerVal = typeof input.verifyHeader === "string" ? input.verifyHeader.trim() : "";
  if (headerVal) {
    return {
      kind: "captcha",
      reason: "bdturing_verify_header",
      verifyType: parseVerifyHeaderType(headerVal),
    };
  }

  const status = input.status;
  if (typeof status === "number" && Number.isFinite(status)) {
    if (status === 401) {
      return { kind: "auth_expired", reason: "http_401" };
    }
    if (status === 403 || status === 429) {
      return {
        kind: "captcha",
        reason: `http_${status}`,
        verifyType: status === 429 ? "rate_limit" : "block",
      };
    }
  }

  if (isRecord(input.body)) {
    const rec = input.body;
    const data = isRecord(rec.data) ? rec.data : undefined;

    if (rec.login_code === 1 || String(rec.login_code ?? "").trim() === "1") {
      return { kind: "auth_expired", reason: "login_code_1" };
    }

    const codeStr = extractBizCodeString(rec);
    if (codeStr && (AUTH_EXPIRED_CODES.has(codeStr) || AUTH_EXPIRED_CODE_RE.test(codeStr))) {
      return { kind: "auth_expired", reason: `biz_code_${codeStr}` };
    }
    if (codeStr && CAPTCHA_BIZ_CODES.has(codeStr)) {
      return { kind: "captcha", reason: `biz_code_${codeStr}`, verifyType: "verify_center" };
    }

    const rawVerifyType = String(data?.verify_type ?? rec.verify_type ?? "").trim();
    if (rawVerifyType && rawVerifyType !== "0") {
      return {
        kind: "captcha",
        reason: `verify_type_${rawVerifyType}`,
        verifyType: rawVerifyType,
      };
    }

    if (rec.verify_data || data?.verify_data) {
      const vd = isRecord(data?.verify_data)
        ? data.verify_data
        : isRecord(rec.verify_data)
          ? rec.verify_data
          : undefined;
      const vt = String(vd?.subtype ?? vd?.type ?? "verify_data").trim() || "verify_data";
      return { kind: "captcha", reason: "verify_data", verifyType: vt };
    }

    if (rec.verify_center || data?.verify_center) {
      return { kind: "captcha", reason: "verify_center", verifyType: "verify_center" };
    }

    if (rec.need_verify === true || data?.need_verify === true) {
      return { kind: "captcha", reason: "need_verify", verifyType: "verify_center" };
    }

    const decision = String(data?.decision ?? rec.decision ?? "").trim();
    if (decision && decision.toUpperCase() !== "PASS") {
      return {
        kind: "captcha",
        reason: `decision_${decision}`,
        verifyType: decision,
      };
    }
  }

  return { kind: "ok" };
}

export interface InPageRiskFetchOptions {
  maxPer10s?: number;
  maxPer60s?: number;
  maxHeavyGoodsPer60s?: number;
  heavyPathPrefixes?: readonly string[];
  initialTimestamps?: readonly number[];
  initialHeavyTimestamps?: readonly number[];
}

const DEFAULT_IN_PAGE_HEAVY_PREFIXES = [
  "/product/tproduct/previewOnline",
  "/product/tproduct/updateStock",
  "/product/tproduct/create",
] as const;

/**
 * Returns a self-contained in-page JS helper defining `safeFetchJson(url, init, timeoutMs = 15000)`.
 *
 * Key invariants proven from Doudian bundles:
 * - Always calls `window.fetch(String(url), init)` with a string URL (never `new Request(...)`) so `TTGCaptcha` `Ts`
 *   and `bdms` inject `verifyFp`/`fp`/`msToken`/`a_bogus` and `secsdk.csrf` injects `x-secsdk-csrf-token` on POST.
 * - Enforces a persistent in-page sliding-window rate limiter (`window.__wxtzRateLimiter`) across 10s, 60s, and
 *   heavy-goods 60s windows before calling `window.fetch`, aborting wait immediately if VerifyCenter activates.
 * - Records every fetch into a 60-entry sanitized flight recorder (`window.__wxtzFlightLog`) and attaches
 *   `pageUrl`, `triggerPath`, and `flightLog` whenever `captchaDetected` or `authRedirected` triggers.
 * - Polls `window.__vc_is_render__ || isCaptchaDomVisible()` every 100ms while `fetch()` is pending so if
 *   `TTGCaptcha` suspends the Promise while rendering a slider, we detect it in <150ms and return immediately
 *   WITHOUT aborting or navigating, leaving the modal intact on screen for the human operator.
 */
export function buildInPageRiskFetchSnippet(opts: InPageRiskFetchOptions = {}): string {
  const maxPer10s =
    typeof opts.maxPer10s === "number" && Number.isFinite(opts.maxPer10s) && opts.maxPer10s > 0
      ? Math.floor(opts.maxPer10s)
      : 6;
  const maxPer60s =
    typeof opts.maxPer60s === "number" && Number.isFinite(opts.maxPer60s) && opts.maxPer60s > 0
      ? Math.floor(opts.maxPer60s)
      : 25;
  const maxHeavyGoodsPer60s =
    typeof opts.maxHeavyGoodsPer60s === "number" && Number.isFinite(opts.maxHeavyGoodsPer60s) && opts.maxHeavyGoodsPer60s > 0
      ? Math.floor(opts.maxHeavyGoodsPer60s)
      : 4;
  const heavyPrefixes = opts.heavyPathPrefixes ?? DEFAULT_IN_PAGE_HEAVY_PREFIXES;
  const initialTimestamps = Array.isArray(opts.initialTimestamps)
    ? opts.initialTimestamps.filter((t) => typeof t === "number" && Number.isFinite(t) && t > 0)
    : [];
  const initialHeavyTimestamps = Array.isArray(opts.initialHeavyTimestamps)
    ? opts.initialHeavyTimestamps.filter((t) => typeof t === "number" && Number.isFinite(t) && t > 0)
    : [];

  return `
const CAPTCHA_DOM_SELECTOR = "#captcha_container, #vc_captcha_wrapper, #vc_loading, .captcha_verify_container, iframe[src*='verifycenter']";
const AUTH_CODE_SET = new Set(["10005", "10008", "401", "80200", "80302"]);
const AUTH_CODE_RE = /^6\\d{4}0901$/;
const CSRF_REFRESH_RE = /^6\\d{4}0902$/;
const WXTZ_RATE_CFG = {
  maxPer10s: ${maxPer10s},
  maxPer60s: ${maxPer60s},
  maxHeavyGoodsPer60s: ${maxHeavyGoodsPer60s},
  heavyPathPrefixes: ${JSON.stringify([...heavyPrefixes])},
};
const WXTZ_RATE_SEED = {
  timestamps: ${JSON.stringify(initialTimestamps)},
  heavyTimestamps: ${JSON.stringify(initialHeavyTimestamps)},
};
const WXTZ_RATE_STORAGE_KEY = "__wxtz_rate_limiter_v1";
const _wxtzCallRateDelta = { timestamps: [], heavyTimestamps: [] };
window.__wxtzRateLimiterDelta = _wxtzCallRateDelta;
const SENSITIVE_QUERY_KEY_SET = new Set([
  "__token", "mstoken", "verifyfp", "fp", "cookie", "token", "authorization",
  "passcode", "phone", "mobile", "tel", "post_tel", "address", "receiver", "secret", "a_bogus",
  "x-bogus", "x_bogus", "access_token", "refresh_token", "admintoken",
  "search_receiver", "receiver_address", "_signature", "signature", "sessionid",
  "session_id", "sid_tt", "sid_guard", "uid_tt", "ttwid", "csrftoken", "csrf_token",
  "passport_csrf_token", "x-secsdk-csrf-token",
]);

function redactInPageValue(v) {
  return String(v || "")
    .replace(/\\beyJ[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]{4,}(?:\\.[A-Za-z0-9_-]{4,})?\\b/g, "[REDACTED_JWT]")
    .replace(/(?<!\\d)((?:\\+?86[\\s-]?)?)(1[3-9]\\d)\\d{4}(\\d{4})(?!\\d)/g, "$1$2****$3");
}

function sanitizeFlightUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";
  try {
    const base = typeof location !== "undefined" && location.origin && location.origin !== "null"
      ? location.origin
      : "https://fxg.jinritemai.com";
    const u = new URL(raw, base);
    const cleanPathname = u.pathname
      .split("/")
      .map((seg) => {
        if (!seg) return seg;
        try { return redactInPageValue(decodeURIComponent(seg)); } catch { return redactInPageValue(seg); }
      })
      .join("/");
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lk = String(k || "").trim().toLowerCase();
      if (
        SENSITIVE_QUERY_KEY_SET.has(lk) ||
        /(?:token|secret|cookie|csrf|signature|session_?id|sid_tt|bogus|verifyfp|authorization)/.test(lk) ||
        /(?:^|_|-)(?:passcode|phone|mobile|tel|address|receiver)(?:$|_|-)/.test(lk)
      ) {
        continue;
      }
      const cleanV = redactInPageValue(v);
      kept.push(encodeURIComponent(k) + "=" + encodeURIComponent(cleanV));
    }
    return kept.length > 0 ? cleanPathname + "?" + kept.join("&") : cleanPathname;
  } catch {
    return redactInPageValue(raw.split("?", 1)[0] || "");
  }
}

function isHeavyGoodsPathInPage(rawUrl) {
  try {
    const base = typeof location !== "undefined" && location.origin && location.origin !== "null"
      ? location.origin
      : "https://fxg.jinritemai.com";
    const p = new URL(String(rawUrl || ""), base).pathname;
    return WXTZ_RATE_CFG.heavyPathPrefixes.some((pref) => p.startsWith(pref) || p.includes(pref));
  } catch {
    const s = String(rawUrl || "");
    return WXTZ_RATE_CFG.heavyPathPrefixes.some((pref) => s.includes(pref));
  }
}

function getWxtzFlightLog() {
  if (!Array.isArray(window.__wxtzFlightLog)) {
    window.__wxtzFlightLog = [];
  }
  return window.__wxtzFlightLog;
}

function pushWxtzFlightRecord(rec) {
  try {
    const log = getWxtzFlightLog();
    log.push(rec);
    if (log.length > 60) {
      log.splice(0, log.length - 60);
    }
  } catch {}
}

function readStoredRateLimiterState(now) {
  try {
    const raw = typeof localStorage !== "undefined" && localStorage ? localStorage.getItem(WXTZ_RATE_STORAGE_KEY) : null;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const ts = Array.isArray(parsed.timestamps)
      ? parsed.timestamps.filter((t) => typeof t === "number" && Number.isFinite(t) && t > now - 60000 && t <= now)
      : [];
    const hts = Array.isArray(parsed.heavyTimestamps)
      ? parsed.heavyTimestamps.filter((t) => typeof t === "number" && Number.isFinite(t) && t > now - 60000 && t <= now)
      : [];
    return { timestamps: ts, heavyTimestamps: hts };
  } catch {
    return null;
  }
}

function persistRateLimiterState(st) {
  try {
    if (typeof localStorage !== "undefined" && localStorage) {
      localStorage.setItem(
        WXTZ_RATE_STORAGE_KEY,
        JSON.stringify({ timestamps: st.timestamps, heavyTimestamps: st.heavyTimestamps }),
      );
    }
  } catch {}
}

function getWxtzRateLimiterState() {
  const now = Date.now();
  const seedTs = Array.isArray(WXTZ_RATE_SEED.timestamps)
    ? WXTZ_RATE_SEED.timestamps.filter((t) => typeof t === "number" && Number.isFinite(t) && t > now - 60000 && t <= now)
    : [];
  const seedHts = Array.isArray(WXTZ_RATE_SEED.heavyTimestamps)
    ? WXTZ_RATE_SEED.heavyTimestamps.filter((t) => typeof t === "number" && Number.isFinite(t) && t > now - 60000 && t <= now)
    : [];
  if (!window.__wxtzRateLimiter || typeof window.__wxtzRateLimiter !== "object") {
    const stored = readStoredRateLimiterState(now);
    const baseTs = stored && stored.timestamps.length > seedTs.length ? stored.timestamps : seedTs;
    const baseHts = stored && stored.heavyTimestamps.length > seedHts.length ? stored.heavyTimestamps : seedHts;
    const maxSeed = baseTs.reduce((m, t) => (t > m ? t : m), 0);
    window.__wxtzRateLimiter = { timestamps: [...baseTs], heavyTimestamps: [...baseHts], syncedMaxTs: maxSeed };
  } else {
    if (!Array.isArray(window.__wxtzRateLimiter.timestamps)) window.__wxtzRateLimiter.timestamps = [];
    if (!Array.isArray(window.__wxtzRateLimiter.heavyTimestamps)) window.__wxtzRateLimiter.heavyTimestamps = [];
    const prevSynced = typeof window.__wxtzRateLimiter.syncedMaxTs === "number" ? window.__wxtzRateLimiter.syncedMaxTs : 0;
    const newerTs = seedTs.filter((t) => t > prevSynced);
    const newerHts = seedHts.filter((t) => t > prevSynced);
    if (newerTs.length > 0) {
      window.__wxtzRateLimiter.timestamps.push(...newerTs);
      window.__wxtzRateLimiter.timestamps.sort((a, b) => a - b);
    }
    if (newerHts.length > 0) {
      window.__wxtzRateLimiter.heavyTimestamps.push(...newerHts);
      window.__wxtzRateLimiter.heavyTimestamps.sort((a, b) => a - b);
    }
    const maxSeed = seedTs.reduce((m, t) => (t > m ? t : m), prevSynced);
    window.__wxtzRateLimiter.syncedMaxTs = maxSeed;
  }
  return window.__wxtzRateLimiter;
}

async function acquireInPageRateSlot(rawUrl) {
  const st = getWxtzRateLimiterState();
  const isHeavy = isHeavyGoodsPathInPage(rawUrl);
  for (let guard = 0; guard < 1200; guard++) {
    if (isVerifyCenterActive()) {
      return { abortedByCaptcha: true };
    }
    const now = Date.now();
    st.timestamps = st.timestamps.filter((t) => t > now - 60000 && t <= now);
    st.heavyTimestamps = st.heavyTimestamps.filter((t) => t > now - 60000 && t <= now);

    let waitMs = 0;
    const in10s = st.timestamps.filter((t) => t > now - 10000);
    if (in10s.length >= WXTZ_RATE_CFG.maxPer10s) {
      const oldest = in10s[in10s.length - WXTZ_RATE_CFG.maxPer10s];
      waitMs = Math.max(waitMs, Math.max(1, oldest + 10000 - now));
    }
    if (st.timestamps.length >= WXTZ_RATE_CFG.maxPer60s) {
      const oldest = st.timestamps[st.timestamps.length - WXTZ_RATE_CFG.maxPer60s];
      waitMs = Math.max(waitMs, Math.max(1, oldest + 60000 - now));
    }
    if (isHeavy && st.heavyTimestamps.length >= WXTZ_RATE_CFG.maxHeavyGoodsPer60s) {
      const oldest = st.heavyTimestamps[st.heavyTimestamps.length - WXTZ_RATE_CFG.maxHeavyGoodsPer60s];
      waitMs = Math.max(waitMs, Math.max(1, oldest + 60000 - now));
    }
    if (waitMs <= 0) {
      st.timestamps.push(now);
      _wxtzCallRateDelta.timestamps.push(now);
      if (isHeavy) {
        st.heavyTimestamps.push(now);
        _wxtzCallRateDelta.heavyTimestamps.push(now);
      }
      st.syncedMaxTs = Math.max(st.syncedMaxTs || 0, now);
      persistRateLimiterState(st);
      return { abortedByCaptcha: false };
    }
    await new Promise((r) => setTimeout(r, Math.min(waitMs, 250)));
  }
  const now = Date.now();
  st.timestamps.push(now);
  _wxtzCallRateDelta.timestamps.push(now);
  if (isHeavy) {
    st.heavyTimestamps.push(now);
    _wxtzCallRateDelta.heavyTimestamps.push(now);
  }
  st.syncedMaxTs = Math.max(st.syncedMaxTs || 0, now);
  persistRateLimiterState(st);
  return { abortedByCaptcha: false };
}

function isCaptchaDomVisible() {
  try {
    const nodes = document.querySelectorAll(CAPTCHA_DOM_SELECTOR);
    for (const el of nodes) {
      if (!(el instanceof HTMLElement)) return true;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number.parseFloat(st.opacity || "1") === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
    }
  } catch {}
  return false;
}

function isVerifyCenterActive() {
  return window.__vc_is_render__ === true || isCaptchaDomVisible();
}

function classifyInPageRisk(status, verifyHeader, body, vcActive) {
  if (vcActive) {
    return { kind: "captcha", reason: "vc_is_render", verifyType: "captcha" };
  }
  if (verifyHeader && String(verifyHeader).trim()) {
    return { kind: "captcha", reason: "bdturing_verify_header", verifyType: "bdturing_header" };
  }
  if (status === 401) {
    return { kind: "auth_expired", reason: "http_401" };
  }
  if (status === 403 || status === 429) {
    return { kind: "captcha", reason: "http_" + status, verifyType: status === 429 ? "rate_limit" : "block" };
  }
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const data = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : null;
    if (body.login_code === 1 || String(body.login_code ?? "").trim() === "1") {
      return { kind: "auth_expired", reason: "login_code_1" };
    }
    const rawCode = body.code ?? body.err_no ?? body.errno ?? body.st ?? body.status_code;
    const codeStr = rawCode === undefined || rawCode === null ? "" : String(rawCode).trim();
    if (codeStr && (AUTH_CODE_SET.has(codeStr) || AUTH_CODE_RE.test(codeStr))) {
      return { kind: "auth_expired", reason: "biz_code_" + codeStr };
    }
    if (codeStr === "400012") {
      return { kind: "captcha", reason: "biz_code_400012", verifyType: "verify_center" };
    }
    const rawVt = String(data?.verify_type ?? body.verify_type ?? "").trim();
    if (rawVt && rawVt !== "0") {
      return { kind: "captcha", reason: "verify_type_" + rawVt, verifyType: rawVt };
    }
    if (body.verify_data || data?.verify_data) {
      return { kind: "captcha", reason: "verify_data", verifyType: "verify_data" };
    }
    if (body.verify_center || data?.verify_center || body.need_verify === true || data?.need_verify === true) {
      return { kind: "captcha", reason: "verify_center", verifyType: "verify_center" };
    }
    const decision = String(data?.decision ?? body.decision ?? "").trim();
    if (decision && decision.toUpperCase() !== "PASS") {
      return { kind: "captcha", reason: "decision_" + decision, verifyType: decision };
    }
  }
  return { kind: "ok" };
}

function getDoudianInitialToken() {
  try {
    return String(window.__INITIAL_USER_INFO__?.data?.token || window.__INITIAL_USER_INFO__?.token || "").trim();
  } catch {
    return "";
  }
}

function hasTokenInInit(initObj) {
  try {
    if (!initObj || typeof initObj !== "object") return false;
    const hdrs = initObj.headers;
    if (hdrs) {
      if (typeof Headers !== "undefined" && hdrs instanceof Headers) {
        if (hdrs.get("__token") || hdrs.get("x-__token")) return true;
      } else if (typeof hdrs === "object") {
        for (const [k, v] of Object.entries(hdrs)) {
          if (/^(?:x-)?__token$/i.test(k) && String(v || "").trim()) return true;
        }
      }
    }
    if (typeof initObj.body === "string" && /(?:^|[?&])__token=|["']__token["']\\s*:/.test(initObj.body)) {
      return true;
    }
  } catch {}
  return false;
}

function withDoudianToken(rawUrl, token) {
  const enc = encodeURIComponent(token);
  if (/[?&]__token=/.test(rawUrl)) {
    return rawUrl.replace(/([?&]__token=)[^&#]*/, "$1" + enc);
  }
  const hashIdx = rawUrl.indexOf("#");
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
  return base + (base.includes("?") ? "&" : "?") + "__token=" + enc + hash;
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
        for (const k of Object.keys(h)) {
          if (/^(?:x-)?__token$/i.test(k)) h[k] = token;
        }
        next.headers = h;
      }
    }
    if (typeof initObj.body === "string") {
      if (/(?:^|&)__token=/.test(initObj.body)) {
        next.body = initObj.body.replace(/((?:^|&)__token=)[^&]*/, "$1" + encodeURIComponent(token));
      } else if (/["']__token["']\\s*:/.test(initObj.body)) {
        try {
          const parsedBody = JSON.parse(initObj.body);
          if (parsedBody && typeof parsedBody === "object" && "__token" in parsedBody) {
            parsedBody.__token = token;
            next.body = JSON.stringify(parsedBody);
          }
        } catch {}
      }
    }
  } catch {}
  return next;
}

async function safeFetchJson(url, init = {}, timeoutMs = 15000, _csrfRetried = false) {
  let reqUrl = String(url || "");
  if (!_csrfRetried && !/[?&]__token=/.test(reqUrl) && !hasTokenInInit(init)) {
    const initialToken = getDoudianInitialToken();
    if (initialToken) {
      reqUrl = withDoudianToken(reqUrl, initialToken);
    }
  }
  const reqMethod = String((init && typeof init === "object" && init.method) || "GET").toUpperCase();
  const safeReqPath = sanitizeFlightUrl(reqUrl);
  let reqStartedAt = Date.now();

  const finalizeResult = (resObj) => {
    const r = resObj || {
      ok: false,
      status: 0,
      body: null,
      captchaDetected: isVerifyCenterActive(),
      authRedirected: false,
      reason: "unknown",
    };
    let bizCode = "";
    try {
      if (r.body && typeof r.body === "object" && !Array.isArray(r.body)) {
        const rawCode = r.body.code ?? r.body.st ?? r.body.err_no ?? r.body.errno;
        if (rawCode !== undefined && rawCode !== null && String(rawCode).trim()) {
          bizCode = String(rawCode).trim();
        }
      }
    } catch {}
    const riskKind = r.captchaDetected ? "captcha" : r.authRedirected ? "auth_expired" : "ok";
    pushWxtzFlightRecord({
      ts: Date.now(),
      method: reqMethod,
      path: safeReqPath,
      status: Number(r.status || 0),
      durationMs: Math.max(0, Date.now() - reqStartedAt),
      ...(bizCode ? { bizCode } : {}),
      riskKind,
      ...(r.verifyType ? { verifyType: String(r.verifyType) } : {}),
    });
    if (r.captchaDetected || r.authRedirected) {
      return {
        ...r,
        pageUrl: sanitizeFlightUrl(String(location.href || "")),
        triggerPath: safeReqPath,
        flightLog: getWxtzFlightLog().slice(-60),
      };
    }
    return r;
  };

  if (/\\/login|passport|account\\.jinritemai/i.test(String(location.href || ""))) {
    return finalizeResult({
      ok: false,
      status: 0,
      body: null,
      captchaDetected: false,
      authRedirected: true,
      reason: "auth_login_page",
    });
  }
  if (isVerifyCenterActive()) {
    return finalizeResult({
      ok: false,
      status: 0,
      body: null,
      captchaDetected: true,
      authRedirected: false,
      reason: "vc_is_render_preflight",
      verifyType: "captcha",
    });
  }

  const rateSlot = await acquireInPageRateSlot(reqUrl);
  if (rateSlot.abortedByCaptcha) {
    return finalizeResult({
      ok: false,
      status: 0,
      body: null,
      captchaDetected: true,
      authRedirected: false,
      reason: "vc_is_render_during_rate_wait",
      verifyType: "captcha",
    });
  }
  reqStartedAt = Date.now();

  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const fetchInit = {
    credentials: "include",
    ...(init && typeof init === "object" ? init : {}),
    ...(ctrl && !(init && init.signal) ? { signal: ctrl.signal } : {}),
  };

  let settled = false;
  let pollTimer = null;
  const cleanup = () => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const sentinelPromise = new Promise((resolve) => {
    const startedAt = Date.now();
    pollTimer = window.setInterval(() => {
      if (settled) {
        cleanup();
        return;
      }
      if (isVerifyCenterActive()) {
        settled = true;
        cleanup();
        // Do NOT abort or reload: keep the VerifyCenter slider/modal intact for human operator
        resolve({
          ok: false,
          status: 0,
          body: null,
          captchaDetected: true,
          authRedirected: false,
          reason: "vc_is_render_intercepted",
          verifyType: "captcha",
        });
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        settled = true;
        cleanup();
        try { ctrl?.abort(); } catch {}
        resolve({
          ok: false,
          status: 0,
          body: null,
          captchaDetected: false,
          authRedirected: false,
          reason: "fetch_timeout",
        });
      }
    }, 100);
  });

  const fetchPromise = (async () => {
    try {
      const resp = await window.fetch(reqUrl, fetchInit);
      if (settled) return null;
      settled = true;
      cleanup();

      const verifyHeader =
        resp.headers.get("bdturing-verify") ||
        resp.headers.get("x-vc-bdturing-parameters") ||
        null;
      const headerRisk = classifyInPageRisk(resp.status, verifyHeader, null, isVerifyCenterActive());
      if (headerRisk.kind === "captcha") {
        return {
          ok: false,
          status: resp.status,
          body: null,
          captchaDetected: true,
          authRedirected: false,
          reason: headerRisk.reason,
          verifyType: headerRisk.verifyType,
        };
      }
      if (headerRisk.kind === "auth_expired" || (resp.redirected && /\\/login|passport|sso\\./i.test(String(resp.url || "")))) {
        return {
          ok: false,
          status: resp.status,
          body: null,
          captchaDetected: false,
          authRedirected: true,
          reason: headerRisk.reason || "auth_redirected",
        };
      }
      if (resp.status !== 200) {
        return {
          ok: false,
          status: resp.status,
          body: null,
          captchaDetected: false,
          authRedirected: false,
          reason: "http_" + resp.status,
        };
      }

      const rawText = await resp.text();
      let body = null;
      try {
        body = JSON.parse(rawText);
      } catch {
        const isLoginHtml = /<html|<!doctype/i.test(rawText.slice(0, 200)) && /login|登录|passport/i.test(rawText.slice(0, 1500));
        return {
          ok: false,
          status: resp.status,
          body: null,
          captchaDetected: false,
          authRedirected: isLoginHtml,
          reason: isLoginHtml ? "auth_html_response" : "invalid_json",
        };
      }

      const bodyRisk = classifyInPageRisk(resp.status, verifyHeader, body, isVerifyCenterActive());
      if (bodyRisk.kind === "captcha") {
        return {
          ok: false,
          status: resp.status,
          body,
          captchaDetected: true,
          authRedirected: false,
          reason: bodyRisk.reason,
          verifyType: bodyRisk.verifyType,
        };
      }
      if (bodyRisk.kind === "auth_expired") {
        return {
          ok: false,
          status: resp.status,
          body,
          captchaDetected: false,
          authRedirected: true,
          reason: bodyRisk.reason,
        };
      }

      // Auto-refresh CSRF __token once on Doudian code 10010 / 6xxxx0902 (never on risk/auth)
      const rawCode = body && typeof body === "object" ? (body.code ?? body.st ?? body.err_no ?? body.errno) : undefined;
      const codeStr = rawCode === undefined || rawCode === null ? "" : String(rawCode).trim();
      if (!_csrfRetried && (codeStr === "10010" || CSRF_REFRESH_RE.test(codeStr))) {
        try {
          if (isVerifyCenterActive()) {
            return {
              ok: false,
              status: resp.status,
              body,
              captchaDetected: true,
              authRedirected: false,
              reason: "vc_is_render_before_csrf_refresh",
              verifyType: "captcha",
            };
          }
          if (!window.__wxtzCsrfRefreshInFlight) {
            window.__wxtzCsrfRefreshInFlight = (async () => {
              try {
                const csrfSlot = await acquireInPageRateSlot("/common/index/index");
                if (csrfSlot.abortedByCaptcha) return "";
                const refResp = await window.fetch("/common/index/index?_lib=" + Date.now() + "&appid=1", { credentials: "include" });
                const refJson = await refResp.json().catch(() => null);
                const tok = String(refJson?.data?.token || "").trim();
                if (tok) {
                  try {
                    if (!window.__INITIAL_USER_INFO__ || typeof window.__INITIAL_USER_INFO__ !== "object") {
                      window.__INITIAL_USER_INFO__ = { data: { token: tok } };
                    } else if (!window.__INITIAL_USER_INFO__.data || typeof window.__INITIAL_USER_INFO__.data !== "object") {
                      window.__INITIAL_USER_INFO__.data = { token: tok };
                    } else {
                      window.__INITIAL_USER_INFO__.data.token = tok;
                    }
                  } catch {}
                }
                return tok;
              } catch {
                return "";
              } finally {
                window.__wxtzCsrfRefreshInFlight = null;
              }
            })();
          }
          const freshToken = await window.__wxtzCsrfRefreshInFlight;
          if (isVerifyCenterActive()) {
            return {
              ok: false,
              status: resp.status,
              body,
              captchaDetected: true,
              authRedirected: false,
              reason: "vc_is_render_after_csrf_refresh",
              verifyType: "captcha",
            };
          }
          if (freshToken) {
            const nextUrl = withDoudianToken(reqUrl, freshToken);
            const nextInit = replaceTokenInInit(init, freshToken);
            return { __alreadyFinalized: true, result: await safeFetchJson(nextUrl, nextInit, timeoutMs, true) };
          }
        } catch {}
      }

      return {
        ok: true,
        status: resp.status,
        body,
        captchaDetected: false,
        authRedirected: false,
      };
    } catch (err) {
      if (settled) return null;
      settled = true;
      cleanup();
      if (isVerifyCenterActive()) {
        return {
          ok: false,
          status: 0,
          body: null,
          captchaDetected: true,
          authRedirected: false,
          reason: "vc_is_render_on_error",
          verifyType: "captcha",
        };
      }
      return {
        ok: false,
        status: 0,
        body: null,
        captchaDetected: false,
        authRedirected: false,
        reason: "fetch_error:" + (err && err.message ? String(err.message).slice(0, 80) : "unknown"),
      };
    }
  })();

  const winner = await Promise.race([fetchPromise, sentinelPromise]);
  cleanup();
  if (winner && winner.__alreadyFinalized) {
    return winner.result;
  }
  return finalizeResult(winner);
}
`;
}
