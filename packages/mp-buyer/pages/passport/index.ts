import type { CloudActionOutput } from "../../../shared/src/contracts/cloudContracts.ts";
import {
  callBuyerCloud,
  ensureBuyerLoggedIn,
  getAppGlobal,
  isBuyerLocalDev,
  isWeChatCancelError,
  readErrorCode,
  readErrorMessage,
} from "../../utils/cloud";

type PassportClaimData = CloudActionOutput<"buyer.claimPassport">;

const toast = (title: string, icon: "success" | "none" = "none") => wx?.showToast?.({ title, icon });

function formatClaimedDate(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

Page({
  _busy: false,
  _unloaded: false,
  data: {
    bagQrCode: "",
    submitting: false,
    needsPhoneAuth: false,
    isLocalDev: false,
    inlineError: "",
    passport: null as (PassportClaimData & { claimedDateText: string; itemsSummary: string }) | null,
  },

  onLoad(q: Record<string, string>) {
    this._unloaded = false;
    const rawCode = String(q?.code || q?.bagQrCode || "").trim();
    const isLocalDev = isBuyerLocalDev();
    this.setData({ isLocalDev, ...(rawCode ? { bagQrCode: rawCode } : {}) });
    if (rawCode) void this.onClaimPassport();
  },

  onUnload() {
    this._unloaded = true;
  },

  onInputBagQrCode(e: WxInputEvent) {
    this.setData({ bagQrCode: String(e?.detail?.value || "").trim(), inlineError: "" });
  },

  onScanBagQrCode() {
    if (this._busy) return;
    if (!wx?.scanCode) return toast("当前环境不支持扫码，请手动输入袋卡编号");
    wx.scanCode({
      onlyFromCamera: false,
      success: (res) => {
        const scanned = String(res?.result || "").trim();
        if (!scanned) return toast("未识别到袋卡二维码");
        this.setData({ bagQrCode: scanned, inlineError: "" });
        void this.onClaimPassport();
      },
      fail: (err) => {
        if (!isWeChatCancelError(err)) toast("扫码取消或失败，可手动输入袋卡编号");
      },
    });
  },

  async onGetPhoneNumber(e: WxEvent) {
    const code = String(e?.detail?.code || "").trim();
    if (!code) return this.setData({ inlineError: "请授权微信手机号后再认领作品护照" });
    if (this._busy) return;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await ensureBuyerLoggedIn({ phoneCode: code });
      if (!this._unloaded) this.setData({ needsPhoneAuth: false });
      toast("手机号已授权", "success");
    } catch (err: unknown) {
      if (!this._unloaded) this.setData({ inlineError: readErrorMessage(err, "手机号授权失败，请重试") });
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
    if (!this._unloaded && this.data.bagQrCode) void this.onClaimPassport();
  },

  async onClaimPassport() {
    if (this._busy) return;
    const bagQrCode = String(this.data.bagQrCode || "").trim();
    if (!bagQrCode) return this.setData({ inlineError: "请先扫描袋卡二维码或输入袋卡编号" });
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await ensureBuyerLoggedIn({ silent: true });
      const res = await callBuyerCloud("buyer.claimPassport", { bagQrCode }, { silent: true });
      if (this._unloaded) return;
      const itemsSummary = (res.items || []).map((it) => `${it.skuName || it.skuCode} × ${it.qty}`).join("、");
      this.setData({
        bagQrCode: res.bagQrCode,
        needsPhoneAuth: false,
        passport: { ...res, claimedDateText: formatClaimedDate(res.claimedAt), itemsSummary },
      });
      toast(res.alreadyClaimed ? "已打开您的作品护照" : "作品护照认领成功", "success");
    } catch (err: unknown) {
      if (!this._unloaded) {
        if (readErrorCode(err) === "PHONE_REQUIRED") {
          this.setData({ needsPhoneAuth: true, inlineError: "首次认领护照请先授权微信手机号" });
        } else {
          this.setData({ inlineError: readErrorMessage(err, "认领作品护照失败，请核对袋卡编号后重试") });
        }
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  onRepeatOrder() {
    const shortCode = String(this.data.passport?.weaverShortCode || "").trim().toUpperCase();
    if (!shortCode) return;
    const gd = getAppGlobal();
    if (gd) gd.pendingPreferredWeaverShortCode = shortCode;
    wx?.switchTab?.({ url: "/pages/mall/index" });
  },
});
