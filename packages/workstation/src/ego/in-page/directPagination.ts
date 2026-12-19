import { serializePageFn } from "./pageCommon.ts";

export interface DoudianDirectEndpoints {
  readonly productList: string;
  readonly orderSearchList: string;
  readonly aftersaleList: string;
  readonly parcelPackageList: string;
  readonly addressAfterSaleList: string;
  readonly addressPreCheck: string;
  readonly settlementQueryList: string;
}

interface DirectRequestConfig {
  readonly endpoints: DoudianDirectEndpoints;
  readonly clockSkewHeadroomSec: number;
  readonly defaultOrigin: string;
}

interface DirectRequestOptions {
  readonly nowSec: number;
  readonly applyStartSec?: number;
  readonly parcelStartSec?: number;
  readonly billStartSec?: number;
  readonly pkgState?: string;
  readonly searchIds?: readonly string[];
}

interface DirectRequestSpec {
  readonly url: string;
  readonly init: RequestInit;
}

interface DirectPageMeta {
  readonly total: number;
  readonly count: number;
  readonly parsedCount: number;
  readonly minSec: number | null;
  readonly maxSec: number | null;
  readonly hasMore: boolean | null;
  readonly isList: boolean;
}

interface DirectFetchResponse {
  readonly ok?: boolean;
  readonly body?: unknown;
  readonly captchaDetected?: boolean;
  readonly authRedirected?: boolean;
  readonly reason?: string;
}

interface SharedStopState {
  captcha: boolean;
  auth: boolean;
}

interface DirectPaginationConfig {
  readonly kind: string;
  readonly maxPages: number;
  readonly reqOpts: DirectRequestOptions;
  readonly paginate?: boolean;
  readonly stopBeforeSec?: number;
  readonly minPagesWatermark?: number;
  readonly interPageMs?: number;
  readonly parallelOrders?: boolean;
  readonly sharedStop?: SharedStopState | null;
  readonly failOpenOnPage0?: boolean;
  readonly currentUrl?: string;
  readonly currentOrigin?: string;
}

interface DirectCapturedResponse {
  readonly url: string;
  readonly status: number;
  readonly body: unknown;
}

interface DirectPaginationResult {
  readonly ok: boolean;
  readonly finalUrl?: string;
  readonly authRedirected: boolean;
  readonly captchaDetected: boolean;
  readonly reason?: string;
  readonly responses: DirectCapturedResponse[];
  readonly pagesCaptured?: number;
  readonly pageSizeObserved?: number;
  readonly totalReported?: number;
  readonly newestItemEpochSec?: number;
  readonly oldestItemEpochSec?: number;
  readonly truncated?: boolean;
  readonly stopReason?: string;
}

interface OnlinePostAppRules {
  readonly AFTERSALE_CLOSED_TEXT_STRIP_RE: RegExp;
  readonly isClosedDoudianChildSkuItem: (p: unknown) => boolean;
  readonly hasActiveDoudianItemAftersale: (p: unknown) => boolean;
  readonly stripSyntheticOrderSlot: (id: string) => string;
}

type GlobalWithOnlinePostRules = typeof globalThis & Record<symbol, OnlinePostAppRules>;

interface OnlinePostParsedResult {
  readonly matchedOrders: Record<string, unknown>[];
  readonly selectedOrderIds: string[];
  readonly rowRefundedOrderIds: string[];
  readonly riskAlerts: string[];
  readonly addressFingerprints: Record<string, string>;
  readonly shopOrderToTargetIds: Record<string, string[]>;
}

declare const firstNonZeroDoudianBizCode: (body: unknown) => unknown;
declare const __directCfg: DirectRequestConfig;
declare const sleepIn: ((ms: number) => Promise<void>) | undefined;
declare const isVerifyCenterActive: (() => boolean) | undefined;
declare const safeFetchJson: (url: string, init?: RequestInit) => Promise<DirectFetchResponse>;
declare const __onlinePostCfg: { readonly orderSearchListEndpoint: string };
declare const AFTERSALE_CLOSED_RE: RegExp;

const ROW_REFUND_RE = /退款中|已退款|退款成功|售后中|售后处理中|申请退货|退货中|换货中|拦截中|补寄|仲裁|退款失败|订单已关闭|交易关闭|已取消/;
const BUYER_RISK_RE = /改址|换地址|改地址|不要发|先别发|拦截|取消订单/;
const REMOTE_PROVINCE_RE = /新疆|西藏|青海|宁夏|内蒙古|海南|香港|澳门|台湾/;
const ADDR_MOD_TAG_RE = /改址|改地址|地址变更|地址修改|修改地址|地址异常|偏远|超区|停发|不可达|转寄|换地址|风控审核|平台风控|平台拦截|物流拦截|拦截中|延迟发货审核|双地址|地址不详|modify_addr|change_addr|addr_change|address_change|address_modify|remote_area|out_of_range/i;

function toSec(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.floor(v >= 1e12 ? v / 1000 : v) : null;
  const raw = String(v).trim();
  if (!raw || raw === "-" || raw === "--") return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n >= 1e12 ? n / 1000 : n) : null;
  }
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(raw);
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  const mo = Number.parseInt(m[2], 10);
  const day = Number.parseInt(m[3], 10);
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const p2 = (s: string) => String(s).padStart(2, "0");
  const ms = Date.parse(`${m[1]}-${p2(String(mo))}-${p2(String(day))}T${p2(m[4] || "00")}:${p2(m[5] || "00")}:${p2(m[6] || "00")}+08:00`);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

function parseMeta(body: unknown, kind = ""): DirectPageMeta {
  const asObj = (x: unknown): Record<string, unknown> | null =>
    x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
  const root = asObj(body);
  if (!root) return { total: 0, count: 0, parsedCount: 0, minSec: null, maxSec: null, hasMore: null, isList: false };
  const d = asObj(root.data) ?? root;
  const list = Array.isArray(d.address_list)
    ? d.address_list
    : Array.isArray(d.items)
      ? d.items
      : Array.isArray(d.list)
        ? d.list
        : Array.isArray(d.data)
          ? d.data
          : Array.isArray(root.data)
            ? root.data
            : null;
  if (!list) return { total: 0, count: 0, parsedCount: 0, minSec: null, maxSec: null, hasMore: null, isList: false };
  const addrSum = d.normal_address_count !== undefined ? Number(d.normal_address_count) : undefined;
  const rawTotal = Number(root.total ?? d.total ?? d.count ?? root.count ?? addrSum ?? 0);
  const hasMore = typeof d.has_more === "boolean" ? d.has_more : typeof root.has_more === "boolean" ? root.has_more : null;
  let parsedCount = 0;
  let minSec: number | null = null;
  let maxSec: number | null = null;
  for (const rawItem of list) {
    const item = asObj(rawItem);
    if (!item) continue;
    const asInfo = asObj(item.after_sale_info);
    const ordInfo = asObj(item.order_info);
    const isParcel = kind === "parcelCenter" || (
      !kind &&
      ("packageState" in item || "trackNo" in item || "deliveryTime" in item || "collectTime" in item || "fetchTrackingNoTime" in item || "fetch_tracking_no_time" in item || "shipTime" in item) &&
      !("settleTime" in item || "settlementTime" in item || "billTime" in item)
    );
    const cands = isParcel
      ? [
          item.deliveryTime,
          item.collectTime,
          item.signTime,
          item.updateTime,
          item.fetchTrackingNoTime,
          item.fetch_tracking_no_time,
          item.shipTime,
          item.update_time,
        ]
      : [
          asInfo?.update_time,
          asInfo?.apply_time,
          asInfo?.create_time,
          ordInfo?.update_time,
          ordInfo?.create_time,
          item.update_time,
          item.create_time,
          item.pay_time,
          item.audit_time,
          item.deliveryTime,
          item.collectTime,
          item.signTime,
          item.updateTime,
          item.fetchTrackingNoTime,
          item.fetch_tracking_no_time,
          item.shipTime,
          item.createTime,
          item.settleTime,
          item.bizTime,
          item.billTime,
          item.settlementTime,
        ];
    let best: number | null = null;
    for (const c of cands) {
      const s = toSec(c);
      if (s !== null && (best === null || s > best)) best = s;
    }
    if (best !== null) {
      parsedCount++;
      if (minSec === null || best < minSec) minSec = best;
      if (maxSec === null || best > maxSec) maxSec = best;
    }
  }
  return {
    total: Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0,
    count: list.length,
    parsedCount,
    minSec,
    maxSec,
    hasMore,
    isList: true,
  };
}

function checkBizOk(body: unknown): boolean {
  return Boolean(body && typeof body === "object" && !Array.isArray(body) && !firstNonZeroDoudianBizCode(body));
}

function buildDoudianDirectReq(kind: string, idx: number, o: DirectRequestOptions): DirectRequestSpec | null {
  const { endpoints, clockSkewHeadroomSec } = __directCfg;
  const p1 = idx + 1;
  const nowSec = o.nowSec;
  const searchIds = o.searchIds || [];
  if (kind === "goodsList") {
    return {
      url: `${endpoints.productList}?page=${idx}&pageSize=100&draft_status=0&tab=all&business_type=4&is_online=1&not_for_sale_search_type=1&from_mng=1&need_auto_rectify_info=true&need_pay_no_stock_skus=true&need_sku=1&order_field=audit_time&sort=desc&appid=1&_bid=ffa_goods`,
      init: { credentials: "include" },
    };
  }
  if (kind === "orderList") {
    return {
      url: searchIds.length > 0
        ? `${endpoints.orderSearchList}?page=${idx}&pageSize=100&tab=all&order_by=create_time&order=desc&source=shop_order_view_upgrade&order_id=${encodeURIComponent(searchIds.join(","))}`
        : `${endpoints.orderSearchList}?page=${idx}&pageSize=100&order_status=stock_up&order_by=create_time&order=desc&tab=stock_up&source=shop_order_view_upgrade`,
      init: { credentials: "include" },
    };
  }
  if (kind === "aftersaleList") {
    const afEndSec = nowSec + clockSkewHeadroomSec;
    const afStartSec = Math.max(o.applyStartSec ?? 0, afEndSec - 30 * 86400);
    return {
      url: `${endpoints.aftersaleList}?appid=1&_bid=ffa_aftersale&aid=4272&aftersale_platform_source=fxg&page=${p1}&pageSize=100`,
      init: {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pageSize: 100,
          page: p1,
          order_by: ["apply_time desc"],
          conf_version: "v13",
          search_receiver: "",
          after_sale_status: "",
          after_sale_type: "",
          shop_hit_gray_info: { list_v1: { hit: true } },
          ...(searchIds.length > 0 ? { search_id: searchIds.join(",") } : { apply_time_start: afStartSec, apply_time_end: afEndSec }),
        }),
      },
    };
  }
  if (kind === "parcelCenter") {
    return {
      url: `${endpoints.parcelPackageList}?deliveryTimeStart=${o.parcelStartSec ?? 0}&deliveryTimeEnd=${nowSec + clockSkewHeadroomSec}&orderColumn=delivery_time&orderType=2&queryType=0&hasCompensationAmount=0&exceptionSubType=${o.pkgState ? `&packageState=${encodeURIComponent(o.pkgState)}` : ""}&page=${p1}&pageSize=100&appid=1`,
      init: { credentials: "include", headers: { "Package-Version": "v4" } },
    };
  }
  if (kind === "addressList") {
    return {
      url: `${endpoints.addressAfterSaleList}?sort=1&page=${p1}&pageSize=200&abnormal_address=0&_bid=ffa_order&aid=4272`,
      init: { credentials: "include" },
    };
  }
  if (kind === "shippingBill") {
    const billStartSec = o.billStartSec ?? 0;
    return {
      url: `${endpoints.settlementQueryList}?page=${p1}&pageSize=200&bizCodes=ONLINE-DELIVER${billStartSec > 0 ? `&settleTimeStart=${billStartSec}&settleTimeEnd=${nowSec + clockSkewHeadroomSec}` : ""}&_bid=settlement_fxg`,
      init: { credentials: "include" },
    };
  }
  return null;
}

async function runDirectPagination(cfg: DirectPaginationConfig): Promise<DirectPaginationResult> {
  const { endpoints, defaultOrigin } = __directCfg;
  const {
    kind,
    maxPages,
    reqOpts,
    paginate = true,
    stopBeforeSec = 0,
    minPagesWatermark = 1,
    interPageMs = 140,
    parallelOrders = false,
    sharedStop = null,
    failOpenOnPage0 = false,
  } = cfg;
  const curHref = cfg.currentUrl
    ? String(cfg.currentUrl)
    : (() => {
        try {
          return typeof location !== "undefined" && location.href ? location.href : "";
        } catch (err) {
          console.warn("[ego] read location.href failed:", err instanceof Error ? err.message : String(err));
          return "";
        }
      })();
  const curOrigin = cfg.currentOrigin
    ? String(cfg.currentOrigin)
    : (() => {
        try {
          return typeof location !== "undefined" && location.origin ? location.origin : defaultOrigin;
        } catch (err) {
          console.warn("[ego] read location.origin failed:", err instanceof Error ? err.message : String(err));
          return defaultOrigin;
        }
      })();
  const sleepFn = typeof sleepIn === "function" ? sleepIn : (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const pageSize = kind === "shippingBill" || kind === "addressList" ? 200 : 100;
  const pageLimit = paginate ? Math.max(1, maxPages) : 1;
  const responses: DirectCapturedResponse[] = [];
  const seenOrderIds = new Set<string>();
  let accCount = 0;
  let maxTotal = 0;
  let pagesCaptured = 0;
  let newestItemEpochSec = 0;
  let oldestItemEpochSec = 0;
  let prevPageMaxSec: number | null = null;
  let descendingMonotonic = true;
  let truncated = false;
  let stopReason = "completed";
  const asObj = (x: unknown): Record<string, unknown> | null =>
    x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
  const collectOrderIds = (body: unknown) => {
    if (kind !== "orderList") return;
    const root = asObj(body);
    if (!root) return;
    const nested = asObj(root.data);
    const rawItems = Array.isArray(root.data) ? root.data : nested && Array.isArray(nested.list) ? nested.list : null;
    if (!rawItems) return;
    for (const rawItem of rawItems) {
      const item = asObj(rawItem);
      if (!item) continue;
      const oid = String(item.sku_order_id ?? item.order_id ?? item.shop_order_id ?? item.id ?? "").trim();
      if (oid) seenOrderIds.add(oid);
    }
  };
  const riskOut = (auth: boolean | undefined, cap: boolean | undefined, reason: string): DirectPaginationResult => {
    if (sharedStop) {
      if (cap) sharedStop.captcha = true;
      if (auth) sharedStop.auth = true;
    }
    return {
      ok: false,
      finalUrl: curHref,
      authRedirected: Boolean(auth),
      captchaDetected: Boolean(cap),
      reason,
      responses: [],
      pagesCaptured: 0,
      truncated: true,
      stopReason: "empty_page",
    };
  };
  const checkSharedStop = (): DirectPaginationResult | null => {
    if (!sharedStop) return null;
    if (typeof isVerifyCenterActive === "function" && isVerifyCenterActive()) sharedStop.captcha = true;
    return sharedStop.captcha || sharedStop.auth ? riskOut(sharedStop.auth, sharedStop.captcha, "shared_risk_stop") : null;
  };
  const recordPage = (reqUrl: string, body: unknown, meta: DirectPageMeta) => {
    responses.push({ url: new URL(reqUrl, curOrigin).href, status: 200, body });
    collectOrderIds(body);
    pagesCaptured++;
    accCount += meta.count;
    if (meta.total > maxTotal) maxTotal = meta.total;
    if (meta.maxSec !== null && (newestItemEpochSec === 0 || meta.maxSec > newestItemEpochSec)) newestItemEpochSec = meta.maxSec;
    if (meta.minSec !== null && (oldestItemEpochSec === 0 || meta.minSec < oldestItemEpochSec)) oldestItemEpochSec = meta.minSec;
    if (meta.maxSec !== null) {
      if (prevPageMaxSec !== null && meta.maxSec > prevPageMaxSec + 300) descendingMonotonic = false;
      prevPageMaxSec = meta.maxSec;
    }
  };
  const allowWm = kind !== "aftersaleList" && kind !== "goodsList" && kind !== "addressList" && !(kind === "parcelCenter" && reqOpts.pkgState === "3");
  const hitWm = (m: DirectPageMeta) =>
    allowWm && stopBeforeSec > 0 && pagesCaptured >= minPagesWatermark && descendingMonotonic && m.count > 0 && m.parsedCount === m.count && m.maxSec !== null && m.maxSec < stopBeforeSec;
  const isComplete = (m: DirectPageMeta) =>
    m.count === 0 || (kind === "aftersaleList" && m.hasMore === false) || (maxTotal > 0 && accCount >= maxTotal) || (maxTotal === 0 && m.count < pageSize && m.hasMore !== true);
  const applyCompleteStop = (m: DirectPageMeta) => {
    if ((m.count === 0 || m.hasMore === false) && maxTotal > 0 && accCount < maxTotal) {
      truncated = true;
      stopReason = "empty_page";
    } else {
      stopReason = "completed";
      truncated = false;
    }
  };

  const stopped0 = checkSharedStop();
  if (stopped0) return stopped0;
  const spec0 = buildDoudianDirectReq(kind, 0, reqOpts);
  if (!spec0) return { ok: false, reason: "unsupported_kind", captchaDetected: false, authRedirected: false, responses: [] };
  const r0 = await safeFetchJson(spec0.url, spec0.init);
  if (r0.captchaDetected || r0.authRedirected) return riskOut(r0.authRedirected, r0.captchaDetected, r0.reason || "risk_or_auth");
  const m0 = r0.ok && checkBizOk(r0.body) ? parseMeta(r0.body, kind) : null;
  if (!m0?.isList) {
    if (failOpenOnPage0) {
      return {
        ok: true,
        finalUrl: curHref,
        authRedirected: false,
        captchaDetected: false,
        responses: [],
        pagesCaptured: 0,
        pageSizeObserved: pageSize,
        totalReported: 0,
        newestItemEpochSec: 0,
        oldestItemEpochSec: 0,
        truncated: false,
        stopReason: "completed",
      };
    }
    return { ok: false, finalUrl: curHref, captchaDetected: false, authRedirected: false, reason: r0.reason || "biz_or_missing_list", responses: [] };
  }
  recordPage(spec0.url, r0.body, m0);

  if (kind === "addressList") {
    const preUrl = `${endpoints.addressPreCheck}?_bid=ffa_order&aid=4272`;
    const stoppedPre = checkSharedStop();
    if (stoppedPre) return stoppedPre;
    const preRes = await safeFetchJson(preUrl, { credentials: "include" });
    if (preRes.captchaDetected || preRes.authRedirected) return riskOut(preRes.authRedirected, preRes.captchaDetected, preRes.reason || "precheck_risk");
    if (preRes.ok && preRes.body && typeof preRes.body === "object") {
      responses.push({ url: new URL(preUrl, curOrigin).href, status: 200, body: preRes.body });
    }
  }

  const actualPageSize = m0.count > 0 && m0.count < pageSize ? m0.count : pageSize;

  let done = false;
  if (hitWm(m0) && paginate) {
    stopReason = "watermark_reached";
    done = true;
  } else if (isComplete(m0)) {
    applyCompleteStop(m0);
    done = true;
  } else if (pageLimit <= 1) {
    if (paginate && ((maxTotal > 0 && accCount < maxTotal) || (maxTotal === 0 && m0.count >= actualPageSize))) {
      stopReason = "max_pages_reached";
      truncated = true;
    }
    done = true;
  }

  if (!done && parallelOrders && kind === "orderList" && maxTotal > actualPageSize && pageLimit > 1) {
    let totalNeeded = Math.min(pageLimit, Math.ceil(maxTotal / actualPageSize));
    for (let s = 1; s < totalNeeded && !done; ) {
      let stopped = checkSharedStop();
      if (stopped) return stopped;
      await sleepFn(120);
      stopped = checkSharedStop();
      if (stopped) return stopped;
      const batchLen = Math.min(2, totalNeeded - s);
      const specs: DirectRequestSpec[] = [];
      for (let k = 0; k < batchLen; k++) {
        const sp = buildDoudianDirectReq(kind, s + k, reqOpts);
        if (sp) specs.push(sp);
      }
      s += batchLen;
      const batchRes = await Promise.all(specs.map((sp) => safeFetchJson(sp.url, sp.init)));
      for (let k = 0; k < batchRes.length; k++) {
        const r = batchRes[k];
        const batchSpec = specs[k];
        if (!r || !batchSpec) continue;
        if (r.captchaDetected || r.authRedirected) return riskOut(r.authRedirected, r.captchaDetected, r.reason || "mid_pagination_risk");
        const m = r.ok && checkBizOk(r.body) ? parseMeta(r.body, kind) : null;
        if (!m?.isList) {
          truncated = true;
          stopReason = "empty_page";
          done = true;
          break;
        }
        recordPage(batchSpec.url, r.body, m);
        totalNeeded = Math.min(pageLimit, Math.ceil(maxTotal / actualPageSize));
        if (hitWm(m)) {
          stopReason = "watermark_reached";
          truncated = false;
          done = true;
          break;
        }
        if (m.count === 0) {
          if (maxTotal > 0 && accCount < maxTotal) {
            truncated = true;
            stopReason = "empty_page";
          }
          done = true;
          break;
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
        if (sp0 && r0Fresh && r0Fresh.ok && checkBizOk(r0Fresh.body)) {
          const m0Fresh = parseMeta(r0Fresh.body, kind);
          if (m0Fresh.isList && m0Fresh.total > 0) {
            const pagesBeforeRecheck = pagesCaptured;
            const shrinkDelta = maxTotal - m0Fresh.total;
            responses.push({ url: new URL(sp0.url, curOrigin).href, status: 200, body: r0Fresh.body });
            collectOrderIds(r0Fresh.body);
            const observedUnique = seenOrderIds.size > 0 ? seenOrderIds.size : accCount;
            if (observedUnique >= m0Fresh.total && (pagesBeforeRecheck <= 2 || shrinkDelta <= 1)) {
              maxTotal = m0Fresh.total;
              truncated = false;
              stopReason = "completed";
              jitterResolved = true;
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
      let stopped = checkSharedStop();
      if (stopped) return stopped;
      await sleepFn(interPageMs);
      stopped = checkSharedStop();
      if (stopped) return stopped;
      const sp = buildDoudianDirectReq(kind, idx, reqOpts);
      if (!sp) break;
      const r = await safeFetchJson(sp.url, sp.init);
      if (r.captchaDetected || r.authRedirected) return riskOut(r.authRedirected, r.captchaDetected, r.reason || "mid_pagination_risk");
      const m = r.ok && checkBizOk(r.body) ? parseMeta(r.body, kind) : null;
      if (!m?.isList) {
        truncated = true;
        stopReason = "empty_page";
        break;
      }
      recordPage(sp.url, r.body, m);
      if (hitWm(m) && paginate) {
        stopReason = "watermark_reached";
        truncated = false;
        break;
      }
      if (isComplete(m)) {
        applyCompleteStop(m);
        break;
      }
      if (pagesCaptured >= pageLimit && paginate && ((maxTotal > 0 && accCount < maxTotal) || (maxTotal === 0 && (m.count >= actualPageSize || m.hasMore === true)))) {
        stopReason = "max_pages_reached";
        truncated = true;
      }
    }
  }
  return {
    ok: true,
    finalUrl: curHref,
    authRedirected: false,
    captchaDetected: false,
    responses,
    pagesCaptured,
    pageSizeObserved: actualPageSize,
    totalReported: maxTotal,
    newestItemEpochSec,
    oldestItemEpochSec,
    truncated,
    stopReason,
  };
}

function buildOnlinePostSearchUrl(searchIds: readonly string[], page = 0): string {
  return `${__onlinePostCfg.orderSearchListEndpoint}?appid=1&source=online_send&deliver_type=5&tab=stock_up&order_status=stock_up&scene=1&page=${page}&pageSize=100&aftersale_status=1&order_id=${encodeURIComponent(searchIds.join(","))}&receiver_address=%5B%5D&_bid=ffa_order&aid=4272`;
}

function extractAddrPart(v: unknown): string {
  if (!v) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    return String(obj.name ?? obj.text ?? obj.label ?? obj.value ?? "").trim();
  }
  return "";
}

function extractTagTexts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t === "string" || typeof t === "number") {
      const s = String(t).trim();
      if (s) out.push(s);
    } else if (t && typeof t === "object") {
      const obj = t as Record<string, unknown>;
      const ps = [obj.text, obj.name, obj.tag_name, obj.label, obj.desc, obj.key, obj.type, obj.code, obj.value]
        .map((x) => (x === undefined || x === null ? "" : String(x).trim()))
        .filter(Boolean);
      if (ps.length > 0) out.push(ps.join(":"));
    }
  }
  return [...new Set(out)].sort();
}

function flattenObjectStrings(val: unknown, depth = 0): string[] {
  if (!val || depth > 4) return [];
  if (typeof val === "string") return val.trim() ? [val.trim()] : [];
  if (Array.isArray(val)) return val.flatMap((x) => flattenObjectStrings(x, depth + 1));
  if (typeof val === "object") {
    return Object.entries(val)
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([k, v]) => flattenObjectStrings(v, depth + 1).map((s) => `${k}=${s}`));
  }
  return [];
}

function isClosedChildSkuItem(p: unknown): boolean {
  const rules = (globalThis as GlobalWithOnlinePostRules)[Symbol.for("app.rules.v1")];
  if (!rules) throw new Error("app.rules.v1 missing");
  return rules.isClosedDoudianChildSkuItem(p);
}

function hasActiveItemAftersale(p: unknown): boolean {
  const rules = (globalThis as GlobalWithOnlinePostRules)[Symbol.for("app.rules.v1")];
  if (!rules) throw new Error("app.rules.v1 missing");
  return rules.hasActiveDoudianItemAftersale(p);
}

function hasUnseenOnlinePostTargets(
  rowsList: readonly unknown[],
  targetIds: readonly string[],
  searchIds: readonly string[],
): boolean {
  const rules = (globalThis as GlobalWithOnlinePostRules)[Symbol.for("app.rules.v1")];
  if (!rules) throw new Error("app.rules.v1 missing");
  const seenShop = new Set<string>();
  const seenAny = new Set<string>();
  for (const rawOrd of rowsList) {
    if (!rawOrd || typeof rawOrd !== "object") continue;
    const o = rawOrd as Record<string, unknown>;
    const sid = String(o.shop_order_id || o.order_id || "").trim();
    if (sid) {
      seenShop.add(sid);
      seenAny.add(sid);
    }
    for (const rawItem of Array.isArray(o.product_item) ? o.product_item : []) {
      const p = rawItem && typeof rawItem === "object" ? (rawItem as Record<string, unknown>) : null;
      const cid = String(p?.item_order_id || p?.sku_order_id || p?.sub_order_id || p?.order_id || "").trim();
      if (cid) seenAny.add(cid);
    }
  }
  return searchIds.some((id) => !seenShop.has(id))
    || targetIds.some((id) => {
      const cleanId = String(id || "").trim();
      const baseId = rules.stripSyntheticOrderSlot(cleanId);
      return !seenAny.has(id) && !(baseId !== cleanId && seenShop.has(baseId));
    });
}

function parseOnlinePostOrders(
  body: unknown,
  targetSet: ReadonlySet<string>,
  knownRefundSet: ReadonlySet<string> | null | undefined,
  includeContactInFp = true,
): OnlinePostParsedResult {
  const rules = (globalThis as GlobalWithOnlinePostRules)[Symbol.for("app.rules.v1")];
  if (!rules) throw new Error("app.rules.v1 missing");
  const asObj = (x: unknown): Record<string, unknown> | null =>
    x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
  const root = asObj(body);
  const list = Array.isArray(root?.data) ? root.data : [];
  const matchedOrders: Record<string, unknown>[] = [];
  const selectedOrderIds: string[] = [];
  const rowRefundedOrderIds: string[] = [];
  const riskAlerts: string[] = [];
  const addressFingerprints: Record<string, string> = {};
  const shopOrderToTargetIds: Record<string, string[]> = {};
  const targetsByStrippedParent = new Map<string, string[]>();
  for (const tid of targetSet) {
    const cleanTid = String(tid || "").trim();
    const base = rules.stripSyntheticOrderSlot(cleanTid);
    if (!cleanTid || base === cleanTid) continue;
    const arr = targetsByStrippedParent.get(base);
    if (arr) arr.push(cleanTid);
    else targetsByStrippedParent.set(base, [cleanTid]);
  }
  for (const rawOrd of list) {
    const ord = asObj(rawOrd);
    if (!ord) continue;
    const shopOrderId = String(ord.shop_order_id || "").trim();
    const items = Array.isArray(ord.product_item) ? ord.product_item : [];
    const itemEntries = items.map((rawItem) => {
      const p = asObj(rawItem);
      const rawCid = String(p?.item_order_id || p?.sku_order_id || p?.sub_order_id || p?.order_id || "").trim();
      const effId = rawCid || (items.length === 1 ? shopOrderId : "");
      return { item: rawItem, rawCid, effId, closed: isClosedChildSkuItem(rawItem), activeAftersale: hasActiveItemAftersale(rawItem) };
    });
    const matchedEntrySet = new Set<(typeof itemEntries)[number]>();
    const matchedChildIds: string[] = [];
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
      riskAlerts.push(`父单 ${shopOrderId || unmatchedSyntheticTargets[0]} 命中历史合成子单号（${unmatchedSyntheticTargets.join(",")}），缺少真实子单号映射，禁止在线寄件提交（Fail-Closed）`);
      continue;
    }
    if (!matchedParent && uniqueMatchedChildIds.length === 0) continue;
    const hitIds = matchedParent
      ? [...new Set([...uniqueMatchedChildIds, shopOrderId])]
      : uniqueMatchedChildIds;
    const statusInfo = asObj(ord.order_status_info);
    const ordStatusText = String(statusInfo?.order_status_text || "");
    const cleanOrdStatusText = ordStatusText.replace(AFTERSALE_CLOSED_RE, "");
    const checkedEntries = !matchedParent && matchedEntrySet.size > 0 ? [...matchedEntrySet] : itemEntries;
    const hasItemRefundOrClosed = checkedEntries.some((e) => e.closed || e.activeAftersale);
    const ordStatusClosed = ROW_REFUND_RE.test(cleanOrdStatusText) || /^已关闭$/.test(cleanOrdStatusText.trim());
    const isRefunded = Number(ord.order_status ?? 2) !== 2 || hasItemRefundOrClosed || ordStatusClosed
      || Boolean(knownRefundSet && (hitIds.some((id) => knownRefundSet.has(id) || knownRefundSet.has(rules.stripSyntheticOrderSlot(id))) || (shopOrderId && knownRefundSet.has(shopOrderId))));
    if (isRefunded) {
      rowRefundedOrderIds.push(...hitIds);
      continue;
    }
    const labelId = shopOrderId || hitIds[0] || "";
    if (items.length > 1) {
      const activeEntries = itemEntries.filter((e) => !e.closed);
      const seenActiveCids = new Set<string>();
      let invalidMultiChildIds = false;
      for (const e of activeEntries) {
        if (!e.rawCid || e.rawCid === shopOrderId || seenActiveCids.has(e.rawCid)) {
          invalidMultiChildIds = true;
          break;
        }
        seenActiveCids.add(e.rawCid);
      }
      if (invalidMultiChildIds) {
        riskAlerts.push(`多商品父单 ${labelId} 缺少唯一真实子订单号（item_order_id / sku_order_id），禁止在线寄件提交（Fail-Closed）`);
        continue;
      }
    }
    if (!matchedParent && itemEntries.length > 0) {
      const uncoveredSiblings = itemEntries.filter((e) => !matchedEntrySet.has(e) && !e.closed);
      if (uncoveredSiblings.length > 0) {
        const siblingLabels = uncoveredSiblings.map((e) => e.effId || "未知子单").slice(0, 5);
        riskAlerts.push(`父单 ${labelId} 存在未纳入本批的在途兄弟子单（${siblingLabels.join(",")}），禁止整单提交`);
        continue;
      }
    }
    const buyerWords = String(ord.buyer_words || "").trim();
    const buyerRiskHit = buyerWords ? BUYER_RISK_RE.exec(buyerWords) : null;
    if (buyerRiskHit?.[0]) riskAlerts.push(`订单 ${labelId} 买家留言含改址/改电话/风险关键词（${buyerRiskHit[0]}），请人工核对`);
    const rec = asObj(ord.receiver_info) ?? {};
    const pa = asObj(rec.post_addr) ?? asObj(ord.post_addr) ?? {};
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
    if (remHit?.[0]) riskAlerts.push(`订单 ${labelId} 收货地址位于偏远/特殊地区（${remHit[0]}），禁止自动发件`);
    if (trParts.length > 0 || trRaw === true) riskAlerts.push(`订单 ${labelId} 存在转寄/改址记录（transfer_receiver_info），禁止自动发件`);
    const modTag = [...at, ...st].find((tag) => ADDR_MOD_TAG_RE.test(tag));
    if (modTag) riskAlerts.push(`订单 ${labelId} 存在地址风险/改址标签（${modTag.slice(0, 40)}），禁止自动发件`);
    const fp = JSON.stringify(
      includeContactInFp
        ? { p, c, t, s, d, n: String(rec.post_receiver ?? rec.receiver_name ?? "").trim(), m: String(rec.post_tel ?? rec.mobile ?? "").trim(), tr, at, st }
        : { p, c, t, s, d, tr, at, st },
    );
    if (shopOrderId) {
      addressFingerprints[shopOrderId] = fp;
      shopOrderToTargetIds[shopOrderId] = [...new Set([...(shopOrderToTargetIds[shopOrderId] || []), ...hitIds])];
    }
    for (const id of hitIds) addressFingerprints[id] = fp;
    matchedOrders.push(ord);
    selectedOrderIds.push(...hitIds);
  }
  return {
    matchedOrders,
    selectedOrderIds: [...new Set(selectedOrderIds)],
    rowRefundedOrderIds: [...new Set(rowRefundedOrderIds)],
    riskAlerts,
    addressFingerprints,
    shopOrderToTargetIds,
  };
}

export function buildMetaParserSnippet(bizCodeJsSnippet: string): string {
  return [
    bizCodeJsSnippet,
    serializePageFn(toSec),
    serializePageFn(parseMeta),
    serializePageFn(checkBizOk),
  ].join("\n");
}

export function buildDoudianDirectRequestSnippet(params: {
  endpoints: DoudianDirectEndpoints;
  clockSkewHeadroomSec: number;
  defaultOrigin: string;
}): string {
  const cfg: DirectRequestConfig = {
    endpoints: params.endpoints,
    clockSkewHeadroomSec: params.clockSkewHeadroomSec,
    defaultOrigin: params.defaultOrigin,
  };
  return [
    `const __directCfg = ${JSON.stringify(cfg)};`,
    serializePageFn(buildDoudianDirectReq),
    serializePageFn(runDirectPagination),
  ].join("\n");
}

export function buildOnlinePostOrderParserSnippet(params: {
  sharedRulesJs: string;
  orderSearchListEndpoint: string;
}): string {
  return [
    params.sharedRulesJs,
    `const __onlinePostCfg = ${JSON.stringify({ orderSearchListEndpoint: params.orderSearchListEndpoint })};`,
    `const ROW_REFUND_RE = ${ROW_REFUND_RE.toString()};`,
    `const AFTERSALE_CLOSED_RE = globalThis[Symbol.for("app.rules.v1")].AFTERSALE_CLOSED_TEXT_STRIP_RE;`,
    `const BUYER_RISK_RE = ${BUYER_RISK_RE.toString()};`,
    `const REMOTE_PROVINCE_RE = ${REMOTE_PROVINCE_RE.toString()};`,
    `const ADDR_MOD_TAG_RE = ${ADDR_MOD_TAG_RE.toString()};`,
    serializePageFn(buildOnlinePostSearchUrl),
    serializePageFn(extractAddrPart),
    serializePageFn(extractTagTexts),
    serializePageFn(flattenObjectStrings),
    serializePageFn(isClosedChildSkuItem),
    serializePageFn(hasActiveItemAftersale),
    serializePageFn(hasUnseenOnlinePostTargets),
    serializePageFn(parseOnlinePostOrders),
  ].join("\n");
}
