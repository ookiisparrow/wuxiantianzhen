import {
  DOUDIAN_AUTH_REDIRECT_URL_RE,
  DOUDIAN_CLOCK_SKEW_HEADROOM_SEC,
  DOUDIAN_VERIFY_REDIRECT_URL_RE,
} from "../rules/doudianRiskRules.ts";
import { SHARED_DOUDIAN_RULES_JS } from "./sharedRulesSnippet.ts";

export const DOM_HELPERS_JS = `${SHARED_DOUDIAN_RULES_JS}
const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (pred, timeoutMs = 2500, pollMs = 60) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await sleepIn(pollMs);
  }
  return pred();
};
const isVis = (el) => {
  if (!el || typeof el.getBoundingClientRect !== "function") return false;
  if (el instanceof HTMLElement) {
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number.parseFloat(s.opacity || "1") === 0) return false;
  }
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
const norm = (el, compact = false) => (el?.textContent ?? "").replace(/\\s+/g, compact ? "" : " ").trim();
const isDisabled = (el) =>
  Boolean(el?.disabled || el?.getAttribute?.("aria-disabled") === "true" || /(?:^|[-_\\s])disabled(?:$|[-_\\s])/i.test(String(el?.className || "")));
const setNative = (el, val, blur = false) => {
  if (!el) return false;
  const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  el.focus?.();
  if (setter) setter.call(el, String(val));
  else el.value = String(val);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  if (blur) el.dispatchEvent(new Event("blur", { bubbles: true }));
  return true;
};
const findBtn = (patterns, scope = document) => {
  for (const b of scope.querySelectorAll("button, [role='button']")) {
    if (isVis(b) && !isDisabled(b) && patterns.some((re) => re.test(norm(b, true)))) return b;
  }
  return null;
};
const findDrawer = (sel) =>
  [...document.querySelectorAll(sel || ".aurora-drawer-section, [class*='drawer-content'], [class*='drawer-wrapper'], [role='dialog']")]
    .filter((el) => isVis(el) && /发货地址|发货物流商|预估总报价|寄件并发货|立即下单/.test(el.textContent || ""))
    .sort((a, b) => (b.textContent?.length || 0) - (a.textContent?.length || 0))[0] || null;
const findOrderInput = (loc) =>
  document.querySelector(loc?.orderIdInput || "#order_id") ||
  document.querySelector(loc?.orderSearchTextarea || "input[placeholder*='单号']");
const findTab = (re) =>
  [...document.querySelectorAll("[role='tab'], [class*='-tabs-tab'], button")].find((el) => isVis(el) && re.test(norm(el, true)));
const ensurePendingTab = (clickIfInactive = true) => {
  const tab = findTab(/^待寄件/);
  if (!tab) return false;
  const active = tab.getAttribute("aria-selected") === "true" ||
    /active|selected/i.test(String(tab.className || "") + " " + String(tab.parentElement?.className || ""));
  if (!active && clickIfInactive) { tab.click(); return true; }
  return false;
};
const extractIds = (txt) => [...new Set([...String(txt || "").matchAll(/(?<!\\d)\\d{18,22}(?!\\d)/g)].map((m) => m[0]))];
const matchSkuExact = (txt, code) => {
  const clean = String(code || "").trim().toUpperCase();
  if (!clean) return false;
  const esc = clean.replace(/[.*+?^$\{}()|[\\]\\\\]/g, "\\\\$&");
  return new RegExp("(?<![A-Z0-9_-])" + esc + "(?![A-Z0-9_-])").test(String(txt || "").toUpperCase());
};
const normCarrier = (raw, fallbackRaw = false) =>
  globalThis[Symbol.for("app.rules.v1")].matchKnownCarrierCode(raw) || (fallbackRaw ? String(raw || "").trim().toLowerCase() : "");
const pickBestCarrier = (items, inp, fallbackRaw = false) => {
  const blocked = new Set([...(inp.blockedCarriers || []), ...(inp.excludedCarriers || [])].map((c) => normCarrier(c, fallbackRaw)).filter(Boolean));
  const desired = [...(inp.preferJdUrgentRelay ? ["jd"] : []), normCarrier(inp.primaryCarrier, fallbackRaw), normCarrier(inp.fallbackCarrier, fallbackRaw)].filter(Boolean);
  const allowed = items.filter((c) => c.code && !blocked.has(c.code));
  const fallbackAllowlist = new Set(globalThis[Symbol.for("app.rules.v1")]?.DOUDIAN_FALLBACK_CARRIER_ALLOWLIST || ["yunda", "zhongtong", "jtexpress", "yuantong", "shentong", "jd"]);
  const maxFen = Number(inp.maxFreightFen);
  const hasMax = Number.isFinite(maxFen) && maxFen > 0;
  const parentMap = inp.parentOrderIdByTarget && typeof inp.parentOrderIdByTarget === "object" ? inp.parentOrderIdByTarget : null;
  const physicalParents = new Set(
    (Array.isArray(inp.targetOrderIds) ? inp.targetOrderIds : [])
      .map((id) => {
        const clean = String(id || "").trim();
        return (parentMap && parentMap[clean] ? String(parentMap[clean]).trim() : "") || clean.replace(/_\\d+$/, "");
      })
      .filter(Boolean),
  );
  const pkgCount = Math.max(1, physicalParents.size || (Array.isArray(inp.targetOrderIds) ? inp.targetOrderIds.length : 1));
  const fitsBudget = (c) => {
    if (!hasMax) return true;
    const effMax = inp.preferJdUrgentRelay && c.code === "jd" ? Math.max(maxFen, 950) : maxFen;
    const rawInfos = Array.isArray(c.priceInfos) ? c.priceInfos : [];
    if (rawInfos.length > 0) {
      const perPkg = rawInfos.map((pi) => Math.round(Number(pi?.logistics_cost ?? 0) + Number(pi?.insured_cost ?? 0)));
      if (perPkg.length < pkgCount || perPkg.some((p) => !Number.isFinite(p) || p <= 0 || p > effMax)) return false;
    }
    return Number.isFinite(c.priceFen) && c.priceFen > 0 && c.priceFen <= effMax * pkgCount;
  };
  const desiredMatched = desired.filter((w) => !blocked.has(w)).map((w) => allowed.find((c) => c.code === w)).filter(Boolean);
  const fallbackAllowed = allowed.filter((c) => fallbackAllowlist.has(c.code));
  const sortedAllowed = [...fallbackAllowed].sort((a, b) => a.priceFen - b.priceFen);
  return desiredMatched.find(fitsBudget)
    || sortedAllowed.find(fitsBudget)
    || desiredMatched[0]
    || sortedAllowed[0]
    || null;
};
const isVcDomActive = () =>
  window.__vc_is_render__ === true ||
  [...document.querySelectorAll("#captcha_container, #vc_captcha_wrapper, #vc_loading, .captcha_verify_container, iframe[src*='verifycenter'], iframe[src*='bdturing'], [class*='secsdk-captcha'], [id*='secsdk-captcha']")].some(
    (el) => !(el instanceof HTMLElement) || isVis(el),
  );
const checkPageRiskDom = () => {
  const href = String(location?.href || "");
  const isVerifyUrl = ${DOUDIAN_VERIFY_REDIRECT_URL_RE.toString()}.test(href);
  const isAuthUrl = !isVerifyUrl && ${DOUDIAN_AUTH_REDIRECT_URL_RE.toString()}.test(href);
  const hasFfaChrome = /\\/ffa\\//i.test(href) && Boolean(document.querySelector("[class*='sidebar'], [class*='header'], [class*='layout'], nav, [role='navigation']"));
  const modalNodes = [...document.querySelectorAll("[role='dialog'], [class*='modal'], [class*='login'], [class*='captcha'], [class*='verify']")].filter(isVis);
  const modalTxt = modalNodes.map((el) => (el.textContent || "").slice(0, 600)).join(" ");
  const fallbackTxt = !hasFfaChrome ? (document.body?.innerText || "").slice(0, 1500) : "";
  const scanTxt = (modalTxt + " " + fallbackTxt).trim();
  const hasCaptchaDom = isVcDomActive();
  return {
    finalUrl: href,
    authRedirected: isAuthUrl || /扫码登录|账号登录|手机号登录/.test(scanTxt),
    captchaDetected: isVerifyUrl || hasCaptchaDom || (Boolean(scanTxt) && /安全验证|滑块验证|请完成验证|人机验证/.test(scanTxt)),
  };
};
`;

export const META_PARSER_JS = `
const toSec = (v) => {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.floor(v >= 1e12 ? v / 1000 : v) : null;
  const raw = String(v).trim();
  if (!raw || raw === "-" || raw === "--") return null;
  if (/^\\d+(?:\\.\\d+)?$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n >= 1e12 ? n / 1000 : n) : null;
  }
  if (/(?:Z|[+-]\\d{2}:?\\d{2})$/i.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
  }
  const m = /^(\\d{4})[-/](\\d{1,2})[-/](\\d{1,2})(?:[T\\s]+(\\d{1,2}):(\\d{1,2})(?::(\\d{1,2}))?)?$/.exec(raw);
  if (!m) return null;
  const mo = Number.parseInt(m[2], 10), day = Number.parseInt(m[3], 10);
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const p2 = (s) => String(s).padStart(2, "0");
  const ms = Date.parse(m[1] + "-" + p2(mo) + "-" + p2(day) + "T" + p2(m[4] || "00") + ":" + p2(m[5] || "00") + ":" + p2(m[6] || "00") + "+08:00");
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
};
const parseMeta = (body, kind = "") => {
  if (!body || typeof body !== "object") return { total: 0, count: 0, parsedCount: 0, minSec: null, maxSec: null, hasMore: null, isList: false };
  const d = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : body;
  const list = Array.isArray(d.address_list) ? d.address_list
    : Array.isArray(d.items) ? d.items
    : Array.isArray(d.list) ? d.list
    : Array.isArray(d.data) ? d.data
    : Array.isArray(body.data) ? body.data : null;
  if (!list) return { total: 0, count: 0, parsedCount: 0, minSec: null, maxSec: null, hasMore: null, isList: false };
  const addrSum = d.normal_address_count !== undefined
    ? Number(d.normal_address_count) : undefined;
  const rawTotal = Number(body.total ?? d.total ?? d.count ?? body.count ?? addrSum ?? 0);
  const hasMore = typeof d.has_more === "boolean" ? d.has_more : typeof body.has_more === "boolean" ? body.has_more : null;
  let parsedCount = 0, minSec = null, maxSec = null;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const asInfo = item.after_sale_info && typeof item.after_sale_info === "object" ? item.after_sale_info : null;
    const ordInfo = item.order_info && typeof item.order_info === "object" ? item.order_info : null;
    const isParcel = kind === "parcelCenter" || (
      !kind &&
      ("packageState" in item || "trackNo" in item || "deliveryTime" in item || "collectTime" in item || "fetchTrackingNoTime" in item || "fetch_tracking_no_time" in item || "shipTime" in item) &&
      !("settleTime" in item || "settlementTime" in item || "billTime" in item)
    );
    const cands = isParcel
      ? [
          item.deliveryTime, item.collectTime, item.signTime, item.updateTime,
          item.fetchTrackingNoTime, item.fetch_tracking_no_time, item.shipTime, item.update_time,
        ]
      : [
          asInfo?.update_time, asInfo?.apply_time, asInfo?.create_time, ordInfo?.update_time, ordInfo?.create_time,
          item.update_time, item.create_time, item.pay_time, item.audit_time,
          item.deliveryTime, item.collectTime, item.signTime, item.updateTime,
          item.fetchTrackingNoTime, item.fetch_tracking_no_time, item.shipTime, item.createTime,
          item.settleTime, item.bizTime, item.billTime, item.settlementTime,
        ];
    let best = null;
    for (const c of cands) { const s = toSec(c); if (s !== null && (best === null || s > best)) best = s; }
    if (best !== null) {
      parsedCount++;
      if (minSec === null || best < minSec) minSec = best;
      if (maxSec === null || best > maxSec) maxSec = best;
    }
  }
  return { total: Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0, count: list.length, parsedCount, minSec, maxSec, hasMore, isList: true };
};
const checkBizOk = (body) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  for (const rawCode of [body.code, body.st, body.err_no, body.errno, body.status_code, body.sub_code]) {
    if (rawCode === undefined || rawCode === null) continue;
    const codeStr = String(rawCode).trim();
    if (codeStr && codeStr !== "0") return false;
  }
  return true;
};
`;

const compiledMeta = new Function(`${META_PARSER_JS}\nreturn { toSec, parseMeta };`)() as {
  toSec: (v: unknown) => number | null;
  parseMeta: (body: unknown, kind?: string) => { total: number; count: number; parsedCount: number; minSec: number | null; maxSec: number | null; hasMore: boolean | null; isList: boolean };
};
export const parseDoudianTimestampToSecShared = (v: unknown): number | null => compiledMeta.toSec(v);
export const extractCaptureItemTimeBoundsShared = (body: unknown, kind?: string) => {
  const { total, count, parsedCount, minSec, maxSec } = compiledMeta.parseMeta(body, kind);
  return { total, count, parsedCount, minSec, maxSec };
};

export const DOUDIAN_DIRECT_REQUEST_JS = `
const buildDoudianDirectReq = (kind, idx, o) => {
  const p1 = idx + 1, nowSec = o.nowSec, searchIds = o.searchIds || [];
  if (kind === "goodsList") return {
    url: "/product/tproduct/list?page=" + idx + "&pageSize=100&draft_status=0&tab=all&business_type=4&is_online=1&not_for_sale_search_type=1&from_mng=1&need_auto_rectify_info=true&need_pay_no_stock_skus=true&need_sku=1&order_field=audit_time&sort=desc&appid=1&_bid=ffa_goods",
    init: { credentials: "include" },
  };
  if (kind === "orderList") return {
    url: searchIds.length > 0
      ? "/api/order/searchlist?page=" + idx + "&pageSize=100&tab=all&order_by=create_time&order=desc&source=shop_order_view_upgrade&order_id=" + encodeURIComponent(searchIds.join(","))
      : "/api/order/searchlist?page=" + idx + "&pageSize=100&order_status=stock_up&order_by=create_time&order=desc&tab=stock_up&source=shop_order_view_upgrade",
    init: { credentials: "include" },
  };
  if (kind === "aftersaleList") {
    const afEndSec = nowSec + ${DOUDIAN_CLOCK_SKEW_HEADROOM_SEC};
    const afStartSec = Math.max(o.applyStartSec, afEndSec - 30 * 86400);
    return {
      url: "/after_sale/pc/list?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg&page=" + p1 + "&pageSize=100",
      init: {
        method: "POST", credentials: "include", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pageSize: 100, page: p1, order_by: ["apply_time desc"], conf_version: "v13",
          search_receiver: "", after_sale_status: "", after_sale_type: "", shop_hit_gray_info: { list_v1: { hit: true } },
          ...(searchIds.length > 0 ? { search_id: searchIds.join(",") } : { apply_time_start: afStartSec, apply_time_end: afEndSec }),
        }),
      },
    };
  }
  if (kind === "parcelCenter") return {
    url: "/shopuser/power/getPackageList?deliveryTimeStart=" + o.parcelStartSec + "&deliveryTimeEnd=" + (nowSec + ${DOUDIAN_CLOCK_SKEW_HEADROOM_SEC}) + "&orderColumn=delivery_time&orderType=2&queryType=0&hasCompensationAmount=0&exceptionSubType=" + (o.pkgState ? "&packageState=" + encodeURIComponent(o.pkgState) : "") + "&page=" + p1 + "&pageSize=100&appid=1",
    init: { credentials: "include", headers: { "Package-Version": "v4" } },
  };
  if (kind === "addressList") return {
    url: "/shopuser/tshopuser/getAfterSaleList?sort=1&page=" + p1 + "&pageSize=200&abnormal_address=0&_bid=ffa_order&aid=4272",
    init: { credentials: "include" },
  };
  if (kind === "shippingBill") return {
    url: "/api/sc/onlinedeliver/settlement/QuerySettlementList?page=" + p1 + "&pageSize=200&bizCodes=ONLINE-DELIVER" + (o.billStartSec > 0 ? "&settleTimeStart=" + o.billStartSec + "&settleTimeEnd=" + (nowSec + ${DOUDIAN_CLOCK_SKEW_HEADROOM_SEC}) : "") + "&_bid=settlement_fxg",
    init: { credentials: "include" },
  };
  return null;
};

async function runDirectPagination(cfg) {
  const { kind, maxPages, reqOpts, paginate = true, stopBeforeSec = 0, minPagesWatermark = 1, interPageMs = 140, parallelOrders = false, sharedStop = null, failOpenOnPage0 = false } = cfg;
  const curHref = cfg.currentUrl ? String(cfg.currentUrl) : (() => { try { return typeof location !== "undefined" && location?.href ? location.href : ""; } catch { return ""; } })();
  const curOrigin = cfg.currentOrigin ? String(cfg.currentOrigin) : (() => { try { return typeof location !== "undefined" && location?.origin ? location.origin : "https://fxg.jinritemai.com"; } catch { return "https://fxg.jinritemai.com"; } })();
  const sleepFn = typeof sleepIn === "function" ? sleepIn : (ms) => new Promise((r) => setTimeout(r, ms));
  const pageSize = kind === "shippingBill" || kind === "addressList" ? 200 : 100;
  const pageLimit = paginate ? Math.max(1, maxPages) : 1;
  const responses = [];
  const seenOrderIds = new Set();
  let accCount = 0, maxTotal = 0, pagesCaptured = 0, newestItemEpochSec = 0, oldestItemEpochSec = 0, prevPageMaxSec = null, descendingMonotonic = true, truncated = false, stopReason = "completed";
  const collectOrderIds = (body) => {
    if (kind !== "orderList" || !body || typeof body !== "object") return;
    const rawItems = Array.isArray(body.data) ? body.data : body.data && typeof body.data === "object" && Array.isArray(body.data.list) ? body.data.list : null;
    if (!rawItems) return;
    for (const item of rawItems) {
      if (!item || typeof item !== "object") continue;
      const oid = String(item.sku_order_id ?? item.order_id ?? item.shop_order_id ?? item.id ?? "").trim();
      if (oid) seenOrderIds.add(oid);
    }
  };
  const riskOut = (auth, cap, reason) => {
    if (sharedStop) { if (cap) sharedStop.captcha = true; if (auth) sharedStop.auth = true; }
    return { ok: false, finalUrl: curHref, authRedirected: Boolean(auth), captchaDetected: Boolean(cap), reason, responses: [], pagesCaptured: 0, truncated: true, stopReason: "empty_page" };
  };
  const checkSharedStop = () => {
    if (!sharedStop) return null;
    if (typeof isVerifyCenterActive === "function" && isVerifyCenterActive()) sharedStop.captcha = true;
    return sharedStop.captcha || sharedStop.auth ? riskOut(sharedStop.auth, sharedStop.captcha, "shared_risk_stop") : null;
  };
  const recordPage = (reqUrl, body, meta) => {
    responses.push({ url: new URL(reqUrl, curOrigin).href, status: 200, body });
    collectOrderIds(body);
    pagesCaptured++; accCount += meta.count;
    if (meta.total > maxTotal) maxTotal = meta.total;
    if (meta.maxSec !== null && (newestItemEpochSec === 0 || meta.maxSec > newestItemEpochSec)) newestItemEpochSec = meta.maxSec;
    if (meta.minSec !== null && (oldestItemEpochSec === 0 || meta.minSec < oldestItemEpochSec)) oldestItemEpochSec = meta.minSec;
    if (meta.maxSec !== null) {
      if (prevPageMaxSec !== null && meta.maxSec > prevPageMaxSec + 300) descendingMonotonic = false;
      prevPageMaxSec = meta.maxSec;
    }
  };
  const allowWm = kind !== "aftersaleList" && kind !== "goodsList" && kind !== "addressList" && !(kind === "parcelCenter" && reqOpts.pkgState === "3");
  const hitWm = (m) => allowWm && stopBeforeSec > 0 && pagesCaptured >= minPagesWatermark && descendingMonotonic && m.count > 0 && m.parsedCount === m.count && m.maxSec !== null && m.maxSec < stopBeforeSec;
  const isComplete = (m) => m.count === 0 || (kind === "aftersaleList" && m.hasMore === false) || (maxTotal > 0 && accCount >= maxTotal) || (maxTotal === 0 && m.count < pageSize && m.hasMore !== true);
  const applyCompleteStop = (m) => {
    if ((m.count === 0 || m.hasMore === false) && maxTotal > 0 && accCount < maxTotal) {
      truncated = true;
      stopReason = "empty_page";
    } else {
      stopReason = "completed";
      truncated = false;
    }
  };

  const stopped0 = checkSharedStop(); if (stopped0) return stopped0;
  const spec0 = buildDoudianDirectReq(kind, 0, reqOpts);
  if (!spec0) return { ok: false, reason: "unsupported_kind", captchaDetected: false, authRedirected: false, responses: [] };
  const r0 = await safeFetchJson(spec0.url, spec0.init);
  if (r0.captchaDetected || r0.authRedirected) return riskOut(r0.authRedirected, r0.captchaDetected, r0.reason || "risk_or_auth");
  const m0 = r0.ok && checkBizOk(r0.body) ? parseMeta(r0.body, kind) : null;
  if (!m0?.isList) {
    if (failOpenOnPage0) return { ok: true, finalUrl: curHref, authRedirected: false, captchaDetected: false, responses: [], pagesCaptured: 0, pageSizeObserved: pageSize, totalReported: 0, newestItemEpochSec: 0, oldestItemEpochSec: 0, truncated: false, stopReason: "completed" };
    return { ok: false, finalUrl: curHref, captchaDetected: false, authRedirected: false, reason: r0.reason || "biz_or_missing_list", responses: [] };
  }
  recordPage(spec0.url, r0.body, m0);

  if (kind === "addressList") {
    const preUrl = "/shopuser/tshopuser/shopAddressPreCheck?_bid=ffa_order&aid=4272";
    const stoppedPre = checkSharedStop(); if (stoppedPre) return stoppedPre;
    const preRes = await safeFetchJson(preUrl, { credentials: "include" });
    if (preRes.captchaDetected || preRes.authRedirected) return riskOut(preRes.authRedirected, preRes.captchaDetected, preRes.reason || "precheck_risk");
    if (preRes.ok && preRes.body && typeof preRes.body === "object") responses.push({ url: new URL(preUrl, curOrigin).href, status: 200, body: preRes.body });
  }

  const actualPageSize = m0.count > 0 && m0.count < pageSize ? m0.count : pageSize;

  let done = false;
  if (hitWm(m0) && paginate) { stopReason = "watermark_reached"; done = true; }
  else if (isComplete(m0)) { applyCompleteStop(m0); done = true; }
  else if (pageLimit <= 1) {
    if (paginate && ((maxTotal > 0 && accCount < maxTotal) || (maxTotal === 0 && m0.count >= actualPageSize))) { stopReason = "max_pages_reached"; truncated = true; }
    done = true;
  }

  if (!done && parallelOrders && kind === "orderList" && maxTotal > actualPageSize && pageLimit > 1) {
    let totalNeeded = Math.min(pageLimit, Math.ceil(maxTotal / actualPageSize));
    for (let s = 1; s < totalNeeded && !done; ) {
      let stopped = checkSharedStop(); if (stopped) return stopped;
      await sleepFn(120);
      stopped = checkSharedStop(); if (stopped) return stopped;
      const batchLen = Math.min(2, totalNeeded - s);
      const specs = Array.from({ length: batchLen }, (_, k) => buildDoudianDirectReq(kind, s + k, reqOpts));
      s += batchLen;
      const batchRes = await Promise.all(specs.map((sp) => safeFetchJson(sp.url, sp.init)));
      for (let k = 0; k < batchRes.length; k++) {
        const r = batchRes[k];
        if (r.captchaDetected || r.authRedirected) return riskOut(r.authRedirected, r.captchaDetected, r.reason || "mid_pagination_risk");
        const m = r.ok && checkBizOk(r.body) ? parseMeta(r.body, kind) : null;
        if (!m?.isList) { truncated = true; stopReason = "empty_page"; done = true; break; }
        recordPage(specs[k].url, r.body, m);
        totalNeeded = Math.min(pageLimit, Math.ceil(maxTotal / actualPageSize));
        if (hitWm(m)) { stopReason = "watermark_reached"; truncated = false; done = true; break; }
        if (m.count === 0) {
          if (maxTotal > 0 && accCount < maxTotal) { truncated = true; stopReason = "empty_page"; }
          done = true; break;
        }
      }
    }
    if (stopReason !== "watermark_reached" && maxTotal > 0 && accCount < maxTotal) {
      let jitterResolved = false;
      if (maxTotal - accCount <= 3) {
        const sp0 = buildDoudianDirectReq(kind, 0, reqOpts);
        const r0Fresh = sp0 ? await safeFetchJson(sp0.url, sp0.init) : null;
        if (r0Fresh && (r0Fresh.captchaDetected || r0Fresh.authRedirected)) {
          return riskOut(r0Fresh.authRedirected, r0Fresh.captchaDetected, r0Fresh.reason || "jitter_recheck_risk");
        }
        if (r0Fresh && r0Fresh.ok && checkBizOk(r0Fresh.body)) {
          const m0Fresh = parseMeta(r0Fresh.body, kind);
          if (m0Fresh?.isList && m0Fresh.total > 0) {
            const pagesBeforeRecheck = pagesCaptured;
            const shrinkDelta = maxTotal - m0Fresh.total;
            responses.push({ url: new URL(sp0.url, curOrigin).href, status: 200, body: r0Fresh.body });
            collectOrderIds(r0Fresh.body);
            const observedUnique = seenOrderIds.size > 0 ? seenOrderIds.size : accCount;
            if (observedUnique >= m0Fresh.total && (pagesBeforeRecheck <= 2 || shrinkDelta <= 1)) {
              maxTotal = m0Fresh.total; truncated = false; stopReason = "completed"; jitterResolved = true;
            }
          }
        }
      }
      if (!jitterResolved) {
        truncated = true;
        if (stopReason === "completed") stopReason = pagesCaptured >= pageLimit ? "max_pages_reached" : "empty_page";
      }
    }
  } else if (!done) {
    for (let idx = 1; idx < pageLimit; idx++) {
      let stopped = checkSharedStop(); if (stopped) return stopped;
      await sleepFn(interPageMs);
      stopped = checkSharedStop(); if (stopped) return stopped;
      const sp = buildDoudianDirectReq(kind, idx, reqOpts);
      if (!sp) break;
      const r = await safeFetchJson(sp.url, sp.init);
      if (r.captchaDetected || r.authRedirected) return riskOut(r.authRedirected, r.captchaDetected, r.reason || "mid_pagination_risk");
      const m = r.ok && checkBizOk(r.body) ? parseMeta(r.body, kind) : null;
      if (!m?.isList) { truncated = true; stopReason = "empty_page"; break; }
      recordPage(sp.url, r.body, m);
      if (hitWm(m) && paginate) { stopReason = "watermark_reached"; truncated = false; break; }
      if (isComplete(m)) { applyCompleteStop(m); break; }
      if (pagesCaptured >= pageLimit && paginate && ((maxTotal > 0 && accCount < maxTotal) || (maxTotal === 0 && (m.count >= actualPageSize || m.hasMore === true)))) {
        stopReason = "max_pages_reached"; truncated = true;
      }
    }
  }
  return { ok: true, finalUrl: curHref, authRedirected: false, captchaDetected: false, responses, pagesCaptured, pageSizeObserved: actualPageSize, totalReported: maxTotal, newestItemEpochSec, oldestItemEpochSec, truncated, stopReason };
}
`;

export const ONLINE_POST_ORDER_PARSER_JS = `${SHARED_DOUDIAN_RULES_JS}
const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|换货中|拦截中|补寄|仲裁|退款失败|订单已关闭|交易关闭|已取消/;
const AFTERSALE_CLOSED_RE = globalThis[Symbol.for("app.rules.v1")].AFTERSALE_CLOSED_TEXT_STRIP_RE;
const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/;
const REMOTE_PROVINCE_RE = /新疆|西藏|青海|宁夏|内蒙古|海南|香港|澳门|台湾/;
const ADDR_MOD_TAG_RE = /改址|改地址|地址变更|地址修改|修改地址|地址异常|偏远|超区|停发|不可达|转寄|换地址|风控审核|平台风控|平台拦截|物流拦截|拦截中|延迟发货审核|双地址|地址不详|modify_addr|change_addr|addr_change|address_change|address_modify|remote_area|out_of_range/i;
const buildOnlinePostSearchUrl = (searchIds, page = 0) =>
  "/api/order/searchlist?appid=1&source=online_send&deliver_type=5&tab=stock_up&order_status=stock_up&scene=1&page=" + page + "&pageSize=100&aftersale_status=1&order_id=" +
  encodeURIComponent(searchIds.join(",")) + "&receiver_address=%5B%5D&_bid=ffa_order&aid=4272";
const extractAddrPart = (v) => (!v ? "" : typeof v === "string" ? v.trim() : typeof v === "object" ? String(v.name ?? v.text ?? v.label ?? v.value ?? "").trim() : "");
const extractTagTexts = (raw) => {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const t of raw) {
    if (typeof t === "string" || typeof t === "number") { const s = String(t).trim(); if (s) out.push(s); }
    else if (t && typeof t === "object") {
      const ps = [t.text, t.name, t.tag_name, t.label, t.desc, t.key, t.type, t.code, t.value]
        .map((x) => (x === undefined || x === null ? "" : String(x).trim())).filter(Boolean);
      if (ps.length > 0) out.push(ps.join(":"));
    }
  }
  return [...new Set(out)].sort();
};
const flattenObjectStrings = (val, depth = 0) => {
  if (!val || depth > 4) return [];
  if (typeof val === "string") return val.trim() ? [val.trim()] : [];
  if (Array.isArray(val)) return val.flatMap((x) => flattenObjectStrings(x, depth + 1));
  if (typeof val === "object") {
    return Object.entries(val).sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([k, v]) => flattenObjectStrings(v, depth + 1).map((s) => k + "=" + s));
  }
  return [];
};
const isClosedChildSkuItem = (p) => globalThis[Symbol.for("app.rules.v1")].isClosedDoudianChildSkuItem(p);
const hasActiveItemAftersale = (p) => globalThis[Symbol.for("app.rules.v1")].hasActiveDoudianItemAftersale(p);
const hasUnseenOnlinePostTargets = (rowsList, targetIds, searchIds) => {
  const seenShop = new Set(), seenAny = new Set();
  for (const o of rowsList) {
    if (!o || typeof o !== "object") continue;
    const sid = String(o.shop_order_id || o.order_id || "").trim();
    if (sid) { seenShop.add(sid); seenAny.add(sid); }
    for (const p of (Array.isArray(o.product_item) ? o.product_item : [])) {
      const cid = String(p?.item_order_id || p?.sku_order_id || p?.sub_order_id || p?.order_id || "").trim();
      if (cid) seenAny.add(cid);
    }
  }
  return searchIds.some((id) => !seenShop.has(id))
    || targetIds.some((id) => !seenAny.has(id) && !(/_\\d+$/.test(id) && seenShop.has(id.replace(/_\\d+$/, ""))));
};
const parseOnlinePostOrders = (body, targetSet, knownRefundSet, includeContactInFp = true) => {
  const list = Array.isArray(body?.data) ? body.data : [];
  const matchedOrders = [], selectedOrderIds = [], rowRefundedOrderIds = [], riskAlerts = [];
  const addressFingerprints = {}, shopOrderToTargetIds = {};
  const targetsByStrippedParent = new Map();
  for (const tid of targetSet) {
    const cleanTid = String(tid || "").trim();
    if (!cleanTid || !/_\\d+$/.test(cleanTid)) continue;
    const base = cleanTid.replace(/_\\d+$/, "");
    const arr = targetsByStrippedParent.get(base);
    if (arr) arr.push(cleanTid); else targetsByStrippedParent.set(base, [cleanTid]);
  }
  for (const ord of list) {
    if (!ord || typeof ord !== "object") continue;
    const shopOrderId = String(ord.shop_order_id || "").trim();
    const items = Array.isArray(ord.product_item) ? ord.product_item : [];
    const itemEntries = items.map((p) => {
      const rawCid = String(p?.item_order_id || p?.sku_order_id || p?.sub_order_id || p?.order_id || "").trim();
      const effId = rawCid || (items.length === 1 ? shopOrderId : "");
      return { item: p, rawCid, effId, closed: isClosedChildSkuItem(p), activeAftersale: hasActiveItemAftersale(p) };
    });
    const matchedEntrySet = new Set();
    const matchedChildIds = [];
    for (const e of itemEntries) {
      if (e.rawCid && targetSet.has(e.rawCid)) {
        matchedChildIds.push(e.rawCid);
        matchedEntrySet.add(e);
      }
    }
    const uniqueMatchedChildIds = [...new Set(matchedChildIds)];
    const matchedParent = Boolean(shopOrderId && targetSet.has(shopOrderId));
    const strippedTargets = shopOrderId ? (targetsByStrippedParent.get(shopOrderId) || []) : [];
    const unmatchedSyntheticTargets = strippedTargets.filter((tid) => !itemEntries.some((e) => e.rawCid === tid));
    if (unmatchedSyntheticTargets.length > 0) {
      riskAlerts.push("父单 " + (shopOrderId || unmatchedSyntheticTargets[0]) + " 命中历史合成子单号（" + unmatchedSyntheticTargets.join(",") + "），缺少真实子单号映射，禁止在线寄件提交（Fail-Closed）");
      continue;
    }
    if (!matchedParent && uniqueMatchedChildIds.length === 0) continue;
    const hitIds = matchedParent
      ? [...new Set([...uniqueMatchedChildIds, shopOrderId])]
      : uniqueMatchedChildIds;
    const ordStatusText = String(ord.order_status_info?.order_status_text || "");
    const cleanOrdStatusText = ordStatusText.replace(AFTERSALE_CLOSED_RE, "");
    const checkedEntries = !matchedParent && matchedEntrySet.size > 0 ? [...matchedEntrySet] : itemEntries;
    const hasItemRefundOrClosed = checkedEntries.some((e) => e.closed || e.activeAftersale);
    const ordStatusClosed = ROW_REFUND_RE.test(cleanOrdStatusText) || /^已关闭$/.test(cleanOrdStatusText.trim());
    const isRefunded = Number(ord.order_status ?? 2) !== 2 || hasItemRefundOrClosed || ordStatusClosed
      || (knownRefundSet && (hitIds.some((id) => knownRefundSet.has(id) || knownRefundSet.has(id.replace(/_\\d+$/, ""))) || (shopOrderId && knownRefundSet.has(shopOrderId))));
    if (isRefunded) { rowRefundedOrderIds.push(...hitIds); continue; }
    const labelId = shopOrderId || hitIds[0] || "";
    if (items.length > 1) {
      const activeEntries = itemEntries.filter((e) => !e.closed);
      const seenActiveCids = new Set();
      let invalidMultiChildIds = false;
      for (const e of activeEntries) {
        if (!e.rawCid || e.rawCid === shopOrderId || seenActiveCids.has(e.rawCid)) {
          invalidMultiChildIds = true;
          break;
        }
        seenActiveCids.add(e.rawCid);
      }
      if (invalidMultiChildIds) {
        riskAlerts.push("多商品父单 " + labelId + " 缺少唯一真实子订单号（item_order_id / sku_order_id），禁止在线寄件提交（Fail-Closed）");
        continue;
      }
    }
    if (!matchedParent && itemEntries.length > 0) {
      const uncoveredSiblings = itemEntries.filter((e) => !matchedEntrySet.has(e) && !e.closed);
      if (uncoveredSiblings.length > 0) {
        const siblingLabels = uncoveredSiblings.map((e) => e.effId || "未知子单").slice(0, 5);
        riskAlerts.push("父单 " + labelId + " 存在未纳入本批的在途兄弟子单（" + siblingLabels.join(",") + "），禁止整单提交");
        continue;
      }
    }
    const buyerRiskHit = String(ord.buyer_words || "").trim() ? BUYER_RISK_RE.exec(String(ord.buyer_words || "").trim()) : null;
    if (buyerRiskHit) riskAlerts.push("订单 " + labelId + " 买家留言含改址/改电话/风险关键词（" + buyerRiskHit[0] + "），请人工核对");
    const rec = ord.receiver_info && typeof ord.receiver_info === "object" ? ord.receiver_info : {};
    const pa = rec.post_addr && typeof rec.post_addr === "object" ? rec.post_addr : (ord.post_addr && typeof ord.post_addr === "object" ? ord.post_addr : {});
    const p = extractAddrPart(pa.province ?? pa.province_name ?? rec.province_name ?? rec.province);
    const c = extractAddrPart(pa.city ?? pa.city_name ?? rec.city_name ?? rec.city);
    const t = extractAddrPart(pa.town ?? pa.town_name ?? rec.town_name ?? rec.town);
    const s = extractAddrPart(pa.street ?? pa.street_name ?? rec.street_name ?? rec.street);
    const d = String(pa.detail ?? pa.encrypt_detail ?? rec.detail ?? "").trim();
    const trRaw = ord.transfer_receiver_info ?? rec.transfer_receiver_info ?? null;
    const trParts = flattenObjectStrings(trRaw);
    const tr = trParts.join("|");
    const at = extractTagTexts([...(Array.isArray(ord.address_tag) ? ord.address_tag : []), ...(Array.isArray(rec.address_tag) ? rec.address_tag : [])]);
    const st = extractTagTexts(ord.shop_order_tag);
    const remHit = REMOTE_PROVINCE_RE.exec([p, c, d, tr].filter(Boolean).join(" "));
    if (remHit) riskAlerts.push("订单 " + labelId + " 收货地址位于偏远/特殊地区（" + remHit[0] + "），禁止自动发件");
    if (trParts.length > 0 || trRaw === true) riskAlerts.push("订单 " + labelId + " 存在转寄/改址记录（transfer_receiver_info），禁止自动发件");
    const modTag = [...at, ...st].find((tag) => ADDR_MOD_TAG_RE.test(tag));
    if (modTag) riskAlerts.push("订单 " + labelId + " 存在地址风险/改址标签（" + modTag.slice(0, 40) + "），禁止自动发件");
    const fp = JSON.stringify(includeContactInFp
      ? { p, c, t, s, d, n: String(rec.post_receiver ?? rec.receiver_name ?? "").trim(), m: String(rec.post_tel ?? rec.mobile ?? "").trim(), tr, at, st }
      : { p, c, t, s, d, tr, at, st });
    if (shopOrderId) {
      addressFingerprints[shopOrderId] = fp;
      shopOrderToTargetIds[shopOrderId] = [...new Set([...(shopOrderToTargetIds[shopOrderId] || []), ...hitIds])];
    }
    for (const id of hitIds) addressFingerprints[id] = fp;
    matchedOrders.push(ord);
    selectedOrderIds.push(...hitIds);
  }
  return { matchedOrders, selectedOrderIds: [...new Set(selectedOrderIds)], rowRefundedOrderIds: [...new Set(rowRefundedOrderIds)], riskAlerts, addressFingerprints, shopOrderToTargetIds };
};
`;
