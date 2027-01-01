import { fetchWeaverDashboard, fenToYuanText, readErrorMessage } from "../../utils/cloud";
import { formatWeaverIncomeEntry, shouldShowLoadError, syncWeaverTabBadges, type FormattedIncomeEntry } from "../../utils/format";
import { createWeaverPage, nextReqSeq } from "../../utils/pageKit";

createWeaverPage({
  data: {
    loading: false, payableYuan: "0.00", pendingConfirmYuan: "0.00", monthEarnedYuan: "0.00",
    hasBankCard: false, hasAddress: false, realName: "", bankName: "", cardTail: "", entries: [] as FormattedIncomeEntry[], loadError: "",
  },
  onShow() { void this.loadIncome({ useCache: true }); },

  async loadIncome(opts: { useCache?: boolean } = {}) {
    const isStale = nextReqSeq(this);
    if (!opts.useCache) this.setData({ loading: true });
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (isStale()) return;
      const user = data.user, acc = data.account;
      const hasBankCard = Boolean(user?.hasBankCard);
      const entries: FormattedIncomeEntry[] = (data.incomeEntries || []).map((e) => formatWeaverIncomeEntry(e, hasBankCard));
      syncWeaverTabBadges((data.packages || []).filter((p) => p.status === "offered").length, Number(data.yarnSummary?.redeemableSkeins || 0));
      const tailMatch = String(user?.bankCardMasked || "").match(/(\d{4})$/);
      this.setData({
        payableYuan: fenToYuanText(acc?.payableBalanceFen), pendingConfirmYuan: fenToYuanText(acc?.pendingConfirmFen),
        monthEarnedYuan: fenToYuanText(acc?.monthEarnedFen ?? acc?.payableBalanceFen),
        hasBankCard: Boolean(user?.hasBankCard), hasAddress: Boolean(data.defaultAddress?.detail),
        realName: user?.realName || "", bankName: user?.bankName || "", cardTail: tailMatch ? tailMatch[1]! : "",
        entries, loadError: "", loading: false,
      });
    } catch (err: unknown) {
      if (!isStale()) this.setData({ loading: false, ...(shouldShowLoadError(err) ? { loadError: readErrorMessage(err, "暂时无法加载收入明细，请稍后重试。") } : {}) });
    }
  },
  onOpenPage(e: WxEvent<{ value?: string }>) { const url = String(e?.detail?.value || e?.currentTarget?.dataset?.url || ""); if (url) wx?.navigateTo?.({ url }); },
});
