import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  fetchWeaverDashboard,
  getWeaverLocalOpenid,
  isWeaverLocalDev,
  switchWeaverLocalOpenid,
} from "../../utils/cloud";
import {
  formatPackageForV10,
  formatPauseUntilLabel,
  shouldShowLoadError,
  syncWeaverTabBadges,
  type FormattedPackage,
} from "../../utils/format";

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_LIMIT_BLOCKING_STATUSES = new Set(["making", "photo_review", "awaiting_seal"]);
const MAX_KEEP_STORAGE_KEY = "wxtz_weaver_max_keep_orders";

function readStoredMaxKeepOrders(): number {
  try {
    const raw = Number(wx?.getStorageSync?.(MAX_KEEP_STORAGE_KEY));
    if (raw === 2 || raw === 3 || raw === 4) return raw;
  } catch {
    // ignore storage read error
  }
  return 3;
}

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _devTapCount: 0,
  _devTapAt: 0,

  data: {
    loading: false,
    submitting: false,
    isLocalDev: false,
    localOpenid: "oid_w_live_01",
    funnelStage: "none",
    acceptingOrders: true,
    pauseLabel: "",
    maxKeepOrders: 3,
    atKeepLimit: false,
    showKeepPicker: false,
    showPausePicker: false,
    showDevSheet: false,
    redeemableSkeins: 0,
    defaultAddrSummary: "",
    starterKitStatus: "",
    starterKitTrackingNo: "",
    primaryOffer: null as FormattedPackage | null,
    otherOffers: [] as FormattedPackage[],
    workCount: 0,
    loadError: "",
    keepOptions: [2, 3, 4],
    pauseOptions: [
      { days: 1, label: "只歇今天（明早 8 点自动开）", shortLabel: "明早 8 点自动恢复" },
      { days: 3, label: "歇这个周末（周一自动开）", shortLabel: "周一自动恢复" },
      { days: 0, label: "一直休息（想接时再手动打开）", shortLabel: "手动恢复前暂停" },
    ],
  },

  onLoad() {
    this._unloaded = false;
    const savedMax = readStoredMaxKeepOrders();
    if (savedMax !== this.data.maxKeepOrders) {
      this.setData({ maxKeepOrders: savedMax });
    }
  },

  onShow() {
    this._unloaded = false;
    const nextLocalDev = isWeaverLocalDev();
    const nextOpenid = getWeaverLocalOpenid();
    const savedMax = readStoredMaxKeepOrders();
    const patch: Record<string, any> = {};
    if (nextLocalDev !== this.data.isLocalDev) patch.isLocalDev = nextLocalDev;
    if (nextOpenid !== this.data.localOpenid) patch.localOpenid = nextOpenid;
    if (savedMax !== this.data.maxKeepOrders) patch.maxKeepOrders = savedMax;
    if (Object.keys(patch).length > 0) this.setData(patch);
    this.refreshDashboard({ useCache: true });
  },

  onUnload() {
    this._unloaded = true;
  },

  onNoop() {},

  onTapStatusDot() {
    if (!this.data.isLocalDev) return;
    const now = Date.now();
    if (now - this._devTapAt > 1200) this._devTapCount = 0;
    this._devTapAt = now;
    this._devTapCount++;
    if (this._devTapCount >= 3) {
      this._devTapCount = 0;
      this.setData({ showDevSheet: true, showKeepPicker: false, showPausePicker: false });
    }
  },

  onClosePopovers() {
    this.setData({ showKeepPicker: false, showPausePicker: false, showDevSheet: false });
  },

  onSwitchLocalRole(e: WxEvent) {
    const openid = String(e?.currentTarget?.dataset?.openid || "oid_w_live_01");
    switchWeaverLocalOpenid(openid);
    this.setData({ localOpenid: openid, showDevSheet: false });
    wx?.showToast?.({ title: "已切换测试账号", icon: "none" });
    this.refreshDashboard();
  },

  syncNavChrome(accepting: boolean) {
    if (wx?.setNavigationBarColor) {
      wx.setNavigationBarColor({
        frontColor: "#000000",
        backgroundColor: accepting ? "#FFFFFF" : "#FDF5E6",
      });
    }
  },

  async refreshDashboard(opts: { useCache?: boolean } = {}) {
    const seq = ++this._reqSeq;
    if (!opts.useCache) {
      this.setData({ loading: true });
    }
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const user = data.user || {};
      const yarnSummary = data.yarnSummary || {};
      const kit = data.starterKit || {};
      const addr = data.defaultAddress || null;
      const pkgs = (data.packages || []).map(formatPackageForV10);

      const offers = pkgs.filter((p) => p.status === "offered");
      const workItems = pkgs.filter((p) => p.status !== "offered");
      const blockingOrderCount = workItems.filter((p) => KEEP_LIMIT_BLOCKING_STATUSES.has(p.status)).length;
      const redeemableSkeins = Number(yarnSummary.redeemableSkeins || 0);
      const acceptingOrders = user.acceptingOrders !== false;
      const pauseLabel = acceptingOrders
        ? ""
        : this.data.pauseLabel || formatPauseUntilLabel(user.pauseUntil);

      const app = typeof getApp === "function" ? getApp() : null;
      if (app?.globalData) {
        app.globalData.cachedPackages = pkgs;
        app.globalData.cachedPackagesAt = Date.now();
      }

      syncWeaverTabBadges(offers.length, redeemableSkeins);
      this.syncNavChrome(acceptingOrders);

      this.setData({
        funnelStage: user.funnelStage || "none",
        acceptingOrders,
        pauseLabel,
        atKeepLimit: blockingOrderCount >= this.data.maxKeepOrders,
        redeemableSkeins,
        defaultAddrSummary: addr ? `${addr.contactName} · ${addr.province}${addr.city}${addr.district}` : "",
        starterKitStatus: kit.status || "",
        starterKitTrackingNo: kit.trackingNo || "",
        primaryOffer: offers[0] || null,
        otherOffers: offers.slice(1, 3),
        workCount: blockingOrderCount,
        loadError: "",
        loading: false,
      });
    } catch (err: any) {
      if (this._unloaded || seq !== this._reqSeq) return;
      if (shouldShowLoadError(err)) {
        this.setData({ loadError: err?.message || "暂时无法刷新订单，请稍后重试。", loading: false });
      } else {
        this.setData({ loading: false });
      }
    }
  },

  onToggleKeepPicker() {
    this.setData({ showKeepPicker: !this.data.showKeepPicker, showPausePicker: false });
  },

  onPickKeepMax(e: WxEvent) {
    const raw = Number(e?.currentTarget?.dataset?.count || 3);
    const count = raw === 2 || raw === 3 || raw === 4 ? raw : 3;
    try {
      wx?.setStorageSync?.(MAX_KEEP_STORAGE_KEY, count);
    } catch {
      // ignore storage quota errors
    }
    this.setData({
      maxKeepOrders: count,
      atKeepLimit: this.data.workCount >= count,
      showKeepPicker: false,
    });
    wx?.showToast?.({ title: `手里最多留 ${count} 单`, icon: "none" });
  },

  async onTapAcceptSwitch() {
    if (this._busy || this.data.submitting) return;
    if (!this.data.acceptingOrders) {
      await this.applyAcceptance(true);
    } else {
      this.setData({ showPausePicker: true, showKeepPicker: false });
    }
  },

  onCancelPausePicker() {
    this.setData({ showPausePicker: false });
  },

  async onPickPauseDays(e: WxEvent) {
    if (this._busy) return;
    const days = Number(e?.currentTarget?.dataset?.days || 0);
    const shortLabel = String(e?.currentTarget?.dataset?.label || "");
    const pauseUntil = days > 0 ? Date.now() + days * DAY_MS : undefined;
    await this.applyAcceptance(false, pauseUntil, shortLabel);
  },

  async onResumeAccepting() {
    await this.applyAcceptance(true);
  },

  async applyAcceptance(acceptingOrders: boolean, pauseUntil?: number, pauseLabel = "") {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await callWeaverCloud("weaver.setAcceptingOrders", {
        acceptingOrders,
        ...(pauseUntil ? { pauseUntil } : {}),
      });
      if (this._unloaded) return;
      this.syncNavChrome(acceptingOrders);
      this.setData({
        acceptingOrders,
        pauseLabel: acceptingOrders ? "" : pauseLabel || formatPauseUntilLabel(pauseUntil),
        showPausePicker: false,
        loadError: "",
      });
      wx?.showToast?.({ title: acceptingOrders ? "已恢复接单" : "已暂停接单", icon: "success" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ loadError: err?.message || "切换接单状态失败，请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async onConfirmStarterKitReceived() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await callWeaverCloud("weaver.confirmStarterKitReceived", {});
      if (this._unloaded) return;
      this.setData({ starterKitStatus: "received", loadError: "" });
      wx?.showToast?.({ title: "已确认收到新手包", icon: "success" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ loadError: err?.message || "确认收货失败，请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async onRespondOffer(e: WxEvent) {
    if (this._busy) return;
    const ds = e?.currentTarget?.dataset;
    const id = String(ds?.id || "");
    const decision = String(ds?.decision || "");
    if (!id || !decision) return;

    this._busy = true;
    this.setData({ submitting: true, loadError: "" });
    try {
      if (decision === "accept") {
        await accumulateWeaverSubscribeQuota();
      }
      const res = await callWeaverCloud<{ status?: string }>("weaver.respondOffer", {
        packageId: id,
        decision,
      });
      if (this._unloaded) return;
      if (decision === "accept" && res?.status === "waiting_dispatch") {
        wx?.showToast?.({ title: "这单已被其他姐妹领走啦", icon: "none" });
        await this.refreshDashboard();
        return;
      }
      wx?.showToast?.({ title: decision === "accept" ? "已接单" : "已跳过这单", icon: "success" });
      await this.refreshDashboard();
      if (decision === "accept" && !this._unloaded) {
        wx?.switchTab?.({ url: "/pages/work/index" });
      }
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ loadError: err?.message || "操作失败，请稍后重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  onOpenOfferDetail(e: WxEvent) {
    const id = String(e?.currentTarget?.dataset?.id || "");
    if (!id) return;
    wx?.navigateTo?.({ url: `/pages/offer-detail/index?packageId=${encodeURIComponent(id)}` });
  },

  onGoFunnel() {
    this.setData({ showDevSheet: false });
    wx?.navigateTo?.({ url: "/pages/funnel/index" });
  },
});
