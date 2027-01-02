import { accumulateWeaverSubscribeQuota, callWeaverCloud, fetchWeaverDashboard, isWeaverLocalDev, readErrorCode, readErrorMessage } from "../../utils/cloud";
import { computeLocalDouyinPickupEtaText, formatPackageForV10, safeDecodeQueryParam, shortBagTail, shouldShowLoadError } from "../../utils/format";
import { chooseAndUploadPhoto, createWeaverPage, formatAddrLine, nextReqSeq, runBusy, scanCodeWithFallback } from "../../utils/pageKit";
import { toCstDate } from "../../utils/sharedPrimitives";

type SubmitStep = "front" | "side" | "photo_wait" | "seal" | "pickup" | "self_ship" | "douyin_wait" | "done";
type PhotoSlotKey = "frontOnScaleCard" | "sidePlumpness" | "sealedPhotoFileId";
type ToggleFlag = "usePaperFallback" | "showManualBag" | "showManualDouyinTrack" | "manualTrackingOpen";

const ALLOWED_SLOTS = new Set<PhotoSlotKey>(["frontOnScaleCard", "sidePlumpness", "sealedPhotoFileId"]);
const SHIPPING_STEPS = new Set<SubmitStep>(["seal", "pickup", "self_ship", "douyin_wait", "done"]);
const INPUT_FIELDS = new Set(["bagStickerCode", "douyinScanInput", "selfDropoffTrackingNo"]);
const TOGGLE_FLAGS = new Set<ToggleFlag>(["usePaperFallback", "showManualBag", "showManualDouyinTrack", "manualTrackingOpen"]);
const isToggleFlag = (flag: string): flag is ToggleFlag => TOGGLE_FLAGS.has(flag as ToggleFlag);
const STEP_TITLES: Record<SubmitStep, string> = {
  front: "交成品照", side: "交成品照", photo_wait: "看照片结果", seal: "装袋并扫码",
  pickup: "预约上门取件", self_ship: "自己去寄", douyin_wait: "核对快递面单", done: "已安排寄出",
};
const SCAN_CFG: Record<string, { field: string; fallback: string; autoDouyin?: boolean }> = {
  bag: { field: "bagStickerCode", fallback: "showManualBag" },
  douyin: { field: "douyinScanInput", fallback: "showManualDouyinTrack", autoDouyin: true },
  waybill: { field: "selfDropoffTrackingNo", fallback: "manualTrackingOpen" },
};

const CARRIER_OPTIONS: ReadonlyArray<{ code: string; label: string }> = [
  { code: "zhongtong", label: "中通" },
  { code: "yuantong", label: "圆通" },
  { code: "yunda", label: "韵达" },
  { code: "shentong", label: "申通" },
  { code: "jtexpress", label: "极兔" },
  { code: "shunfeng", label: "顺丰" },
  { code: "ems", label: "邮政" },
  { code: "jd", label: "京东" },
];
const ALLOWED_CARRIERS = new Set(CARRIER_OPTIONS.map((c) => c.code));
const RETAKE_BOTH_PHOTOS_HINT = "请按上方提示调整后，重新拍正面和侧面两张新照片";
const REJECT_REASON_SPLIT_RE = /[\s、，,；;。．.·/／|｜+＋:：!！?？()（）【】[\]]+/;

function isTagOnlyRejectReason(rawReason: string, tags: readonly string[]): boolean {
  const cleanTags = tags.map((t) => t.trim()).filter(Boolean);
  if (!cleanTags.length) return false;
  const trimmed = rawReason.trim();
  if (!trimmed) return true;
  const stripped = trimmed
    .replace(/^[\s、，,；;。．.·/／|｜+＋:：!！?？()（）【】[\]]*/, "")
    .replace(/^需调整部位[:：]\s*/, "")
    .trim();
  if (!stripped) return true;
  const tagSet = new Set(cleanTags);
  if (tagSet.has(stripped)) return true;
  const tokens = stripped.split(REJECT_REASON_SPLIT_RE).filter(Boolean);
  return tokens.length === 0 || tokens.every((tok) => tagSet.has(tok));
}

function inferCarrierCodeFromTracking(rawTrackingNo: string): string {
  const clean = String(rawTrackingNo || "").trim().toUpperCase();
  if (!clean) return "";
  if (/^SF\d{10,15}$/.test(clean)) return "shunfeng";
  if (/^JD(?:VA|V|X)?[A-Z0-9]{9,16}$/.test(clean)) return "jd";
  if (/^YT\d{11,15}$/.test(clean)) return "yuantong";
  if (/^JT\d{11,15}$/.test(clean)) return "jtexpress";
  if (/^(?:E[A-Z]\d{9}CN|9[6789]\d{11})$/.test(clean)) return "ems";
  if (/^77\d{11,13}$/.test(clean)) return "shentong";
  if (/^(?:75|78)\d{10,12}$/.test(clean)) return "zhongtong";
  if (/^(?:31|43|46)\d{11,13}$/.test(clean)) return "yunda";
  return "";
}

function computeDynamicPickupWindows(nowMs = Date.now()): { windowOptions: string[]; defaultWindow: string } {
  const cst = toCstDate(nowMs);
  const mins = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  const options: string[] = [];
  if (mins < 9 * 60 + 30) options.push("今天 10:00-12:00");
  if (mins < 13 * 60 + 30) options.push("今天 14:00-16:00");
  if (mins < 15 * 60 + 30) options.push("今天 16:00-18:00");
  options.push("明天 09:00-11:00", "明天 14:00-16:00");
  return { windowOptions: options, defaultWindow: options[0]! };
}

createWeaverPage({
  _initialized: false,
  data: {
    submitting: false, isLocalDev: false, packageId: "", channel: "mp_wechat" as "mp_wechat" | "douyin_online",
    status: "making", reviewMode: "required", step: "front" as SubmitStep, photoState: "waiting" as "waiting" | "approved" | "rejected",
    photoManualCheck: false, isKeptStockQc: false, stockQcReviewStatus: "" as "" | "pending" | "needs_admin" | "rejected" | "approved",
    subscribed: false, usePaperFallback: false, showManualBag: false, bagRefillRequested: false, manualTrackingOpen: false,
    showManualDouyinTrack: false, codeCopied: false, weaverShortCode: "", packageTitle: "手工挂件", bagShortDisplay: "待贴号",
    boundTrackingNo: "", trackingLast4: "", shipmentStatus: "", pickupCode: "", expectedPickupText: "", douyinSealEtaText: "", courierName: "", courierPhone: "",
    reshipRequested: false, labelVerified: false, douyinScanInput: "", pickupAddrText: "请先选择取件地址",
    destArea: "以快递面单为准", nextOrderTitle: "", frontOnScaleCard: "", sidePlumpness: "", frontImageHash: "", sideImageHash: "",
    bagStickerCode: "", sealedPhotoFileId: "", pickupWindow: "明天 09:00-11:00", shippingMode: "auto_pickup" as "auto_pickup" | "self_dropoff",
    shipWay: "pickup" as "pickup" | "self", selfDropoffTrackingNo: "", selfDropoffCarrierCode: "", carrierOptions: CARRIER_OPTIONS,
    aftersaleFrozen: false, aftersaleNoticeText: "",
    hasRejectHint: false, rejectHeadline: "需要调整后重拍", rejectPartTagsText: "", rejectReasonText: RETAKE_BOTH_PHOTOS_HINT,
    inlineError: "", windowOptions: ["明天 09:00-11:00", "明天 14:00-16:00"],
  },

  onLoad(query: Record<string, string>) {
    this._initialized = true;
    const isLocalDev = isWeaverLocalDev(), status = safeDecodeQueryParam(query?.status) || "making";
    const channel: "mp_wechat" | "douyin_online" = safeDecodeQueryParam(query?.channel) === "douyin_online" ? "douyin_online" : "mp_wechat";
    const reqStep = safeDecodeQueryParam(query?.step) as SubmitStep;
    const step: SubmitStep = reqStep && STEP_TITLES[reqStep] ? reqStep
      : status === "awaiting_seal" ? "seal" : status === "photo_review" ? "photo_wait"
      : status === "ready_to_ship" ? (channel === "douyin_online" ? "douyin_wait" : "done") : "front";
    const winState = computeDynamicPickupWindows();
    this.setData({
      isLocalDev, packageId: safeDecodeQueryParam(query?.packageId), channel, status,
      isKeptStockQc: status === "cancelled_made",
      reviewMode: safeDecodeQueryParam(query?.reviewMode) || "required", step,
      weaverShortCode: isLocalDev ? "609205" : "", pickupAddrText: isLocalDev ? "浙江省嘉兴市南湖区南湖大道 188 号" : "请先选择取件地址",
      destArea: isLocalDev ? "江苏省苏州市" : "以快递面单为准", douyinSealEtaText: computeLocalDouyinPickupEtaText(), inlineError: "",
      windowOptions: winState.windowOptions, pickupWindow: winState.defaultWindow,
    });
    this.syncTitle(step);
    void this.hydrateContext({ useCache: true });
  },

  onShow() {
    if (!this._initialized) return;
    const winState = computeDynamicPickupWindows();
    const keepWindow = winState.windowOptions.includes(this.data.pickupWindow) ? this.data.pickupWindow : winState.defaultWindow;
    this.setData({
      douyinSealEtaText: computeLocalDouyinPickupEtaText(),
      windowOptions: winState.windowOptions,
      pickupWindow: keepWindow,
    });
    void this.hydrateContext({ useCache: true });
  },

  syncTitle(step: SubmitStep) { wx?.setNavigationBarTitle?.({ title: STEP_TITLES[step] || "交成品照" }); },
  setStep(step: SubmitStep, extraPatch: Record<string, unknown> = {}) { this.setData({ ...extraPatch, step, inlineError: "" }); this.syncTitle(step); },

  async hydrateContext(opts: { useCache?: boolean } = {}) {
    const isStale = nextReqSeq(this);
    try {
      const data = await fetchWeaverDashboard({ useCache: opts.useCache, silent: true });
      if (isStale()) return;
      const user = data.user, pkgs = data.packages || [];
      const curPkg = pkgs.find((p) => p._id === this.data.packageId);
      const completedStockHit = !curPkg
        ? (data.recentCompletedStockQc || []).find((it) => it.packageId === this.data.packageId) || null
        : null;
      const fmt = curPkg ? formatPackageForV10(curPkg) : null;
      const isPendingStockQc = Boolean(curPkg && curPkg.status === "cancelled_made" && curPkg.pendingStockQcAt);
      const nextMaking = pkgs.find((p) => p._id !== this.data.packageId && p.status === "making");
      const rawNo = String(user?.weaverNo || "").trim(), digits = rawNo.replace(/\D+/g, "");
      const weaverShortCode = /^[A-Z]{2}\d{5}$/i.test(rawNo) ? rawNo.toUpperCase() : digits ? digits.padStart(6, "6").slice(-6) : this.data.weaverShortCode;
      const channel: "mp_wechat" | "douyin_online" = fmt ? fmt.channel : this.data.channel;
      const bagCode = fmt?.bagQrCode || String(this.data.bagStickerCode || "").trim();
      const rejectTags = (isPendingStockQc
        ? (curPkg?.stockQcRejectPartTags || curPkg?.latestRejectPartTags || [])
        : (curPkg?.latestRejectPartTags || [])
      ).map((t) => String(t || "").trim()).filter(Boolean);
      const rawRejectReason = fmt?.rejectReasonText || "";
      const rejectReasonText = isTagOnlyRejectReason(rawRejectReason, rejectTags)
        ? RETAKE_BOTH_PHOTOS_HINT
        : rawRejectReason || RETAKE_BOTH_PHOTOS_HINT;
      const aftersaleState = fmt?.aftersaleState || "";
      const aftersaleFrozen = Boolean((aftersaleState && aftersaleState !== "resolved") || fmt?.earlyRefundPending);
      const aftersaleNoticeText = fmt?.earlyRefundPending ? "这单买家刚退单了，请先回到「干活」页选择处理方式"
        : aftersaleState === "pending_review" ? "买家已申请售后，暂不可封好寄出，请等客服通知"
        : aftersaleFrozen ? "买家已申请售后处理，暂不可继续操作寄出" : "";
      const resolvedTracking = curPkg ? (fmt?.boundTrackingNo || "") : String(this.data.boundTrackingNo || "").trim();
      const pickupCode = curPkg ? String(curPkg.shipmentPreview?.pickupCode || "").trim() : this.data.pickupCode;
      const starterKitPending = data.starterKit?.status === "pending_pack" || data.starterKit?.status === "shipped";
      const patch: Record<string, unknown> = {
        channel, shippingMode: user?.shippingMode === "self_dropoff" ? "self_dropoff" : "auto_pickup", weaverShortCode,
        packageTitle: fmt?.title || completedStockHit?.title || this.data.packageTitle, bagShortDisplay: shortBagTail(bagCode),
        ...(starterKitPending && !bagCode ? { showManualBag: true } : {}),
        pickupAddrText: formatAddrLine(data.defaultAddress) || this.data.pickupAddrText,
        destArea: fmt && (fmt.buyerProvince || fmt.buyerCity) ? `${fmt.buyerProvince}${fmt.buyerCity}` : this.data.destArea,
        nextOrderTitle: nextMaking?.itemsSnapshot?.[0]?.skuName || "", aftersaleFrozen, aftersaleNoticeText,
        hasRejectHint: Boolean(fmt?.hasRejectionHint),
        rejectHeadline: fmt?.hasRejectionHint ? "照片需要调整重拍" : this.data.rejectHeadline,
        rejectPartTagsText: fmt?.rejectTagsText || "",
        rejectReasonText,
        douyinSealEtaText: computeLocalDouyinPickupEtaText(),
        ...(bagCode && !this.data.bagStickerCode ? { bagStickerCode: bagCode } : {}),
        ...(curPkg
          ? {
              shipmentStatus: fmt?.shipmentStatus || "",
              boundTrackingNo: resolvedTracking,
              trackingLast4: resolvedTracking.length >= 4 ? resolvedTracking.slice(-4) : resolvedTracking,
              pickupCode,
              expectedPickupText: String(curPkg.shipmentPreview?.expectedPickupText || "").trim(),
              courierName: fmt?.courierName || "",
              courierPhone: fmt?.courierPhone || "",
              reshipRequested: Boolean(fmt?.reshipRequested),
              labelVerified: Boolean(fmt?.labelVerified),
              status: fmt?.status || this.data.status,
              reviewMode: fmt?.reviewMode || this.data.reviewMode,
              photoManualCheck: Boolean(fmt?.photoManualCheck),
              isKeptStockQc: isPendingStockQc,
              stockQcReviewStatus: isPendingStockQc ? (curPkg.stockQcReviewStatus || "") : "",
            }
          : completedStockHit
            ? {
                status: "cancelled_made",
                isKeptStockQc: true,
                stockQcReviewStatus: "approved",
                photoState: "approved" as const,
                photoManualCheck: false,
                inlineError: "",
              }
            : {}),
      };
      if (completedStockHit) {
        if (this.data.step !== "photo_wait") return this.setStep("photo_wait", patch);
        this.setData(patch);
        return;
      }
      if (isPendingStockQc) {
        const stockStatus = curPkg!.stockQcReviewStatus;
        if (this.data.step === "photo_wait") {
          if (stockStatus === "rejected") {
            patch.photoState = "rejected";
            patch.photoManualCheck = false;
            patch.inlineError = "";
          } else if (stockStatus === "pending" || stockStatus === "needs_admin") {
            patch.photoState = "waiting";
            patch.photoManualCheck = stockStatus === "needs_admin";
            patch.inlineError = "";
          } else {
            return this.setStep("front", patch);
          }
        } else if (SHIPPING_STEPS.has(this.data.step)) {
          return stockStatus === "pending" || stockStatus === "needs_admin"
            ? this.setStep("photo_wait", { ...patch, photoState: "waiting" as const, photoManualCheck: stockStatus === "needs_admin", inlineError: "" })
            : this.setStep("front", { ...patch, inlineError: "" });
        } else if (this.data.step === "front" && !this.data.frontOnScaleCard && !this.data.sidePlumpness && (stockStatus === "pending" || stockStatus === "needs_admin")) {
          return this.setStep("photo_wait", { ...patch, photoState: "waiting" as const, photoManualCheck: stockStatus === "needs_admin" });
        }
        this.setData(patch);
        return;
      }
      if (this.data.step === "photo_wait") {
        if (!curPkg) {
          patch.inlineError = "该订单状态已变更或已取消，请返回「干活」页查看最新状态。";
        } else if (curPkg.status === "awaiting_seal") {
          patch.photoState = "approved";
          patch.inlineError = "";
        } else if (curPkg.status === "making") {
          patch.photoState = "rejected";
          patch.inlineError = "";
        } else if (curPkg.status === "photo_review") {
          patch.photoState = "waiting";
          patch.inlineError = "";
        }
      }
      if (channel === "douyin_online" && curPkg?.status === "ready_to_ship" && ["front", "done", "pickup"].includes(this.data.step)) return this.setStep("douyin_wait", patch);
      if (this.data.step === "front" && !this.data.frontOnScaleCard && !this.data.sidePlumpness) {
        if (curPkg?.status === "awaiting_seal") return this.setStep("seal", patch);
        if (curPkg?.status === "photo_review") return this.setStep("photo_wait", { ...patch, photoState: "waiting" as const });
      }
      this.setData(patch);
    } catch (err: unknown) {
      if (!isStale() && shouldShowLoadError(err)) this.setData({ inlineError: readErrorMessage(err, "暂时无法同步订单状态，请稍后重试。") });
    }
  },

  onToggleFlag(e: WxEvent<{ value?: string; extra?: string }>) {
    const fromDetail = typeof e?.detail?.value === "string" ? e.detail.value : "";
    const useDetail = isToggleFlag(fromDetail);
    const flag = useDetail ? fromDetail : String(e?.currentTarget?.dataset?.flag || "");
    const forcedVal = useDetail ? e?.detail?.extra : e?.currentTarget?.dataset?.val;
    if (isToggleFlag(flag)) this.setData({ [flag]: forcedVal === "true" ? true : !this.data[flag], inlineError: "" });
  },
  onFieldInput(e: WxEvent<{ value?: string }>) {
    const field = String(e?.currentTarget?.dataset?.field || "");
    if (!INPUT_FIELDS.has(field)) return;
    const val = String(e?.detail?.value || "").trim();
    const inferred = field === "selfDropoffTrackingNo" ? inferCarrierCodeFromTracking(val) : "";
    this.setData({
      [field]: val,
      ...(inferred ? { selfDropoffCarrierCode: inferred } : {}),
      inlineError: "",
    });
  },
  onSelectCarrier(e: WxEvent<{ value?: string }>) {
    const fromDetail = typeof e?.detail?.value === "string" ? e.detail.value.trim() : "";
    const code = ALLOWED_CARRIERS.has(fromDetail) ? fromDetail : String(e?.currentTarget?.dataset?.code || "").trim();
    if (code) this.setData({ selfDropoffCarrierCode: code, inlineError: "" });
  },
  onGoStep(e: WxEvent<{ value?: string }>) {
    const fromDetail = typeof e?.detail?.value === "string" ? (e.detail.value as SubmitStep) : ("" as SubmitStep);
    const step = (STEP_TITLES[fromDetail] ? fromDetail : String(e?.currentTarget?.dataset?.step || "")) as SubmitStep;
    if (STEP_TITLES[step]) this.setStep(step);
  },

  onRequestBagRefill() {
    if (this.data.bagRefillRequested) return;
    return runBusy(this, async () => {
      await callWeaverCloud("weaver.submitTicket", { type: "yarn_issue", relatedId: this.data.packageId || undefined, content: "申请免费补领包装袋和封口贴" });
      if (this._unloaded) return;
      this.setData({ bagRefillRequested: true });
      wx?.showToast?.({ title: "已登记免费补领包装袋", icon: "success" });
    }, { fallbackErr: "登记补领失败，请稍后重试。" });
  },

  async onPickPhoto(e: WxEvent<{ value?: string }>) {
    const fromDetail = typeof e?.detail?.value === "string" ? e.detail.value : "";
    const slotKey = ALLOWED_SLOTS.has(fromDetail as PhotoSlotKey) ? fromDetail : String(e?.currentTarget?.dataset?.slot || "");
    if (!ALLOWED_SLOTS.has(slotKey as PhotoSlotKey)) return;
    const up = await chooseAndUploadPhoto(this, { makeCloudPath: () => `weaver-qc/${this.data.packageId}/${slotKey}-${Date.now()}.jpg`, withHash: slotKey !== "sealedPhotoFileId" });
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
    this.setStep("front", { frontOnScaleCard: "", sidePlumpness: "", frontImageHash: "", sideImageHash: "" });
  },
  async onSubscribeRemind() {
    if ((await accumulateWeaverSubscribeQuota({ force: true })) && !this._unloaded) {
      this.setData({ subscribed: true });
      wx?.showToast?.({ title: "已开启消息提醒", icon: "success" });
    }
  },
  onRefreshPhotoStatus() {
    return runBusy(this, async () => { await this.hydrateContext(); if (!this._unloaded) wx?.showToast?.({ title: "已刷新最新结果", icon: "none" }); }, { clearError: false });
  },
  onFinishToWork() { wx?.switchTab?.({ url: "/pages/work/index" }); },
  onOpenAddress() { wx?.navigateTo?.({ url: "/pages/address/index" }); },

  onScan(e: WxEvent<{ value?: string }>) {
    const fromDetail = typeof e?.detail?.value === "string" ? e.detail.value : "";
    const kind = SCAN_CFG[fromDetail] ? fromDetail : String(e?.currentTarget?.dataset?.kind || "");
    const cfg = SCAN_CFG[kind];
    if (!cfg) return;
    scanCodeWithFallback(this, {
      onResult: (code) => {
        if (cfg.autoDouyin && !code) return;
        const inferred = cfg.field === "selfDropoffTrackingNo" ? inferCarrierCodeFromTracking(code) : "";
        this.setData({
          [cfg.field]: code,
          ...(inferred ? { selfDropoffCarrierCode: inferred } : {}),
          inlineError: "",
        });
        if (cfg.autoDouyin) void this.submitDouyinTrackingNo(code);
      },
      onUnsupported: () => this.setData({ [cfg.fallback]: true }),
      onFail: () => this.setData({ [cfg.fallback]: true }),
    });
  },
  onUseDemoBagCode(e: WxEvent<{ value?: string }>) {
    const fromDetail = typeof e?.detail?.value === "string" ? e.detail.value.trim() : "";
    this.setData({ bagStickerCode: fromDetail || String(e?.currentTarget?.dataset?.code || "").trim() || "BAG-DEV-001", inlineError: "" });
  },

  async onNextToShip() {
    if (this.data.aftersaleFrozen) return this.setData({ inlineError: this.data.aftersaleNoticeText || "买家已申请售后，暂不可封好寄出" });
    if (!this.data.bagStickerCode) return this.setData({ inlineError: "请先完成第 1 步：扫一扫二维码包装袋" });
    if (!this.data.sealedPhotoFileId) return this.setData({ inlineError: "请再完成第 2 步：拍封好袋口的照片" });
    if (this.data.channel === "douyin_online") return this._submitShipment("pickup");
    if (this.data.channel === "mp_wechat" && this.data.shippingMode === "self_dropoff") return this.setStep("self_ship", { shipWay: "self" });
    this.setStep("pickup");
  },

  onSubmitManualDouyinTrack() { return this.submitDouyinTrackingNo(this.data.douyinScanInput); },

  async submitDouyinTrackingNo(rawTrackingNo: string) {
    const trackingNo = String(rawTrackingNo || "").trim();
    if (trackingNo.length < 6) return this.setData({ inlineError: "请输入完整的快递单号（至少 6 位）。" });
    await runBusy(this, async () => {
      try {
        const res = await callWeaverCloud("weaver.reportTrackingNo", { packageId: this.data.packageId, trackingNo }, { silent: true });
        if (this._unloaded) return;
        const resolved = res?.shipment?.trackingNo || trackingNo;
        this.setData({
          boundTrackingNo: resolved, trackingLast4: resolved.length >= 4 ? resolved.slice(-4) : resolved,
          douyinScanInput: resolved, labelVerified: true, showManualDouyinTrack: false, inlineError: "",
        });
        wx?.showToast?.({ title: "面单核对一致", icon: "success" });
      } catch (err: unknown) {
        const msg = readErrorMessage(err);
        const code = readErrorCode(err);
        if (code === "INVALID_STATE_TRANSITION" || /售后|退单|冻结|撤回/.test(msg)) {
          const notice = msg || "这笔订单已触发售后冻结，请勿贴单寄出，等待客服通知。";
          this.setData({ inlineError: notice, aftersaleFrozen: true, aftersaleNoticeText: notice });
          wx?.showToast?.({ title: "订单已冻结，请勿寄出", icon: "none" });
          return;
        }
        if (/不一致|尚未完成/.test(msg)) {
          let frozenHandled = false;
          const rev = await callWeaverCloud("weaver.verifyWaybillByTrackingNo", { trackingNo }, { silent: true }).catch((revErr: unknown) => {
            if (readErrorCode(revErr) === "INVALID_STATE_TRANSITION") {
              const notice = readErrorMessage(revErr, "这笔订单已触发售后冻结，请勿贴单寄出，等待客服通知。");
              this.setData({ inlineError: notice, aftersaleFrozen: true, aftersaleNoticeText: notice });
              wx?.showToast?.({ title: "订单已冻结，请勿寄出", icon: "none" });
              frozenHandled = true;
            }
            return null;
          });
          if (this._unloaded || frozenHandled) return;
          if (rev?.packageId && rev.packageId !== this.data.packageId) {
            const matchedBag = shortBagTail(rev.bagQrCode || rev.packageId);
            const frozenWarn = `这张面单属于另一袋（编号 ${matchedBag}${rev.skuSummary ? ` · ${rev.skuSummary}` : ""}），请改贴到那一袋，已为您核对标记。`;
            this.setData({ inlineError: frozenWarn });
            wx?.showToast?.({ title: `请贴到 ${matchedBag} 号袋`, icon: "none" });
            return;
          }
        }
        throw err;
      }
    }, { fallbackErr: "面单核对失败，请核对后再贴。" });
  },

  onSelectWindow(e: WxEvent<{ value?: string }>) {
    const fromDetail = typeof e?.detail?.value === "string" ? e.detail.value : "";
    const win = this.data.windowOptions.includes(fromDetail) ? fromDetail : String(e?.currentTarget?.dataset?.win || "");
    if (win) this.setData({ pickupWindow: win, inlineError: "" });
  },
  onGoSelfShip() { if (this.data.shippingMode !== "self_dropoff") return this.onOpenCourierHelp(); this.setStep("self_ship", { shipWay: "self" }); },
  onCopyShipCode() {
    const code = this.data.weaverShortCode ? `YT-${this.data.weaverShortCode}` : "";
    if (!code) return wx?.showToast?.({ title: "编号加载中，请稍后重试", icon: "none" });
    wx?.setClipboardData?.({ data: code });
    this.setData({ codeCopied: true });
  },

  async _submitPackage(kind: "work" | "seal", rawShipWay?: "pickup" | "self" | WxEvent) {
    const d = this.data;
    if (d.aftersaleFrozen) return this.setData({ inlineError: d.aftersaleNoticeText || "买家已申请售后，当前暂不可提交" });
    const isKeptStockQc = d.status === "cancelled_made";
    const reqWay: "pickup" | "self" = rawShipWay === "pickup" || rawShipWay === "self" ? rawShipWay : d.shipWay;
    if (!isKeptStockQc && (kind === "seal" || d.reviewMode === "skip") && d.channel === "mp_wechat" && d.shippingMode === "self_dropoff" && reqWay === "pickup") {
      this.setData({ inlineError: "你当前需要自己去驿站寄，请填好快递单号后再提交。" });
      if (d.step !== "self_ship" && d.step !== "front" && d.step !== "side") this.setStep("self_ship", { shipWay: "self" });
      return;
    }
    const shipWay: "pickup" | "self" = reqWay === "self" && d.shippingMode === "self_dropoff" ? "self" : "pickup";
    const tracking = d.selfDropoffTrackingNo.trim(), needsSeal = !isKeptStockQc && (kind === "seal" || d.reviewMode === "skip");
    const resolvedSelfCarrier = d.selfDropoffCarrierCode.trim() || inferCarrierCodeFromTracking(tracking);
    if (kind === "work" && (!d.frontOnScaleCard || !d.sidePlumpness)) return this.setData({ inlineError: "请补齐正面与侧面 2 张成品照。" });
    if (kind === "seal" && (!d.bagStickerCode || !d.sealedPhotoFileId)) return this.setData({ inlineError: "请先完成装袋扫码与封口照。" });
    if (needsSeal && shipWay === "self" && tracking.length < 6) return this.setData({ inlineError: "请填写完整的快递单号（至少 6 位）。" });
    if (needsSeal && shipWay === "self" && !resolvedSelfCarrier) return this.setData({ inlineError: "请先点选寄出的快递公司。" });
    await runBusy(this, async () => {
      await accumulateWeaverSubscribeQuota();
      const hashes = [d.frontImageHash, d.sideImageHash].filter((h) => Boolean(h && h.trim()));
      const workRes = kind === "work"
        ? await callWeaverCloud("weaver.submitFinishedWork", {
            packageId: d.packageId, photoSlots: { frontOnScaleCard: d.frontOnScaleCard, sidePlumpness: d.sidePlumpness },
            ...(hashes.length ? { imageHashes: hashes } : {}),
            bagStickerCode: !isKeptStockQc && d.reviewMode === "skip" ? d.bagStickerCode : undefined,
            sealedPhotoFileId: !isKeptStockQc && d.reviewMode === "skip" ? d.sealedPhotoFileId : undefined,
            pickupWindow: isKeptStockQc ? undefined : d.pickupWindow,
            selfDropoffTrackingNo: !isKeptStockQc && d.reviewMode === "skip" && shipWay === "self" && tracking ? tracking : undefined,
            ...(!isKeptStockQc && d.reviewMode === "skip" && shipWay === "self" && resolvedSelfCarrier ? { selfDropoffCarrierCode: resolvedSelfCarrier } : {}),
          })
        : null;
      const sealRes = kind === "seal"
        ? await callWeaverCloud("weaver.sealAndSubmit", {
            packageId: d.packageId, bagStickerCode: d.bagStickerCode, sealedPhotoFileId: d.sealedPhotoFileId, pickupWindow: d.pickupWindow,
            selfDropoffTrackingNo: shipWay === "self" ? tracking : undefined,
            ...(shipWay === "self" && resolvedSelfCarrier ? { selfDropoffCarrierCode: resolvedSelfCarrier } : {}),
          })
        : null;
      if (this._unloaded) return;
      const nextStatus = (workRes?.nextStatus ?? sealRes?.status) || (needsSeal ? "ready_to_ship" : "photo_review");
      const becameKeptStockQc = isKeptStockQc || nextStatus === "cancelled_made";
      const boundBagQrCode = (workRes?.bagQrCode ?? sealRes?.bagQrCode) || d.bagStickerCode;
      const expectedPickupText = workRes?.expectedPickupText ?? sealRes?.expectedPickupText;
      const nextStep: SubmitStep =
        nextStatus === "photo_review" || becameKeptStockQc ? "photo_wait"
          : nextStatus === "awaiting_seal" ? "seal"
          : nextStatus === "manual_hold" ? "done"
          : d.channel === "douyin_online" ? "douyin_wait" : "done";
      const keptStockSubmittedStatus = workRes?.reviewId
        ? (workRes?.duplicateFlagged ? "needs_admin" as const : "pending" as const)
        : "approved" as const;
      this.setStep(nextStep, {
        status: nextStatus,
        isKeptStockQc: becameKeptStockQc,
        ...(boundBagQrCode ? { bagStickerCode: boundBagQrCode, bagShortDisplay: shortBagTail(boundBagQrCode) } : {}),
        ...(resolvedSelfCarrier ? { selfDropoffCarrierCode: resolvedSelfCarrier } : {}),
        ...(expectedPickupText ? { expectedPickupText } : {}),
        ...(nextStep === "photo_wait"
          ? {
              photoState: becameKeptStockQc && !workRes?.reviewId ? ("approved" as const) : ("waiting" as const),
              photoManualCheck: Boolean(workRes?.duplicateFlagged),
              stockQcReviewStatus: becameKeptStockQc ? keptStockSubmittedStatus : "",
            }
          : {}),
      });
      if (becameKeptStockQc && workRes?.reviewId && !workRes?.duplicateFlagged && d.reviewMode !== "required") {
        await this.hydrateContext({ useCache: false });
      }
    }, { startPatch: { shipWay }, fallbackErr: kind === "work" ? "提交失败，已保留照片请重试。" : "提交失败，请重试。" });
  },

  _submitShipment(way: "pickup" | "self") {
    if (this.data.status === "cancelled_made") return this._submitPackage("work", way);
    return this._submitPackage(this.data.status === "making" && this.data.reviewMode === "skip" ? "work" : "seal", way);
  },
  onSubmitBareWorkOrMerged(e?: WxEvent) { return this._submitPackage("work", e); },
  onConfirmShip(e: WxEvent) { return this._submitShipment(e?.currentTarget?.dataset?.way === "self" ? "self" : "pickup"); },

  onReopenPickup() {
    if (this.data.status === "ready_to_ship" || this.data.status === "shipped") return wx?.showToast?.({ title: "寄件单已提交，如需改单请联系客服", icon: "none" });
    this.setStep(this.data.shippingMode === "self_dropoff" ? "self_ship" : "pickup");
  },

  onCallCourier() {
    const phone = String(this.data.courierPhone || "").trim();
    if (!phone) return;
    if (wx?.makePhoneCall) return wx.makePhoneCall({ phoneNumber: phone, fail: () => wx?.setClipboardData?.({ data: phone }) });
    wx?.setClipboardData?.({ data: phone });
    wx?.showToast?.({ title: "已复制快递员电话", icon: "none" });
  },

  onReportCourierNoShow() {
    if (!this.data.packageId || this.data.reshipRequested || this.data.submitting) return;
    const isDouyin = this.data.channel === "douyin_online";
    const submit = () => void runBusy(this, async () => {
      const res = await callWeaverCloud("weaver.reportCourierNoShow", { packageId: this.data.packageId });
      if (this._unloaded) return;
      this.setData({ reshipRequested: true, expectedPickupText: res?.expectedPickupText || "已通知客服为您加急处理，请留意电话", inlineError: "" });
      wx?.showToast?.({ title: res?.mode === "escalated_to_admin" || isDouyin ? "已通知客服加急处理" : "已重新安排上门取件", icon: "success" });
      await this.hydrateContext();
    }, { fallbackErr: "提交失败，请稍后重试或联系客服。" });
    if (wx?.showModal) {
      wx.showModal({
        title: "快递员没上门？",
        content: isDouyin ? "确认后会立即通知客服与系统跟进重约上门取件，请留意电话。" : "确认后会取消原约件并为您重新安排上门取件。",
        confirmText: "通知加急处理",
        cancelText: "再等等",
        success: (r) => { if (r?.confirm) submit(); },
      });
    } else submit();
  },

  onOpenCourierHelp() { wx?.navigateTo?.({ url: `/pages/tickets/index?relatedId=${encodeURIComponent(this.data.packageId)}&kind=${encodeURIComponent("快递没上门")}` }); },
  onOpenPhotoHelp() { wx?.navigateTo?.({ url: `/pages/tickets/index?relatedId=${encodeURIComponent(this.data.packageId)}&kind=${encodeURIComponent("其他问题")}` }); },
}, { suppressPickerOnShow: true });
