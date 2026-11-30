import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  isWeaverLocalDev,
  uploadWeaverImage,
} from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

type SubmitStep = "front" | "side" | "seal" | "ship";

Page({
  _busy: false,

  data: {
    submitting: false,
    isLocalDev: false,
    packageId: "",
    status: "making", // 'making' | 'awaiting_seal'
    reviewMode: "required", // 'required' | 'sampled' | 'skip'
    step: "front" as SubmitStep,
    frontOnScaleCard: "",
    sidePlumpness: "",
    bagStickerCode: "",
    sealedPhotoFileId: "",
    pickupWindow: "今天 16:00-18:00",
    shipWay: "pickup" as "pickup" | "self",
    selfDropoffTrackingNo: "",
    inlineError: "",
    windowOptions: [
      "今天 14:00-16:00",
      "今天 16:00-18:00",
      "明天 09:00-11:00",
      "明天 14:00-16:00",
    ],
  },

  onLoad(query: Record<string, string>) {
    const status = query.status || "making";
    const reviewMode = query.reviewMode || "required";
    this.setData({
      isLocalDev: isWeaverLocalDev(),
      packageId: query.packageId || "",
      status,
      reviewMode,
      step: status === "awaiting_seal" ? "seal" : "front",
      inlineError: "",
    });
  },

  onPrevStep() {
    const { step, status } = this.data;
    this.setData({ inlineError: "" });
    if (step === "side") this.setData({ step: "front" });
    else if (step === "seal" && status === "making") this.setData({ step: "side" });
    else if (step === "ship") this.setData({ step: "seal" });
    else wx.navigateBack();
  },

  async chooseAndUpload(slotKey: string) {
    if (this._busy) return;
    this.setData({ inlineError: "" });
    try {
      const media = await wx.chooseMedia({ count: 1, mediaType: ["image"], sizeType: ["compressed"] });
      const tempPath = media?.tempFiles?.[0]?.tempFilePath;
      if (!tempPath) return;
      this._busy = true;
      this.setData({ submitting: true });
      const cloudPath = `weaver-qc/${this.data.packageId}/${slotKey}-${Date.now()}.jpg`;
      const fileID = await uploadWeaverImage(tempPath, cloudPath);
      this.setData({ [slotKey]: fileID });
      // 点选拍照直进下一屏
      if (slotKey === "frontOnScaleCard") {
        this.setData({ step: "side" });
      }
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "上传照片失败，请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onPickPhoto(e: any) {
    const slot = e.currentTarget.dataset.slot;
    this.chooseAndUpload(slot);
  },

  onNextFromFront() {
    if (!this.data.frontOnScaleCard) {
      this.setData({ inlineError: "请先拍一张正面成品照。" });
      return;
    }
    this.setData({ step: "side", inlineError: "" });
  },

  onNextToSealFromSide() {
    if (!this.data.frontOnScaleCard || !this.data.sidePlumpness) {
      this.setData({ inlineError: "请拍齐正面和侧面两张成品照。" });
      return;
    }
    this.setData({ step: "seal", inlineError: "" });
  },

  onScanBagQr() {
    this.setData({ inlineError: "" });
    wx.scanCode({
      onlyFromCamera: true,
      success: (res: any) => {
        this.setData({ bagStickerCode: String(res.result || "").trim() });
      },
      fail: () => {
        if (this.data.isLocalDev) {
          this.setData({ inlineError: "电脑调试模式可直接点下方演示贴码或手动输入。" });
        }
      },
    });
  },

  onInputBagCode(e: any) {
    this.setData({ bagStickerCode: String(e.detail?.value || "").trim(), inlineError: "" });
  },

  onUseDemoBagCode(e: any) {
    const code = String(e.currentTarget?.dataset?.code || "BAG-DEV-001");
    this.setData({ bagStickerCode: code, inlineError: "" });
  },

  onNextToShip() {
    if (!this.data.bagStickerCode) {
      this.setData({ inlineError: "请先扫一扫或输入每袋贴码编号。" });
      return;
    }
    if (!this.data.sealedPhotoFileId) {
      this.setData({ inlineError: "请拍一张贴好封条的装袋照。" });
      return;
    }
    this.setData({ step: "ship", inlineError: "" });
  },

  onSelectShipWay(e: any) {
    const way = e.currentTarget?.dataset?.way;
    if (way === "pickup" || way === "self") {
      this.setData({ shipWay: way, inlineError: "" });
    }
  },

  onSelectWindow(e: any) {
    const win = String(e.currentTarget?.dataset?.win || "");
    if (win) this.setData({ pickupWindow: win, inlineError: "" });
  },

  onInputTracking(e: any) {
    this.setData({ selfDropoffTrackingNo: String(e.detail?.value || "").trim(), inlineError: "" });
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
      shipWay,
      selfDropoffTrackingNo,
    } = this.data;

    if (!frontOnScaleCard || !sidePlumpness) {
      this.setData({ inlineError: "请补齐正面与侧面 2 张成品照。" });
      return;
    }
    if (reviewMode === "skip" && (!bagStickerCode || !sealedPhotoFileId)) {
      this.setData({ inlineError: "请先完成扫每袋贴码并拍封条照。" });
      return;
    }
    if (reviewMode === "skip" && shipWay === "self" && !selfDropoffTrackingNo) {
      this.setData({ inlineError: "选择自己去驿站寄时，请填写寄出的快递单号。" });
      return;
    }

    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.submitFinishedWork", {
        packageId,
        photoSlots: { frontOnScaleCard, sidePlumpness },
        bagStickerCode: reviewMode === "skip" ? bagStickerCode : undefined,
        sealedPhotoFileId: reviewMode === "skip" ? sealedPhotoFileId : undefined,
        pickupWindow,
        selfDropoffTrackingNo:
          reviewMode === "skip" && shipWay === "self" && selfDropoffTrackingNo
            ? selfDropoffTrackingNo
            : undefined,
      });
      wx.showToast({
        title: reviewMode === "skip" ? "已预约快递上门" : "照片已提交，等待查看",
        icon: "success",
      });
      setTimeout(() => wx.navigateBack(), 900);
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "提交失败，已保留照片请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onSealPostApproval() {
    if (this._busy) return;
    const { packageId, bagStickerCode, sealedPhotoFileId, pickupWindow, shipWay, selfDropoffTrackingNo } = this.data;
    if (!bagStickerCode || !sealedPhotoFileId) {
      this.setData({ inlineError: "请扫每袋贴码并拍一张封条装袋照。" });
      return;
    }
    if (shipWay === "self" && !selfDropoffTrackingNo) {
      this.setData({ inlineError: "选择自己去驿站寄时，请填写寄出的快递单号。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.sealAndSubmit", {
        packageId,
        bagStickerCode,
        sealedPhotoFileId,
        pickupWindow,
        selfDropoffTrackingNo: shipWay === "self" && selfDropoffTrackingNo ? selfDropoffTrackingNo : undefined,
      });
      wx.showToast({ title: shipWay === "self" ? "单号已提交" : "已预约上门取件", icon: "success" });
      setTimeout(() => wx.navigateBack(), 900);
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "提交失败，请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onConfirmShipStep() {
    if (this.data.status === "making" && this.data.reviewMode === "skip") {
      await this.onSubmitBareWorkOrMerged();
    } else {
      await this.onSealPostApproval();
    }
  },
});
