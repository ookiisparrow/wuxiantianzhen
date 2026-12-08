import { callWeaverCloud, fetchWeaverDashboard, fenToYuanText } from "../../utils/cloud";
import { clearDelayedNav, nextReqSeq, runBusy, scheduleDelayedNav, type TimerHandle } from "../../utils/pageKit";

const BANK_CARD_REGEX = /^\d{16,19}$/;
const normalizeCardNo = (raw: string): string => String(raw || "").replace(/[\s-]+/g, "");

const BANK_TO_BINS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["交通银行", ["622260", "622261", "622262", "621335"]],
  ["招商银行", ["621483", "621485", "621486", "622588", "622580", "622609"]],
  ["中国工商银行", ["622202", "622208", "621226", "621225", "621721"]],
  ["中国建设银行", ["621700", "622700", "623668"]],
  ["中国农业银行", ["622848", "622845", "622846", "622849", "621282"]],
  ["中国银行", ["621661", "621660", "621785", "621786"]],
  ["中国邮政储蓄银行", ["621799", "621798", "622150", "622151", "621098", "621096"]],
  ["浦发银行", ["622521", "622522", "622523", "621792"]],
  ["兴业银行", ["622908", "622909", "621691"]],
  ["中国民生银行", ["622666", "621492", "622622"]],
  ["中信银行", ["622689", "621771", "622690"]],
  ["中国光大银行", ["622660", "622662", "621495"]],
  ["平安银行", ["622155", "622156", "623058"]],
  ["广发银行", ["622568", "621462"]],
  ["华夏银行", ["622630", "622631", "623020"]],
  ["浙江农信", ["622325", "621418", "623052"]],
  ["江苏农商银行", ["621775", "622892", "622982"]],
  ["杭州银行", ["622877", "622878", "621390"]],
  ["宁波银行", ["621279", "622284", "621439"]],
  ["江苏银行", ["622897", "621286"]],
  ["上海银行", ["622291", "622292", "621420"]],
  ["南京银行", ["622858", "621422"]],
  ["徽商银行", ["622991", "622992"]],
  ["农村信用社", ["623090", "621528", "622319"]],
];

const BIN6_BANK_MAP: Record<string, string> = {};
for (const [bank, bins] of BANK_TO_BINS) for (const bin of bins) BIN6_BANK_MAP[bin] = bank;

const BIN4_BANK_MAP: Record<string, readonly [string, string?]> = {
  "6214": ["招商银行"],
  "6225": ["招商银行"],
  "6222": ["中国工商银行"],
  "6212": ["中国工商银行"],
  "6217": ["中国建设银行"],
  "6227": ["中国建设银行"],
  "6228": ["中国农业银行"],
  "6216": ["中国银行"],
  "6221": ["中国邮政储蓄银行", "卡"],
  "6210": ["中国邮政储蓄银行", "卡"],
};

function guessBankByPrefix(cardNo: string): { bankName: string; hint: string } {
  const s = normalizeCardNo(cardNo);
  if (s.length < 4) return { bankName: "", hint: "" };
  const bin6 = s.length >= 6 ? BIN6_BANK_MAP[s.slice(0, 6)] : undefined;
  if (bin6) return { bankName: bin6, hint: `已识别：${bin6}储蓄卡` };
  const bin4 = BIN4_BANK_MAP[s.slice(0, 4)];
  if (bin4) return { bankName: bin4[0], hint: `已识别：${bin4[0]}${bin4[1] || "储蓄卡"}` };
  return s.length >= 16 ? { bankName: "银联储蓄卡", hint: "请核对或填写下方开户银行名称" } : { bankName: "", hint: "" };
}

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _bankNameEdited: false,
  _navTimer: null as TimerHandle,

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

  onLoad() { this._unloaded = false; },
  onShow() {
    this._unloaded = false;
    void this.loadBankContext({ useCache: true });
  },

  onUnload() {
    this._unloaded = true;
    clearDelayedNav(this);
  },

  async loadBankContext(opts: { useCache?: boolean } = {}) {
    const isStale = nextReqSeq(this);
    try {
      const data = await fetchWeaverDashboard({ useCache: Boolean(opts.useCache), silent: true });
      if (isStale()) return;
      const user = data?.user;
      const payableFen = Number(data?.account?.payableBalanceFen || 0);
      const realName = this.data.realName || user?.realName || data?.defaultAddress?.contactName || "";
      const suggestedBank = this.data.bankName || user?.bankName || "";
      this.setData({
        realName,
        ...(suggestedBank && !this.data.bankName ? { bankName: suggestedBank } : {}),
        payableFen,
        payableYuan: fenToYuanText(payableFen),
        existingCardMasked: user?.bankCardMasked || "",
        ready: realName.trim().length >= 2 && BANK_CARD_REGEX.test(this.data.bankCardNo),
      });
    } catch {}
  },

  onFieldInput(e: any) {
    const field = String(e.currentTarget?.dataset?.field || "");
    const val = String(e.detail?.value || "");
    const patch: Record<string, any> = {};
    let { realName, bankCardNo } = this.data;
    if (field === "realName") {
      realName = val;
      patch.realName = val;
    } else if (field === "bankCardNo") {
      bankCardNo = normalizeCardNo(val);
      patch.bankCardNo = bankCardNo;
      const g = guessBankByPrefix(bankCardNo);
      if ((!this._bankNameEdited || !this.data.bankName.trim()) && g.bankName !== this.data.bankName && (g.bankName || !this._bankNameEdited)) {
        patch.bankName = g.bankName;
      }
      if (g.hint !== this.data.bankHint) patch.bankHint = g.hint;
    } else if (field === "bankName") {
      this._bankNameEdited = val.trim().length > 0;
      patch.bankName = val;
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
    const bankCardNo = normalizeCardNo(this.data.bankCardNo);
    const bankName = this.data.bankName.trim() || guessBankByPrefix(bankCardNo).bankName || "银联储蓄卡";
    if (realName.length < 2) return this.setData({ inlineError: "请填写持卡人本人的真实姓名" });
    if (!BANK_CARD_REGEX.test(bankCardNo)) return this.setData({ inlineError: "请填写完整的储蓄卡卡号（16 到 19 位数字）" });
    await runBusy(this, async () => {
      await callWeaverCloud("weaver.saveBankCard", { realName, bankName, bankCardNo });
      if (this._unloaded) return;
      wx?.showToast?.({ title: "收款银行卡已保存", icon: "success" });
      if (typeof wx.navigateBack === "function") scheduleDelayedNav(this, () => wx.navigateBack!(), 600);
    }, { fallbackErr: "保存失败，请核对卡号后重试。" });
  },
});
