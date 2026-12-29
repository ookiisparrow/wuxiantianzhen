/// <reference path="../typings/wx.d.ts" />
import type {
  CloudActionOutput,
  CloudCallWithOptsArgs,
  ReviewerCloudAction,
  WeaverCloudAction,
  WeaverDashboardPackageView,
} from "../../shared/src/contracts/cloudContracts.ts";
import {
  READ_ONLY_WEAVER_ACTIONS,
  fenToYuanText,
  isRecord,
  isWeChatCancelError,
  normalizePhoneDigits,
  readErrorCode,
  readErrorMessage,
} from "./sharedPrimitives";

export {
  fenToYuanText,
  isRecord,
  isWeChatCancelError,
  normalizePhoneDigits,
  readErrorCode,
  readErrorMessage,
};

export type WeaverAddressDoc = {
  _id?: string; contactName?: string; contactPhone?: string; province?: string; city?: string; district?: string; detail?: string;
};
export type NormalizedWeChatAddress = Required<Omit<WeaverAddressDoc, "_id">>;
export type WeaverPackageRaw = WeaverDashboardPackageView;
export type WeaverDashboardData = CloudActionOutput<"weaver.dashboard">;
export type ReviewerSession = {
  token: string; expiresAt: number;
  reviewer: { _id: string; username: string; displayName: string; todayCount?: number; totalCount?: number; exquisiteCount?: number; passCount?: number; rejectCount?: number };
};
export type WeaverCloudRuntimeHost = Pick<WeaverGlobalData, "cloudEnvId" | "cloudResourceAppid" | "_cloudInstance" | "_cloudInitPromise">;
type CloudResult<T = unknown> = { ok: boolean; data?: T; code?: string; message?: string };
type SubscribeState = WxSubscribeState;

export const CLIENT_CONTRACT_EPOCH = 3;
export const UPGRADE_PROMPT_COPY = "小程序有新功能啦，点一下马上更新";
export const UPGRADE_FALLBACK_COPY = "小程序有新功能啦，请稍后重新打开小程序";
const UPDATE_NOT_READY_COPY = "更新还没准备好，请稍后再试";
const REVIEWER_SESSION_KEY = "wxtz_reviewer_session";
const SUB_LAST_PROMPT_KEY = "wxtz_weaver_last_sub_prompt_at";
const SUB_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const READ_ONLY_ACTIONS = new Set<WeaverCloudAction>(READ_ONLY_WEAVER_ACTIONS);
let upgradeModalShowing = false;
let updateManagerBound = false;
let updateReady = false;
let pendingApplyOnReady = false;
let boundUpdateManager: WxUpdateManager | undefined;

function ensureWeaverUpdateManager(existingUm?: WxUpdateManager): WxUpdateManager | undefined {
  const um = existingUm ?? boundUpdateManager ?? (typeof wx?.getUpdateManager === "function" ? wx.getUpdateManager() : undefined);
  if (!um) return undefined;
  if (!updateManagerBound) {
    updateManagerBound = true;
    boundUpdateManager = um;
    um.onUpdateReady(() => {
      updateReady = true;
      if (pendingApplyOnReady) {
        pendingApplyOnReady = false;
        um.applyUpdate();
        return;
      }
      promptWeaverMiniProgramUpgrade(um);
    });
    um.onUpdateFailed(() => {
      updateReady = false;
      pendingApplyOnReady = false;
      wx?.showToast?.({ title: UPDATE_NOT_READY_COPY, icon: "none", duration: 2600 });
    });
  }
  return um;
}

export function registerWeaverUpdateManager(): void {
  ensureWeaverUpdateManager();
}

export function promptWeaverMiniProgramUpgrade(existingUm?: WxUpdateManager): void {
  if (upgradeModalShowing) return;
  const um = ensureWeaverUpdateManager(existingUm);
  if (!um) {
    wx?.showToast?.({ title: UPGRADE_FALLBACK_COPY, icon: "none", duration: 2600 });
    return;
  }
  if (!updateReady) {
    if (!wx?.showModal) pendingApplyOnReady = true;
    wx?.showToast?.({ title: UPGRADE_FALLBACK_COPY, icon: "none", duration: 2600 });
    return;
  }
  if (wx?.showModal) {
    upgradeModalShowing = true;
    wx.showModal({
      title: "发现新版本",
      content: UPGRADE_PROMPT_COPY,
      showCancel: false,
      confirmText: "立即更新",
      success: (res) => {
        upgradeModalShowing = false;
        if (res?.confirm && updateReady) um.applyUpdate();
      },
      fail: () => { upgradeModalShowing = false; },
    });
    return;
  }
  um.applyUpdate();
}

export const getGd = (): WeaverGlobalData | undefined => (typeof getApp === "function" ? getApp()?.globalData : undefined);
const apiErr = (msg: string, code?: string): Error & { code?: string } => Object.assign(new Error(msg), code ? { code } : {});
export const isWeaverLocalDev = (): boolean => Boolean(getGd()?.localDev?.enabled);
export const getWeaverLocalOpenid = (): string => String(getGd()?.localDev?.openid || "oid_w_live_01");
export const ensureWeaverLoggedIn = (phone?: string, nickname?: string): Promise<CloudActionOutput<"auth.login">> =>
  callWeaverCloud("auth.login", { ...(phone ? { phone } : {}), ...(nickname ? { nickname } : {}) });

export function initWeaverCloudRuntime(gd: WeaverCloudRuntimeHost): void {
  if (!wx?.cloud) return;
  const resourceAppid = String(gd?.cloudResourceAppid || "").trim(), resourceEnv = String(gd?.cloudEnvId || "").trim();
  if (resourceAppid && resourceEnv && typeof wx.cloud.Cloud === "function") {
    const shared = new wx.cloud.Cloud({ resourceAppid, resourceEnv });
    gd._cloudInstance = shared;
    gd._cloudInitPromise = Promise.resolve(shared.init()).then(() => shared).catch((err) => { gd._cloudInitPromise = gd._cloudInstance = null; throw err; });
    return;
  }
  void wx.cloud.init({ ...(resourceEnv ? { env: resourceEnv } : {}), traceUser: true });
}

async function getCloudClient(): Promise<WxCloudInstance> {
  const gd = getGd();
  if (gd && !gd._cloudInitPromise && !gd._cloudInstance && gd.cloudResourceAppid && gd.cloudEnvId && wx?.cloud?.Cloud) initWeaverCloudRuntime(gd);
  const client = (await gd?._cloudInitPromise) || gd?._cloudInstance || wx?.cloud;
  if (!client || typeof client.callFunction !== "function") throw apiErr("云服务暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  return client;
}

function postLocalDev<T>(apiUrl: string, data: Record<string, unknown>): Promise<CloudResult<T>> {
  return new Promise((resolve, reject) => wx.request({
    url: apiUrl, method: "POST", header: { "Content-Type": "application/json" }, timeout: 15_000, data,
    success({ statusCode, data: p }) {
      const rec = isRecord(p) ? p : null;
      if (typeof statusCode === "number" && statusCode >= 400) return reject(apiErr(typeof rec?.message === "string" ? rec.message : `请求失败 (${statusCode})`, typeof rec?.code === "string" ? rec.code : "HTTP_ERROR"));
      if (!rec) return reject(apiErr("服务端返回数据格式异常，请稍后重试", "INVALID_RESPONSE"));
      resolve(rec as unknown as CloudResult<T>);
    },
    fail(err) {
      const raw = readErrorMessage(err);
      reject(apiErr(raw.includes("url not in domain list") ? "手机预览请先点右上角「···」选「打开调试」，重启后即可连上电脑联调服务" : raw || "无法连接本机联调服务，请确认手机和电脑在同一 Wi-Fi 并已运行 npm run dev", "NETWORK_ERROR"));
    },
  }));
}

async function dispatchApi<T>(action: string, payload: Record<string, unknown>, opts: { silent?: boolean }, extra: Record<string, unknown> = {}): Promise<T> {
  const dev = getGd()?.localDev;
  const clientMeta = { epoch: CLIENT_CONTRACT_EPOCH, clientApp: "mp-weaver" };
  const fail = (msg: string, code?: string): never => { if (!opts.silent) wx?.showToast?.({ title: msg, icon: "none", duration: 2600 }); throw apiErr(msg, code); };
  let body: CloudResult<T>;
  try {
    body = dev?.enabled && dev.apiUrl
      ? await postLocalDev<T>(dev.apiUrl, { action, app: "mp-weaver", openid: dev.openid || "oid_w_live_01", clientMeta, ...extra, payload })
      : (((await (await getCloudClient()).callFunction({ name: "wxtz-api", data: { action, app: "mp-weaver", clientMeta, ...extra, payload } }))?.result || {}) as CloudResult<T>);
  } catch (err: unknown) { return fail(readErrorMessage(err, "网络异常，请稍后重试"), readErrorCode(err) || "NETWORK_ERROR"); }
  if (!body.ok) {
    if (body.code === "UPGRADE_REQUIRED") {
      promptWeaverMiniProgramUpgrade();
      throw apiErr(UPGRADE_FALLBACK_COPY, "UPGRADE_REQUIRED");
    }
    return fail(body.message || "请求失败，请稍后重试", body.code);
  }
  return body.data as T;
}

const cacheKeyForDash = (): string => (getGd()?.localDev?.enabled ? String(getGd()?.localDev?.openid || "oid_w_live_01") : "__wx__");

export function invalidateWeaverDashboardCache(): void {
  const gd = getGd();
  if (!gd) return;
  Object.assign(gd, { _dashboardCache: null, _dashboardInFlight: null, cachedPackages: null, cachedPackagesAt: 0, _dashboardCacheVersion: (Number(gd._dashboardCacheVersion) || 0) + 1 });
}

export function getCachedWeaverDashboard(maxAgeMs = 60_000): WeaverDashboardData | null {
  const entry = getGd()?._dashboardCache as { key: string; data: WeaverDashboardData; fetchedAt: number } | null | undefined;
  return entry && entry.key === cacheKeyForDash() && Date.now() - entry.fetchedAt <= maxAgeMs ? entry.data : null;
}

export async function fetchWeaverDashboard(opts: { useCache?: boolean; maxAgeMs?: number; silent?: boolean } = {}): Promise<WeaverDashboardData> {
  const gd = getGd(), key = cacheKeyForDash();
  if (opts.useCache) { const hit = getCachedWeaverDashboard(opts.maxAgeMs ?? 10_000); if (hit) return hit; }
  if (gd?._dashboardInFlight?.key === key) return gd._dashboardInFlight.promise;
  const ver = Number(gd?._dashboardCacheVersion) || 0;
  const req = callWeaverCloud("weaver.dashboard", {}, { silent: opts.silent })
    .then((data) => { if (gd && (Number(gd._dashboardCacheVersion) || 0) === ver) gd._dashboardCache = { key, data, fetchedAt: Date.now() }; return data; })
    .finally(() => { if (gd?._dashboardInFlight?.promise === req) gd._dashboardInFlight = null; });
  if (gd) gd._dashboardInFlight = { key, promise: req };
  return req;
}

export async function callWeaverCloud<A extends WeaverCloudAction>(
  action: A,
  ...args: CloudCallWithOptsArgs<A, { silent?: boolean }>
): Promise<CloudActionOutput<A>> {
  const [payload, opts = {}] = args;
  const data = await dispatchApi<CloudActionOutput<A>>(action, isRecord(payload) ? payload : {}, opts);
  if (!READ_ONLY_ACTIONS.has(action)) invalidateWeaverDashboardCache();
  return data;
}

function parseReviewerSession(raw: unknown): ReviewerSession | null {
  if (!isRecord(raw)) return null;
  const token = typeof raw.token === "string" ? raw.token.trim() : "", rev = raw.reviewer;
  if (!token || !isRecord(rev) || typeof rev._id !== "string" || typeof rev.username !== "string" || typeof rev.displayName !== "string") return null;
  const reviewer: ReviewerSession["reviewer"] = { _id: rev._id, username: rev.username, displayName: rev.displayName };
  for (const k of ["todayCount", "totalCount", "exquisiteCount", "passCount", "rejectCount"] as const) if (typeof rev[k] === "number") reviewer[k] = rev[k];
  return { token, expiresAt: typeof raw.expiresAt === "number" && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0, reviewer };
}

export function getReviewerSession(): ReviewerSession | null {
  const gd = getGd();
  const check = (s: ReviewerSession | null) => (!s ? null : s.expiresAt > 0 && Date.now() >= s.expiresAt ? (clearReviewerSession(), null) : s);
  const mem = parseReviewerSession(gd?.reviewerSession);
  if (mem) return check(mem);
  try { const stored = check(parseReviewerSession(wx?.getStorageSync?.(REVIEWER_SESSION_KEY))); if (stored && gd) gd.reviewerSession = stored; return stored; } catch (err) { console.warn("[cloud] getReviewerSession storage failed:", err); return null; }
}

export function saveReviewerSession(session: ReviewerSession): void {
  const gd = getGd();
  if (gd) gd.reviewerSession = session;
  try { wx?.setStorageSync?.(REVIEWER_SESSION_KEY, session); } catch (err) { console.warn("[cloud] saveReviewerSession storage failed:", err); }
}

export function clearReviewerSession(): void {
  const gd = getGd();
  if (gd) gd.reviewerSession = null;
  try { wx?.removeStorageSync?.(REVIEWER_SESSION_KEY); } catch (err) { console.warn("[cloud] clearReviewerSession storage failed:", err); }
}

export function callReviewerCloud<A extends ReviewerCloudAction>(
  action: A,
  ...args: CloudCallWithOptsArgs<A, { silent?: boolean }>
): Promise<CloudActionOutput<A>> {
  const [payload, opts = {}] = args;
  const rawPayload: Record<string, unknown> = isRecord(payload) ? payload : {};
  const explicit = typeof rawPayload.reviewerToken === "string" ? rawPayload.reviewerToken.trim() : "";
  const reviewerToken = action !== "reviewer.login" ? explicit || getReviewerSession()?.token || "" : "";
  return dispatchApi<CloudActionOutput<A>>(action, reviewerToken ? { ...rawPayload, reviewerToken } : { ...rawPayload }, opts, reviewerToken ? { reviewerToken } : {});
}

export function refreshWeaverSubscribeState(): Promise<SubscribeState> {
  return new Promise((resolve) => {
    const gd = getGd(), fallback: SubscribeState = gd?._subscribeState ?? { synced: false, mainSwitch: true, itemSettings: {} };
    if (!wx?.getSetting) return resolve(fallback);
    try {
      wx.getSetting({
        withSubscriptions: true,
        success(res) {
          const sub = res?.subscriptionsSetting ?? {};
          const next: SubscribeState = { synced: true, mainSwitch: sub.mainSwitch !== false, itemSettings: sub.itemSettings && typeof sub.itemSettings === "object" ? { ...sub.itemSettings } : {} };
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
    const gd = getGd(), tpls = gd?.subscribeTemplates ?? {};
    const allIds = [tpls.dispatchOffer, tpls.reviewResult, tpls.yarnDispatched].filter((id): id is string => typeof id === "string" && id.trim().length > 0 && !id.trim().endsWith("_PLACEHOLDER"));
    if (!allIds.length || !wx?.requestSubscribeMessage) return resolve(false);
    const cache = gd?._subscribeState as SubscribeState | undefined, items = cache?.itemSettings ?? {};
    const activeIds = allIds.filter((id) => items[id] !== "reject" && items[id] !== "ban");
    if ((cache?.synced === true && cache.mainSwitch === false) || !activeIds.length) {
      if (options.force && wx?.openSetting) {
        try { wx.openSetting({ withSubscriptions: true, complete: () => { void refreshWeaverSubscribeState(); resolve(false); } }); return; } catch (err) { console.warn("[cloud] wx.openSetting failed:", err); }
      }
      return resolve(false);
    }
    if (!(cache?.synced === true && activeIds.every((id) => items[id] === "accept"))) {
      const now = Date.now();
      let last = Number(gd?._lastSubscribePromptAt || 0);
      if (last <= 0) { try { last = Number(wx?.getStorageSync?.(SUB_LAST_PROMPT_KEY) || 0); if (last > 0 && gd) gd._lastSubscribePromptAt = last; } catch (err) { console.warn("[cloud] getStorageSync subscribe prompt failed:", err); } }
      if (!options.force && last > 0 && now - last < (options.cooldownMs ?? SUB_COOLDOWN_MS)) return resolve(false);
      if (gd) gd._lastSubscribePromptAt = now;
      try { wx?.setStorageSync?.(SUB_LAST_PROMPT_KEY, now); } catch (err) { console.warn("[cloud] setStorageSync subscribe prompt failed:", err); }
    }
    let settled = false;
    const finish = (accepted: boolean) => { if (!settled) { settled = true; void refreshWeaverSubscribeState(); resolve(accepted); } };
    try {
      wx.requestSubscribeMessage({
        tmplIds: activeIds,
        success: (res) => finish(Boolean(res && activeIds.some((id) => res[id] === "accept"))),
        fail: () => finish(false),
        complete: (res) => {
          if (settled) return;
          if (res && typeof res === "object" && activeIds.some((id) => id in res)) finish(activeIds.some((id) => res[id] === "accept"));
          else finish(!(typeof res?.errMsg === "string" && res.errMsg.includes(":fail")));
        },
      });
    } catch { finish(false); }
  });
}

export async function chooseWeChatAddressNormalized(fallbackRegion?: { province?: string; city?: string; district?: string }): Promise<NormalizedWeChatAddress> {
  if (!wx?.chooseAddress) throw apiErr("当前环境暂不支持微信地址簿", "UNSUPPORTED");
  const c = await new Promise<WxChooseAddressSuccess>((resolve, reject) => wx.chooseAddress!({ success: resolve, fail: reject }));
  const rawProv = String(c.provinceName || "").trim();
  const rawCity = String(c.cityName || "").trim();
  const rawDist = String(c.countyName || "").trim();
  const useFallback = !rawProv && !rawCity;
  return {
    contactName: String(c.userName || "").trim(), contactPhone: normalizePhoneDigits(String(c.telNumber || "")),
    province: useFallback ? String(fallbackRegion?.province || "").trim() : rawProv,
    city: useFallback ? String(fallbackRegion?.city || "").trim() : rawCity,
    district: useFallback ? String(fallbackRegion?.district || "").trim() : rawDist,
    detail: String(c.detailInfo || "").trim(),
  };
}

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
    try { const fsm = wx.getFileSystemManager?.(); if (fsm && filePath) base64 = String(fsm.readFileSync(filePath, "base64") || ""); } catch (err) { console.warn("[cloud] readFileSync failed before dev upload:", err); }
    const res: CloudResult<{ fileID?: string }> & { fileID?: string } = await postLocalDev<{ fileID?: string }>(`${origin}/__dev/upload`, { fileName: cloudPath.split("/").pop() || "photo.jpg", base64 });
    const fileID = (typeof res.fileID === "string" ? res.fileID : "") || res?.data?.fileID;
    if (!res.ok || !fileID) throw apiErr(res.message || "本地图片上传失败", res.code);
    return String(fileID);
  }
  const client = await getCloudClient();
  if (typeof client.uploadFile !== "function") throw apiErr("图片上传通道暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  const fileID = String((await client.uploadFile({ cloudPath, filePath }))?.fileID || "").trim();
  if (!fileID) throw apiErr("图片上传未返回有效地址，请重试", "UPLOAD_FAILED");
  return fileID;
}
