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

Page({
  _busy: false,

  data: {
    loading: false,
    submitting: false,
    isLocalDev: false,
    localOpenid: "oid_w_live_01",
    weaverNo: "",
    funnelStage: "none",
    acceptingOrders: true,
    maxKeepOrders: 3,
    showKeepPicker: false,
    showPausePicker: false,
    payableYuan: "0.00",
    redeemableSkeins: 0,
    defaultAddrSummary: "",
    starterKitStatus: "",
    starterKitTrackingNo: "",
    packages: [] as any[],
    primaryOffer: null as any,
    otherOffers: [] as any[],
    workCount: 0,
    keepOptions: [1, 2, 3, 5],
    pauseOptions: [
      { days: 1, label: "休息 1 天" },
      { days: 3, label: "休息 3 天" },
      { days: 7, label: "休息 7 天" },
      { days: 0, label: "先一直休息" },
    ],
  },

  onShow() {
    this.setData({
      isLocalDev: isWeaverLocalDev(),
      localOpenid: getWeaverLocalOpenid(),
    });
    this.refreshDashboard();
  },

  onSwitchLocalRole(e: any) {
    const openid = String(e.currentTarget?.dataset?.openid || "oid_w_live_01");
    switchWeaverLocalOpenid(openid);
    this.setData({ localOpenid: openid });
    wx.showToast({ title: `已切换测试账号`, icon: "none" });
    this.refreshDashboard();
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
      const redeemableSkeins = Number(yarnSummary.redeemableSkeins || 0);

      const app = typeof getApp === "function" ? getApp() : null;
      if (app?.globalData) {
        app.globalData.cachedPackages = pkgs;
      }

      syncWeaverTabBadges(offers.length, redeemableSkeins);

      this.setData({
        weaverNo: user.weaverNo || "",
        funnelStage: user.funnelStage || "none",
        acceptingOrders: user.acceptingOrders !== false,
        payableYuan: fenToYuanText(acc.payableBalanceFen),
        redeemableSkeins,
        defaultAddrSummary: addr ? `${addr.contactName} · ${addr.province}${addr.city}${addr.district}` : "",
        starterKitStatus: kit.status || "",
        starterKitTrackingNo: kit.trackingNo || "",
        packages: pkgs,
        primaryOffer: offers[0] || null,
        otherOffers: offers.slice(1),
        workCount: workItems.length,
      });
    } catch {
      // Unbound users can open signup
    } finally {
      this.setData({ loading: false });
    }
  },

  onToggleKeepPicker() {
    this.setData({ showKeepPicker: !this.data.showKeepPicker, showPausePicker: false });
  },

  onPickKeepMax(e: any) {
    const count = Number(e.currentTarget?.dataset?.count || 3);
    this.setData({ maxKeepOrders: count, showKeepPicker: false });
    wx.showToast({ title: `手头最多留 ${count} 单`, icon: "none" });
  },

  async onToggleAcceptSwitch(e: any) {
    const wantOn = Boolean(e?.detail?.value);
    if (wantOn) {
      await this.applyAcceptance(true);
    } else {
      this.setData({ showPausePicker: true, showKeepPicker: false });
    }
  },

  onCancelPausePicker() {
    this.setData({ showPausePicker: false, acceptingOrders: true });
  },

  async onPickPauseDays(e: any) {
    const days = Number(e.currentTarget?.dataset?.days || 0);
    const pauseUntil = days > 0 ? Date.now() + days * DAY_MS : undefined;
    await this.applyAcceptance(false, pauseUntil);
  },

  async onResumeAccepting() {
    await this.applyAcceptance(true);
  },

  async applyAcceptance(acceptingOrders: boolean, pauseUntil?: number) {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await callWeaverCloud("weaver.setAcceptingOrders", {
        acceptingOrders,
        ...(pauseUntil ? { pauseUntil } : {}),
      });
      this.setData({ acceptingOrders, showPausePicker: false });
      wx.showToast({ title: acceptingOrders ? "已开启接单" : "已暂停接单", icon: "success" });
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
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.respondOffer", { packageId: id, decision });
      wx.showToast({ title: decision === "accept" ? "已接下这单" : "已退回这单", icon: "success" });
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
    wx.navigateTo({ url: "/pages/funnel/index" });
  },
});
