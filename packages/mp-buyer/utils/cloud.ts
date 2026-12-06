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

export interface CallBuyerCloudOptions {
  silent?: boolean;
}

export interface BuyerProductRaw {
  _id: string;
  skuCode: string;
  saleType: "made_to_order" | "ready_stock";
  title: string;
  priceFen: number;
  buyerShipFeeFen?: number;
  etaText?: string;
}

export interface BuyerCatalogResponse {
  products: BuyerProductRaw[];
  readyStockBySku: Record<string, number>;
}

export interface BuyerSellabilityResponse {
  sellable: boolean;
  availableReadyUnits?: number;
  availableUnits?: number;
  reason?: "temporarily_sold_out" | "off_sale";
}

export interface BuyerCreateOrderResponse {
  order?: { _id?: string };
  prepay?: { prepayId?: string; payParams?: Record<string, unknown> };
}

const REQUEST_TIMEOUT_MS = 15_000;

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

export function isBuyerLocalDev(): boolean {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  return Boolean(localDev?.enabled);
}

function postLocalJson<T = any>(url: string, data: Record<string, unknown>): Promise<CloudApiResult<T>> {
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: "POST",
      header: { "Content-Type": "application/json" },
      timeout: REQUEST_TIMEOUT_MS,
      data,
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
        reject(createApiError(err?.errMsg || "无法连接本机联调服务，请先运行 npm run dev", "NETWORK_ERROR"));
      },
    });
  });
}

/**
 * Initializes native `wx.cloud` (host Mini-Program) or cross-AppID shared `wx.cloud.Cloud`
 * (secondary same-entity Mini-Program when `cloudResourceAppid` + `cloudEnvId` are configured).
 */
export function initBuyerCloudRuntime(globalData: Record<string, any>): void {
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

async function getBuyerCloudClient(): Promise<any> {
  const app = typeof getApp === "function" ? getApp() : null;
  const gd = app?.globalData;
  if (gd?._cloudInitPromise) {
    return gd._cloudInitPromise;
  }
  if (gd && !gd._cloudInstance && gd.cloudResourceAppid && gd.cloudEnvId && wx?.cloud?.Cloud) {
    initBuyerCloudRuntime(gd);
    if (gd._cloudInitPromise) return gd._cloudInitPromise;
  }
  const client = gd?._cloudInstance || wx?.cloud;
  if (!client || typeof client.callFunction !== "function") {
    throw createApiError("云服务暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  }
  return client;
}

export async function callBuyerCloud<T = any>(
  action: string,
  payload: Record<string, unknown> = {},
  opts: CallBuyerCloudOptions = {},
): Promise<T> {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  let body: CloudApiResult<T>;
  try {
    if (localDev?.enabled && localDev.apiUrl) {
      body = await postLocalJson<T>(localDev.apiUrl, {
        action,
        app: "mp-buyer",
        openid: localDev.openid || "oid_b_demo_01",
        payload,
      });
    } else {
      const cloudClient = await getBuyerCloudClient();
      const res = await cloudClient.callFunction({
        name: "wxtz-api",
        data: {
          action,
          app: "mp-buyer",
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
  return body.data as T;
}

/**
 * Invokes real WeChat Pay in CloudBase production, or triggers local dev `webhook.wxpay`
 * after user confirmation when `app.globalData.localDev.enabled` is true.
 * Resolves `true` when payment succeeded and `false` on cancel/failure/missing payParams.
 */
export function requestBuyerPayment(params: {
  orderId: string;
  payParams?: Record<string, unknown>;
  onPaid: () => void;
  onFail?: (reason: string) => void;
}): Promise<boolean> {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  if (localDev?.enabled && localDev.devOrigin) {
    const triggerWebhook = async (): Promise<boolean> => {
      try {
        const res = await postLocalJson(`${localDev.devOrigin}/__dev/simulate-wxpay`, {
          orderId: params.orderId,
        });
        if (res?.ok) {
          params.onPaid();
          return true;
        }
        const msg = res?.message || "本地模拟支付失败";
        wx?.showToast?.({ title: msg, icon: "none" });
        params.onFail?.(msg);
        return false;
      } catch (err: any) {
        const msg = err?.message || "本地模拟支付失败";
        wx?.showToast?.({ title: msg, icon: "none" });
        params.onFail?.(msg);
        return false;
      }
    };

    if (wx?.showModal) {
      return new Promise<boolean>((resolve) => {
        wx.showModal!({
          title: "本机联调模拟微信支付",
          content: `确认模拟支付单号 ${params.orderId} 并触发 webhook.wxpay？`,
          confirmText: "模拟付款",
          success(modalRes: any) {
            if (modalRes?.confirm) {
              triggerWebhook().then(resolve, () => resolve(false));
            } else {
              params.onFail?.("已取消支付");
              resolve(false);
            }
          },
          fail() {
            params.onFail?.("已取消支付");
            resolve(false);
          },
        });
      });
    }
    return triggerWebhook();
  }

  if (wx?.requestPayment && params.payParams && Object.keys(params.payParams).length > 0) {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      try {
        wx.requestPayment!({
          ...params.payParams,
          success: () => {
            params.onPaid();
            finish(true);
          },
          fail: (err: any) => {
            if (!isWeChatCancelError(err)) {
              wx?.showToast?.({ title: "支付未完成，请重试", icon: "none" });
            }
            params.onFail?.(String(err?.errMsg || "支付已取消"));
            finish(false);
          },
          complete: () => {
            finish(false);
          },
        });
      } catch (err: any) {
        params.onFail?.(String(err?.message || "拉起支付失败"));
        finish(false);
      }
    });
  }

  return Promise.resolve(false);
}

export async function ensureBuyerLoggedIn(
  phoneOrOpts?: string | { phone?: string; phoneCode?: string; nickname?: string; silent?: boolean },
  nickname?: string,
): Promise<any> {
  if (typeof phoneOrOpts === "object" && phoneOrOpts !== null) {
    const allowPlainPhone = isBuyerLocalDev();
    const payload: Record<string, unknown> = {};
    if (phoneOrOpts.phoneCode) {
      payload.phoneCode = phoneOrOpts.phoneCode;
    } else if (phoneOrOpts.phone && allowPlainPhone) {
      payload.phone = phoneOrOpts.phone;
    }
    if (phoneOrOpts.nickname) {
      payload.nickname = phoneOrOpts.nickname;
    }
    return callBuyerCloud("auth.login", payload, { silent: phoneOrOpts.silent });
  }
  const allowPlainPhone = isBuyerLocalDev();
  return callBuyerCloud("auth.login", {
    ...(phoneOrOpts && allowPlainPhone ? { phone: phoneOrOpts } : {}),
    ...(nickname ? { nickname } : {}),
  });
}

export function fenToYuanText(fen: number | undefined | null): string {
  const n = typeof fen === "number" && Number.isFinite(fen) ? fen : 0;
  return (n / 100).toFixed(2);
}
