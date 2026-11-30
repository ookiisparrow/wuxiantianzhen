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
type TrialSubStep = "guide" | "photos";
type SampleSubStep = "pickup" | "manual_addr" | "self";
type OnboardStep = "address" | "contract";

const MUSHROOM_STITCHES = [
  { r: "R1", t: "红线环起 6 短针" },
  { r: "R2", t: "每针加 1 针，共 12 针" },
  { r: "R3", t: "隔 1 针加 1 针，共 18 针" },
  { r: "R4", t: "不加不减钩 2 圈，成圆润菌盖" },
  { r: "R5", t: "换米白线钩内半针 12 短针做菌柄" },
  { r: "R6", t: "塞棉收口藏线，留好小蘑菇别拆" },
];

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
    portfolioSubmitted: false,
    portfolioApproved: false,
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
    trialSubStep: "guide" as TrialSubStep,
    trialFrontPhoto: "",
    trialSidePhoto: "",
    mushroomStitches: MUSHROOM_STITCHES,
    sampleSubStep: "pickup" as SampleSubStep,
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
    onboardStep: "contract" as OnboardStep,
    startedWithoutAddress: false,
    manualAddrMode: false,
    hasSavedAddress: false,
    addressId: "",
    contactName: "",
    contactPhone: "",
    phoneTail4: "8821",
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
      const funnel = res?.funnel || null;
      const stage = funnel?.stage || user.funnelStage || "apply_entry";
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
      const wh = funnel?.sampleWarehouse;
      const digits = String(contactPhone || "").replace(/\D+/g, "");

      this.setData({
        loggedIn: true,
        funnelStage: stage,
        portfolioSubmitted: Boolean(funnel?.portfolioSubmitted),
        portfolioApproved: Boolean(funnel?.portfolioApproved),
        examSampleCode: funnel?.examSampleCode || this.data.examSampleCode,
        trialSubmitted: Boolean(funnel?.trialSubmitted),
        sampleShippingMode: funnel?.sampleShippingMode || "",
        sampleTrackingNo: funnel?.sampleTrackingNo || "",
        samplePickupWindow: funnel?.samplePickupWindow || this.data.samplePickupWindow,
        samplePickupCode: funnel?.samplePickupCode || "",
        sampleShippedAt: Number(funnel?.sampleShippedAt || 0),
        ...(wh
          ? {
              sampleWarehouseName: wh.contactName || this.data.sampleWarehouseName,
              sampleWarehousePhone: wh.contactPhone || this.data.sampleWarehousePhone,
              sampleWarehouseAddr: `${wh.province || ""}${wh.city || ""}${wh.district || ""}${wh.detail || ""}`,
            }
          : {}),
        hasSavedAddress: hasAddr,
        addressId: addr?._id || this.data.addressId,
        contactName,
        contactPhone,
        phoneTail4: digits.length >= 4 ? digits.slice(-4) : this.data.phoneTail4,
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
      if ((this.data.funnelStage === "apply_entry" || this.data.funnelStage === "none") && !this.data.portfolioSubmitted) {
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
      if ((this.data.funnelStage === "apply_entry" || this.data.funnelStage === "none") && !this.data.portfolioSubmitted) {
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

  /* ===== 阶段 B：试钩非卖品小蘑菇 + 拍正侧 2 张照 ===== */
  onGoTrialPhotos() {
    this.setData({ trialSubStep: "photos", inlineError: "" });
  },

  onBackTrialGuide() {
    this.setData({ trialSubStep: "guide", inlineError: "" });
  },

  async onPickTrialPhoto(e: any) {
    if (this._busy) return;
    const slot = String(e.currentTarget?.dataset?.slot || "front");
    this.setData({ inlineError: "" });
    try {
      const media = await wx.chooseMedia({ count: 1, mediaType: ["image"], sizeType: ["compressed"] });
      const tempPath = media?.tempFiles?.[0]?.tempFilePath;
      if (!tempPath) return;
      this._busy = true;
      this.setData({ submitting: true });
      const cloudPath = `funnel-trial/${slot}-${Date.now()}.jpg`;
      const fileID = await uploadWeaverImage(tempPath, cloudPath);
      if (slot === "front") {
        this.setData({ trialFrontPhoto: fileID });
      } else {
        this.setData({ trialSidePhoto: fileID });
      }
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "上传照片失败，请重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onSubmitTrialPhotos() {
    if (this._busy) return;
    const { trialFrontPhoto, trialSidePhoto } = this.data;
    if (!trialFrontPhoto || !trialSidePhoto) {
      this.setData({ inlineError: "请拍齐小蘑菇正面和侧面共 2 张照片" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      await callWeaverCloud("weaver.submitTrialPhotos", {
        frontPhotoFileId: trialFrontPhoto,
        sidePhotoFileId: trialSidePhoto,
      });
      this.setData({ trialSubmitted: true });
      wx.showToast({ title: "小蘑菇照片已提交", icon: "success" });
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

  /* ===== 阶段 C：寄实物测试小样（预约快递上门同步落库地址 / 驿站自寄填单号） ===== */
  onPickSampleWindow(e: any) {
    const win = String(e.currentTarget?.dataset?.win || "");
    if (win) this.setData({ samplePickupWindow: win, inlineError: "" });
  },

  onOpenSampleManualAddr() {
    this.setData({ sampleSubStep: "manual_addr", inlineError: "" });
  },

  onBackSamplePickup() {
    this.setData({ sampleSubStep: "pickup", inlineError: "" });
  },

  onSwitchSampleSelfDropoff() {
    this.setData({ sampleSubStep: "self", inlineError: "" });
  },

  onConfirmSampleManualAddr() {
    const contactName = this.data.contactName.trim();
    const contactPhone = this.data.contactPhone.replace(/\D+/g, "");
    const detail = this.data.addrDetail.trim();
    if (contactName.length < 2) {
      this.setData({ inlineError: "请填写取件人姓名（至少 2 个字）" });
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
    const summary = buildAddrSummary({
      contactName,
      contactPhone,
      province: this.data.province,
      city: this.data.city,
      district: this.data.district,
      detail,
    });
    this.setData({
      contactName,
      contactPhone,
      addrDetail: detail,
      hasSavedAddress: true,
      addrFullText: summary.addrFullText,
      addrSummaryLine: summary.addrSummaryLine,
      sampleSubStep: "pickup",
      inlineError: "",
    });
  },

  async onChooseWeChatAddressForSample() {
    if (this._busy) return;
    if (!wx.chooseAddress) {
      this.setData({ sampleSubStep: "manual_addr", inlineError: "当前环境暂不支持微信地址簿，请在下方填写。" });
      return;
    }
    this.setData({ inlineError: "" });
    try {
      const chosen: any = await new Promise((resolve, reject) => {
        wx.chooseAddress({ success: resolve, fail: reject });
      });
      const contactName = String(chosen.userName || "").trim();
      const contactPhone = String(chosen.telNumber || "").replace(/\D+/g, "").slice(0, 11);
      const province = String(chosen.provinceName || this.data.province).trim();
      const city = String(chosen.cityName || this.data.city).trim();
      const district = String(chosen.countyName || this.data.district).trim();
      const detail = String(chosen.detailInfo || "").trim();
      const summary = buildAddrSummary({ contactName, contactPhone, province, city, district, detail });
      this.setData({
        contactName,
        contactPhone,
        province,
        city,
        district,
        addrDetail: detail,
        hasSavedAddress: Boolean(contactName && contactPhone && detail),
        addrFullText: summary.addrFullText,
        addrSummaryLine: summary.addrSummaryLine,
        sampleSubStep: "pickup",
      });
    } catch {
      // User cancelled picker
    }
  },

  async onSubmitSamplePickup() {
    if (this._busy) return;
    const contactName = this.data.contactName.trim();
    const contactPhone = this.data.contactPhone.replace(/\D+/g, "");
    const detail = this.data.addrDetail.trim();
    if (!contactName || !/^1\d{10}$/.test(contactPhone) || detail.length < 4) {
      this.setData({ inlineError: "请先选择或填写完整的取件家庭地址" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.scheduleSampleShipment", {
        mode: "auto_pickup",
        pickupWindow: this.data.samplePickupWindow,
        ...(this.data.addressId ? { addressId: this.data.addressId } : {}),
        contactName,
        contactPhone,
        province: this.data.province,
        city: this.data.city,
        district: this.data.district,
        detail,
      });
      this.setData({
        sampleShippingMode: "auto_pickup",
        sampleTrackingNo: res?.trackingNo || res?.funnel?.sampleTrackingNo || "",
        samplePickupCode: res?.pickupCode || res?.funnel?.samplePickupCode || "",
        sampleShippedAt: Number(res?.funnel?.sampleShippedAt || Date.now()),
        hasSavedAddress: true,
      });
      wx.showToast({ title: "已预约快递上门取件", icon: "success" });
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "预约失败，请重试或改用自己去寄。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onCopyWarehouseAddr() {
    const full = `${this.data.sampleWarehouseName} ${this.data.sampleWarehousePhone} ${this.data.sampleWarehouseAddr}`;
    if (wx.setClipboardData) {
      wx.setClipboardData({ data: full });
    }
    this.setData({ sampleAddrCopied: true });
    wx.showToast({ title: "已复制收件地址", icon: "success" });
  },

  onScanSampleWaybill() {
    this.setData({ inlineError: "" });
    if (!wx.scanCode) {
      this.setData({ inlineError: "当前环境不支持扫码，请在下方输入快递单号" });
      return;
    }
    wx.scanCode({
      onlyFromCamera: true,
      success: (res: any) => {
        this.setData({ selfTrackingInput: String(res?.result || "").trim(), inlineError: "" });
      },
    });
  },

  onInputSampleTracking(e: any) {
    this.setData({ selfTrackingInput: String(e.detail?.value || "").trim(), inlineError: "" });
  },

  async onSubmitSampleSelfDropoff() {
    if (this._busy) return;
    const trackingNo = this.data.selfTrackingInput.trim();
    if (trackingNo.length < 6) {
      this.setData({ inlineError: "请填写完整的快递单号（至少 6 位）" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.scheduleSampleShipment", {
        mode: "self_dropoff",
        trackingNo,
      });
      this.setData({
        sampleShippingMode: "self_dropoff",
        sampleTrackingNo: trackingNo,
        sampleShippedAt: Number(res?.funnel?.sampleShippedAt || Date.now()),
      });
      wx.showToast({ title: "快递单号已提交", icon: "success" });
    } catch (err: any) {
      this.setData({ inlineError: err?.message || "提交单号失败，请检查后重试。" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  /* ===== 阶段 D：考核通过后合同签署（沿用寄样地址 1 屏签约；村镇自寄缺地址补 1 步） ===== */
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
      this.setData({ inlineError: "请先勾选同意以上合作协议" });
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
