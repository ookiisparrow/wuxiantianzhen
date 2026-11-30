import { accumulateWeaverSubscribeQuota, callWeaverCloud } from "../../utils/cloud";
import { resolveYarnSwatch, syncWeaverTabBadges } from "../../utils/format";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

interface YarnRow {
  idx: number;
  yarnCode: string;
  name: string;
  swatchHex: string;
  inUseBy: string;
  claimQty: number;
}

function computeSummary(list: YarnRow[], minShip: number) {
  const selectedTotal = list.reduce((s, r) => s + Number(r.claimQty || 0), 0);
  const progressPct = Math.min(100, Math.round((selectedTotal / Math.max(1, minShip)) * 100));
  const inUseList = list.filter((r) => Boolean(r.inUseBy));
  const otherList = list.filter((r) => !r.inUseBy);
  return {
    selectedTotal,
    progressPct,
    readyToShip: selectedTotal >= minShip,
    inUseList,
    otherList,
  };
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
    colorList: [] as YarnRow[],
    inUseList: [] as YarnRow[],
    otherList: [] as YarnRow[],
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
      const packages: any[] = data.packages || [];
      const redeemable = Number(summary.redeemableSkeins || 0);
      const minShip = Number(summary.minShipSkeins || 3);
      const addr = data.defaultAddress || null;

      // Map yarns currently used by active in-hand packages so they pin to the top just like v10
      const inUseTagByCode = new Map<string, string>();
      for (const p of packages) {
        if (p.status !== "making" && p.status !== "offered") continue;
        for (const it of p.itemsSnapshot || []) {
          const shortTitle = String(it.skuName || it.skuCode || "在钩款").replace(/^天真宝宝·/, "").slice(0, 6);
          for (const bom of it.yarnBomSnapshot || []) {
            if (bom.yarnCode && !inUseTagByCode.has(bom.yarnCode)) {
              inUseTagByCode.set(bom.yarnCode, shortTitle);
            }
          }
        }
      }

      const rawList = baseYarns.map((y) => {
        const sw = resolveYarnSwatch(String(y._id || ""), String(y.name || ""));
        return {
          idx: 0,
          yarnCode: y._id,
          name: sw.name,
          swatchHex: sw.hex,
          inUseBy: inUseTagByCode.get(y._id) || "",
          claimQty: Number(draft[y._id] || 0),
        };
      });
      // Pin in-use colors first while assigning stable 0..N-1 indices
      rawList.sort((a, b) => Number(Boolean(b.inUseBy)) - Number(Boolean(a.inUseBy)));
      const colorList: YarnRow[] = rawList.map((r, idx) => ({ ...r, idx }));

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

      const offerCount = packages.filter((p) => p.status === "offered").length;
      syncWeaverTabBadges(offerCount, redeemable);

      this.setData({
        redeemableSkeins: redeemable,
        minShipSkeins: minShip,
        defaultSendAddrId: user.defaultSendAddrId || "",
        defaultAddrSummary: addr ? `${addr.contactName} · ${addr.province}${addr.city}${addr.district}` : "",
        colorList,
        ...computeSummary(colorList, minShip),
        claims,
        inlineError: "",
      });
    } catch {
      // ignore if not logged in
    }
  },

  onAdjustClaimQty(e: any) {
    const { idx, delta } = e.currentTarget.dataset;
    const list: YarnRow[] = this.data.colorList.map((r: YarnRow) => ({ ...r }));
    const row = list[Number(idx)];
    if (!row) return;
    const otherTotal = list.reduce((s, r, i) => (i === Number(idx) ? s : s + r.claimQty), 0);
    const maxForRow = Math.max(0, this.data.redeemableSkeins - otherTotal);
    const step = Number(delta);
    row.claimQty = Math.min(maxForRow, Math.max(0, row.claimQty + step));
    this.setData({
      colorList: list,
      ...computeSummary(list, this.data.minShipSkeins),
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
      const items = (this.data.colorList as YarnRow[])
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
    const items = (this.data.colorList as YarnRow[])
      .filter((r) => r.claimQty > 0)
      .map((r) => ({ yarnCode: r.yarnCode, qty: r.claimQty }));
    const totalSkeins = items.reduce((s, i) => s + i.qty, 0);
    if (totalSkeins === 0) {
      this.setData({ inlineError: "请先点右侧 + 号选需要的颜色。" });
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
          this.setData({ inlineError: "请先填写收货地址再提交寄出。" });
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
