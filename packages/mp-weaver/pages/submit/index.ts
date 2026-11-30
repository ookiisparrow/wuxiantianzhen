import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  isWeaverLocalDev,
  uploadWeaverImage,
} from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

type SubmitStep = "front" | "side" | "photo_wait" | "seal" | "pickup" | "self_ship" | "done";

const STEP_TITLES: Record<SubmitStep, string> = {
  front: "交成品照",
  side: "交成品照",
  photo_wait: "看照片结果",
  seal: "装袋并扫码",
  pickup: "预约上门取件",
  self_ship: "自己去寄",
  done: "已安排寄出",
};

Page({
  _busy: false,

  data: {
    submitting: false,
    isLocalDev: false,
    packageId: "",
    status: "making",
    reviewMode: "required",
    step: "front" as SubmitStep,
    photoState: "waiting" as "waiting" | "approved" | "rejected",
    subscribed: false,
    usePaperFallback: false,
    showManualBag: false,
    bagRefillRequested: false,
    manualTrackingOpen: false,
    codeCopied: false,
    weaverShortCode: "609205",
    pickupAddrText: "浙江省嘉兴市南湖区南湖大道 188 号",
    destArea: "江苏省苏州市",
    nextOrderTitle: "",
    frontOnScaleCard: "",
    sidePlumpness: "",
    bagStickerCode: "",
    sealedPhotoFileId: "",
    pickupWindow: "今天 14:00-16:00",
    shipWay: "pickup" as "pickup" | "self",
    selfDropoffTrackingNo: "",
    inlineError: "",
    windowOptions: [
      "今天 14:00-16:00",
      "明天 09:00-11:00",
      "明天 14:00-16:00",
    ],
  },

  onLoad(query: Record<string, string>) {
    const status = query.status || "making";
    const reviewMode = query.reviewMode || "required";
    const requestedStep = query.step as SubmitStep | undefined;
    const defaultStep: SubmitStep =
      requestedStep && STEP_TITLES[requestedStep]
        ? requestedStep
        : status === "awaiting_seal"
          ? "seal"
          : status === "photo_review"
            ? "photo_wait"
            : status === "ready_to_ship"
              ? "done"
              : "front";
    this.setData({
      isLocalDev: isWeaverLocalDev(),
      packageId: query.packageId || "",
      status,
      reviewMode,
      step: defaultStep,
      inlineError: "",
    });
    this.syncTitle(defaultStep);
    this.hydrateContext();
  },

  syncTitle(step: SubmitStep) {
    if (wx?.setNavigationBarTitle) {
      wx.setNavigationBarTitle({ title: STEP_TITLES[step] || "交成品照" });
    }
  },

  setStep(step: SubmitStep) {
    this.setData({ step, inlineError: "" });
    this.syncTitle(step);
  },

  async hydrateContext() {
    try {
      const data = await callWeaverCloud("weaver.dashboard");
      const user = data.user || {};
      const addr = data.defaultAddress || null;
      const pkgs: any[] = data.packages || [];
      const curPkg = pkgs.find((p) => p._id === this.data.packageId);
      const nextMaking = pkgs.find((p) => p._id !== this.data.packageId && p.status === "making");
      const nextTitle = nextMaking?.itemsSnapshot?.[0]?.skuName || "";
      const rawNo = String(user.weaverNo || "609205").replace(/\D+/g, "");
      this.setData({
        weaverShortCode: rawNo ? rawNo.padStart(6, "6").slice(-6) : "609205",
        pickupAddrText: addr
          ? `${addr.province || ""}${addr.city || ""}${addr.district || ""}${addr.detail || ""}`
          : this.data.pickupAddrText,
        nextOrderTitle: nextTitle,
        ...(curPkg?.status === "awaiting_seal" && this.data.step === "photo_wait"
          ? { photoState: "approved" as const }
          : {}),
      });
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code !== "UNAUTHORIZED" && code !== "FORBIDDEN") {
        this.setData({ inlineError: err?.message || "暂时无法同步订单状态，请稍后重试。" });
      }
    }
  },

  onTogglePaperFallback() {
    this.setData({ usePaperFallback: !this.data.usePaperFallback });
  },

  onToggleManualBag() {
    this.setData({ showManualBag: !this.data.showManualBag });
  },

  onRequestBagRefill() {
    this.setData({ bagRefillRequested: true });
    wx.showToast({ title: "已登记免费补领包装袋", icon: "none" });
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
      if (slotKey === "frontOnScaleCard") {
        this.setStep("side");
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
    this.setStep("side");
  },

  onNextToSealFromSide() {
    if (!this.data.frontOnScaleCard || !this.data.sidePlumpness) {
      this.setData({ inlineError: "请拍齐正面和侧面两张成品照。" });
      return;
    }
    this.setStep("seal");
  },

  onGoSealStep() {
    this.setStep("seal");
  },

  onRetakeSide() {
    this.setData({ sidePlumpness: "" });
    this.setStep("side");
  },

  async onSubscribeRemind() {
    const subscribed = await accumulateWeaverSubscribeQuota({ force: true });
    if (subscribed) {
      this.setData({ subscribed: true });
      wx.showToast({ title: "已开启消息提醒", icon: "success" });
    }
  },

  async onRefreshPhotoStatus() {
    this.setData({ submitting: true });
    try {
      await this.hydrateContext();
      wx.showToast({ title: "已刷新最新结果", icon: "none" });
    } finally {
      this.setData({ submitting: false });
    }
  },

  onBackToWorkTab() {
    wx.switchTab({ url: "/pages/work/index" });
  },

  onScanBagQr() {
    this.setData({ inlineError: "" });
    wx.scanCode({
      onlyFromCamera: true,
      success: (res: any) => {
        this.setData({ bagStickerCode: String(res.result || "").trim() });
      },
      fail: () => {
        this.setData({ showManualBag: true });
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
      this.setData({ inlineError: "请先完成第 1 步：扫一扫二维码包装袋" });
      return;
    }
    if (!this.data.sealedPhotoFileId) {
      this.setData({ inlineError: "请再完成第 2 步：拍封好袋口的照片" });
      return;
    }
    this.setStep("pickup");
  },

  onOpenAddress() {
    wx.navigateTo({ url: "/pages/address/index" });
  },

  onSelectWindow(e: any) {
    const win = String(e.currentTarget?.dataset?.win || "");
    if (win) this.setData({ pickupWindow: win, inlineError: "" });
  },

  onGoSelfShip() {
    this.setData({ shipWay: "self" });
    this.setStep("self_ship");
  },

  onCopyShipCode() {
    const code = `YT-${this.data.weaverShortCode}`;
    if (wx.setClipboardData) {
      wx.setClipboardData({ data: code });
    }
    this.setData({ codeCopied: true });
  },

  onScanWaybill() {
    wx.scanCode({
      onlyFromCamera: true,
      success: (res: any) => {
        this.setData({ selfDropoffTrackingNo: String(res.result || "").trim(), inlineError: "" });
      },
      fail: () => {
        this.setData({ manualTrackingOpen: true });
      },
    });
  },

  onOpenManualTracking() {
    this.setData({ manualTrackingOpen: true });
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
      this.setStep(reviewMode === "skip" ? "done" : "photo_wait");
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "提交失败，已保留照片请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async submitSealShipment(shipWay: "pickup" | "self") {
    if (this._busy) return;
    const { packageId, bagStickerCode, sealedPhotoFileId, pickupWindow, selfDropoffTrackingNo } = this.data;
    if (shipWay === "self" && selfDropoffTrackingNo.trim().length < 6) {
      this.setData({ inlineError: "请填写完整的快递单号（至少 6 位）。" });
      return;
    }
    if (!bagStickerCode || !sealedPhotoFileId) {
      this.setData({ inlineError: "请先完成装袋扫码与封口照。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, shipWay, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.sealAndSubmit", {
        packageId,
        bagStickerCode,
        sealedPhotoFileId,
        pickupWindow,
        selfDropoffTrackingNo: shipWay === "self" ? selfDropoffTrackingNo.trim() : undefined,
      });
      this.setStep("done");
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "提交失败，请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onConfirmPickup() {
    if (this.data.status === "making" && this.data.reviewMode === "skip") {
      this.setData({ shipWay: "pickup" });
      await this.onSubmitBareWorkOrMerged();
    } else {
      await this.submitSealShipment("pickup");
    }
  },

  async onConfirmSelfShip() {
    if (this.data.status === "making" && this.data.reviewMode === "skip") {
      this.setData({ shipWay: "self" });
      await this.onSubmitBareWorkOrMerged();
    } else {
      await this.submitSealShipment("self");
    }
  },

  onFinishToWork() {
    wx.switchTab({ url: "/pages/work/index" });
  },

  onReopenPickup() {
    this.setStep("pickup");
  },

  onOpenCourierHelp() {
    wx.navigateTo({ url: `/pages/tickets/index?relatedId=${encodeURIComponent(this.data.packageId)}&kind=快递没上门` });
  },
});
