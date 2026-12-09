import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  ensureWeaverLoggedIn,
  fetchWeaverDashboard,
  getWeaverLocalOpenid,
  isWeaverLocalDev,
  normalizePhoneDigits,
  type WeaverAddressDoc,
} from "../../utils/cloud";
import { WEAVER_APP_VERSION_TEXT, shouldShowLoadError } from "../../utils/format";
import {
  chooseAndUploadPhoto,
  createFiveTapTrigger,
  formatAddrLine,
  nextReqSeq,
  pickWeChatAddress,
  runBusy,
  scanCodeWithFallback,
  validateAddressFields,
} from "../../utils/pageKit";

const STEP_ORDER = ["welcome", "region", "years", "daily_time", "portfolio"] as const;
type WizardStep = (typeof STEP_ORDER)[number];

const MUSHROOM_STITCHES = [
  { r: "R1", t: "红线环起 6 短针" },
  { r: "R2", t: "每针加 1 针，共 12 针" },
  { r: "R3", t: "隔 1 针加 1 针，共 18 针" },
  { r: "R4", t: "不加不减钩 2 圈，成圆润菌盖" },
  { r: "R5", t: "换米白线钩内半针 12 短针做菌柄" },
  { r: "R6", t: "塞棉收口藏线，留好小蘑菇别拆" },
];

const reviewerEntry = createFiveTapTrigger("versionTapHint");

function addrSummary(addr: WeaverAddressDoc) {
  const full = formatAddrLine(addr);
  const digits = String(addr.contactPhone || "").replace(/\D+/g, "");
  const masked = digits.length === 11 ? `${digits.slice(0, 3)}****${digits.slice(-4)}` : digits || "未填写";
  const contact = addr.contactName ? `${addr.contactName} ${masked}` : masked;
  return {
    addrFullText: full,
    addrSummaryLine: full ? `${contact} · ${full.length > 20 ? `${full.slice(0, 20)}…` : full}` : "请补充收货地址和联系电话",
  };
}

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _inNativePicker: false,
  _suppressNextOnShow: false,
  _userEdited: false,
  _userId: "",

  data: {
    submitting: false,
    isLocalDev: false,
    versionText: WEAVER_APP_VERSION_TEXT,
    versionTapHint: "",
    funnelStage: "apply_entry",
    wizardStep: "welcome" as WizardStep,
    stepNum: 1,
    stepTotal: STEP_ORDER.length,
    loggedIn: false,
    portfolioSubmitted: false,
    portfolioApproved: false,
    portfolioRejected: false,
    portfolioRejectReason: "",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    ageConfirmed: true,
    crochetYears: "",
    dailyCapacityMin: 240,
    quizCorrectCount: 8,
    portfolioPhotoFileIds: [] as string[],
    examSampleCode: "EXAM-SAMPLE-NON-SALE-01",
    trialSubmitted: false,
    trialRejected: false,
    trialRejectReason: "",
    canReapply: false,
    trialSubStep: "guide" as "guide" | "photos",
    trialFrontPhoto: "",
    trialSidePhoto: "",
    mushroomStitches: MUSHROOM_STITCHES,
    sampleSubStep: "pickup" as "pickup" | "manual_addr" | "self",
    sampleShippingMode: "",
    sampleTrackingNo: "",
    samplePickupWindow: "今天 14:00-16:00",
    samplePickupCode: "",
    sampleShippedAt: 0,
    sampleWarehouseName: "无限天真收件处",
    sampleWarehousePhone: "13805718899",
    sampleWarehouseAddr: "浙江省杭州市滨江区江南大道 3 号楼 204",
    sampleAddrCopied: false,
    selfTrackingInput: "",
    pickupWindowOptions: ["今天 14:00-16:00", "明天 09:00-11:00", "明天 14:00-16:00"],
    contractVersion: "v2026.11",
    contractAgreed: false,
    showFullContract: false,
    onboardStep: "contract" as "address" | "contract",
    startedWithoutAddress: false,
    manualAddrMode: false,
    hasSavedAddress: false,
    addressId: "",
    contactName: "",
    contactPhone: "",
    phoneTail4: "",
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
  onLoad() { this._unloaded = false; },

  onShow() {
    this._unloaded = false;
    reviewerEntry.reset(this);
    if (this._suppressNextOnShow) {
      this._suppressNextOnShow = false;
      return;
    }
    const dev = isWeaverLocalDev();
    if (this.data.isLocalDev !== dev || this.data.versionTapHint) this.setData({ isLocalDev: dev, versionTapHint: "" });
    void this.syncStage({ useCache: true });
  },

  onHide() {
    if (this._inNativePicker) this._suppressNextOnShow = true;
    reviewerEntry.reset(this, true);
  },

  onUnload() {
    this._unloaded = true;
    reviewerEntry.reset(this);
  },
  onTapVersionFooter() { reviewerEntry.tap(this); },

  onSetState(e: WxEvent) {
    const ds = e?.currentTarget?.dataset;
    const key = String(ds?.k || "");
    if (!key) return;
    const val = ds?.v === "true" ? true : ds?.v === "false" ? false : ds?.v;
    const patch: Record<string, any> = { [key]: val, inlineError: "" };
    if (ds?.k2) patch[String(ds.k2)] = ds.v2 === "false" ? false : ds.v2;
    this.setData(patch);
  },

  async syncStage(opts?: { useCache?: boolean } | any) {
    const isStale = nextReqSeq(this);
    try {
      const res = await fetchWeaverDashboard({ useCache: Boolean(opts?.useCache === true), silent: true });
      if (isStale()) return;
      const user = res?.user;
      if (user?._id) this._userId = String(user._id);
      const funnel = res?.funnel || null;
      const stage = funnel?.stage || user?.funnelStage || "apply_entry";
      const addr = res?.defaultAddress || null;
      const hasAddr = Boolean(addr?.detail && addr.contactPhone);
      const contactName = addr?.contactName || user?.realName || this.data.contactName || "";
      const contactPhone = normalizePhoneDigits(addr?.contactPhone || user?.phone || this.data.contactPhone || "");
      const province = addr?.province || this.data.province || "浙江省";
      const city = addr?.city || this.data.city || "杭州市";
      const district = addr?.district || this.data.district || "西湖区";
      const addrDetail = addr?.detail || this.data.addrDetail || "";
      const wh = funnel?.sampleWarehouse;
      const pRej = Boolean(funnel?.portfolioRejected);
      const tRej = Boolean(funnel?.trialRejected || funnel?.trialReviewStatus === "rejected");
      const jumpPortfolio = stage === "apply_entry" && pRej && (!this.data.portfolioRejected || this.data.wizardStep === "welcome");

      this.setData({
        loggedIn: true,
        funnelStage: stage,
        portfolioSubmitted: Boolean(funnel?.portfolioSubmitted) && !pRej,
        portfolioApproved: Boolean(funnel?.portfolioApproved) && !pRej,
        portfolioRejected: pRej,
        portfolioRejectReason: pRej ? String(funnel?.portfolioRejectReason || "").trim() : "",
        ...(jumpPortfolio ? { wizardStep: "portfolio" as WizardStep, stepNum: STEP_ORDER.length } : {}),
        examSampleCode: funnel?.examSampleCode || this.data.examSampleCode,
        trialSubmitted: stage === "rejected" ? false : Boolean(funnel?.trialSubmitted) && !tRej,
        trialRejected: tRej,
        trialRejectReason: tRej ? String(funnel?.trialRejectReason || "").trim() : "",
        canReapply: Boolean(funnel?.canReapply),
        sampleShippingMode: funnel?.sampleShippingMode || "",
        sampleTrackingNo: funnel?.sampleTrackingNo || "",
        samplePickupWindow: funnel?.samplePickupWindow || this.data.samplePickupWindow,
        samplePickupCode: funnel?.samplePickupCode || "",
        sampleShippedAt: Number(funnel?.sampleShippedAt || 0),
        ...(wh ? { sampleWarehouseName: wh.contactName || this.data.sampleWarehouseName, sampleWarehousePhone: wh.contactPhone || this.data.sampleWarehousePhone, sampleWarehouseAddr: formatAddrLine(wh) } : {}),
        ...(this._userEdited
          ? {}
          : {
              hasSavedAddress: hasAddr,
              addressId: addr?._id || this.data.addressId,
              contactName,
              contactPhone,
              phoneTail4: contactPhone.length >= 4 ? contactPhone.slice(-4) : this.data.phoneTail4,
              province,
              city,
              district,
              addrDetail,
              ...addrSummary({ contactName, contactPhone, province, city, district, detail: addrDetail }),
            }),
        ...(stage === "pending_contract" && !this._userEdited ? { startedWithoutAddress: !hasAddr, onboardStep: hasAddr ? "contract" : "address" } : {}),
        inlineError: "",
      });
    } catch (err: any) {
      if (isStale()) return;
      const code = String(err?.code || "");
      if (code === "PHONE_REQUIRED" || code === "UNAUTHORIZED") this.setData({ loggedIn: false });
      else if (shouldShowLoadError(err)) this.setData({ inlineError: err?.message || "暂时无法获取进度，请稍后重试。" });
    }
  },

  goStep(step: WizardStep, extra: Record<string, any> = {}) {
    const idx = STEP_ORDER.indexOf(step);
    this.setData({ ...extra, wizardStep: step, stepNum: idx >= 0 ? idx + 1 : 1, inlineError: "" });
  },

  onBackStep() {
    const idx = STEP_ORDER.indexOf(this.data.wizardStep as WizardStep);
    if (idx > 0) this.goStep(STEP_ORDER[idx - 1]!);
  },

  async _completeEntry(loginFn: () => Promise<boolean>, fallbackErr: string) {
    await runBusy(this, async () => {
      if (await loginFn()) {
        if (this._unloaded) return;
        this.setData({ loggedIn: true });
        await this.syncStage();
        if (this._unloaded) return;
      }
      this.setData({ ageConfirmed: true });
      if ((this.data.funnelStage === "apply_entry" || this.data.funnelStage === "none") && !this.data.portfolioSubmitted) this.goStep("region");
    }, { fallbackErr });
  },

  async onGetPhoneNumber(e: any) {
    const code = e?.detail?.code;
    if (!code) return this.setData({ inlineError: "需要验证微信手机号才能继续报名，请重试。" });
    await this._completeEntry(async () => {
      await callWeaverCloud("auth.login", { phoneCode: code });
      return true;
    }, "登录失败，请稍后重试。");
  },

  async onQuickStart() {
    await this._completeEntry(async () => {
      if (this.data.loggedIn || !this.data.isLocalDev) return false;
      const oid = getWeaverLocalOpenid();
      let demoPhone = "13900008888";
      if (oid && oid !== "oid_w_new_01") {
        let h = 0;
        for (let i = 0; i < oid.length; i++) h = (h * 31 + oid.charCodeAt(i)) >>> 0;
        demoPhone = `139${String(h % 100000000).padStart(8, "0")}`;
      }
      await ensureWeaverLoggedIn(demoPhone, "本地测试报名");
      return true;
    }, "请先完成微信一键登录。");
  },

  onRegionChange(e: any) {
    const val = e.detail.value || [];
    this._userEdited = true;
    this.setData({ province: val[0] || "浙江省", city: val[1] || "杭州市", district: val[2] || this.data.district, inlineError: "" });
  },

  onNextAfterRegion() {
    if (!this.data.province || !this.data.city) return this.setData({ inlineError: "请先选择你所在的省和市。" });
    this.goStep("years");
  },

  onSelectYears(e: any) { this.goStep("daily_time", { crochetYears: String(e.currentTarget?.dataset?.val || "") }); },
  onSelectDailyTime(e: any) { this.goStep("portfolio", { dailyCapacityMin: Number(e.currentTarget?.dataset?.min || 240) }); },

  async onUploadPortfolio() {
    const uid = (this._userId || "u").replace(/[^A-Za-z0-9_-]/g, "");
    const ts = Date.now();
    const up = await chooseAndUploadPhoto(this, {
      count: 3,
      makeCloudPath: (i) => `funnel-portfolio/${uid}-${ts}-${i}-${Math.random().toString(36).slice(2, 7)}.jpg`,
    });
    if (up?.fileIds.length) this.setData({ portfolioPhotoFileIds: [...this.data.portfolioPhotoFileIds, ...up.fileIds].slice(-3) });
  },

  async onSubmitStep1() {
    if (this.data.portfolioPhotoFileIds.length < 3) {
      return this.setData({ inlineError: `还需要再传 ${3 - this.data.portfolioPhotoFileIds.length} 张钩织作品照（共需 3 张）。` });
    }
    await runBusy(this, async () => {
      await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.funnelStep1", {
        province: this.data.province,
        city: this.data.city,
        ageConfirmed: true,
        quizCorrectCount: this.data.quizCorrectCount,
        portfolioPhotoFileIds: this.data.portfolioPhotoFileIds,
      });
      if (this._unloaded) return;
      if (!res?.passedQuizAndRegion && res?.reason) this.setData({ inlineError: res.reason });
      else wx?.showToast?.({ title: "作品已收到", icon: "success" });
      await this.syncStage();
    }, { fallbackErr: "提交失败，已保留照片请重试。" });
  },

  async onPickTrialPhoto(e: any) {
    const slot = String(e.currentTarget?.dataset?.slot || "front");
    const uid = (this._userId || "u").replace(/[^A-Za-z0-9_-]/g, "");
    const up = await chooseAndUploadPhoto(this, {
      makeCloudPath: () => `funnel-trial/${uid}-${slot}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`,
    });
    const photo = up?.fileIds[0];
    if (photo) this.setData(slot === "front" ? { trialFrontPhoto: photo } : { trialSidePhoto: photo });
  },

  async onSubmitTrialPhotos() {
    const { trialFrontPhoto, trialSidePhoto } = this.data;
    if (!trialFrontPhoto || !trialSidePhoto) return this.setData({ inlineError: "请拍齐小蘑菇正面和侧面共 2 张照片" });
    await runBusy(this, async () => {
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.submitTrialPhotos", { frontPhotoFileId: trialFrontPhoto, sidePhotoFileId: trialSidePhoto });
      if (this._unloaded) return;
      this.setData({ trialSubmitted: true, trialRejected: false, trialRejectReason: "" });
      wx?.showToast?.({ title: "小蘑菇照片已提交", icon: "success" });
    }, { fallbackErr: "提交失败，已保留照片请重试。" });
  },

  async onUnlockExamSample() {
    await runBusy(this, async () => {
      const res = await callWeaverCloud("weaver.unlockExamSample", {});
      if (this._unloaded) return;
      this.setData({ funnelStage: res.stage, examSampleCode: res.examSampleCode || "EXAM-SAMPLE-NON-SALE-01" });
      wx?.showToast?.({ title: "试钩图解已打开", icon: "success" });
    }, { fallbackErr: "暂时还不能进入试钩，请等待查看完成。" });
  },

  _validateCurrentAddr(minNameLen: number, nameMsg?: string) {
    return validateAddressFields(
      { contactName: this.data.contactName, contactPhone: this.data.contactPhone, detail: this.data.addrDetail },
      { minNameLen, minDetailLen: 4, nameMsg },
    );
  },

  _addrPayload(v: { contactName: string; contactPhone: string; detail: string }) {
    const { addressId, province, city, district } = this.data;
    return { ...(addressId ? { addressId } : {}), contactName: v.contactName, contactPhone: v.contactPhone, province, city, district, detail: v.detail };
  },

  onConfirmSampleManualAddr() {
    const v = this._validateCurrentAddr(2, "请填写取件人姓名（至少 2 个字）");
    if (!v.ok) return this.setData({ inlineError: v.error });
    this._userEdited = true;
    const { province, city, district } = this.data;
    this.setData({
      contactName: v.contactName,
      contactPhone: v.contactPhone,
      addrDetail: v.detail,
      hasSavedAddress: true,
      ...addrSummary({ contactName: v.contactName, contactPhone: v.contactPhone, province, city, district, detail: v.detail }),
      sampleSubStep: "pickup",
      inlineError: "",
    });
  },

  async _chooseWeChatAddress(mode: "sample" | "onboard") {
    const chosen = await pickWeChatAddress(this, {
      fallbackRegion: { province: this.data.province, city: this.data.city, district: this.data.district },
      onUnsupported: () => this.setData(
        mode === "sample"
          ? { sampleSubStep: "manual_addr", inlineError: "当前环境暂不支持微信地址簿，请在下方填写。" }
          : { manualAddrMode: true, inlineError: "当前环境暂不支持微信地址簿，请在下方手动填写。" },
      ),
    });
    if (!chosen) return;
    this._userEdited = true;
    this.setData({
      contactName: chosen.contactName,
      contactPhone: chosen.contactPhone,
      province: chosen.province,
      city: chosen.city,
      district: chosen.district,
      addrDetail: chosen.detail,
      ...(mode === "sample"
        ? {
            phoneTail4: chosen.contactPhone.length >= 4 ? chosen.contactPhone.slice(-4) : this.data.phoneTail4,
            hasSavedAddress: Boolean(chosen.contactName && chosen.contactPhone && chosen.detail),
            ...addrSummary(chosen),
            sampleSubStep: "pickup",
          }
        : {}),
    });
    if (mode === "onboard") await this.onSaveOnboardAddress();
  },

  onChooseWeChatAddressForSample() { return this._chooseWeChatAddress("sample"); },
  onChooseWeChatAddressForOnboard() { return this._chooseWeChatAddress("onboard"); },

  async onSubmitSamplePickup() {
    const v = this._validateCurrentAddr(1);
    if (!v.ok) return this.setData({ inlineError: "请先选择或填写完整的取件家庭地址" });
    await runBusy(this, async () => {
      await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.scheduleSampleShipment", { mode: "auto_pickup", pickupWindow: this.data.samplePickupWindow, ...this._addrPayload(v) });
      if (this._unloaded) return;
      this._userEdited = false;
      const addrId = String(res?.addressId || res?.senderAddress?._id || "").trim();
      this.setData({
        ...(addrId ? { addressId: addrId } : {}),
        sampleShippingMode: "auto_pickup",
        sampleTrackingNo: res?.trackingNo || res?.funnel?.sampleTrackingNo || "",
        samplePickupCode: res?.pickupCode || res?.funnel?.samplePickupCode || "",
        sampleShippedAt: Number(res?.funnel?.sampleShippedAt || Date.now()),
        hasSavedAddress: true,
      });
      wx?.showToast?.({ title: "已预约快递上门取件", icon: "success" });
    }, { fallbackErr: "预约失败，请重试或改用自己去寄。" });
  },

  onCopyWarehouseAddr() {
    wx?.setClipboardData?.({ data: `${this.data.sampleWarehouseName} ${this.data.sampleWarehousePhone} ${this.data.sampleWarehouseAddr}` });
    this.setData({ sampleAddrCopied: true });
    wx?.showToast?.({ title: "已复制收件地址", icon: "success" });
  },

  onScanSampleWaybill() {
    scanCodeWithFallback(this, {
      onResult: (code) => this.setData({ selfTrackingInput: code, inlineError: "" }),
      onUnsupported: () => this.setData({ inlineError: "当前环境不支持扫码，请在下方输入快递单号" }),
    });
  },

  async onSubmitSampleSelfDropoff() {
    const trackingNo = this.data.selfTrackingInput.trim();
    if (trackingNo.length < 6) return this.setData({ inlineError: "请填写完整的快递单号（至少 6 位）" });
    await runBusy(this, async () => {
      await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.scheduleSampleShipment", { mode: "self_dropoff", trackingNo });
      if (this._unloaded) return;
      this.setData({ sampleShippingMode: "self_dropoff", sampleTrackingNo: trackingNo, sampleShippedAt: Number(res?.funnel?.sampleShippedAt || Date.now()) });
      wx?.showToast?.({ title: "快递单号已提交", icon: "success" });
    }, { fallbackErr: "提交单号失败，请检查后重试。" });
  },

  onBackOnboard() {
    this.setData({ inlineError: "" });
    if (this.data.onboardStep === "address") {
      if (this.data.manualAddrMode) return this.setData({ manualAddrMode: false });
      if (this.data.hasSavedAddress) this.setData({ onboardStep: "contract" });
    } else if (this.data.startedWithoutAddress) {
      this.setData({ onboardStep: "address", manualAddrMode: false });
    }
  },

  onFieldInput(e: any) {
    const field = String(e.currentTarget?.dataset?.field || "");
    const raw = String(e.detail?.value || "");
    if (field === "selfTrackingInput") return this.setData({ selfTrackingInput: raw.trim(), inlineError: "" });
    if (field !== "contactName" && field !== "contactPhone" && field !== "addrDetail") return;
    this._userEdited = true;
    this.setData({ [field]: field === "contactPhone" ? raw.replace(/\D+/g, "").slice(0, 11) : raw, inlineError: "" });
  },

  async onSaveOnboardAddress() {
    const v = this._validateCurrentAddr(2, "请填写收件人姓名（至少 2 个字）");
    if (!v.ok) return this.setData({ inlineError: v.error });
    await runBusy(this, async () => {
      const payload = this._addrPayload(v);
      const saved = await callWeaverCloud("weaver.saveAddress", { ...payload, isDefault: true });
      if (this._unloaded) return;
      this._userEdited = false;
      this.setData({ addressId: saved._id || this.data.addressId, hasSavedAddress: true, manualAddrMode: false, ...addrSummary(payload), onboardStep: "contract" });
      wx?.showToast?.({ title: "地址已保存", icon: "success" });
    }, { fallbackErr: "地址保存失败，请检查后重试。" });
  },

  onToggleContractAgree() { this.setData({ contractAgreed: !this.data.contractAgreed, inlineError: "" }); },

  async onTapSignContract() {
    if (!this.data.hasSavedAddress) return this.setData({ onboardStep: "address", inlineError: "请先确认新手包收货地址和联系电话" });
    if (!this.data.contractAgreed) return this.setData({ inlineError: "请先勾选同意以上合作协议" });
    await this.onSignContract();
  },

  async onSignContract() {
    await runBusy(this, async () => {
      await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.signContract", { contractVersion: this.data.contractVersion, dailyCapacityMin: this.data.dailyCapacityMin });
      if (this._unloaded) return;
      this.setData({ funnelStage: res.funnelStage || "approved" });
      wx?.showToast?.({ title: "开通成功，可以接单啦", icon: "success" });
    }, { fallbackErr: "确认失败，请稍后重试。" });
  },

  onReapplyFunnel() {
    this.setData({
      funnelStage: "apply_entry",
      wizardStep: "region" as WizardStep,
      stepNum: 2,
      portfolioSubmitted: false,
      portfolioApproved: false,
      portfolioRejected: false,
      portfolioRejectReason: "",
      portfolioPhotoFileIds: [],
      trialSubmitted: false,
      trialRejected: false,
      trialRejectReason: "",
      canReapply: false,
      inlineError: "",
    });
  },

  onGoWorkbench() { wx?.switchTab?.({ url: "/pages/workbench/index" }); },
  onOpenBankCard() { wx?.navigateTo?.({ url: "/pages/bank-card/index" }); },
});
