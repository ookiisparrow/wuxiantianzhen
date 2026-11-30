import { callWeaverCloud } from "../../utils/cloud";
import { formatPackageForV10, syncWeaverTabBadges } from "../../utils/format";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

  data: {
    loading: false,
    submitting: false,
    acceptingOrders: true,
    headWork: null as any,
    otherWork: [] as any[],
    showQueueDrawer: false,
  },

  onShow() {
    this.loadWork();
  },

  async loadWork() {
    this.setData({ loading: true });
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const user = data.user || {};
      const pkgs = (data.packages || []).map(formatPackageForV10);
      const offers = pkgs.filter((p: any) => p.status === "offered");
      const workItems = pkgs.filter((p: any) => p.status !== "offered");

      // Priority order: awaiting_seal -> head making (queueSeq=1) -> photo_review -> ready_to_ship
      const headWork =
        workItems.find((p: any) => p.status === "awaiting_seal") ||
        workItems.find((p: any) => p.isHeadMaking) ||
        workItems.find((p: any) => p.status === "photo_review") ||
        workItems[0] ||
        null;
      const otherWork = headWork ? workItems.filter((p: any) => p._id !== headWork._id) : [];

      syncWeaverTabBadges(offers.length, Number(data.yarnSummary?.redeemableSkeins || 0));

      this.setData({
        acceptingOrders: user.acceptingOrders !== false,
        headWork,
        otherWork,
      });
    } catch {
      // ignore
    } finally {
      this.setData({ loading: false });
    }
  },

  async onResumeAccepting() {
    if (this._busy) return;
    this._busy = true;
    try {
      await callWeaverCloud("weaver.setAcceptingOrders", { acceptingOrders: true });
      this.setData({ acceptingOrders: true });
      wx.showToast({ title: "已恢复接单", icon: "success" });
    } finally {
      this._busy = false;
    }
  },

  onOpenPattern() {
    const pkg = this.data.headWork;
    if (!pkg) return;
    wx.navigateTo({ url: `/pages/pattern/index?packageId=${encodeURIComponent(pkg._id)}` });
  },

  onOpenSubmit(e: any) {
    const pkg = e?.currentTarget?.dataset?.id
      ? [this.data.headWork, ...this.data.otherWork].find((p: any) => p && p._id === e.currentTarget.dataset.id)
      : this.data.headWork;
    if (!pkg) return;
    wx.navigateTo({
      url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=${pkg.status}&reviewMode=${pkg.reviewMode || "required"}`,
    });
  },

  onPrimaryAction() {
    const pkg = this.data.headWork;
    if (!pkg) return;
    if (pkg.isHeadMaking) {
      this.onOpenPattern();
    } else if (pkg.status === "awaiting_seal") {
      this.onOpenSubmit({});
    } else {
      this.loadWork();
    }
  },

  onToggleQueueDrawer() {
    this.setData({ showQueueDrawer: !this.data.showQueueDrawer });
  },

  onCloseQueueDrawer() {
    this.setData({ showQueueDrawer: false });
  },

  onVoluntaryRelease(e: any) {
    if (this._busy) return;
    const id = String(e?.currentTarget?.dataset?.id || this.data.headWork?._id || "");
    if (!id) return;
    wx.showModal({
      title: "接单 12 小时内可免费退回",
      content: "有急事的话可以退回这单，我们会转给其他有空的姐妹。",
      confirmText: "确认退回",
      success: async (m: any) => {
        if (!m.confirm || this._busy) return;
        this._busy = true;
        this.setData({ submitting: true });
        try {
          await callWeaverCloud("weaver.releaseOrder", { packageId: id });
          wx.showToast({ title: "已退回这单", icon: "success" });
          this.setData({ showQueueDrawer: false });
          await this.loadWork();
        } finally {
          this._busy = false;
          this.setData({ submitting: false });
        }
      },
    });
  },

  onGoOffers() {
    wx.switchTab({ url: "/pages/workbench/index" });
  },
});
