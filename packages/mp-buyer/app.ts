import { initBuyerCloudRuntime } from "./utils/cloud";

function isWeChatDevelopEnv(): boolean {
  try {
    return wx?.getAccountInfoSync?.()?.miniProgram?.envVersion === "develop";
  } catch {
    return false;
  }
}

function isWeChatDevToolsSimulator(): boolean {
  try {
    const platform = wx?.getDeviceInfo?.()?.platform || wx?.getSystemInfoSync?.()?.platform;
    return !platform || platform === "devtools";
  } catch {
    return true;
  }
}

App({
  globalData: {
    cloudEnvId: "",
    cloudResourceAppid: "", // Host MiniProgram AppID when sharing another same-entity CloudBase env; keep empty on host app
    _cloudInstance: null as any,
    _cloudInitPromise: null as Promise<any> | null,
    referrerCreatorId: "",
    pendingCheckoutProductId: "",
    localDev: {
      enabled: false,
      apiUrl: "http://127.0.0.1:3880/wxtz-api",
      devOrigin: "http://127.0.0.1:3880",
      lanOrigin: "http://192.168.8.156:3880",
      openid: "oid_b_demo_01",
    },
  },
  onLaunch(opts: any) {
    this.globalData.localDev.enabled = isWeChatDevelopEnv();
    if (this.globalData.localDev.enabled && !isWeChatDevToolsSimulator() && this.globalData.localDev.lanOrigin) {
      const origin = this.globalData.localDev.lanOrigin;
      this.globalData.localDev.devOrigin = origin;
      this.globalData.localDev.apiUrl = `${origin}/wxtz-api`;
    }
    if (!this.globalData.localDev.enabled && wx.cloud) {
      initBuyerCloudRuntime(this.globalData);
    }
    if (opts?.query?.ref) {
      this.globalData.referrerCreatorId = String(opts.query.ref);
    }
  },
});
