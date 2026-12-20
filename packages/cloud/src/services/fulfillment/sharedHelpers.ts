import {
  AppError, COLLECTIONS, ERROR_CODES, asPackageId, asShipmentId, inferCarrierCodeFromTrackingNo, normalizeCarrierCode,
  type AddressDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type ShipmentDoc, type UserDoc,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../../kit/address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { atomicPatchStateDoc, getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { paymentId, shipmentId } from "../../kit/ids.ts";
import { recordDeadLetter, type DeadLetterResolveOutcome } from "../../kit/resilience.ts";
import type { WeChatShippingPort } from "../../ports/index.ts";

export const MAX_WX_SHIPPING_RETRIES = 5;
const PLACEHOLDER_CARRIERS = new Set(["auto", "unknown", "未知", "待定", "其他"]);

export const isAutoPlaceholderCarrier = (code?: string): boolean => {
  const t = code?.trim() ?? "";
  return !t || PLACEHOLDER_CARRIERS.has(t.toLowerCase()) || PLACEHOLDER_CARRIERS.has(t);
};

export const isUnresolvedCarrierCode = (code?: string, trackingNo?: string): boolean => {
  if (!isAutoPlaceholderCarrier(code)) return false;
  return !inferCarrierCodeFromTrackingNo(trackingNo);
};

export const normalizeCarrierOrKeep = (code?: string): string | undefined => {
  const t = code?.trim();
  if (!t) return undefined;
  if (t.toLowerCase() === "auto") return "auto";
  return normalizeCarrierCode(t) ?? t;
};

export const mergeCarrierCode = (incoming?: string, existing?: string): string | undefined => {
  const inc = normalizeCarrierOrKeep(incoming);
  const cur = normalizeCarrierOrKeep(existing);
  if (!inc) return cur;
  if (isAutoPlaceholderCarrier(inc)) return cur && !isAutoPlaceholderCarrier(cur) ? cur : inc;
  return inc;
};

export const CLEAR_PICKUP_TASK_PATCH = {
  kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupCode: undefined, pickupSchedulingLockAt: undefined,
  trackingNo: undefined, carrierCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined,
  labelVerifiedAt: undefined, pickupScheduledAt: undefined,
} as const;

export async function syncWeChatShippingInfoBestEffort(
  db: DbAdapter,
  { pkg, ship, shippingPort, nowUtcMs }: { pkg: OrderPackageDoc; ship: ShipmentDoc; shippingPort?: WeChatShippingPort; nowUtcMs: number },
): Promise<"uploaded" | "skipped" | "failed"> {
  if (!shippingPort || pkg.channel !== "mp_wechat" || ship.wxShippingSyncStatus === "uploaded" || (ship.wxShippingRetryCount ?? 0) >= MAX_WX_SHIPPING_RETRIES) return "skipped";
  const patchSync = async (patch: Partial<Omit<ShipmentDoc, "_id" | "status">>, allowOverwrite = false): Promise<void> => {
    const upd = await atomicPatchStateDoc(db, COLLECTIONS.SHIPMENTS, ship._id, (cur) => allowOverwrite || cur.wxShippingSyncStatus !== "uploaded", () => ({ ...patch, updatedAt: nowUtcMs }));
    if (!upd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "syncWeChatShippingInfo.patchSkipped", shipmentId: ship._id }));
  };
  const trackingNo = ship.trackingNo?.trim() ?? "";
  if (!trackingNo) { await patchSync({ wxShippingSyncStatus: "pending" }); return "skipped"; }
  const distinctOrderIds = [...new Set(pkg.orderIds.filter(Boolean))];
  let [payDocsMap, buyerDoc, recvAddr, sendAddr] = await Promise.all([
    distinctOrderIds.length > 0 ? getManyByIds<PaymentDoc>(db, COLLECTIONS.PAYMENTS, distinctOrderIds.map((id) => paymentId(id))) : Promise.resolve(new Map<string, PaymentDoc>()),
    pkg.buyerUserId ? db.get<UserDoc>(COLLECTIONS.USERS, pkg.buyerUserId) : Promise.resolve(null),
    ship.receiverAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.receiverAddrId) : Promise.resolve(null),
    ship.senderAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.senderAddrId) : Promise.resolve(null),
  ]);
  if (!recvAddr && distinctOrderIds[0]) {
    const primaryOrder = await db.get<OrderDoc>(COLLECTIONS.ORDERS, distinctOrderIds[0]);
    if (primaryOrder?.receiverAddrId) recvAddr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, primaryOrder.receiverAddrId);
  }
  if (!sendAddr && pkg.assignedWeaverId) {
    const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId);
    sendAddr = await resolveDefaultWeaverSendAddress(db, { _id: pkg.assignedWeaverId, defaultSendAddrId: weaver?.defaultSendAddrId });
  }
  const buyerOpenid = buyerDoc?.buyerOpenid?.trim() ?? "";
  const validPayDocs = distinctOrderIds.map((oid) => payDocsMap.get(paymentId(oid))).filter((p): p is PaymentDoc => Boolean(p && (p.wxTransactionId?.trim() || (p.mchId?.trim() && p.outTradeNo?.trim()))));
  if (!buyerOpenid || validPayDocs.length === 0) {
    const missReason = !buyerOpenid ? "缺少买家 buyerOpenid" : "缺少微信支付单号或商户订单号";
    await patchSync({ wxShippingSyncStatus: "skipped", wxShippingLastError: missReason });
    await ensureIdempotentAlertTicket(db, { _id: `tkt_wx_ship_skip_${pkg._id}`, userId: pkg.buyerUserId ?? "admin", role: "buyer", type: "order_issue", relatedId: pkg._id, nowUtcMs, alertSeverity: "critical", content: `小程序包裹 ${pkg._id}（运单 ${trackingNo}）无法回传微信发货信息（${missReason}），存在商户号资金冻结风险，请立即人工核实` });
    await emitAdminSystemAlert(db, { alertId: `ntf_wx_ship_skip_${pkg._id}`, scene: "wx_shipping_upload_skipped", nowUtcMs, payload: { packageId: pkg._id, shipmentId: ship._id, trackingNo, reason: missReason } });
    return "skipped";
  }
  if (validPayDocs.length < distinctOrderIds.length) {
    const missingOrders = distinctOrderIds.filter((oid) => !validPayDocs.some((p) => p.orderId === oid));
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_wx_ship_partial_${pkg._id}`, userId: pkg.buyerUserId ?? "admin", role: "buyer", type: "order_issue", relatedId: pkg._id, nowUtcMs, alertSeverity: "critical",
      content: `小程序合包 ${pkg._id}（运单 ${trackingNo}）缺少部分子单支付凭证（缺失：${missingOrders.join(", ")}），存在商户号部分资金冻结风险，请人工核查补录`,
    });
  }
  const inferredCarrier = isAutoPlaceholderCarrier(ship.carrierCode) ? inferCarrierCodeFromTrackingNo(trackingNo) : undefined;
  const effectiveCarrierCode = inferredCarrier ?? ship.carrierCode;
  const itemDesc = pkg.itemsSnapshot.map((i) => `${i.skuName || i.skuCode}×${i.qty}`).join("、").slice(0, 120) || "手工钩织作品";
  try {
    let deferredReason: string | undefined;
    for (const payDoc of validPayDocs) {
      const uploadRes = await shippingPort.uploadMiniProgramShippingInfo({
        app: "mp-buyer", wxTransactionId: payDoc.wxTransactionId, mchId: payDoc.mchId, outTradeNo: payDoc.outTradeNo, trackingNo, carrierCode: effectiveCarrierCode, itemDesc, buyerOpenid,
        receiverContactPhone: recvAddr?.contactPhone, consignorContactPhone: sendAddr?.contactPhone, uploadTimeMs: nowUtcMs,
      });
      if (!uploadRes.uploaded && !uploadRes.alreadyUploaded) { deferredReason = uploadRes.deferredReason ?? "deferred"; break; }
    }
    if (deferredReason === "unresolved_carrier_auto") {
      const pendUpd = await atomicPatchStateDoc(db, COLLECTIONS.SHIPMENTS, ship._id, (cur) => cur.wxShippingSyncStatus !== "uploaded", (cur) => ({ wxShippingSyncStatus: "pending" as const, wxShippingRetryCount: (cur.wxShippingRetryCount ?? 0) + 1, wxShippingLastError: deferredReason, updatedAt: nowUtcMs }));
      if (!pendUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "syncWeChatShippingInfo.pendingSkipped", shipmentId: ship._id }));
      return "skipped";
    }
    if (deferredReason) throw new Error(`微信发货信息录入未完成：${deferredReason}`);
    await patchSync({ wxShippingSyncStatus: "uploaded", wxShippingUploadedAt: nowUtcMs, wxShippingLastError: undefined, ...(inferredCarrier ? { carrierCode: inferredCarrier } : {}) }, true);
    return "uploaded";
  } catch (err: unknown) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 240);
    let capped = false;
    const failUpd = await atomicPatchStateDoc(db, COLLECTIONS.SHIPMENTS, ship._id, (cur) => cur.wxShippingSyncStatus !== "uploaded", (cur) => {
      const nextRetries = (cur.wxShippingRetryCount ?? 0) + 1; capped = nextRetries >= MAX_WX_SHIPPING_RETRIES;
      return { wxShippingSyncStatus: capped ? ("skipped" as const) : ("failed" as const), wxShippingRetryCount: nextRetries, wxShippingLastError: msg, updatedAt: nowUtcMs };
    });
    if (failUpd.updated && capped) {
      await ensureIdempotentAlertTicket(db, { _id: `tkt_wx_ship_fail_${pkg._id}`, userId: pkg.buyerUserId ?? "admin", role: "buyer", type: "order_issue", relatedId: pkg._id, nowUtcMs, alertSeverity: "critical", content: `小程序包裹 ${pkg._id}（运单 ${trackingNo}）微信发货信息回传连续失败 ${MAX_WX_SHIPPING_RETRIES} 次（${msg}），存在资金冻结风险，请立即人工补录` });
      await emitAdminSystemAlert(db, { alertId: `ntf_wx_ship_fail_${pkg._id}`, scene: "wx_shipping_upload_exhausted", nowUtcMs, payload: { packageId: pkg._id, shipmentId: ship._id, trackingNo, error: msg } });
      await recordDeadLetter(db, { service: "wechat_shipping", operation: "upload_shipping_info", targetId: pkg._id, errorMessage: msg, payload: { shipmentId: ship._id, trackingNo }, nowUtcMs }).catch((dlErr: unknown) => {
        console.warn("[cloud:fulfillment] dlq write failed:", dlErr instanceof Error ? dlErr.message : String(dlErr));
      });
    }
    return "failed";
  }
}

const TERMINAL_NO_WX_SHIPPING_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set([
  "cancelled_full",
  "cancelled_made",
  "returned",
  "quality_refunded",
]);

export async function replayWeChatShippingDeadLetter(
  db: DbAdapter,
  p: { targetId?: string; payload?: Record<string, unknown>; shippingPort?: WeChatShippingPort; nowUtcMs: number },
): Promise<DeadLetterResolveOutcome> {
  const rawPkgId = (typeof p.targetId === "string" && p.targetId.trim())
    || (typeof p.payload?.packageId === "string" && p.payload.packageId.trim())
    || "";
  const rawShipId = (typeof p.payload?.shipmentId === "string" && p.payload.shipmentId.trim())
    || (rawPkgId ? shipmentId(rawPkgId) : "");
  const [pkg, ship] = await Promise.all([
    rawPkgId ? db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(rawPkgId)) : Promise.resolve(null),
    rawShipId ? db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, asShipmentId(rawShipId)) : Promise.resolve(null),
  ]);
  if (!pkg && !ship) {
    return { mode: "verified_terminal", detail: "关联包裹与运单不存在，按终态归档" };
  }
  if (ship?.wxShippingSyncStatus === "uploaded") {
    return { mode: "verified_terminal", detail: `运单 ${ship._id} 微信发货信息已回传成功` };
  }
  if (pkg && (pkg.channel !== "mp_wechat" || TERMINAL_NO_WX_SHIPPING_STATUSES.has(pkg.status))) {
    if (ship && ship.wxShippingSyncStatus !== "skipped") {
      const skipUpd = await atomicPatchStateDoc(db, COLLECTIONS.SHIPMENTS, ship._id, (cur) => cur.wxShippingSyncStatus !== "uploaded", () => ({
        wxShippingSyncStatus: "skipped" as const,
        updatedAt: p.nowUtcMs,
      }));
      if (!skipUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "replayWeChatShippingDlq.skipPatchMissed", shipmentId: ship._id }));
    }
    return { mode: "verified_terminal", detail: `包裹 ${pkg._id} 已处于终态 (${pkg.status}/${pkg.channel})，无需回传微信发货` };
  }
  if (!pkg || !ship) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `死信缺少有效包裹或运单记录（packageId=${rawPkgId || "-"}, shipmentId=${rawShipId || "-"}），无法重推微信发货信息`);
  }
  if (!p.shippingPort) {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信发货接口未配置，无法重放 upload_shipping_info 死信");
  }
  const resetUpd = await atomicPatchStateDoc(
    db,
    COLLECTIONS.SHIPMENTS,
    ship._id,
    (cur) => cur.wxShippingSyncStatus !== "uploaded",
    () => ({
      wxShippingSyncStatus: "pending" as const,
      wxShippingRetryCount: 0,
      wxShippingLastError: undefined,
      updatedAt: p.nowUtcMs,
    }),
  );
  if (!resetUpd.updated || !resetUpd.doc) {
    const freshShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
    if (freshShip?.wxShippingSyncStatus === "uploaded") {
      return { mode: "verified_terminal", detail: `运单 ${ship._id} 微信发货信息已回传成功` };
    }
    throw new AppError(ERROR_CODES.CAS_CONFLICT, `运单 ${ship._id} 状态并发冲突，请重试`);
  }
  const syncRes = await syncWeChatShippingInfoBestEffort(db, {
    pkg,
    ship: resetUpd.doc,
    shippingPort: p.shippingPort,
    nowUtcMs: p.nowUtcMs,
  });
  if (syncRes === "uploaded") {
    return { mode: "replayed", detail: `已重推微信发货信息成功（包裹 ${pkg._id} / 运单 ${ship.trackingNo ?? ship._id}）` };
  }
  const latestShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  throw new AppError(
    ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
    `重推微信发货信息失败（包裹 ${pkg._id}，结果 ${syncRes}）：${latestShip?.wxShippingLastError || "上游未确认上传"}`,
    { packageId: pkg._id, shipmentId: ship._id, syncResult: syncRes },
  );
}
