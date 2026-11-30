import {
  callWeaverCloud,
  ensureWeaverLoggedIn,
  isWeaverLocalDev,
  uploadWeaverImage,
} from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

const STEP_ORDER = ["welcome", "age", "region", "years", "daily_time", "portfolio"] as const;
type WizardStep = (typeof STEP_ORDER)[number];

Page({
  _busy: false,

  data: {
    submitting: false,
    isLocalDev: false,
    funnelStage: "apply_entry",
    wizardStep: "welcome" as WizardStep,
    stepNum: 1,
    stepTotal: 6,
    loggedIn: false,
    province: "浙江省",
    city: "杭州市",
    ageConfirmed: false,
    crochetYears: "",
    dailyCapacityMin: 240,
    quizCorrectCount: 8,
    portfolioPhotoFileIds: [] as string[],
    examSampleCode: "EXAM-SAMPLE-NON-SALE-01",
    contractVersion: "v2026.11",
    contractAgreed: false,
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

  onShow() {
    this.setData({ isLocalDev: isWeaverLocalDev() });
    this.syncStage();
  },

  async syncStage() {
    try {
      const res = await callWeaverCloud("weaver.dashboard");
      const stage = res?.funnel?.stage || res?.user?.funnelStage || "apply_entry";
      this.setData({
        loggedIn: true,
        funnelStage: stage,
        examSampleCode: res?.funnel?.examSampleCode || this.data.examSampleCode,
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
      this.setData({ loggedIn: true });
      await this.syncStage();
      if (this.data.funnelStage === "apply_entry" || this.data.funnelStage === "none") {
        this.goStep("age");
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
      if (this.data.funnelStage === "apply_entry" || this.data.funnelStage === "none") {
        this.goStep("age");
      }
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "请先完成微信一键登录。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onConfirmAge() {
    this.setData({ ageConfirmed: true, inlineError: "" });
    this.goStep("region");
  },

  onRegionChange(e: any) {
    const val = e.detail.value || [];
    this.setData({
      province: val[0] || "浙江省",
      city: val[1] || "杭州市",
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
      const res = await callWeaverCloud("weaver.funnelStep1", {
        province: this.data.province,
        city: this.data.city,
        ageConfirmed: this.data.ageConfirmed || true,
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

  onToggleContractAgree() {
    this.setData({ contractAgreed: !this.data.contractAgreed, inlineError: "" });
  },

  async onSignContract() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const res = await callWeaverCloud("weaver.signContract", {
        contractVersion: this.data.contractVersion,
        dailyCapacityMin: this.data.dailyCapacityMin,
      });
      this.setData({ funnelStage: res.funnelStage || "approved" });
      wx.showToast({ title: "已开通，可以开始接单", icon: "success" });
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
});
