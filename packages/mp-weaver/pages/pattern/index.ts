import { callWeaverCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

/**
 * Lyric Pattern Companion Page (v10 + docs/07 §2.4):
 * - Keep screen on while visible; restore on hide/unload.
 * - Zero audio focus theft (no InnerAudioContext / BackgroundAudioManager).
 * - Light haptic feedback on step changes.
 * - Anti-capture hidden visual effect + diagonal weaver watermark.
 * - Top-right PiP floating video safe zone + high-contrast adjacent rows.
 */
Page({
  data: {
    packageId: "",
    darkMode: true,
    showDrawer: false,
    showTipSheet: false,
    watermarkText: "",
    styleTitle: "当前图解",
    parts: [] as Array<{ partName: string; steps: Array<{ rowNo: number; text: string; stitchCount?: number }> }>,
    partIdx: 0,
    stepIdx: 0,
    currentPartName: "",
    progressText: "",
    progressPct: 10,
    isLastStep: false,
    prevStep: null as any,
    currStep: null as any,
    nextStep: null as any,
    loadError: "",
    watermarks: [1, 2, 3, 4, 5, 6],
  },

  onLoad(query: Record<string, string>) {
    const packageId = query.packageId || "";
    this.setData({ packageId });
    if (packageId) {
      this.loadHeadPattern(packageId);
    }
  },

  onShow() {
    if (wx.setKeepScreenOn) {
      wx.setKeepScreenOn({ keepScreenOn: true });
    }
    if (wx.setVisualEffectOnCapture) {
      wx.setVisualEffectOnCapture({ visualEffect: "hidden" });
    }
  },

  onHide() {
    if (wx.setKeepScreenOn) {
      wx.setKeepScreenOn({ keepScreenOn: false });
    }
  },

  onUnload() {
    if (wx.setKeepScreenOn) {
      wx.setKeepScreenOn({ keepScreenOn: false });
    }
    if (wx.setVisualEffectOnCapture) {
      wx.setVisualEffectOnCapture({ visualEffect: "none" });
    }
  },

  async loadHeadPattern(packageId: string) {
    try {
      const res = await callWeaverCloud("weaver.getHeadPattern", { packageId });
      const parts = res.pattern?.parts || [];
      this.setData({
        watermarkText: res.watermarkText || "无限天真专用图解",
        styleTitle: res.pattern?.skuCode || "当前图解",
        parts,
        partIdx: 0,
        stepIdx: 0,
        loadError: "",
      });
      this.syncLyricWindow(0, 0);
    } catch (err: any) {
      this.setData({ loadError: err?.message || "暂时无法打开图解，请返回重试。" });
    }
  },

  syncLyricWindow(partIdx: number, stepIdx: number) {
    const part = this.data.parts[partIdx];
    if (!part) return;
    const steps = part.steps || [];
    const total = Math.max(1, steps.length);
    const isLastStep = partIdx === this.data.parts.length - 1 && stepIdx === steps.length - 1;
    this.setData({
      partIdx,
      stepIdx,
      currentPartName: part.partName,
      progressText: `第 ${stepIdx + 1} 圈 / 共 ${steps.length} 圈`,
      progressPct: Math.round(((stepIdx + 1) / total) * 100),
      isLastStep,
      prevStep: stepIdx > 0 ? steps[stepIdx - 1] : null,
      currStep: steps[stepIdx] || null,
      nextStep: stepIdx + 1 < steps.length ? steps[stepIdx + 1] : null,
    });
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
    if (wx.setNavigationBarColor) {
      wx.setNavigationBarColor({
        frontColor: darkMode ? "#ffffff" : "#000000",
        backgroundColor: darkMode ? "#1E2430" : "#F5F6F8",
      });
    }
  },

  onStepDelta(e: any) {
    const delta = Number(e.currentTarget.dataset.delta || 1);
    const { parts, partIdx, stepIdx } = this.data;
    const curPart = parts[partIdx];
    if (!curPart) return;

    let nextPartIdx = partIdx;
    let nextStepIdx = stepIdx + delta;

    if (nextStepIdx >= curPart.steps.length) {
      if (partIdx + 1 < parts.length) {
        nextPartIdx = partIdx + 1;
        nextStepIdx = 0;
      } else {
        nextStepIdx = curPart.steps.length - 1;
      }
    } else if (nextStepIdx < 0) {
      if (partIdx > 0) {
        nextPartIdx = partIdx - 1;
        nextStepIdx = Math.max(0, parts[nextPartIdx]!.steps.length - 1);
      } else {
        nextStepIdx = 0;
      }
    }

    if (wx.vibrateShort) {
      wx.vibrateShort({ type: "light" });
    }
    this.syncLyricWindow(nextPartIdx, nextStepIdx);
  },

  onGoSubmit() {
    this.setData({ showDrawer: false });
    wx.redirectTo({
      url: `/pages/submit/index?packageId=${encodeURIComponent(this.data.packageId)}&status=making`,
    });
  },

  onGoTicket() {
    this.setData({ showDrawer: false });
    wx.navigateTo({
      url: `/pages/tickets/index?relatedId=${encodeURIComponent(this.data.packageId)}`,
    });
  },
});
