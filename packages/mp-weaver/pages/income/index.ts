import { fetchWeaverDashboard, fenToYuanText } from "../../utils/cloud";
import { formatShortYuan, shouldShowLoadError, syncWeaverTabBadges } from "../../utils/format";
import { nextReqSeq } from "../../utils/pageKit";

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
    hasAddress: false,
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
  onUnload() { this._unloaded = true; },

  async loadIncome(opts: { useCache?: boolean } = {}) {
    const isStale = nextReqSeq(this);
    if (!opts.useCache) this.setData({ loading: true });
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (isStale()) return;
      const user = data.user;
      const acc = data.account;
      const entries: IncomeEntryView[] = (data.incomeEntries || []).map((e) => {
        const isSigned = e.status === "signed";
        const isSettled = e.status === "settled" || e.status === "settled_paid";
        return {
          packageId: e.packageId,
          title: e.title || "手工挂件",
          qty: Number(e.qty || 1),
          craftYuanShort: formatShortYuan(Number(e.craftFeeFen || 0)),
          subText: isSigned
            ? "买家已签收 · 满 7 天计入待打款"
            : isSettled
              ? "已打款到你的收款储蓄卡"
              : user?.hasBankCard ? "已满 7 天 · 等待下个打款日自动打款" : "已满 7 天 · 绑卡后一并打款",
          valClass: isSigned ? "c-muted" : isSettled ? "c-ok" : "c-brand",
        };
      });

      syncWeaverTabBadges((data.packages || []).filter((p) => p.status === "offered").length, Number(data.yarnSummary?.redeemableSkeins || 0));
      const tailMatch = String(user?.bankCardMasked || "").match(/(\d{4})$/);

      this.setData({
        payableYuan: fenToYuanText(acc?.payableBalanceFen),
        pendingConfirmYuan: fenToYuanText(acc?.pendingConfirmFen),
        monthEarnedYuan: fenToYuanText(acc?.monthEarnedFen ?? acc?.payableBalanceFen),
        hasBankCard: Boolean(user?.hasBankCard),
        hasAddress: Boolean(data.defaultAddress?.detail),
        realName: user?.realName || "",
        bankName: user?.bankName || "",
        cardTail: tailMatch ? tailMatch[1]! : "",
        entries,
        loadError: "",
        loading: false,
      });
    } catch (err: any) {
      if (!isStale()) this.setData({ loading: false, ...(shouldShowLoadError(err) ? { loadError: err?.message || "暂时无法加载收入明细，请稍后重试。" } : {}) });
    }
  },

  onOpenPage(e: WxEvent) {
    const url = String(e?.currentTarget?.dataset?.url || "");
    if (url) wx?.navigateTo?.({ url });
  },
});
