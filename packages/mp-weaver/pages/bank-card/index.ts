import { callWeaverCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

function guessBankByPrefix(cardNo: string): string {
  if (cardNo.startsWith("6214") || cardNo.startsWith("6225")) return "招商银行";
  if (cardNo.startsWith("6222")) return "中国工商银行";
  if (cardNo.startsWith("6217") || cardNo.startsWith("6227")) return "中国建设银行";
  if (cardNo.startsWith("6228")) return "中国农业银行";
  if (cardNo.startsWith("6216")) return "中国银行";
  if (cardNo.startsWith("6210")) return "中国邮政储蓄银行";
  return "";
}

Page({
  _busy: false,

  data: {
    submitting: false,
    realName: "",
    bankName: "",
    bankCardNo: "",
    currentMasked: "",
    inlineError: "",
  },

  onShow() {
    this.loadExisting();
  },

  async loadExisting() {
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const user = data?.user || {};
      this.setData({
        realName: this.data.realName || user.realName || "",
        bankName: this.data.bankName || user.bankName || "",
        currentMasked: user.bankCardMasked || "",
      });
    } catch {
      // ignore
    }
  },

  onFieldInput(e: any) {
    const field = e.currentTarget?.dataset?.field;
    const val = String(e.detail?.value || "");
    if (field === "realName") {
      this.setData({ realName: val, inlineError: "" });
    } else if (field === "bankName") {
      this.setData({ bankName: val, inlineError: "" });
    } else if (field === "bankCardNo") {
      const digits = val.replace(/\s+/g, "");
      const guessed = !this.data.bankName ? guessBankByPrefix(digits) : "";
      this.setData({
        bankCardNo: digits,
        ...(guessed ? { bankName: guessed } : {}),
        inlineError: "",
      });
    }
  },

  async onSaveBankCard() {
    if (this._busy) return;
    const realName = this.data.realName.trim();
    const bankName = this.data.bankName.trim();
    const bankCardNo = this.data.bankCardNo.replace(/\s+/g, "");
    if (!realName) {
      this.setData({ inlineError: "请填写本人真实姓名。" });
      return;
    }
    if (!/^\d{12,19}$/.test(bankCardNo)) {
      this.setData({ inlineError: "请填写 12 到 19 位本人储蓄卡卡号（纯数字）。" });
      return;
    }
    if (!bankName) {
      this.setData({ inlineError: "请填写开户银行名称（如招商银行杭州分行）。" });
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
      wx.showToast({ title: "收款储蓄卡已保存", icon: "success" });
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
