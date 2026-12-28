import { callWeaverCloud, getCachedWeaverDashboard, readErrorMessage } from "../../utils/cloud";
import { safeDecodeQueryParam } from "../../utils/format";
import { createWeaverPage, nextReqSeq, runBusy } from "../../utils/pageKit";

type PatternStepItem = { rowNo: number; text: string; stitchCount?: number; note?: string; imageUrl?: string; videoId?: string };
type PatternPartItem = { partName: string; steps: PatternStepItem[] };
const VIDEO_TITLES: Record<string, string> = {
  vid_magic_ring: "环形起针防松脱（12秒）", vid_inv_color: "隐形换色无阶梯（15秒）", vid_direct_emb: "纯毛线直绣字母居中法（24秒）",
  vid_inv_dec: "6A 隐形减针无露棉（14秒）", vid_seam_join: "头身无痕缝合技巧（20秒）", vid_eye_lock: "安全眼对称定位法（18秒）",
};

createWeaverPage({
  _parts: [] as PatternPartItem[], _initialStep: 0, _urlExpiresAt: 0, _loadedOnce: false, _initialLoadInFlight: false,
  data: {
    packageId: "", submitting: false, darkMode: true, showDrawer: false, showTipSheet: false, watermarkText: "",
    styleTitle: "当前图解", partIdx: 0, stepIdx: 0, currentPartName: "", progressText: "", progressPct: 35, isLastStep: false,
    prevStep: null as PatternStepItem | null, currStep: null as PatternStepItem | null, nextStep: null as PatternStepItem | null,
    currTipTitle: "", currTipNote: "", hasCurrTip: false, inlineError: "", loadError: "", watermarks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  },

  onLoad(query: Record<string, string>) {
    const packageId = safeDecodeQueryParam(query?.packageId), parsed = Number(query?.stepIdx);
    const initialStep = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
    this._initialStep = initialStep;
    this._urlExpiresAt = 0;
    this._loadedOnce = false;
    if (!packageId) return this.setData({ packageId: "", loadError: "未找到当前订单，请返回重试。" });
    this.setData({ packageId });
    this._initialLoadInFlight = true;
    void this.loadHeadPattern(packageId, initialStep, 0).finally(() => { this._initialLoadInFlight = false; });
  },
  onShow() {
    if (wx?.setKeepScreenOn) wx.setKeepScreenOn({ keepScreenOn: true });
    if (wx?.setVisualEffectOnCapture) wx.setVisualEffectOnCapture({ visualEffect: "hidden" });
    if (this._loadedOnce && !this._initialLoadInFlight && this.data.packageId) {
      void this.loadHeadPattern(this.data.packageId, this.data.stepIdx, this.data.partIdx);
    }
  },
  _releaseScreenGuard() {
    if (wx?.setKeepScreenOn) wx.setKeepScreenOn({ keepScreenOn: false });
    if (wx?.setVisualEffectOnCapture) wx.setVisualEffectOnCapture({ visualEffect: "none" });
  },
  onHide() { this._releaseScreenGuard(); },
  onUnload() { this._releaseScreenGuard(); },

  _buildLyricPatch(partIdx: number, stepIdx: number) {
    const part = this._parts[partIdx];
    if (!part) return null;
    const steps = part.steps || [], cur = steps[stepIdx] || null;
    const vidTitle = cur?.videoId ? (VIDEO_TITLES[cur.videoId] || "本圈针法说明") : "", tipNote = String(cur?.note || "").trim();
    return {
      partIdx, stepIdx, currentPartName: part.partName, progressText: `第 ${cur?.rowNo ?? stepIdx + 1} 圈 / 共 ${steps.length} 圈`,
      progressPct: Math.round(((stepIdx + 1) / Math.max(1, steps.length)) * 100),
      isLastStep: partIdx === this._parts.length - 1 && stepIdx === steps.length - 1,
      prevStep: stepIdx > 0 ? steps[stepIdx - 1] || null : null, currStep: cur,
      nextStep: stepIdx + 1 < steps.length ? steps[stepIdx + 1] || null : null,
      currTipTitle: vidTitle || (tipNote ? "本圈提示" : ""), currTipNote: tipNote, hasCurrTip: Boolean(vidTitle || tipNote),
    };
  },

  async loadHeadPattern(packageId: string, initialStepIdx = 0, targetPartIdx = 0) {
    const isStale = nextReqSeq(this);
    try {
      const res = await callWeaverCloud("weaver.getHeadPattern", { packageId }, { silent: true });
      if (isStale()) return;
      const multi = Array.isArray(res?.patterns) && res.patterns.length > 1 ? res.patterns : null;
      const parts: PatternPartItem[] = multi
        ? multi.flatMap((pat) => (Array.isArray(pat.parts) ? pat.parts : []).map((pt) => ({
            ...pt,
            partName: pat.skuCode ? `${pat.skuCode} · ${pt.partName}` : pt.partName,
          })))
        : (Array.isArray(res?.pattern?.parts) ? res.pattern!.parts! : []);
      const styleTitle = multi
        ? multi.map((pat) => String(pat.skuCode || "").trim()).filter(Boolean).join(" + ") || res?.pattern?.skuCode || "当前图解"
        : (res?.pattern?.skuCode || "当前图解");
      this._parts = parts;
      this._loadedOnce = true;
      this._urlExpiresAt = Number(res?.urlExpiresAt) > 0 ? Number(res.urlExpiresAt) : Date.now() + 300_000;
      if (!parts.length) return this.setData({ loadError: "暂未找到该款图解，请找客服协助。", currStep: null, prevStep: null, nextStep: null });
      const initPart = Math.min(Math.max(0, targetPartIdx), parts.length - 1);
      const initStep = Math.min(Math.max(0, initialStepIdx), Math.max(0, (parts[initPart]?.steps || []).length - 1));
      this.setData({
        watermarkText: String(res?.watermarkText || "").split(/\s+/)[0] || "", styleTitle, loadError: "",
        ...(this._buildLyricPatch(initPart, initStep) || { partIdx: initPart, stepIdx: initStep }),
      });
    } catch (err: unknown) {
      if (!isStale()) {
        this._parts = [];
        this._urlExpiresAt = 0;
        this._loadedOnce = true;
        this.setData({
          loadError: readErrorMessage(err, "暂时无法打开图解，请返回重试。"),
          currStep: null, prevStep: null, nextStep: null, showDrawer: false, showTipSheet: false,
        });
      }
    }
  },

  onToggleDrawer() { this.setData({ showDrawer: !this.data.showDrawer }); },
  onCloseDrawer() { this.setData({ showDrawer: false, showTipSheet: false }); },
  onRetryLoad() {
    if (!this.data.packageId) return wx?.navigateBack?.();
    this.setData({ loadError: "" });
    void this.loadHeadPattern(this.data.packageId, this._initialStep);
  },
  onOpenTipSheet() { if (this.data.hasCurrTip) this.setData({ showTipSheet: true }); },

  onReleaseOrder() {
    if (this._busy || !this.data.packageId) return;
    this.setData({ showDrawer: false });
    wx?.showModal?.({
      title: "确认退回这一单？", content: "退回后这一单会交回给其他有空的姐妹，确定现在退回吗？", confirmText: "确认退单", cancelText: "再想想",
      success: (res) => {
        if (!res?.confirm) return;
        void runBusy(this, async () => {
          await callWeaverCloud("weaver.releaseOrder", { packageId: this.data.packageId, reason: "weaver_pattern_release" });
          if (this._unloaded) return;
          wx?.showToast?.({ title: "已退回订单", icon: "success" });
          wx?.switchTab?.({ url: "/pages/workbench/index", fail: () => wx?.navigateBack?.() });
        }, { fallbackErr: "退单失败，请稍后重试或联系客服。" });
      },
    });
  },

  onToggleDarkMode() {
    const darkMode = !this.data.darkMode;
    this.setData({ darkMode, showDrawer: false });
    wx?.setNavigationBarColor?.({ frontColor: darkMode ? "#ffffff" : "#000000", backgroundColor: darkMode ? "#151922" : "#F5F6F8" });
  },

  onStepDelta(e: WxEvent<{ value?: string | number }>) {
    const rawDelta = e?.detail?.value !== undefined && e?.detail?.value !== "" ? e.detail.value : e?.currentTarget?.dataset?.delta;
    const delta = Number(rawDelta ?? 1), parts = this._parts, { partIdx, stepIdx } = this.data, curPart = parts[partIdx];
    if (!Number.isFinite(delta) || delta === 0 || !curPart) return;
    let nextPart = partIdx, nextStep = stepIdx + delta;
    if (nextStep >= curPart.steps.length) {
      if (partIdx + 1 < parts.length) { nextPart = partIdx + 1; nextStep = 0; }
      else nextStep = Math.max(0, curPart.steps.length - 1);
    } else if (nextStep < 0) {
      if (partIdx > 0) { nextPart = partIdx - 1; nextStep = Math.max(0, (parts[nextPart]?.steps.length || 1) - 1); }
      else nextStep = 0;
    }
    if (nextPart === partIdx && nextStep === stepIdx) return;
    if (this._urlExpiresAt > 0 && Date.now() >= this._urlExpiresAt && this.data.packageId) {
      void this.loadHeadPattern(this.data.packageId, nextStep, nextPart);
      return;
    }
    if (wx?.vibrateShort) wx.vibrateShort({ type: "light" });
    const patch = this._buildLyricPatch(nextPart, nextStep);
    if (patch) this.setData(patch);
  },

  onGoSubmit() {
    this.setData({ showDrawer: false });
    const cached = getCachedWeaverDashboard(10 * 60_000)?.packages?.find((p) => p._id === this.data.packageId);
    const channelParam = cached?.channel ? `&channel=${encodeURIComponent(cached.channel)}` : "";
    const reviewParam = cached?.reviewMode ? `&reviewMode=${encodeURIComponent(cached.reviewMode)}` : "";
    wx?.redirectTo?.({ url: `/pages/submit/index?packageId=${encodeURIComponent(this.data.packageId)}&status=making&step=front${channelParam}${reviewParam}` });
  },
  onGoTicket() { this.setData({ showDrawer: false }); wx?.navigateTo?.({ url: `/pages/tickets/index?relatedId=${encodeURIComponent(this.data.packageId)}&kind=${encodeURIComponent("图解看不懂")}` }); },
});
