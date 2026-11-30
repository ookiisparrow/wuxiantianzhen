import { callWeaverCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

function guessBankByPrefix(cardNo: string): { bankName: string; hint: string } {
  const s = cardNo.replace(/\s+/g, "");
  if (s.length < 4) return { bankName: "", hint: "" };
  if (s.startsWith("6214") || s.startsWith("6225")) return { bankName: "招商银行", hint: "招商银行储蓄卡" };
  if (s.startsWith("6222") || s.startsWith("6212")) return { bankName: "中国工商银行", hint: "中国工商银行储蓄卡" };
  if (s.startsWith("6217") || s.startsWith("6227")) return { bankName: "中国建设银行", hint: "中国建设银行储蓄卡" };
  if (s.startsWith("6228")) return { bankName: "中国农业银行", hint: "中国农业银行储蓄卡" };
  if (s.startsWith("6216")) return { bankName: "中国银行", hint: "中国银行储蓄卡" };
  if (s.startsWith("6221") || s.startsWith("6210")) return { bankName: "中国邮政储蓄银行", hint: "中国邮政储蓄银行卡" };
  return s.length >= 12 ? { bankName: "银联储蓄卡", hint: "已识别银联储蓄卡" } : { bankName: "", hint: "" };
}

Page({
  _busy: false,

  data: {
    submitting: false,
    realName: "",
    bankName: "",
    bankHint: "",
    bankCardNo: "",
    ready: false,
    inlineError: "",
  },

  onFieldInput(e: any) {
    const field = e.currentTarget?.dataset?.field;
    const val = String(e.detail?.value || "");
    let realName = this.data.realName;
    let bankName = this.data.bankName;
    let bankHint = this.data.bankHint;
    let bankCardNo = this.data.bankCardNo;

    if (field === "realName") {
      realName = val;
    } else if (field === "bankName") {
      bankName = val;
    } else if (field === "bankCardNo") {
      bankCardNo = val.replace(/\s+/g, "");
      const guessed = guessBankByPrefix(bankCardNo);
      if (guessed.bankName) bankName = guessed.bankName;
      bankHint = guessed.hint;
    }

    const ready = realName.trim().length >= 2 && /^\d{12,19}$/.test(bankCardNo);
    this.setData({
      realName,
      bankName,
      bankHint,
      bankCardNo,
      ready,
      inlineError: "",
    });
  },

  async onSaveBankCard() {
    if (this._busy) return;
    const realName = this.data.realName.trim();
    const bankCardNo = this.data.bankCardNo.replace(/\s+/g, "");
    const bankName = this.data.bankName.trim() || guessBankByPrefix(bankCardNo).bankName || "银联储蓄卡";

    if (realName.length < 2) {
      this.setData({ inlineError: "请填写持卡人本人的真实姓名" });
      return;
    }
    if (!/^\d{12,19}$/.test(bankCardNo)) {
      this.setData({ inlineError: "请填写完整的储蓄卡卡号（12 到 19 位数字）" });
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
      wx.showToast({ title: "收款银行卡已保存", icon: "success" });
      if (typeof wx.navigateBack === "function") {
        const navBack = wx.navigateBack;
        const t = setTimeout(() => navBack(), 600);
        if (typeof (t as any)?.unref === "function") (t as any).unref();
      }
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "保存失败，请核对卡号后重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
