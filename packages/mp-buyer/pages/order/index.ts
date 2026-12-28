import type { BuyerCloudAction, BuyerRefundTrigger, CloudActionInput, CloudActionOutput, CloudCallPayload } from "../../../shared/src/contracts/cloudContracts.ts";
import {
  callBuyerCloud, ensureBuyerLoggedIn, fenToYuanText, getAppGlobal, isBuyerLocalDev,
  isWeChatCancelError, normalizePhoneDigits, readErrorCode, readErrorMessage, requestBuyerPayment,
  type BuyerAddressRaw,
} from "../../utils/cloud";

type PendingPayEntry = { orderId: string; productId: string; receiverAddrId: string; createdAt: number; payParams?: Record<string, unknown> };
type OrderView = {
  orderId: string; productId: string; skuCode: string; qty: number; totalYuan: string;
  orderStatus: string; orderStatusLabel: string; packageId: string; packageStatus: string;
  packageStatusLabel: string; trackingNo: string; carrierCode: string; latestRefundStatus: string;
  weaverDisplayLabel: string; weaverShortCode: string; bagQrCode: string;
  canRetryPay: boolean; canConfirmReceipt: boolean; canPreDispatchCancel: boolean;
  canInMakingRefund: boolean; canPostShipAfterSale: boolean; canInTransitAfterSale: boolean;
};

const PENDING_PAY_TTL_MS = 25 * 60 * 1000;
const PRE_DISPATCH = new Set(["", "confirming", "waiting_dispatch", "offered"]);
const IN_MAKING = new Set(["making", "photo_review", "awaiting_seal", "ready_to_ship", "manual_hold"]);
const POST_SHIP = new Set(["signed"]);
const NON_REFUNDABLE = new Set(["unpaid", "pending_pay", "cancelled", "closed", "refunded", "refunded_instant"]);
const BLOCKING_REFUND = new Set(["pending_review", "refunding", "succeeded"]);
const VALID_TRIGGERS = new Set<BuyerRefundTrigger>(["buyer_pre_dispatch", "buyer_in_making", "in_transit_intercept", "buyer_return_7d", "quality_defect"]);
const ORDER_LABELS: Record<string, string> = {
  unpaid: "待支付", pending_pay: "待支付", closed: "已关闭", paid: "已支付",
  paid_waiting_dispatch: "已支付 · 安排手艺人中", fulfilled: "已签收完成", cancelled: "已取消",
  refunded: "已退款", refunded_instant: "已原路全额退款", refund_pending_review: "售后处理中", refund_processing: "退款处理中",
};
const PKG_LABELS: Record<string, string> = {
  confirming: "订单确认中", waiting_dispatch: "等待手艺人接单", offered: "等待手艺人接单", making: "手艺人制作中",
  photo_review: "成品复核中", awaiting_seal: "待装袋打包", ready_to_ship: "已打包待揽收", shipped: "已发出 · 运输中",
  signed: "已签收", settled_ready: "已完成", settled: "已完成", manual_hold: "客服协助安排中", cancelled: "已取消",
};

const toast = (title: string, icon: "success" | "none" = "none") => wx?.showToast?.({ title, icon });

function makeOrderView(base: Partial<OrderView> & { orderId: string; orderStatus: string }, pendingMap: Readonly<Record<string, PendingPayEntry>> = {}): OrderView {
  const pkgStatus = base.packageStatus || "", pkgId = base.packageId || "", refundStatus = base.latestRefundStatus || "";
  const pending = pendingMap[base.orderId];
  const refundable = !NON_REFUNDABLE.has(base.orderStatus) && !BLOCKING_REFUND.has(refundStatus);
  return {
    orderId: base.orderId, productId: base.productId || "", skuCode: base.skuCode || base.productId || "手工挂件",
    qty: Number(base.qty || 1), totalYuan: base.totalYuan || "0.00", orderStatus: base.orderStatus,
    orderStatusLabel: refundStatus === "refunding" ? "退款处理中" : ORDER_LABELS[base.orderStatus] || base.orderStatus || "处理中",
    packageId: pkgId, packageStatus: pkgStatus, packageStatusLabel: (pkgStatus && PKG_LABELS[pkgStatus]) || "",
    trackingNo: base.trackingNo || "", carrierCode: base.carrierCode || "", latestRefundStatus: refundStatus,
    weaverDisplayLabel: base.weaverDisplayLabel || "", weaverShortCode: base.weaverShortCode || "", bagQrCode: base.bagQrCode || "",
    canRetryPay: (base.orderStatus === "unpaid" || base.orderStatus === "pending_pay") && Boolean(pending && Date.now() - pending.createdAt < PENDING_PAY_TTL_MS),
    canConfirmReceipt: pkgStatus === "shipped" && Boolean(pkgId),
    canPreDispatchCancel: refundable && PRE_DISPATCH.has(pkgStatus),
    canInMakingRefund: refundable && IN_MAKING.has(pkgStatus),
    canPostShipAfterSale: refundable && POST_SHIP.has(pkgStatus),
    canInTransitAfterSale: refundable && pkgStatus === "shipped",
  };
}

Page({
  _busy: false, _inNativePicker: false, _unloaded: false, _reqSeq: 0, _pendingPayByOrder: {} as Record<string, PendingPayEntry>,
  _createOrderIdemKey: "", _createOrderIdemScope: "",
  data: {
    submitting: false, loadingOrders: false, isLocalDev: false, needsPhoneAuth: false, inlineError: "",
    productId: "", preferredWeaverShortCode: "", receiverAddrId: "", addr: null as BuyerAddressRaw | null, currentOrderId: "", orderStatus: "",
    activeOrder: null as OrderView | null, pendingRetryOrderId: "", refundReason: "拍错重拍", orders: [] as OrderView[],
  },

  onLoad(q: Record<string, string>) {
    this._unloaded = false;
    const patch: Record<string, unknown> = {};
    if (q?.productId) patch.productId = q.productId;
    if (q?.preferredWeaverShortCode) patch.preferredWeaverShortCode = String(q.preferredWeaverShortCode).trim().toUpperCase();
    if (Object.keys(patch).length) this.setData(patch);
  },
  onUnload() { this._unloaded = true; },
  onShow() {
    this._unloaded = false;
    const gd = getAppGlobal(), patch: Record<string, unknown> = {}, nextLocal = Boolean(gd?.localDev?.enabled);
    if (nextLocal !== this.data.isLocalDev) patch.isLocalDev = nextLocal;
    if (gd?.pendingCheckoutProductId) {
      const pid = String(gd.pendingCheckoutProductId);
      gd.pendingCheckoutProductId = "";
      Object.assign(patch, { productId: pid, inlineError: "" });
      if (this.data.pendingRetryOrderId && this._pendingPayByOrder[this.data.pendingRetryOrderId]?.productId !== pid) patch.pendingRetryOrderId = "";
    }
    if (gd?.pendingPreferredWeaverShortCode) {
      patch.preferredWeaverShortCode = String(gd.pendingPreferredWeaverShortCode).trim().toUpperCase();
      gd.pendingPreferredWeaverShortCode = "";
    }
    if (Object.keys(patch).length) this.setData(patch);
    void this.loadOrderHistory();
  },

  _setActive(view: OrderView, extra: Record<string, unknown> = {}) {
    if (!this._unloaded) this.setData({ ...extra, currentOrderId: view.orderId, orderStatus: view.orderStatus, activeOrder: view });
  },

  async _runBusy<T>(fn: () => Promise<T>, fallbackErr?: string): Promise<T | undefined> {
    if (this._busy) return undefined;
    this._busy = true;
    this.setData({ submitting: true, inlineError: "" });
    try { return await fn(); }
    catch (err: unknown) {
      if (!this._unloaded && fallbackErr) this.setData(readErrorCode(err) === "PHONE_REQUIRED" ? { needsPhoneAuth: true, inlineError: "首次下单请先授权微信手机号" } : { inlineError: readErrorMessage(err, fallbackErr) });
      return undefined;
    } finally { this._busy = false; if (!this._unloaded) this.setData({ submitting: false }); }
  },
  async loadOrderHistory() {
    const seq = ++this._reqSeq;
    try {
      const res = await callBuyerCloud("buyer.listOrders", {}, { silent: true });
      if (this._unloaded || seq !== this._reqSeq) return;
      const rawOrders = Array.isArray(res?.orders) ? res.orders : [];
      const defaultAddr = res?.defaultAddress || null;
      const nowMs = Date.now();
      for (const item of rawOrders) {
        const o = item.order;
        const p = this._pendingPayByOrder[o._id];
        if (o.status !== "unpaid" || (p && nowMs - p.createdAt >= PENDING_PAY_TTL_MS)) {
          delete this._pendingPayByOrder[o._id];
        } else if (!p && o.status === "unpaid" && (item.prepayPayParams || isBuyerLocalDev())) {
          const createdAt = item.prepayCreatedAt ?? o.createdAt ?? nowMs;
          if (nowMs - createdAt < PENDING_PAY_TTL_MS) {
            this._pendingPayByOrder[o._id] = { orderId: o._id, productId: o.productId || "", receiverAddrId: o.receiverAddrId || "", createdAt, payParams: item.prepayPayParams };
          }
        }
      }
      const orders = rawOrders.map(({ order: o, packageId, packageStatus, trackingNo, carrierCode, latestRefund, weaverDisplayLabel, weaverShortCode, bagQrCode }) => makeOrderView({
        orderId: o._id, productId: o.productId, skuCode: o.skuCode, qty: o.qty, totalYuan: fenToYuanText(o.totalPaidFen),
        orderStatus: o.status || "", packageId, packageStatus, trackingNo, carrierCode, latestRefundStatus: latestRefund?.status,
        weaverDisplayLabel, weaverShortCode, bagQrCode,
      }, this._pendingPayByOrder));
      const target = (this.data.currentOrderId ? orders.find((v) => v.orderId === this.data.currentOrderId) : undefined) || orders[0];
      const patch: Record<string, unknown> = { orders, needsPhoneAuth: false, loadingOrders: false };
      if (!this.data.receiverAddrId && defaultAddr?._id) Object.assign(patch, { receiverAddrId: defaultAddr._id, addr: defaultAddr });
      if (target) Object.assign(patch, { currentOrderId: target.orderId, orderStatus: target.orderStatus, activeOrder: target });
      if (this.data.pendingRetryOrderId && !this._pendingPayByOrder[this.data.pendingRetryOrderId]) patch.pendingRetryOrderId = "";
      this.setData(patch);
    } catch (err: unknown) {
      if (!this._unloaded && seq === this._reqSeq) this.setData({ loadingOrders: false, ...(readErrorCode(err) === "PHONE_REQUIRED" ? { needsPhoneAuth: true } : {}) });
    }
  },

  async _ensureAuth(localPhone?: string): Promise<boolean> {
    try {
      await ensureBuyerLoggedIn(isBuyerLocalDev() && localPhone ? { phone: localPhone, silent: true } : { silent: true });
      if (!this._unloaded && this.data.needsPhoneAuth) this.setData({ needsPhoneAuth: false, inlineError: "" });
      return true;
    } catch (err: unknown) {
      if (readErrorCode(err) !== "PHONE_REQUIRED") throw err;
      if (!this._unloaded) this.setData({ needsPhoneAuth: true, inlineError: "首次下单请先授权微信手机号" });
      return false;
    }
  },
  async _saveAddress(addr: CloudActionInput<"buyer.saveAddress">): Promise<string> {
    if (!(await this._ensureAuth(addr.contactPhone))) { if (!this._unloaded) this.setData({ addr }); return ""; }
    const saved = await callBuyerCloud("buyer.saveAddress", { ...addr, isDefault: true });
    if (!this._unloaded) this.setData({ addr, receiverAddrId: saved._id, needsPhoneAuth: false, inlineError: "" });
    return saved._id;
  },
  async onGetPhoneNumber(e: WxEvent) {
    const code = String(e?.detail?.code || "").trim();
    if (!code) return this.setData({ inlineError: "需要授权微信手机号才能完成下单" });
    await this._runBusy(async () => {
      await ensureBuyerLoggedIn({ phoneCode: code });
      if (!this._unloaded) this.setData({ needsPhoneAuth: false, inlineError: "" });
      toast("手机号已授权，请继续下单", "success");
      await this.loadOrderHistory();
    }, "手机号授权失败，请重试");
  },
  onFillLocalDemoAddress() {
    if (!this.data.isLocalDev) return;
    return this._runBusy(async () => {
      await this._saveAddress({ contactName: "陈买家", contactPhone: "13955556666", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 99 号" });
      toast("已填入演示收货地址", "success");
    }, "填入演示地址失败");
  },
  async _pickWechatAddress(): Promise<string> {
    if (this._inNativePicker) return "";
    if (!wx?.chooseAddress) return (toast("请填写完整收货地址"), "");
    this._inNativePicker = true;
    try {
      const c = await new Promise<WxChooseAddressSuccess>((resolve, reject) => wx.chooseAddress!({ success: resolve, fail: reject }));
      return this._saveAddress({
        contactName: String(c.userName || "").trim(), contactPhone: normalizePhoneDigits(String(c.telNumber || "")),
        province: String(c.provinceName || "").trim(), city: String(c.cityName || "").trim(),
        district: String(c.countyName || "").trim(), detail: String(c.detailInfo || "").trim(),
      });
    } catch (err) {
      if (!isWeChatCancelError(err)) toast("未能获取微信收货地址，请检查权限后重试");
      return "";
    } finally { this._inNativePicker = false; }
  },
  async onChooseWechatAddress() {
    return this._inNativePicker ? "" : (await this._runBusy(() => this._pickWechatAddress(), "保存收货地址失败，请重试")) ?? "";
  },
  async _invokePay(entry: PendingPayEntry): Promise<boolean> {
    const paid = await requestBuyerPayment({
      orderId: entry.orderId, payParams: entry.payParams,
      onPaid: () => {
        delete this._pendingPayByOrder[entry.orderId];
        this._setActive(makeOrderView({ orderId: entry.orderId, orderStatus: "paid_waiting_dispatch", packageId: this.data.activeOrder?.packageId, packageStatus: "waiting_dispatch" }), { pendingRetryOrderId: "", inlineError: "" });
        toast("支付成功！", "success");
      },
      onFail: (reason) => { if (!this._unloaded && reason && !isWeChatCancelError({ message: reason })) this.setData({ inlineError: reason }); },
    });
    if (paid && !this._unloaded) void this.loadOrderHistory();
    return paid;
  },
  async onPayOrder() {
    if (!this.data.productId) return toast("请先从天真市集选择款式");
    await this._runBusy(async () => {
      if (!(await this._ensureAuth())) return;
      let addrId = this.data.receiverAddrId;
      if (!addrId || addrId === "addr_buyer_default") {
        const a = this.data.addr as BuyerAddressRaw | null;
        if (a?.contactName && a.contactPhone && a.province && a.city && a.district && a.detail) {
          addrId = await this._saveAddress({
            ...a,
            contactName: a.contactName, contactPhone: a.contactPhone,
            province: a.province, city: a.city, district: a.district, detail: a.detail,
          });
        } else if (wx?.chooseAddress) addrId = await this._pickWechatAddress();
        if (!addrId) { if (!this.data.needsPhoneAuth) toast("请先选择真实收货地址再下单"); return; }
      }
      const pending = this._pendingPayByOrder as Record<string, PendingPayEntry>;
      const rawExisting = this.data.pendingRetryOrderId ? pending[this.data.pendingRetryOrderId] : Object.values(pending).find((p) => p.productId === this.data.productId && p.receiverAddrId === addrId);
      const existing = rawExisting && Date.now() - rawExisting.createdAt < PENDING_PAY_TTL_MS && rawExisting.receiverAddrId === addrId ? rawExisting : undefined;
      if (rawExisting && !existing) delete pending[rawExisting.orderId];
      if (existing && existing.productId === this.data.productId) {
        this._setActive(makeOrderView({ orderId: existing.orderId, orderStatus: "pending_pay" }), { pendingRetryOrderId: existing.orderId });
        return void (await this._invokePay(existing));
      }
      const gd = getAppGlobal();
      const preferredCode = String(this.data.preferredWeaverShortCode || "").trim().toUpperCase();
      const idemScope = `${this.data.productId}|${addrId}|${preferredCode}`;
      if (this._createOrderIdemScope !== idemScope || !this._createOrderIdemKey) {
        this._createOrderIdemScope = idemScope;
        this._createOrderIdemKey = `mp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      }
      const res = await callBuyerCloud("buyer.createOrder", {
        productId: this.data.productId, receiverAddrId: addrId, qty: 1, referrerCreatorId: gd?.referrerCreatorId || undefined,
        ...(preferredCode ? { preferredWeaverShortCode: preferredCode } : {}),
        idempotencyKey: this._createOrderIdemKey,
      });
      this._createOrderIdemKey = "";
      this._createOrderIdemScope = "";
      const orderId = res?.order?._id || "";
      const entry: PendingPayEntry = { orderId, productId: this.data.productId, receiverAddrId: addrId, createdAt: Date.now(), payParams: res?.prepay?.payParams };
      if (orderId && (isBuyerLocalDev() || (entry.payParams && Object.keys(entry.payParams).length > 0))) pending[orderId] = entry;
      this._setActive(makeOrderView({ orderId, orderStatus: "pending_pay" }), { pendingRetryOrderId: pending[orderId] ? orderId : "" });
      if (gd) gd._buyerCatalogCache = null;
      await this._invokePay(entry);
    }, "下单失败，请稍后重试");
  },
  async onRetryUnpaidOrder(e: WxEvent<{ value?: string }>) {
    const orderId = String(e?.detail?.value || e?.currentTarget?.dataset?.orderId || this.data.pendingRetryOrderId || "");
    const entry = this._pendingPayByOrder[orderId];
    const clear = () => { delete this._pendingPayByOrder[orderId]; if (this.data.pendingRetryOrderId === orderId) this.setData({ pendingRetryOrderId: "" }); };
    if (!entry || Date.now() - entry.createdAt >= PENDING_PAY_TTL_MS) { if (entry) clear(); void this.loadOrderHistory(); return toast("待支付订单已超时，请重新下单"); }
    if (this.data.receiverAddrId && entry.receiverAddrId && entry.receiverAddrId !== this.data.receiverAddrId) { clear(); return toast("收货地址已更换，请重新提交订单"); }
    await this._runBusy(() => this._invokePay(entry));
  },
  async _callOrderAction<A extends BuyerCloudAction>(opts: {
    action: A; payload: CloudCallPayload<A>; orderId: string; fallbackErr: string; awaitReload?: boolean;
    onSuccess: (res: CloudActionOutput<A>) => { patch: Partial<OrderView> & { orderStatus: string }; toast: string; icon: "success" | "none" };
  }) {
    await this._runBusy(async () => {
      const { patch, toast: msg, icon } = opts.onSuccess(await callBuyerCloud(opts.action, opts.payload));
      if (opts.orderId === this.data.currentOrderId) this._setActive(makeOrderView({ ...(this.data.activeOrder || {}), orderId: opts.orderId, ...patch }));
      toast(msg, icon);
      if (opts.awaitReload) await this.loadOrderHistory(); else void this.loadOrderHistory();
    }, opts.fallbackErr);
  },
  onConfirmReceipt(e?: WxEvent<{ value?: string; extra?: string }>) {
    const ds = e?.currentTarget?.dataset;
    const packageId = String(e?.detail?.value || ds?.packageId || this.data.activeOrder?.packageId || ""), orderId = String(e?.detail?.extra || ds?.orderId || this.data.currentOrderId || "");
    if (!packageId) return;
    return this._callOrderAction({
      action: "buyer.confirmReceipt", payload: { packageId, ...(orderId ? { orderId } : {}) },
      orderId, fallbackErr: "确认收货失败，请稍后重试", awaitReload: true,
      onSuccess: () => ({ patch: { orderStatus: "fulfilled", packageId, packageStatus: "signed" }, toast: "已确认收货，感谢结缘", icon: "success" }),
    });
  },
  _submitRefund(orderId: string, trigger: BuyerRefundTrigger, reason?: string) {
    if (!orderId) return;
    if (orderId === this.data.currentOrderId) {
      if (this.data.orderStatus === "refunded_instant") return;
      if (this.data.orderStatus === "pending_pay" || this.data.orderStatus === "unpaid") return toast("当前订单尚未支付");
    }
    return this._callOrderAction({
      action: "buyer.requestRefund", payload: { orderId, reason: reason || this.data.refundReason, trigger },
      orderId, fallbackErr: "售后申请失败，请稍后重试",
      onSuccess: (res) => {
        const st = res?.status || (trigger === "buyer_pre_dispatch" ? "succeeded" : "pending_review");
        const instant = st === "succeeded", processing = st === "refunding";
        return {
          patch: { orderStatus: instant ? "refunded_instant" : processing ? "refund_processing" : "refund_pending_review", latestRefundStatus: st },
          toast: instant ? "手艺人未接单 · 已秒级原路全额退款" : processing ? "退款处理中，资金将原路退回" : "已提交售后协商，客服将尽快处理",
          icon: instant ? "success" : "none",
        };
      },
    });
  },
  onInstantCancelPreDispatch(e?: WxEvent<{ value?: string }>) {
    return this._submitRefund(String(e?.detail?.value || e?.currentTarget?.dataset?.orderId || this.data.currentOrderId || ""), "buyer_pre_dispatch", this.data.refundReason);
  },
  onClearPreferredWeaver() {
    this.setData({ preferredWeaverShortCode: "" });
  },
  onOpenPassport(e?: WxEvent<{ value?: string }>) {
    const code = String(e?.detail?.value || e?.currentTarget?.dataset?.code || "").trim();
    wx?.navigateTo?.({ url: code ? `/pages/passport/index?code=${encodeURIComponent(code)}` : "/pages/passport/index" });
  },
  onAfterSaleApply(e?: WxEvent<{ value?: string; extra?: string; meta?: string }>) {
    const ds = e?.currentTarget?.dataset, orderId = String(e?.detail?.value || ds?.orderId || this.data.currentOrderId || "");
    const raw = String(e?.detail?.extra || ds?.trigger || "") as BuyerRefundTrigger, pkgStatus = String(e?.detail?.meta || ds?.pkgStatus || this.data.activeOrder?.packageStatus || "");
    const trigger: BuyerRefundTrigger = VALID_TRIGGERS.has(raw) ? raw : PRE_DISPATCH.has(pkgStatus) ? "buyer_pre_dispatch" : POST_SHIP.has(pkgStatus) ? "buyer_return_7d" : pkgStatus === "shipped" ? "in_transit_intercept" : "buyer_in_making";
    return this._submitRefund(orderId, trigger, trigger === "quality_defect" ? "质量问题申请售后" : trigger === "buyer_return_7d" ? "7天无理由退货" : trigger === "in_transit_intercept" ? "在途申请拦截退货退款" : this.data.refundReason);
  },
});
