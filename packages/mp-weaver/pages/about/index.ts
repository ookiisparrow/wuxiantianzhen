import {
  REVIEWER_ENTRY_REQUIRED_TAPS,
  REVIEWER_ENTRY_TAP_WINDOW_MS,
  WEAVER_APP_VERSION_TEXT,
} from "../../utils/format";

type AboutDocKind = "" | "contract" | "privacy";

Page({
  _tapCount: 0,
  _lastTapAt: 0,
  _hintTimer: null as ReturnType<typeof setTimeout> | null,
  _unloaded: false,

  data: {
    versionText: WEAVER_APP_VERSION_TEXT,
    tapHint: "",
    activeDoc: "" as AboutDocKind,
  },

  _clearHintTimer() {
    if (this._hintTimer) {
      clearTimeout(this._hintTimer);
      this._hintTimer = null;
    }
  },

  onShow() {
    this._unloaded = false;
    this._clearHintTimer();
    this._tapCount = 0;
    this._lastTapAt = 0;
    if (this.data.tapHint) {
      this.setData({ tapHint: "" });
    }
  },

  onHide() {
    this._clearHintTimer();
    this._tapCount = 0;
    this._lastTapAt = 0;
  },

  onUnload() {
    this._unloaded = true;
    this._clearHintTimer();
  },

  onNoop() {},

  onOpenDoc(e: WxEvent) {
    const doc = String(e?.currentTarget?.dataset?.doc || "") as AboutDocKind;
    if (doc === "contract" || doc === "privacy") {
      this.setData({ activeDoc: doc });
    }
  },

  onCloseDoc() {
    this.setData({ activeDoc: "" });
  },

  onOpenTickets() {
    wx?.navigateTo?.({ url: "/pages/tickets/index" });
  },

  onTapVersionFooter() {
    const now = Date.now();
    if (now - this._lastTapAt > REVIEWER_ENTRY_TAP_WINDOW_MS) {
      this._tapCount = 0;
    }
    this._lastTapAt = now;
    this._tapCount += 1;
    const left = REVIEWER_ENTRY_REQUIRED_TAPS - this._tapCount;
    this._clearHintTimer();
    if (left > 0) {
      const hint = this._tapCount >= 3 ? `再点 ${left} 次进入审核登录` : "";
      if (hint !== this.data.tapHint) {
        this.setData({ tapHint: hint });
      }
      if (hint) {
        this._hintTimer = setTimeout(() => {
          this._hintTimer = null;
          this._tapCount = 0;
          if (!this._unloaded && this.data.tapHint) {
            this.setData({ tapHint: "" });
          }
        }, REVIEWER_ENTRY_TAP_WINDOW_MS);
        if (typeof (this._hintTimer as any)?.unref === "function") {
          (this._hintTimer as any).unref();
        }
      }
      return;
    }
    this._tapCount = 0;
    this._lastTapAt = 0;
    this.setData({ tapHint: "" });
    wx?.navigateTo?.({ url: "/pages/reviewer-login/index" });
  },
});
