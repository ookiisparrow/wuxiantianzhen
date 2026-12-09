import { accumulateWeaverSubscribeQuota, callWeaverCloud, fetchWeaverDashboard, isWeaverLocalDev } from "../../utils/cloud";
import { computeLocalDouyinPickupEtaText, safeDecodeQueryParam, shouldShowLoadError } from "../../utils/format";
import { chooseAndUploadPhoto, formatAddrLine, nextReqSeq, runBusy, scanCodeWithFallback } from "../../utils/pageKit";

type SubmitStep = "front" | "side" | "photo_wait" | "seal" | "pickup" | "self_ship" | "douyin_wait" | "done";
type PhotoSlotKey = "frontOnScaleCard" | "sidePlumpness" | "sealedPhotoFileId";

const ALLOWED_SLOTS = new Set<PhotoSlotKey>(["frontOnScaleCard", "sidePlumpness", "sealedPhotoFileId"]);
const INPUT_FIELDS = new Set(["bagStickerCode", "douyinScanInput", "selfDropoffTrackingNo"]);
const TOGGLE_FLAGS = new Set(["usePaperFallback", "showManualBag", "showManualDouyinTrack", "manualTrackingOpen"]);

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

const shortBagTail = (code: string): string => /(\d{3})$/.exec(code)?.[1] || code || "待贴号";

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
    trackingLast4: "",
    expectedPickupText: "",
    douyinSealEtaText: "",
    courierName: "",
    courierPhone: "",
    reshipRequested: false,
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
    shippingMode: "auto_pickup" as "auto_pickup" | "self_dropoff",
    shipWay: "pickup" as "pickup" | "self",
    selfDropoffTrackingNo: "",
    aftersaleFrozen: false,
    aftersaleNoticeText: "",
    hasRejectHint: false,
    rejectHeadline: "需要调整后重拍",
    rejectPartTagsText: "",
    rejectReasonText: "请按合格示例调整后重拍照片。",
    inlineError: "",
    windowOptions: ["今天 14:00-16:00", "明天 09:00-11:00", "明天 14:00-16:00"],
  },

  onLoad(query: Record<string, string>) {
    this._unloaded = false;
    this._initialized = true;
    const isLocalDev = isWeaverLocalDev();
    const status = safeDecodeQueryParam(query?.status) || "making";
    const channel: "mp_wechat" | "douyin_online" = safeDecodeQueryParam(query?.channel) === "douyin_online" ? "douyin_online" : "mp_wechat";
    const reqStep = safeDecodeQueryParam(query?.step) as SubmitStep;
    const step: SubmitStep =
      reqStep && STEP_TITLES[reqStep]
        ? reqStep
        : status === "awaiting_seal"
          ? "seal"
          : status === "photo_review"
            ? "photo_wait"
            : status === "ready_to_ship"
              ? channel === "douyin_online" ? "douyin_wait" : "done"
              : "front";
    this.setData({
      isLocalDev,
      packageId: safeDecodeQueryParam(query?.packageId),
      channel,
      status,
      reviewMode: safeDecodeQueryParam(query?.reviewMode) || "required",
      step,
      weaverShortCode: isLocalDev ? "609205" : "",
      pickupAddrText: isLocalDev ? "浙江省嘉兴市南湖区南湖大道 188 号" : "请先选择取件地址",
      destArea: isLocalDev ? "江苏省苏州市" : "以快递面单为准",
      douyinSealEtaText: computeLocalDouyinPickupEtaText(),
      inlineError: "",
    });
    this.syncTitle(step);
    this.hydrateContext({ useCache: true });
  },

  onShow() {
    this._unloaded = false;
    if (!this._initialized) return;
    if (this._suppressNextOnShow) {
      this._suppressNextOnShow = false;
      return;
    }
    this.setData({ douyinSealEtaText: computeLocalDouyinPickupEtaText() });
    this.hydrateContext({ useCache: true });
  },

  onHide() { if (this._inNativePicker) this._suppressNextOnShow = true; },
  onUnload() { this._unloaded = true; },

  syncTitle(step: SubmitStep) { wx?.setNavigationBarTitle?.({ title: STEP_TITLES[step] || "交成品照" }); },

  setStep(step: SubmitStep, extraPatch: Record<string, any> = {}) {
    this.setData({ ...extraPatch, step, inlineError: "" });
    this.syncTitle(step);
  },

  async hydrateContext(opts: { useCache?: boolean } = {}) {
    const isStale = nextReqSeq(this);
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (isStale()) return;
      const user = data.user;
      const pkgs = data.packages || [];
      const curPkg = pkgs.find((p) => p._id === this.data.packageId);
      const nextMaking = pkgs.find((p) => p._id !== this.data.packageId && p.status === "making");

      const rawNo = String(user?.weaverNo || "").trim();
      const digits = rawNo.replace(/\D+/g, "");
      const weaverShortCode = /^[A-Z]{2}\d{5}$/i.test(rawNo)
        ? rawNo.toUpperCase()
        : digits ? digits.padStart(6, "6").slice(-6) : this.data.weaverShortCode;
      const channel: "mp_wechat" | "douyin_online" = curPkg?.channel === "douyin_online" ? "douyin_online" : this.data.channel;
      const bagCode = String(curPkg?.bagQrCode || this.data.bagStickerCode || "").trim();
      const rejectTags = (curPkg?.latestRejectPartTags || []).map((t) => String(t || "").trim()).filter(Boolean);
      const rejectRaw = String(curPkg?.latestRejectReason || "").trim();
      const rejectPartTagsText = rejectTags.join("、");

      const items = Array.isArray(curPkg?.itemsSnapshot) ? curPkg.itemsSnapshot : [];
      const multiTitle = items.length > 1
        ? items.map((it) => `${it.skuName || it.skuCode || "手工挂件"}${Number(it.qty || 1) > 1 ? `×${it.qty}` : ""}`).join(" + ")
        : items[0]?.skuName || items[0]?.skuCode || this.data.packageTitle;
      const aftersaleState = String(curPkg?.aftersaleState || "");
      const aftersaleFrozen = Boolean((aftersaleState && aftersaleState !== "resolved") || curPkg?.earlyRefundPendingAt);
      const aftersaleNoticeText = curPkg?.earlyRefundPendingAt
        ? "这单买家刚退单了，请先回到「干活」页选择处理方式"
        : aftersaleState === "pending_review"
          ? "买家已申请售后，暂不可封好寄出，请等客服通知"
          : aftersaleFrozen
            ? "买家已申请售后处理，暂不可继续操作寄出"
            : "";

      const sp = curPkg?.shipmentPreview;
      const resolvedTracking = String(sp?.trackingNo || this.data.boundTrackingNo || "").trim();
      const resolvedCourierPhone = String(sp?.courierPhone || sp?.stationPhone || "").trim();

      const patch: Record<string, any> = {
        channel,
        shippingMode: user?.shippingMode === "self_dropoff" ? "self_dropoff" : "auto_pickup",
        weaverShortCode,
        packageTitle: multiTitle,
        bagShortDisplay: shortBagTail(bagCode),
        pickupAddrText: formatAddrLine(data.defaultAddress) || this.data.pickupAddrText,
        destArea: curPkg && (curPkg.buyerProvince || curPkg.buyerCity) ? `${curPkg.buyerProvince || ""}${curPkg.buyerCity || ""}` : this.data.destArea,
        nextOrderTitle: nextMaking?.itemsSnapshot?.[0]?.skuName || "",
        aftersaleFrozen,
        aftersaleNoticeText,
        hasRejectHint: Boolean(rejectTags.length || rejectRaw),
        rejectHeadline: rejectTags[0] ? `需要调整：${rejectTags[0]}` : rejectRaw ? "照片需要调整重拍" : this.data.rejectHeadline,
        rejectPartTagsText,
        rejectReasonText: rejectRaw || (rejectPartTagsText ? `请重点调整：${rejectPartTagsText}，调整后重拍上传。` : this.data.rejectReasonText),
        douyinSealEtaText: computeLocalDouyinPickupEtaText(),
        ...(bagCode && !this.data.bagStickerCode ? { bagStickerCode: bagCode } : {}),
        ...(resolvedTracking ? { boundTrackingNo: resolvedTracking, trackingLast4: resolvedTracking.length >= 4 ? resolvedTracking.slice(-4) : resolvedTracking } : {}),
        ...(sp?.expectedPickupText ? { expectedPickupText: sp.expectedPickupText } : {}),
        ...(sp?.courierName ? { courierName: sp.courierName } : {}),
        ...(resolvedCourierPhone ? { courierPhone: resolvedCourierPhone } : {}),
        ...(sp?.reshipRequestedAt ? { reshipRequested: true } : {}),
        ...(sp?.labelVerifiedAt ? { labelVerified: true } : {}),
        ...(curPkg?.status ? { status: curPkg.status } : {}),
        ...(curPkg?.reviewMode ? { reviewMode: curPkg.reviewMode } : {}),
      };
      if (this.data.step === "photo_wait") {
        if (curPkg?.status === "awaiting_seal") patch.photoState = "approved";
        else if (curPkg?.status === "making") patch.photoState = "rejected";
      }
      if (channel === "douyin_online" && curPkg?.status === "ready_to_ship" && ["front", "done", "pickup"].includes(this.data.step)) {
        return this.setStep("douyin_wait", patch);
      }
      if (this.data.step === "front" && !this.data.frontOnScaleCard && !this.data.sidePlumpness) {
        if (curPkg?.status === "awaiting_seal") return this.setStep("seal", patch);
        if (curPkg?.status === "photo_review") return this.setStep("photo_wait", { ...patch, photoState: "waiting" as const });
      }
      this.setData(patch);
    } catch (err: any) {
      if (!isStale() && shouldShowLoadError(err)) this.setData({ inlineError: err?.message || "暂时无法同步订单状态，请稍后重试。" });
    }
  },

  onToggleFlag(e: WxEvent) {
    const flag = String(e?.currentTarget?.dataset?.flag || "");
    if (!TOGGLE_FLAGS.has(flag)) return;
    const force = e?.currentTarget?.dataset?.val;
    this.setData({ [flag]: force === "true" ? true : !(this.data as Record<string, any>)[flag], inlineError: "" });
  },

  onFieldInput(e: WxEvent<{ value?: string }>) {
    const field = String(e?.currentTarget?.dataset?.field || "");
    if (INPUT_FIELDS.has(field)) this.setData({ [field]: String(e?.detail?.value || "").trim(), inlineError: "" });
  },

  onGoStep(e: WxEvent) {
    const step = String(e?.currentTarget?.dataset?.step || "") as SubmitStep;
    if (STEP_TITLES[step]) this.setStep(step);
  },

  async onRequestBagRefill() {
    if (this.data.bagRefillRequested) return;
    await runBusy(this, async () => {
      await callWeaverCloud("weaver.submitTicket", {
        type: "yarn_issue",
        relatedId: this.data.packageId || undefined,
        content: "申请免费补领包装袋和封口贴",
      });
      if (this._unloaded) return;
      this.setData({ bagRefillRequested: true });
      wx?.showToast?.({ title: "已登记免费补领包装袋", icon: "success" });
    }, { fallbackErr: "登记补领失败，请稍后重试。" });
  },

  async onPickPhoto(e: WxEvent) {
    const slotKey = String(e?.currentTarget?.dataset?.slot || "");
    if (!ALLOWED_SLOTS.has(slotKey as PhotoSlotKey)) return;
    const up = await chooseAndUploadPhoto(this, {
      makeCloudPath: () => `weaver-qc/${this.data.packageId}/${slotKey}-${Date.now()}.jpg`,
      withHash: slotKey !== "sealedPhotoFileId",
    });
    const fileID = up?.fileIds[0];
    if (!up || !fileID) return;
    const hash = up.hashes[0] || "";
    const hashPatch = slotKey === "frontOnScaleCard" ? { frontImageHash: hash } : slotKey === "sidePlumpness" ? { sideImageHash: hash } : {};
    if (slotKey === "frontOnScaleCard") this.setStep("side", { [slotKey]: fileID, ...hashPatch });
    else this.setData({ [slotKey]: fileID, ...hashPatch });
  },

  onNextFromFront() {
    if (!this.data.frontOnScaleCard) return this.setData({ inlineError: "请先拍一张正面成品照。" });
    this.setStep("side");
  },

  onNextToSealFromSide() {
    if (!this.data.frontOnScaleCard || !this.data.sidePlumpness) return this.setData({ inlineError: "请拍齐正面和侧面两张成品照。" });
    this.setStep("seal");
  },

  onRetakeSide() {
    if (!this.data.frontOnScaleCard) this.setStep("front", { frontOnScaleCard: "", sidePlumpness: "" });
    else this.setStep("side", { sidePlumpness: "" });
  },

  async onSubscribeRemind() {
    if ((await accumulateWeaverSubscribeQuota({ force: true })) && !this._unloaded) {
      this.setData({ subscribed: true });
      wx?.showToast?.({ title: "已开启消息提醒", icon: "success" });
    }
  },

  async onRefreshPhotoStatus() {
    await runBusy(this, async () => {
      await this.hydrateContext();
      if (!this._unloaded) wx?.showToast?.({ title: "已刷新最新结果", icon: "none" });
    }, { clearError: false });
  },

  onFinishToWork() { wx?.switchTab?.({ url: "/pages/work/index" }); },
  onOpenAddress() { wx?.navigateTo?.({ url: "/pages/address/index" }); },

  onScan(e: WxEvent) {
    const kind = String(e?.currentTarget?.dataset?.kind || "");
    const cfg =
      kind === "bag"
        ? { field: "bagStickerCode", fallback: "showManualBag", autoDouyin: false }
        : kind === "douyin"
          ? { field: "douyinScanInput", fallback: "showManualDouyinTrack", autoDouyin: true }
          : kind === "waybill"
            ? { field: "selfDropoffTrackingNo", fallback: "manualTrackingOpen", autoDouyin: false }
            : null;
    if (!cfg) return;
    scanCodeWithFallback(this, {
      onResult: (code) => {
        if (cfg.autoDouyin && !code) return;
        this.setData({ [cfg.field]: code, inlineError: "" });
        if (cfg.autoDouyin) void this.submitDouyinTrackingNo(code);
      },
      onUnsupported: () => this.setData({ [cfg.fallback]: true }),
      onFail: () => this.setData({ [cfg.fallback]: true }),
    });
  },

  onUseDemoBagCode(e: WxEvent) {
    this.setData({ bagStickerCode: String(e?.currentTarget?.dataset?.code || "BAG-DEV-001"), inlineError: "" });
  },

  async onNextToShip() {
    if (this.data.aftersaleFrozen) {
      return this.setData({ inlineError: this.data.aftersaleNoticeText || "买家已申请售后，暂不可封好寄出" });
    }
    if (!this.data.bagStickerCode) return this.setData({ inlineError: "请先完成第 1 步：扫一扫二维码包装袋" });
    if (!this.data.sealedPhotoFileId) return this.setData({ inlineError: "请再完成第 2 步：拍封好袋口的照片" });
    if (this.data.channel === "douyin_online") return this._submitShipment("pickup");
    if (this.data.channel === "mp_wechat" && this.data.shippingMode === "self_dropoff") {
      return this.setStep("self_ship", { shipWay: "self" });
    }
    this.setStep("pickup");
  },

  async onSubmitManualDouyinTrack() { await this.submitDouyinTrackingNo(this.data.douyinScanInput); },

  async submitDouyinTrackingNo(rawTrackingNo: string) {
    const trackingNo = String(rawTrackingNo || "").trim();
    if (trackingNo.length < 6) return this.setData({ inlineError: "请输入完整的快递单号（至少 6 位）。" });
    await runBusy(this, async () => {
      const res = await callWeaverCloud<{ shipment?: { trackingNo?: string } }>("weaver.reportTrackingNo", { packageId: this.data.packageId, trackingNo });
      if (this._unloaded) return;
      const resolved = res?.shipment?.trackingNo || trackingNo;
      this.setData({
        boundTrackingNo: resolved,
        trackingLast4: resolved.length >= 4 ? resolved.slice(-4) : resolved,
        douyinScanInput: resolved,
        labelVerified: true,
        showManualDouyinTrack: false,
        inlineError: "",
      });
      wx?.showToast?.({ title: "面单核对一致", icon: "success" });
    }, { fallbackErr: "面单核对失败，请核对后再贴。" });
  },

  onSelectWindow(e: WxEvent) {
    const win = String(e?.currentTarget?.dataset?.win || "");
    if (win) this.setData({ pickupWindow: win, inlineError: "" });
  },

  onGoSelfShip() {
    if (this.data.shippingMode !== "self_dropoff") return this.onOpenCourierHelp();
    this.setStep("self_ship", { shipWay: "self" });
  },

  onCopyShipCode() {
    const code = this.data.weaverShortCode ? `YT-${this.data.weaverShortCode}` : "";
    if (!code) return wx?.showToast?.({ title: "编号加载中，请稍后重试", icon: "none" });
    wx?.setClipboardData?.({ data: code });
    this.setData({ codeCopied: true });
  },

  async _submitPackage(kind: "work" | "seal", rawShipWay?: "pickup" | "self" | WxEvent) {
    const d = this.data;
    if (d.aftersaleFrozen) {
      return this.setData({ inlineError: d.aftersaleNoticeText || "买家已申请售后，当前暂不可提交" });
    }
    const reqWay: "pickup" | "self" = rawShipWay === "pickup" || rawShipWay === "self" ? rawShipWay : d.shipWay;
    const isSelfDropoffMp = d.channel === "mp_wechat" && d.shippingMode === "self_dropoff";
    if ((kind === "seal" || d.reviewMode === "skip") && isSelfDropoffMp && reqWay === "pickup") {
      this.setData({ inlineError: "你当前需要自己去驿站寄，请填好快递单号后再提交。" });
      if (d.step !== "self_ship" && d.step !== "front" && d.step !== "side") this.setStep("self_ship", { shipWay: "self" });
      return;
    }
    const shipWay: "pickup" | "self" = reqWay === "self" && d.shippingMode === "self_dropoff" ? "self" : "pickup";
    const tracking = d.selfDropoffTrackingNo.trim();
    const needsSeal = kind === "seal" || d.reviewMode === "skip";

    if (kind === "work" && (!d.frontOnScaleCard || !d.sidePlumpness)) return this.setData({ inlineError: "请补齐正面与侧面 2 张成品照。" });
    if (kind === "seal" && (!d.bagStickerCode || !d.sealedPhotoFileId)) return this.setData({ inlineError: "请先完成装袋扫码与封口照。" });
    if (needsSeal && shipWay === "self" && tracking.length < 6) return this.setData({ inlineError: "请填写完整的快递单号（至少 6 位）。" });

    await runBusy(this, async () => {
      await accumulateWeaverSubscribeQuota();
      const action = kind === "work" ? "weaver.submitFinishedWork" : "weaver.sealAndSubmit";
      const hashes = [d.frontImageHash, d.sideImageHash].filter((h) => Boolean(h && h.trim()));
      const payload =
        kind === "work"
          ? {
              packageId: d.packageId,
              photoSlots: { frontOnScaleCard: d.frontOnScaleCard, sidePlumpness: d.sidePlumpness },
              ...(hashes.length ? { imageHashes: hashes } : {}),
              bagStickerCode: d.reviewMode === "skip" ? d.bagStickerCode : undefined,
              sealedPhotoFileId: d.reviewMode === "skip" ? d.sealedPhotoFileId : undefined,
              pickupWindow: d.pickupWindow,
              selfDropoffTrackingNo: d.reviewMode === "skip" && shipWay === "self" && tracking ? tracking : undefined,
            }
          : {
              packageId: d.packageId,
              bagStickerCode: d.bagStickerCode,
              sealedPhotoFileId: d.sealedPhotoFileId,
              pickupWindow: d.pickupWindow,
              selfDropoffTrackingNo: shipWay === "self" ? tracking : undefined,
            };
      const res = await callWeaverCloud<{ nextStatus?: string; status?: string; expectedPickupText?: string; dispatchEligibleAt?: number }>(action, payload);
      if (this._unloaded) return;
      const nextStatus = res?.nextStatus || res?.status || (needsSeal ? "ready_to_ship" : "photo_review");
      const nextStep: SubmitStep =
        nextStatus === "photo_review" ? "photo_wait" : nextStatus === "manual_hold" ? "done" : d.channel === "douyin_online" ? "douyin_wait" : "done";
      this.setStep(nextStep, {
        status: nextStatus,
        ...(d.bagStickerCode ? { bagShortDisplay: shortBagTail(d.bagStickerCode) } : {}),
        ...(res?.expectedPickupText ? { expectedPickupText: res.expectedPickupText } : {}),
        ...(nextStep === "photo_wait" ? { photoState: "waiting" as const } : {}),
      });
    }, { startPatch: { shipWay }, fallbackErr: kind === "work" ? "提交失败，已保留照片请重试。" : "提交失败，请重试。" });
  },

  async _submitShipment(way: "pickup" | "self") {
    const kind = this.data.status === "making" && this.data.reviewMode === "skip" ? "work" : "seal";
    await this._submitPackage(kind, way);
  },

  onSubmitBareWorkOrMerged(e?: WxEvent) { return this._submitPackage("work", e); },
  onConfirmShip(e: WxEvent) { return this._submitShipment(e?.currentTarget?.dataset?.way === "self" ? "self" : "pickup"); },

  onReopenPickup() {
    if (this.data.status === "ready_to_ship" || this.data.status === "shipped") {
      return wx?.showToast?.({ title: "寄件单已提交，如需改单请联系客服", icon: "none" });
    }
    this.setStep(this.data.shippingMode === "self_dropoff" ? "self_ship" : "pickup");
  },

  onCallCourier() {
    const phone = String(this.data.courierPhone || "").trim();
    if (!phone) return;
    if (wx?.makePhoneCall) {
      wx.makePhoneCall({ phoneNumber: phone, fail: () => wx?.setClipboardData?.({ data: phone }) });
      return;
    }
    wx?.setClipboardData?.({ data: phone });
    wx?.showToast?.({ title: "已复制快递员电话", icon: "none" });
  },

  onReportCourierNoShow() {
    if (!this.data.packageId || this.data.reshipRequested || this.data.submitting) return;
    const submitNoShow = () => {
      void runBusy(this, async () => {
        const res = await callWeaverCloud<{ mode?: string; expectedPickupText?: string }>("weaver.reportCourierNoShow", {
          packageId: this.data.packageId,
        });
        if (this._unloaded) return;
        const nextEta = res?.expectedPickupText || "正在为您换另一家快递上门";
        this.setData({
          reshipRequested: true,
          expectedPickupText: nextEta,
          inlineError: "",
        });
        wx?.showToast?.({
          title: res?.mode === "escalated_to_admin" ? "已通知客服加急处理" : "已为您换另一家快递",
          icon: "success",
        });
      }, { fallbackErr: "提交失败，请稍后重试或联系客服。" });
    };
    if (wx?.showModal) {
      wx.showModal({
        title: "快递员没上门？",
        content: "确认后系统会自动取消原快递单，并为您换另一家快递上门取件。",
        confirmText: "换一家快递",
        cancelText: "再等等",
        success: (r) => {
          if (r?.confirm) submitNoShow();
        },
      });
      return;
    }
    submitNoShow();
  },

  onOpenCourierHelp() {
    wx?.navigateTo?.({ url: `/pages/tickets/index?relatedId=${encodeURIComponent(this.data.packageId)}&kind=${encodeURIComponent("快递没上门")}` });
  },
});
