import { callWeaverCloud, fenToYuanText } from "../../utils/cloud";
import { formatShortYuan, syncWeaverTabBadges } from "../../utils/format";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  data: {
    loading: false,
    payableYuan: "0.00",
    pendingConfirmYuan: "0.00",
    monthEarnedYuan: "0.00",
    hasBankCard: false,
    realName: "",
    bankName: "",
    bankCardMasked: "",
    cardTail: "",
    entries: [] as any[],
    loadError: "",
  },

  onShow() {
    this.loadIncome();
  },

  async loadIncome() {
    this.setData({ loading: true });
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const user = data.user || {};
      const acc = data.account || {};
      const rawEntries: any[] = data.incomeEntries || [];

      const entries = rawEntries.map((e) => {
        const sub =
          e.status === "signed"
            ? "买家已签收 · 满 7 天计入待打款"
            : e.status === "settled_paid"
              ? "已打款到你的收款储蓄卡"
              : user.hasBankCard
                ? "已满 7 天 · 等待下个打款日自动打款"
                : "已满 7 天 · 绑卡后一并打款";
        const valClass = e.status === "signed" ? "val-mid" : e.status === "settled_paid" ? "val-ok" : "val-brand";
        return {
          ...e,
          craftYuanShort: formatShortYuan(Number(e.craftFeeFen || 0)),
          subText: sub,
          valClass,
        };
      });

      const offers = (data.packages || []).filter((p: any) => p.status === "offered").length;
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
        bankCardMasked: masked,
        cardTail: tailMatch ? tailMatch[1] : "",
        entries,
        loadError: "",
      });
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code !== "UNAUTHORIZED" && code !== "FORBIDDEN") {
        this.setData({ loadError: err?.message || "暂时无法加载收入明细，请稍后重试。" });
      }
    } finally {
      this.setData({ loading: false });
    }
  },

  onOpenBankCard() {
    wx.navigateTo({ url: "/pages/bank-card/index" });
  },

  onOpenTickets() {
    wx.navigateTo({ url: "/pages/tickets/index" });
  },
});
