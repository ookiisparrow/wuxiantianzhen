import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  chooseWeChatAddressNormalized,
  fetchWeaverDashboard,
  isWeChatCancelError,
} from "../../utils/cloud";
import { resolveYarnSwatch, shouldShowLoadError, syncWeaverTabBadges } from "../../utils/format";

interface YarnRow {
  idx: number;
  yarnCode: string;
  name: string;
  swatchHex: string;
  inUseBy: string;
  claimQty: number;
}

interface InTransitClaimView {
  _id: string;
  totalSkeins: number;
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

function computeScalarSummary(list: YarnRow[], minShip: number, redeemable: number, submitting: boolean) {
  let selectedTotal = 0;
  const pickedList: YarnRow[] = [];
  for (const r of list) {
    const qty = Number(r.claimQty || 0);
    if (qty > 0) {
      selectedTotal += qty;
      pickedList.push({ ...r, claimQty: qty });
    }
  }
  const remainingSkeins = Math.max(0, redeemable - selectedTotal);
  const progressPct = Math.min(100, Math.round((Math.min(selectedTotal, minShip) / Math.max(1, minShip)) * 100));
  const pickedSummaryText = pickedList.map((r) => `${r.name}×${r.claimQty}`).join("、");
  return {
    selectedTotal,
    remainingSkeins,
    progressPct,
    readyToShip: selectedTotal >= minShip && selectedTotal <= redeemable,
    pickedList,
    pickedSummaryText,
    ctaLabel: buildCtaLabel(selectedTotal, redeemable, minShip, submitting),
  };
}

function computeFullSummary(list: YarnRow[], minShip: number, redeemable: number, submitting: boolean) {
  const inUseList = list.filter((r) => Boolean(r.inUseBy));
  const otherList = list.filter((r) => !r.inUseBy);
  return {
    inUseList,
    otherList,
    ...computeScalarSummary(list, minShip, redeemable, submitting),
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
    inTransitClaim: null as InTransitClaimView | null,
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

  onHide() {
    if (this._inNativePicker) {
      this._suppressNextOnShow = true;
    }
  },

  onUnload() {
    this._unloaded = true;
  },

  onYarnScroll(e: WxEvent<{ scrollTop?: number }>) {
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
    if (this._busy) return;
    this._dirtyDraft = true;
    const list: YarnRow[] = (this.data.colorList as YarnRow[]).map((r) => ({ ...r, claimQty: 0 }));
    this.setData({
      colorList: list,
      basketOpen: false,
      inlineError: "",
      ...computeFullSummary(list, this.data.minShipSkeins, this.data.redeemableSkeins, this.data.submitting),
    });
  },

  onOpenArriveSheet() {
    if (!this.data.inTransitClaim) return;
    this.setData({ showArriveSheet: true });
  },

  onCloseSheets() {
    this.setData({ showConfirmSheet: false, showArriveSheet: false });
  },

  async loadYarnState(opts: { useCache?: boolean; preserveDraft?: boolean } = {}) {
    const seq = ++this._reqSeq;
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const user = data.user || {};
      const summary = data.yarnSummary || {};
      const serverDraft: Record<string, number> = summary.savedYarnDraft || {};
      const baseYarns = data.baseYarns || [];
      const packages = data.packages || [];
      const redeemable = Number(summary.redeemableSkeins || 0);
      const minShip = Number(summary.minShipSkeins || 3);
      const addr = data.defaultAddress || null;

      const localDraftMap = new Map<string, number>();
      if (opts.preserveDraft) {
        let budget = redeemable;
        for (const r of this.data.colorList as YarnRow[]) {
          if (r.claimQty > 0 && budget > 0) {
            const clamped = Math.min(r.claimQty, budget);
            localDraftMap.set(r.yarnCode, clamped);
            budget -= clamped;
          }
        }
      }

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
        const claimQty = opts.preserveDraft
          ? Number(localDraftMap.get(y._id) || 0)
          : Number(serverDraft[y._id] || 0);
        return {
          idx: 0,
          yarnCode: y._id,
          name: sw.name,
          swatchHex: sw.hex,
          inUseBy: inUseTagByCode.get(y._id) || "",
          claimQty,
        };
      });
      rawList.sort((a, b) => Number(Boolean(b.inUseBy)) - Number(Boolean(a.inUseBy)));
      const colorList: YarnRow[] = rawList.map((r, idx) => ({ ...r, idx }));

      const dispatchedClaim = (data.yarnClaims || []).find((c) => c.status === "dispatched");
      const inTransitClaim: InTransitClaimView | null = dispatchedClaim
        ? {
            _id: dispatchedClaim._id,
            totalSkeins: (dispatchedClaim.items || []).reduce((s, it) => s + Number(it.qty || 0), 0),
          }
        : null;

      const offerCount = packages.filter((p) => p.status === "offered").length;
      syncWeaverTabBadges(offerCount, redeemable);

      this.setData({
        redeemableSkeins: redeemable,
        minShipSkeins: minShip,
        defaultSendAddrId: user.defaultSendAddrId || "",
        defaultAddrSummary: addr ? `${addr.province || ""}${addr.city || ""}${addr.district || ""}${addr.detail || ""}` : "",
        colorList,
        ...computeFullSummary(colorList, minShip, redeemable, false),
        inTransitClaim,
        inlineError: "",
      });
    } catch (err: any) {
      if (this._unloaded || seq !== this._reqSeq) return;
      if (shouldShowLoadError(err)) {
        this.setData({ inlineError: err?.message || "暂时无法加载毛线额度，请稍后重试。" });
      }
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

    let otherTotal = 0;
    for (let i = 0; i < list.length; i++) {
      if (i !== rowIdx) otherTotal += Number(list[i]!.claimQty || 0);
    }
    const maxForRow = Math.max(0, this.data.redeemableSkeins - otherTotal);
    const nextQty = Math.min(maxForRow, Math.max(0, row.claimQty + step));
    if (nextQty === row.claimQty) return;

    this._dirtyDraft = true;
    row.claimQty = nextQty;

    const patch: Record<string, any> = {
      [`colorList[${rowIdx}].claimQty`]: nextQty,
    };

    const inUseList = this.data.inUseList as YarnRow[];
    const inUseIdx = inUseList.findIndex((r) => r.idx === rowIdx);
    if (inUseIdx >= 0) {
      inUseList[inUseIdx]!.claimQty = nextQty;
      patch[`inUseList[${inUseIdx}].claimQty`] = nextQty;
    } else {
      const otherList = this.data.otherList as YarnRow[];
      const otherIdx = otherList.findIndex((r) => r.idx === rowIdx);
      if (otherIdx >= 0) {
        otherList[otherIdx]!.claimQty = nextQty;
        patch[`otherList[${otherIdx}].claimQty`] = nextQty;
      }
    }

    const summary = computeScalarSummary(list, this.data.minShipSkeins, this.data.redeemableSkeins, this.data.submitting);
    Object.assign(patch, summary);
    if (summary.pickedList.length === 0 && this.data.basketOpen) {
      patch.basketOpen = false;
    }
    if (this.data.inlineError) {
      patch.inlineError = "";
    }
    this.setData(patch);
  },

  onOpenAddress() {
    this.setData({ showConfirmSheet: false });
    wx?.navigateTo?.({ url: "/pages/address/index" });
  },

  onTapYarnCta() {
    if (this._busy) return;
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
      this._dirtyDraft = false;
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已记下所选颜色", icon: "success" });
      await this.loadYarnState();
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "保存失败，请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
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
        if (wx?.chooseAddress) {
          this._inNativePicker = true;
          let chosen;
          try {
            chosen = await chooseWeChatAddressNormalized();
          } catch (addrErr) {
            if (isWeChatCancelError(addrErr)) {
              return;
            }
            throw new Error("未能读取微信收货地址，请先点「修改收货地址」手动填写。");
          } finally {
            this._inNativePicker = false;
          }
          const saved = await callWeaverCloud<{ _id: string }>("weaver.saveAddress", {
            ...chosen,
            isDefault: true,
          });
          sendAddrId = saved._id;
          if (!this._unloaded) {
            this.setData({
              defaultSendAddrId: sendAddrId,
              defaultAddrSummary: `${chosen.province}${chosen.city}${chosen.district}${chosen.detail}`,
            });
          }
        } else {
          if (!this._unloaded) {
            this.setData({ inlineError: "请先填写收货地址再提交寄出。" });
          }
          return;
        }
      }
      await callWeaverCloud("weaver.submitYarnClaim", {
        sendAddrId,
        items,
      });
      this._dirtyDraft = false;
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已安排寄出，免费发出", icon: "success" });
      this.setData({ basketOpen: false });
      await this.loadYarnState();
    } catch (err: any) {
      if (!this._unloaded && !isWeChatCancelError(err)) {
        this.setData({ inlineError: err?.message || "提交失败，已保留所选颜色请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async onConfirmReceived(e: WxEvent) {
    if (this._busy) return;
    const id = String(e?.currentTarget?.dataset?.id || "");
    if (!id) return;
    this._busy = true;
    this.setData({ submitting: true, showArriveSheet: false, inlineError: "" });
    try {
      await callWeaverCloud("weaver.confirmYarnReceived", { claimId: id });
      if (this._unloaded) return;
      wx?.showToast?.({ title: "已确认收到毛线", icon: "success" });
      await this.loadYarnState({ preserveDraft: this._dirtyDraft });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "操作失败，请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },
});
