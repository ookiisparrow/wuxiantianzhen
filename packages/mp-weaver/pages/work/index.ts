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
    showAbandonSheet: false,
    abandonPackageId: "",
    loadError: "",
  },

  onShow() {
    this.loadWork();
  },

  onNoop() {},

  async loadWork() {
    this.setData({ loading: true });
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const user = data.user || {};
      const pkgs = (data.packages || []).map(formatPackageForV10);
      const offers = pkgs.filter((p: any) => p.status === "offered");
      const workItems = pkgs.filter((p: any) => p.status !== "offered");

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
        loadError: "",
      });
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code !== "UNAUTHORIZED" && code !== "FORBIDDEN") {
        this.setData({ loadError: err?.message || "暂时无法加载订单，请稍后重试。" });
      }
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
    const targetId = e?.currentTarget?.dataset?.id;
    const pkg = targetId
      ? [this.data.headWork, ...this.data.otherWork].find((p: any) => p && p._id === targetId)
      : this.data.headWork;
    if (!pkg) return;
    this.setData({ showQueueDrawer: false });
    const step = pkg.status === "awaiting_seal" ? "seal" : pkg.status === "photo_review" ? "photo_wait" : "front";
    wx.navigateTo({
      url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=${pkg.status}&reviewMode=${pkg.reviewMode || "required"}&step=${step}`,
    });
  },

  onOpenPhotoWait() {
    const pkg = this.data.headWork;
    if (!pkg) return;
    wx.navigateTo({
      url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=photo_review&step=photo_wait`,
    });
  },

  onOpenDoneView() {
    const pkg = this.data.headWork;
    if (!pkg) return;
    wx.navigateTo({
      url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=ready_to_ship&step=done`,
    });
  },

  onToggleQueueDrawer() {
    this.setData({ showQueueDrawer: !this.data.showQueueDrawer });
  },

  onCloseQueueDrawer() {
    this.setData({ showQueueDrawer: false });
  },

  onOpenAbandon(e: any) {
    const id = String(e?.currentTarget?.dataset?.id || this.data.headWork?._id || "");
    if (!id) return;
    this.setData({ showQueueDrawer: false, showAbandonSheet: true, abandonPackageId: id });
  },

  onCloseAbandon() {
    this.setData({ showAbandonSheet: false, abandonPackageId: "" });
  },

  async onConfirmRelease() {
    const id = this.data.abandonPackageId;
    if (!id || this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await callWeaverCloud("weaver.releaseOrder", { packageId: id });
      wx.showToast({ title: "已退回这单", icon: "success" });
      this.setData({ showAbandonSheet: false, abandonPackageId: "" });
      await this.loadWork();
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onGoOffers() {
    wx.switchTab({ url: "/pages/workbench/index" });
  },
});
