import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  ensureWeaverLoggedIn,
  isWeaverLocalDev,
  uploadWeaverImage,
} from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

const STEP_ORDER = ["welcome", "region", "years", "daily_time", "portfolio"] as const;
type WizardStep = (typeof STEP_ORDER)[number];
type OnboardStep = "address" | "contract";

function maskPhoneShort(raw: string): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  if (digits.length !== 11) return digits || "未填写";
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

function buildAddrSummary(addr: {
  contactName?: string;
  contactPhone?: string;
  province?: string;
  city?: string;
  district?: string;
  detail?: string;
}): { addrFullText: string; addrSummaryLine: string } {
  const full = `${addr.province || ""}${addr.city || ""}${addr.district || ""}${addr.detail || ""}`.trim();
  const shortAddr = full.length > 20 ? `${full.slice(0, 20)}…` : full;
  const contact = addr.contactName
    ? `${addr.contactName} ${maskPhoneShort(addr.contactPhone || "")}`
    : maskPhoneShort(addr.contactPhone || "");
  return {
    addrFullText: full,
    addrSummaryLine: full ? `${contact} · ${shortAddr}` : "请补充收货地址和联系电话",
  };
}

Page({
  _busy: false,

  data: {
    submitting: false,
    isLocalDev: false,
    funnelStage: "apply_entry",
    wizardStep: "welcome" as WizardStep,
    stepNum: 1,
    stepTotal: STEP_ORDER.length,
    loggedIn: false,
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    ageConfirmed: true,
    crochetYears: "",
    dailyCapacityMin: 240,
    quizCorrectCount: 8,
    portfolioPhotoFileIds: [] as string[],
    examSampleCode: "EXAM-SAMPLE-NON-SALE-01",
    contractVersion: "v2026.11",
    contractAgreed: false,
    showFullContract: false,
    onboardStep: "contract" as OnboardStep,
    startedWithoutAddress: false,
    manualAddrMode: false,
    hasSavedAddress: false,
    addressId: "",
    contactName: "",
    contactPhone: "",
    addrDetail: "",
    addrFullText: "",
    addrSummaryLine: "请补充收货地址和联系电话",
    inlineError: "",
    yearOptions: [
      { value: "lt1", label: "不到 1 年" },
      { value: "1_3", label: "1 到 3 年" },
      { value: "3_7", label: "3 到 7 年" },
      { value: "gt7", label: "7 年以上" },
    ],
    timeOptions: [
      { min: 120, label: "每天 1 到 2 小时" },
      { min: 240, label: "每天 3 到 4 小时" },
      { min: 360, label: "每天半天以上" },
    ],
  },

  onNoop() {},

  onShow() {
    this.setData({ isLocalDev: isWeaverLocalDev() });
    this.syncStage();
  },

  async syncStage() {
    try {
      const res = await callWeaverCloud("weaver.dashboard");
      const user = res?.user || {};
      const stage = res?.funnel?.stage || user.funnelStage || "apply_entry";
      const addr = res?.defaultAddress || null;
      const hasAddr = Boolean(addr && addr.detail && addr.contactPhone);
      const contactName = addr?.contactName || user.realName || this.data.contactName || "";
      const contactPhone = addr?.contactPhone || user.phone || this.data.contactPhone || "";
      const province = addr?.province || this.data.province || "浙江省";
      const city = addr?.city || this.data.city || "杭州市";
      const district = addr?.district || this.data.district || "西湖区";
      const addrDetail = addr?.detail || this.data.addrDetail || "";
      const summary = buildAddrSummary({
        contactName,
        contactPhone,
        province,
        city,
        district,
        detail: addrDetail,
      });

      this.setData({
        loggedIn: true,
        funnelStage: stage,
        examSampleCode: res?.funnel?.examSampleCode || this.data.examSampleCode,
        hasSavedAddress: hasAddr,
        addressId: addr?._id || this.data.addressId,
        contactName,
        contactPhone,
        province,
        city,
        district,
        addrDetail,
        addrFullText: summary.addrFullText,
        addrSummaryLine: summary.addrSummaryLine,
        ...(stage === "pending_contract"
          ? {
              startedWithoutAddress: !hasAddr,
              onboardStep: hasAddr ? "contract" : "address",
            }
          : {}),
        inlineError: "",
      });
    } catch {
      this.setData({ loggedIn: false });
    }
  },

  goStep(step: WizardStep) {
    const idx = STEP_ORDER.indexOf(step);
    this.setData({
      wizardStep: step,
      stepNum: idx >= 0 ? idx + 1 : 1,
      inlineError: "",
    });
  },

  onBackStep() {
    const idx = STEP_ORDER.indexOf(this.data.wizardStep as WizardStep);
    if (idx > 0) {
      this.goStep(STEP_ORDER[idx - 1]!);
    }
  },

  async onGetPhoneNumber(e: any) {
    if (this._busy) return;
    const code = e?.detail?.code;
    if (!code) {
      this.setData({ inlineError: "需要验证微信手机号才能继续报名，请重试。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await callWeaverCloud("auth.login", { phoneCode: code });
      this.setData({ loggedIn: true, ageConfirmed: true });
      await this.syncStage();
      if (this.data.funnelStage === "apply_entry" || this.data.funnelStage === "none") {
        this.goStep("region");
      }
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "登录失败，请稍后重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onQuickStart() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      if (!this.data.loggedIn && this.data.isLocalDev) {
        await ensureWeaverLoggedIn("13900008888", "本地测试报名");
        this.setData({ loggedIn: true });
        await this.syncStage();
      }
      this.setData({ ageConfirmed: true });
      if (this.data.funnelStage === "apply_entry" || this.data.funnelStage === "none") {
        this.goStep("region");
      }
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "请先完成微信一键登录。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onRegionChange(e: any) {
    const val = e.detail.value || [];
    this.setData({
      province: val[0] || "浙江省",
      city: val[1] || "杭州市",
      district: val[2] || this.data.district,
      inlineError: "",
    });
  },

  onNextAfterRegion() {
    if (!this.data.province || !this.data.city) {
      this.setData({ inlineError: "请先选择你所在的省和市。" });
      return;
    }
    this.goStep("years");
  },

  onSelectYears(e: any) {
    const val = String(e.currentTarget?.dataset?.val || "");
    this.setData({ crochetYears: val, inlineError: "" });
    this.goStep("daily_time");
  },

  onSelectDailyTime(e: any) {
    const min = Number(e.currentTarget?.dataset?.min || 240);
    this.setData({ dailyCapacityMin: min, inlineError: "" });
    this.goStep("portfolio");
  },

  async onUploadPortfolio() {
    if (this._busy) return;
    this.setData({ inlineError: "" });
    try {
      const media = await wx.chooseMedia({ count: 3, mediaType: ["image"], sizeType: ["compressed"] });
      const files = media?.tempFiles || [];
      if (!files.length) return;
      this._busy = true;
      this.setData({ submitting: true });
      const uploaded: string[] = [...this.data.portfolioPhotoFileIds];
      for (const f of files) {
        const cloudPath = `funnel-portfolio/${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`;
        const fileID = await uploadWeaverImage(f.tempFilePath, cloudPath);
        uploaded.push(fileID);
      }
      this.setData({ portfolioPhotoFileIds: uploaded.slice(-3) });
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "上传照片失败，请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onClearPortfolio() {
    this.setData({ portfolioPhotoFileIds: [], inlineError: "" });
  },

  async onSubmitStep1() {
    if (this._busy) return;
    if (this.data.portfolioPhotoFileIds.length < 3) {
      this.setData({ inlineError: `还需要再传 ${3 - this.data.portfolioPhotoFileIds.length} 张钩织作品照（共需 3 张）。` });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.funnelStep1", {
        province: this.data.province,
        city: this.data.city,
        ageConfirmed: true,
        quizCorrectCount: this.data.quizCorrectCount,
        portfolioPhotoFileIds: this.data.portfolioPhotoFileIds,
      });
      if (!res?.passedQuizAndRegion && res?.reason) {
        this.setData({ inlineError: res.reason });
      } else {
        wx.showToast({ title: "作品已收到", icon: "success" });
      }
      await this.syncStage();
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "提交失败，已保留照片请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onUnlockExamSample() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const res = await callWeaverCloud("weaver.unlockExamSample", {});
      this.setData({
        funnelStage: res.stage,
        examSampleCode: res.examSampleCode || "EXAM-SAMPLE-NON-SALE-01",
      });
      wx.showToast({ title: "试钩图解已打开", icon: "success" });
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "暂时还不能进入试钩，请等待查看完成。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  /* ===== 考核通过后开工引导（沿用寄样地址时仅 1 屏确认约定；村镇自寄未留地址时自动补 1 步） ===== */
  onBackOnboard() {
    this.setData({ inlineError: "" });
    if (this.data.onboardStep === "address") {
      if (this.data.manualAddrMode) {
        this.setData({ manualAddrMode: false });
        return;
      }
      if (this.data.hasSavedAddress) {
        this.setData({ onboardStep: "contract" });
      }
      return;
    }
    if (this.data.onboardStep === "contract" && this.data.startedWithoutAddress) {
      this.setData({ onboardStep: "address", manualAddrMode: false });
    }
  },

  onOpenManualAddr() {
    this.setData({ manualAddrMode: true, inlineError: "" });
  },

  onEditOnboardAddr() {
    this.setData({ onboardStep: "address", manualAddrMode: false, inlineError: "" });
  },

  onOnboardFieldInput(e: any) {
    const field = e.currentTarget?.dataset?.field;
    const val = String(e.detail?.value || "");
    if (field === "contactName") this.setData({ contactName: val, inlineError: "" });
    else if (field === "contactPhone") this.setData({ contactPhone: val.replace(/\D+/g, "").slice(0, 11), inlineError: "" });
    else if (field === "addrDetail") this.setData({ addrDetail: val, inlineError: "" });
  },

  async onChooseWeChatAddressForOnboard() {
    if (this._busy) return;
    if (!wx.chooseAddress) {
      this.setData({ manualAddrMode: true, inlineError: "当前环境暂不支持微信地址簿，请在下方手动填写。" });
      return;
    }
    this.setData({ inlineError: "" });
    try {
      const chosen: any = await new Promise((resolve, reject) => {
        wx.chooseAddress({ success: resolve, fail: reject });
      });
      this.setData({
        contactName: String(chosen.userName || "").trim(),
        contactPhone: String(chosen.telNumber || "").replace(/\D+/g, "").slice(0, 11),
        province: String(chosen.provinceName || this.data.province).trim(),
        city: String(chosen.cityName || this.data.city).trim(),
        district: String(chosen.countyName || this.data.district).trim(),
        addrDetail: String(chosen.detailInfo || "").trim(),
      });
      await this.onSaveOnboardAddress();
    } catch {
      // User cancelled picker
    }
  },

  async onSaveOnboardAddress() {
    if (this._busy) return;
    const contactName = this.data.contactName.trim();
    const contactPhone = this.data.contactPhone.replace(/\D+/g, "");
    const detail = this.data.addrDetail.trim();
    if (contactName.length < 2) {
      this.setData({ inlineError: "请填写收件人姓名（至少 2 个字）" });
      return;
    }
    if (!/^1\d{10}$/.test(contactPhone)) {
      this.setData({ inlineError: "请填写 11 位常用手机号" });
      return;
    }
    if (detail.length < 4) {
      this.setData({ inlineError: "请填写街道、小区和门牌号" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const saved = await callWeaverCloud("weaver.saveAddress", {
        ...(this.data.addressId ? { addressId: this.data.addressId } : {}),
        contactName,
        contactPhone,
        province: this.data.province,
        city: this.data.city,
        district: this.data.district,
        detail,
        isDefault: true,
      });
      const summary = buildAddrSummary({
        contactName,
        contactPhone,
        province: this.data.province,
        city: this.data.city,
        district: this.data.district,
        detail,
      });
      this.setData({
        addressId: saved._id || this.data.addressId,
        hasSavedAddress: true,
        manualAddrMode: false,
        addrFullText: summary.addrFullText,
        addrSummaryLine: summary.addrSummaryLine,
        onboardStep: "contract",
      });
      wx.showToast({ title: "地址已保存", icon: "success" });
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "地址保存失败，请检查后重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onToggleContractAgree() {
    this.setData({ contractAgreed: !this.data.contractAgreed, inlineError: "" });
  },

  onOpenFullContract() {
    this.setData({ showFullContract: true });
  },

  onCloseFullContract() {
    this.setData({ showFullContract: false });
  },

  async onTapSignContract() {
    if (!this.data.hasSavedAddress) {
      this.setData({ onboardStep: "address", inlineError: "请先确认新手包收货地址和联系电话" });
      return;
    }
    if (!this.data.contractAgreed) {
      this.setData({ inlineError: "请先勾选同意以上接单约定" });
      return;
    }
    await this.onSignContract();
  },

  async onSignContract() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.signContract", {
        contractVersion: this.data.contractVersion,
        dailyCapacityMin: this.data.dailyCapacityMin,
      });
      this.setData({ funnelStage: res.funnelStage || "approved" });
      wx.showToast({ title: "开通成功，可以接单啦", icon: "success" });
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "确认失败，请稍后重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onGoWorkbench() {
    wx.switchTab({ url: "/pages/workbench/index" });
  },

  onOpenBankCard() {
    wx.navigateTo({ url: "/pages/bank-card/index" });
  },
});
