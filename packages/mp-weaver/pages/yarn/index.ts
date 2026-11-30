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

function buildCtaLabel(selectedTotal: number, redeemable: number, minShip: number, submitting: boolean): string {
  if (submitting) return "正在提交...";
  if (selectedTotal >= minShip && selectedTotal <= redeemable) {
    const remain = redeemable - selectedTotal;
    return remain > 0 ? `确认寄出 ${selectedTotal} 团（留 ${remain} 团下次领）` : `确认寄出 ${selectedTotal} 团`;
  }
  if (redeemable >= 1 && redeemable < minShip && selectedTotal >= 1) {
    return `先记下这 ${selectedTotal} 团（满三团寄出）`;
  }
  return "满三团寄出";
}

function computeSummary(list: YarnRow[], minShip: number, redeemable: number, submitting: boolean) {
  const selectedTotal = list.reduce((s, r) => s + Number(r.claimQty || 0), 0);
  const remainingSkeins = Math.max(0, redeemable - selectedTotal);
  const progressPct = Math.min(100, Math.round((Math.min(selectedTotal, minShip) / Math.max(1, minShip)) * 100));
  const inUseList = list.filter((r) => Boolean(r.inUseBy));
  const otherList = list.filter((r) => !r.inUseBy);
  const pickedList = list.filter((r) => r.claimQty > 0);
  const pickedSummaryText = pickedList.map((r) => `${r.name}×${r.claimQty}`).join("、");
  return {
    selectedTotal,
    remainingSkeins,
    progressPct,
    readyToShip: selectedTotal >= minShip && selectedTotal <= redeemable,
    inUseList,
    otherList,
    pickedList,
    pickedSummaryText,
    ctaLabel: buildCtaLabel(selectedTotal, redeemable, minShip, submitting),
  };
}

Page({
  _busy: false,

  data: {
    submitting: false,
    redeemableSkeins: 0,
    minShipSkeins: 3,
    selectedTotal: 0,
    remainingSkeins: 0,
    progressPct: 0,
    readyToShip: false,
    ctaLabel: "满三团寄出",
    yarnScrolled: false,
    basketOpen: false,
    showConfirmSheet: false,
    showArriveSheet: false,
    defaultSendAddrId: "",
    defaultAddrSummary: "",
    inlineError: "",
    colorList: [] as YarnRow[],
    inUseList: [] as YarnRow[],
    otherList: [] as YarnRow[],
    pickedList: [] as YarnRow[],
    pickedSummaryText: "",
    inTransitClaim: null as any,
    claims: [] as any[],
  },

  onNoop() {},

  onShow() {
    this.loadYarnState();
  },

  onYarnScroll(e: any) {
    const top = Number(e?.detail?.scrollTop || 0);
    const nextScrolled = top > 52;
    if (nextScrolled !== this.data.yarnScrolled) {
      this.setData({ yarnScrolled: nextScrolled });
    }
  },

  onToggleBasket() {
    if (this.data.pickedList.length === 0) return;
    this.setData({ basketOpen: !this.data.basketOpen });
  },

  onClearCart() {
    const list: YarnRow[] = this.data.colorList.map((r: YarnRow) => ({ ...r, claimQty: 0 }));
    this.setData({
      colorList: list,
      basketOpen: false,
      inlineError: "",
      ...computeSummary(list, this.data.minShipSkeins, this.data.redeemableSkeins, this.data.submitting),
    });
  },

  onOpenArriveSheet() {
    if (!this.data.inTransitClaim) return;
    this.setData({ showArriveSheet: true });
  },

  onCloseSheets() {
    this.setData({ showConfirmSheet: false, showArriveSheet: false });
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

      const inUseTagByCode = new Map<string, string>();
      for (const p of packages) {
        if (p.status !== "making" && p.status !== "offered") continue;
        for (const it of p.itemsSnapshot || []) {
          const cleaned = String(it.skuName || it.skuCode || "在钩款")
            .replace(/^天真宝宝·/, "")
            .replace(/(挂件|桌面摆件|钥匙扣|发圈)/g, "")
            .trim()
            .slice(0, 4);
          for (const bom of it.yarnBomSnapshot || []) {
            if (bom.yarnCode && !inUseTagByCode.has(bom.yarnCode)) {
              inUseTagByCode.set(bom.yarnCode, cleaned || "在钩");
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
      rawList.sort((a, b) => Number(Boolean(b.inUseBy)) - Number(Boolean(a.inUseBy)));
      const colorList: YarnRow[] = rawList.map((r, idx) => ({ ...r, idx }));

      const claims = (data.yarnClaims || []).map((c: any) => ({
        ...c,
        totalSkeins: (c.items || []).reduce((s: number, it: any) => s + Number(it.qty || 0), 0),
      }));
      const inTransitClaim = claims.find((c: any) => c.status === "dispatched") || null;

      const offerCount = packages.filter((p) => p.status === "offered").length;
      syncWeaverTabBadges(offerCount, redeemable);

      this.setData({
        redeemableSkeins: redeemable,
        minShipSkeins: minShip,
        defaultSendAddrId: user.defaultSendAddrId || "",
        defaultAddrSummary: addr ? `${addr.province || ""}${addr.city || ""}${addr.district || ""}${addr.detail || ""}` : "",
        colorList,
        ...computeSummary(colorList, minShip, redeemable, false),
        inTransitClaim,
        claims,
        inlineError: "",
      });
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code !== "UNAUTHORIZED" && code !== "FORBIDDEN") {
        this.setData({ inlineError: err?.message || "暂时无法加载毛线额度，请稍后重试。" });
      }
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
    const summary = computeSummary(list, this.data.minShipSkeins, this.data.redeemableSkeins, this.data.submitting);
    this.setData({
      colorList: list,
      ...summary,
      ...(summary.pickedList.length === 0 ? { basketOpen: false } : {}),
      inlineError: "",
    });
  },

  onOpenAddress() {
    this.setData({ showConfirmSheet: false });
    wx.navigateTo({ url: "/pages/address/index" });
  },

  onTapYarnCta() {
    const { selectedTotal, redeemableSkeins, minShipSkeins } = this.data;
    if (redeemableSkeins <= 0) {
      this.setData({ inlineError: "每寄出一单自动攒免费毛线，满三团即可寄出" });
      return;
    }
    if (selectedTotal === 0) {
      this.setData({ inlineError: "请点颜色右侧「+」号挑选，满三团免费寄出" });
      return;
    }
    if (redeemableSkeins >= minShipSkeins && selectedTotal < minShipSkeins) {
      this.setData({ inlineError: `还差 ${minShipSkeins - selectedTotal} 团满三团，请继续点「+」号挑选` });
      return;
    }
    if (selectedTotal >= minShipSkeins) {
      this.setData({ showConfirmSheet: true, basketOpen: false, inlineError: "" });
      return;
    }
    this.onSaveDraft();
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
      this.setData({ inlineError: "请点颜色右侧「+」号挑选毛线" });
      return;
    }
    if (totalSkeins < 3) {
      await this.onSaveDraft();
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, showConfirmSheet: false, inlineError: "" });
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
      wx.showToast({ title: "已安排寄出，免费发出", icon: "success" });
      this.setData({ basketOpen: false });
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
    this.setData({ submitting: true, showArriveSheet: false, inlineError: "" });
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
