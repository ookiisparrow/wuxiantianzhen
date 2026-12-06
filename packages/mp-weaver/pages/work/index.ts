import { callWeaverCloud, fetchWeaverDashboard } from "../../utils/cloud";
import {
  formatPackageForV10,
  shouldShowLoadError,
  syncWeaverTabBadges,
  type FormattedPackage,
} from "../../utils/format";

function resolveSubmitStepForStatus(status: string, channel?: string): string {
  if (status === "awaiting_seal") return "seal";
  if (status === "photo_review") return "photo_wait";
  if (status === "ready_to_ship") return channel === "douyin_online" ? "douyin_wait" : "done";
  return "front";
}

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,

  data: {
    loading: false,
    submitting: false,
    acceptingOrders: true,
    headWork: null as FormattedPackage | null,
    otherWork: [] as FormattedPackage[],
    showQueueDrawer: false,
    showAbandonSheet: false,
    abandonPackageId: "",
    loadError: "",
  },

  onShow() {
    this._unloaded = false;
    this.loadWork({ useCache: true });
  },

  onUnload() {
    this._unloaded = true;
  },

  onNoop() {},

  async loadWork(opts: { useCache?: boolean } = {}) {
    const seq = ++this._reqSeq;
    if (!opts.useCache) {
      this.setData({ loading: true });
    }
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const user = data.user || {};
      const pkgs = (data.packages || []).map(formatPackageForV10);
      const offers = pkgs.filter((p) => p.status === "offered");
      const workItems = pkgs.filter((p) => p.status !== "offered");

      const headWork =
        workItems.find((p) => p.status === "awaiting_seal") ||
        workItems.find((p) => p.isHeadMaking) ||
        workItems.find((p) => p.status === "photo_review") ||
        workItems[0] ||
        null;
      const otherWork = headWork ? workItems.filter((p) => p._id !== headWork._id) : [];

      syncWeaverTabBadges(offers.length, Number(data.yarnSummary?.redeemableSkeins || 0));

      this.setData({
        acceptingOrders: user.acceptingOrders !== false,
        headWork,
        otherWork,
        loadError: "",
        loading: false,
      });
    } catch (err: any) {
      if (this._unloaded || seq !== this._reqSeq) return;
      if (shouldShowLoadError(err)) {
        this.setData({ loadError: err?.message || "暂时无法加载订单，请稍后重试。", loading: false });
      } else {
        this.setData({ loading: false });
      }
    }
  },

  async onResumeAccepting() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await callWeaverCloud("weaver.setAcceptingOrders", { acceptingOrders: true });
      if (this._unloaded) return;
      this.setData({ acceptingOrders: true, loadError: "" });
      wx?.showToast?.({ title: "已恢复接单", icon: "success" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ loadError: err?.message || "恢复接单失败，请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  onOpenPattern() {
    const pkg = this.data.headWork as FormattedPackage | null;
    if (!pkg || !pkg.isHeadMaking) return;
    wx?.navigateTo?.({ url: `/pages/pattern/index?packageId=${encodeURIComponent(pkg._id)}` });
  },

  onOpenSubmit(e?: WxEvent) {
    const targetId = String(e?.currentTarget?.dataset?.id || "");
    const allWork = [this.data.headWork, ...this.data.otherWork].filter(Boolean) as FormattedPackage[];
    const pkg = targetId ? allWork.find((p) => p._id === targetId) : (this.data.headWork as FormattedPackage | null);
    if (!pkg) return;
    if (this.data.showQueueDrawer) {
      this.setData({ showQueueDrawer: false });
    }
    const step = resolveSubmitStepForStatus(pkg.status, pkg.channel);
    wx?.navigateTo?.({
      url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=${encodeURIComponent(pkg.status)}&channel=${encodeURIComponent(pkg.channel)}&reviewMode=${encodeURIComponent(pkg.reviewMode || "required")}&step=${step}`,
    });
  },

  onOpenPhotoWait() {
    const pkg = this.data.headWork as FormattedPackage | null;
    if (!pkg) return;
    wx?.navigateTo?.({
      url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=photo_review&channel=${encodeURIComponent(pkg.channel)}&step=photo_wait`,
    });
  },

  onOpenDoneView() {
    const pkg = this.data.headWork as FormattedPackage | null;
    if (!pkg) return;
    const step = pkg.channel === "douyin_online" ? "douyin_wait" : "done";
    wx?.navigateTo?.({
      url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=ready_to_ship&channel=${encodeURIComponent(pkg.channel)}&step=${step}`,
    });
  },

  onToggleQueueDrawer() {
    this.setData({ showQueueDrawer: !this.data.showQueueDrawer });
  },

  onCloseQueueDrawer() {
    this.setData({ showQueueDrawer: false });
  },

  onOpenAbandon(e: WxEvent) {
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
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已退回这单", icon: "success" });
      this.setData({ showAbandonSheet: false, abandonPackageId: "", loadError: "" });
      await this.loadWork();
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({
          showAbandonSheet: false,
          abandonPackageId: "",
          loadError: err?.message || "退回失败，请稍后重试。",
        });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  onGoOffers() {
    wx?.switchTab?.({ url: "/pages/workbench/index" });
  },
});
