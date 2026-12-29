/// <reference path="../typings/wx.d.ts" />
import type { BuyerCloudAction, CloudActionOutput, CloudCallWithOptsArgs } from "../../shared/src/contracts/cloudContracts.ts";
import {
  UPGRADE_FALLBACK_COPY,
  UPGRADE_PROMPT_COPY,
  apiErr,
  createUpdateManagerController,
  fenToYuanText,
  initCloudRuntime,
  isRecord,
  isWeChatCancelError,
  normalizePhoneDigits,
  postLocalJson,
  readErrorCode,
  readErrorMessage,
  resolveCloudClient,
} from "./sharedPrimitives";
import type { CloudResult } from "./sharedPrimitives";

export {
  UPGRADE_FALLBACK_COPY,
  UPGRADE_PROMPT_COPY,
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

export const CLIENT_CONTRACT_EPOCH = 3;
const buyerUpdater = createUpdateManagerController();
export const registerBuyerUpdateManager = (): void => buyerUpdater.register();
export const getAppGlobal = (): BuyerGlobalData | undefined => (typeof getApp === "function" ? getApp()?.globalData : undefined);
export const isBuyerLocalDev = (): boolean => Boolean(getAppGlobal()?.localDev?.enabled);
export const initBuyerCloudRuntime = (gd: BuyerCloudRuntimeHost): void => initCloudRuntime(gd);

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
      : (((await (await resolveCloudClient(getAppGlobal())).callFunction({ name: "wxtz-api", data: { action, app: "mp-buyer", clientMeta, payload: reqPayload } }))?.result || {}) as CloudResult<CloudActionOutput<A>>);
  } catch (err: unknown) { return fail(readErrorMessage(err, "网络异常，请稍后重试"), readErrorCode(err) || "NETWORK_ERROR"); }
  if (!body.ok) {
    if (body.code === "UPGRADE_REQUIRED") {
      buyerUpdater.prompt();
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
