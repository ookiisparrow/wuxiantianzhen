import { accumulateWeaverSubscribeQuota, callWeaverCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

  data: {
    submitting: false,
    redeemableSkeins: 0,
    minShipSkeins: 3,
    defaultSendAddrId: "",
    colorList: [] as Array<{
      yarnCode: string;
      name: string;
      claimQty: number;
    }>,
    claims: [] as any[],
  },

  onShow() {
    this.loadYarnState();
  },

  async loadYarnState() {
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const user = data.user || {};
      const summary = data.yarnSummary || {};
      const draft: Record<string, number> = summary.savedYarnDraft || {};
      const baseYarns: any[] = data.baseYarns || [];
      const redeemable = Number(summary.redeemableSkeins || 0);

      const colorList = baseYarns.map((y) => ({
        yarnCode: y._id,
        name: y.name || y._id,
        claimQty: Number(draft[y._id] || 0),
      }));

      this.setData({
        redeemableSkeins: redeemable,
        minShipSkeins: Number(summary.minShipSkeins || 3),
        defaultSendAddrId: user.defaultSendAddrId || "",
        colorList,
        claims: data.yarnClaims || [],
      });
    } catch {
      // ignore if not logged in
    }
  },

  onAdjustClaimQty(e: any) {
    const { idx, delta } = e.currentTarget.dataset;
    const list = [...this.data.colorList];
    const row = list[Number(idx)];
    if (!row) return;
    const otherTotal = list.reduce((s, r, i) => (i === Number(idx) ? s : s + r.claimQty), 0);
    const maxForRow = Math.max(0, this.data.redeemableSkeins - otherTotal);
    const step = Number(delta);
    row.claimQty = Math.min(maxForRow, Math.max(0, row.claimQty + step));
    this.setData({ colorList: list });
  },

  async onSaveDraft() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const items = (this.data.colorList as Array<{ yarnCode: string; name: string; claimQty: number }>)
        .filter((r) => r.claimQty > 0)
        .map((r) => ({ yarnCode: r.yarnCode, qty: r.claimQty }));
      await callWeaverCloud("weaver.saveYarnDraft", { items });
      wx.showToast({ title: "已记下所选颜色", icon: "success" });
      await this.loadYarnState();
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onSubmitWeeklyClaim() {
    if (this._busy) return;
    const items = (this.data.colorList as Array<{ yarnCode: string; name: string; claimQty: number }>)
      .filter((r) => r.claimQty > 0)
      .map((r) => ({ yarnCode: r.yarnCode, qty: r.claimQty }));
    const totalSkeins = items.reduce((s, i) => s + i.qty, 0);
    if (totalSkeins < 3) {
      await this.onSaveDraft();
      return;
    }
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await accumulateWeaverSubscribeQuota();
      let sendAddrId = this.data.defaultSendAddrId;
      if (!sendAddrId) {
        if (wx.chooseAddress) {
          const chosen: any = await new Promise((resolve, reject) => {
            wx.chooseAddress({ success: resolve, fail: reject });
          });
          const saved = await callWeaverCloud("weaver.saveAddress", {
            contactName: String(chosen.userName || "").trim(),
            contactPhone: String(chosen.telNumber || "").trim(),
            province: String(chosen.provinceName || "").trim(),
            city: String(chosen.cityName || "").trim(),
            district: String(chosen.countyName || "").trim(),
            detail: String(chosen.detailInfo || "").trim(),
            isDefault: true,
          });
          sendAddrId = saved._id;
          this.setData({ defaultSendAddrId: sendAddrId });
        } else {
          wx.showToast({ title: "请先完善真实收货地址再领线", icon: "none" });
          return;
        }
      }
      await callWeaverCloud("weaver.submitYarnClaim", {
        sendAddrId,
        items,
      });
      wx.showToast({ title: "提交成功，满三团免费寄出", icon: "success" });
      await this.loadYarnState();
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onConfirmReceived(e: any) {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const { id } = e.currentTarget.dataset;
      await callWeaverCloud("weaver.confirmYarnReceived", { claimId: id });
      wx.showToast({ title: "已确认收到毛线", icon: "success" });
      await this.loadYarnState();
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
