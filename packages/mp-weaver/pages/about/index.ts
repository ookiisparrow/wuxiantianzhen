import { isWeaverLocalDev } from "../../utils/cloud";
import { WEAVER_APP_VERSION_TEXT } from "../../utils/format";
import { createFiveTapTrigger, createWeaverPage } from "../../utils/pageKit";

const reviewerEntry = createFiveTapTrigger("tapHint");

createWeaverPage({
  data: { versionText: WEAVER_APP_VERSION_TEXT, tapHint: "", activeDoc: "" as "" | "contract" | "privacy" },
  onShow() {
    this.setData({ versionText: `${WEAVER_APP_VERSION_TEXT} · ${isWeaverLocalDev() ? "开发版" : "正式版"}` });
    reviewerEntry.reset(this, true);
  },
  onHide() { reviewerEntry.reset(this); },
  onUnload() { reviewerEntry.reset(this); },
  onOpenDoc(e: WxEvent<{ value?: string }>) { const doc = String(e?.detail?.value || e?.currentTarget?.dataset?.doc || ""); if (doc === "contract" || doc === "privacy") this.setData({ activeDoc: doc }); },
  onCloseDoc() { this.setData({ activeDoc: "" }); },
  onOpenTickets() { wx?.navigateTo?.({ url: "/pages/tickets/index" }); },
  onTapVersionFooter() { reviewerEntry.tap(this); },
});
