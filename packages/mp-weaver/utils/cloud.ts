declare const wx: any;
declare function getApp(): any;

export interface CloudApiResult<T = any> {
  ok: boolean;
  data?: T;
  code?: string;
  message?: string;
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
      data: body,
      success(res: any) {
        resolve((res?.data ?? {}) as CloudApiResult<T>);
      },
      fail(err: any) {
        const rawMsg = String(err?.errMsg || "");
        if (rawMsg.includes("url not in domain list")) {
          reject(new Error("手机预览请先点右上角「···」选「打开调试」，重启后即可连上电脑联调服务"));
          return;
        }
        reject(new Error(rawMsg || "无法连接本机联调服务，请确认手机和电脑在同一 Wi-Fi 并已运行 npm run dev"));
      },
    });
  });
}

/**
 * Calls unified CloudBase router `wxtz-api` with `app: 'mp-weaver'`.
 * Automatically routes via `wx.request` when `app.globalData.localDev.enabled` is true.
 */
export async function callWeaverCloud<T = any>(
  action: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const localDev = typeof getApp === "function" ? getApp()?.globalData?.localDev : undefined;
  let body: CloudApiResult<T>;
  if (localDev?.enabled && localDev.apiUrl) {
    body = await postLocalDev<T>(localDev.apiUrl, {
      action,
      app: "mp-weaver",
      openid: localDev.openid || "oid_w_live_01",
      payload,
    });
  } else {
    const res = await wx.cloud.callFunction({
      name: "wxtz-api",
      data: {
        action,
        app: "mp-weaver",
        payload,
      },
    });
    body = (res?.result ?? {}) as CloudApiResult<T>;
  }
  if (!body.ok) {
    const msg = body.message || "请求失败，请稍后重试";
    wx.showToast({ title: msg, icon: "none", duration: 2600 });
    throw new Error(msg);
  }
  return body.data as T;
}

/**
 * Piggybacks `wx.requestSubscribeMessage` onto high-frequency weaver button taps
 * (accepting offers, submitting photos, claiming yarn) so subscribe message quota never runs dry.
 */
export function accumulateWeaverSubscribeQuota(): Promise<void> {
  return new Promise((resolve) => {
    const app = getApp();
    const tpls = app?.globalData?.subscribeTemplates ?? {};
    const tmplIds = [tpls.dispatchOffer, tpls.reviewResult, tpls.yarnDispatched].filter(Boolean);
    if (!tmplIds.length || !wx.requestSubscribeMessage) {
      resolve();
      return;
    }
    wx.requestSubscribeMessage({
      tmplIds,
      complete: () => resolve(),
    });
  });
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
      throw new Error(res.message || "本地图片上传失败");
    }
    return String(fileID);
  }
  const up = await wx.cloud.uploadFile({ cloudPath, filePath });
  return String(up.fileID);
}

export function fenToYuanText(fen: number | undefined | null): string {
  const n = typeof fen === "number" && Number.isFinite(fen) ? fen : 0;
  return (n / 100).toFixed(2);
}
