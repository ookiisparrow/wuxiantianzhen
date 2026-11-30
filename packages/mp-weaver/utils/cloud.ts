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
        wx.openSetting({
          withSubscriptions: true,
          complete: () => {
            refreshWeaverSubscribeState();
            resolve(false);
          },
        });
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
    wx.requestSubscribeMessage({
      tmplIds: nonRejectedIds,
      complete: () => {
        refreshWeaverSubscribeState();
        resolve(true);
      },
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
