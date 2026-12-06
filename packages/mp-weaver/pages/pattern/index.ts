import { callWeaverCloud } from "../../utils/cloud";
import { safeDecodeQueryParam } from "../../utils/format";

interface PatternStepItem {
  rowNo: number;
  text: string;
  stitchCount?: number;
}

interface PatternPartItem {
  partName: string;
  steps: PatternStepItem[];
}

interface HeadPatternResponse {
  pattern?: {
    skuCode?: string;
    parts?: PatternPartItem[];
  };
  watermarkText?: string;
}

Page({
  _parts: [] as PatternPartItem[],
  _unloaded: false,
  _reqSeq: 0,

  data: {
    packageId: "",
    darkMode: true,
    showDrawer: false,
    showTipSheet: false,
    watermarkText: "W0609",
    styleTitle: "当前图解",
    partIdx: 0,
    stepIdx: 0,
    currentPartName: "",
    progressText: "",
    progressPct: 35,
    isLastStep: false,
    prevStep: null as PatternStepItem | null,
    currStep: null as PatternStepItem | null,
    nextStep: null as PatternStepItem | null,
    loadError: "",
    watermarks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  },

  onNoop() {},

  onLoad(query: Record<string, string>) {
    this._unloaded = false;
    const packageId = safeDecodeQueryParam(query?.packageId);
    const parsedStep = Number(query?.stepIdx);
    const initialStepIdx = Number.isInteger(parsedStep) && parsedStep >= 0 ? parsedStep : 0;
    if (!packageId) {
      this.setData({ packageId: "", loadError: "未找到当前订单，请返回重试。" });
      return;
    }
    this.setData({ packageId });
    this.loadHeadPattern(packageId, initialStepIdx);
  },

  onShow() {
    this._unloaded = false;
    if (wx?.setKeepScreenOn) {
      wx.setKeepScreenOn({ keepScreenOn: true });
    }
    if (wx?.setVisualEffectOnCapture) {
      wx.setVisualEffectOnCapture({ visualEffect: "hidden" });
    }
  },

  onHide() {
    if (wx?.setKeepScreenOn) {
      wx.setKeepScreenOn({ keepScreenOn: false });
    }
    if (wx?.setVisualEffectOnCapture) {
      wx.setVisualEffectOnCapture({ visualEffect: "none" });
    }
  },

  onUnload() {
    this._unloaded = true;
    if (wx?.setKeepScreenOn) {
      wx.setKeepScreenOn({ keepScreenOn: false });
    }
    if (wx?.setVisualEffectOnCapture) {
      wx.setVisualEffectOnCapture({ visualEffect: "none" });
    }
  },

  _buildLyricPatch(partIdx: number, stepIdx: number) {
    const part = this._parts[partIdx];
    if (!part) return null;
    const steps = part.steps || [];
    const total = Math.max(1, steps.length);
    const isLastStep = partIdx === this._parts.length - 1 && stepIdx === steps.length - 1;
    const cur = steps[stepIdx] || null;
    return {
      partIdx,
      stepIdx,
      currentPartName: part.partName,
      progressText: `第 ${cur?.rowNo ?? stepIdx + 1} 圈 / 共 ${steps.length} 圈`,
      progressPct: Math.round(((stepIdx + 1) / total) * 100),
      isLastStep,
      prevStep: stepIdx > 0 ? steps[stepIdx - 1] || null : null,
      currStep: cur,
      nextStep: stepIdx + 1 < steps.length ? steps[stepIdx + 1] || null : null,
    };
  },

  async loadHeadPattern(packageId: string, initialStepIdx = 0) {
    const seq = ++this._reqSeq;
    try {
      const res = await callWeaverCloud<HeadPatternResponse>("weaver.getHeadPattern", { packageId }, { silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const parts = Array.isArray(res?.pattern?.parts) ? res.pattern!.parts! : [];
      this._parts = parts;
      if (parts.length === 0) {
        this.setData({ loadError: "暂未找到该款图解，请找客服协助。" });
        return;
      }
      const firstSteps = parts[0]?.steps || [];
      const initStep = Math.min(Math.max(0, initialStepIdx), Math.max(0, firstSteps.length - 1));
      const wm = String(res?.watermarkText || "W0609").split(/\s+/)[0] || "W0609";
      const lyricPatch = this._buildLyricPatch(0, initStep);
      this.setData({
        watermarkText: wm,
        styleTitle: res?.pattern?.skuCode || "当前图解",
        loadError: "",
        ...(lyricPatch || { partIdx: 0, stepIdx: initStep }),
      });
    } catch (err: any) {
      if (!this._unloaded && seq === this._reqSeq) {
        this.setData({ loadError: err?.message || "暂时无法打开图解，请返回重试。" });
      }
    }
  },

  syncLyricWindow(partIdx: number, stepIdx: number) {
    const patch = this._buildLyricPatch(partIdx, stepIdx);
    if (patch) {
      this.setData(patch);
    }
  },

  onToggleDrawer() {
    this.setData({ showDrawer: !this.data.showDrawer });
  },

  onCloseDrawer() {
    this.setData({ showDrawer: false, showTipSheet: false });
  },

  onOpenTipSheet() {
    this.setData({ showTipSheet: true });
  },

  onToggleDarkMode() {
    const darkMode = !this.data.darkMode;
    this.setData({ darkMode, showDrawer: false });
    if (wx?.setNavigationBarColor) {
      wx.setNavigationBarColor({
        frontColor: darkMode ? "#ffffff" : "#000000",
        backgroundColor: darkMode ? "#151922" : "#F5F6F8",
      });
    }
  },

  onStepDelta(e: WxEvent) {
    const delta = Number(e?.currentTarget?.dataset?.delta ?? 1);
    if (!Number.isFinite(delta) || delta === 0) return;
    const parts = this._parts;
    const { partIdx, stepIdx } = this.data;
    const curPart = parts[partIdx];
    if (!curPart) return;

    let nextPartIdx = partIdx;
    let nextStepIdx = stepIdx + delta;

    if (nextStepIdx >= curPart.steps.length) {
      if (partIdx + 1 < parts.length) {
        nextPartIdx = partIdx + 1;
        nextStepIdx = 0;
      } else {
        nextStepIdx = Math.max(0, curPart.steps.length - 1);
      }
    } else if (nextStepIdx < 0) {
      if (partIdx > 0) {
        nextPartIdx = partIdx - 1;
        nextStepIdx = Math.max(0, (parts[nextPartIdx]?.steps.length || 1) - 1);
      } else {
        nextStepIdx = 0;
      }
    }

    if (nextPartIdx === partIdx && nextStepIdx === stepIdx) return;

    if (wx?.vibrateShort) {
      wx.vibrateShort({ type: "light" });
    }
    this.syncLyricWindow(nextPartIdx, nextStepIdx);
  },

  onGoSubmit() {
    this.setData({ showDrawer: false });
    wx?.redirectTo?.({
      url: `/pages/submit/index?packageId=${encodeURIComponent(this.data.packageId)}&status=making&step=front`,
    });
  },

  onGoTicket() {
    this.setData({ showDrawer: false });
    wx?.navigateTo?.({
      url: `/pages/tickets/index?relatedId=${encodeURIComponent(this.data.packageId)}&kind=${encodeURIComponent("图解看不懂")}`,
    });
  },
});
