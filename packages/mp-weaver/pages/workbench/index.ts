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

const DAY_MS = 24 * 60 * 60 * 1000;

function formatPackageView(p: any) {
  const firstItem = (p.itemsSnapshot && p.itemsSnapshot[0]) || {};
  const totalQty = (p.itemsSnapshot || []).reduce((s: number, it: any) => s + Number(it.qty || 1), 0);
  const craftFen = (p.itemsSnapshot || []).reduce(
    (s: number, it: any) => s + Number(it.craftFeeFen || 0) * Number(it.qty || 1),
    0,
  );
  const statusMap: Record<string, string> = {
    offered: "待确认",
    making: p.queueSeq === 1 ? "正在钩" : `排在第 ${p.queueSeq || 2} 位`,
    photo_review: "照片查看中",
    awaiting_seal: "照片通过，待装袋",
    ready_to_ship: "待快递上门取件",
  };
  return {
    ...p,
    title: firstItem.skuName || firstItem.skuCode || "手工挂件",
    totalQty,
    craftYuan: fenToYuanText(craftFen),
    statusText: statusMap[p.status] || p.status,
    isHeadMaking: p.status === "making" && p.queueSeq === 1,
    isQueuedMaking: p.status === "making" && p.queueSeq !== 1,
  };
}

Page({
  _busy: false,

  data: {
    loading: false,
    submitting: false,
    isLocalDev: false,
    localOpenid: "oid_w_live_01",
    activeSection: "offers" as "offers" | "work" | "income",
    weaverNo: "",
    funnelStage: "none",
    acceptingOrders: true,
    showPausePicker: false,
    payableYuan: "0.00",
    redeemableSkeins: 0,
    hasBankCard: false,
    bankName: "",
    bankCardMasked: "",
    showBankForm: false,
    bankRealNameInput: "",
    bankNameInput: "",
    bankCardNoInput: "",
    bankInlineError: "",
    defaultAddrSummary: "",
    starterKitStatus: "",
    starterKitTrackingNo: "",
    packages: [] as any[],
    primaryOffer: null as any,
    otherOffers: [] as any[],
    headWork: null as any,
    otherWork: [] as any[],
    offerCount: 0,
    workCount: 0,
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

  onSwitchSection(e: any) {
    const sec = e.currentTarget?.dataset?.sec;
    if (sec === "offers" || sec === "work" || sec === "income") {
      this.setData({ activeSection: sec, showPausePicker: false });
    }
  },

  onSwitchLocalRole(e: any) {
    const openid = String(e.currentTarget?.dataset?.openid || "oid_w_live_01");
    switchWeaverLocalOpenid(openid);
    this.setData({ localOpenid: openid });
    wx.showToast({ title: `已切换账号 ${openid}`, icon: "none" });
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
      const rawPkgs: any[] = data.packages || [];
      const pkgs = rawPkgs.map(formatPackageView);

      const offers = pkgs.filter((p) => p.status === "offered");
      const workItems = pkgs.filter((p) => p.status !== "offered");
      const headWork =
        workItems.find((p) => p.status === "awaiting_seal") ||
        workItems.find((p) => p.isHeadMaking) ||
        workItems[0] ||
        null;
      const otherWork = headWork ? workItems.filter((p) => p._id !== headWork._id) : [];

      const addrSummary = addr
        ? `${addr.contactName} · ${addr.province}${addr.city}${addr.district}`
        : "";

      let nextSec = this.data.activeSection;
      if (nextSec === "offers" && offers.length === 0 && workItems.length > 0) {
        nextSec = "work";
      }

      this.setData({
        weaverNo: user.weaverNo || "",
        funnelStage: user.funnelStage || "none",
        acceptingOrders: user.acceptingOrders !== false,
        payableYuan: fenToYuanText(acc.payableBalanceFen),
        redeemableSkeins: Number(yarnSummary.redeemableSkeins || 0),
        hasBankCard: Boolean(user.hasBankCard),
        bankName: user.bankName || "",
        bankCardMasked: user.bankCardMasked || "",
        bankRealNameInput: this.data.bankRealNameInput || user.realName || "",
        defaultAddrSummary: addrSummary,
        starterKitStatus: kit.status || "",
        starterKitTrackingNo: kit.trackingNo || "",
        packages: pkgs,
        primaryOffer: offers[0] || null,
        otherOffers: offers.slice(1),
        headWork,
        otherWork,
        offerCount: offers.length,
        workCount: workItems.length,
        activeSection: nextSec,
      });
    } catch {
      // Unbound users can sign up from the funnel tab
    } finally {
      this.setData({ loading: false });
    }
  },

  async onToggleAcceptSwitch(e: any) {
    const wantOn = Boolean(e?.detail?.value);
    if (wantOn) {
      await this.applyAcceptance(true);
    } else {
      this.setData({ showPausePicker: true });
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

  onToggleBankForm() {
    this.setData({ showBankForm: !this.data.showBankForm, bankInlineError: "" });
  },

  onBankInput(e: any) {
    const field = e.currentTarget?.dataset?.field;
    const val = e.detail?.value || "";
    if (field === "realName") this.setData({ bankRealNameInput: val, bankInlineError: "" });
    else if (field === "bankName") this.setData({ bankNameInput: val, bankInlineError: "" });
    else if (field === "bankCardNo") this.setData({ bankCardNoInput: val, bankInlineError: "" });
  },

  async onSaveBankCard() {
    if (this._busy) return;
    const realName = String(this.data.bankRealNameInput || "").trim();
    const bankName = String(this.data.bankNameInput || "").trim();
    const bankCardNo = String(this.data.bankCardNoInput || "").replace(/\s+/g, "");
    if (!realName) {
      this.setData({ bankInlineError: "请填写收款人真实姓名。" });
      return;
    }
    if (!bankName) {
      this.setData({ bankInlineError: "请填写开户银行名称（如招商银行杭州分行）。" });
      return;
    }
    if (!/^\d{12,19}$/.test(bankCardNo)) {
      this.setData({ bankInlineError: "请填写 12 到 19 位储蓄卡卡号（纯数字）。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, bankInlineError: "" });
    try {
      const res = await callWeaverCloud("weaver.saveBankCard", {
        realName,
        bankName,
        bankCardNo,
      });
      this.setData({
        hasBankCard: true,
        bankName: res.bankName || bankName,
        bankCardMasked: res.bankCardMasked || "",
        showBankForm: false,
        bankCardNoInput: "",
      });
      wx.showToast({ title: "收款储蓄卡已保存", icon: "success" });
    } catch (err: any) {
      this.setData({ bankInlineError: err?.message || "保存失败，请核对后重试。" });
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
        this.setData({ activeSection: "work" });
      }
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

  onOpenAddress() {
    wx.navigateTo({ url: "/pages/address/index" });
  },

  onOpenTickets() {
    wx.navigateTo({ url: "/pages/tickets/index" });
  },

  onGoYarnTab() {
    wx.switchTab({ url: "/pages/yarn/index" });
  },

  onGoFunnelTab() {
    wx.switchTab({ url: "/pages/funnel/index" });
  },

  async onVoluntaryRelease(e: any) {
    if (this._busy) return;
    const { id } = e.currentTarget.dataset;
    wx.showModal({
      title: "确定退回这单吗？",
      content: "接单 12 小时内可免费退回，我们会把这单转给其他有空的姐妹。",
      confirmText: "确认退回",
      success: async (m: any) => {
        if (!m.confirm || this._busy) return;
        this._busy = true;
        this.setData({ submitting: true });
        try {
          await callWeaverCloud("weaver.releaseOrder", { packageId: id });
          wx.showToast({ title: "已退回这单", icon: "success" });
          await this.refreshDashboard();
        } finally {
          this._busy = false;
          this.setData({ submitting: false });
        }
      },
    });
  },
});
