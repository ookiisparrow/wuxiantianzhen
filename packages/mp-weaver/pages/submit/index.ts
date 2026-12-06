import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  fetchWeaverDashboard,
  isWeChatCancelError,
  isWeaverLocalDev,
  uploadWeaverImage,
} from "../../utils/cloud";
import { safeDecodeQueryParam, shouldShowLoadError } from "../../utils/format";

type SubmitStep = "front" | "side" | "photo_wait" | "seal" | "pickup" | "self_ship" | "douyin_wait" | "done";
type PhotoSlotKey = "frontOnScaleCard" | "sidePlumpness" | "sealedPhotoFileId";

const ALLOWED_PHOTO_SLOTS = new Set<PhotoSlotKey>([
  "frontOnScaleCard",
  "sidePlumpness",
  "sealedPhotoFileId",
]);

const STEP_TITLES: Record<SubmitStep, string> = {
  front: "交成品照",
  side: "交成品照",
  photo_wait: "看照片结果",
  seal: "装袋并扫码",
  pickup: "预约上门取件",
  self_ship: "自己去寄",
  douyin_wait: "核对快递面单",
  done: "已安排寄出",
};

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _initialized: false,
  _inNativePicker: false,
  _suppressNextOnShow: false,

  data: {
    submitting: false,
    isLocalDev: false,
    packageId: "",
    channel: "mp_wechat" as "mp_wechat" | "douyin_online",
    status: "making",
    reviewMode: "required",
    step: "front" as SubmitStep,
    photoState: "waiting" as "waiting" | "approved" | "rejected",
    subscribed: false,
    usePaperFallback: false,
    showManualBag: false,
    bagRefillRequested: false,
    manualTrackingOpen: false,
    showManualDouyinTrack: false,
    codeCopied: false,
    weaverShortCode: "",
    packageTitle: "手工挂件",
    bagShortDisplay: "待贴号",
    boundTrackingNo: "",
    labelVerified: false,
    douyinScanInput: "",
    pickupAddrText: "请先选择取件地址",
    destArea: "以快递面单为准",
    nextOrderTitle: "",
    frontOnScaleCard: "",
    sidePlumpness: "",
    frontImageHash: "",
    sideImageHash: "",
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
    this._unloaded = false;
    this._initialized = true;
    const isLocalDev = isWeaverLocalDev();
    const status = safeDecodeQueryParam(query?.status) || "making";
    const channel: "mp_wechat" | "douyin_online" =
      safeDecodeQueryParam(query?.channel) === "douyin_online" ? "douyin_online" : "mp_wechat";
    const reviewMode = safeDecodeQueryParam(query?.reviewMode) || "required";
    const requestedStep = safeDecodeQueryParam(query?.step) as SubmitStep;
    const defaultStep: SubmitStep =
      requestedStep && STEP_TITLES[requestedStep]
        ? requestedStep
        : status === "awaiting_seal"
          ? "seal"
          : status === "photo_review"
            ? "photo_wait"
            : status === "ready_to_ship"
              ? channel === "douyin_online"
                ? "douyin_wait"
                : "done"
              : "front";
    this.setData({
      isLocalDev,
      packageId: safeDecodeQueryParam(query?.packageId),
      channel,
      status,
      reviewMode,
      step: defaultStep,
      weaverShortCode: isLocalDev ? "609205" : "",
      pickupAddrText: isLocalDev ? "浙江省嘉兴市南湖区南湖大道 188 号" : "请先选择取件地址",
      destArea: isLocalDev ? "江苏省苏州市" : "以快递面单为准",
      inlineError: "",
    });
    this.syncTitle(defaultStep);
    this.hydrateContext({ useCache: true });
  },

  onShow() {
    this._unloaded = false;
    if (!this._initialized) return;
    if (this._suppressNextOnShow) {
      this._suppressNextOnShow = false;
      return;
    }
    this.hydrateContext({ useCache: true });
  },

  onHide() {
    if (this._inNativePicker) {
      this._suppressNextOnShow = true;
    }
  },

  onUnload() {
    this._unloaded = true;
  },

  syncTitle(step: SubmitStep) {
    if (wx?.setNavigationBarTitle) {
      wx.setNavigationBarTitle({ title: STEP_TITLES[step] || "交成品照" });
    }
  },

  setStep(step: SubmitStep, extraPatch: Record<string, any> = {}) {
    this.setData({ ...extraPatch, step, inlineError: "" });
    this.syncTitle(step);
  },

  async hydrateContext(opts: { useCache?: boolean } = {}) {
    const seq = ++this._reqSeq;
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const user = data.user || {};
      const addr = data.defaultAddress || null;
      const pkgs = data.packages || [];
      const curPkg = pkgs.find((p) => p._id === this.data.packageId);
      const nextMaking = pkgs.find((p) => p._id !== this.data.packageId && p.status === "making");
      const nextTitle = nextMaking?.itemsSnapshot?.[0]?.skuName || "";
      const rawNo = String(user.weaverNo || "").trim();
      const rawDigits = rawNo.replace(/\D+/g, "");
      const resolvedShortCode =
        /^[A-Z]{2}\d{5}$/i.test(rawNo)
          ? rawNo.toUpperCase()
          : rawDigits
            ? rawDigits.padStart(6, "6").slice(-6)
            : this.data.weaverShortCode;
      const resolvedDestArea =
        curPkg && (curPkg.buyerProvince || curPkg.buyerCity)
          ? `${curPkg.buyerProvince || ""}${curPkg.buyerCity || ""}`
          : this.data.destArea;
      const resolvedAddr = addr
        ? `${addr.province || ""}${addr.city || ""}${addr.district || ""}${addr.detail || ""}`
        : this.data.pickupAddrText;
      const resolvedChannel: "mp_wechat" | "douyin_online" =
        curPkg?.channel === "douyin_online" ? "douyin_online" : this.data.channel;
      const bagCode = String(curPkg?.bagQrCode || this.data.bagStickerCode || "").trim();
      const tail3 = /(\d{3})$/.exec(bagCode)?.[1];
      const pkgTitle = curPkg?.itemsSnapshot?.[0]?.skuName || curPkg?.itemsSnapshot?.[0]?.skuCode || this.data.packageTitle;
      const shipPrev = curPkg?.shipmentPreview;

      const patch: Record<string, any> = {
        channel: resolvedChannel,
        weaverShortCode: resolvedShortCode,
        packageTitle: pkgTitle,
        bagShortDisplay: tail3 || bagCode || "待贴号",
        pickupAddrText: resolvedAddr,
        destArea: resolvedDestArea,
        nextOrderTitle: nextTitle,
      };
      if (bagCode && !this.data.bagStickerCode) {
        patch.bagStickerCode = bagCode;
      }
      if (shipPrev?.trackingNo) {
        patch.boundTrackingNo = shipPrev.trackingNo;
      }
      if (shipPrev?.labelVerifiedAt) {
        patch.labelVerified = true;
      }
      if (curPkg?.status) {
        patch.status = curPkg.status;
      }
      if (curPkg?.reviewMode) {
        patch.reviewMode = curPkg.reviewMode;
      }
      if (this.data.step === "photo_wait") {
        if (curPkg?.status === "awaiting_seal") {
          patch.photoState = "approved";
        } else if (curPkg?.status === "making") {
          patch.photoState = "rejected";
        }
      }
      if (
        resolvedChannel === "douyin_online" &&
        curPkg?.status === "ready_to_ship" &&
        (this.data.step === "front" || this.data.step === "done" || this.data.step === "pickup")
      ) {
        this.setStep("douyin_wait", patch);
        return;
      }
      if (this.data.step === "front" && !this.data.frontOnScaleCard && !this.data.sidePlumpness) {
        if (curPkg?.status === "awaiting_seal") {
          this.setStep("seal", patch);
          return;
        }
        if (curPkg?.status === "photo_review") {
          this.setStep("photo_wait", { ...patch, photoState: "waiting" as const });
          return;
        }
      }
      this.setData(patch);
    } catch (err: any) {
      if (!this._unloaded && seq === this._reqSeq && shouldShowLoadError(err)) {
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
    wx?.showToast?.({ title: "已登记免费补领包装袋", icon: "none" });
  },

  computeLocalImageHash(filePath: string): Promise<string> {
    return new Promise((resolve) => {
      try {
        const fsm = wx?.getFileSystemManager?.();
        if (!fsm?.getFileInfo || !filePath) {
          resolve("");
          return;
        }
        fsm.getFileInfo({
          filePath,
          digestAlgorithm: "md5",
          success: (res: any) => resolve(String(res?.digest || "").trim()),
          fail: () => resolve(""),
        });
      } catch {
        resolve("");
      }
    });
  },

  async chooseAndUpload(slotKey: string) {
    if (this._busy) return;
    if (!ALLOWED_PHOTO_SLOTS.has(slotKey as PhotoSlotKey)) return;
    if (!wx?.chooseMedia) {
      this.setData({ inlineError: "当前环境暂不支持拍照上传，请升级微信后重试。" });
      return;
    }
    this.setData({ inlineError: "" });
    this._inNativePicker = true;
    try {
      const media = await wx.chooseMedia({ count: 1, mediaType: ["image"], sizeType: ["compressed"] });
      const tempPath = media?.tempFiles?.[0]?.tempFilePath;
      if (!tempPath || this._unloaded) return;
      this._busy = true;
      this.setData({ submitting: true });
      const [fileID, fileHash] = await Promise.all([
        uploadWeaverImage(tempPath, `weaver-qc/${this.data.packageId}/${slotKey}-${Date.now()}.jpg`),
        this.computeLocalImageHash(tempPath),
      ]);
      if (this._unloaded) return;
      const hashPatch =
        slotKey === "frontOnScaleCard"
          ? { frontImageHash: fileHash }
          : slotKey === "sidePlumpness"
            ? { sideImageHash: fileHash }
            : {};
      if (slotKey === "frontOnScaleCard") {
        this.setStep("side", { [slotKey]: fileID, ...hashPatch });
      } else {
        this.setData({ [slotKey]: fileID, ...hashPatch });
      }
    } catch (err: any) {
      if (!this._unloaded && !isWeChatCancelError(err)) {
        this.setData({ inlineError: err?.message || "上传照片失败，请重试。" });
      }
    } finally {
      this._inNativePicker = false;
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  onPickPhoto(e: WxEvent) {
    const slot = String(e?.currentTarget?.dataset?.slot || "");
    if (slot) {
      this.chooseAndUpload(slot);
    }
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
    this.setStep("side", { sidePlumpness: "" });
  },

  async onSubscribeRemind() {
    const subscribed = await accumulateWeaverSubscribeQuota({ force: true });
    if (subscribed && !this._unloaded) {
      this.setData({ subscribed: true });
      wx?.showToast?.({ title: "已开启消息提醒", icon: "success" });
    }
  },

  async onRefreshPhotoStatus() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await this.hydrateContext();
      if (!this._unloaded) {
        wx?.showToast?.({ title: "已刷新最新结果", icon: "none" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  onBackToWorkTab() {
    wx?.switchTab?.({ url: "/pages/work/index" });
  },

  onScanBagQr() {
    this.setData({ inlineError: "" });
    if (!wx?.scanCode) {
      this.setData({ showManualBag: true });
      return;
    }
    this._inNativePicker = true;
    wx.scanCode({
      onlyFromCamera: true,
      success: (res: any) => {
        if (!this._unloaded) {
          this.setData({ bagStickerCode: String(res?.result || "").trim() });
        }
      },
      fail: (err: any) => {
        if (!this._unloaded && !isWeChatCancelError(err)) {
          this.setData({ showManualBag: true });
        }
      },
      complete: () => {
        this._inNativePicker = false;
      },
    });
  },

  onInputBagCode(e: WxEvent<{ value?: string }>) {
    this.setData({ bagStickerCode: String(e?.detail?.value || "").trim(), inlineError: "" });
  },

  onUseDemoBagCode(e: WxEvent) {
    const code = String(e?.currentTarget?.dataset?.code || "BAG-DEV-001");
    this.setData({ bagStickerCode: code, inlineError: "" });
  },

  async onNextToShip() {
    if (!this.data.bagStickerCode) {
      this.setData({ inlineError: "请先完成第 1 步：扫一扫二维码包装袋" });
      return;
    }
    if (!this.data.sealedPhotoFileId) {
      this.setData({ inlineError: "请再完成第 2 步：拍封好袋口的照片" });
      return;
    }
    if (this.data.channel === "douyin_online") {
      if (this.data.status === "making" && this.data.reviewMode === "skip") {
        await this.onSubmitBareWorkOrMerged("pickup");
      } else {
        await this.submitSealShipment("pickup");
      }
      return;
    }
    this.setStep("pickup");
  },

  onToggleManualDouyinTrack() {
    this.setData({ showManualDouyinTrack: !this.data.showManualDouyinTrack, inlineError: "" });
  },

  onInputDouyinTrack(e: WxEvent<{ value?: string }>) {
    this.setData({ douyinScanInput: String(e?.detail?.value || "").trim(), inlineError: "" });
  },

  onScanDouyinWaybill() {
    if (this._busy) return;
    this.setData({ inlineError: "" });
    if (!wx?.scanCode) {
      this.setData({ showManualDouyinTrack: true });
      return;
    }
    this._inNativePicker = true;
    wx.scanCode({
      onlyFromCamera: true,
      success: (res: any) => {
        const scanned = String(res?.result || "").trim();
        if (!this._unloaded && scanned) {
          this.setData({ douyinScanInput: scanned });
          void this.submitDouyinTrackingNo(scanned);
        }
      },
      fail: (err: any) => {
        if (!this._unloaded && !isWeChatCancelError(err)) {
          this.setData({ showManualDouyinTrack: true });
        }
      },
      complete: () => {
        this._inNativePicker = false;
      },
    });
  },

  async onSubmitManualDouyinTrack() {
    await this.submitDouyinTrackingNo(this.data.douyinScanInput);
  },

  async submitDouyinTrackingNo(rawTrackingNo: string) {
    if (this._busy) return;
    const trackingNo = String(rawTrackingNo || "").trim();
    if (trackingNo.length < 6) {
      this.setData({ inlineError: "请输入完整的快递单号（至少 6 位）。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const res = await callWeaverCloud<{ shipment?: { trackingNo?: string } }>("weaver.reportTrackingNo", {
        packageId: this.data.packageId,
        trackingNo,
      });
      if (this._unloaded) return;
      this.setData({
        boundTrackingNo: res?.shipment?.trackingNo || trackingNo,
        douyinScanInput: res?.shipment?.trackingNo || trackingNo,
        labelVerified: true,
        showManualDouyinTrack: false,
        inlineError: "",
      });
      wx?.showToast?.({ title: "面单核对一致", icon: "success" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({
          inlineError: err?.message || "面单核对失败，请核对后再贴。",
        });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  onOpenAddress() {
    wx?.navigateTo?.({ url: "/pages/address/index" });
  },

  onSelectWindow(e: WxEvent) {
    const win = String(e?.currentTarget?.dataset?.win || "");
    if (win) this.setData({ pickupWindow: win, inlineError: "" });
  },

  onGoSelfShip() {
    this.setStep("self_ship", { shipWay: "self" });
  },

  onCopyShipCode() {
    const code = this.data.weaverShortCode ? `YT-${this.data.weaverShortCode}` : "";
    if (!code) {
      wx?.showToast?.({ title: "编号加载中，请稍后重试", icon: "none" });
      return;
    }
    if (wx?.setClipboardData) {
      wx.setClipboardData({ data: code });
    }
    this.setData({ codeCopied: true });
  },

  onScanWaybill() {
    if (!wx?.scanCode) {
      this.setData({ manualTrackingOpen: true });
      return;
    }
    this._inNativePicker = true;
    wx.scanCode({
      onlyFromCamera: true,
      success: (res: any) => {
        if (!this._unloaded) {
          this.setData({ selfDropoffTrackingNo: String(res?.result || "").trim(), inlineError: "" });
        }
      },
      fail: (err: any) => {
        if (!this._unloaded && !isWeChatCancelError(err)) {
          this.setData({ manualTrackingOpen: true });
        }
      },
      complete: () => {
        this._inNativePicker = false;
      },
    });
  },

  onOpenManualTracking() {
    this.setData({ manualTrackingOpen: true });
  },

  onInputTracking(e: WxEvent<{ value?: string }>) {
    this.setData({ selfDropoffTrackingNo: String(e?.detail?.value || "").trim(), inlineError: "" });
  },

  async onSubmitBareWorkOrMerged(overrideShipWay?: "pickup" | "self") {
    if (this._busy) return;
    const shipWay = overrideShipWay || this.data.shipWay;
    const {
      packageId,
      reviewMode,
      frontOnScaleCard,
      sidePlumpness,
      frontImageHash,
      sideImageHash,
      bagStickerCode,
      sealedPhotoFileId,
      pickupWindow,
      selfDropoffTrackingNo,
    } = this.data;

    if (!frontOnScaleCard || !sidePlumpness) {
      this.setData({ inlineError: "请补齐正面与侧面 2 张成品照。" });
      return;
    }
    if (reviewMode === "skip" && shipWay === "self" && selfDropoffTrackingNo.trim().length < 6) {
      this.setData({ inlineError: "请填写完整的快递单号（至少 6 位）。" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, shipWay, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      const imageHashes = [frontImageHash, sideImageHash].filter((h): h is string => Boolean(h && h.trim()));
      const res = await callWeaverCloud<{ nextStatus?: string }>("weaver.submitFinishedWork", {
        packageId,
        photoSlots: { frontOnScaleCard, sidePlumpness },
        ...(imageHashes.length > 0 ? { imageHashes } : {}),
        bagStickerCode: reviewMode === "skip" ? bagStickerCode : undefined,
        sealedPhotoFileId: reviewMode === "skip" ? sealedPhotoFileId : undefined,
        pickupWindow,
        selfDropoffTrackingNo:
          reviewMode === "skip" && shipWay === "self" && selfDropoffTrackingNo.trim()
            ? selfDropoffTrackingNo.trim()
            : undefined,
      });
      if (this._unloaded) return;
      const nextStatus = res?.nextStatus || (reviewMode === "skip" ? "ready_to_ship" : "photo_review");
      const nextStep: SubmitStep =
        nextStatus === "photo_review"
          ? "photo_wait"
          : this.data.channel === "douyin_online"
            ? "douyin_wait"
            : "done";
      const tail3 = /(\d{3})$/.exec(bagStickerCode)?.[1];
      this.setStep(nextStep, {
        status: nextStatus,
        ...(bagStickerCode ? { bagShortDisplay: tail3 || bagStickerCode } : {}),
        ...(nextStep === "photo_wait" ? { photoState: "waiting" as const } : {}),
      });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "提交失败，已保留照片请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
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
      const res = await callWeaverCloud<{ status?: string }>("weaver.sealAndSubmit", {
        packageId,
        bagStickerCode,
        sealedPhotoFileId,
        pickupWindow,
        selfDropoffTrackingNo: shipWay === "self" ? selfDropoffTrackingNo.trim() : undefined,
      });
      if (this._unloaded) return;
      const nextStep: SubmitStep = this.data.channel === "douyin_online" ? "douyin_wait" : "done";
      const tail3 = /(\d{3})$/.exec(bagStickerCode)?.[1];
      this.setStep(nextStep, {
        status: res?.status || "ready_to_ship",
        ...(bagStickerCode ? { bagShortDisplay: tail3 || bagStickerCode } : {}),
      });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "提交失败，请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async onConfirmPickup() {
    if (this.data.status === "making" && this.data.reviewMode === "skip") {
      await this.onSubmitBareWorkOrMerged("pickup");
    } else {
      await this.submitSealShipment("pickup");
    }
  },

  async onConfirmSelfShip() {
    if (this.data.status === "making" && this.data.reviewMode === "skip") {
      await this.onSubmitBareWorkOrMerged("self");
    } else {
      await this.submitSealShipment("self");
    }
  },

  onFinishToWork() {
    wx?.switchTab?.({ url: "/pages/work/index" });
  },

  onReopenPickup() {
    if (this.data.status === "ready_to_ship" || this.data.status === "shipped") {
      wx?.showToast?.({ title: "寄件单已提交，如需改单请联系客服", icon: "none" });
      return;
    }
    this.setStep("pickup");
  },

  onOpenCourierHelp() {
    wx?.navigateTo?.({
      url: `/pages/tickets/index?relatedId=${encodeURIComponent(this.data.packageId)}&kind=${encodeURIComponent("快递没上门")}`,
    });
  },
});
