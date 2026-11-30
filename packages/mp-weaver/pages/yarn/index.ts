import { accumulateWeaverSubscribeQuota, callWeaverCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

function guessSwatchHex(code: string, name: string): string {
  const key = `${code} ${name}`.toLowerCase();
  if (key.includes("white") || key.includes("奶白") || key.includes("白")) return "#F4EFE6";
  if (key.includes("pink") || key.includes("粉")) return "#F1B7C4";
  if (key.includes("yellow") || key.includes("黄") || key.includes("米")) return "#F3D98B";
  if (key.includes("red") || key.includes("红")) return "#C9483B";
  if (key.includes("blue") || key.includes("蓝")) return "#89B0D8";
  if (key.includes("green") || key.includes("绿")) return "#7DB38A";
  if (key.includes("brown") || key.includes("棕") || key.includes("咖")) return "#9C6F4D";
  if (key.includes("black") || key.includes("黑")) return "#2C3038";
  if (key.includes("purple") || key.includes("紫")) return "#A68EC8";
  return "#D4DCE8";
}

function summarizeSelection(list: Array<{ claimQty: number }>, minShip: number) {
  const selectedTotal = list.reduce((s, r) => s + Number(r.claimQty || 0), 0);
  const progressPct = Math.min(100, Math.round((selectedTotal / Math.max(1, minShip)) * 100));
  return { selectedTotal, progressPct, readyToShip: selectedTotal >= minShip };
}

Page({
  _busy: false,

  data: {
    submitting: false,
    redeemableSkeins: 0,
    minShipSkeins: 3,
    selectedTotal: 0,
    progressPct: 0,
    readyToShip: false,
    defaultSendAddrId: "",
    defaultAddrSummary: "",
    inlineError: "",
    colorList: [] as Array<{
      yarnCode: string;
      name: string;
      swatchHex: string;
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
      const minShip = Number(summary.minShipSkeins || 3);
      const addr = data.defaultAddress || null;

      const colorList = baseYarns.map((y) => ({
        yarnCode: y._id,
        name: y.name || y._id,
        swatchHex: guessSwatchHex(String(y._id || ""), String(y.name || "")),
        claimQty: Number(draft[y._id] || 0),
      }));

      const claimStatusText: Record<string, string> = {
        submitted: "等待寄出",
        dispatched: "已寄出，运送中",
        received: "已收到",
        cancelled: "已取消",
      };
      const claims = (data.yarnClaims || []).map((c: any) => ({
        ...c,
        statusText: claimStatusText[c.status] || c.status,
        totalSkeins: (c.items || []).reduce((s: number, it: any) => s + Number(it.qty || 0), 0),
      }));

      this.setData({
        redeemableSkeins: redeemable,
        minShipSkeins: minShip,
        ...summarizeSelection(colorList, minShip),
        defaultSendAddrId: user.defaultSendAddrId || "",
        defaultAddrSummary: addr ? `${addr.contactName} · ${addr.province}${addr.city}${addr.district}${addr.detail}` : "",
        colorList,
        claims,
        inlineError: "",
      });
    } catch {
      // ignore if not logged in
    }
  },

  onAdjustClaimQty(e: any) {
    const { idx, delta } = e.currentTarget.dataset;
    const list = this.data.colorList.map((r: any) => ({ ...r }));
    const row = list[Number(idx)];
    if (!row) return;
    const otherTotal = list.reduce((s: number, r: any, i: number) => (i === Number(idx) ? s : s + r.claimQty), 0);
    const maxForRow = Math.max(0, this.data.redeemableSkeins - otherTotal);
    const step = Number(delta);
    row.claimQty = Math.min(maxForRow, Math.max(0, row.claimQty + step));
    this.setData({
      colorList: list,
      ...summarizeSelection(list, this.data.minShipSkeins),
      inlineError: "",
    });
  },

  onOpenAddress() {
    wx.navigateTo({ url: "/pages/address/index" });
  },

  async onSaveDraft() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const items = (this.data.colorList as Array<{ yarnCode: string; name: string; claimQty: number }>)
        .filter((r) => r.claimQty > 0)
        .map((r) => ({ yarnCode: r.yarnCode, qty: r.claimQty }));
      await callWeaverCloud("weaver.saveYarnDraft", { items });
      wx.showToast({ title: "已记下所选颜色", icon: "success" });
      await this.loadYarnState();
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "保存失败，请重试。" });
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
    if (totalSkeins === 0) {
      this.setData({ inlineError: "请先点 + 号选好需要的毛线颜色。" });
      return;
    }
    if (totalSkeins < 3) {
      await this.onSaveDraft();
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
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
          this.setData({ inlineError: "请先去填写你的收货地址，再提交寄出。" });
          return;
        }
      }
      await callWeaverCloud("weaver.submitYarnClaim", {
        sendAddrId,
        items,
      });
      wx.showToast({ title: "提交成功，满三团免费寄出", icon: "success" });
      await this.loadYarnState();
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "提交失败，已保留所选颜色请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onConfirmReceived(e: any) {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const { id } = e.currentTarget.dataset;
      await callWeaverCloud("weaver.confirmYarnReceived", { claimId: id });
      wx.showToast({ title: "已确认收到毛线", icon: "success" });
      await this.loadYarnState();
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "操作失败，请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
