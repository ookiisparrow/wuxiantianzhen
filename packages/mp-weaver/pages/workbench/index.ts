import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  fenToYuanText,
  getWeaverLocalOpenid,
  isWeaverLocalDev,
  switchWeaverLocalOpenid,
} from "../../utils/cloud";
import { formatPackageForV10, syncWeaverTabBadges } from "../../utils/format";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;
declare function getApp(): any;

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_LIMIT_BLOCKING_STATUSES = new Set(["making", "photo_review", "awaiting_seal"]);

Page({
  _busy: false,
  _devTapCount: 0,
  _devTapAt: 0,

  data: {
    loading: false,
    submitting: false,
    isLocalDev: false,
    localOpenid: "oid_w_live_01",
    weaverNo: "",
    funnelStage: "none",
    acceptingOrders: true,
    pauseLabel: "",
    maxKeepOrders: 3,
    atKeepLimit: false,
    showKeepPicker: false,
    showPausePicker: false,
    showDevSheet: false,
    payableYuan: "0.00",
    redeemableSkeins: 0,
    defaultAddrSummary: "",
    starterKitStatus: "",
    starterKitTrackingNo: "",
    packages: [] as any[],
    primaryOffer: null as any,
    otherOffers: [] as any[],
    workCount: 0,
    loadError: "",
    keepOptions: [2, 3, 4],
    pauseOptions: [
      { days: 1, label: "只歇今天（明早 8 点自动开）", shortLabel: "明早 8 点自动恢复" },
      { days: 3, label: "歇这个周末（周一自动开）", shortLabel: "周一自动恢复" },
      { days: 0, label: "一直休息（想接时再手动打开）", shortLabel: "手动恢复前暂停" },
    ],
  },

  onShow() {
    this.setData({
      isLocalDev: isWeaverLocalDev(),
      localOpenid: getWeaverLocalOpenid(),
    });
    this.refreshDashboard();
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

  onSwitchLocalRole(e: any) {
    const openid = String(e.currentTarget?.dataset?.openid || "oid_w_live_01");
    switchWeaverLocalOpenid(openid);
    this.setData({ localOpenid: openid, showDevSheet: false });
    wx.showToast({ title: "已切换测试账号", icon: "none" });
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

  async refreshDashboard() {
    this.setData({ loading: true });
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const user = data.user || {};
      const acc = data.account || {};
      const yarnSummary = data.yarnSummary || {};
      const kit = data.starterKit || {};
      const addr = data.defaultAddress || null;
      const pkgs = (data.packages || []).map(formatPackageForV10);

      const offers = pkgs.filter((p: any) => p.status === "offered");
      const workItems = pkgs.filter((p: any) => p.status !== "offered");
      const blockingOrderCount = workItems.filter((p: any) => KEEP_LIMIT_BLOCKING_STATUSES.has(p.status)).length;
      const redeemableSkeins = Number(yarnSummary.redeemableSkeins || 0);
      const acceptingOrders = user.acceptingOrders !== false;

      const app = typeof getApp === "function" ? getApp() : null;
      if (app?.globalData) {
        app.globalData.cachedPackages = pkgs;
      }

      syncWeaverTabBadges(offers.length, redeemableSkeins);
      this.syncNavChrome(acceptingOrders);

      this.setData({
        weaverNo: user.weaverNo || "",
        funnelStage: user.funnelStage || "none",
        acceptingOrders,
        atKeepLimit: blockingOrderCount >= this.data.maxKeepOrders,
        payableYuan: fenToYuanText(acc.payableBalanceFen),
        redeemableSkeins,
        defaultAddrSummary: addr ? `${addr.contactName} · ${addr.province}${addr.city}${addr.district}` : "",
        starterKitStatus: kit.status || "",
        starterKitTrackingNo: kit.trackingNo || "",
        packages: pkgs,
        primaryOffer: offers[0] || null,
        otherOffers: offers.slice(1, 3),
        workCount: blockingOrderCount,
        loadError: "",
      });
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code !== "UNAUTHORIZED" && code !== "FORBIDDEN") {
        this.setData({ loadError: err?.message || "暂时无法刷新订单，请稍后重试。" });
      }
    } finally {
      this.setData({ loading: false });
    }
  },

  onToggleKeepPicker() {
    this.setData({ showKeepPicker: !this.data.showKeepPicker, showPausePicker: false });
  },

  onPickKeepMax(e: any) {
    const count = Number(e.currentTarget?.dataset?.count || 3);
    this.setData({
      maxKeepOrders: count,
      atKeepLimit: this.data.workCount >= count,
      showKeepPicker: false,
    });
    wx.showToast({ title: `手里最多留 ${count} 单`, icon: "none" });
  },

  async onTapAcceptSwitch() {
    if (this.data.submitting) return;
    if (!this.data.acceptingOrders) {
      await this.applyAcceptance(true);
    } else {
      this.setData({ showPausePicker: true, showKeepPicker: false });
    }
  },

  onCancelPausePicker() {
    this.setData({ showPausePicker: false });
  },

  async onPickPauseDays(e: any) {
    const days = Number(e.currentTarget?.dataset?.days || 0);
    const shortLabel = String(e.currentTarget?.dataset?.label || "");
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
      this.syncNavChrome(acceptingOrders);
      this.setData({
        acceptingOrders,
        pauseLabel: acceptingOrders ? "" : pauseLabel,
        showPausePicker: false,
      });
      wx.showToast({ title: acceptingOrders ? "已恢复接单" : "已暂停接单", icon: "success" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onConfirmStarterKitReceived() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await callWeaverCloud("weaver.confirmStarterKitReceived", {});
      this.setData({ starterKitStatus: "received" });
      wx.showToast({ title: "已确认收到新手包", icon: "success" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onRespondOffer(e: any) {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const { id, decision } = e.currentTarget.dataset;
      if (decision === "accept") {
        await accumulateWeaverSubscribeQuota();
      }
      await callWeaverCloud("weaver.respondOffer", { packageId: id, decision });
      wx.showToast({ title: decision === "accept" ? "已接单" : "已跳过这单", icon: "success" });
      await this.refreshDashboard();
      if (decision === "accept") {
        wx.switchTab({ url: "/pages/work/index" });
      }
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onOpenOfferDetail(e: any) {
    const id = String(e.currentTarget?.dataset?.id || "");
    if (!id) return;
    wx.navigateTo({ url: `/pages/offer-detail/index?packageId=${encodeURIComponent(id)}` });
  },

  onGoWorkTab() {
    wx.switchTab({ url: "/pages/work/index" });
  },

  onGoFunnel() {
    this.setData({ showDevSheet: false });
    wx.navigateTo({ url: "/pages/funnel/index" });
  },
});
