import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  fenToYuanText,
  getWeaverLocalOpenid,
  isWeaverLocalDev,
  switchWeaverLocalOpenid,
} from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

  data: {
    loading: false,
    submitting: false,
    isLocalDev: false,
    localOpenid: "oid_w_live_01",
    weaverNo: "",
    payableYuan: "0.00",
    redeemableSkeins: 0,
    hasBankCard: false,
    bankName: "",
    bankCardMasked: "",
    showBankForm: false,
    bankRealNameInput: "",
    bankNameInput: "",
    bankCardNoInput: "",
    starterKitStatus: "",
    starterKitTrackingNo: "",
    packages: [] as any[],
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
    wx.showToast({ title: `已切换测试账号 ${openid}`, icon: "none" });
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

      this.setData({
        weaverNo: user.weaverNo || "待开通接单",
        payableYuan: fenToYuanText(acc.payableBalanceFen),
        redeemableSkeins: Number(yarnSummary.redeemableSkeins || 0),
        hasBankCard: Boolean(user.hasBankCard),
        bankName: user.bankName || "",
        bankCardMasked: user.bankCardMasked || "",
        starterKitStatus: kit.status || "",
        starterKitTrackingNo: kit.trackingNo || "",
        packages: data.packages || [],
      });
    } catch {
      // Unbound users can bind phone first
    } finally {
      this.setData({ loading: false });
    }
  },

  onToggleBankForm() {
    this.setData({ showBankForm: !this.data.showBankForm });
  },

  onBankInput(e: any) {
    const field = e.currentTarget?.dataset?.field;
    if (field === "realName") this.setData({ bankRealNameInput: e.detail?.value || "" });
    else if (field === "bankName") this.setData({ bankNameInput: e.detail?.value || "" });
    else if (field === "bankCardNo") this.setData({ bankCardNoInput: e.detail?.value || "" });
  },

  async onSaveBankCard() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const res = await callWeaverCloud("weaver.saveBankCard", {
        realName: this.data.bankRealNameInput,
        bankName: this.data.bankNameInput,
        bankCardNo: this.data.bankCardNoInput,
      });
      this.setData({
        hasBankCard: true,
        bankName: res.bankName || "",
        bankCardMasked: res.bankCardMasked || "",
        showBankForm: false,
        bankCardNoInput: "",
      });
      wx.showToast({ title: "收款银行卡已保存", icon: "success" });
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
      wx.showToast({ title: "已确认收到材料包", icon: "success" });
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
