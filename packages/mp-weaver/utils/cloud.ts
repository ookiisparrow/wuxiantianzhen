/// <reference path="../typings/wx.d.ts" />

export interface WeaverAddressDoc {
  _id?: string;
  contactName?: string;
  contactPhone?: string;
  province?: string;
  city?: string;
  district?: string;
  detail?: string;
}

export type NormalizedWeChatAddress = Required<Omit<WeaverAddressDoc, "_id">>;

export interface WeaverPackageRaw {
  _id: string;
  channel?: "mp_wechat" | "douyin_online";
  status: string;
  queueSeq?: number;
  reviewMode?: string;
  isReadyStockReuse?: boolean;
  bagQrCode?: string;
  dueAt?: number;
  offerExpireAt?: number;
  buyerProvince?: string;
  buyerCity?: string;
  latestRejectPartTags?: string[];
  latestRejectReason?: string;
  earlyRefundPendingAt?: number;
  aftersaleState?: string;
  aftersaleNote?: string;
  shipmentPreview?: {
    status?: string;
    trackingNo?: string;
    carrierCode?: string;
    courierName?: string;
    courierPhone?: string;
    stationPhone?: string;
    expectedPickupText?: string;
    dispatchEligibleAt?: number;
    reshipRequestedAt?: number;
    autoReshipCount?: number;
    labelVerifiedAt?: number;
  };
  itemsSnapshot?: Array<{ skuCode?: string; skuName?: string; qty?: number; craftFeeFen?: number; yarnBomSnapshot?: Array<{ yarnCode?: string; consumedG?: number }> }>;
}

export interface WeaverDashboardData {
  user?: {
    _id?: string;
    phone?: string;
    realName?: string;
    bankName?: string;
    bankCardMasked?: string;
    hasBankCard?: boolean;
    weaverNo?: string;
    funnelStage?: string;
    acceptingOrders?: boolean;
    pauseUntil?: number;
    defaultSendAddrId?: string;
    shippingMode?: "auto_pickup" | "self_dropoff";
  };
  defaultAddress?: WeaverAddressDoc | null;
  funnel?: {
    stage: string;
    portfolioSubmitted?: boolean;
    portfolioApproved?: boolean;
    portfolioRejected?: boolean;
    portfolioRejectReason?: string;
    examSampleCode?: string;
    trialSubmitted?: boolean;
    trialReviewStatus?: string | null;
    trialRejected?: boolean;
    trialRejectReason?: string;
    sampleShippingMode?: string;
    sampleTrackingNo?: string;
    samplePickupWindow?: string;
    samplePickupCode?: string;
    sampleShippedAt?: number;
    sampleWarehouse?: WeaverAddressDoc;
    cooldownUntil?: number;
    canReapply?: boolean;
  } | null;
  account?: { payableBalanceFen?: number; pendingConfirmFen?: number; monthEarnedFen?: number };
  incomeEntries?: Array<{ packageId: string; title?: string; qty?: number; craftFeeFen?: number; status?: string }>;
  starterKit?: { status?: string; trackingNo?: string } | null;
  yarnSummary?: { redeemableSkeins?: number; minShipSkeins?: number; savedYarnDraft?: Record<string, number> };
  baseYarns?: Array<{ _id: string; name?: string }>;
  packages?: WeaverPackageRaw[];
  yarnClaims?: Array<{ _id: string; status: string; items?: Array<{ yarnCode?: string; qty?: number }> }>;
}

export interface ReviewerSession {
  token: string;
  expiresAt: number;
  reviewer: {
    _id: string;
    username: string;
    displayName: string;
    todayCount?: number;
    totalCount?: number;
    exquisiteCount?: number;
    passCount?: number;
    rejectCount?: number;
  };
}

type CloudResult<T = any> = { ok: boolean; data?: T; code?: string; message?: string };
type SubscribeState = { synced: boolean; mainSwitch: boolean; itemSettings: Record<string, string> };

const REVIEWER_SESSION_KEY = "wxtz_reviewer_session";
const SUB_LAST_PROMPT_KEY = "wxtz_weaver_last_sub_prompt_at";
const SUB_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const READ_ONLY_ACTIONS = new Set(["weaver.dashboard", "weaver.getHeadPattern", "weaver.getPatternSignedUrl", "weaver.myTickets"]);

const getGd = (): Record<string, any> | undefined => (typeof getApp === "function" ? getApp()?.globalData : undefined);
const apiErr = (msg: string, code?: string): Error & { code?: string } => Object.assign(new Error(msg), code ? { code } : {});

export const isWeChatCancelError = (err: unknown): boolean =>
  String((err as any)?.errMsg || (err as any)?.message || "").toLowerCase().includes("cancel");

export function normalizePhoneDigits(raw: string): string {
  const d = String(raw || "").replace(/\D+/g, "");
  return (d.length === 13 && d.startsWith("86") ? d.slice(2) : d).slice(0, 11);
}

export const fenToYuanText = (fen: number | undefined | null): string =>
  (typeof fen === "number" && Number.isFinite(fen) ? fen / 100 : 0).toFixed(2);

export function initWeaverCloudRuntime(globalData: Record<string, any>): void {
  if (!wx?.cloud) return;
  const resourceAppid = String(globalData?.cloudResourceAppid || "").trim();
  const resourceEnv = String(globalData?.cloudEnvId || "").trim();
  if (resourceAppid && resourceEnv && typeof wx.cloud.Cloud === "function") {
    const shared = new wx.cloud.Cloud({ resourceAppid, resourceEnv });
    globalData._cloudInstance = shared;
    globalData._cloudInitPromise = Promise.resolve(shared.init())
      .then(() => shared)
      .catch((err) => {
        globalData._cloudInitPromise = null;
        globalData._cloudInstance = null;
        throw err;
      });
    return;
  }
  wx.cloud.init({ ...(resourceEnv ? { env: resourceEnv } : {}), traceUser: true });
}

async function getCloudClient(): Promise<any> {
  const gd = getGd();
  if (gd?._cloudInitPromise) return gd._cloudInitPromise;
  if (gd && !gd._cloudInstance && gd.cloudResourceAppid && gd.cloudEnvId && wx?.cloud?.Cloud) {
    initWeaverCloudRuntime(gd);
    if (gd._cloudInitPromise) return gd._cloudInitPromise;
  }
  const client = gd?._cloudInstance || wx?.cloud;
  if (!client || typeof client.callFunction !== "function") throw apiErr("云服务暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  return client;
}

function postLocalDev<T>(apiUrl: string, data: Record<string, unknown>): Promise<CloudResult<T>> {
  return new Promise((resolve, reject) => {
    wx.request({
      url: apiUrl,
      method: "POST",
      header: { "Content-Type": "application/json" },
      timeout: 15_000,
      data,
      success(res: any) {
        const p = res?.data;
        if (typeof res?.statusCode === "number" && res.statusCode >= 400) {
          return reject(apiErr(typeof p?.message === "string" ? p.message : `请求失败 (${res.statusCode})`, typeof p?.code === "string" ? p.code : "HTTP_ERROR"));
        }
        if (!p || typeof p !== "object") return reject(apiErr("服务端返回数据格式异常，请稍后重试", "INVALID_RESPONSE"));
        resolve(p as CloudResult<T>);
      },
      fail(err: any) {
        const raw = String(err?.errMsg || "");
        reject(apiErr(
          raw.includes("url not in domain list")
            ? "手机预览请先点右上角「···」选「打开调试」，重启后即可连上电脑联调服务"
            : raw || "无法连接本机联调服务，请确认手机和电脑在同一 Wi-Fi 并已运行 npm run dev",
          "NETWORK_ERROR",
        ));
      },
    });
  });
}

async function dispatchApi<T>(action: string, payload: Record<string, unknown>, opts: { silent?: boolean }, extra: Record<string, unknown> = {}): Promise<T> {
  const dev = getGd()?.localDev;
  let body: CloudResult<T>;
  try {
    if (dev?.enabled && dev.apiUrl) {
      body = await postLocalDev<T>(dev.apiUrl, { action, app: "mp-weaver", openid: dev.openid || "oid_w_live_01", ...extra, payload });
    } else {
      const res = await (await getCloudClient()).callFunction({ name: "wxtz-api", data: { action, app: "mp-weaver", ...extra, payload } });
      body = (res?.result && typeof res.result === "object" ? res.result : {}) as CloudResult<T>;
    }
  } catch (err: any) {
    const e = apiErr(err?.message || "网络异常，请稍后重试", err?.code || "NETWORK_ERROR");
    if (!opts.silent) wx?.showToast?.({ title: e.message, icon: "none", duration: 2600 });
    throw e;
  }
  if (!body.ok) {
    const msg = body.message || "请求失败，请稍后重试";
    if (!opts.silent) wx?.showToast?.({ title: msg, icon: "none", duration: 2600 });
    throw apiErr(msg, body.code);
  }
  return body.data as T;
}

const cacheKeyForDash = (): string => (getGd()?.localDev?.enabled ? String(getGd()?.localDev?.openid || "oid_w_live_01") : "__wx__");

export function invalidateWeaverDashboardCache(): void {
  const gd = getGd();
  if (!gd) return;
  gd._dashboardCache = null;
  gd._dashboardInFlight = null;
  gd.cachedPackages = null;
  gd.cachedPackagesAt = 0;
  gd._dashboardCacheVersion = (Number(gd._dashboardCacheVersion) || 0) + 1;
}

export function getCachedWeaverDashboard(maxAgeMs = 60_000): WeaverDashboardData | null {
  const entry = getGd()?._dashboardCache as { key: string; data: WeaverDashboardData; fetchedAt: number } | null | undefined;
  return entry && entry.key === cacheKeyForDash() && Date.now() - entry.fetchedAt <= maxAgeMs ? entry.data : null;
}

export async function fetchWeaverDashboard(opts: { useCache?: boolean; maxAgeMs?: number; silent?: boolean } = {}): Promise<WeaverDashboardData> {
  const gd = getGd();
  const key = cacheKeyForDash();
  if (opts.useCache) {
    const hit = getCachedWeaverDashboard(opts.maxAgeMs ?? 10_000);
    if (hit) return hit;
  }
  if (gd?._dashboardInFlight?.key === key) return gd._dashboardInFlight.promise as Promise<WeaverDashboardData>;
  const ver = Number(gd?._dashboardCacheVersion) || 0;
  const req = callWeaverCloud<WeaverDashboardData>("weaver.dashboard", {}, { silent: opts.silent })
    .then((data) => {
      if (gd && (Number(gd._dashboardCacheVersion) || 0) === ver) gd._dashboardCache = { key, data, fetchedAt: Date.now() };
      return data;
    })
    .finally(() => { if (gd?._dashboardInFlight?.promise === req) gd._dashboardInFlight = null; });
  if (gd) gd._dashboardInFlight = { key, promise: req };
  return req;
}

export async function callWeaverCloud<T = any>(action: string, payload: Record<string, unknown> = {}, opts: { silent?: boolean } = {}): Promise<T> {
  const data = await dispatchApi<T>(action, payload, opts);
  if (!READ_ONLY_ACTIONS.has(action)) invalidateWeaverDashboardCache();
  return data;
}

function parseReviewerSession(raw: unknown): ReviewerSession | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, any>;
  const token = typeof r.token === "string" ? r.token.trim() : "";
  const expiresAt = typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt) ? r.expiresAt : 0;
  const rev = r.reviewer;
  if (!token || !rev || typeof rev !== "object") return null;
  if (typeof rev._id !== "string" || typeof rev.username !== "string" || typeof rev.displayName !== "string") return null;
  const reviewer: ReviewerSession["reviewer"] = { _id: rev._id, username: rev.username, displayName: rev.displayName };
  for (const k of ["todayCount", "totalCount", "exquisiteCount", "passCount", "rejectCount"] as const) {
    if (typeof rev[k] === "number") reviewer[k] = rev[k];
  }
  return { token, expiresAt, reviewer };
}

export function getReviewerSession(): ReviewerSession | null {
  const gd = getGd();
  const check = (s: ReviewerSession | null) => {
    if (!s) return null;
    if (s.expiresAt > 0 && Date.now() >= s.expiresAt) {
      clearReviewerSession();
      return null;
    }
    return s;
  };
  const mem = parseReviewerSession(gd?.reviewerSession);
  if (mem) return check(mem);
  try {
    const stored = check(parseReviewerSession(wx?.getStorageSync?.(REVIEWER_SESSION_KEY)));
    if (stored && gd) gd.reviewerSession = stored;
    return stored;
  } catch { return null; }
}

export function saveReviewerSession(session: ReviewerSession): void {
  const gd = getGd();
  if (gd) gd.reviewerSession = session;
  try { wx?.setStorageSync?.(REVIEWER_SESSION_KEY, session); } catch {}
}

export function clearReviewerSession(): void {
  const gd = getGd();
  if (gd) gd.reviewerSession = null;
  try { wx?.removeStorageSync?.(REVIEWER_SESSION_KEY); } catch {}
}

export function callReviewerCloud<T = any>(action: string, payload: Record<string, unknown> = {}, opts: { silent?: boolean } = {}): Promise<T> {
  const explicit = typeof payload.reviewerToken === "string" ? payload.reviewerToken.trim() : "";
  const reviewerToken = action !== "reviewer.login" ? explicit || getReviewerSession()?.token || "" : "";
  return dispatchApi<T>(action, reviewerToken ? { ...payload, reviewerToken } : { ...payload }, opts, reviewerToken ? { reviewerToken } : {});
}

export function refreshWeaverSubscribeState(): Promise<SubscribeState> {
  return new Promise((resolve) => {
    const gd = getGd();
    const fallback: SubscribeState = gd?._subscribeState ?? { synced: false, mainSwitch: true, itemSettings: {} };
    if (!wx?.getSetting) return resolve(fallback);
    try {
      wx.getSetting({
        withSubscriptions: true,
        success(res: any) {
          const sub = res?.subscriptionsSetting ?? {};
          const next: SubscribeState = {
            synced: true,
            mainSwitch: sub.mainSwitch !== false,
            itemSettings: sub.itemSettings && typeof sub.itemSettings === "object" ? { ...sub.itemSettings } : {},
          };
          if (gd) gd._subscribeState = next;
          resolve(next);
        },
        fail: () => resolve(fallback),
      });
    } catch { resolve(fallback); }
  });
}

export function accumulateWeaverSubscribeQuota(options: { force?: boolean; cooldownMs?: number } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const gd = getGd();
    const tpls = gd?.subscribeTemplates ?? {};
    const allIds = [tpls.dispatchOffer, tpls.reviewResult, tpls.yarnDispatched].filter(
      (id): id is string => typeof id === "string" && id.trim().length > 0 && !id.trim().endsWith("_PLACEHOLDER"),
    );
    if (!allIds.length || !wx?.requestSubscribeMessage) return resolve(false);

    const cache = gd?._subscribeState as SubscribeState | undefined;
    const items: Record<string, string> = cache?.itemSettings ?? {};
    const activeIds = allIds.filter((id) => items[id] !== "reject" && items[id] !== "ban");
    if ((cache?.synced === true && cache.mainSwitch === false) || !activeIds.length) {
      if (options.force && wx?.openSetting) {
        try {
          wx.openSetting({
            withSubscriptions: true,
            complete: () => {
              refreshWeaverSubscribeState();
              resolve(false);
            },
          });
          return;
        } catch {}
      }
      return resolve(false);
    }

    const allSilentAccept = cache?.synced === true && activeIds.every((id) => items[id] === "accept");
    if (!allSilentAccept) {
      const now = Date.now();
      let last = Number(gd?._lastSubscribePromptAt || 0);
      if (last <= 0) {
        try {
          last = Number(wx?.getStorageSync?.(SUB_LAST_PROMPT_KEY) || 0);
          if (last > 0 && gd) gd._lastSubscribePromptAt = last;
        } catch {}
      }
      if (!options.force && last > 0 && now - last < (options.cooldownMs ?? SUB_COOLDOWN_MS)) return resolve(false);
      if (gd) gd._lastSubscribePromptAt = now;
      try { wx?.setStorageSync?.(SUB_LAST_PROMPT_KEY, now); } catch {}
    }

    let settled = false;
    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      refreshWeaverSubscribeState();
      resolve(accepted);
    };
    try {
      wx.requestSubscribeMessage({
        tmplIds: activeIds,
        success: (res: Record<string, any>) => finish(Boolean(res && activeIds.some((id) => res[id] === "accept"))),
        fail: () => finish(false),
        complete: (res?: Record<string, any>) => {
          if (settled) return;
          if (res && typeof res === "object" && activeIds.some((id) => id in res)) finish(activeIds.some((id) => res[id] === "accept"));
          else if (typeof res?.errMsg === "string" && res.errMsg.includes(":fail")) finish(false);
          else finish(true);
        },
      });
    } catch { finish(false); }
  });
}

export async function chooseWeChatAddressNormalized(fallbackRegion?: { province?: string; city?: string; district?: string }): Promise<NormalizedWeChatAddress> {
  if (!wx?.chooseAddress) throw apiErr("当前环境暂不支持微信地址簿", "UNSUPPORTED");
  const c = await new Promise<WxChooseAddressSuccess>((resolve, reject) => wx.chooseAddress!({ success: resolve, fail: reject }));
  return {
    contactName: String(c.userName || "").trim(),
    contactPhone: normalizePhoneDigits(String(c.telNumber || "")),
    province: String(c.provinceName || fallbackRegion?.province || "").trim(),
    city: String(c.cityName || fallbackRegion?.city || "").trim(),
    district: String(c.countyName || fallbackRegion?.district || "").trim(),
    detail: String(c.detailInfo || "").trim(),
  };
}

export const ensureWeaverLoggedIn = (phone?: string, nickname?: string): Promise<any> =>
  callWeaverCloud("auth.login", { ...(phone ? { phone } : {}), ...(nickname ? { nickname } : {}) });

export const isWeaverLocalDev = (): boolean => Boolean(getGd()?.localDev?.enabled);
export const getWeaverLocalOpenid = (): string => String(getGd()?.localDev?.openid || "oid_w_live_01");

export function switchWeaverLocalOpenid(openid: string): void {
  const dev = getGd()?.localDev;
  if (dev) dev.openid = openid;
  invalidateWeaverDashboardCache();
}

export async function uploadWeaverImage(filePath: string, cloudPath: string): Promise<string> {
  const dev = getGd()?.localDev;
  if (dev?.enabled && (dev.devOrigin || dev.apiUrl)) {
    const origin = dev.devOrigin || String(dev.apiUrl).replace(/\/wxtz-api\/?$/, "");
    let base64 = "";
    try {
      const fsm = wx.getFileSystemManager?.();
      if (fsm && filePath) base64 = String(fsm.readFileSync(filePath, "base64") || "");
    } catch {}
    const res = await postLocalDev<{ fileID?: string }>(`${origin}/__dev/upload`, { fileName: cloudPath.split("/").pop() || "photo.jpg", base64 });
    const fileID = (res as any)?.fileID || res?.data?.fileID;
    if (!res.ok || !fileID) throw apiErr(res.message || "本地图片上传失败", res.code);
    return String(fileID);
  }
  const client = await getCloudClient();
  if (typeof client.uploadFile !== "function") throw apiErr("图片上传通道暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  const up = await client.uploadFile({ cloudPath, filePath });
  const fileID = typeof up?.fileID === "string" ? up.fileID.trim() : "";
  if (!fileID) throw apiErr("图片上传未返回有效地址，请重试", "UPLOAD_FAILED");
  return fileID;
}
