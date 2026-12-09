import { callWeaverCloud, fetchWeaverDashboard } from "../../utils/cloud";
import { formatPackageForV10, shouldShowLoadError, syncWeaverTabBadges, type FormattedPackage } from "../../utils/format";
import { nextReqSeq, runBusy } from "../../utils/pageKit";

function stepForStatus(status: string, channel?: string): string {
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
    showEarlyRefundSheet: false,
    earlyRefundPkg: null as FormattedPackage | null,
    loadError: "",
  },

  onShow() {
    this._unloaded = false;
    this.loadWork({ useCache: true });
  },
  onUnload() { this._unloaded = true; },
  onNoop() {},

  async loadWork(opts: { useCache?: boolean } = {}) {
    const isStale = nextReqSeq(this);
    if (!opts.useCache) this.setData({ loading: true });
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (isStale()) return;
      const pkgs = (data.packages || []).map(formatPackageForV10);
      const offers = pkgs.filter((p) => p.status === "offered");
      const workItems = pkgs.filter((p) => p.status !== "offered");
      const headWork =
        workItems.find((p) => p.status === "awaiting_seal") ||
        workItems.find((p) => p.isHeadMaking) ||
        workItems.find((p) => p.status === "photo_review") ||
        workItems[0] ||
        null;
      const earlyRefundPkg = workItems.find((p) => p.status === "making" && p.earlyRefundPending) || null;
      syncWeaverTabBadges(offers.length, Number(data.yarnSummary?.redeemableSkeins || 0));
      this.setData({
        acceptingOrders: data.user?.acceptingOrders !== false,
        headWork,
        otherWork: headWork ? workItems.filter((p) => p._id !== headWork._id) : [],
        earlyRefundPkg,
        showEarlyRefundSheet: Boolean(earlyRefundPkg),
        loadError: "",
        loading: false,
      });
    } catch (err: any) {
      if (!isStale()) this.setData({ loading: false, ...(shouldShowLoadError(err) ? { loadError: err?.message || "暂时无法加载订单，请稍后重试。" } : {}) });
    }
  },

  async onResumeAccepting() {
    await runBusy(this, async () => {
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

  onOpenSubmit(e?: WxEvent) {
    const ds = e?.currentTarget?.dataset;
    const targetId = String(ds?.id || "");
    const allWork = [this.data.headWork, ...this.data.otherWork].filter(Boolean) as FormattedPackage[];
    const pkg = targetId ? allWork.find((p) => p._id === targetId) || null : (this.data.headWork as FormattedPackage | null);
    if (!pkg) return;
    if (this.data.showQueueDrawer) this.setData({ showQueueDrawer: false });
    const status = String(ds?.status || pkg.status);
    const step = String(ds?.step || stepForStatus(status, pkg.channel));
    wx?.navigateTo?.({
      url: `/pages/submit/index?packageId=${encodeURIComponent(pkg._id)}&status=${encodeURIComponent(status)}&channel=${encodeURIComponent(pkg.channel)}&reviewMode=${encodeURIComponent(pkg.reviewMode || "required")}&step=${step}`,
    });
  },

  onToggleQueueDrawer() { this.setData({ showQueueDrawer: !this.data.showQueueDrawer }); },
  onOpenEarlyRefundSheet() {
    if (this.data.earlyRefundPkg) this.setData({ showEarlyRefundSheet: true });
  },
  onCloseSheets() {
    this.setData({ showQueueDrawer: false, showAbandonSheet: false, abandonPackageId: "", showEarlyRefundSheet: false });
  },

  async onResolveEarlyRefund(e: WxEvent) {
    const pkg = this.data.earlyRefundPkg as FormattedPackage | null;
    const choice = String(e?.currentTarget?.dataset?.choice || "") === "keep_as_stock" ? "keep_as_stock" : "release_new";
    if (!pkg?._id) return;
    await runBusy(this, async () => {
      const res = await callWeaverCloud<{ stockRegistered?: boolean }>("weaver.resolveEarlyRefundChoice", { packageId: pkg._id, choice });
      if (this._unloaded) return;
      this.setData({ showEarlyRefundSheet: false, earlyRefundPkg: null, loadError: "" });
      const msg = choice === "release_new"
        ? "已取消这单，可接新单"
        : res?.stockRegistered
          ? "已保留，做好后优先寄出"
          : "已登记留存，做好后在帮助里发照片确认即可";
      wx?.showToast?.({ title: msg, icon: "success" });
      await this.loadWork();
    }, { errKey: "loadError", clearError: false, fallbackErr: "操作失败，请稍后重试。" });
  },

  onOpenAbandon(e: WxEvent) {
    const id = String(e?.currentTarget?.dataset?.id || this.data.headWork?._id || "");
    if (id) this.setData({ showQueueDrawer: false, showAbandonSheet: true, abandonPackageId: id });
  },

  async onConfirmRelease() {
    const id = this.data.abandonPackageId;
    if (!id) return;
    await runBusy(this, async () => {
      await callWeaverCloud("weaver.releaseOrder", { packageId: id });
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已退回这单", icon: "success" });
      this.setData({ showAbandonSheet: false, abandonPackageId: "", loadError: "" });
      await this.loadWork();
    }, {
      errKey: "loadError",
      clearError: false,
      onError: (err) => this.setData({ showAbandonSheet: false, abandonPackageId: "", loadError: err?.message || "退回失败，请稍后重试。" }),
    });
  },

  onGoOffers() { wx?.switchTab?.({ url: "/pages/workbench/index" }); },
});
