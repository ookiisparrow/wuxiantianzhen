import { callReviewerCloud, clearReviewerSession, getReviewerSession } from "../../utils/cloud";
import { clearTimer, runBusy, startTimer, type TimerHandle } from "../../utils/pageKit";

export type ReviewVerdict = "exquisite" | "pass" | "reject";
type ReviewerTab = "queue" | "history";

const MIN_DWELL_MS = 2000;
const REJECT_PART_TAGS = ["尺寸超差", "五官歪斜", "瘪塌露棉", "收口线头", "脏污杂色", "直绣字母有误"] as const;
const SCENE_LABELS: Record<string, string> = { shipment_qc: "成品审核", funnel_trial: "试钩审核", funnel_portfolio: "作品审核" };

function redactBlindReviewId(id: string): string {
  const raw = String(id || "").trim();
  if (!raw) return "盲审单";
  const redacted = raw.replace(/usr_[A-Za-z0-9_-]+/g, "ANON");
  if (/^rev_portfolio_/i.test(redacted)) return `作品单 #${redacted.slice(-4).toUpperCase()}`;
  if (/^rev_trial_/i.test(redacted)) return `试钩单 #${redacted.slice(-4).toUpperCase()}`;
  return redacted;
}
const VERDICT_META: Record<ReviewVerdict, { text: string; pillClass: string }> = {
  exquisite: { text: "很精致", pillClass: "ok" },
  pass: { text: "合格可发", pillClass: "brand" },
  reject: { text: "需返工", pillClass: "bad" },
};

interface RawReviewItem {
  _id: string;
  scene: string;
  skuCode?: string;
  skuName?: string;
  customEmbroideryText?: string;
  photoSlots?: { frontOnScaleCard?: string; sidePlumpness?: string };
  photoFileIds?: string[];
  createdAt: number;
}

interface ActiveReviewCardView {
  _id: string;
  scene: string;
  displayTitle: string;
  sceneLabel: string;
  createdText: string;
  customEmbroideryText: string;
  photos: Array<{ key: string; label: string; url: string; emptyText: string; failText: string; lazy?: boolean }>;
}

const EMPTY_STATS = { pendingCount: 0, todayDone: 0, totalDone: 0, exquisiteCount: 0, passCount: 0, rejectCount: 0 };
const buildPartTagOptions = () => REJECT_PART_TAGS.map((label) => ({ label, selected: false }));

function fmtTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const enrichQueue = (r: RawReviewItem) => ({
  _id: r._id,
  displayId: redactBlindReviewId(r._id),
  displayTitle: r.skuName || r.skuCode || SCENE_LABELS[r.scene] || "成品审核",
  sceneLabel: SCENE_LABELS[r.scene] || "成品审核",
  createdText: fmtTime(r.createdAt),
  customEmbroideryText: r.customEmbroideryText || "",
});

function enrichCard(r: RawReviewItem): ActiveReviewCardView {
  const ids = Array.isArray(r.photoFileIds) ? r.photoFileIds.filter(Boolean) : [];
  const isPort = r.scene === "funnel_portfolio";
  const extras = !r.photoSlots && ids.length > 2 ? ids.slice(2) : [];
  return {
    ...enrichQueue(r),
    scene: r.scene,
    photos: [
      { key: "front", label: isPort ? "图 1 · 作品正面" : "上 · 正面刻度卡照", url: r.photoSlots?.frontOnScaleCard || ids[0] || "", emptyText: "暂无正面照片", failText: "正面照片加载失败" },
      { key: "side", label: isPort ? "图 2 · 针脚近照" : "下 · 侧面饱满度照", url: r.photoSlots?.sidePlumpness || ids[1] || "", emptyText: "暂无侧面照片", failText: "侧面照片加载失败" },
      ...extras.map((url, idx) => ({ key: `extra_${idx}`, label: `图 ${idx + 3} · 作品补充照`, url, emptyText: "暂无补充照片", failText: "补充照片加载失败", lazy: true })),
    ],
  };
}

const emptyCardPatch = (extra: Record<string, any> = {}) => ({
  activeCard: null,
  rejectPanelOpen: false,
  selectedPartTags: [] as string[],
  partTagOptions: buildPartTagOptions(),
  photoFailed: {} as Record<string, boolean>,
  hasPhotoError: false,
  inlineError: "",
  ...extra,
});

Page({
  _timer: null as TimerHandle,
  _busy: false,
  _openingCard: false,
  _previewing: false,
  _unloaded: false,
  _redirectingAuth: false,
  _listReqSeq: 0,
  _cardReqSeq: 0,
  _exitedCardSeq: 0,

  _nextListSeq() {
    const seq = ++this._listReqSeq;
    return () => this._unloaded || seq !== this._listReqSeq;
  },

  _nextCardSeq() {
    const seq = ++this._cardReqSeq;
    return () => this._unloaded || seq !== this._cardReqSeq;
  },

  data: {
    activeTab: "queue" as ReviewerTab,
    reviewerName: "",
    loading: false,
    submitting: false,
    loadError: "",
    inlineError: "",
    stats: { ...EMPTY_STATS },
    pendingReviews: [] as ReturnType<typeof enrichQueue>[],
    activeCard: null as ActiveReviewCardView | null,
    cardOpenedAt: 0,
    minDwellReady: false,
    rejectPanelOpen: false,
    selectedPartTags: [] as string[],
    partTagOptions: buildPartTagOptions(),
    photoFailed: {} as Record<string, boolean>,
    hasPhotoError: false,
    decisions: [] as Array<{ _id: string; reviewId: string; displayId: string; displayTitle: string; verdictText: string; verdictPillClass: string; tagsText: string; timeText: string }>,
  },

  _scheduleDwellReady(delayMs: number) {
    this._timer = clearTimer(this._timer);
    if (delayMs <= 0) {
      if (!this._unloaded && !this.data.minDwellReady) this.setData({ minDwellReady: true });
      return;
    }
    this._timer = startTimer(() => {
      this._timer = null;
      if (!this._unloaded && this.data.activeCard) this.setData({ minDwellReady: true });
    }, delayMs);
  },

  _handleAuthFailure(err: any): boolean {
    const code = String(err?.code || "");
    if (code === "UNAUTHORIZED" || (code === "FORBIDDEN" && !String(err?.message || "").includes("本人"))) {
      if (this._redirectingAuth) return true;
      this._redirectingAuth = true;
      this._timer = clearTimer(this._timer);
      clearReviewerSession();
      wx?.redirectTo?.({ url: "/pages/reviewer-login/index" });
      return true;
    }
    return false;
  },

  _metaFrom(res: any, pendingCount: number) {
    const s = res?.stats || {};
    return {
      reviewerName: res?.reviewer?.displayName || res?.reviewer?.username || this.data.reviewerName,
      stats: {
        pendingCount,
        todayDone: Number(s.todayDone ?? 0),
        totalDone: Number(s.totalDone ?? 0),
        exquisiteCount: Number(s.exquisiteCount ?? 0),
        passCount: Number(s.passCount ?? 0),
        rejectCount: Number(s.rejectCount ?? 0),
      },
    };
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
    const name = session.reviewer.displayName || session.reviewer.username;
    if (name !== this.data.reviewerName) this.setData({ reviewerName: name });
    if (this.data.activeCard && !this.data.minDwellReady) {
      this._scheduleDwellReady(Math.max(0, MIN_DWELL_MS - (Date.now() - Number(this.data.cardOpenedAt || 0))));
    }
    if (this._previewing) {
      this._previewing = false;
      return;
    }
    if (this.data.activeCard) return;
    if (this.data.activeTab === "history") this.loadHistory();
    else this.loadPending();
  },

  onHide() { this._timer = clearTimer(this._timer); },
  onUnload() {
    this._unloaded = true;
    this._timer = clearTimer(this._timer);
  },

  onExitReviewer() {
    wx?.showModal?.({
      title: "退出审核",
      content: "退出后需重新输入审核账号登录。",
      confirmText: "确认退出",
      cancelText: "取消",
      success: (res: any) => {
        if (!res?.confirm) return;
        this._timer = clearTimer(this._timer);
        clearReviewerSession();
        wx?.switchTab?.({ url: "/pages/income/index", fail: () => wx?.reLaunch?.({ url: "/pages/funnel/index" }) });
      },
    });
  },

  onSwitchTab(e: WxEvent) {
    const tab = String(e?.currentTarget?.dataset?.tab || "") as ReviewerTab;
    if ((tab !== "queue" && tab !== "history") || tab === this.data.activeTab) return;
    if (tab === "history") {
      this._exitedCardSeq++;
      this._timer = clearTimer(this._timer);
    }
    this.setData({ activeTab: tab, loadError: "", inlineError: "" });
    if (tab === "history") this.loadHistory();
    else this.loadPending();
  },

  onRefreshPending() { if (!this.data.loading) this.loadPending(); },

  async _fetchList(action: string, payload: Record<string, unknown>, errMsg: string, onData: (res: any) => Promise<void> | void, silentLoading = false) {
    const isStale = this._nextListSeq();
    if (!silentLoading) this.setData({ loading: true, loadError: "" });
    try {
      const res = await callReviewerCloud<any>(action, payload, { silent: true });
      if (!isStale()) await onData(res);
    } catch (err: any) {
      if (!isStale() && !this._handleAuthFailure(err)) this.setData({ loadError: err?.message || errMsg, loading: false });
    }
  },

  async loadPending(opts: { autoOpenNext?: boolean; silentLoading?: boolean } = {}) {
    await this._fetchList("reviewer.listPending", {}, "加载待审列表失败，请重试", async (res) => {
      const pendingReviews = (Array.isArray(res?.pendingReviews) ? res.pendingReviews : []).map(enrichQueue);
      const meta = this._metaFrom(res, Number(res?.stats?.pendingCount ?? pendingReviews.length));
      if (opts.autoOpenNext) {
        const first = pendingReviews[0];
        if (first) {
          this.setData({ ...meta, pendingReviews, loadError: "" });
          await this.openReviewCard(first._id, { silentLoading: true });
          return;
        }
        this._timer = clearTimer(this._timer);
        this.setData(emptyCardPatch({ ...meta, pendingReviews, loadError: "", loading: false }));
        return;
      }
      this.setData({ ...meta, pendingReviews, loadError: "", loading: false });
    }, opts.silentLoading);
  },

  async loadHistory() {
    await this._fetchList("reviewer.listHistory", { limit: 30 }, "加载审核记录失败，请重试", (res) => {
      const decisions = (Array.isArray(res?.decisions) ? res.decisions : []).map((d: any) => {
        const vm = VERDICT_META[d.verdict as ReviewVerdict] || VERDICT_META.pass;
        return {
          _id: d._id,
          reviewId: d.reviewId,
          displayId: redactBlindReviewId(d.reviewId || d._id),
          displayTitle: d.skuName || d.skuCode || SCENE_LABELS[d.scene] || "匿名审图单",
          verdictText: vm.text,
          verdictPillClass: vm.pillClass,
          tagsText: (Array.isArray(d.partTags) ? d.partTags : []).join("、"),
          timeText: fmtTime(d.createdAt),
        };
      });
      this.setData({ ...this._metaFrom(res, this.data.stats.pendingCount), decisions, loadError: "", loading: false });
    });
  },

  async onOpenCard(e: WxEvent) {
    const id = String(e?.currentTarget?.dataset?.id || "");
    if (id && !this._openingCard) await this.openReviewCard(id);
  },

  async openReviewCard(reviewId: string, opts: { silentLoading?: boolean } = {}) {
    if (!reviewId || this._openingCard) return;
    this._openingCard = true;
    const isStale = this._nextCardSeq();
    if (!opts.silentLoading) this.setData({ loading: true, loadError: "", inlineError: "" });
    try {
      const raw = await callReviewerCloud<RawReviewItem>("reviewer.getCard", { reviewId }, { silent: true });
      if (isStale()) return;
      if (!raw?._id) return this.setData({ loadError: "未找到该待审卡片，请刷新列表", loading: false });
      this._timer = clearTimer(this._timer);
      const card = enrichCard(raw);
      const missingRequiredPhoto = !card.photos.slice(0, 2).every((p) => Boolean(p.url));
      this.setData(emptyCardPatch({ activeCard: card, hasPhotoError: missingRequiredPhoto, cardOpenedAt: Date.now(), minDwellReady: false, loading: false }));
      this._scheduleDwellReady(MIN_DWELL_MS);
    } catch (err: any) {
      if (!isStale() && !this._handleAuthFailure(err)) this.setData({ loadError: err?.message || "打开审核卡片失败，请重试", loading: false });
    } finally {
      this._openingCard = false;
    }
  },

  onBackToQueue() {
    this._exitedCardSeq++;
    this._cardReqSeq++;
    this._timer = clearTimer(this._timer);
    this.setData(emptyCardPatch({ loading: false }));
  },

  onPhotoError(e: WxEvent) {
    const key = String(e?.currentTarget?.dataset?.key || "");
    if (key) this.setData({ [`photoFailed.${key}`]: true, hasPhotoError: true });
  },

  async onRetryCardPhotos() {
    const card = this.data.activeCard as ActiveReviewCardView | null;
    if (card && !this._openingCard) await this.openReviewCard(card._id);
  },

  onPreviewPhoto(e: WxEvent) {
    const card = this.data.activeCard as ActiveReviewCardView | null;
    if (!card || !wx?.previewImage) return;
    const key = String(e?.currentTarget?.dataset?.key || "front");
    const urls = card.photos.map((p) => p.url).filter(Boolean);
    if (!urls.length) return;
    this._previewing = true;
    wx.previewImage({ current: card.photos.find((p) => p.key === key)?.url || urls[0]!, urls });
  },

  onOpenRejectPanel() { this.setData({ rejectPanelOpen: true, inlineError: "" }); },
  onCloseRejectPanel() { this.setData({ rejectPanelOpen: false, inlineError: "" }); },

  onTogglePartTag(e: WxEvent) {
    const tag = String(e?.currentTarget?.dataset?.tag || "");
    const options = this.data.partTagOptions as Array<{ label: string; selected: boolean }>;
    const idx = options.findIndex((o) => o.label === tag);
    if (idx < 0) return;
    const nextSel = !options[idx]!.selected;
    options[idx]!.selected = nextSel;
    const next = new Set<string>(this.data.selectedPartTags);
    if (nextSel) next.add(tag);
    else next.delete(tag);
    this.setData({ [`partTagOptions[${idx}].selected`]: nextSel, selectedPartTags: [...next], inlineError: "" });
  },

  async onConfirmReject() {
    if (!this.data.selectedPartTags.length) return this.setData({ inlineError: "请至少选择 1 个问题部位" });
    await this.submitVerdict("reject", this.data.selectedPartTags);
  },

  async onSubmitVerdict(e: WxEvent) {
    const verdict = String(e?.currentTarget?.dataset?.verdict || "") as ReviewVerdict;
    if (verdict !== "exquisite" && verdict !== "pass" && verdict !== "reject") return;
    if (verdict === "reject") {
      if (!this.data.rejectPanelOpen && !this.data.selectedPartTags.length) {
        return this.setData({ rejectPanelOpen: true, inlineError: "请至少选择 1 个问题部位" });
      }
      return this.onConfirmReject();
    }
    await this.submitVerdict(verdict, []);
  },

  async submitVerdict(verdict: ReviewVerdict, partTags: string[]) {
    if (this._busy || !this.data.activeCard) return;
    if ((verdict === "pass" || verdict === "exquisite") && this.data.hasPhotoError) {
      return this.setData({ inlineError: "正侧两张成品图未完整加载，请先点重试加载后再判断。" });
    }
    if (verdict === "reject" && !partTags.length) return this.setData({ inlineError: "请至少选择 1 个问题部位" });
    const dwellMs = Date.now() - this.data.cardOpenedAt;
    if (!this.data.minDwellReady || dwellMs < 2000) {
      wx?.showToast?.({ title: "请先看清正侧两张成品图", icon: "none" });
      return;
    }
    const cardId = this.data.activeCard._id;
    const exitedSeq = this._exitedCardSeq;
    const advance = async (title: string, icon: "success" | "none") => {
      this._timer = clearTimer(this._timer);
      this.setData(emptyCardPatch());
      wx?.showToast?.({ title, icon });
      await this.loadPending({ autoOpenNext: this._exitedCardSeq === exitedSeq && this.data.activeTab === "queue", silentLoading: true });
    };
    await runBusy(this, async () => {
      await callReviewerCloud("reviewer.decide", { reviewId: cardId, verdict, ...(verdict === "reject" ? { partTags } : {}), dwellMs }, { silent: true });
      if (this._unloaded) return;
      await advance(verdict === "exquisite" ? "已判很精致" : verdict === "pass" ? "已判合格可发" : "已退回返工", "success");
    }, {
      skipReset: () => this._redirectingAuth,
      onError: (err) => {
        if (this._handleAuthFailure(err)) return;
        if (String(err?.code || "") === "CAS_CONFLICT") return void advance("该单已被其他审核员处理", "none");
        this.setData({ inlineError: err?.message || "提交判定失败，请重试" });
      },
    });
  },
});
