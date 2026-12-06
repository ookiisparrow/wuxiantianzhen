/// <reference path="../typings/wx.d.ts" />

export interface CloudApiResult<T = any> {
  ok: boolean;
  data?: T;
  code?: string;
  message?: string;
}

export interface CloudApiError extends Error {
  code?: string;
}

export interface CallCloudOptions {
  silent?: boolean;
}

export interface WeaverUserClient {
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
}

export interface WeaverAddressDoc {
  _id?: string;
  contactName?: string;
  contactPhone?: string;
  province?: string;
  city?: string;
  district?: string;
  detail?: string;
}

export interface WeaverFunnelClient {
  stage: string;
  portfolioSubmitted?: boolean;
  portfolioApproved?: boolean;
  examSampleCode?: string;
  trialSubmitted?: boolean;
  trialAttempts?: number;
  trialReviewStatus?: string | null;
  trialRejected?: boolean;
  trialRejectReason?: string;
  sampleShippingMode?: string;
  sampleTrackingNo?: string;
  samplePickupWindow?: string;
  samplePickupCode?: string;
  sampleShippedAt?: number;
  sampleWarehouse?: WeaverAddressDoc;
}

export interface WeaverAccountClient {
  payableBalanceFen?: number;
  pendingConfirmFen?: number;
  monthEarnedFen?: number;
}

export interface WeaverIncomeEntryRaw {
  packageId: string;
  title?: string;
  qty?: number;
  craftFeeFen?: number;
  status?: string;
  signedAt?: number;
  settleEligibleAt?: number;
  updatedAt?: number;
}

export interface WeaverStarterKitClient {
  status?: string;
  trackingNo?: string;
  carrier?: string;
}

export interface WeaverYarnSummaryClient {
  redeemableSkeins?: number;
  minShipSkeins?: number;
  savedYarnDraft?: Record<string, number>;
}

export interface WeaverPackageRaw {
  _id: string;
  channel?: "mp_wechat" | "douyin_online";
  status: string;
  queueSeq?: number;
  reviewMode?: string;
  isReadyStockReuse?: boolean;
  bagQrCode?: string;
  dueAt?: number;
  updatedAt?: number;
  buyerProvince?: string;
  buyerCity?: string;
  shipmentPreview?: {
    status?: string;
    trackingNo?: string;
    carrierCode?: string;
    labelVerifiedAt?: number;
  };
  itemsSnapshot?: Array<{
    skuCode?: string;
    skuName?: string;
    qty?: number;
    craftFeeFen?: number;
    yarnBomSnapshot?: Array<{ yarnCode?: string; consumedG?: number }>;
  }>;
}

export interface WeaverYarnClaimRaw {
  _id: string;
  status: string;
  items?: Array<{ yarnCode?: string; qty?: number }>;
}

export interface WeaverDashboardData {
  user?: WeaverUserClient;
  defaultAddress?: WeaverAddressDoc | null;
  funnel?: WeaverFunnelClient | null;
  account?: WeaverAccountClient;
  incomeEntries?: WeaverIncomeEntryRaw[];
  starterKit?: WeaverStarterKitClient | null;
  yarnSummary?: WeaverYarnSummaryClient;
  baseYarns?: Array<{ _id: string; name?: string }>;
  packages?: WeaverPackageRaw[];
  yarnClaims?: WeaverYarnClaimRaw[];
}

export interface NormalizedWeChatAddress {
  contactName: string;
  contactPhone: string;
  province: string;
  city: string;
  district: string;
  detail: string;
}

const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_DASHBOARD_TTL_MS = 10_000;
const READ_ONLY_WEAVER_ACTIONS = new Set([
  "weaver.dashboard",
  "weaver.getHeadPattern",
  "weaver.getPatternSignedUrl",
  "weaver.myTickets",
]);

function createApiError(message: string, code?: string): CloudApiError {
  const err = new Error(message) as CloudApiError;
  if (code) err.code = code;
  return err;
}

export function isWeChatCancelError(err: unknown): boolean {
  const msg = String((err as any)?.errMsg || (err as any)?.message || "").toLowerCase();
  return msg.includes("cancel");
}

export function normalizePhoneDigits(raw: string): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  if (digits.length === 13 && digits.startsWith("86")) {
    return digits.slice(2);
  }
  return digits.slice(0, 11);
}

/**
 * Initializes native `wx.cloud` (host Mini-Program) or cross-AppID shared `wx.cloud.Cloud`
 * (secondary same-entity Mini-Program when `cloudResourceAppid` + `cloudEnvId` are configured).
 */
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
  wx.cloud.init({
    ...(resourceEnv ? { env: resourceEnv } : {}),
    traceUser: true,
  });
}

async function getWeaverCloudClient(): Promise<any> {
  const app = typeof getApp === "function" ? getApp() : null;
  const gd = app?.globalData;
  if (gd?._cloudInitPromise) {
    return gd._cloudInitPromise;
  }
  if (gd && !gd._cloudInstance && gd.cloudResourceAppid && gd.cloudEnvId && wx?.cloud?.Cloud) {
    initWeaverCloudRuntime(gd);
    if (gd._cloudInitPromise) return gd._cloudInitPromise;
  }
  const client = gd?._cloudInstance || wx?.cloud;
  if (!client || typeof client.callFunction !== "function") {
    throw createApiError("云服务暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  }
  return client;
}

function postLocalDev<T>(
  apiUrl: string,
  body: Record<string, unknown>,
): Promise<CloudApiResult<T>> {
  return new Promise((resolve, reject) => {
    wx.request({
      url: apiUrl,
      method: "POST",
      header: { "Content-Type": "application/json" },
      timeout: REQUEST_TIMEOUT_MS,
      data: body,
      success(res: any) {
        const payload = res?.data;
        if (typeof res?.statusCode === "number" && res.statusCode >= 400) {
          const msg =
            payload && typeof payload === "object" && typeof payload.message === "string"
              ? payload.message
              : `请求失败 (${res.statusCode})`;
          const code =
            payload && typeof payload === "object" && typeof payload.code === "string"
              ? payload.code
              : "HTTP_ERROR";
          reject(createApiError(msg, code));
          return;
        }
        if (!payload || typeof payload !== "object") {
          reject(createApiError("服务端返回数据格式异常，请稍后重试", "INVALID_RESPONSE"));
          return;
        }
        resolve(payload as CloudApiResult<T>);
      },
      fail(err: any) {
        const rawMsg = String(err?.errMsg || "");
        if (rawMsg.includes("url not in domain list")) {
          reject(
            createApiError(
              "手机预览请先点右上角「···」选「打开调试」，重启后即可连上电脑联调服务",
              "NETWORK_ERROR",
            ),
          );
          return;
        }
        reject(
          createApiError(
            rawMsg || "无法连接本机联调服务，请确认手机和电脑在同一 Wi-Fi 并已运行 npm run dev",
            "NETWORK_ERROR",
          ),
        );
      },
    });
  });
}

function getDashboardCacheKey(): string {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  return localDev?.enabled ? String(localDev.openid || "oid_w_live_01") : "__wx__";
}

export function invalidateWeaverDashboardCache(): void {
  const app = typeof getApp === "function" ? getApp() : null;
  if (!app?.globalData) return;
  app.globalData._dashboardCache = null;
  app.globalData._dashboardInFlight = null;
  app.globalData._dashboardCacheVersion = (Number(app.globalData._dashboardCacheVersion) || 0) + 1;
}

export function getCachedWeaverDashboard(maxAgeMs = 60_000): WeaverDashboardData | null {
  const app = typeof getApp === "function" ? getApp() : null;
  const entry = app?.globalData?._dashboardCache as
    | { key: string; data: WeaverDashboardData; fetchedAt: number }
    | null
    | undefined;
  if (!entry || entry.key !== getDashboardCacheKey()) return null;
  if (Date.now() - entry.fetchedAt > maxAgeMs) return null;
  return entry.data;
}

/**
 * Fetches `weaver.dashboard` with per-account TTL cache (opt-in via `useCache: true` in `onShow`)
 * and in-flight request deduplication. Auto-invalidated whenever any mutating `callWeaverCloud` finishes.
 */
export async function fetchWeaverDashboard(
  opts: { useCache?: boolean; maxAgeMs?: number; silent?: boolean } = {},
): Promise<WeaverDashboardData> {
  const app = typeof getApp === "function" ? getApp() : null;
  const gd = app?.globalData;
  const cacheKey = getDashboardCacheKey();
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_DASHBOARD_TTL_MS;

  if (opts.useCache && gd?._dashboardCache) {
    const cached = gd._dashboardCache as { key: string; data: WeaverDashboardData; fetchedAt: number };
    if (cached.key === cacheKey && Date.now() - cached.fetchedAt <= maxAgeMs) {
      return cached.data;
    }
  }

  if (gd?._dashboardInFlight && gd._dashboardInFlight.key === cacheKey) {
    return gd._dashboardInFlight.promise as Promise<WeaverDashboardData>;
  }

  const versionAtStart = Number(gd?._dashboardCacheVersion) || 0;
  const reqPromise = callWeaverCloud<WeaverDashboardData>("weaver.dashboard", {}, { silent: opts.silent })
    .then((data) => {
      if (gd && (Number(gd._dashboardCacheVersion) || 0) === versionAtStart) {
        gd._dashboardCache = { key: cacheKey, data, fetchedAt: Date.now() };
      }
      return data;
    })
    .finally(() => {
      if (gd?._dashboardInFlight?.promise === reqPromise) {
        gd._dashboardInFlight = null;
      }
    });

  if (gd) {
    gd._dashboardInFlight = { key: cacheKey, promise: reqPromise };
  }
  return reqPromise;
}

/**
 * Calls unified CloudBase router `wxtz-api` with `app: 'mp-weaver'`.
 * Automatically routes via `wx.request` when `app.globalData.localDev.enabled` is true.
 */
export async function callWeaverCloud<T = any>(
  action: string,
  payload: Record<string, unknown> = {},
  opts: CallCloudOptions = {},
): Promise<T> {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  let body: CloudApiResult<T>;
  try {
    if (localDev?.enabled && localDev.apiUrl) {
      body = await postLocalDev<T>(localDev.apiUrl, {
        action,
        app: "mp-weaver",
        openid: localDev.openid || "oid_w_live_01",
        payload,
      });
    } else {
      const cloudClient = await getWeaverCloudClient();
      const res = await cloudClient.callFunction({
        name: "wxtz-api",
        data: {
          action,
          app: "mp-weaver",
          payload,
        },
      });
      body = (res?.result && typeof res.result === "object" ? res.result : {}) as CloudApiResult<T>;
    }
  } catch (err: any) {
    const apiErr = createApiError(err?.message || "网络异常，请稍后重试", err?.code || "NETWORK_ERROR");
    if (!opts.silent) {
      wx?.showToast?.({ title: apiErr.message, icon: "none", duration: 2600 });
    }
    throw apiErr;
  }
  if (!body.ok) {
    const msg = body.message || "请求失败，请稍后重试";
    if (!opts.silent) {
      wx?.showToast?.({ title: msg, icon: "none", duration: 2600 });
    }
    throw createApiError(msg, body.code);
  }
  if (!READ_ONLY_WEAVER_ACTIONS.has(action)) {
    invalidateWeaverDashboardCache();
  }
  return body.data as T;
}

const REVIEWER_SESSION_STORAGE_KEY = "wxtz_reviewer_session";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseReviewerSession(raw: unknown): ReviewerSession | null {
  if (!isRecord(raw)) return null;
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  const expiresAt = typeof raw.expiresAt === "number" && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0;
  const reviewer = raw.reviewer;
  if (!token || !isRecord(reviewer)) return null;
  if (
    typeof reviewer._id !== "string" ||
    typeof reviewer.username !== "string" ||
    typeof reviewer.displayName !== "string"
  ) {
    return null;
  }
  return {
    token,
    expiresAt,
    reviewer: {
      _id: reviewer._id,
      username: reviewer.username,
      displayName: reviewer.displayName,
      ...(typeof reviewer.todayCount === "number" ? { todayCount: reviewer.todayCount } : {}),
      ...(typeof reviewer.totalCount === "number" ? { totalCount: reviewer.totalCount } : {}),
      ...(typeof reviewer.exquisiteCount === "number" ? { exquisiteCount: reviewer.exquisiteCount } : {}),
      ...(typeof reviewer.passCount === "number" ? { passCount: reviewer.passCount } : {}),
      ...(typeof reviewer.rejectCount === "number" ? { rejectCount: reviewer.rejectCount } : {}),
    },
  };
}

export function getReviewerSession(): ReviewerSession | null {
  const app = typeof getApp === "function" ? getApp() : null;
  const mem = parseReviewerSession(app?.globalData?.reviewerSession);
  if (mem) {
    if (mem.expiresAt > 0 && Date.now() >= mem.expiresAt) {
      clearReviewerSession();
      return null;
    }
    return mem;
  }
  try {
    const stored = parseReviewerSession(wx?.getStorageSync?.(REVIEWER_SESSION_STORAGE_KEY));
    if (stored && stored.expiresAt > 0 && Date.now() >= stored.expiresAt) {
      clearReviewerSession();
      return null;
    }
    if (stored && app?.globalData) {
      app.globalData.reviewerSession = stored;
    }
    return stored;
  } catch {
    return null;
  }
}

export function saveReviewerSession(session: ReviewerSession): void {
  const app = typeof getApp === "function" ? getApp() : null;
  if (app?.globalData) {
    app.globalData.reviewerSession = session;
  }
  try {
    wx?.setStorageSync?.(REVIEWER_SESSION_STORAGE_KEY, session);
  } catch {
    // ignore storage quota errors
  }
}

export function clearReviewerSession(): void {
  const app = typeof getApp === "function" ? getApp() : null;
  if (app?.globalData) {
    app.globalData.reviewerSession = null;
  }
  try {
    wx?.removeStorageSync?.(REVIEWER_SESSION_STORAGE_KEY);
  } catch {
    // ignore storage cleanup errors
  }
}

export async function callReviewerCloud<T = any>(
  action: string,
  payload: Record<string, unknown> = {},
  opts: CallCloudOptions = {},
): Promise<T> {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  const shouldAttachToken = action !== "reviewer.login";
  const explicitToken = typeof payload.reviewerToken === "string" ? payload.reviewerToken.trim() : "";
  const reviewerToken = shouldAttachToken ? explicitToken || getReviewerSession()?.token || "" : "";
  const requestPayload: Record<string, unknown> = reviewerToken
    ? { ...payload, reviewerToken }
    : { ...payload };

  let body: CloudApiResult<T>;
  try {
    if (localDev?.enabled && localDev.apiUrl) {
      body = await postLocalDev<T>(localDev.apiUrl, {
        action,
        app: "mp-weaver",
        openid: localDev.openid || "oid_w_live_01",
        ...(reviewerToken ? { reviewerToken } : {}),
        payload: requestPayload,
      });
    } else {
      const cloudClient = await getWeaverCloudClient();
      const res = await cloudClient.callFunction({
        name: "wxtz-api",
        data: {
          action,
          app: "mp-weaver",
          ...(reviewerToken ? { reviewerToken } : {}),
          payload: requestPayload,
        },
      });
      body = (res?.result && typeof res.result === "object" ? res.result : {}) as CloudApiResult<T>;
    }
  } catch (err: any) {
    const apiErr = createApiError(err?.message || "网络异常，请稍后重试", err?.code || "NETWORK_ERROR");
    if (!opts.silent) {
      wx?.showToast?.({ title: apiErr.message, icon: "none", duration: 2600 });
    }
    throw apiErr;
  }
  if (!body.ok) {
    const msg = body.message || "请求失败，请稍后重试";
    if (!opts.silent) {
      wx?.showToast?.({ title: msg, icon: "none", duration: 2600 });
    }
    throw createApiError(msg, body.code);
  }
  return body.data as T;
}

const SUBSCRIBE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const SUBSCRIBE_LAST_PROMPT_STORAGE_KEY = "wxtz_weaver_last_sub_prompt_at";

function readLastSubscribePromptAt(app: any): number {
  const memVal = Number(app?.globalData?._lastSubscribePromptAt || 0);
  if (memVal > 0) return memVal;
  try {
    const stored = Number(wx?.getStorageSync?.(SUBSCRIBE_LAST_PROMPT_STORAGE_KEY) || 0);
    if (stored > 0 && app?.globalData) {
      app.globalData._lastSubscribePromptAt = stored;
    }
    return stored;
  } catch {
    return 0;
  }
}

function writeLastSubscribePromptAt(app: any, ts: number): void {
  if (app?.globalData) {
    app.globalData._lastSubscribePromptAt = ts;
  }
  try {
    wx?.setStorageSync?.(SUBSCRIBE_LAST_PROMPT_STORAGE_KEY, ts);
  } catch {
    // ignore storage quota errors
  }
}

export interface WeaverSubscribeState {
  synced: boolean;
  mainSwitch: boolean;
  itemSettings: Record<string, string>;
}

/**
 * Pre-fetches `wx.getSetting({ withSubscriptions: true })` into `app.globalData._subscribeState`
 * so `accumulateWeaverSubscribeQuota()` can branch synchronously inside a user TAP gesture
 * without losing WeChat's TAP call stack.
 */
export function refreshWeaverSubscribeState(): Promise<WeaverSubscribeState> {
  return new Promise((resolve) => {
    const app = typeof getApp === "function" ? getApp() : null;
    const fallback: WeaverSubscribeState = app?.globalData?._subscribeState ?? {
      synced: false,
      mainSwitch: true,
      itemSettings: {},
    };
    if (!wx?.getSetting) {
      resolve(fallback);
      return;
    }
    try {
      wx.getSetting({
        withSubscriptions: true,
        success(res: any) {
          const sub = res?.subscriptionsSetting ?? {};
          const next: WeaverSubscribeState = {
            synced: true,
            mainSwitch: sub.mainSwitch !== false,
            itemSettings:
              sub.itemSettings && typeof sub.itemSettings === "object"
                ? { ...sub.itemSettings }
                : {},
          };
          if (app?.globalData) {
            app.globalData._subscribeState = next;
          }
          resolve(next);
        },
        fail() {
          resolve(fallback);
        },
      });
    } catch {
      resolve(fallback);
    }
  });
}

/**
 * Piggybacks `wx.requestSubscribeMessage` synchronously inside user TAP handlers:
 * - Always-accept templates (`itemSettings[id] === 'accept'`): top up +1 silently on every tap (0 popup, no cooldown).
 * - Unpersisted templates (user did not check "always keep"): persist 24h cooldown across restarts unless `{ force: true }`.
 * - Always-reject templates / `mainSwitch === false`: skip on passive taps; guide to `wx.openSetting` on `{ force: true }`.
 */
export function accumulateWeaverSubscribeQuota(
  options: { force?: boolean; cooldownMs?: number } = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    const app = typeof getApp === "function" ? getApp() : null;
    const tpls = app?.globalData?.subscribeTemplates ?? {};
    const allTmplIds = [tpls.dispatchOffer, tpls.reviewResult, tpls.yarnDispatched].filter(Boolean);
    if (!allTmplIds.length || !wx?.requestSubscribeMessage) {
      resolve(false);
      return;
    }

    const cache: WeaverSubscribeState | undefined = app?.globalData?._subscribeState;
    const itemSettings = cache?.itemSettings ?? {};
    const mainSwitchOff = cache?.synced === true && cache.mainSwitch === false;

    const nonRejectedIds = allTmplIds.filter((id) => {
      const st = itemSettings[id];
      return st !== "reject" && st !== "ban";
    });

    if (mainSwitchOff || nonRejectedIds.length === 0) {
      if (options.force && wx?.openSetting) {
        try {
          wx.openSetting({
            withSubscriptions: true,
            complete: () => {
              refreshWeaverSubscribeState();
              resolve(false);
            },
          });
        } catch {
          resolve(false);
        }
        return;
      }
      resolve(false);
      return;
    }

    const allSilentAccept =
      cache?.synced === true &&
      nonRejectedIds.every((id) => itemSettings[id] === "accept");

    if (!allSilentAccept) {
      const now = Date.now();
      const cooldownMs = options.cooldownMs ?? SUBSCRIBE_COOLDOWN_MS;
      const lastPromptAt = readLastSubscribePromptAt(app);
      if (!options.force && lastPromptAt > 0 && now - lastPromptAt < cooldownMs) {
        resolve(false);
        return;
      }
      writeLastSubscribePromptAt(app, now);
    }

    // Must be called synchronously before any await to preserve WeChat's TAP gesture token.
    try {
      wx.requestSubscribeMessage({
        tmplIds: nonRejectedIds,
        complete: () => {
          refreshWeaverSubscribeState();
          resolve(true);
        },
      });
    } catch {
      resolve(false);
    }
  });
}

export async function chooseWeChatAddressNormalized(fallbackRegion?: {
  province?: string;
  city?: string;
  district?: string;
}): Promise<NormalizedWeChatAddress> {
  if (!wx?.chooseAddress) {
    throw createApiError("当前环境暂不支持微信地址簿", "UNSUPPORTED");
  }
  const chosen = await new Promise<WxChooseAddressSuccess>((resolve, reject) => {
    wx.chooseAddress!({
      success: resolve,
      fail: reject,
    });
  });
  return {
    contactName: String(chosen.userName || "").trim(),
    contactPhone: normalizePhoneDigits(String(chosen.telNumber || "")),
    province: String(chosen.provinceName || fallbackRegion?.province || "").trim(),
    city: String(chosen.cityName || fallbackRegion?.city || "").trim(),
    district: String(chosen.countyName || fallbackRegion?.district || "").trim(),
    detail: String(chosen.detailInfo || "").trim(),
  };
}

export async function ensureWeaverLoggedIn(phone?: string, nickname?: string): Promise<any> {
  return callWeaverCloud("auth.login", {
    ...(phone ? { phone } : {}),
    ...(nickname ? { nickname } : {}),
  });
}

export function isWeaverLocalDev(): boolean {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  return Boolean(localDev?.enabled);
}

export function getWeaverLocalOpenid(): string {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  return String(localDev?.openid || "oid_w_live_01");
}

export function switchWeaverLocalOpenid(openid: string): void {
  const app = typeof getApp === "function" ? getApp() : null;
  if (app?.globalData?.localDev) {
    app.globalData.localDev.openid = openid;
  }
  invalidateWeaverDashboardCache();
}

/**
 * Uploads an image via local dev server (`/__dev/upload`) in WeChat DevTools `localDev` mode,
 * or via `wx.cloud.uploadFile` in CloudBase production.
 */
export async function uploadWeaverImage(filePath: string, cloudPath: string): Promise<string> {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  if (localDev?.enabled && (localDev.devOrigin || localDev.apiUrl)) {
    const devOrigin = localDev.devOrigin || String(localDev.apiUrl).replace(/\/wxtz-api\/?$/, "");
    let base64 = "";
    try {
      const fsm = wx.getFileSystemManager?.();
      if (fsm && filePath) {
        base64 = String(fsm.readFileSync(filePath, "base64") || "");
      }
    } catch {
      base64 = "";
    }
    const res = await postLocalDev<{ fileID?: string }>(`${devOrigin}/__dev/upload`, {
      fileName: cloudPath.split("/").pop() || "photo.jpg",
      base64,
    });
    const fileID = (res as any)?.fileID || (res as any)?.data?.fileID;
    if (!res.ok || !fileID) {
      throw createApiError(res.message || "本地图片上传失败", res.code);
    }
    return String(fileID);
  }
  const cloudClient = await getWeaverCloudClient();
  if (typeof cloudClient.uploadFile !== "function") {
    throw createApiError("图片上传通道暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  }
  const up = await cloudClient.uploadFile({ cloudPath, filePath });
  const fileID = typeof up?.fileID === "string" ? up.fileID.trim() : "";
  if (!fileID) {
    throw createApiError("图片上传未返回有效地址，请重试", "UPLOAD_FAILED");
  }
  return fileID;
}

export function fenToYuanText(fen: number | undefined | null): string {
  const n = typeof fen === "number" && Number.isFinite(fen) ? fen : 0;
  return (n / 100).toFixed(2);
}
