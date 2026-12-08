import { WEAVER_APP_VERSION_TEXT } from "../../utils/format";
import { createFiveTapTrigger } from "../../utils/pageKit";

const reviewerEntry = createFiveTapTrigger("tapHint");

Page({
  _unloaded: false,

  data: {
    versionText: WEAVER_APP_VERSION_TEXT,
    tapHint: "",
    activeDoc: "" as "" | "contract" | "privacy",
  },

  onShow() {
    this._unloaded = false;
    reviewerEntry.reset(this, true);
  },

  onHide() {
    reviewerEntry.reset(this);
  },

  onUnload() {
    this._unloaded = true;
    reviewerEntry.reset(this);
  },

  onNoop() {},

  onOpenDoc(e: WxEvent) {
    const doc = String(e?.currentTarget?.dataset?.doc || "");
    if (doc === "contract" || doc === "privacy") this.setData({ activeDoc: doc });
  },

  onCloseDoc() {
    this.setData({ activeDoc: "" });
  },

  onOpenTickets() {
    wx?.navigateTo?.({ url: "/pages/tickets/index" });
  },

  onTapVersionFooter() {
    reviewerEntry.tap(this);
  },
});
