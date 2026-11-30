import { callBuyerCloud } from "../../utils/cloud";

declare const wx: any;
declare function Page(opts: Record<string, any>): void;

Page({
  _timer: null as any,
  _busy: false,

  data: {
    submitting: false,
    isActiveVolunteer: false,
    points: 0,
    examAnswers: {
      q1: "B",
      q2: "A",
      q3: "A",
      q4: "B",
      q5: "A",
    } as Record<string, string>,
    reviewIdInput: "",
    pendingReviews: [] as any[],
    card: null as any,
    cardOpenedAt: 0,
    minDwellReady: false,
    selectedScore: 5,
    selectedTags: [] as string[],
    availableTags: ["针目匀称", "塞棉饱满", "尺寸达标", "收口微露棉", "尺寸偏小"],
  },

  onShow() {
    this.loadPendingList();
  },

  onUnload() {
    if (this._timer) clearTimeout(this._timer);
  },

  async loadPendingList() {
    try {
      const res = await callBuyerCloud("volunteer.listPending", {});
      this.setData({
        isActiveVolunteer: Boolean(res?.isActive),
        points: Number(res?.points || 0),
        pendingReviews: Array.isArray(res?.pendingReviews) ? res.pendingReviews : [],
      });
    } catch {
      // Ignore if not logged in or user is a weaver
    }
  },

  onSelectExamAnswer(e: any) {
    const qid = String(e.currentTarget.dataset.qid || "");
    const ans = String(e.currentTarget.dataset.answer || "");
    if (!qid || !ans) return;
    this.setData({ [`examAnswers.${qid}`]: ans });
  },

  async onPassOnboardingExam() {
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const vol = await callBuyerCloud("volunteer.passExam", { answers: this.data.examAnswers });
      this.setData({
        isActiveVolunteer: vol.status === "active",
        points: vol.points ?? 10,
      });
      wx.showToast({ title: "5题找茬满分 · 荣任陪审员！", icon: "success" });
      await this.loadPendingList();
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  onInputReviewId(e: any) {
    this.setData({ reviewIdInput: e.detail.value || "" });
  },

  onPickPendingReview(e: any) {
    const id = String(e.currentTarget?.dataset?.id || "");
    if (!id) return;
    this.setData({ reviewIdInput: id });
    this.onLoadBlindCard();
  },

  async onLoadBlindCard() {
    if (!this.data.reviewIdInput) {
      wx.showToast({ title: "请输入待盲审单号", icon: "none" });
      return;
    }
    const card = await callBuyerCloud("volunteer.getCard", { reviewId: this.data.reviewIdInput });
    if (this._timer) clearTimeout(this._timer);

    this.setData({
      card,
      cardOpenedAt: Date.now(),
      minDwellReady: false,
      selectedScore: 5,
      selectedTags: [],
    });

    // ~2s invisible browse anti-misclick guard (docs/07 §2.4 & §4.3; no rigid 8s countdown lock)
    this._timer = setTimeout(() => {
      this._timer = null;
      this.setData({ minDwellReady: true });
    }, 2000);
  },

  onSelectScore(e: any) {
    this.setData({ selectedScore: Number(e.currentTarget.dataset.score) });
  },

  onToggleTag(e: any) {
    const tag = String(e.currentTarget.dataset.tag);
    const cur = new Set(this.data.selectedTags);
    if (cur.has(tag)) cur.delete(tag);
    else cur.add(tag);
    this.setData({ selectedTags: [...cur] });
  },

  async onSubmitVote() {
    if (this._busy || !this.data.card) return;
    const dwellMs = Date.now() - this.data.cardOpenedAt;
    if (!this.data.minDwellReady || dwellMs < 2000) {
      wx.showToast({ title: "请先看完正侧两张照片再提交", icon: "none" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true });
    try {
      const res = await callBuyerCloud("volunteer.vote", {
        reviewId: this.data.card._id,
        score: this.data.selectedScore,
        tags: this.data.selectedTags,
        dwellMs,
      });
      this.setData({
        card: null,
        points: this.data.points + 2,
      });
      wx.showToast({ title: `投票已收录（状态：${res.reviewStatus}）`, icon: "success" });
      await this.loadPendingList();
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
