import { fetchWeaverDashboard, fenToYuanText } from "../../utils/cloud";
import { formatShortYuan, shouldShowLoadError, syncWeaverTabBadges } from "../../utils/format";

interface IncomeEntryView {
  packageId: string;
  title: string;
  qty: number;
  craftYuanShort: string;
  subText: string;
  valClass: string;
}

Page({
  _unloaded: false,
  _reqSeq: 0,

  data: {
    loading: false,
    payableYuan: "0.00",
    pendingConfirmYuan: "0.00",
    monthEarnedYuan: "0.00",
    hasBankCard: false,
    realName: "",
    bankName: "",
    cardTail: "",
    entries: [] as IncomeEntryView[],
    loadError: "",
  },

  onShow() {
    this._unloaded = false;
    this.loadIncome({ useCache: true });
  },

  onUnload() {
    this._unloaded = true;
  },

  async loadIncome(opts: { useCache?: boolean } = {}) {
    const seq = ++this._reqSeq;
    if (!opts.useCache) {
      this.setData({ loading: true });
    }
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const user = data.user || {};
      const acc = data.account || {};
      const rawEntries = data.incomeEntries || [];

      const entries: IncomeEntryView[] = rawEntries.map((e) => {
        const subText =
          e.status === "signed"
            ? "买家已签收 · 满 7 天计入待打款"
            : e.status === "settled" || e.status === "settled_paid"
              ? "已打款到你的收款储蓄卡"
              : user.hasBankCard
                ? "已满 7 天 · 等待下个打款日自动打款"
                : "已满 7 天 · 绑卡后一并打款";
        const valClass =
          e.status === "signed"
            ? "val-mid"
            : e.status === "settled" || e.status === "settled_paid"
              ? "val-ok"
              : "val-brand";
        return {
          packageId: e.packageId,
          title: e.title || "手工挂件",
          qty: Number(e.qty || 1),
          craftYuanShort: formatShortYuan(Number(e.craftFeeFen || 0)),
          subText,
          valClass,
        };
      });

      const offers = (data.packages || []).filter((p) => p.status === "offered").length;
      syncWeaverTabBadges(offers, Number(data.yarnSummary?.redeemableSkeins || 0));

      const masked = String(user.bankCardMasked || "");
      const tailMatch = masked.match(/(\d{4})$/);

      this.setData({
        payableYuan: fenToYuanText(acc.payableBalanceFen),
        pendingConfirmYuan: fenToYuanText(acc.pendingConfirmFen),
        monthEarnedYuan: fenToYuanText(acc.monthEarnedFen ?? acc.payableBalanceFen),
        hasBankCard: Boolean(user.hasBankCard),
        realName: user.realName || "",
        bankName: user.bankName || "",
        cardTail: tailMatch ? tailMatch[1]! : "",
        entries,
        loadError: "",
        loading: false,
      });
    } catch (err: any) {
      if (this._unloaded || seq !== this._reqSeq) return;
      if (shouldShowLoadError(err)) {
        this.setData({ loadError: err?.message || "暂时无法加载收入明细，请稍后重试。", loading: false });
      } else {
        this.setData({ loading: false });
      }
    }
  },

  onOpenBankCard() {
    wx?.navigateTo?.({ url: "/pages/bank-card/index" });
  },

  onOpenTickets() {
    wx?.navigateTo?.({ url: "/pages/tickets/index" });
  },

  onOpenAbout() {
    wx?.navigateTo?.({ url: "/pages/about/index" });
  },
});
