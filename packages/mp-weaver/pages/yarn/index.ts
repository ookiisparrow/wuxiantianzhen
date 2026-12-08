import { accumulateWeaverSubscribeQuota, callWeaverCloud, fetchWeaverDashboard } from "../../utils/cloud";
import { resolveYarnSwatch, shouldShowLoadError, syncWeaverTabBadges } from "../../utils/format";
import { formatAddrLine, nextReqSeq, pickWeChatAddress, runBusy } from "../../utils/pageKit";

interface YarnRow {
  idx: number;
  yarnCode: string;
  name: string;
  swatchHex: string;
  inUseBy: string;
  claimQty: number;
}

interface YarnSection {
  key: string;
  title: string;
  count: number;
  showTag: boolean;
  rows: YarnRow[];
}

function buildCtaLabel(selected: number, redeemable: number, minShip: number, submitting: boolean): string {
  if (submitting) return "正在提交...";
  if (selected >= minShip && selected <= redeemable) {
    const remain = redeemable - selected;
    return remain > 0 ? `确认寄出 ${selected} 团（留 ${remain} 团下次领）` : `确认寄出 ${selected} 团`;
  }
  if (redeemable >= 1 && redeemable < minShip && selected >= 1) return `先记下这 ${selected} 团（满 ${minShip} 团寄出）`;
  return `满 ${minShip} 团寄出`;
}

function computeYarnSummary(list: YarnRow[], minShip: number, redeemable: number, submitting: boolean) {
  let selectedTotal = 0;
  const pickedList: YarnRow[] = [];
  const inUseRows: YarnRow[] = [];
  const otherRows: YarnRow[] = [];
  for (const r of list) {
    (r.inUseBy ? inUseRows : otherRows).push(r);
    if (r.claimQty > 0) {
      selectedTotal += r.claimQty;
      pickedList.push(r);
    }
  }
  const sections: YarnSection[] = [];
  if (inUseRows.length) sections.push({ key: "inUse", title: "手头订单在用的颜色", count: inUseRows.length, showTag: true, rows: inUseRows });
  if (otherRows.length) sections.push({ key: "other", title: inUseRows.length ? "其余常备颜色" : "全部基础颜色", count: otherRows.length, showTag: false, rows: otherRows });
  return {
    sections,
    selectedTotal,
    remainingSkeins: Math.max(0, redeemable - selectedTotal),
    progressPct: Math.min(100, Math.round((Math.min(selectedTotal, minShip) / Math.max(1, minShip)) * 100)),
    readyToShip: selectedTotal >= minShip && selectedTotal <= redeemable,
    pickedList,
    pickedSummaryText: pickedList.map((r) => `${r.name}×${r.claimQty}`).join("、"),
    ctaLabel: buildCtaLabel(selectedTotal, redeemable, minShip, submitting),
  };
}

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _inNativePicker: false,
  _suppressNextOnShow: false,
  _dirtyDraft: false,

  data: {
    submitting: false,
    redeemableSkeins: 0,
    minShipSkeins: 3,
    selectedTotal: 0,
    remainingSkeins: 0,
    progressPct: 0,
    readyToShip: false,
    ctaLabel: "满 3 团寄出",
    yarnScrolled: false,
    basketOpen: false,
    showConfirmSheet: false,
    showArriveSheet: false,
    defaultSendAddrId: "",
    defaultAddrSummary: "",
    inlineError: "",
    colorList: [] as YarnRow[],
    sections: [] as YarnSection[],
    pickedList: [] as YarnRow[],
    pickedSummaryText: "",
    pendingClaim: null as { _id: string; totalSkeins: number; itemsText: string } | null,
    inTransitClaim: null as { _id: string; totalSkeins: number } | null,
  },

  onNoop() {},

  onShow() {
    this._unloaded = false;
    if (this._suppressNextOnShow) {
      this._suppressNextOnShow = false;
      return;
    }
    this.loadYarnState({ useCache: true, preserveDraft: this._dirtyDraft });
  },

  onHide() { if (this._inNativePicker) this._suppressNextOnShow = true; },
  onUnload() { this._unloaded = true; },

  onYarnScroll(e: WxEvent<{ scrollTop?: number }>) {
    const next = Number(e?.detail?.scrollTop || 0) > 52;
    if (next !== this.data.yarnScrolled) this.setData({ yarnScrolled: next });
  },

  onToggleBasket() { if (this.data.pickedList.length) this.setData({ basketOpen: !this.data.basketOpen }); },
  onOpenArriveSheet() { if (this.data.inTransitClaim) this.setData({ showArriveSheet: true }); },
  onCloseSheets() { this.setData({ showConfirmSheet: false, showArriveSheet: false }); },

  _pickedItems() {
    return (this.data.colorList as YarnRow[]).filter((r) => r.claimQty > 0).map((r) => ({ yarnCode: r.yarnCode, qty: r.claimQty }));
  },

  onClearCart() {
    if (this._busy) return;
    this._dirtyDraft = true;
    const colorList = (this.data.colorList as YarnRow[]).map((r) => ({ ...r, claimQty: 0 }));
    this.setData({
      colorList,
      basketOpen: false,
      inlineError: "",
      ...computeYarnSummary(colorList, this.data.minShipSkeins, this.data.redeemableSkeins, this.data.submitting),
    });
  },

  async loadYarnState(opts: { useCache?: boolean; preserveDraft?: boolean } = {}) {
    const isStale = nextReqSeq(this);
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (isStale()) return;
      const summary = data.yarnSummary;
      const redeemable = Number(summary?.redeemableSkeins || 0);
      const minShip = Number(summary?.minShipSkeins || 3);
      const packages = data.packages || [];

      const localDraft = new Map<string, number>();
      if (opts.preserveDraft) {
        let budget = redeemable;
        for (const r of this.data.colorList as YarnRow[]) {
          if (r.claimQty > 0 && budget > 0) {
            const clamped = Math.min(r.claimQty, budget);
            localDraft.set(r.yarnCode, clamped);
            budget -= clamped;
          }
        }
      }

      const inUseTag = new Map<string, string>();
      for (const p of packages) {
        if (p.status !== "making" && p.status !== "offered") continue;
        for (const it of p.itemsSnapshot || []) {
          const cleaned = String(it.skuName || it.skuCode || "在钩款").replace(/^天真宝宝·/, "").replace(/(挂件|桌面摆件|钥匙扣|发圈)/g, "").trim().slice(0, 4);
          for (const bom of it.yarnBomSnapshot || []) {
            if (bom.yarnCode && !inUseTag.has(bom.yarnCode)) inUseTag.set(bom.yarnCode, cleaned || "在钩");
          }
        }
      }

      const serverDraft: Record<string, number> = summary?.savedYarnDraft || {};
      const colorList: YarnRow[] = (data.baseYarns || [])
        .map((y) => {
          const sw = resolveYarnSwatch(String(y._id || ""), String(y.name || ""));
          return {
            idx: 0,
            yarnCode: y._id,
            name: sw.name,
            swatchHex: sw.hex,
            inUseBy: inUseTag.get(y._id) || "",
            claimQty: opts.preserveDraft ? Number(localDraft.get(y._id) || 0) : Number(serverDraft[y._id] || 0),
          };
        })
        .sort((a, b) => Number(Boolean(b.inUseBy)) - Number(Boolean(a.inUseBy)))
        .map((r, idx) => ({ ...r, idx }));

      const sumItems = (items?: Array<{ yarnCode?: string; qty?: number }>) => (items || []).reduce((s, it) => s + Number(it.qty || 0), 0);
      const confirmed = (data.yarnClaims || []).find((c) => c.status === "confirmed");
      const dispatched = (data.yarnClaims || []).find((c) => c.status === "dispatched");
      syncWeaverTabBadges(packages.filter((p) => p.status === "offered").length, redeemable);

      this.setData({
        redeemableSkeins: redeemable,
        minShipSkeins: minShip,
        defaultSendAddrId: data.user?.defaultSendAddrId || "",
        defaultAddrSummary: formatAddrLine(data.defaultAddress),
        colorList,
        ...computeYarnSummary(colorList, minShip, redeemable, false),
        pendingClaim: confirmed
          ? {
              _id: confirmed._id,
              totalSkeins: sumItems(confirmed.items),
              itemsText: (confirmed.items || []).map((it) => `${resolveYarnSwatch(String(it.yarnCode || "")).name}×${Number(it.qty || 0)}`).join("、"),
            }
          : null,
        inTransitClaim: dispatched ? { _id: dispatched._id, totalSkeins: sumItems(dispatched.items) } : null,
        inlineError: "",
      });
    } catch (err: any) {
      if (!isStale() && shouldShowLoadError(err)) this.setData({ inlineError: err?.message || "暂时无法加载毛线额度，请稍后重试。" });
    }
  },

  onAdjustClaimQty(e: WxEvent) {
    if (this._busy) return;
    const ds = e?.currentTarget?.dataset;
    const rowIdx = Number(ds?.idx);
    const step = Number(ds?.delta);
    if (!Number.isInteger(rowIdx) || !Number.isFinite(step) || step === 0) return;

    const list = this.data.colorList as YarnRow[];
    const row = list[rowIdx];
    if (!row) return;
    const otherTotal = list.reduce((s, r, i) => (i === rowIdx ? s : s + Number(r.claimQty || 0)), 0);
    const nextQty = Math.min(Math.max(0, this.data.redeemableSkeins - otherTotal), Math.max(0, row.claimQty + step));
    if (nextQty === row.claimQty) return;

    this._dirtyDraft = true;
    const colorList = list.map((r, i) => (i === rowIdx ? { ...r, claimQty: nextQty } : r));
    const summary = computeYarnSummary(colorList, this.data.minShipSkeins, this.data.redeemableSkeins, this.data.submitting);
    this.setData({
      colorList,
      ...summary,
      ...(summary.pickedList.length === 0 && this.data.basketOpen ? { basketOpen: false } : {}),
      ...(this.data.inlineError ? { inlineError: "" } : {}),
    });
  },

  onOpenAddress() {
    this.setData({ showConfirmSheet: false });
    wx?.navigateTo?.({ url: "/pages/address/index" });
  },

  onTapYarnCta() {
    if (this._busy) return;
    const { selectedTotal, redeemableSkeins, minShipSkeins } = this.data;
    if (redeemableSkeins <= 0) return this.setData({ inlineError: `每寄出一单自动攒免费毛线，满 ${minShipSkeins} 团即可寄出` });
    if (selectedTotal === 0) return this.setData({ inlineError: `请点颜色右侧「+」号挑选，满 ${minShipSkeins} 团免费寄出` });
    if (redeemableSkeins >= minShipSkeins && selectedTotal < minShipSkeins) {
      return this.setData({ inlineError: `还差 ${minShipSkeins - selectedTotal} 团满 ${minShipSkeins} 团，请继续点「+」号挑选` });
    }
    if (selectedTotal >= minShipSkeins) return this.setData({ showConfirmSheet: true, basketOpen: false, inlineError: "" });
    this.onSaveDraft();
  },

  async onSaveDraft() {
    await runBusy(this, async () => {
      await callWeaverCloud("weaver.saveYarnDraft", { items: this._pickedItems() });
      this._dirtyDraft = false;
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已记下所选颜色", icon: "success" });
      await this.loadYarnState();
    }, { fallbackErr: "保存失败，请重试。" });
  },

  async onSubmitWeeklyClaim() {
    if (this._busy || this._inNativePicker) return;
    const items = this._pickedItems();
    const total = items.reduce((s: number, i: { qty: number }) => s + i.qty, 0);
    if (total === 0) return this.setData({ inlineError: "请点颜色右侧「+」号挑选毛线" });
    if (total < Math.max(1, Number(this.data.minShipSkeins || 3))) return this.onSaveDraft();

    await runBusy(this, async () => {
      await accumulateWeaverSubscribeQuota();
      let sendAddrId = this.data.defaultSendAddrId;
      if (!sendAddrId) {
        if (!wx?.chooseAddress) {
          if (!this._unloaded) this.setData({ inlineError: "请先填写收货地址再提交寄出。" });
          return;
        }
        const chosen = await pickWeChatAddress(this, { allowBusy: true, failMsg: "未能读取微信收货地址，请先点「修改收货地址」手动填写。" });
        if (!chosen) return;
        const saved = await callWeaverCloud<{ _id: string }>("weaver.saveAddress", { ...chosen, isDefault: true });
        sendAddrId = saved._id;
        if (!this._unloaded) this.setData({ defaultSendAddrId: sendAddrId, defaultAddrSummary: formatAddrLine(chosen) });
      }
      await callWeaverCloud("weaver.submitYarnClaim", { sendAddrId, items });
      this._dirtyDraft = false;
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已安排寄出，免费发出", icon: "success" });
      this.setData({ basketOpen: false });
      await this.loadYarnState();
    }, { startPatch: { showConfirmSheet: false }, ignoreCancel: true, fallbackErr: "提交失败，已保留所选颜色请重试。" });
  },

  async onCancelPendingClaim(e: WxEvent) {
    if (this._busy) return;
    const id = String(e?.currentTarget?.dataset?.id || this.data.pendingClaim?._id || "");
    if (!id) return;
    const exec = () =>
      runBusy(this, async () => {
        await callWeaverCloud("weaver.cancelYarnClaim", { claimId: id });
        if (this._unloaded) return;
        wx?.showToast?.({ title: "已取消申领，额度已退回", icon: "success" });
        await this.loadYarnState({ preserveDraft: this._dirtyDraft });
      }, { fallbackErr: "取消申领失败，请稍后重试。" });
    if (wx?.showModal) {
      wx.showModal({
        title: "取消本次领线",
        content: "取消后本次申领的毛线团数会原样退回，你可以重新挑选颜色。",
        confirmText: "确认取消",
        cancelText: "保留",
        success: (res: any) => { if (res?.confirm) void exec(); },
      });
      return;
    }
    await exec();
  },

  async onConfirmReceived(e: WxEvent) {
    const id = String(e?.currentTarget?.dataset?.id || "");
    if (!id) return;
    await runBusy(this, async () => {
      await callWeaverCloud("weaver.confirmYarnReceived", { claimId: id });
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已确认收到毛线", icon: "success" });
      await this.loadYarnState({ preserveDraft: this._dirtyDraft });
    }, { startPatch: { showArriveSheet: false }, fallbackErr: "操作失败，请重试。" });
  },
});
