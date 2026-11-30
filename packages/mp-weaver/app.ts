import { refreshWeaverSubscribeState } from "./utils/cloud";

// Global ambient typing shim for WeChat Mini-Program runtime (`wx`, `App`, `Page`)
declare const wx: any;
declare function App(opts: Record<string, any>): void;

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
    localDev: {
      enabled: false,
      apiUrl: "http://127.0.0.1:3880/wxtz-api",
      devOrigin: "http://127.0.0.1:3880",
      lanOrigin: "http://192.168.8.156:3880",
      openid: "oid_w_live_01",
    },
    buyerCashierAppId: "wxtz-mp-buyer-placeholder",
    subscribeTemplates: {
      dispatchOffer: "TPL_WEAVER_OFFER_PLACEHOLDER",
      reviewResult: "TPL_WEAVER_REVIEW_PLACEHOLDER",
      yarnDispatched: "TPL_WEAVER_YARN_PLACEHOLDER",
    },
    user: null,
  },

  onLaunch() {
    this.globalData.localDev.enabled = isWeChatDevelopEnv();
    if (this.globalData.localDev.enabled && !isWeChatDevToolsSimulator() && this.globalData.localDev.lanOrigin) {
      const origin = this.globalData.localDev.lanOrigin;
      this.globalData.localDev.devOrigin = origin;
      this.globalData.localDev.apiUrl = `${origin}/wxtz-api`;
    }
    if (!this.globalData.localDev.enabled && wx.cloud) {
      wx.cloud.init({
        traceUser: true,
      });
    }
    refreshWeaverSubscribeState();
  },

  onShow() {
    refreshWeaverSubscribeState();
  },
});
