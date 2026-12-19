import { accumulateWeaverSubscribeQuota, callWeaverCloud, fetchWeaverDashboard, getGd } from "../../utils/cloud";
import { formatPackageForV10, safeDecodeQueryParam, type FormattedPackage } from "../../utils/format";
import { createWeaverPage, nextReqSeq, runBusy, scheduleDelayedNav } from "../../utils/pageKit";

const CACHED_PACKAGES_TTL_MS = 30_000;
const remainMin = (expireAt?: number): number =>
  typeof expireAt === "number" && Number.isFinite(expireAt) ? Math.max(0, Math.ceil((expireAt - Date.now()) / 60_000)) : 42;

createWeaverPage({
  data: { submitting: false, packageId: "", pkg: null as FormattedPackage | null, remainMin: 42, showGuarantee: false, inlineError: "" },
  onLoad(query: Record<string, string>) {
    const packageId = safeDecodeQueryParam(query?.packageId);
    this.setData({ packageId });
    void this.loadOffer(packageId);
  },

  async loadOffer(packageId: string) {
    const isStale = nextReqSeq(this), gd = getGd(), cached: FormattedPackage[] = gd?.cachedPackages || [], cachedAt = Number(gd?.cachedPackagesAt || 0);
    const hit = cachedAt === 0 || Date.now() - cachedAt <= CACHED_PACKAGES_TTL_MS ? cached.find((p) => p._id === packageId && p.status === "offered") : null;
    if (hit) return this.setData({ pkg: hit, remainMin: remainMin(hit.offerExpireAt), inlineError: "" });
    try {
      const data = await fetchWeaverDashboard({ useCache: true, silent: true });
      if (isStale()) return;
      const found = (data.packages || []).map(formatPackageForV10).find((p) => p._id === packageId && p.status === "offered") || null;
      this.setData({ pkg: found, remainMin: remainMin(found?.offerExpireAt), inlineError: found ? "" : "这单已被接走或已失效，请返回查看其他新单。" });
    } catch { if (!isStale()) this.setData({ inlineError: "暂时无法加载这单信息，请返回重试。" }); }
  },

  onBackToOffers() { wx?.navigateBack?.(); },
  onToggleGuarantee() { this.setData({ showGuarantee: !this.data.showGuarantee }); },

  onRespond(e: WxEvent) {
    if (!this.data.pkg) return;
    const decision: "accept" | "reject" = e?.currentTarget?.dataset?.decision === "reject" ? "reject" : "accept";
    return runBusy(this, async () => {
      if (decision === "accept") await accumulateWeaverSubscribeQuota();
      const res = await callWeaverCloud("weaver.respondOffer", { packageId: this.data.pkg!._id, decision });
      if (this._unloaded) return;
      if (decision === "accept" && res?.status === "waiting_dispatch") {
        wx?.showToast?.({ title: "这单已被其他姐妹领走啦", icon: "none" });
        if (typeof wx?.navigateBack === "function") scheduleDelayedNav(this, () => wx.navigateBack!());
        return;
      }
      wx?.showToast?.({ title: decision === "accept" ? "已接下这一单" : "已退回这一单", icon: "success" });
      if (decision === "accept" && typeof wx?.switchTab === "function") scheduleDelayedNav(this, () => wx.switchTab!({ url: "/pages/work/index" }));
      else if (decision !== "accept" && typeof wx?.navigateBack === "function") scheduleDelayedNav(this, () => wx.navigateBack!());
    }, { fallbackErr: "操作失败，请重试。" });
  },
});
