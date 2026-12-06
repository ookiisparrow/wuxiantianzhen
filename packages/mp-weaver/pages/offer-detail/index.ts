import {
  accumulateWeaverSubscribeQuota,
  callWeaverCloud,
  fetchWeaverDashboard,
} from "../../utils/cloud";
import {
  formatPackageForV10,
  safeDecodeQueryParam,
  type FormattedPackage,
} from "../../utils/format";

const CACHED_PACKAGES_TTL_MS = 30_000;

Page({
  _busy: false,
  _unloaded: false,
  _reqSeq: 0,
  _navTimer: null as ReturnType<typeof setTimeout> | null,

  data: {
    submitting: false,
    packageId: "",
    pkg: null as FormattedPackage | null,
    remainMin: 42,
    showGuarantee: false,
    inlineError: "",
  },

  _clearNavTimer() {
    if (this._navTimer) {
      clearTimeout(this._navTimer);
      this._navTimer = null;
    }
  },

  onLoad(query: Record<string, string>) {
    this._unloaded = false;
    const packageId = safeDecodeQueryParam(query?.packageId);
    this.setData({ packageId });
    this.loadOffer(packageId);
  },

  onUnload() {
    this._unloaded = true;
    this._clearNavTimer();
  },

  async loadOffer(packageId: string) {
    const seq = ++this._reqSeq;
    const app = typeof getApp === "function" ? getApp() : null;
    const cached: FormattedPackage[] = app?.globalData?.cachedPackages || [];
    const cachedAt = Number(app?.globalData?.cachedPackagesAt || 0);
    const cacheFresh = cachedAt === 0 || Date.now() - cachedAt <= CACHED_PACKAGES_TTL_MS;
    const hit = cacheFresh ? cached.find((p) => p._id === packageId && p.status === "offered") : null;
    if (hit) {
      this.setData({ pkg: hit, inlineError: "" });
      return;
    }
    try {
      const data = await fetchWeaverDashboard({ useCache: true, silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const pkgs = (data.packages || []).map(formatPackageForV10);
      const found = pkgs.find((p) => p._id === packageId) || pkgs.find((p) => p.status === "offered") || null;
      this.setData({
        pkg: found,
        inlineError: found ? "" : "这单已被接走或已失效，请返回查看其他新单。",
      });
    } catch {
      if (!this._unloaded && seq === this._reqSeq) {
        this.setData({ inlineError: "暂时无法加载这单信息，请返回重试。" });
      }
    }
  },

  onNoop() {},

  onToggleGuarantee() {
    this.setData({ showGuarantee: !this.data.showGuarantee });
  },

  async onRespond(e: WxEvent) {
    if (this._busy || !this.data.pkg) return;
    const decision = String(e?.currentTarget?.dataset?.decision || "accept");
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      if (decision === "accept") {
        await accumulateWeaverSubscribeQuota();
      }
      const res = await callWeaverCloud<{ status?: string }>("weaver.respondOffer", {
        packageId: this.data.pkg._id,
        decision,
      });
      if (this._unloaded) return;

      if (decision === "accept" && res?.status === "waiting_dispatch") {
        wx?.showToast?.({ title: "这单已被其他姐妹领走啦", icon: "none" });
        if (typeof wx?.navigateBack === "function") {
          const navBack = wx.navigateBack;
          this._clearNavTimer();
          this._navTimer = setTimeout(() => {
            this._navTimer = null;
            if (!this._unloaded) navBack();
          }, 500);
          if (typeof (this._navTimer as any)?.unref === "function") (this._navTimer as any).unref();
        }
        return;
      }

      wx?.showToast?.({ title: decision === "accept" ? "已接下这一单" : "已退回这一单", icon: "success" });
      if (decision === "accept") {
        if (typeof wx?.switchTab === "function") {
          const sw = wx.switchTab;
          this._clearNavTimer();
          this._navTimer = setTimeout(() => {
            this._navTimer = null;
            if (!this._unloaded) sw({ url: "/pages/work/index" });
          }, 500);
          if (typeof (this._navTimer as any)?.unref === "function") (this._navTimer as any).unref();
        }
      } else if (typeof wx?.navigateBack === "function") {
        const navBack = wx.navigateBack;
        this._clearNavTimer();
        this._navTimer = setTimeout(() => {
          this._navTimer = null;
          if (!this._unloaded) navBack();
        }, 500);
        if (typeof (this._navTimer as any)?.unref === "function") (this._navTimer as any).unref();
      }
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "操作失败，请重试。" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },
});
