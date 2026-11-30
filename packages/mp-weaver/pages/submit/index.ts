import { accumulateWeaverSubscribeQuota, callWeaverCloud, isWeaverLocalDev, uploadWeaverImage } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

  data: {
    submitting: false,
    isLocalDev: false,
    packageId: "",
    status: "making", // 'making' | 'awaiting_seal'
    reviewMode: "required", // 'required' | 'sampled' | 'skip'
    frontOnScaleCard: "",
    sidePlumpness: "",
    bagStickerCode: "",
    sealedPhotoFileId: "",
    pickupWindow: "今日 16:00-18:00",
    selfDropoffTrackingNo: "",
  },

  onLoad(query: Record<string, string>) {
    this.setData({
      isLocalDev: isWeaverLocalDev(),
      packageId: query.packageId || "",
      status: query.status || "making",
      reviewMode: query.reviewMode || "required",
    });
  },

  async chooseAndUpload(slotKey: string) {
    const media = await wx.chooseMedia({ count: 1, mediaType: ["image"], sizeType: ["compressed"] });
    const tempPath = media?.tempFiles?.[0]?.tempFilePath;
    if (!tempPath) return;

    const cloudPath = `weaver-qc/${this.data.packageId}/${slotKey}-${Date.now()}.jpg`;
    const fileID = await uploadWeaverImage(tempPath, cloudPath);
    this.setData({ [slotKey]: fileID });
  },

  onPickPhoto(e: any) {
    const slot = e.currentTarget.dataset.slot;
    this.chooseAndUpload(slot);
  },

  onScanBagQr() {
    wx.scanCode({
      onlyFromCamera: true,
      success: (res: any) => {
        this.setData({ bagStickerCode: res.result || "" });
      },
      fail: () => {
        if (this.data.isLocalDev) {
          wx.showToast({ title: "电脑模拟器可直接输入或点用演示袋码", icon: "none" });
        }
      },
    });
  },

  onInputBagCode(e: any) {
    this.setData({ bagStickerCode: String(e.detail?.value || "").trim() });
  },

  onUseDemoBagCode(e: any) {
    const code = String(e.currentTarget?.dataset?.code || "BAG-DEV-001");
    this.setData({ bagStickerCode: code });
    wx.showToast({ title: `已填入 ${code}`, icon: "none" });
  },

  onInputTracking(e: any) {
    this.setData({ selfDropoffTrackingNo: e.detail.value || "" });
  },

  async onSubmitBareWorkOrMerged() {
    if (this._busy) return;
    const {
      packageId,
      reviewMode,
      frontOnScaleCard,
      sidePlumpness,
      bagStickerCode,
      sealedPhotoFileId,
      pickupWindow,
      selfDropoffTrackingNo,
    } = this.data;

    if (!frontOnScaleCard || !sidePlumpness) {
      wx.showToast({ title: "请补齐正面与侧面 2 张成品照片", icon: "none" });
      return;
    }
    if (reviewMode === "skip" && (!bagStickerCode || !sealedPhotoFileId)) {
      wx.showToast({ title: "免审直发单请同时扫袋码并拍封口照", icon: "none" });
      return;
    }

    this._busy = true;
    this.setData({ submitting: true });
    try {
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.submitFinishedWork", {
        packageId,
        photoSlots: { frontOnScaleCard, sidePlumpness },
        bagStickerCode: reviewMode === "skip" ? bagStickerCode : undefined,
        sealedPhotoFileId: reviewMode === "skip" ? sealedPhotoFileId : undefined,
        pickupWindow,
        selfDropoffTrackingNo: reviewMode === "skip" && selfDropoffTrackingNo ? selfDropoffTrackingNo : undefined,
      });
      wx.showToast({
        title: reviewMode === "skip" ? "免审封袋直通待发！" : "已送审（2h极速通道）",
        icon: "success",
      });
      setTimeout(() => wx.navigateBack(), 900);
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onSealPostApproval() {
    if (this._busy) return;
    const { packageId, bagStickerCode, sealedPhotoFileId, pickupWindow, selfDropoffTrackingNo } = this.data;
    if (!bagStickerCode || !sealedPhotoFileId) {
      wx.showToast({ title: "请扫八边封袋唯一码并上传封签照", icon: "none" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.sealAndSubmit", {
        packageId,
        bagStickerCode,
        sealedPhotoFileId,
        pickupWindow,
        selfDropoffTrackingNo: selfDropoffTrackingNo || undefined,
      });
      wx.showToast({ title: "已进入待发货队列", icon: "success" });
      setTimeout(() => wx.navigateBack(), 900);
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
