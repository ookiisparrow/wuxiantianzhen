import {
  DOUDIAN_API_ENDPOINTS,
  DOUDIAN_PAGE_URLS,
  assertOutboundDoudianOrderIds,
  findFirstNonZeroDoudianBizCode,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportTriggerResult,
  type DoudianOutboundOrderId,
  type FrontierPushEvent,
} from "@wxtz/shared";
import { assertBrowserLockToken } from "../browserSession.ts";
import { isRecord } from "../fsUtils.ts";
import { DOUDIAN_CLOCK_SKEW_HEADROOM_SEC, DOUDIAN_LOGIN_URL_RE } from "../rules/doudianRiskRules.ts";
import type { RawFetchResult } from "./bookingOutcome.ts";
import type { EgoScriptRuntime } from "./egoScriptRunner.ts";
import {
  isBrowserNetworkHangError,
  type DeltaProbeOptions,
  type EgoBrowserTransport,
  type OnlinePostDomProbeResult,
  type PassiveCaptureResult,
} from "./egoTypes.ts";
import { buildExportTriggerRuntimeParams, evalExportTrigger, finalizeExportTriggerResult } from "./exportCenterDriver.ts";
import { FRONTIER_DRAIN_PAGE_BODY_JS, buildFrontierRuntimeParams } from "./frontierListener.ts";
import { DOM_HELPERS_JS, DOUDIAN_DIRECT_REQUEST_JS, META_PARSER_JS } from "./inPageSnippets.ts";
import {
  evalCheckLoginAndVc,
  evalCheckPageRiskDom,
  evalLocationHref,
  evalWaitDomReady,
} from "./in-page/pageCommon.ts";
import { evalClickNextPage, evalProbeOnlinePostDom, evalSwitchPageSize } from "./in-page/passiveCaptureDom.ts";
import { CDP_PASSIVE_DRAIN_SNIPPET_JS } from "./responseGuard.ts";

const ALL_PARCEL_EXCEPTION_SUBTYPES = [
  "GOT_PRE_TIMEOUT", "GOT_EXCEPTION", "GOT_SERIOUS_EXCEPTION", "DISPATCH_PRE_TRANS_EXCEPTION", "DISPATCH_TRANS_EXCEPTION",
  "DISPATCH_PRE_SERIOUS_EXCEPTION", "DISPATCH_SERIOUS_EXCEPTION", "TRANS_PRE_EXCEPTION", "TRANS_EXCEPTION",
  "DELIVERY_EXCEPTION", "DISTRIBUTION_EXCEPTION", "SUSPECTED_LOST_SELF", "AUTO_BACK_EXCEPTION",
].join(",");

export function parseDeltaProbeBodies(
  raw: {
    authBlockedBeforeProbe?: boolean; ok?: boolean; checkedAt?: number; durationMs?: number;
    authRedirected?: boolean; captchaDetected?: boolean;
    bodies?: { tabCnt?: RawFetchResult; afCnt?: RawFetchResult; fastTag?: RawFetchResult; excAggr?: RawFetchResult; afPeek?: RawFetchResult };
  },
  startedAt: number,
): DoudianDeltaProbeSnapshot {
  const durationMs = raw.durationMs ?? Date.now() - startedAt;
  if (raw.authBlockedBeforeProbe) {
    return {
      ok: false, checkedAt: raw.checkedAt ?? Date.now(), durationMs, authRedirected: true, captchaDetected: false,
      stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 0, parcelTotal: 0, parcelAnomalyCount: 0,
    };
  }
  if (!raw.bodies) {
    return { ok: Boolean(raw.ok), checkedAt: raw.checkedAt ?? Date.now(), durationMs, authRedirected: Boolean(raw.authRedirected), captchaDetected: Boolean(raw.captchaDetected) };
  }
  const { tabCnt, afCnt, fastTag, excAggr, afPeek } = raw.bodies;
  const all = [tabCnt, afCnt, fastTag, excAggr, afPeek];
  const authRedirected = Boolean(raw.authRedirected || all.some((r) => r?.authRedirected));
  const captchaDetected = Boolean(raw.captchaDetected || all.some((r) => r?.captchaDetected));
  const isBizOkBody = (r?: RawFetchResult): boolean =>
    Boolean(r?.ok && isRecord(r.body) && !findFirstNonZeroDoudianBizCode(r.body));
  const tabOk = isBizOkBody(tabCnt), afOk = isBizOkBody(afCnt), fastOk = isBizOkBody(fastTag), afPeekOk = isBizOkBody(afPeek);
  const excOk = isBizOkBody(excAggr);
  const ok = !authRedirected && !captchaDetected && tabOk && afOk && fastOk && afPeekOk && (!excAggr || !excAggr.ok || excOk);
  const describeEndpointFail = (name: string, r?: RawFetchResult): string => {
    if (!r) return `${name}(missing)`;
    if (isRecord(r.body)) {
      const code = findFirstNonZeroDoudianBizCode(r.body);
      const msg = typeof r.body.msg === "string" ? r.body.msg.trim() : typeof r.body.message === "string" ? r.body.message.trim() : "";
      if (code !== undefined) return `${name}(code=${String(code)}${msg ? `:${msg}` : ""})`;
    }
    return `${name}(${r.reason || "failed"})`;
  };
  const failedDetails: string[] = [];
  if (!ok && !authRedirected && !captchaDetected) {
    if (!tabOk) failedDetails.push(describeEndpointFail("tabCnt", tabCnt));
    if (!afOk) failedDetails.push(describeEndpointFail("afCnt", afCnt));
    if (!fastOk) failedDetails.push(describeEndpointFail("fastTag", fastTag));
    if (!afPeekOk) failedDetails.push(describeEndpointFail("afPeek", afPeek));
    if (excAggr && excAggr.ok && !excOk) failedDetails.push(describeEndpointFail("excAggr", excAggr));
  }
  const errorDetail = failedDetails.length > 0 ? failedDetails.join(", ") : undefined;
  const toNum = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : undefined; };
  const dataOf = (r?: RawFetchResult) => (isRecord(r?.body) && isRecord(r.body.data) ? r.body.data : {});
  const ordData = tabOk ? dataOf(tabCnt) : {}, afData = afOk ? dataOf(afCnt) : {}, tagData = fastOk ? dataOf(fastTag) : {};
  const excList = excOk && isRecord(excAggr?.body) && Array.isArray(excAggr.body.data) ? excAggr.body.data : [];
  const afPeekBody = afPeekOk && isRecord(afPeek?.body) ? afPeek.body : {}, afPeekData = isRecord(afPeekBody.data) ? afPeekBody.data : undefined;
  const afPeekItems = Array.isArray(afPeekData?.items) ? afPeekData.items : Array.isArray(afPeekData?.list) ? afPeekData.list : Array.isArray(afPeekBody.data) ? afPeekBody.data : [];
  const latestAftersaleId = afPeekItems
    .slice(0, 5)
    .map((item) => {
      if (!isRecord(item)) return "";
      const afInfo = isRecord(item.after_sale_info) ? item.after_sale_info : isRecord(item.aftersale_info) ? item.aftersale_info : {};
      const id = String(afInfo.after_sale_id ?? afInfo.aftersale_id ?? item.after_sale_id ?? item.aftersale_id ?? item.id ?? item.related_id ?? "").trim();
      if (!id) return "";
      return [id, String(afInfo.after_sale_status ?? afInfo.aftersale_status ?? item.after_sale_status ?? ""), String(afInfo.update_time ?? afInfo.apply_time ?? item.update_time ?? "")].join(":");
    })
    .filter(Boolean)
    .join("|");
  const aggKeys = ["wait_shop_audit_aggregate_count", "wait_shop_receive_or_send_aggregate_count", "wait_user_deal_aggregate_count", "dispute_aggregate_count", "platform_auto_deal_aggregate_count"];
  const categoryKeyMap: ReadonlyArray<readonly [string, string]> = [
    ["wait_shop_audit", "wait_shop_audit_aggregate_count"],
    ["wait_shop_receive_or_send", "wait_shop_receive_or_send_aggregate_count"],
    ["wait_user_deal", "wait_user_deal_aggregate_count"],
    ["dispute", "dispute_aggregate_count"],
    ["platform_auto_deal", "platform_auto_deal_aggregate_count"],
  ];
  const aftersaleCategoryCounts: Record<string, number> = {};
  for (const [label, key] of categoryKeyMap) {
    const val = toNum(afData[key] ?? (label === "wait_shop_audit" ? afData.all_audit : undefined));
    if (val !== undefined) aftersaleCategoryCounts[label] = val;
  }
  const hasCategoryCounts = Object.keys(aftersaleCategoryCounts).length > 0;
  const aftersaleAggregateTotal = aggKeys.some((k) => afData[k] !== undefined) ? aggKeys.reduce((acc, k) => acc + (toNum(afData[k]) ?? 0), 0) : undefined;
  const parcelAnomalyCount = excOk ? excList.reduce((acc, i) => acc + (isRecord(i) ? (toNum(i.exceptionSubTypeCount) ?? 0) : 0), 0) : undefined;
  const waitAudit = toNum(afData.wait_shop_audit_aggregate_count ?? afData.all_audit);
  const platformAuto = toNum(afData.platform_auto_deal_aggregate_count);
  const aftersaleListTotal = afPeekOk ? toNum(afPeekBody.total ?? afPeekData?.total ?? afPeekItems.length) : undefined;
  return {
    ok, checkedAt: raw.checkedAt ?? Date.now(), durationMs, authRedirected, captchaDetected,
    ...(errorDetail ? { errorDetail } : {}),
    ...(toNum(ordData.stock_up) !== undefined ? { stockUpOrders: toNum(ordData.stock_up) } : {}),
    ...(toNum(ordData.exp_ship) !== undefined ? { expShipOrders: toNum(ordData.exp_ship) } : {}),
    ...(waitAudit !== undefined ? { aftersaleWaitAuditCount: waitAudit } : {}),
    ...(platformAuto !== undefined ? { aftersalePlatformAutoCount: platformAuto } : {}),
    ...(aftersaleAggregateTotal !== undefined ? { aftersaleAggregateTotal } : {}),
    ...(hasCategoryCounts ? { aftersaleCategoryCounts } : {}),
    ...(aftersaleListTotal !== undefined ? { aftersaleListTotal } : {}),
    ...(afPeekOk ? { latestAftersaleId } : {}),
    ...(toNum(tagData.Total) !== undefined ? { parcelTotal: toNum(tagData.Total) } : {}),
    ...(toNum(tagData.ShippedCount) !== undefined ? { parcelShippedCount: toNum(tagData.ShippedCount) } : {}),
    ...(toNum(tagData.SignedCount) !== undefined ? { parcelSignedCount: toNum(tagData.SignedCount) } : {}),
    ...(parcelAnomalyCount !== undefined ? { parcelAnomalyCount } : {}),
  };
}

export function createPassiveCaptureMethods(runtime: EgoScriptRuntime): {
  fetchProductSkuPreview: NonNullable<EgoBrowserTransport["fetchProductSkuPreview"]>;
  capturePassiveJson: EgoBrowserTransport["capturePassiveJson"];
  runDeltaProbe: NonNullable<EgoBrowserTransport["runDeltaProbe"]>;
  captureMultiplexedSweep: NonNullable<EgoBrowserTransport["captureMultiplexedSweep"]>;
  queryAftersalesByOrderIds: NonNullable<EgoBrowserTransport["queryAftersalesByOrderIds"]>;
  drainFrontierEvents: NonNullable<EgoBrowserTransport["drainFrontierEvents"]>;
  triggerExportReport: NonNullable<EgoBrowserTransport["triggerExportReport"]>;
  probeOnlinePostDom: NonNullable<EgoBrowserTransport["probeOnlinePostDom"]>;
} {
  const { runEgoPage, rewriteDoudianUrl, rewriteLocatorsUrls, buildNodePacedFetchSnippet, getSeededInPageRateOpts } = runtime;

  const runWithHangRecovery = async <T>(runOnce: () => Promise<T>, noAutoRecover = false): Promise<T> => {
    try {
      const res = await runOnce();
      runtime.resetUnverifiedRestarts();
      return res;
    } catch (err) {
      if (noAutoRecover || !isBrowserNetworkHangError(err)) throw err;
      const rec1 = await runtime.recoverBrowserNetwork({ allowAppRestart: false });
      if (rec1.recovered) {
        try {
          const res = await runOnce();
          runtime.resetUnverifiedRestarts();
          return res;
        } catch (err2) {
          if (!isBrowserNetworkHangError(err2)) throw err2;
        }
      }
      const rec2 = await runtime.recoverBrowserNetwork({ allowAppRestart: true });
      if (!rec2.recovered) throw err;
      const res = await runOnce();
      runtime.resetUnverifiedRestarts();
      return res;
    }
  };

  const fetchProductSkuPreview: NonNullable<EgoBrowserTransport["fetchProductSkuPreview"]> = (productId: string) => {
    const cleanId = String(productId ?? "").trim();
    if (!cleanId) return Promise.resolve({ ok: false, productId: cleanId, error: "productId 不能为空" });
    return runEgoPage<{ ok: boolean; productId: string; body?: unknown; authRedirected?: boolean; captchaDetected?: boolean; error?: string }>({
      timeoutMs: 75_000, ratePath: DOUDIAN_API_ENDPOINTS.productPreviewOnline, retryOnSleep: true, forensicsSource: "fetchProductSkuPreview",
      captchaDetect: "out",
      params: { pageUrl: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.goodsList), productId: cleanId },
      riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
      buildBody: () => `
await ensureOrigin(__P.pageUrl);
${buildNodePacedFetchSnippet()}
const productId = __P.productId;
const r = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.productPreviewOnline}?product_id=" + encodeURIComponent(productId) + "&need_live_status=true&appid=1&_bid=ffa_goods", { credentials: "include" });
if (r.captchaDetected || r.authRedirected) return { ok: false, productId, authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), error: r.reason || (r.authRedirected ? "抖店登录已失效" : "触发抖店安全验证") };
if (!r.ok || !r.body || typeof r.body !== "object") return { ok: false, productId, error: r.reason || "previewOnline 请求失败" };
const code = firstNonZeroDoudianBizCode(r.body);
if (code) return { ok: false, productId, body: r.body, error: String(r.body.msg || r.body.message || r.body.sub_msg || ("previewOnline 返回错误码 " + code)) };
return { ok: true, productId, body: r.body, authRedirected: false, captchaDetected: false };`,
    });
  };

  return {
    fetchProductSkuPreview,

    async capturePassiveJson({
      pageUrl, urlPatterns, waitMs = 5500, paginate = true, maxPages = 25, noAutoRecover = false,
      preferMaxPageSize = true, pageSizeTarget = 100, stopBeforeEpochSec, minPagesBeforeWatermarkStop = 1,
      directFetchKind, packageState, searchOrderIds, applyTimeStartSec,
    }) {
      const clampedMaxPages = Math.max(1, Math.min(60, Math.floor(maxPages)));
      const stopBeforeSec = typeof stopBeforeEpochSec === "number" && Number.isFinite(stopBeforeEpochSec) && stopBeforeEpochSec > 0 ? Math.floor(stopBeforeEpochSec) : 0;
      const cleanPackageState = String(packageState ?? "").trim();
      const cleanSearchOrderIds = (searchOrderIds ?? []).map((s) => String(s).trim()).filter(Boolean);
      const cleanApplyTimeStartSec = typeof applyTimeStartSec === "number" && Number.isFinite(applyTimeStartSec) && applyTimeStartSec > 0 ? Math.floor(applyTimeStartSec) : 0;

      const runOnce = () => runEgoPage<PassiveCaptureResult>({
        timeoutMs: Math.max(95_000, clampedMaxPages * 5000),
        ratePath: pageUrl,
        retryOnSleep: true,
        forensicsSource: `capturePassiveJson:${directFetchKind ?? "passive"}`,
        captchaDetect: "out",
        params: {
          urlPatterns: [...urlPatterns],
          targetUrl: rewriteDoudianUrl(pageUrl),
          waitMs: Math.max(2000, Math.min(20_000, waitMs)),
          paginate: Boolean(paginate),
          maxPages: clampedMaxPages,
          preferMaxPageSize: Boolean(preferMaxPageSize),
          pageSizeTarget: Math.max(10, Math.min(200, Math.floor(pageSizeTarget))),
          stopBeforeSec,
          minPagesWatermark: Math.max(1, Math.floor(minPagesBeforeWatermarkStop)),
          directFetchKind: directFetchKind ?? null,
          packageState: cleanPackageState,
          searchOrderIds: cleanSearchOrderIds,
          applyTimeStartSec: cleanApplyTimeStartSec,
        },
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const {
  urlPatterns: URL_PATTERNS, targetUrl: TARGET_URL, waitMs: WAIT_MS, paginate: PAGINATE, maxPages: MAX_PAGES,
  preferMaxPageSize: PREFER_MAX_PAGE_SIZE, pageSizeTarget: PAGE_SIZE_TARGET, stopBeforeSec: STOP_BEFORE_SEC,
  minPagesWatermark: MIN_PAGES_WATERMARK, directFetchKind: DIRECT_FETCH_KIND, packageState: PACKAGE_STATE,
  searchOrderIds: SEARCH_ORDER_IDS, applyTimeStartSec: APPLY_TIME_START_SEC,
} = __P;
const matchesEndpoint = (rawUrl) => { try { const p = new URL(rawUrl).pathname; return URL_PATTERNS.some((pat) => (pat.startsWith("/") ? p === pat || p.endsWith(pat) : p.includes(pat))); } catch (e) { console.warn("[ego] invalid url in matchesEndpoint:", rawUrl, e?.message || e); return false; } };
${META_PARSER_JS}

let directCaptured = null;
if (DIRECT_FETCH_KIND) {
  try {
    let curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
    if (!curHref || !curHref.startsWith(__P._sys.originPrefix) || parseHostRe(__P._sys.loginUrlRe).test(curHref)) {
      await page.goto(TARGET_URL, { timeout: 35000 });
      await ${evalWaitDomReady()};
      curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return TARGET_URL; });
    }
    const preDiag = await ${evalCheckPageRiskDom(DOM_HELPERS_JS)};
    if (preDiag.authRedirected || preDiag.captchaDetected) directCaptured = { ok: false, ...preDiag, responses: [] };
    else {
      ${buildNodePacedFetchSnippet()}
      ${DOUDIAN_DIRECT_REQUEST_JS}
      const nowSec = Math.floor(Date.now() / 1000);
      const curOrigin = (() => { try { return new URL(curHref || TARGET_URL).origin; } catch (e) { console.warn("[ego] parse curOrigin failed:", e?.message || e); return __P._sys.doudianOrigin; } })();
      directCaptured = await runDirectPagination({
        kind: DIRECT_FETCH_KIND, maxPages: MAX_PAGES, paginate: PAGINATE, stopBeforeSec: STOP_BEFORE_SEC, minPagesWatermark: MIN_PAGES_WATERMARK,
        interPageMs: 140, parallelOrders: true, currentUrl: curHref || TARGET_URL, currentOrigin: curOrigin,
        reqOpts: {
          nowSec, searchIds: SEARCH_ORDER_IDS, pkgState: PACKAGE_STATE,
          parcelStartSec: Math.max(nowSec - 29 * 86400, STOP_BEFORE_SEC > 0 ? STOP_BEFORE_SEC - 86400 : nowSec - 29 * 86400),
          applyStartSec: APPLY_TIME_START_SEC > 0 ? APPLY_TIME_START_SEC : (STOP_BEFORE_SEC > 0 ? STOP_BEFORE_SEC : nowSec - 30 * 86400),
          billStartSec: STOP_BEFORE_SEC > 0 ? Math.max(nowSec - 90 * 86400, STOP_BEFORE_SEC - 86400) : 0,
        },
      }).catch((e) => { console.warn("[ego] runDirectPagination failed:", e?.message || e); return null; });
    }
  } catch (e) {
    console.warn("[ego] direct fetch fallback to passive CDP:", e?.message || e);
    directCaptured = null;
  }
}
if (directCaptured && (directCaptured.captchaDetected || directCaptured.authRedirected)) {
  return {
    pageUrl: TARGET_URL, finalUrl: directCaptured.finalUrl || TARGET_URL,
    authRedirected: Boolean(directCaptured.authRedirected), captchaDetected: Boolean(directCaptured.captchaDetected),
    captureMethod: "direct_fetch", responses: [], pagesCaptured: 0, truncated: true, stopReason: "empty_page", overflowSuggestedCsv: false,
  };
}
if (directCaptured && directCaptured.ok) {
  return {
    pageUrl: TARGET_URL, finalUrl: directCaptured.finalUrl || TARGET_URL, authRedirected: false, captchaDetected: false,
    captureMethod: "direct_fetch", responses: directCaptured.responses, pagesCaptured: directCaptured.pagesCaptured,
    truncated: Boolean(directCaptured.truncated), stopReason: directCaptured.stopReason || "completed",
    ...(directCaptured.pageSizeObserved > 0 ? { pageSizeObserved: directCaptured.pageSizeObserved } : {}),
    ...(directCaptured.totalReported > 0 ? { totalReported: directCaptured.totalReported } : {}),
    ...(directCaptured.newestItemEpochSec > 0 ? { newestItemEpochSec: directCaptured.newestItemEpochSec } : {}),
    ...(directCaptured.oldestItemEpochSec > 0 ? { oldestItemEpochSec: directCaptured.oldestItemEpochSec } : {}),
    overflowSuggestedCsv: Boolean(directCaptured.truncated),
  };
}

await page.cdp("Network.enable", { maxTotalBufferSize: 33554432, maxResourceBufferSize: 8388608 });
await page.events();
await page.goto(TARGET_URL, { timeout: 35000 });
${CDP_PASSIVE_DRAIN_SNIPPET_JS}

const summarizeBatch = (batch) => {
  let count = 0, total = 0, hasMore = null;
  for (const r of batch) {
    const m = parseMeta(r.body, DIRECT_FETCH_KIND || "");
    if (m.total > total) total = m.total;
    if (m.count > count) { count = m.count; hasMore = m.hasMore; }
    else if (m.isList && hasMore === null && m.hasMore !== null) hasMore = m.hasMore;
  }
  return { count, total, hasMore };
};
let currentBatch = await drainResponses(WAIT_MS, URL_PATTERNS.length);
let pagesCaptured = 1, truncated = false, stopReason = "completed", pageSizeObserved = 0;
const b0 = summarizeBatch(currentBatch);
let maxTotal = b0.total, accCount = b0.count, lastHasMore = b0.hasMore, lastPageCount = b0.count;
if (accCount > 0) pageSizeObserved = accCount;
let fullPageSize = PAGE_SIZE_TARGET;

if (PAGINATE && PREFER_MAX_PAGE_SIZE && (maxTotal > accCount || lastHasMore === true) && accCount < PAGE_SIZE_TARGET) {
  const switched = await ${evalSwitchPageSize(DOM_HELPERS_JS, "{ curSize: accCount, targetMax: PAGE_SIZE_TARGET }")};
  if (switched > 0) {
    const rb = await drainResponses(4800, 1);
    const bs = summarizeBatch(rb);
    if (bs.count > accCount || (bs.count > 0 && bs.count >= Math.min(maxTotal || switched, switched))) {
      const rSet = new Set(rb), priors = new Set(currentBatch.filter((r) => parseMeta(r.body).isList));
      responses = responses.filter((r) => !priors.has(r) || rSet.has(r));
      currentBatch = rb; accCount = bs.count; if (bs.total > 0) maxTotal = bs.total; pageSizeObserved = bs.count;
      lastHasMore = bs.hasMore; lastPageCount = bs.count; fullPageSize = switched;
    }
  }
}

let newestItemEpochSec = 0, oldestItemEpochSec = 0, prevPageMaxSec = null, descendingMonotonic = true;
const inspectBounds = (batch) => {
  let batchMaxSec = null, batchMinSec = null, batchCount = 0, batchParsed = 0;
  for (const r of batch) { const m = parseMeta(r.body, DIRECT_FETCH_KIND || ""); if (m.isList && m.count > batchCount) { batchCount = m.count; batchParsed = m.parsedCount; batchMaxSec = m.maxSec; batchMinSec = m.minSec; } }
  if (batchMaxSec !== null && (newestItemEpochSec === 0 || batchMaxSec > newestItemEpochSec)) newestItemEpochSec = batchMaxSec;
  if (batchMinSec !== null && (oldestItemEpochSec === 0 || batchMinSec < oldestItemEpochSec)) oldestItemEpochSec = batchMinSec;
  if (batchMaxSec !== null) { if (prevPageMaxSec !== null && batchMaxSec > prevPageMaxSec + 300) descendingMonotonic = false; prevPageMaxSec = batchMaxSec; }
  return { batchCount, batchParsed, batchMaxSec, batchMinSec };
};
let lastBounds = inspectBounds(currentBatch);
const allowWm = DIRECT_FETCH_KIND !== "aftersaleList" && !/aftersale|after_sale/i.test(TARGET_URL) && DIRECT_FETCH_KIND !== "goodsList" && DIRECT_FETCH_KIND !== "addressList" && !(DIRECT_FETCH_KIND === "parcelCenter" && PACKAGE_STATE === "3");
const hitWm = (b) => allowWm && STOP_BEFORE_SEC > 0 && pagesCaptured >= MIN_PAGES_WATERMARK && descendingMonotonic && b.batchCount > 0 && b.batchParsed === b.batchCount && b.batchMaxSec !== null && b.batchMaxSec < STOP_BEFORE_SEC;
const needMore = () => (maxTotal > 0 ? accCount < maxTotal : (lastHasMore === true || (lastHasMore !== false && lastPageCount >= fullPageSize)));
let paginationAuthRedirected = false, paginationCaptchaDetected = false;
if (currentBatch.some((r) => r.status === 0 || r.status >= 400) && accCount === 0) {
  stopReason = "empty_page"; truncated = true;
} else if (PAGINATE && MAX_PAGES <= 1) {
  if (needMore()) { stopReason = "max_pages_reached"; truncated = true; }
} else if (PAGINATE && MAX_PAGES > 1) {
  if (needMore() && hitWm(lastBounds)) stopReason = "watermark_reached";
  else {
    while (needMore() && pagesCaptured < MAX_PAGES) {
      const step = await ${evalClickNextPage(DOM_HELPERS_JS, "{ loginUrlRe: __P._sys.loginUrlRe }")};
      if (step.authRedirected || step.captchaDetected) { paginationAuthRedirected ||= step.authRedirected; paginationCaptchaDetected ||= step.captchaDetected; stopReason = "empty_page"; truncated = true; break; }
      if (!step.clicked) { stopReason = "next_button_missing"; truncated = true; break; }
      await sleep(250);
      const nextBatch = await drainResponses(4000, 1);
      const postRisk = await ${evalCheckLoginAndVc(DOM_HELPERS_JS, "{ loginUrlRe: __P._sys.loginUrlRe }")}.catch((e) => { console.warn("[ego] postRisk evaluate failed:", e?.message || e); return { authRedirected: false, captchaDetected: false }; });
      if (postRisk.authRedirected || postRisk.captchaDetected) { paginationAuthRedirected ||= postRisk.authRedirected; paginationCaptchaDetected ||= postRisk.captchaDetected; stopReason = "empty_page"; truncated = true; break; }
      if (nextBatch.length === 0 || nextBatch.some((r) => r.status === 0 || r.status >= 400)) { stopReason = "empty_page"; truncated = true; break; }
      pagesCaptured++;
      const bn = summarizeBatch(nextBatch);
      if (bn.total > maxTotal) maxTotal = bn.total;
      if (bn.count <= 0) { stopReason = "empty_page"; truncated = true; break; }
      accCount += bn.count;
      lastPageCount = bn.count;
      lastHasMore = bn.hasMore;
      lastBounds = inspectBounds(nextBatch);
      if (hitWm(lastBounds)) { stopReason = "watermark_reached"; truncated = false; break; }
    }
    if (!truncated && stopReason !== "watermark_reached" && needMore() && pagesCaptured >= MAX_PAGES) { stopReason = "max_pages_reached"; truncated = true; }
  }
}
const pageDiag = await ${evalCheckPageRiskDom(DOM_HELPERS_JS)};
return {
  pageUrl: TARGET_URL, ...pageDiag,
  authRedirected: Boolean(pageDiag.authRedirected || paginationAuthRedirected || passiveApiAuthRedirected),
  captchaDetected: Boolean(pageDiag.captchaDetected || paginationCaptchaDetected || passiveApiCaptchaDetected),
  captureMethod: "passive_cdp", responses, pagesCaptured, truncated, stopReason,
  ...(pageSizeObserved > 0 ? { pageSizeObserved } : {}), ...(maxTotal > 0 ? { totalReported: maxTotal } : {}),
  ...(newestItemEpochSec > 0 ? { newestItemEpochSec } : {}), ...(oldestItemEpochSec > 0 ? { oldestItemEpochSec } : {}),
  overflowSuggestedCsv: Boolean(truncated),
};`,
      });
      return runWithHangRecovery(runOnce, noAutoRecover);
    },

    async runDeltaProbe(probeOpts?: DeltaProbeOptions): Promise<DoudianDeltaProbeSnapshot> {
      const runOnce = async (): Promise<DoudianDeltaProbeSnapshot> => {
        const startedAt = Date.now();
        const raw = await runEgoPage<{
          authBlockedBeforeProbe?: boolean; ok?: boolean; checkedAt?: number; durationMs?: number;
          authRedirected?: boolean; captchaDetected?: boolean;
          bodies?: { tabCnt?: RawFetchResult; afCnt?: RawFetchResult; fastTag?: RawFetchResult; excAggr?: RawFetchResult; afPeek?: RawFetchResult };
        }>({
          timeoutMs: 85_000, ratePath: DOUDIAN_API_ENDPOINTS.orderTabCount, retryOnSleep: true, forensicsSource: "runDeltaProbe",
          captchaDetect: "out", includeRecoverOriginHelper: true,
          params: {
            pageUrl: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.orderList),
            recoveryOpts: { forceNavigateOnLogin: Boolean(probeOpts?.forceRevalidateAuth) },
            exceptionSubTypes: ALL_PARCEL_EXCEPTION_SUBTYPES,
            clockSkewHeadroomSec: DOUDIAN_CLOCK_SKEW_HEADROOM_SEC,
            midDomCfg: { loginUrlRe: DOUDIAN_LOGIN_URL_RE.toString(), auth: "authNow", captcha: "vcActive" },
          },
          riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
          buildBody: () => `
const startedAt = Date.now();
${buildNodePacedFetchSnippet()}
const { authBlocked, preCaptcha } = await recoverDoudianOrigin(__P.pageUrl, __P.recoveryOpts, safeFetchJson);
if (preCaptcha) return { ok: false, authRedirected: false, captchaDetected: true, checkedAt: Date.now(), durationMs: Date.now() - startedAt };
if (authBlocked) return { authBlockedBeforeProbe: true, authRedirected: true, captchaDetected: false, checkedAt: Date.now(), durationMs: Date.now() - startedAt };
const exceptionSubTypes = __P.exceptionSubTypes;
const nowSec = Math.floor(Date.now() / 1000), endSec = nowSec + __P.clockSkewHeadroomSec, start14d = nowSec - 14 * 86400, start30d = endSec - 30 * 86400;
const [tabCnt, afCnt] = await Promise.all([
  safeFetchJson("${DOUDIAN_API_ENDPOINTS.orderTabCount}?tabcnt_version=v1&tab=stock_up", { credentials: "include" }, 10000),
  safeFetchJson("${DOUDIAN_API_ENDPOINTS.aftersaleCounts}?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg", { credentials: "include" }, 10000),
]);
const midDom = await ${evalCheckLoginAndVc(DOM_HELPERS_JS, "__P.midDomCfg")}.catch((e) => { console.warn("[ego] midDom evaluate failed:", e?.message || e); return { authNow: false, vcActive: false }; });
const b1Auth = Boolean(tabCnt?.authRedirected || afCnt?.authRedirected || midDom.authNow), b1Cap = Boolean(tabCnt?.captchaDetected || afCnt?.captchaDetected || midDom.vcActive);
if (b1Auth || b1Cap) return { ok: false, checkedAt: Date.now(), authRedirected: b1Auth, captchaDetected: b1Cap, durationMs: Date.now() - startedAt };
await sleep(120);
const [fastTag, excAggr, afPeek] = await Promise.all([
  safeFetchJson("${DOUDIAN_API_ENDPOINTS.parcelFastTagInfo}?action=0&deliveryTimeStart=" + start14d + "&deliveryTimeEnd=" + endSec + "&appid=1", { credentials: "include", headers: { "Package-Version": "v4" } }, 10000),
  safeFetchJson("${DOUDIAN_API_ENDPOINTS.parcelExceptionAggr}?deliveryTimeStart=" + start14d + "&deliveryTimeEnd=" + endSec + "&exceptionSubType=" + encodeURIComponent(exceptionSubTypes) + "&dealState=PENDING&exceptionStatus=work&packageState=&hasCompensationAmount=0&specialTag=0&page=1&pageSize=50&appid=1", { credentials: "include", headers: { "Package-Version": "v4" } }, 10000),
  safeFetchJson("${DOUDIAN_API_ENDPOINTS.aftersaleList}?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg&page=1&pageSize=5", {
    method: "POST", credentials: "include", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pageSize: 5, page: 1, order_by: ["apply_time desc"], apply_time_start: start30d, apply_time_end: endSec, conf_version: "v13", search_receiver: "", after_sale_status: "", after_sale_type: "", shop_hit_gray_info: { list_v1: { hit: true } } }),
  }, 10000),
]);
const all = [tabCnt, afCnt, fastTag, excAggr, afPeek];
return { checkedAt: Date.now(), authRedirected: all.some((r) => Boolean(r?.authRedirected)), captchaDetected: all.some((r) => Boolean(r?.captchaDetected)), bodies: { tabCnt, afCnt, fastTag, excAggr, afPeek }, durationMs: Date.now() - startedAt };`,
        });
        return parseDeltaProbeBodies(raw, startedAt);
      };
      return runWithHangRecovery(runOnce);
    },

    async captureMultiplexedSweep({ lookbackDays = 14, parcelSignedLookbackDays = 14 } = {}) {
      const clampedLookback = Math.max(1, Math.min(29, Math.floor(lookbackDays)));
      const clampedSignedLookback = Math.max(0, Math.min(29, Math.floor(parcelSignedLookbackDays)));
      return runEgoPage<{
        authRedirected: boolean; captchaDetected: boolean; durationMs: number;
        goods: PassiveCaptureResult; orders: PassiveCaptureResult; aftersales: PassiveCaptureResult;
        parcels: PassiveCaptureResult; addresses: PassiveCaptureResult; bills: PassiveCaptureResult;
      }>({
        timeoutMs: 120_000, ratePath: DOUDIAN_API_ENDPOINTS.orderSearchList, retryOnSleep: true, forensicsSource: "captureMultiplexedSweep",
        captchaDetect: "out", includeRecoverOriginHelper: true,
        params: {
          orderListUrl: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.orderList),
          lookbackDays: clampedLookback,
          signedLookbackDays: clampedSignedLookback,
          domainUrls: {
            goodsList: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.goodsList),
            orderList: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.orderList),
            aftersaleList: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.aftersaleList),
            parcelCenter: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.parcelCenter),
            addressList: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.addressList),
            shippingBill: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.shippingBill),
          },
        },
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const startedAt = Date.now(), DU = __P.domainUrls;
${buildNodePacedFetchSnippet()}
const { curHref, authBlocked, preCaptcha } = await recoverDoudianOrigin(__P.orderListUrl, { forceNavigateOnLogin: true }, safeFetchJson);
if (preCaptcha || authBlocked) {
  const mk = (pageUrl) => ({ pageUrl, finalUrl: curHref || pageUrl, authRedirected: !preCaptcha && authBlocked, captchaDetected: preCaptcha, captureMethod: "direct_fetch", responses: [], pagesCaptured: 0, truncated: true, stopReason: "empty_page", overflowSuggestedCsv: false });
  return {
    authRedirected: !preCaptcha && authBlocked, captchaDetected: preCaptcha, durationMs: Date.now() - startedAt,
    goods: mk(DU.goodsList), orders: mk(DU.orderList), aftersales: mk(DU.aftersaleList),
    parcels: mk(DU.parcelCenter), addresses: mk(DU.addressList), bills: mk(DU.shippingBill),
  };
}
${META_PARSER_JS}
${DOUDIAN_DIRECT_REQUEST_JS}
const { lookbackDays, signedLookbackDays } = __P;
const curOrigin = (() => { try { return new URL(curHref || __P._sys.doudianOrigin).origin; } catch (e) { console.warn("[ego] parse curOrigin failed:", e?.message || e); return __P._sys.doudianOrigin; } })();
const nowSec = Math.floor(Date.now() / 1000), startSec = nowSec - lookbackDays * 86400;
const signedStartSec = signedLookbackDays > 0 ? nowSec - signedLookbackDays * 86400 : 0;
const sharedStop = { captcha: false, auth: false };
const fetchDomain = async (domainUrl, kind, maxPages, reqOpts) => {
  const r = await runDirectPagination({ kind, maxPages, reqOpts, interPageMs: 250, sharedStop, failOpenOnPage0: true, currentUrl: curHref || domainUrl, currentOrigin: curOrigin });
  return {
    pageUrl: domainUrl, finalUrl: r.finalUrl || curHref || domainUrl,
    authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), captureMethod: "direct_fetch",
    responses: r.responses || [], pagesCaptured: r.pagesCaptured || 0, truncated: Boolean(r.truncated), stopReason: r.stopReason || "completed",
    ...(r.pageSizeObserved ? { pageSizeObserved: r.pageSizeObserved } : {}),
    ...(r.totalReported > 0 ? { totalReported: r.totalReported } : {}),
    ...(r.newestItemEpochSec > 0 ? { newestItemEpochSec: r.newestItemEpochSec } : {}),
    ...(r.oldestItemEpochSec > 0 ? { oldestItemEpochSec: r.oldestItemEpochSec } : {}),
    overflowSuggestedCsv: Boolean(r.truncated),
  };
};
const baseOpts = { nowSec, applyStartSec: startSec, parcelStartSec: startSec, billStartSec: startSec, pkgState: "", searchIds: [] };
const tasks = [
  () => fetchDomain(DU.goodsList, "goodsList", 10, baseOpts),
  () => fetchDomain(DU.orderList, "orderList", 10, baseOpts),
  () => fetchDomain(DU.aftersaleList, "aftersaleList", 10, baseOpts),
  () => fetchDomain(DU.parcelCenter, "parcelCenter", 10, baseOpts),
  () => signedStartSec > 0 ? fetchDomain(DU.parcelCenter, "parcelCenter", 10, { ...baseOpts, parcelStartSec: signedStartSec, pkgState: "3" }) : Promise.resolve(null),
  () => fetchDomain(DU.addressList, "addressList", 25, baseOpts),
  () => fetchDomain(DU.shippingBill, "shippingBill", 10, baseOpts),
];
const results = new Array(tasks.length).fill(null);
let nextIdx = 0;
await Promise.all([0, 1].map(async () => { while (nextIdx < tasks.length) { const i = nextIdx++; results[i] = await tasks[i](); } }));
const [goods, orders, aftersales, parcelsBase, signedParcels, addresses, bills] = results;
const parcels = signedParcels ? {
  ...parcelsBase,
  authRedirected: Boolean(parcelsBase.authRedirected || signedParcels.authRedirected),
  captchaDetected: Boolean(parcelsBase.captchaDetected || signedParcels.captchaDetected),
  responses: signedParcels.responses.length > 0 ? [...parcelsBase.responses, ...signedParcels.responses] : parcelsBase.responses,
  pagesCaptured: (parcelsBase.pagesCaptured || 0) + (signedParcels.pagesCaptured || 0),
  truncated: Boolean(parcelsBase.truncated || signedParcels.truncated),
} : parcelsBase;
const domains = [goods, orders, aftersales, parcels, addresses, bills];
return { authRedirected: domains.some((d) => Boolean(d.authRedirected)), captchaDetected: domains.some((d) => Boolean(d.captchaDetected)), goods, orders, aftersales, parcels, addresses, bills, durationMs: Date.now() - startedAt };`,
      });
    },

    async queryAftersalesByOrderIds(orderIds: readonly DoudianOutboundOrderId[]): Promise<PassiveCaptureResult> {
      const cleanIds: DoudianOutboundOrderId[] = [...new Set(assertOutboundDoudianOrderIds(orderIds))];
      const pageUrl = DOUDIAN_PAGE_URLS.aftersaleList;
      if (cleanIds.length === 0) {
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch", responses: [], pagesCaptured: 0, truncated: false, stopReason: "completed" };
      }
      return runEgoPage<PassiveCaptureResult>({
        timeoutMs: 85_000, ratePath: DOUDIAN_API_ENDPOINTS.aftersaleList, retryOnSleep: true, forensicsSource: "queryAftersalesByOrderIds",
        captchaDetect: "out",
        params: { ids: cleanIds, pageUrl: rewriteDoudianUrl(pageUrl) },
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const { ids, pageUrl } = __P;
await ensureOrigin(pageUrl);
${buildNodePacedFetchSnippet()}
${META_PARSER_JS}
${DOUDIAN_DIRECT_REQUEST_JS}
const curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return pageUrl; });
const curOrigin = (() => { try { return new URL(curHref || pageUrl).origin; } catch (e) { console.warn("[ego] parse curOrigin failed:", e?.message || e); return __P._sys.doudianOrigin; } })();
const responses = [];
let pagesCaptured = 0, totalReported = 0, truncated = false, stopReason = "completed";
for (let offset = 0; offset < ids.length; offset += 80) {
  if (offset > 0) await sleep(120);
  const chunk = ids.slice(offset, offset + 80);
  let chunkAcc = 0, chunkTotal = 0, effPageSize = 100;
  for (let idx = 0; idx < 5; idx++) {
    if (idx > 0) await sleep(100);
    const spec = buildDoudianDirectReq("aftersaleList", idx, { nowSec: 0, applyStartSec: 0, searchIds: chunk });
    const r = await safeFetchJson(spec.url, spec.init);
    if (r.captchaDetected || r.authRedirected) {
      return { pageUrl, finalUrl: curHref || pageUrl, authRedirected: Boolean(r.authRedirected), captchaDetected: Boolean(r.captchaDetected), captureMethod: "direct_fetch", responses: [], pagesCaptured: 0, truncated: true, stopReason: "empty_page" };
    }
    const meta = r.ok && checkBizOk(r.body) ? parseMeta(r.body) : null;
    if (!meta?.isList) { truncated = true; stopReason = "empty_page"; break; }
    responses.push({ url: new URL(spec.url, curOrigin).href, status: 200, body: r.body });
    pagesCaptured++; chunkAcc += meta.count;
    if (meta.total > chunkTotal) chunkTotal = meta.total;
    if (idx === 0 && chunkTotal > meta.count && meta.count > 0 && meta.count < effPageSize) effPageSize = meta.count;
    if (meta.hasMore === false || meta.count === 0) {
      if (chunkTotal > 0 && chunkAcc < chunkTotal) { truncated = true; stopReason = "empty_page"; }
      break;
    }
    if (chunkTotal > 0 ? chunkAcc >= chunkTotal : (meta.hasMore !== true && meta.count < effPageSize)) break;
    if (idx === 4 && ((chunkTotal > 0 && chunkAcc < chunkTotal) || meta.hasMore === true || (chunkTotal === 0 && meta.count >= effPageSize))) {
      truncated = true; stopReason = "max_pages_reached";
    }
  }
  if (chunkTotal > 0 && chunkAcc < chunkTotal && !truncated) {
    truncated = true;
    stopReason = "empty_page";
  }
  totalReported += chunkTotal > 0 ? chunkTotal : chunkAcc;
}
return { pageUrl, finalUrl: curHref || pageUrl, authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch", responses, pagesCaptured, truncated, stopReason, pageSizeObserved: 100, ...(totalReported > 0 ? { totalReported } : {}) };`,
      });
    },

    async drainFrontierEvents() {
      return runEgoPage<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[]; authRedirected?: boolean }>({
        timeoutMs: 25_000, retryOnSleep: true,
        params: { orderListUrl: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.orderList), frontierCfg: buildFrontierRuntimeParams() },
        buildBody: () => FRONTIER_DRAIN_PAGE_BODY_JS,
      });
    },

    async triggerExportReport({ reportKind, startSec, endSec, saveDir, resumeTaskId, lockToken }): Promise<DoudianExportTriggerResult> {
      assertBrowserLockToken(lockToken, "triggerExportReport");
      const maxSteps = reportKind === "parcels" ? 15 : 12;
      const stepDelayMs = reportKind === "parcels" ? 1500 : 2500;
      const runExportStep = (curTaskId?: string) => {
        const exportCfg = buildExportTriggerRuntimeParams({
          reportKind, startSec, endSec, saveDir,
          ...(curTaskId ? { resumeTaskId: curTaskId } : {}),
          maxPollTries: curTaskId ? 2 : 1,
          pollDelayMs: curTaskId ? 500 : 0,
        });
        exportCfg.exportPageUrl = rewriteDoudianUrl(exportCfg.exportPageUrl);
        return runEgoPage<DoudianExportTriggerResult & { fileBase64?: string }>({
          timeoutMs: 45_000, ratePath: DOUDIAN_API_ENDPOINTS.orderExport, forensicsSource: `triggerExportReport:${reportKind}`,
          captchaDetect: "export_verify",
          params: {
            orderListUrl: rewriteDoudianUrl(DOUDIAN_PAGE_URLS.orderList),
            reportKind,
            saveDir,
            exportCfg,
          },
        riskFlags: (r) => ({
          captchaDetected: r.status === "needs_human_verify" && r.verifyType !== "auth_expired",
          authRedirected: r.status === "needs_human_verify" && r.verifyType === "auth_expired",
        }),
        buildBody: () => `
await ensureOrigin(__P.orderListUrl);
${buildNodePacedFetchSnippet()}
const preSlot = await waitNodeRateSlot("${DOUDIAN_API_ENDPOINTS.orderExport}");
if (preSlot?.abortedByCaptcha) return { ok: false, reportKind: __P.reportKind, status: "needs_human_verify", verifyType: "captcha", reason: "触发抖店安全验证", exportPageUrl: "", saveDir: __P.saveDir };
return await ${evalExportTrigger(getSeededInPageRateOpts(), "__P.exportCfg")};`,
        });
      };
      let raw = await runExportStep(resumeTaskId);
      let activeTaskId = raw.taskId || resumeTaskId;
      for (let step = 1; step < maxSteps && raw.status === "queued" && activeTaskId; step++) {
        await new Promise((r) => setTimeout(r, stepDelayMs));
        raw = await runExportStep(activeTaskId);
        if (raw.taskId) activeTaskId = raw.taskId;
      }
      return finalizeExportTriggerResult(raw, reportKind, saveDir);
    },

    async probeOnlinePostDom({ locators }) {
      const pageUrl = locators.pageUrl || DOUDIAN_PAGE_URLS.onlinePost;
      return runEgoPage<OnlinePostDomProbeResult>({
        timeoutMs: 45_000, ratePath: pageUrl, retryOnSleep: true, forensicsSource: "probeOnlinePostDom",
        captchaDetect: "out", finishMode: "close_non_persistent", includeRecoverOriginHelper: true,
        params: {
          locators: rewriteLocatorsUrls(locators),
          pageUrl: rewriteDoudianUrl(pageUrl),
          recoveryOpts: { forceNavigateOnLogin: true, requireSubstring: "/logistics/online-post", postGotoWaitMs: 2500 },
        },
        riskFlags: (r) => ({ captchaDetected: r.captchaDetected, authRedirected: r.authRedirected }),
        buildBody: () => `
const LOC = __P.locators;
${buildNodePacedFetchSnippet()}
const { curHref, authBlocked, preCaptcha, navigatedToTarget } = await recoverDoudianOrigin(__P.pageUrl, __P.recoveryOpts, safeFetchJson);
if (preCaptcha) {
  return { ok: false, finalUrl: curHref || __P.pageUrl, authRedirected: false, captchaDetected: true, foundSelectors: [], missingSelectors: [], visibleRowCount: 0 };
}
if (!authBlocked && !navigatedToTarget) await sleep(300);
const finalUrl = String(await page.url());
const probe = await ${evalProbeOnlinePostDom(DOM_HELPERS_JS, "{ loc: LOC }")};
const authRedirected = Boolean(probe.authRedirected || parseHostRe(__P._sys.loginUrlRe).test(finalUrl));
return { ok: !authRedirected && !probe.captchaDetected && probe.missingSelectors.length === 0, finalUrl, authRedirected, captchaDetected: probe.captchaDetected, foundSelectors: probe.foundSelectors, missingSelectors: probe.missingSelectors, visibleRowCount: probe.visibleRowCount };`,
      });
    },
  };
}
