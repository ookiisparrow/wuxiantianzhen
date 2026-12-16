/// <reference path="../typings/wx.d.ts" />

export type BuyerSellability = { sellable: boolean; availableReadyUnits?: number; availableUnits?: number };
export type BuyerProductRaw = {
  _id: string; skuCode: string; saleType: "made_to_order" | "ready_stock"; title: string; priceFen: number;
  sellable?: boolean; availableUnits?: number; availableReadyUnits?: number; sellability?: BuyerSellability;
};
export type BuyerCatalogResponse = {
  products: BuyerProductRaw[]; readyStockBySku: Record<string, number>; sellabilityByProductId?: Record<string, BuyerSellability>;
};
export type BuyerAddressRaw = {
  _id?: string; contactName?: string; contactPhone?: string; province?: string; city?: string; district?: string; detail?: string;
};
export type BuyerOrderHistoryItem = {
  order: { _id: string; productId?: string; receiverAddrId?: string; skuCode?: string; qty?: number; totalPaidFen?: number; status: string; createdAt?: number };
  packageId?: string; packageStatus?: string; trackingNo?: string; carrierCode?: string; latestRefund?: { status: string };
  prepayPayParams?: Record<string, string>; prepayCreatedAt?: number;
};
type CloudResult<T = any> = { ok: boolean; data?: T; code?: string; message?: string };

export const getAppGlobal = (): Record<string, any> | undefined => (typeof getApp === "function" ? getApp()?.globalData : undefined);
const apiErr = (message: string, code?: string): Error & { code?: string } => Object.assign(new Error(message), code ? { code } : {});
export const isWeChatCancelError = (err: unknown): boolean => String((err as any)?.errMsg || (err as any)?.message || "").toLowerCase().includes("cancel");
export const isBuyerLocalDev = (): boolean => Boolean(getAppGlobal()?.localDev?.enabled);
export const fenToYuanText = (fen: number | undefined | null): string => (typeof fen === "number" && Number.isFinite(fen) ? fen / 100 : 0).toFixed(2);
export const normalizePhoneDigits = (raw: string): string => { const d = String(raw || "").replace(/\D+/g, ""); return (d.length === 13 && d.startsWith("86") ? d.slice(2) : d).slice(0, 11); };

function postLocalJson<T = any>(url: string, data: Record<string, unknown>): Promise<CloudResult<T>> {
  return new Promise((resolve, reject) => wx.request({
    url, method: "POST", header: { "Content-Type": "application/json" }, timeout: 15_000, data,
    success({ statusCode, data: p }: any) {
      if (typeof statusCode === "number" && statusCode >= 400) return reject(apiErr(typeof p?.message === "string" ? p.message : `请求失败 (${statusCode})`, typeof p?.code === "string" ? p.code : "HTTP_ERROR"));
      if (!p || typeof p !== "object") return reject(apiErr("服务端返回数据格式异常，请稍后重试", "INVALID_RESPONSE"));
      resolve(p as CloudResult<T>);
    },
    fail: (err: any) => reject(apiErr(err?.errMsg || "无法连接本机联调服务，请先运行 npm run dev", "NETWORK_ERROR")),
  }));
}

export function initBuyerCloudRuntime(gd: Record<string, any>): void {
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

async function getBuyerCloudClient(): Promise<any> {
  const gd = getAppGlobal();
  if (gd && !gd._cloudInitPromise && !gd._cloudInstance && gd.cloudResourceAppid && gd.cloudEnvId && wx?.cloud?.Cloud) initBuyerCloudRuntime(gd);
  const client = (await gd?._cloudInitPromise) || gd?._cloudInstance || wx?.cloud;
  if (!client || typeof client.callFunction !== "function") throw apiErr("云服务暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  return client;
}

export async function callBuyerCloud<T = any>(action: string, payload: Record<string, unknown> = {}, opts: { silent?: boolean } = {}): Promise<T> {
  const localDev = getAppGlobal()?.localDev;
  const fail = (msg: string, code?: string): never => {
    if (!opts.silent) wx?.showToast?.({ title: msg, icon: "none", duration: 2600 });
    throw apiErr(msg, code);
  };
  let body: CloudResult<T>;
  try {
    body = localDev?.enabled && localDev.apiUrl
      ? await postLocalJson<T>(localDev.apiUrl, { action, app: "mp-buyer", openid: localDev.openid || "oid_b_demo_01", payload })
      : (((await (await getBuyerCloudClient()).callFunction({ name: "wxtz-api", data: { action, app: "mp-buyer", payload } }))?.result || {}) as CloudResult<T>);
  } catch (err: any) { return fail(err?.message || "网络异常，请稍后重试", err?.code || "NETWORK_ERROR"); }
  if (!body.ok) return fail(body.message || "请求失败，请稍后重试", body.code);
  return body.data as T;
}

export function requestBuyerPayment(params: { orderId: string; payParams?: Record<string, unknown>; onPaid: () => void; onFail?: (reason: string) => void }): Promise<boolean> {
  const fail = (msg: string, toast = true): false => { if (toast) wx?.showToast?.({ title: msg, icon: "none" }); params.onFail?.(msg); return false; };
  const localDev = getAppGlobal()?.localDev;
  if (localDev?.enabled && localDev.devOrigin) {
    const sim = async (): Promise<boolean> => {
      try { const res = await postLocalJson(`${localDev.devOrigin}/__dev/simulate-wxpay`, { orderId: params.orderId }); return res?.ok ? (params.onPaid(), true) : fail(res?.message || "本地模拟支付失败"); }
      catch (err: any) { return fail(err?.message || "本地模拟支付失败"); }
    };
    if (!wx?.showModal) return sim();
    return new Promise<boolean>((resolve) => wx.showModal!({
      title: "本机联调模拟微信支付", content: `确认模拟支付单号 ${params.orderId} 并触发 webhook.wxpay？`, confirmText: "模拟付款",
      success: (r: any) => { if (r?.confirm) { void sim().then(resolve, () => resolve(false)); } else { resolve(fail("已取消支付", false)); } },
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
        fail: (err: any) => { if (!isWeChatCancelError(err)) wx?.showToast?.({ title: "支付未完成，请重试", icon: "none" }); params.onFail?.(String(err?.errMsg || "支付已取消")); finish(false); },
        complete: () => finish(false),
      });
    } catch (err: any) { params.onFail?.(String(err?.message || "拉起支付失败")); finish(false); }
  });
}

export function ensureBuyerLoggedIn(phoneOrOpts?: string | { phone?: string; phoneCode?: string; nickname?: string; silent?: boolean }, nickname?: string): Promise<any> {
  const o = typeof phoneOrOpts === "object" && phoneOrOpts !== null ? phoneOrOpts : { phone: phoneOrOpts, nickname };
  return callBuyerCloud("auth.login", { ...(o.phoneCode ? { phoneCode: o.phoneCode } : o.phone && isBuyerLocalDev() ? { phone: o.phone } : {}), ...(o.nickname ? { nickname: o.nickname } : {}) }, { silent: o.silent });
}
