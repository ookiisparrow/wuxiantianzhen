/// <reference path="../typings/wx.d.ts" />
// AUTO-GENERATED FROM packages/shared/src/clientPrimitives.ts + packages/shared/src/contracts/cloudContracts.ts + scripts/sync-shared-browser.mjs — DO NOT EDIT.
// Run: node scripts/sync-shared-browser.mjs

export const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;

export const toCstDate = (utcMs: number): Date => new Date(utcMs + CST_OFFSET_MS);

export const excelSerialToCstUtcMs = (serial: number): number =>
  Math.round((serial - 25569) * DAY_MS) - CST_OFFSET_MS;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function readErrorMessage(err: unknown, fallback = ""): string {
  if (typeof err === "string" && err) return err;
  if (isRecord(err)) {
    if (typeof err.message === "string" && err.message) return err.message;
    if (typeof err.errMsg === "string" && err.errMsg) return err.errMsg;
  }
  return fallback;
}

export const readErrorCode = (err: unknown): string =>
  isRecord(err) && typeof err.code === "string" ? err.code : "";

export const isWeChatCancelError = (err: unknown): boolean =>
  isRecord(err) && String(err.errMsg || err.message || "").toLowerCase().includes("cancel");

export const normalizePhoneDigits = (raw: string): string => {
  const d = String(raw || "").replace(/\D+/g, "");
  return (d.length === 13 && d.startsWith("86") ? d.slice(2) : d).slice(0, 11);
};

export const fenToYuanText = (fen: number | undefined | null): string =>
  (typeof fen === "number" && Number.isFinite(fen) ? fen / 100 : 0).toFixed(2);

export const BUYER_REFUND_TRIGGERS = Object.freeze([
  "buyer_pre_dispatch",
  "buyer_in_making",
  "in_transit_intercept",
  "buyer_return_7d",
  "quality_defect",
] as const);

export type CloudResult<T = unknown> = { ok: boolean; data?: T; code?: string; message?: string };
export type CloudRuntimeHost = { cloudEnvId?: string; cloudResourceAppid?: string; _cloudInstance?: WxCloudInstance | null; _cloudInitPromise?: Promise<WxCloudInstance> | null };

export const UPGRADE_PROMPT_COPY = "小程序有新功能啦，点一下马上更新";
export const UPGRADE_FALLBACK_COPY = "小程序有新功能啦，请稍后重新打开小程序";
const UPDATE_NOT_READY_COPY = "更新还没准备好，请稍后再试";

export const apiErr = (message: string, code?: string): Error & { code?: string } => Object.assign(new Error(message), code ? { code } : {});

export function createUpdateManagerController(): { register: () => void; prompt: (existingUm?: WxUpdateManager) => void } {
  let modalShowing = false;
  let bound = false;
  let ready = false;
  let pendingApply = false;
  let boundUm: WxUpdateManager | undefined;
  const ensure = (existingUm?: WxUpdateManager): WxUpdateManager | undefined => {
    const um = existingUm ?? boundUm ?? (typeof wx?.getUpdateManager === "function" ? wx.getUpdateManager() : undefined);
    if (!um) return undefined;
    if (!bound) {
      bound = true;
      boundUm = um;
      um.onUpdateReady(() => {
        ready = true;
        if (pendingApply) { pendingApply = false; um.applyUpdate(); return; }
        prompt(um);
      });
      um.onUpdateFailed(() => {
        ready = false;
        pendingApply = false;
        wx?.showToast?.({ title: UPDATE_NOT_READY_COPY, icon: "none", duration: 2600 });
      });
    }
    return um;
  };
  const prompt = (existingUm?: WxUpdateManager): void => {
    if (modalShowing) return;
    const um = ensure(existingUm);
    if (!um || !ready) {
      if (um && !wx?.showModal) pendingApply = true;
      wx?.showToast?.({ title: UPGRADE_FALLBACK_COPY, icon: "none", duration: 2600 });
      return;
    }
    if (!wx?.showModal) { um.applyUpdate(); return; }
    modalShowing = true;
    wx.showModal({
      title: "发现新版本",
      content: UPGRADE_PROMPT_COPY,
      showCancel: false,
      confirmText: "立即更新",
      success: (res) => { modalShowing = false; if (res?.confirm && ready) um.applyUpdate(); },
      fail: () => { modalShowing = false; },
    });
  };
  return { register: () => { ensure(); }, prompt };
}

export function postLocalJson<T = Record<string, unknown>>(url: string, data: Record<string, unknown>): Promise<CloudResult<T>> {
  return new Promise((resolve, reject) => wx.request({
    url, method: "POST", header: { "Content-Type": "application/json" }, timeout: 15_000, data,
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

export function initCloudRuntime(gd: CloudRuntimeHost): void {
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

export async function resolveCloudClient(gd?: CloudRuntimeHost): Promise<WxCloudInstance> {
  if (gd && !gd._cloudInitPromise && !gd._cloudInstance && gd.cloudResourceAppid && gd.cloudEnvId && wx?.cloud?.Cloud) initCloudRuntime(gd);
  const client = (await gd?._cloudInitPromise) || gd?._cloudInstance || wx?.cloud;
  if (!client || typeof client.callFunction !== "function") throw apiErr("云服务暂不可用，请稍后重试", "CLOUD_UNAVAILABLE");
  return client;
}
