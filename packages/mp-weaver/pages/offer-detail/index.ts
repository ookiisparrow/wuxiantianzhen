import { accumulateWeaverSubscribeQuota, callWeaverCloud } from "../../utils/cloud";
import { formatPackageForV10 } from "../../utils/format";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;
declare function getApp(): any;

Page({
  _busy: false,

  data: {
    submitting: false,
    packageId: "",
    pkg: null as any,
    remainMin: 42,
    showGuarantee: false,
    inlineError: "",
  },

  onLoad(query: Record<string, string>) {
    const packageId = query.packageId || "";
    this.setData({ packageId });
    this.loadOffer(packageId);
  },

  async loadOffer(packageId: string) {
    const app = typeof getApp === "function" ? getApp() : null;
    const cached: any[] = app?.globalData?.cachedPackages || [];
    const hit = cached.find((p) => p._id === packageId);
    if (hit) {
      this.setData({ pkg: hit });
      return;
    }
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const pkgs = (data.packages || []).map(formatPackageForV10);
      const found = pkgs.find((p: any) => p._id === packageId) || pkgs.find((p: any) => p.status === "offered") || null;
      this.setData({ pkg: found });
    } catch {
      this.setData({ inlineError: "暂时无法加载这单信息，请返回重试。" });
    }
  },

  onNoop() {},

  onToggleGuarantee() {
    this.setData({ showGuarantee: !this.data.showGuarantee });
  },

  async onRespond(e: any) {
    if (this._busy || !this.data.pkg) return;
    const decision = String(e.currentTarget?.dataset?.decision || "accept");
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      if (decision === "accept") {
        await accumulateWeaverSubscribeQuota();
      }
      await callWeaverCloud("weaver.respondOffer", {
        packageId: this.data.pkg._id,
        decision,
      });
      wx.showToast({ title: decision === "accept" ? "已接下这一单" : "已退回这一单", icon: "success" });
      if (decision === "accept") {
        if (typeof wx.switchTab === "function") {
          const sw = wx.switchTab;
          const t = setTimeout(() => sw({ url: "/pages/work/index" }), 500);
          if (typeof (t as any)?.unref === "function") (t as any).unref();
        }
      } else if (typeof wx.navigateBack === "function") {
        const navBack = wx.navigateBack;
        const t = setTimeout(() => navBack(), 500);
        if (typeof (t as any)?.unref === "function") (t as any).unref();
      }
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "操作失败，请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
