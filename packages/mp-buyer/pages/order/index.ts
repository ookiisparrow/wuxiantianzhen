import { callBuyerCloud, ensureBuyerLoggedIn, requestBuyerPayment } from "../../utils/cloud";

declare const wx: any;
declare function getApp(): any;
declare function Page(opts: Record<string, any>): void;

Page({
  _busy: false,

  data: {
    submitting: false,
    isLocalDev: false,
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
    if (query?.productId) {
      this.setData({ productId: query.productId });
    }
  },

  onShow() {
    const app = typeof getApp === "function" ? getApp() : null;
    this.setData({ isLocalDev: Boolean(app?.globalData?.localDev?.enabled) });
    const pendingId = app?.globalData?.pendingCheckoutProductId;
    if (pendingId) {
      app.globalData.pendingCheckoutProductId = "";
      this.setData({ productId: String(pendingId) });
    }
  },

  async onFillLocalDemoAddress() {
    if (!this.data.isLocalDev) return;
    const demo = {
      contactName: "陈买家",
      contactPhone: "13955556666",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路 99 号",
      isDefault: true,
    };
    this.setData(demo);
    await ensureBuyerLoggedIn(demo.contactPhone);
    const saved = await callBuyerCloud("buyer.saveAddress", demo);
    this.setData({ receiverAddrId: saved._id });
    wx.showToast({ title: "已填入演示收货地址", icon: "success" });
  },

  async onChooseWechatAddress() {
    if (!wx.chooseAddress) {
      wx.showToast({ title: "请填写完整收货地址", icon: "none" });
      return "";
    }
    const chosen: any = await new Promise((resolve, reject) => {
      wx.chooseAddress({
        success: resolve,
        fail: reject,
      });
    });
    const addrPayload = {
      contactName: String(chosen.userName || "").trim(),
      contactPhone: String(chosen.telNumber || "").trim(),
      province: String(chosen.provinceName || "").trim(),
      city: String(chosen.cityName || "").trim(),
      district: String(chosen.countyName || "").trim(),
      detail: String(chosen.detailInfo || "").trim(),
      isDefault: true,
    };
    this.setData(addrPayload);
    await ensureBuyerLoggedIn(addrPayload.contactPhone);
    const saved = await callBuyerCloud("buyer.saveAddress", addrPayload);
    this.setData({ receiverAddrId: saved._id });
    return saved._id as string;
  },

  async onBindPhoneAndSaveAddress(phone?: string) {
    const resolvedPhone = (phone || this.data.contactPhone || "").trim();
    if (
      !this.data.contactName.trim() ||
      !resolvedPhone ||
      !this.data.province.trim() ||
      !this.data.city.trim() ||
      !this.data.district.trim() ||
      !this.data.detail.trim()
    ) {
      wx.showToast({ title: "请先选择或填写完整收货地址", icon: "none" });
      return "";
    }
    await ensureBuyerLoggedIn(resolvedPhone);
    const saved = await callBuyerCloud("buyer.saveAddress", {
      contactName: this.data.contactName.trim(),
      contactPhone: resolvedPhone,
      province: this.data.province.trim(),
      city: this.data.city.trim(),
      district: this.data.district.trim(),
      detail: this.data.detail.trim(),
      isDefault: true,
    });
    this.setData({ receiverAddrId: saved._id });
    return saved._id as string;
  },

  async onPayOrder() {
    if (this._busy) return;
    if (!this.data.productId) {
      wx.showToast({ title: "请先从天真市集选择款式", icon: "none" });
      return;
    }
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await ensureBuyerLoggedIn();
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
        } else if (wx.chooseAddress) {
          addrId = await this.onChooseWechatAddress();
        }
        if (!addrId) {
          wx.showToast({ title: "请先选择真实收货地址再下单", icon: "none" });
          return;
        }
      }

      const app = typeof getApp === "function" ? getApp() : null;
      const res = await callBuyerCloud("buyer.createOrder", {
        productId: this.data.productId,
        receiverAddrId: addrId,
        qty: 1,
        referrerCreatorId: app?.globalData?.referrerCreatorId || undefined,
      });
      this.setData({
        currentOrderId: res.order?._id || "",
        orderStatus: "pending_pay",
      });

      requestBuyerPayment({
        orderId: res.order?._id || "",
        payParams: res.prepay?.payParams,
        onPaid: () => {
          this.setData({ orderStatus: "paid_waiting_dispatch" });
          wx.showToast({ title: "支付成功！", icon: "success" });
        },
      });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onInstantCancelPreDispatch() {
    if (this._busy || !this.data.currentOrderId) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await callBuyerCloud("buyer.requestRefund", {
        orderId: this.data.currentOrderId,
        reason: this.data.refundReason,
        trigger: "buyer_pre_dispatch",
      });
      this.setData({ orderStatus: "refunded_instant" });
      wx.showToast({ title: "手艺人未接单 · 已秒级原路全额退款", icon: "success" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },

  async onAfterSaleApply() {
    if (this._busy || !this.data.currentOrderId) return;
    this._busy = true;
    this.setData({ submitting: true });
    try {
      await callBuyerCloud("buyer.requestRefund", {
        orderId: this.data.currentOrderId,
        reason: this.data.refundReason,
        trigger: "buyer_in_making",
      });
      this.setData({ orderStatus: "refund_pending_review" });
      wx.showToast({ title: "已提交售后协商（保障手艺人工时）", icon: "none" });
    } finally {
      this._busy = false;
      this.setData({ submitting: false });
    }
  },
});
