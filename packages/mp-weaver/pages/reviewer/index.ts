import {
  callReviewerCloud,
  clearReviewerSession,
  getReviewerSession,
} from "../../utils/cloud";

export type ReviewVerdict = "exquisite" | "pass" | "reject";
type ReviewerTab = "queue" | "history";

const MIN_DWELL_MS = 2000;

const REJECT_PART_TAGS = [
  "尺寸超差",
  "五官歪斜",
  "瘪塌露棉",
  "收口线头",
  "脏污杂色",
  "直绣字母有误",
] as const;

interface RawReviewItem {
  _id: string;
  scene: string;
  targetId?: string;
  skuCode?: string;
  skuName?: string;
  customEmbroideryText?: string;
  photoSlots?: {
    frontOnScaleCard?: string;
    sidePlumpness?: string;
  };
  photoFileIds?: string[];
  status?: string;
  createdAt: number;
  slaDeadlineAt: number;
}

interface RawDecisionItem {
  _id: string;
  reviewId: string;
  reviewerId: string;
  reviewerName: string;
  skuCode?: string;
  verdict: ReviewVerdict;
  partTags?: string[];
  dwellMs: number;
  createdAt: number;
}

interface ReviewerStats {
  pendingCount: number;
  todayDone: number;
  totalDone: number;
  exquisiteCount: number;
  passCount: number;
  rejectCount: number;
}

interface QueueReviewView {
  _id: string;
  displayTitle: string;
  sceneLabel: string;
  createdText: string;
  customEmbroideryText: string;
}

interface ActiveReviewCardView extends QueueReviewView {
  scene: string;
  frontLabel: string;
  sideLabel: string;
  frontPhotoUrl: string;
  sidePhotoUrl: string;
  extraPhotoUrls: string[];
}

interface DecisionView {
  _id: string;
  reviewId: string;
  displayTitle: string;
  verdictText: string;
  verdictPillClass: string;
  tagsText: string;
  timeText: string;
}

function buildPartTagOptions(selected: readonly string[]) {
  const picked = new Set(selected);
  return REJECT_PART_TAGS.map((label) => ({
    label,
    selected: picked.has(label),
  }));
}

function formatSceneLabel(scene: string): string {
  if (scene === "shipment_qc") return "出货复核";
  if (scene === "funnel_trial") return "试钩复核";
  if (scene === "funnel_portfolio") return "作品复核";
  return "成品复核";
}

function formatShortTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatVerdictMeta(verdict: ReviewVerdict): { text: string; pillClass: string } {
  if (verdict === "exquisite") return { text: "很精致", pillClass: "ok" };
  if (verdict === "reject") return { text: "需返工", pillClass: "bad" };
  return { text: "合格可发", pillClass: "brand" };
}

function enrichQueueItem(raw: RawReviewItem): QueueReviewView {
  return {
    _id: raw._id,
    displayTitle: raw.skuName || raw.skuCode || raw._id,
    sceneLabel: formatSceneLabel(raw.scene),
    createdText: formatShortTime(raw.createdAt),
    customEmbroideryText: raw.customEmbroideryText || "",
  };
}

function enrichReviewCard(raw: RawReviewItem): ActiveReviewCardView {
  const photoFileIds = Array.isArray(raw.photoFileIds) ? raw.photoFileIds.filter(Boolean) : [];
  const frontPhotoUrl = raw.photoSlots?.frontOnScaleCard || photoFileIds[0] || "";
  const sidePhotoUrl = raw.photoSlots?.sidePlumpness || photoFileIds[1] || "";
  const extraPhotoUrls = !raw.photoSlots && photoFileIds.length > 2 ? photoFileIds.slice(2) : [];
  const isPortfolio = raw.scene === "funnel_portfolio";
  return {
    ...enrichQueueItem(raw),
    scene: raw.scene,
    frontLabel: isPortfolio ? "图 1 · 作品正面" : "上 · 正面刻度卡照",
    sideLabel: isPortfolio ? "图 2 · 针脚近照" : "下 · 侧面饱满度照",
    frontPhotoUrl,
    sidePhotoUrl,
    extraPhotoUrls,
  };
}

function enrichDecisionItem(raw: RawDecisionItem): DecisionView {
  const verdictMeta = formatVerdictMeta(raw.verdict);
  const tags = Array.isArray(raw.partTags) ? raw.partTags : [];
  return {
    _id: raw._id,
    reviewId: raw.reviewId,
    displayTitle: raw.skuCode || raw.reviewId,
    verdictText: verdictMeta.text,
    verdictPillClass: verdictMeta.pillClass,
    tagsText: tags.join("、"),
    timeText: formatShortTime(raw.createdAt),
  };
}

const EMPTY_STATS: ReviewerStats = {
  pendingCount: 0,
  todayDone: 0,
  totalDone: 0,
  exquisiteCount: 0,
  passCount: 0,
  rejectCount: 0,
};

Page({
  _timer: null as ReturnType<typeof setTimeout> | null,
  _busy: false,
  _openingCard: false,
  _previewing: false,
  _unloaded: false,
  _redirectingAuth: false,
  _reqSeq: 0,

  data: {
    activeTab: "queue" as ReviewerTab,
    reviewerName: "",
    loading: false,
    submitting: false,
    loadError: "",
    inlineError: "",
    stats: { ...EMPTY_STATS },
    pendingReviews: [] as QueueReviewView[],
    activeCard: null as ActiveReviewCardView | null,
    cardOpenedAt: 0,
    minDwellReady: false,
    rejectPanelOpen: false,
    selectedPartTags: [] as string[],
    partTagOptions: buildPartTagOptions([]),
    decisions: [] as DecisionView[],
  },

  _clearDwellTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  },

  _scheduleDwellReady(delayMs: number) {
    this._clearDwellTimer();
    if (delayMs <= 0) {
      if (!this._unloaded && !this.data.minDwellReady) {
        this.setData({ minDwellReady: true });
      }
      return;
    }
    this._timer = setTimeout(() => {
      this._timer = null;
      if (!this._unloaded && this.data.activeCard) {
        this.setData({ minDwellReady: true });
      }
    }, delayMs);
    if (typeof (this._timer as any)?.unref === "function") {
      (this._timer as any).unref();
    }
  },

  _armDwellTimer(extraPatch: Record<string, any> = {}) {
    this._clearDwellTimer();
    this.setData({
      ...extraPatch,
      cardOpenedAt: Date.now(),
      minDwellReady: false,
      rejectPanelOpen: false,
      selectedPartTags: [],
      partTagOptions: buildPartTagOptions([]),
      inlineError: "",
    });
    // ~2s invisible anti-misclick dwell guard before verdict submission
    this._scheduleDwellReady(MIN_DWELL_MS);
  },

  _handleAuthFailure(err: any): boolean {
    const code = String(err?.code || "");
    const msg = String(err?.message || "");
    if (code === "UNAUTHORIZED" || (code === "FORBIDDEN" && !msg.includes("本人"))) {
      if (this._redirectingAuth) return true;
      this._redirectingAuth = true;
      this._clearDwellTimer();
      clearReviewerSession();
      wx?.redirectTo?.({ url: "/pages/reviewer-login/index" });
      return true;
    }
    return false;
  },

  onShow() {
    this._unloaded = false;
    this._redirectingAuth = false;
    const session = getReviewerSession();
    if (!session) {
      this._redirectingAuth = true;
      wx?.redirectTo?.({ url: "/pages/reviewer-login/index" });
      return;
    }
    const nextName = session.reviewer.displayName || session.reviewer.username;
    if (nextName !== this.data.reviewerName) {
      this.setData({ reviewerName: nextName });
    }

    // Returning from wx.previewImage: resume remaining dwell guard without resetting or refetching queue
    if (this._previewing) {
      this._previewing = false;
      if (this.data.activeCard && !this.data.minDwellReady) {
        const remain = Math.max(0, MIN_DWELL_MS - (Date.now() - Number(this.data.cardOpenedAt || 0)));
        this._scheduleDwellReady(remain);
      }
      return;
    }

    if (this.data.activeCard && !this.data.minDwellReady) {
      const remain = Math.max(0, MIN_DWELL_MS - (Date.now() - Number(this.data.cardOpenedAt || 0)));
      this._scheduleDwellReady(remain);
    }

    if (this.data.activeTab === "history") {
      this.loadHistory();
    } else {
      this.loadPending();
    }
  },

  onHide() {
    this._clearDwellTimer();
  },

  onUnload() {
    this._unloaded = true;
    this._clearDwellTimer();
  },

  onExitReviewer() {
    wx?.showModal?.({
      title: "退出审核",
      content: "退出后需重新输入审核账号登录。",
      confirmText: "确认退出",
      cancelText: "取消",
      success: (res: any) => {
        if (!res?.confirm) return;
        this._clearDwellTimer();
        clearReviewerSession();
        wx?.switchTab?.({
          url: "/pages/income/index",
          fail: () => {
            wx?.reLaunch?.({ url: "/pages/funnel/index" });
          },
        });
      },
    });
  },

  onSwitchTab(e: WxEvent) {
    const tab = String(e?.currentTarget?.dataset?.tab || "") as ReviewerTab;
    if (tab !== "queue" && tab !== "history") return;
    if (tab === this.data.activeTab) return;
    if (tab === "history") {
      this._clearDwellTimer();
      this.setData({ activeTab: "history", loadError: "", inlineError: "" });
      this.loadHistory();
    } else {
      this.setData({ activeTab: "queue", loadError: "", inlineError: "" });
      this.loadPending();
    }
  },

  onRefreshPending() {
    if (this.data.loading) return;
    this.loadPending();
  },

  async loadPending(opts: { autoOpenNext?: boolean; silentLoading?: boolean } = {}) {
    const seq = ++this._reqSeq;
    if (!opts.silentLoading) {
      this.setData({ loading: true, loadError: "" });
    }
    try {
      const res = await callReviewerCloud<any>("reviewer.listPending", {}, { silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const rawList: RawReviewItem[] = Array.isArray(res?.pendingReviews) ? res.pendingReviews : [];
      const pendingReviews = rawList.map(enrichQueueItem);
      const stats: ReviewerStats = {
        pendingCount: Number(res?.stats?.pendingCount ?? pendingReviews.length),
        todayDone: Number(res?.stats?.todayDone ?? 0),
        totalDone: Number(res?.stats?.totalDone ?? 0),
        exquisiteCount: Number(res?.stats?.exquisiteCount ?? 0),
        passCount: Number(res?.stats?.passCount ?? 0),
        rejectCount: Number(res?.stats?.rejectCount ?? 0),
      };
      const reviewerName =
        res?.reviewer?.displayName || res?.reviewer?.username || this.data.reviewerName;

      if (opts.autoOpenNext) {
        if (pendingReviews.length > 0 && pendingReviews[0]) {
          this.setData({ reviewerName, stats, pendingReviews, loadError: "" });
          await this.openReviewCard(pendingReviews[0]._id, { silentLoading: true });
          return;
        }
        this._clearDwellTimer();
        this.setData({
          reviewerName,
          stats,
          pendingReviews,
          activeCard: null,
          rejectPanelOpen: false,
          selectedPartTags: [],
          partTagOptions: buildPartTagOptions([]),
          loadError: "",
          loading: false,
        });
        return;
      }

      this.setData({
        reviewerName,
        stats,
        pendingReviews,
        loadError: "",
        loading: false,
      });
    } catch (err: any) {
      if (this._unloaded || seq !== this._reqSeq) return;
      if (this._handleAuthFailure(err)) return;
      this.setData({
        loadError: err?.message || "加载待审列表失败，请重试",
        loading: false,
      });
    }
  },

  async loadHistory() {
    const seq = ++this._reqSeq;
    this.setData({ loading: true, loadError: "" });
    try {
      const res = await callReviewerCloud<any>("reviewer.listHistory", { limit: 30 }, { silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const rawDecisions: RawDecisionItem[] = Array.isArray(res?.decisions) ? res.decisions : [];
      const decisions = rawDecisions.map(enrichDecisionItem);
      const stats: ReviewerStats = {
        pendingCount: this.data.stats.pendingCount,
        todayDone: Number(res?.stats?.todayDone ?? 0),
        totalDone: Number(res?.stats?.totalDone ?? 0),
        exquisiteCount: Number(res?.stats?.exquisiteCount ?? 0),
        passCount: Number(res?.stats?.passCount ?? 0),
        rejectCount: Number(res?.stats?.rejectCount ?? 0),
      };
      const reviewerName =
        res?.reviewer?.displayName || res?.reviewer?.username || this.data.reviewerName;

      this.setData({
        reviewerName,
        stats,
        decisions,
        loadError: "",
        loading: false,
      });
    } catch (err: any) {
      if (this._unloaded || seq !== this._reqSeq) return;
      if (this._handleAuthFailure(err)) return;
      this.setData({
        loadError: err?.message || "加载审核记录失败，请重试",
        loading: false,
      });
    }
  },

  async onOpenCard(e: WxEvent) {
    const id = String(e?.currentTarget?.dataset?.id || "");
    if (!id || this._openingCard) return;
    await this.openReviewCard(id);
  },

  async openReviewCard(reviewId: string, opts: { silentLoading?: boolean } = {}) {
    if (!reviewId || this._openingCard) return;
    this._openingCard = true;
    const seq = ++this._reqSeq;
    if (!opts.silentLoading) {
      this.setData({ loading: true, loadError: "", inlineError: "" });
    }
    try {
      const rawCard = await callReviewerCloud<RawReviewItem>(
        "reviewer.getCard",
        { reviewId },
        { silent: true },
      );
      if (this._unloaded || seq !== this._reqSeq) return;
      if (!rawCard?._id) {
        this.setData({ loadError: "未找到该待审卡片，请刷新列表", loading: false });
        return;
      }
      this._armDwellTimer({
        activeCard: enrichReviewCard(rawCard),
        loading: false,
      });
    } catch (err: any) {
      if (this._unloaded || seq !== this._reqSeq) return;
      if (this._handleAuthFailure(err)) return;
      this.setData({
        loadError: err?.message || "打开审核卡片失败，请重试",
        loading: false,
      });
    } finally {
      this._openingCard = false;
    }
  },

  onBackToQueue() {
    this._reqSeq++;
    this._clearDwellTimer();
    this.setData({
      activeCard: null,
      rejectPanelOpen: false,
      selectedPartTags: [],
      partTagOptions: buildPartTagOptions([]),
      inlineError: "",
      loading: false,
    });
  },

  onPreviewPhoto(e: WxEvent) {
    const card = this.data.activeCard as ActiveReviewCardView | null;
    if (!card || !wx?.previewImage) return;
    const ds = e?.currentTarget?.dataset;
    const slot = String(ds?.slot || "front");
    const extraIdx = Number(ds?.index ?? 0);
    const urls = [card.frontPhotoUrl, card.sidePhotoUrl, ...(card.extraPhotoUrls || [])].filter(Boolean);
    if (!urls.length) return;
    let current = card.frontPhotoUrl || urls[0]!;
    if (slot === "side") {
      current = card.sidePhotoUrl || urls[0]!;
    } else if (slot === "extra") {
      current = card.extraPhotoUrls?.[extraIdx] || urls[0]!;
    }
    this._previewing = true;
    wx.previewImage({ current, urls });
  },

  onOpenRejectPanel() {
    this.setData({ rejectPanelOpen: true, inlineError: "" });
  },

  onCloseRejectPanel() {
    this.setData({ rejectPanelOpen: false, inlineError: "" });
  },

  onTogglePartTag(e: WxEvent) {
    const tag = String(e?.currentTarget?.dataset?.tag || "");
    if (!tag) return;
    const options = this.data.partTagOptions as Array<{ label: string; selected: boolean }>;
    const idx = options.findIndex((o) => o.label === tag);
    if (idx < 0) return;

    const nextSelected = !options[idx]!.selected;
    options[idx]!.selected = nextSelected;
    const next = new Set<string>(this.data.selectedPartTags);
    if (nextSelected) next.add(tag);
    else next.delete(tag);
    this.setData({
      [`partTagOptions[${idx}].selected`]: nextSelected,
      selectedPartTags: [...next],
      inlineError: "",
    });
  },

  async onConfirmReject() {
    if (this.data.selectedPartTags.length === 0) {
      this.setData({ inlineError: "请至少选择 1 个问题部位" });
      return;
    }
    await this.submitVerdict("reject", this.data.selectedPartTags);
  },

  async onSubmitVerdict(e: WxEvent) {
    const verdict = String(e?.currentTarget?.dataset?.verdict || "") as ReviewVerdict;
    if (verdict !== "exquisite" && verdict !== "pass" && verdict !== "reject") return;
    if (verdict === "reject") {
      if (!this.data.rejectPanelOpen && this.data.selectedPartTags.length === 0) {
        this.setData({ rejectPanelOpen: true, inlineError: "请至少选择 1 个问题部位" });
        return;
      }
      await this.onConfirmReject();
      return;
    }
    await this.submitVerdict(verdict, []);
  },

  async submitVerdict(verdict: ReviewVerdict, partTags: string[]) {
    if (this._busy || !this.data.activeCard) return;
    if (verdict === "reject" && partTags.length === 0) {
      this.setData({ inlineError: "请至少选择 1 个问题部位" });
      return;
    }
    const dwellMs = Date.now() - this.data.cardOpenedAt;
    if (!this.data.minDwellReady || dwellMs < 2000) {
      wx?.showToast?.({ title: "请先看清正侧两张成品图", icon: "none" });
      return;
    }

    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await callReviewerCloud(
        "reviewer.decide",
        {
          reviewId: this.data.activeCard._id,
          verdict,
          ...(verdict === "reject" ? { partTags } : {}),
          dwellMs,
        },
        { silent: true },
      );
      if (this._unloaded) return;
      this._clearDwellTimer();
      const label = verdict === "exquisite" ? "已判很精致" : verdict === "pass" ? "已判合格可发" : "已退回返工";
      wx?.showToast?.({ title: label, icon: "success" });
      await this.loadPending({ autoOpenNext: true, silentLoading: true });
    } catch (err: any) {
      if (this._unloaded) return;
      if (this._handleAuthFailure(err)) return;
      this.setData({ inlineError: err?.message || "提交判定失败，请重试" });
    } finally {
      this._busy = false;
      if (!this._unloaded && !this._redirectingAuth) {
        this.setData({ submitting: false });
      }
    }
  },
});
