import { callWeaverCloud, fetchWeaverDashboard, fenToYuanText } from "../../utils/cloud";

const BANK_CARD_REGEX = /^\d{16,19}$/;

function normalizeBankCardNo(raw: string): string {
  return String(raw || "").replace(/[\s-]+/g, "");
}

function guessBankByPrefix(cardNo: string): { bankName: string; hint: string } {
  const s = normalizeBankCardNo(cardNo);
  if (s.length < 4) return { bankName: "", hint: "" };
  if (s.startsWith("6214") || s.startsWith("6225")) return { bankName: "招商银行", hint: "招商银行储蓄卡" };
  if (s.startsWith("6222") || s.startsWith("6212")) return { bankName: "中国工商银行", hint: "中国工商银行储蓄卡" };
  if (s.startsWith("6217") || s.startsWith("6227")) return { bankName: "中国建设银行", hint: "中国建设银行储蓄卡" };
  if (s.startsWith("6228")) return { bankName: "中国农业银行", hint: "中国农业银行储蓄卡" };
  if (s.startsWith("6216")) return { bankName: "中国银行", hint: "中国银行储蓄卡" };
  if (s.startsWith("6221") || s.startsWith("6210")) return { bankName: "中国邮政储蓄银行", hint: "中国邮政储蓄银行卡" };
  return s.length >= 16 ? { bankName: "银联储蓄卡", hint: "已识别银联储蓄卡" } : { bankName: "", hint: "" };
}

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _navTimer: null as ReturnType<typeof setTimeout> | null,

  data: {
    submitting: false,
    realName: "",
    bankName: "",
    bankHint: "",
    bankCardNo: "",
    payableFen: 0,
    payableYuan: "0.00",
    existingCardMasked: "",
    ready: false,
    inlineError: "",
  },

  onLoad() {
    this._unloaded = false;
  },

  onShow() {
    this._unloaded = false;
    void this.loadBankContext({ useCache: true });
  },

  onUnload() {
    this._unloaded = true;
    if (this._navTimer) {
      clearTimeout(this._navTimer);
      this._navTimer = null;
    }
  },

  async loadBankContext(opts: { useCache?: boolean } = {}) {
    const seq = ++this._reqSeq;
    try {
      const data = await fetchWeaverDashboard({ useCache: Boolean(opts.useCache), silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const user = data?.user || {};
      const addr = data?.defaultAddress || null;
      const payableFen = Number(data?.account?.payableBalanceFen || 0);
      const suggestedName = this.data.realName || user.realName || addr?.contactName || "";
      const ready = suggestedName.trim().length >= 2 && BANK_CARD_REGEX.test(this.data.bankCardNo);
      this.setData({
        realName: suggestedName,
        payableFen,
        payableYuan: fenToYuanText(payableFen),
        existingCardMasked: user.bankCardMasked || "",
        ready,
      });
    } catch {
      // ignore hydration error
    }
  },

  onFieldInput(e: any) {
    const field = e.currentTarget?.dataset?.field;
    const val = String(e.detail?.value || "");
    const patch: Record<string, any> = {};
    let realName = this.data.realName;
    let bankCardNo = this.data.bankCardNo;

    if (field === "realName") {
      realName = val;
      patch.realName = val;
    } else if (field === "bankCardNo") {
      bankCardNo = normalizeBankCardNo(val);
      patch.bankCardNo = bankCardNo;
      const guessed = guessBankByPrefix(bankCardNo);
      if (guessed.bankName && guessed.bankName !== this.data.bankName) {
        patch.bankName = guessed.bankName;
      } else if (!guessed.bankName && this.data.bankName) {
        patch.bankName = "";
      }
      if (guessed.hint !== this.data.bankHint) {
        patch.bankHint = guessed.hint;
      }
    } else {
      return;
    }

    const ready = realName.trim().length >= 2 && BANK_CARD_REGEX.test(bankCardNo);
    if (ready !== this.data.ready) patch.ready = ready;
    if (this.data.inlineError) patch.inlineError = "";
    this.setData(patch);
  },

  async onSaveBankCard() {
    if (this._busy) return;
    const realName = this.data.realName.trim();
    const bankCardNo = normalizeBankCardNo(this.data.bankCardNo);
    const bankName = this.data.bankName.trim() || guessBankByPrefix(bankCardNo).bankName || "银联储蓄卡";

    if (realName.length < 2) {
      this.setData({ inlineError: "请填写持卡人本人的真实姓名" });
      return;
    }
    if (!BANK_CARD_REGEX.test(bankCardNo)) {
      this.setData({ inlineError: "请填写完整的储蓄卡卡号（16 到 19 位数字）" });
      return;
    }

    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await callWeaverCloud("weaver.saveBankCard", {
        realName,
        bankName,
        bankCardNo,
      });
      if (this._unloaded) return;
      wx?.showToast?.({ title: "收款银行卡已保存", icon: "success" });
      if (typeof wx.navigateBack === "function") {
        const navBack = wx.navigateBack;
        if (this._navTimer) clearTimeout(this._navTimer);
        const t = setTimeout(() => {
          this._navTimer = null;
          if (!this._unloaded) navBack();
        }, 600);
        if (typeof (t as any)?.unref === "function") (t as any).unref();
        this._navTimer = t;
      }
    } catch (err: any) {
      if (this._unloaded) return;
      this.setData({ inlineError: err?.message || "保存失败，请核对卡号后重试。" });
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },
});
