declare const wx: any;
declare function App(opts: Record<string, unknown>): void;

function isWeChatDevelopEnv(): boolean {
  try {
    return wx?.getAccountInfoSync?.()?.miniProgram?.envVersion === "develop";
  } catch {
    return false;
  }
}

App({
  globalData: {
    referrerCreatorId: "",
    pendingCheckoutProductId: "",
    // Local Mac full-stack dev switch (`npm run dev:local`). Only activated automatically in WeChat DevTools (`envVersion === "develop"`).
    localDev: {
      enabled: false,
      apiUrl: "http://127.0.0.1:3880/wxtz-api",
      devOrigin: "http://127.0.0.1:3880",
      openid: "oid_b_demo_01", // Seeded buyer & volunteer demo account (phone 13955556666)
    },
  },
  onLaunch(opts: any) {
    this.globalData.localDev.enabled = isWeChatDevelopEnv();
    if (!this.globalData.localDev.enabled && wx.cloud) {
      wx.cloud.init({ traceUser: true });
    }
    if (opts?.query?.ref) {
      this.globalData.referrerCreatorId = String(opts.query.ref);
    }
  },
});
