import { callWeaverCloud, fetchWeaverDashboard, readErrorMessage } from "../../utils/cloud";
import { formatPackageForV10, shouldShowLoadError, syncWeaverTabBadges, type FormattedPackage } from "../../utils/format";
import { createWeaverPage, nextReqSeq, runBusy } from "../../utils/pageKit";

const stepForStatus = (status: string, channel?: string): string =>
  status === "awaiting_seal" ? "seal" : status === "photo_review" ? "photo_wait" : status === "ready_to_ship" ? (channel === "douyin_online" ? "douyin_wait" : "done") : "front";

createWeaverPage({
  data: {
    loading: false, submitting: false, acceptingOrders: true, headWork: null as FormattedPackage | null,
    otherWork: [] as FormattedPackage[], showQueueDrawer: false, showAbandonSheet: false, abandonPackageId: "",
    showEarlyRefundSheet: false, earlyRefundPkg: null as FormattedPackage | null, loadError: "",
  },
  onShow() { void this.loadWork({ useCache: true }); },

  async loadWork(opts: { useCache?: boolean } = {}) {
    const isStale = nextReqSeq(this);
    if (!opts.useCache) this.setData({ loading: true });
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (isStale()) return;
      const pkgs = (data.packages || []).map(formatPackageForV10), workItems = pkgs.filter((p) => p.status !== "offered");
      const headWork = workItems.find((p) => p.status === "awaiting_seal") || workItems.find((p) => p.isHeadMaking) || workItems.find((p) => p.status === "photo_review") || workItems[0] || null;
      const earlyRefundPkg = workItems.find((p) => p.status === "making" && p.earlyRefundPending) || null;
      syncWeaverTabBadges(pkgs.filter((p) => p.status === "offered").length, Number(data.yarnSummary?.redeemableSkeins || 0));
      const acceptingOrders = data.user?.acceptingOrders !== false && !(typeof data.user?.pauseUntil === "number" && data.user.pauseUntil > Date.now());
      this.setData({
        acceptingOrders, headWork, otherWork: headWork ? workItems.filter((p) => p._id !== headWork._id) : [],
        earlyRefundPkg, showEarlyRefundSheet: Boolean(earlyRefundPkg), loadError: "", loading: false,
      });
    } catch (err: unknown) {
      if (!isStale()) this.setData({ loading: false, ...(shouldShowLoadError(err) ? { loadError: readErrorMessage(err, "暂时无法加载订单，请稍后重试。") } : {}) });
    }
  },

  onResumeAccepting() {
    return runBusy(this, async () => {
      await callWeaverCloud("weaver.setAcceptingOrders", { acceptingOrders: true });
      if (this._unloaded) return;
      this.setData({ acceptingOrders: true, loadError: "" });
      wx?.showToast?.({ title: "已恢复接单", icon: "success" });
    }, { errKey: "loadError", clearError: false, fallbackErr: "恢复接单失败，请重试。" });
  },

  onOpenPattern() {
    const pkg = this.data.headWork as FormattedPackage | null;
    if (pkg?.isHeadMaking) wx?.navigateTo?.({ url: `/pages/pattern/index?packageId=${encodeURIComponent(pkg._id)}` });
  },

  onOpenSubmit(e?: WxEvent<{ value?: string }>) {
    const ds = e?.currentTarget?.dataset, targetId = String(e?.detail?.value || ds?.id || "");
    const allWork = [this.data.headWork, ...this.data.otherWork].filter(Boolean) as FormattedPackage[];
    const pkg = targetId ? allWork.find((p) => p._id === targetId) || null : (this.data.headWork as FormattedPackage | null);
    if (!pkg) return;
    if (pkg.isFrozen && (pkg.status === "making" || pkg.status === "awaiting_seal")) {
      if (pkg.earlyRefundPending) {
        this.setData({ earlyRefundPkg: pkg, showEarlyRefundSheet: true, showQueueDrawer: false });
      } else {
        wx?.showToast?.({ title: pkg.aftersaleNoticeText || "这单有售后待处理，暂不可继续提交", icon: "none" });
      }
      return;
    }
    if (this.data.showQueueDrawer) this.setData({ showQueueDrawer: false });
    const status = String(ds?.status || pkg.status), step = String(ds?.step || stepForStatus(status, pkg.channel));
    wx?.navigateTo?.({ url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=${encodeURIComponent(status)}&channel=${encodeURIComponent(pkg.channel)}&reviewMode=${encodeURIComponent(pkg.reviewMode || "required")}&step=${step}` });
  },

  onToggleQueueDrawer() { this.setData({ showQueueDrawer: !this.data.showQueueDrawer }); },
  onOpenEarlyRefundSheet() { if (this.data.earlyRefundPkg) this.setData({ showEarlyRefundSheet: true }); },
  onCloseSheets() { this.setData({ showQueueDrawer: false, showAbandonSheet: false, abandonPackageId: "", showEarlyRefundSheet: false }); },

  onResolveEarlyRefund(e: WxEvent) {
    const pkg = this.data.earlyRefundPkg as FormattedPackage | null;
    const choice = String(e?.currentTarget?.dataset?.choice || "") === "keep_as_stock" ? "keep_as_stock" : "release_new";
    if (!pkg?._id) return;
    return runBusy(this, async () => {
      const res = await callWeaverCloud("weaver.resolveEarlyRefundChoice", { packageId: pkg._id, choice });
      if (this._unloaded) return;
      this.setData({ showEarlyRefundSheet: false, earlyRefundPkg: null, loadError: "" });
      const msg = choice === "release_new" ? "已取消这单，可接新单" : res?.stockRegistered ? "已保留，做好后优先寄出" : "已登记留存，做好后在帮助里发照片确认即可";
      wx?.showToast?.({ title: msg, icon: "success" });
      await this.loadWork();
    }, { errKey: "loadError", clearError: false, fallbackErr: "操作失败，请稍后重试。" });
  },

  onOpenAbandon(e: WxEvent<{ value?: string }>) {
    const id = String(e?.detail?.value || e?.currentTarget?.dataset?.id || this.data.headWork?._id || "");
    const allWork = [this.data.headWork, ...this.data.otherWork].filter(Boolean) as FormattedPackage[];
    const target = allWork.find((p) => p._id === id);
    if (target?.isFrozen) {
      wx?.showToast?.({ title: target.aftersaleNoticeText || "售后处理中，暂不可退回", icon: "none" });
      return;
    }
    if (id) this.setData({ showQueueDrawer: false, showAbandonSheet: true, abandonPackageId: id });
  },

  onConfirmRelease() {
    const id = this.data.abandonPackageId;
    if (!id) return;
    return runBusy(this, async () => {
      await callWeaverCloud("weaver.releaseOrder", { packageId: id });
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已退回这单", icon: "success" });
      this.setData({ showAbandonSheet: false, abandonPackageId: "", loadError: "" });
      await this.loadWork();
    }, { errKey: "loadError", clearError: false, onError: (err) => this.setData({ showAbandonSheet: false, abandonPackageId: "", loadError: readErrorMessage(err, "退回失败，请稍后重试。") }) });
  },
  onGoOffers() { wx?.switchTab?.({ url: "/pages/workbench/index" }); },
});
