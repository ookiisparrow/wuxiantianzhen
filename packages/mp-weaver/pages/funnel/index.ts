import { callWeaverCloud, uploadWeaverImage } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

  data: {
    submitting: false,
    funnelStage: "apply_entry",
    province: "浙江省",
    city: "杭州市",
    ageConfirmed: true,
    quizCorrectCount: 8,
    portfolioPhotoFileIds: [] as string[],
    examSampleCode: "EXAM-SAMPLE-NON-SALE-01",
    contractVersion: "v2026.11",
  },

  onShow() {
    this.syncStage();
  },

  async syncStage() {
    try {
      const res = await callWeaverCloud("weaver.dashboard");
      if (res?.user?.funnelStage) {
        this.setData({ funnelStage: res.user.funnelStage });
      }
    } catch {
      // ignore before login
    }
  },

  onRegionChange(e: any) {
    const val = e.detail.value || [];
    this.setData({
      province: val[0] || "浙江省",
      city: val[1] || "杭州市",
    });
  },

  async onUploadPortfolio() {
    const media = await wx.chooseMedia({ count: 3, mediaType: ["image"], sizeType: ["compressed"] });
    const files = media?.tempFiles || [];
    const uploaded: string[] = [];
    for (const f of files) {
      const cloudPath = `funnel-portfolio/${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`;
      const fileID = await uploadWeaverImage(f.tempFilePath, cloudPath);
      uploaded.push(fileID);
    }
    this.setData({ portfolioPhotoFileIds: uploaded });
  },

  async onSubmitStep1() {
    if (this._busy) return;
    if (this.data.portfolioPhotoFileIds.length < 3) {
      wx.showToast({ title: "请上传至少 3 张历史钩织作品照", icon: "none" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const res = await callWeaverCloud("weaver.funnelStep1", {
        province: this.data.province,
        city: this.data.city,
        ageConfirmed: this.data.ageConfirmed,
        quizCorrectCount: this.data.quizCorrectCount,
        portfolioPhotoFileIds: this.data.portfolioPhotoFileIds,
      });
      wx.showToast({
        title: res.passedQuizAndRegion ? "初筛提交成功！" : res.reason || "暂未通过",
        icon: "none",
      });
      await this.syncStage();
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onUnlockExamSample() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const res = await callWeaverCloud("weaver.unlockExamSample", {});
      this.setData({
        funnelStage: res.stage,
        examSampleCode: res.examSampleCode || "EXAM-SAMPLE-NON-SALE-01",
      });
      wx.showToast({ title: "已解锁非售卖考级小样", icon: "success" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onSignContract() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const res = await callWeaverCloud("weaver.signContract", {
        contractVersion: this.data.contractVersion,
      });
      this.setData({ funnelStage: res.funnelStage || "approved" });
      wx.showToast({ title: "已签约开通接单", icon: "success" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
