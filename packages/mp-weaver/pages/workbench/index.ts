import { accumulateWeaverSubscribeQuota, callWeaverCloud, fenToYuanText } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

  data: {
    loading: false,
    submitting: false,
    weaverNo: "",
    payableYuan: "0.00",
    redeemableSkeins: 0,
    packages: [] as any[],
  },

  onShow() {
    this.refreshDashboard();
  },

  async refreshDashboard() {
    this.setData({ loading: true });
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const user = data.user || {};
      const acc = data.account || {};
      const yarnSummary = data.yarnSummary || {};

      this.setData({
        weaverNo: user.weaverNo || "待开通接单",
        payableYuan: fenToYuanText(acc.payableBalanceFen),
        redeemableSkeins: Number(yarnSummary.redeemableSkeins || 0),
        packages: data.packages || [],
      });
    } catch {
      // Unbound users can bind phone first
    } finally {
      this.setData({ loading: false });
    }
  },

  async onRespondOffer(e: any) {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const { id, decision } = e.currentTarget.dataset;
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.respondOffer", { packageId: id, decision });
      wx.showToast({ title: decision === "accept" ? "已接单入列" : "已婉拒改派", icon: "success" });
      await this.refreshDashboard();
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onOpenHeadPattern(e: any) {
    const { id } = e.currentTarget.dataset;
    wx.navigateTo({ url: `/pages/pattern/index?packageId=${encodeURIComponent(id)}` });
  },

  onOpenSubmit(e: any) {
    const { id, status, reviewmode } = e.currentTarget.dataset;
    wx.navigateTo({
      url: `/pages/submit/index?packageId=${encodeURIComponent(id)}&status=${status}&reviewMode=${reviewmode}`,
    });
  },

  async onVoluntaryRelease(e: any) {
    if (this._busy) return;
    const { id } = e.currentTarget.dataset;
    wx.showModal({
      title: "接单 12 小时内无责转单",
      content: "确认释放该包裹让系统改派给其他空档织女吗？不扣信用分。",
      success: async (m: any) => {
        if (!m.confirm || this._busy) return;
        this._busy = true;
        this.setData({ submitting: true });
        try {
          await callWeaverCloud("weaver.releaseOrder", { packageId: id });
          wx.showToast({ title: "已无责释放", icon: "success" });
          await this.refreshDashboard();
        } finally {
          this._busy = false;
          this.setData({ submitting: false });
        }
      },
    });
  },
});
