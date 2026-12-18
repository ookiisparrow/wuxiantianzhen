import { initWeaverCloudRuntime, refreshWeaverSubscribeState } from "./utils/cloud";

App({
  globalData: {
    cloudEnvId: "cloud1-d8g0zdtwsc86f0ed8", cloudResourceAppid: "", _cloudInstance: null as WxCloudInstance | null, _cloudInitPromise: null as Promise<WxCloudInstance> | null,
    localDev: { enabled: false, apiUrl: "http://127.0.0.1:3880/wxtz-api", devOrigin: "http://127.0.0.1:3880", lanOrigin: "", openid: "oid_w_live_01" },
    subscribeTemplates: { dispatchOffer: "TPL_WEAVER_OFFER_PLACEHOLDER", reviewResult: "TPL_WEAVER_REVIEW_PLACEHOLDER", yarnDispatched: "TPL_WEAVER_YARN_PLACEHOLDER" },
    user: null,
  },
  onLaunch() {
    const dev = this.globalData.localDev;
    try { dev.enabled = wx?.getAccountInfoSync?.()?.miniProgram?.envVersion === "develop"; } catch (err) { console.warn("[mp-weaver] getAccountInfoSync failed:", err); dev.enabled = false; }
    let platform = "";
    try { platform = wx?.getDeviceInfo?.()?.platform || wx?.getSystemInfoSync?.()?.platform || ""; } catch (err) { console.warn("[mp-weaver] getDeviceInfo failed:", err); platform = ""; }
    if (dev.enabled && platform && platform !== "devtools" && dev.lanOrigin) { dev.devOrigin = dev.lanOrigin; dev.apiUrl = `${dev.lanOrigin}/wxtz-api`; }
    if (!dev.enabled && wx.cloud) initWeaverCloudRuntime(this.globalData);
    void refreshWeaverSubscribeState();
  },
  onShow() { void refreshWeaverSubscribeState(); },
});
