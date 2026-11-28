import { accumulateWeaverSubscribeQuota, callWeaverCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  data: {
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
    const items = this.data.colorList
      .filter((r) => r.claimQty > 0)
      .map((r) => ({ yarnCode: r.yarnCode, qty: r.claimQty }));
    await callWeaverCloud("weaver.saveYarnDraft", { items });
    wx.showToast({ title: "已记下所选颜色", icon: "success" });
    await this.loadYarnState();
  },

  async onSubmitWeeklyClaim() {
    const items = this.data.colorList
      .filter((r) => r.claimQty > 0)
      .map((r) => ({ yarnCode: r.yarnCode, qty: r.claimQty }));
    const totalSkeins = items.reduce((s, i) => s + i.qty, 0);
    if (totalSkeins < 3) {
      await this.onSaveDraft();
      return;
    }
    await accumulateWeaverSubscribeQuota();
    let sendAddrId = this.data.defaultSendAddrId;
    if (!sendAddrId) {
      const saved = await callWeaverCloud("weaver.saveAddress", {
        contactName: "默认收货人",
        contactPhone: "13800000000",
        province: "浙江省",
        city: "杭州市",
        district: "西湖区",
        detail: "默认收货地址",
        isDefault: true,
      });
      sendAddrId = saved._id;
      this.setData({ defaultSendAddrId: sendAddrId });
    }
    await callWeaverCloud("weaver.submitYarnClaim", {
      sendAddrId,
      items,
    });
    wx.showToast({ title: "提交成功，满三团免费寄出", icon: "success" });
    await this.loadYarnState();
  },

  async onConfirmReceived(e: any) {
    const { id } = e.currentTarget.dataset;
    await callWeaverCloud("weaver.confirmYarnReceived", { claimId: id });
    wx.showToast({ title: "已确认收到毛线", icon: "success" });
    await this.loadYarnState();
  },
});
