import { initBuyerCloudRuntime, registerBuyerUpdateManager } from "./utils/cloud";

App({
  globalData: {
    cloudEnvId: "cloud1-d8g0zdtwsc86f0ed8", cloudResourceAppid: "", _cloudInstance: null as WxCloudInstance | null, _cloudInitPromise: null as Promise<WxCloudInstance> | null,
    referrerCreatorId: "", pendingCheckoutProductId: "",
    localDev: { enabled: false, apiUrl: "http://127.0.0.1:3880/wxtz-api", devOrigin: "http://127.0.0.1:3880", lanOrigin: "", openid: "oid_b_demo_01" },
  },
  onLaunch(opts?: WxLaunchOptions) {
    const dev = this.globalData.localDev;
    try { dev.enabled = wx?.getAccountInfoSync?.()?.miniProgram?.envVersion === "develop"; } catch (err) { console.warn("[mp-buyer] getAccountInfoSync failed:", err); dev.enabled = false; }
    let platform = "";
    try { platform = wx?.getDeviceInfo?.()?.platform || wx?.getSystemInfoSync?.()?.platform || ""; } catch (err) { console.warn("[mp-buyer] getDeviceInfo failed:", err); platform = ""; }
    if (dev.enabled && platform && platform !== "devtools" && dev.lanOrigin) { dev.devOrigin = dev.lanOrigin; dev.apiUrl = `${dev.lanOrigin}/wxtz-api`; }
    if (!dev.enabled && wx.cloud) initBuyerCloudRuntime(this.globalData);
    if (!dev.enabled) registerBuyerUpdateManager();
    if (opts?.query?.ref) this.globalData.referrerCreatorId = String(opts.query.ref);
  },
});
