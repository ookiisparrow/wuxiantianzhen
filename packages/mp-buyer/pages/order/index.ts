import {
  callBuyerCloud,
  ensureBuyerLoggedIn,
  isBuyerLocalDev,
  isWeChatCancelError,
  normalizePhoneDigits,
  requestBuyerPayment,
  type BuyerCreateOrderResponse,
} from "../../utils/cloud";

Page({
  _busy: false,
  _unloaded: false,

  data: {
    submitting: false,
    isLocalDev: false,
    needsPhoneAuth: false,
    inlineError: "",
    productId: "",
    receiverAddrId: "",
    contactName: "",
    contactPhone: "",
    province: "",
    city: "",
    district: "",
    detail: "",
    currentOrderId: "",
    orderStatus: "",
    refundReason: "拍错重拍",
  },

  onLoad(query: Record<string, string>) {
    this._unloaded = false;
    if (query?.productId) {
      this.setData({ productId: query.productId });
    }
  },

  onShow() {
    this._unloaded = false;
    const app = typeof getApp === "function" ? getApp() : null;
    const nextIsLocalDev = Boolean(app?.globalData?.localDev?.enabled);
    const pendingId = app?.globalData?.pendingCheckoutProductId;
    const patch: Record<string, any> = {};
    if (nextIsLocalDev !== this.data.isLocalDev) {
      patch.isLocalDev = nextIsLocalDev;
    }
    if (pendingId) {
      app!.globalData!.pendingCheckoutProductId = "";
      patch.productId = String(pendingId);
      patch.inlineError = "";
    }
    if (Object.keys(patch).length > 0) {
      this.setData(patch);
    }
  },

  onUnload() {
    this._unloaded = true;
  },

  async _ensureAuth(localPhoneFallback?: string): Promise<boolean> {
    try {
      if (isBuyerLocalDev() && localPhoneFallback) {
        await ensureBuyerLoggedIn({ phone: localPhoneFallback, silent: true });
      } else {
        await ensureBuyerLoggedIn({ silent: true });
      }
      if (!this._unloaded && this.data.needsPhoneAuth) {
        this.setData({ needsPhoneAuth: false, inlineError: "" });
      }
      return true;
    } catch (err: any) {
      if (err?.code === "PHONE_REQUIRED") {
        if (!this._unloaded) {
          this.setData({
            needsPhoneAuth: true,
            inlineError: "首次下单请先授权微信手机号",
          });
        }
        return false;
      }
      throw err;
    }
  },

  async onGetPhoneNumber(e: WxEvent) {
    if (this._busy) return;
    const code = String(e?.detail?.code || "").trim();
    if (!code) {
      this.setData({ inlineError: "需要授权微信手机号才能完成下单" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await ensureBuyerLoggedIn({ phoneCode: code });
      if (!this._unloaded) {
        this.setData({ needsPhoneAuth: false, inlineError: "" });
      }
      wx?.showToast?.({ title: "手机号已授权，请继续下单", icon: "success" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "手机号授权失败，请重试" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async onFillLocalDemoAddress() {
    if (!this.data.isLocalDev || this._busy) return;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const demo = {
        contactName: "陈买家",
        contactPhone: "13955556666",
        province: "浙江省",
        city: "杭州市",
        district: "西湖区",
        detail: "文三路 99 号",
        isDefault: true,
      };
      await ensureBuyerLoggedIn(demo.contactPhone);
      const saved = await callBuyerCloud<{ _id: string }>("buyer.saveAddress", demo);
      if (!this._unloaded) {
        this.setData({ ...demo, receiverAddrId: saved._id, needsPhoneAuth: false, inlineError: "" });
      }
      wx?.showToast?.({ title: "已填入演示收货地址", icon: "success" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "填入演示地址失败" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async _chooseWechatAddressInternal(): Promise<string> {
    if (!wx?.chooseAddress) {
      wx?.showToast?.({ title: "请填写完整收货地址", icon: "none" });
      return "";
    }
    let chosen: WxChooseAddressSuccess;
    try {
      chosen = await new Promise<WxChooseAddressSuccess>((resolve, reject) => {
        wx.chooseAddress!({
          success: resolve,
          fail: reject,
        });
      });
    } catch (err) {
      if (!isWeChatCancelError(err)) {
        wx?.showToast?.({ title: "未能获取微信收货地址，请检查权限后重试", icon: "none" });
      }
      return "";
    }
    const addrPayload = {
      contactName: String(chosen.userName || "").trim(),
      contactPhone: normalizePhoneDigits(String(chosen.telNumber || "")),
      province: String(chosen.provinceName || "").trim(),
      city: String(chosen.cityName || "").trim(),
      district: String(chosen.countyName || "").trim(),
      detail: String(chosen.detailInfo || "").trim(),
      isDefault: true,
    };
    const authed = await this._ensureAuth(addrPayload.contactPhone);
    if (!authed) {
      if (!this._unloaded) this.setData(addrPayload);
      return "";
    }
    const saved = await callBuyerCloud<{ _id: string }>("buyer.saveAddress", addrPayload);
    if (!this._unloaded) {
      this.setData({ ...addrPayload, receiverAddrId: saved._id, inlineError: "" });
    }
    return saved._id;
  },

  async onChooseWechatAddress() {
    if (this._busy) return "";
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      return await this._chooseWechatAddressInternal();
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "保存收货地址失败，请重试" });
      }
      return "";
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async onBindPhoneAndSaveAddress(phone?: string) {
    const resolvedPhone = normalizePhoneDigits(phone || this.data.contactPhone || "");
    if (
      !this.data.contactName.trim() ||
      !resolvedPhone ||
      !this.data.province.trim() ||
      !this.data.city.trim() ||
      !this.data.district.trim() ||
      !this.data.detail.trim()
    ) {
      wx?.showToast?.({ title: "请先选择或填写完整收货地址", icon: "none" });
      return "";
    }
    const authed = await this._ensureAuth(resolvedPhone);
    if (!authed) return "";
    const saved = await callBuyerCloud<{ _id: string }>("buyer.saveAddress", {
      contactName: this.data.contactName.trim(),
      contactPhone: resolvedPhone,
      province: this.data.province.trim(),
      city: this.data.city.trim(),
      district: this.data.district.trim(),
      detail: this.data.detail.trim(),
      isDefault: true,
    });
    if (!this._unloaded) {
      this.setData({ receiverAddrId: saved._id, inlineError: "" });
    }
    return saved._id;
  },

  async onPayOrder() {
    if (this._busy) return;
    if (!this.data.productId) {
      wx?.showToast?.({ title: "请先从天真市集选择款式", icon: "none" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      const authed = await this._ensureAuth();
      if (!authed) return;

      let addrId = this.data.receiverAddrId;
      if (!addrId || addrId === "addr_buyer_default") {
        const hasManualAddr = Boolean(
          this.data.contactName.trim() &&
            this.data.contactPhone.trim() &&
            this.data.province.trim() &&
            this.data.city.trim() &&
            this.data.district.trim() &&
            this.data.detail.trim(),
        );
        if (hasManualAddr) {
          addrId = await this.onBindPhoneAndSaveAddress(this.data.contactPhone);
        } else if (wx?.chooseAddress) {
          addrId = await this._chooseWechatAddressInternal();
        }
        if (!addrId) {
          if (!this.data.needsPhoneAuth) {
            wx?.showToast?.({ title: "请先选择真实收货地址再下单", icon: "none" });
          }
          return;
        }
      }

      const app = typeof getApp === "function" ? getApp() : null;
      const res = await callBuyerCloud<BuyerCreateOrderResponse>("buyer.createOrder", {
        productId: this.data.productId,
        receiverAddrId: addrId,
        qty: 1,
        referrerCreatorId: app?.globalData?.referrerCreatorId || undefined,
      });
      const orderId = res?.order?._id || "";
      if (!this._unloaded) {
        this.setData({
          currentOrderId: orderId,
          orderStatus: "pending_pay",
        });
      }

      // Invalidate catalog cache after order creation (ready-stock reservation changed)
      if (app?.globalData) {
        app.globalData._buyerCatalogCache = null;
      }

      await requestBuyerPayment({
        orderId,
        payParams: res?.prepay?.payParams,
        onPaid: () => {
          if (!this._unloaded) {
            this.setData({ orderStatus: "paid_waiting_dispatch", inlineError: "" });
          }
          wx?.showToast?.({ title: "支付成功！", icon: "success" });
        },
        onFail: (reason) => {
          if (!this._unloaded && reason && !isWeChatCancelError({ message: reason })) {
            this.setData({ inlineError: reason });
          }
        },
      });
    } catch (err: any) {
      if (!this._unloaded) {
        if (err?.code === "PHONE_REQUIRED") {
          this.setData({ needsPhoneAuth: true, inlineError: "首次下单请先授权微信手机号" });
        } else {
          this.setData({ inlineError: err?.message || "下单失败，请稍后重试" });
        }
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async onInstantCancelPreDispatch() {
    if (this._busy || !this.data.currentOrderId) return;
    if (this.data.orderStatus === "refunded_instant") return;
    if (this.data.orderStatus === "pending_pay") {
      wx?.showToast?.({ title: "当前订单尚未支付", icon: "none" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await callBuyerCloud("buyer.requestRefund", {
        orderId: this.data.currentOrderId,
        reason: this.data.refundReason,
        trigger: "buyer_pre_dispatch",
      });
      if (!this._unloaded) {
        this.setData({ orderStatus: "refunded_instant", inlineError: "" });
      }
      wx?.showToast?.({ title: "手艺人未接单 · 已秒级原路全额退款", icon: "success" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "退款申请失败，请稍后重试" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async onAfterSaleApply() {
    if (this._busy || !this.data.currentOrderId) return;
    if (this.data.orderStatus === "refunded_instant") return;
    if (this.data.orderStatus === "pending_pay") {
      wx?.showToast?.({ title: "当前订单尚未支付", icon: "none" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      await callBuyerCloud("buyer.requestRefund", {
        orderId: this.data.currentOrderId,
        reason: this.data.refundReason,
        trigger: "buyer_in_making",
      });
      if (!this._unloaded) {
        this.setData({ orderStatus: "refund_pending_review", inlineError: "" });
      }
      wx?.showToast?.({ title: "已提交售后协商（保障手艺人工时）", icon: "none" });
    } catch (err: any) {
      if (!this._unloaded) {
        this.setData({ inlineError: err?.message || "售后申请失败，请稍后重试" });
      }
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },
});
