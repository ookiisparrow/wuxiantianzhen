import {
  callBuyerCloud,
  ensureBuyerLoggedIn,
  fenToYuanText,
  isBuyerLocalDev,
  isWeChatCancelError,
  normalizePhoneDigits,
  requestBuyerPayment,
  type BuyerAddressRaw,
  type BuyerOrderHistoryItem,
} from "../../utils/cloud";

type BuyerRefundTrigger = "buyer_pre_dispatch" | "buyer_in_making" | "buyer_return_7d" | "quality_defect";
type PendingPayEntry = { orderId: string; productId: string; receiverAddrId: string; createdAt: number; payParams?: Record<string, unknown> };
type ListOrdersRes = BuyerOrderHistoryItem[] | { orders?: BuyerOrderHistoryItem[]; defaultAddress?: BuyerAddressRaw | null };
const PENDING_PAY_TTL_MS = 25 * 60 * 1000;

interface OrderView {
  orderId: string;
  productId: string;
  skuCode: string;
  qty: number;
  totalYuan: string;
  orderStatus: string;
  orderStatusLabel: string;
  packageId: string;
  packageStatus: string;
  packageStatusLabel: string;
  trackingNo: string;
  carrierCode: string;
  latestRefundStatus: string;
  canRetryPay: boolean;
  canConfirmReceipt: boolean;
  canPreDispatchCancel: boolean;
  canInMakingRefund: boolean;
  canPostShipAfterSale: boolean;
}

const PRE_DISPATCH = new Set(["", "confirming", "waiting_dispatch", "offered"]);
const IN_MAKING = new Set(["making", "photo_review", "awaiting_seal", "ready_to_ship", "manual_hold"]);
const POST_SHIP = new Set(["signed"]);
const NON_REFUNDABLE = new Set(["unpaid", "pending_pay", "cancelled", "closed", "refunded", "refunded_instant"]);
const BLOCKING_REFUND = new Set(["pending_review", "refunding", "succeeded"]);
const VALID_TRIGGERS = new Set<BuyerRefundTrigger>(["buyer_pre_dispatch", "buyer_in_making", "buyer_return_7d", "quality_defect"]);

const ORDER_LABELS: Record<string, string> = {
  unpaid: "待支付",
  pending_pay: "待支付",
  closed: "已关闭",
  paid: "已支付",
  paid_waiting_dispatch: "已支付 · 安排手艺人中",
  fulfilled: "已签收完成",
  cancelled: "已取消",
  refunded: "已退款",
  refunded_instant: "已原路全额退款",
  refund_pending_review: "售后处理中",
  refund_processing: "退款处理中",
};

const PKG_LABELS: Record<string, string> = {
  confirming: "订单确认中",
  waiting_dispatch: "等待手艺人接单",
  offered: "等待手艺人接单",
  making: "手艺人制作中",
  photo_review: "成品复核中",
  awaiting_seal: "待装袋打包",
  ready_to_ship: "已打包待揽收",
  shipped: "已发出 · 运输中",
  signed: "已签收",
  settled_ready: "已完成",
  settled: "已完成",
  manual_hold: "客服协助安排中",
  cancelled: "已取消",
};

function makeOrderView(base: Partial<OrderView> & { orderId: string; orderStatus: string }, pendingPayMap: Readonly<Record<string, PendingPayEntry>> = {}): OrderView {
  const pkgStatus = base.packageStatus || "";
  const pkgId = base.packageId || "";
  const refundStatus = base.latestRefundStatus || "";
  const pendingEntry = pendingPayMap[base.orderId];
  const pendingAlive = Boolean(pendingEntry && Date.now() - pendingEntry.createdAt < PENDING_PAY_TTL_MS);
  const refundable = !NON_REFUNDABLE.has(base.orderStatus) && !BLOCKING_REFUND.has(refundStatus);
  return {
    orderId: base.orderId,
    productId: base.productId || "",
    skuCode: base.skuCode || base.productId || "手工挂件",
    qty: Number(base.qty || 1),
    totalYuan: base.totalYuan || "0.00",
    orderStatus: base.orderStatus,
    orderStatusLabel: refundStatus === "refunding" ? "退款处理中" : ORDER_LABELS[base.orderStatus] || base.orderStatus || "处理中",
    packageId: pkgId,
    packageStatus: pkgStatus,
    packageStatusLabel: (pkgStatus && PKG_LABELS[pkgStatus]) || "",
    trackingNo: base.trackingNo || "",
    carrierCode: base.carrierCode || "",
    latestRefundStatus: refundStatus,
    canRetryPay: (base.orderStatus === "unpaid" || base.orderStatus === "pending_pay") && pendingAlive,
    canConfirmReceipt: pkgStatus === "shipped" && Boolean(pkgId),
    canPreDispatchCancel: refundable && PRE_DISPATCH.has(pkgStatus),
    canInMakingRefund: refundable && IN_MAKING.has(pkgStatus),
    canPostShipAfterSale: refundable && POST_SHIP.has(pkgStatus),
  };
}

Page({
  _busy: false,
  _inNativePicker: false,
  _unloaded: false,
  _reqSeq: 0,
  _pendingPayByOrder: {} as Record<string, PendingPayEntry>,

  data: {
    submitting: false,
    loadingOrders: false,
    isLocalDev: false,
    needsPhoneAuth: false,
    inlineError: "",
    productId: "",
    receiverAddrId: "",
    addr: null as BuyerAddressRaw | null,
    currentOrderId: "",
    orderStatus: "",
    activeOrder: null as OrderView | null,
    pendingRetryOrderId: "",
    refundReason: "拍错重拍",
    orders: [] as OrderView[],
  },

  onLoad(query: Record<string, string>) {
    this._unloaded = false;
    if (query?.productId) this.setData({ productId: query.productId });
  },

  onShow() {
    this._unloaded = false;
    const gd = typeof getApp === "function" ? getApp()?.globalData : undefined;
    const nextLocal = Boolean(gd?.localDev?.enabled);
    const pendingId = gd?.pendingCheckoutProductId;
    const patch: Record<string, any> = {};
    if (nextLocal !== this.data.isLocalDev) patch.isLocalDev = nextLocal;
    if (pendingId) {
      gd!.pendingCheckoutProductId = "";
      patch.productId = String(pendingId);
      patch.inlineError = "";
      if (this.data.pendingRetryOrderId && this._pendingPayByOrder[this.data.pendingRetryOrderId]?.productId !== String(pendingId)) {
        patch.pendingRetryOrderId = "";
      }
    }
    if (Object.keys(patch).length) this.setData(patch);
    void this.loadOrderHistory();
  },

  onUnload() { this._unloaded = true; },

  _setActive(view: OrderView, extra: Record<string, any> = {}) {
    if (!this._unloaded) this.setData({ ...extra, currentOrderId: view.orderId, orderStatus: view.orderStatus, activeOrder: view });
  },

  async _runBusy<T>(fn: () => Promise<T>, fallbackErr?: string): Promise<T | undefined> {
    if (this._busy) return undefined;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try {
      return await fn();
    } catch (err: any) {
      if (!this._unloaded && fallbackErr) {
        this.setData(
          err?.code === "PHONE_REQUIRED"
            ? { needsPhoneAuth: true, inlineError: "首次下单请先授权微信手机号" }
            : { inlineError: err?.message || fallbackErr },
        );
      }
      return undefined;
    } finally {
      this._busy = false;
      if (!this._unloaded) this.setData({ submitting: false });
    }
  },

  async loadOrderHistory() {
    const seq = ++this._reqSeq;
    try {
      const res = await callBuyerCloud<ListOrdersRes>("buyer.listOrders", {}, { silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const rawOrders = Array.isArray(res) ? res : Array.isArray(res?.orders) ? res.orders : [];
      const defaultAddr = !Array.isArray(res) ? res?.defaultAddress || null : null;
      const nowMs = Date.now();
      for (const item of rawOrders) {
        const st = item.order.status;
        if (st !== "unpaid" && st !== "pending_pay") delete this._pendingPayByOrder[item.order._id];
        else if (this._pendingPayByOrder[item.order._id] && nowMs - this._pendingPayByOrder[item.order._id]!.createdAt >= PENDING_PAY_TTL_MS) {
          delete this._pendingPayByOrder[item.order._id];
        }
      }
      const orders = rawOrders.map((it) =>
        makeOrderView({
          orderId: it.order._id,
          productId: it.order.productId,
          skuCode: it.order.skuCode,
          qty: it.order.qty,
          totalYuan: fenToYuanText(it.order.totalPaidFen),
          orderStatus: it.order.status || "",
          packageId: it.packageId,
          packageStatus: it.packageStatus,
          trackingNo: it.trackingNo,
          carrierCode: it.carrierCode,
          latestRefundStatus: it.latestRefund?.status,
        }, this._pendingPayByOrder),
      );
      const target = (this.data.currentOrderId ? orders.find((v) => v.orderId === this.data.currentOrderId) : undefined) || orders[0];
      const patch: Record<string, any> = { orders, needsPhoneAuth: false, loadingOrders: false };
      if (!this.data.receiverAddrId && defaultAddr?._id) Object.assign(patch, { receiverAddrId: defaultAddr._id, addr: defaultAddr });
      if (target) Object.assign(patch, { currentOrderId: target.orderId, orderStatus: target.orderStatus, activeOrder: target });
      if (this.data.pendingRetryOrderId && !this._pendingPayByOrder[this.data.pendingRetryOrderId]) patch.pendingRetryOrderId = "";
      this.setData(patch);
    } catch (err: any) {
      if (!this._unloaded && seq === this._reqSeq) {
        this.setData({ loadingOrders: false, ...(err?.code === "PHONE_REQUIRED" ? { needsPhoneAuth: true } : {}) });
      }
    }
  },

  async _ensureAuth(localPhone?: string): Promise<boolean> {
    try {
      await ensureBuyerLoggedIn(isBuyerLocalDev() && localPhone ? { phone: localPhone, silent: true } : { silent: true });
      if (!this._unloaded && this.data.needsPhoneAuth) this.setData({ needsPhoneAuth: false, inlineError: "" });
      return true;
    } catch (err: any) {
      if (err?.code === "PHONE_REQUIRED") {
        if (!this._unloaded) this.setData({ needsPhoneAuth: true, inlineError: "首次下单请先授权微信手机号" });
        return false;
      }
      throw err;
    }
  },

  async _saveAddress(addr: BuyerAddressRaw): Promise<string> {
    if (!(await this._ensureAuth(addr.contactPhone))) {
      if (!this._unloaded) this.setData({ addr });
      return "";
    }
    const saved = await callBuyerCloud<{ _id: string }>("buyer.saveAddress", { ...addr, isDefault: true });
    if (!this._unloaded) this.setData({ addr, receiverAddrId: saved._id, needsPhoneAuth: false, inlineError: "" });
    return saved._id;
  },

  async onGetPhoneNumber(e: WxEvent) {
    const code = String(e?.detail?.code || "").trim();
    if (!code) return this.setData({ inlineError: "需要授权微信手机号才能完成下单" });
    await this._runBusy(async () => {
      await ensureBuyerLoggedIn({ phoneCode: code });
      if (!this._unloaded) this.setData({ needsPhoneAuth: false, inlineError: "" });
      wx?.showToast?.({ title: "手机号已授权，请继续下单", icon: "success" });
      await this.loadOrderHistory();
    }, "手机号授权失败，请重试");
  },

  async onFillLocalDemoAddress() {
    if (!this.data.isLocalDev) return;
    await this._runBusy(async () => {
      await this._saveAddress({ contactName: "陈买家", contactPhone: "13955556666", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 99 号" });
      wx?.showToast?.({ title: "已填入演示收货地址", icon: "success" });
    }, "填入演示地址失败");
  },

  async _pickWechatAddress(): Promise<string> {
    if (this._inNativePicker) return "";
    if (!wx?.chooseAddress) {
      wx?.showToast?.({ title: "请填写完整收货地址", icon: "none" });
      return "";
    }
    let chosen: WxChooseAddressSuccess;
    this._inNativePicker = true;
    try {
      chosen = await new Promise<WxChooseAddressSuccess>((resolve, reject) => wx.chooseAddress!({ success: resolve, fail: reject }));
    } catch (err) {
      if (!isWeChatCancelError(err)) wx?.showToast?.({ title: "未能获取微信收货地址，请检查权限后重试", icon: "none" });
      return "";
    } finally {
      this._inNativePicker = false;
    }
    return this._saveAddress({
      contactName: String(chosen.userName || "").trim(),
      contactPhone: normalizePhoneDigits(String(chosen.telNumber || "")),
      province: String(chosen.provinceName || "").trim(),
      city: String(chosen.cityName || "").trim(),
      district: String(chosen.countyName || "").trim(),
      detail: String(chosen.detailInfo || "").trim(),
    });
  },

  async onChooseWechatAddress() {
    if (this._inNativePicker) return "";
    return (await this._runBusy(() => this._pickWechatAddress(), "保存收货地址失败，请重试")) ?? "";
  },

  async _invokePay(entry: PendingPayEntry): Promise<boolean> {
    const paid = await requestBuyerPayment({
      orderId: entry.orderId,
      payParams: entry.payParams,
      onPaid: () => {
        delete this._pendingPayByOrder[entry.orderId];
        this._setActive(makeOrderView({ orderId: entry.orderId, orderStatus: "paid_waiting_dispatch", packageId: this.data.activeOrder?.packageId, packageStatus: "waiting_dispatch" }), { pendingRetryOrderId: "", inlineError: "" });
        wx?.showToast?.({ title: "支付成功！", icon: "success" });
      },
      onFail: (reason) => { if (!this._unloaded && reason && !isWeChatCancelError({ message: reason })) this.setData({ inlineError: reason }); },
    });
    if (paid && !this._unloaded) void this.loadOrderHistory();
    return paid;
  },

  async onPayOrder() {
    if (!this.data.productId) return wx?.showToast?.({ title: "请先从天真市集选择款式", icon: "none" });
    await this._runBusy(async () => {
      if (!(await this._ensureAuth())) return;
      let addrId = this.data.receiverAddrId;
      if (!addrId || addrId === "addr_buyer_default") {
        const a = this.data.addr as BuyerAddressRaw | null;
        if (a?.contactName && a.contactPhone && a.province && a.city && a.district && a.detail) addrId = await this._saveAddress(a);
        else if (wx?.chooseAddress) addrId = await this._pickWechatAddress();
        if (!addrId) {
          if (!this.data.needsPhoneAuth) wx?.showToast?.({ title: "请先选择真实收货地址再下单", icon: "none" });
          return;
        }
      }
      const nowMs = Date.now();
      const pending = this._pendingPayByOrder as Record<string, PendingPayEntry>;
      const rawExisting = this.data.pendingRetryOrderId
        ? pending[this.data.pendingRetryOrderId]
        : Object.values(pending).find((p) => p.productId === this.data.productId && p.receiverAddrId === addrId);
      const existing = rawExisting && nowMs - rawExisting.createdAt < PENDING_PAY_TTL_MS && rawExisting.receiverAddrId === addrId
        ? rawExisting
        : undefined;
      if (rawExisting && !existing) delete pending[rawExisting.orderId];
      if (existing && existing.productId === this.data.productId) {
        this._setActive(makeOrderView({ orderId: existing.orderId, orderStatus: "pending_pay" }), { pendingRetryOrderId: existing.orderId });
        await this._invokePay(existing);
        return;
      }
      const gd = typeof getApp === "function" ? getApp()?.globalData : undefined;
      const res = await callBuyerCloud<{ order?: { _id?: string }; prepay?: { payParams?: Record<string, unknown> } }>("buyer.createOrder", {
        productId: this.data.productId,
        receiverAddrId: addrId,
        qty: 1,
        referrerCreatorId: gd?.referrerCreatorId || undefined,
      });
      const orderId = res?.order?._id || "";
      const entry: PendingPayEntry = { orderId, productId: this.data.productId, receiverAddrId: addrId, createdAt: Date.now(), payParams: res?.prepay?.payParams };
      if (orderId && (isBuyerLocalDev() || (entry.payParams && Object.keys(entry.payParams).length > 0))) pending[orderId] = entry;
      this._setActive(makeOrderView({ orderId, orderStatus: "pending_pay" }), { pendingRetryOrderId: pending[orderId] ? orderId : "" });
      if (gd) gd._buyerCatalogCache = null;
      await this._invokePay(entry);
    }, "下单失败，请稍后重试");
  },

  async onRetryUnpaidOrder(e: WxEvent) {
    const orderId = String(e?.currentTarget?.dataset?.orderId || this.data.pendingRetryOrderId || "");
    const entry = this._pendingPayByOrder[orderId];
    if (!entry || Date.now() - entry.createdAt >= PENDING_PAY_TTL_MS) {
      if (entry) delete this._pendingPayByOrder[orderId];
      if (this.data.pendingRetryOrderId === orderId) this.setData({ pendingRetryOrderId: "" });
      void this.loadOrderHistory();
      return wx?.showToast?.({ title: "待支付订单已超时，请重新下单", icon: "none" });
    }
    if (this.data.receiverAddrId && entry.receiverAddrId && entry.receiverAddrId !== this.data.receiverAddrId) {
      delete this._pendingPayByOrder[orderId];
      if (this.data.pendingRetryOrderId === orderId) this.setData({ pendingRetryOrderId: "" });
      return wx?.showToast?.({ title: "收货地址已更换，请重新提交订单", icon: "none" });
    }
    await this._runBusy(() => this._invokePay(entry));
  },

  async onConfirmReceipt(e?: WxEvent) {
    const ds = e?.currentTarget?.dataset;
    const packageId = String(ds?.packageId || this.data.activeOrder?.packageId || "");
    const orderId = String(ds?.orderId || this.data.currentOrderId || "");
    if (!packageId && !orderId) return;
    await this._runBusy(async () => {
      await callBuyerCloud("buyer.confirmReceipt", { ...(packageId ? { packageId } : {}), ...(orderId ? { orderId } : {}) });
      if (orderId === this.data.currentOrderId) {
        this._setActive(makeOrderView({ ...(this.data.activeOrder || {}), orderId, orderStatus: "fulfilled", packageId, packageStatus: "signed" }));
      }
      wx?.showToast?.({ title: "已确认收货，感谢结缘", icon: "success" });
      await this.loadOrderHistory();
    }, "确认收货失败，请稍后重试");
  },

  async _submitRefund(orderId: string, trigger: BuyerRefundTrigger, reason?: string) {
    if (!orderId) return;
    if (orderId === this.data.currentOrderId) {
      if (this.data.orderStatus === "refunded_instant") return;
      if (this.data.orderStatus === "pending_pay" || this.data.orderStatus === "unpaid") {
        return wx?.showToast?.({ title: "当前订单尚未支付", icon: "none" });
      }
    }
    await this._runBusy(async () => {
      const refRes = await callBuyerCloud<{ status?: string }>("buyer.requestRefund", { orderId, reason: reason || this.data.refundReason, trigger });
      const actualStatus = refRes?.status || (trigger === "buyer_pre_dispatch" ? "succeeded" : "pending_review");
      const instant = actualStatus === "succeeded";
      const processing = actualStatus === "refunding";
      if (orderId === this.data.currentOrderId) {
        this._setActive(makeOrderView({
          ...(this.data.activeOrder || {}),
          orderId,
          orderStatus: instant ? "refunded_instant" : processing ? "refund_processing" : "refund_pending_review",
          latestRefundStatus: actualStatus,
        }));
      }
      wx?.showToast?.({
        title: instant ? "手艺人未接单 · 已秒级原路全额退款" : processing ? "退款处理中，资金将原路退回" : "已提交售后协商，客服将尽快处理",
        icon: instant ? "success" : "none",
      });
      void this.loadOrderHistory();
    }, "售后申请失败，请稍后重试");
  },

  onInstantCancelPreDispatch(e?: WxEvent) {
    return this._submitRefund(String(e?.currentTarget?.dataset?.orderId || this.data.currentOrderId || ""), "buyer_pre_dispatch", this.data.refundReason);
  },

  onAfterSaleApply(e?: WxEvent) {
    const ds = e?.currentTarget?.dataset;
    const orderId = String(ds?.orderId || this.data.currentOrderId || "");
    const raw = String(ds?.trigger || "") as BuyerRefundTrigger;
    const pkgStatus = String(ds?.pkgStatus ?? this.data.activeOrder?.packageStatus ?? "");
    const trigger: BuyerRefundTrigger = VALID_TRIGGERS.has(raw) ? raw : PRE_DISPATCH.has(pkgStatus) ? "buyer_pre_dispatch" : POST_SHIP.has(pkgStatus) ? "buyer_return_7d" : "buyer_in_making";
    const reason = trigger === "quality_defect" ? "质量问题申请售后" : trigger === "buyer_return_7d" ? "7天无理由退货" : this.data.refundReason;
    return this._submitRefund(orderId, trigger, reason);
  },
});
