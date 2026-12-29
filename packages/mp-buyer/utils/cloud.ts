/// <reference path="../typings/wx.d.ts" />
import type { BuyerCloudAction, CloudActionOutput, CloudCallWithOptsArgs } from "../../shared/src/contracts/cloudContracts.ts";
import {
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

export type BuyerSellability = NonNullable<CloudActionOutput<"buyer.listCatalog">["sellabilityByProductId"]>[string];
export type BuyerProductRaw = CloudActionOutput<"buyer.listCatalog">["products"][number];
export type BuyerCatalogResponse = CloudActionOutput<"buyer.listCatalog">;
export type BuyerAddressRaw = {
  _id?: string; contactName?: string; contactPhone?: string; province?: string; city?: string; district?: string; detail?: string;
};
export type BuyerOrderHistoryItem = CloudActionOutput<"buyer.listOrders">["orders"][number];
export type BuyerProductView = {
  _id: string; skuCode: string; saleType: "made_to_order" | "ready_stock"; title: string;
  priceYuan: string; sellable: boolean; availableUnits: number; capacityLabel: string;
};
export type BuyerCloudRuntimeHost = Pick<BuyerGlobalData, "cloudEnvId" | "cloudResourceAppid" | "_cloudInstance" | "_cloudInitPromise">;
type CloudResult<T = unknown> = { ok: boolean; data?: T; code?: string; message?: string };

export const CLIENT_CONTRACT_EPOCH = 3;
export const UPGRADE_PROMPT_COPY = "小程序有新功能啦，点一下马上更新";
export const UPGRADE_FALLBACK_COPY = "小程序有新功能啦，请稍后重新打开小程序";
const UPDATE_NOT_READY_COPY = "更新还没准备好，请稍后再试";
let upgradeModalShowing = false;
let updateManagerBound = false;
let updateReady = false;
let pendingApplyOnReady = false;
let boundUpdateManager: WxUpdateManager | undefined;

function ensureBuyerUpdateManager(existingUm?: WxUpdateManager): WxUpdateManager | undefined {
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
      promptBuyerMiniProgramUpgrade(um);
    });
    um.onUpdateFailed(() => {
      updateReady = false;
      pendingApplyOnReady = false;
      wx?.showToast?.({ title: UPDATE_NOT_READY_COPY, icon: "none", duration: 2600 });
    });
  }
  return um;
}

export function registerBuyerUpdateManager(): void {
  ensureBuyerUpdateManager();
}

function promptBuyerMiniProgramUpgrade(existingUm?: WxUpdateManager): void {
  if (upgradeModalShowing) return;
  const um = ensureBuyerUpdateManager(existingUm);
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

export const getAppGlobal = (): BuyerGlobalData | undefined => (typeof getApp === "function" ? getApp()?.globalData : undefined);
const apiErr = (message: string, code?: string): Error & { code?: string } => Object.assign(new Error(message), code ? { code } : {});
export const isBuyerLocalDev = (): boolean => Boolean(getAppGlobal()?.localDev?.enabled);

function postLocalJson<T = Record<string, unknown>>(url: string, data: Record<string, unknown>): Promise<CloudResult<T>> {
  return new Promise((resolve, reject) => wx.request({
    url, method: "POST", header: { "Content-Type": "application/json" }, timeout: 15_000, data,
    success({ statusCode, data: p }) {
      const rec = isRecord(p) ? p : null;
      if (typeof statusCode === "number" && statusCode >= 400) return reject(apiErr(typeof rec?.message === "string" ? rec.message : `请求失败 (${statusCode})`, typeof rec?.code === "string" ? rec.code : "HTTP_ERROR"));
      if (!rec) return reject(apiErr("服务端返回数据格式异常，请稍后重试", "INVALID_RESPONSE"));
      resolve(rec as unknown as CloudResult<T>);
    },
    fail: (err) => reject(apiErr(readErrorMessage(err, "无法连接本机联调服务，请先运行 npm run dev"), "NETWORK_ERROR")),
  }));
}

export function initBuyerCloudRuntime(gd: BuyerCloudRuntimeHost): void {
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

async function getBuyerCloudClient(): Promise<WxCloudInstance> {
  const gd = getAppGlobal();
  if (gd && !gd._cloudInitPromise && !gd._cloudInstance && gd.cloudResourceAppid && gd.cloudEnvId && wx?.cloud?.Cloud) initBuyerCloudRuntime(gd);
  const client = (await gd?._cloudInitPromise) || gd?._cloudInstance || wx?.cloud;
  if (!client || typeof client.callFunction !== "function") throw apiErr("云服务暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  return client;
}

export async function callBuyerCloud<A extends BuyerCloudAction>(
  action: A,
  ...args: CloudCallWithOptsArgs<A, { silent?: boolean }>
): Promise<CloudActionOutput<A>> {
  const [payload, opts = {}] = args;
  const localDev = getAppGlobal()?.localDev;
  const fail = (msg: string, code?: string): never => {
    if (!opts.silent) wx?.showToast?.({ title: msg, icon: "none", duration: 2600 });
    throw apiErr(msg, code);
  };
  const reqPayload: Record<string, unknown> = isRecord(payload) ? payload : {};
  const clientMeta = { epoch: CLIENT_CONTRACT_EPOCH, clientApp: "mp-buyer" };
  let body: CloudResult<CloudActionOutput<A>>;
  try {
    body = localDev?.enabled && localDev.apiUrl
      ? await postLocalJson<CloudActionOutput<A>>(localDev.apiUrl, { action, app: "mp-buyer", openid: localDev.openid || "oid_b_demo_01", clientMeta, payload: reqPayload })
      : (((await (await getBuyerCloudClient()).callFunction({ name: "wxtz-api", data: { action, app: "mp-buyer", clientMeta, payload: reqPayload } }))?.result || {}) as CloudResult<CloudActionOutput<A>>);
  } catch (err: unknown) { return fail(readErrorMessage(err, "网络异常，请稍后重试"), readErrorCode(err) || "NETWORK_ERROR"); }
  if (!body.ok) {
    if (body.code === "UPGRADE_REQUIRED") {
      promptBuyerMiniProgramUpgrade();
      throw apiErr(UPGRADE_FALLBACK_COPY, "UPGRADE_REQUIRED");
    }
    return fail(body.message || "请求失败，请稍后重试", body.code);
  }
  return body.data as CloudActionOutput<A>;
}

export function requestBuyerPayment(params: { orderId: string; payParams?: Record<string, unknown>; onPaid: () => void; onFail?: (reason: string) => void }): Promise<boolean> {
  const fail = (msg: string, toast = true): false => { if (toast) wx?.showToast?.({ title: msg, icon: "none" }); params.onFail?.(msg); return false; };
  const localDev = getAppGlobal()?.localDev;
  if (localDev?.enabled && localDev.devOrigin) {
    const sim = async (): Promise<boolean> => {
      try { const res = await postLocalJson(`${localDev.devOrigin}/__dev/simulate-wxpay`, { orderId: params.orderId }); return res?.ok ? (params.onPaid(), true) : fail(res?.message || "本地模拟支付失败"); }
      catch (err: unknown) { return fail(readErrorMessage(err, "本地模拟支付失败")); }
    };
    if (!wx?.showModal) return sim();
    return new Promise<boolean>((resolve) => wx.showModal!({
      title: "本机联调模拟微信支付", content: `确认模拟支付单号 ${params.orderId} 并触发 webhook.wxpay？`, confirmText: "模拟付款",
      success: (r) => { if (r?.confirm) { void sim().then(resolve, () => resolve(false)); } else { resolve(fail("已取消支付", false)); } },
      fail: () => resolve(fail("已取消支付", false)),
    }));
  }
  if (!wx?.requestPayment || !params.payParams || !Object.keys(params.payParams).length) return Promise.resolve(fail("支付参数异常，请重试"));
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; resolve(ok); } };
    try {
      wx.requestPayment!({
        ...params.payParams,
        success: () => { params.onPaid(); finish(true); },
        fail: (err) => { if (!isWeChatCancelError(err)) wx?.showToast?.({ title: "支付未完成，请重试", icon: "none" }); params.onFail?.(readErrorMessage(err, "支付已取消")); finish(false); },
        complete: () => finish(false),
      });
    } catch (err: unknown) { params.onFail?.(readErrorMessage(err, "拉起支付失败")); finish(false); }
  });
}

export function ensureBuyerLoggedIn(phoneOrOpts?: string | { phone?: string; phoneCode?: string; nickname?: string; silent?: boolean }, nickname?: string): Promise<CloudActionOutput<"auth.login">> {
  const o = typeof phoneOrOpts === "object" && phoneOrOpts !== null ? phoneOrOpts : { phone: phoneOrOpts, nickname };
  return callBuyerCloud("auth.login", { ...(o.phoneCode ? { phoneCode: o.phoneCode } : o.phone && isBuyerLocalDev() ? { phone: o.phone } : {}), ...(o.nickname ? { nickname: o.nickname } : {}) }, { silent: o.silent });
}
