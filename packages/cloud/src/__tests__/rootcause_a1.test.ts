import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  MINUTE_MS,
  WEAVER_DEPOSIT_FEN,
  asFen,
  asOrderId,
  asPackageId,
  asPaymentId,
  asRefundId,
  asTicketId,
  asUserId,
  type LedgerEntryDoc,
  type NotificationDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type ShipmentDoc,
  type TicketDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc, asSkuCode,
} from "@wxtz/shared";
import {
  InMemoryDb,
  atomicPatchStateDoc,
  createKuaidi100LogisticsPort,
  createMockExternalPorts,
  createWxPayV3PaymentPort,
  dispatchCloudAction,
  externalOrderIndexId,
  handleKuaidi100Webhook,
  importDouyinLogisticsCsv,
  reconcileStuckRefundingDocs,
  recordAutoReshipCancelOnly,
  recordAutoReshipOutcome,
  recordPackageLogisticsLoss,
  recruitFunnelId,
  releaseAftersaleHold,
  requestMpBuyerRefund,
  requestWeaverExit,
  resolvePendingRefundByAdmin,
  scheduleFunnelSampleShipment,
  scheduleMpPickupForShipment,
  shipmentId,
  sweepUnscheduledMpPickups,
  weaverAccountId,
  weaverReportCourierNoShow,
  weaverStockId,
} from "../index.ts";
import { REFRESH_TOKEN_GRACE_MS } from "../services/adminSessionService.ts";
import {
  T0,
  createHarness,
  createWxPayTestCrypto,
  makeSignedWxPayEvent,
  mkAddr,
  mkOrder,
  mkPattern,
  mkPayment,
  mkPkg,
  mkProduct,
  mkRefund,
  mkShipment,
  mkStyle,
  mkWeaver,
  mkYarn,
  patchDoc,
  putMany,
} from "./_helpers.ts";

test("L4-01: importDouyinLogisticsCsv returns casConflictExternalOrderIds alongside casConflictIds", async () => {
  const db = new InMemoryDb();
  const extOrderId = "6948123456789012345";
  const pkgId = "pkg_a1_l401";
  const sId = shipmentId(pkgId);
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, {
      orderIds: ["ord_1"], externalOrderIds: [extOrderId], channel: "douyin_online",
      doudianShopId: "D1", assignedWeaverId: "usr_w1", status: "ready_to_ship",
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", extOrderId), orderId: "ord_1", packageId: pkgId, createdAt: T0,
    }],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "douyin_online", status: "ready_to_ship" })],
  ]);

  const emptyRes = await importDouyinLogisticsCsv(db, { rows: [], nowUtcMs: T0 });
  assert.deepEqual(emptyRes.casConflictIds, []);
  assert.deepEqual(emptyRes.casConflictExternalOrderIds, []);

  const origTx = db.transaction.bind(db);
  db.transaction = (async () => {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "simulated concurrent write");
  }) as typeof db.transaction;

  const importRes = await importDouyinLogisticsCsv(db, {
    rows: [{ externalOrderId: extOrderId, trackingNo: "YD999000111", carrierCode: "yunda" }],
    nowUtcMs: T0 + 1000,
  });
  db.transaction = origTx;

  assert.deepEqual(importRes.casConflictIds, [pkgId]);
  assert.deepEqual(importRes.casConflictExternalOrderIds, [extOrderId]);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId))?.trackingNo, undefined);
});

test("L4-02 & L2-03 & L3-06: ambiguous refund errors stay refunding, REFUND.SUCCESS settles failed/refunding, definitive failures alert, reconciler does not swallow errors", async () => {
  const cryptoCfg = createWxPayTestCrypto();
  const whSecrets = { wxpayPlatformPublicKeyPem: cryptoCfg.publicKey, wxpayApiV3Key: cryptoCfg.apiV3Key };
  const h = createHarness({ extra: { webhookSecrets: whSecrets } });

  await putMany(h.db, [
    [COLLECTIONS.USERS, { _id: "usr_b1", roles: ["buyer"], buyerOpenid: "oid_b1", phone: "13900001111", nickname: "买家1", createdAt: T0, updatedAt: T0 }],
    [COLLECTIONS.USERS, mkWeaver("usr_w1")],
    [COLLECTIONS.YARN_CATALOG, mkYarn()],
    [COLLECTIONS.PATTERNS, mkPattern()],
    [COLLECTIONS.STYLES, mkStyle()],
    [COLLECTIONS.PRODUCTS, mkProduct()],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b1", "usr_b1", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_to", { buyerUserId: "usr_b1", status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_a1_to", { buyerUserId: "usr_b1", status: "paid", amountFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_a1_to", { orderIds: ["ord_a1_to"], buyerUserId: "usr_b1", status: "waiting_dispatch" })],
  ]);

  // Path A: ambiguous timeout keeps RefundDoc in "refunding" (NOT "failed")
  h.ports.payment.initiateRefund = async () => {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "WeChat Pay timeout after sending refund");
  };
  await h.buyerErr("oid_b1", "buyer.requestRefund", { orderId: "ord_a1_to", reason: "不想要了" }, T0 + 60_000);
  const refsA = await h.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: "ord_a1_to" });
  assert.equal(refsA.length, 1);
  assert.equal(refsA[0]!.status, "refunding");

  // Later REFUND.SUCCESS settles it cleanly
  const evSuccessA = makeSignedWxPayEvent({
    eventType: "REFUND.SUCCESS",
    payload: { out_refund_no: refsA[0]!._id, refund_id: "wx_ref_ok_a", out_trade_no: "WXTZ_ord_a1_to", refund_status: "SUCCESS", amount: { total: 5800, refund: 5800 } },
    platformPrivateKeyPem: cryptoCfg.privateKey, apiV3Key: cryptoCfg.apiV3Key, nowUtcMs: T0 + 120_000,
  });
  const whA = await h.callOk("webhook.wxpay", { headers: evSuccessA.headers, rawBody: evSuccessA.rawBody }, { invocationSource: "http_gateway", nowUtcMs: T0 + 120_000 });
  assert.equal(whA.refundHandled?.refundStatus, "succeeded");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_a1_to")))?.status, "refunded");

  // Path B: transient queryRefund error during reconcileStuckRefundingDocs keeps live refund in "refunding" AND surfaces error + critical ticket + DLQ
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_live", { buyerUserId: "usr_b1", status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_a1_live", { buyerUserId: "usr_b1", status: "paid", amountFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_a1_live", { orderIds: ["ord_a1_live"], buyerUserId: "usr_b1", status: "cancelled_full" })],
    [COLLECTIONS.REFUNDS, mkRefund("ref_a1_live", "ord_a1_live", "pkg_a1_live", { trigger: "buyer_pre_dispatch", status: "refunding", createdAt: T0 })],
  ]);
  h.ports.payment.queryRefund = async () => {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "transient 503", { httpStatus: 503 });
  };
  const recRes = await reconcileStuckRefundingDocs(h.db, h.ports.payment, T0 + 10 * MINUTE_MS);
  assert.equal(recRes.stillProcessing, 1);
  assert.equal(recRes.failed, 0);
  assert.equal(recRes.errors.length, 1);
  assert.equal(recRes.errors[0]!.refundId, "ref_a1_live");
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_a1_live")))?.status, "refunding");
  const recTicket = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_wx_refund_reconcile_ref_a1_live"));
  assert.equal(recTicket?.alertSeverity, "critical");

  // Path C: definitive gateway rejection -> "failed" + critical alert ticket, AND a subsequent REFUND.SUCCESS webhook can still settle a "failed" refund!
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_def", { buyerUserId: "usr_b1", status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_a1_def", { buyerUserId: "usr_b1", status: "paid", amountFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_a1_def", { orderIds: ["ord_a1_def"], buyerUserId: "usr_b1", status: "waiting_dispatch" })],
  ]);
  h.ports.payment.initiateRefund = async () => {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "NOT_ENOUGH", { httpStatus: 403, wxCode: "NOT_ENOUGH" });
  };
  await assert.rejects(() => requestMpBuyerRefund(h.db, { orderId: "ord_a1_def", buyerUserId: "usr_b1", reason: "取消", paymentPort: h.ports.payment, nowUtcMs: T0 + 200_000 }));
  const defRefs = await h.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: "ord_a1_def" });
  assert.equal(defRefs[0]!.status, "failed");
  const defTicket = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_wx_refund_failed_${defRefs[0]!._id}`));
  assert.equal(defTicket?.alertSeverity, "critical");

  // Late REFUND.SUCCESS settles that "failed" refund without calling initiateRefund again!
  let calledInitAgain = false;
  h.ports.payment.initiateRefund = async () => { calledInitAgain = true; return { wxRefundId: "should_not_call", status: "SUCCESS" }; };
  const evSuccessFailed = makeSignedWxPayEvent({
    eventType: "REFUND.SUCCESS",
    payload: { out_refund_no: defRefs[0]!._id, refund_id: "wx_ref_late_ok", out_trade_no: "WXTZ_ord_a1_def", refund_status: "SUCCESS", amount: { total: 5800, refund: 5800 } },
    platformPrivateKeyPem: cryptoCfg.privateKey, apiV3Key: cryptoCfg.apiV3Key, nowUtcMs: T0 + 250_000,
  });
  const whFailed = await h.callOk("webhook.wxpay", { headers: evSuccessFailed.headers, rawBody: evSuccessFailed.rawBody }, { invocationSource: "http_gateway", nowUtcMs: T0 + 250_000 });
  assert.equal(whFailed.refundHandled?.refundStatus, "succeeded");
  assert.equal(calledInitAgain, false);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_a1_def")))?.status, "refunded");

  // Path D (L2-03 logistics loss): ambiguous timeout keeps RefundDoc="refunding", reconciler finishes and accrues weaver craft fee
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_loss", { buyerUserId: "usr_b1", status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_a1_loss", { buyerUserId: "usr_b1", status: "paid", amountFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_a1_loss", { orderIds: ["ord_a1_loss"], buyerUserId: "usr_b1", assignedWeaverId: "usr_w1", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_a1_loss", { status: "in_transit" })],
  ]);
  h.ports.payment.initiateRefund = async () => { throw new Error("WXPAY_502_GATEWAY_TIMEOUT"); };
  await assert.rejects(() => recordPackageLogisticsLoss(h.db, { packageId: "pkg_a1_loss", adminUserId: "adm_1", paymentPort: h.ports.payment, nowUtcMs: T0 + 300_000 }));
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_loss_pkg_a1_loss")))?.status, "refunding");
  h.ports.payment.queryRefund = async () => ({ status: "SUCCESS", wxRefundId: "wx_loss_ok" });
  const recLoss = await reconcileStuckRefundingDocs(h.db, h.ports.payment, T0 + 300_000 + 10 * MINUTE_MS);
  assert.equal(recLoss.completed, 2);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_a1_live")))?.status, "succeeded");
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_loss_pkg_a1_loss")))?.status, "succeeded");
  const wAcc = await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w1"));
  assert.ok((wAcc?.payableBalanceFen ?? 0) > 0, "Weaver craft fee accrued after loss refund reconciled");

  // Path E (L3-06): REFUND.SUCCESS internal resolution error raises critical ticket + DLQ and rejects (does not swallow and return ok:true)
  await putMany(h.db, [
    [COLLECTIONS.REFUNDS, mkRefund("ref_a1_missing_pkg", "ord_missing", "pkg_does_not_exist", { status: "refunding", amountFen: asFen(5800), createdAt: T0 })],
  ]);
  const evBroken = makeSignedWxPayEvent({
    eventType: "REFUND.SUCCESS",
    payload: { out_refund_no: "ref_a1_missing_pkg", refund_id: "wx_broken", out_trade_no: "WXTZ_ord_missing", refund_status: "SUCCESS", amount: { total: 5800, refund: 5800 } },
    platformPrivateKeyPem: cryptoCfg.privateKey, apiV3Key: cryptoCfg.apiV3Key, nowUtcMs: T0 + 400_000,
  });
  const whBroken = await h.call("webhook.wxpay", { headers: evBroken.headers, rawBody: evBroken.rawBody }, { invocationSource: "http_gateway", nowUtcMs: T0 + 400_000 });
  assert.equal(whBroken.ok, false);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_wx_refund_failed_ref_a1_missing_pkg")))?.alertSeverity, "critical");
});

test("L6-04: wxpay.initiateRefund fails closed on unparseable status, callers finalize only on SUCCESS, REFUND.ABNORMAL/CLOSED raise critical ticket", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const wxDrift = createWxPayV3PaymentPort(
    { mchId: "1900000001", appId: "wx_test", serialNo: "SER1", privateKeyPem: pem, notifyUrl: "https://example.com/wx" },
    { fetchImpl: async () => new Response(JSON.stringify({ refund_id: "wx_drift_1", status: "REJECTED_BY_RISK" }), { status: 200, headers: { "content-type": "application/json" } }) },
  );
  await assert.rejects(
    () => wxDrift.initiateRefund({ mchId: "1900000001", outRefundNo: "ref_d1", outTradeNo: "ord_d1", refundFen: asFen(5000), totalFen: asFen(5000), reason: "t" }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
  );

  // Caller does NOT finalize when port omits status or returns PROCESSING
  const cryptoCfg = createWxPayTestCrypto();
  const h = createHarness({ extra: { webhookSecrets: { wxpayPlatformPublicKeyPem: cryptoCfg.publicKey, wxpayApiV3Key: cryptoCfg.apiV3Key } } });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_l604", { buyerUserId: "usr_b1", status: "paid", totalPaidFen: asFen(5000) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_l604", { buyerUserId: "usr_b1", mchId: "1900000001", status: "paid", amountFen: asFen(5000) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_l604", { orderIds: ["ord_l604"], status: "signed" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_l604", { status: "signed", trackingNo: "ZT_L604", pickedUpAt: T0 - 2 * MINUTE_MS, updatedAt: T0 })],
    [COLLECTIONS.REFUNDS, mkRefund("ref_l604", "ord_l604", "pkg_l604", { trigger: "buyer_return_7d", status: "pending_review", amountFen: asFen(5000) })],
  ]);
  const resUndefStatus = await resolvePendingRefundByAdmin(h.db, {
    refundId: "ref_l604", adminUserId: "adm_1", approve: true,
    paymentPort: { ...h.ports.payment, initiateRefund: async () => ({ wxRefundId: "wx_nostatus" }) },
    nowUtcMs: T0,
  });
  assert.equal(resUndefStatus.status, "refunding");
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, 0);

  // REFUND.ABNORMAL & REFUND.CLOSED raise critical alert tickets
  const evAbn = makeSignedWxPayEvent({
    eventType: "REFUND.ABNORMAL",
    payload: { out_refund_no: "ref_l604", refund_status: "ABNORMAL" },
    platformPrivateKeyPem: cryptoCfg.privateKey, apiV3Key: cryptoCfg.apiV3Key, nowUtcMs: T0 + 1000,
  });
  const whAbn = await h.callOk("webhook.wxpay", { headers: evAbn.headers, rawBody: evAbn.rawBody }, { invocationSource: "http_gateway", nowUtcMs: T0 + 1000 });
  assert.equal(whAbn.refundHandled?.refundStatus, "failed");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_wx_refund_failed_ref_l604")))?.alertSeverity, "critical");

  await h.db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_l604_closed", "ord_l604", "pkg_l604", { status: "refunding", amountFen: asFen(5000) }));
  const evClosed = makeSignedWxPayEvent({
    eventType: "REFUND.CLOSED",
    payload: { out_refund_no: "ref_l604_closed", refund_status: "CLOSED" },
    platformPrivateKeyPem: cryptoCfg.privateKey, apiV3Key: cryptoCfg.apiV3Key, nowUtcMs: T0 + 2000,
  });
  const whClosed = await h.callOk("webhook.wxpay", { headers: evClosed.headers, rawBody: evClosed.rawBody }, { invocationSource: "http_gateway", nowUtcMs: T0 + 2000 });
  assert.equal(whClosed.refundHandled?.refundStatus, "failed");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_wx_refund_failed_ref_l604_closed")))?.alertSeverity, "critical");
});

test("L4-03 & L3-06: Kuaidi100 never mints new thirdOrderId after ambiguous timeout, in_progress promotes ready_to_ship, picked_up/signed on cancelled reconciles & alerts, orphan/sweep alert", async () => {
  const h = createHarness();
  const pkgId = "pkg_a1_kd";
  const sId = shipmentId(pkgId);
  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_w1", { defaultSendAddrId: "addr_w1" })],
    [COLLECTIONS.USERS, { _id: "usr_b1", roles: ["buyer"], buyerOpenid: "oid_b1", phone: "13900002222", nickname: "买家", createdAt: T0, updatedAt: T0 }],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_w1", "usr_w1", "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b1", "usr_b1", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_kd", { buyerUserId: "usr_b1", receiverAddrId: "addr_b1" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, { orderIds: ["ord_a1_kd"], assignedWeaverId: "usr_w1", status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "kuaidi100_pickup", pickupRetryCount: 0, status: "ready_to_ship" })],
  ]);

  // Sub-case A: timeout on r0 followed by returnCode 500 -> escalates to manual_hold, NEVER mints r1!
  const sentIds: string[] = [];
  let idx = 0;
  h.ports.logistics.scheduleDoorstepPickup = async (req) => {
    sentIds.push(req.thirdOrderId ?? req.packageId);
    idx++;
    if (idx === 1) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "timeout");
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "duplicate thirdOrderId", { provider: "kuaidi100", returnCode: "500" });
  };
  const r1 = await scheduleMpPickupForShipment(h.db, pkgId, h.ports.logistics, T0 + 1000);
  assert.equal(r1.scheduled, false);
  assert.equal(r1.retries, 0);
  const r2 = await scheduleMpPickupForShipment(h.db, pkgId, h.ports.logistics, T0 + 2000);
  assert.equal(r2.scheduled, false);
  assert.equal(r2.retries, 0);
  assert.equal(r2.movedToManualHold, true);
  assert.deepEqual(sentIds, [`${pkgId}_r0`, `${pkgId}_r0`]);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pkgId)))?.status, "manual_hold");

  // Sub-case B: in_progress callback with taskId promotes ready_to_ship -> pickup_scheduled
  const pkgIdB = "pkg_a1_kd_b";
  const sIdB = shipmentId(pkgIdB);
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_kd_b", { buyerUserId: "usr_b1", receiverAddrId: "addr_b1" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgIdB, { orderIds: ["ord_a1_kd_b"], assignedWeaverId: "usr_w1", status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgIdB, { fulfillMode: "kuaidi100_pickup", pickupRetryCount: 0, pickupAmbiguousRetryCount: 1, status: "ready_to_ship" })],
  ]);
  await handleKuaidi100Webhook(h.db, {
    taskId: "kd_task_first", thirdOrderId: `${pkgIdB}_r0`, state: "in_progress",
    trackingNo: "SF1111111111", courierName: "张师傅", nowUtcMs: T0 + 4000,
  });
  const shipB = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sIdB);
  assert.equal(shipB?.status, "pickup_scheduled");
  assert.equal(shipB?.kuaidi100TaskId, "kd_task_first");
  assert.equal(shipB?.pickupAmbiguousRetryCount, 0);

  // Sub-case C: picked_up / signed callback on cancelled shipment reconciles package & shipment AND raises critical ticket
  const pkgIdC = "pkg_a1_kd_c";
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_kd_c", { buyerUserId: "usr_b1", receiverAddrId: "addr_b1" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgIdC, { orderIds: ["ord_a1_kd_c"], assignedWeaverId: "usr_w1", status: "manual_hold" })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgIdC, { fulfillMode: "kuaidi100_pickup", pickupRetryCount: 0, pickupAmbiguousRetryCount: 5, status: "cancelled" })],
  ]);
  const whPickup = await handleKuaidi100Webhook(h.db, {
    taskId: "kd_task_cancel_reconcile", thirdOrderId: `${pkgIdC}_r0`, state: "picked_up",
    trackingNo: "SF1111111112", carrierCode: "sf", nowUtcMs: T0 + 5000,
  });
  assert.equal(whPickup.shipmentStatus, "in_transit");
  assert.equal(whPickup.packageStatus, "shipped");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_kd100_cancelled_ship_reconciled_${pkgIdC}`)))?.alertSeverity, "critical");

  // Sub-case D (L3-06): orphan cancel failure & sweepUnscheduledMpPickups unexpected error raise critical tickets
  const pkgOrphan = "pkg_a1_orphan";
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_orphan", { buyerUserId: "usr_b1", receiverAddrId: "addr_b1" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgOrphan, { orderIds: ["ord_a1_orphan"], assignedWeaverId: "usr_w1", status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgOrphan, { fulfillMode: "kuaidi100_pickup", pickupRetryCount: 0, status: "ready_to_ship" })],
  ]);
  const orphanLogistics = {
    ...h.ports.logistics,
    async scheduleDoorstepPickup() {
      // Concurrently freeze package so DB transition does not move and triggers orphan cancel!
      const p = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pkgOrphan));
      await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkgOrphan, { aftersaleState: "pending_review", version: p!.version + 1 });
      return { taskId: "kd_orphan_99", orderId: "kd_ord_99", carrierCode: "sf", trackingNo: "SF999" };
    },
    async cancelPickup() { throw new Error("Kuaidi100 cancel 503"); },
  };
  await scheduleMpPickupForShipment(h.db, pkgOrphan, orphanLogistics, T0 + 6000);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_kd100_orphan_cancel_${pkgOrphan}_kd_orphan_99`)))?.alertSeverity, "critical");

  const pkgSweepErr = "pkg_a1_sweep_err";
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_a1_sweep_err", { buyerUserId: "usr_b1", receiverAddrId: "addr_b1" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgSweepErr, { orderIds: ["ord_a1_sweep_err"], assignedWeaverId: "usr_w1", status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgSweepErr, { fulfillMode: "kuaidi100_pickup", pickupRetryCount: 0, status: "ready_to_ship" })],
  ]);
  const badDb = Object.create(h.db);
  const origTx = h.db.transaction.bind(h.db);
  let failTxOnce = true;
  badDb.transaction = async (fn: any) => {
    if (failTxOnce) { failTxOnce = false; throw new Error("DB_OUTAGE_IN_SWEEP"); }
    return origTx(fn);
  };
  const okLogistics = { ...h.ports.logistics, scheduleDoorstepPickup: async () => ({ taskId: "kd_sw_1", orderId: "kd_sw_ord", carrierCode: "sf" }), cancelPickup: async () => {} };
  const sweepRes = await sweepUnscheduledMpPickups(badDb, okLogistics, T0 + 7000);
  assert.equal(sweepRes.errors.length, 1);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_kd100_sweep_err_${pkgSweepErr}`)))?.alertSeverity, "critical");
});

test("L4-05: kuaidi100.cancelPickup treats already-cancelled as success; weaverReportCourierNoShow, releaseAftersaleHold, and resolvePendingRefundByAdmin retry CAS after cancel", async () => {
  // 1. kuaidi100.cancelPickup idempotent on already-cancelled, rejects real errors
  const kdAlreadyCancelled = createKuaidi100LogisticsPort(
    { key: "k", secret: "s", callbackUrl: "https://example.com/cb", webhookSalt: "salt" },
    { fetchImpl: async () => new Response(JSON.stringify({ result: false, returnCode: "500", message: "订单已取消" }), { status: 200 }) },
  );
  await kdAlreadyCancelled.cancelPickup("task_done_1", "no_show");

  const kdRealErr = createKuaidi100LogisticsPort(
    { key: "k", secret: "s", callbackUrl: "https://example.com/cb", webhookSalt: "salt" },
    { fetchImpl: async () => new Response(JSON.stringify({ result: false, returnCode: "500", message: "快递员已揽收，无法取消" }), { status: 200 }) },
  );
  await assert.rejects(() => kdRealErr.cancelPickup("task_live_2", "no_show"), (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);

  // 2. weaverReportCourierNoShow survives concurrent ship version bump during cancelPickup
  const h = createHarness();
  const pkg1 = "pkg_cas_noshow";
  const s1 = shipmentId(pkg1);
  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_w1", { defaultSendAddrId: "addr_w1" })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_w1", "usr_w1", "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b1", "usr_b1", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_ns1", { receiverAddrId: "addr_b1" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkg1, { orderIds: ["ord_ns1"], assignedWeaverId: "usr_w1", status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkg1, { fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "task_ns_1", trackingNo: "SF100", status: "pickup_scheduled", pickupRetryCount: 0 })],
  ]);
  const nsLogistics = {
    ...h.ports.logistics,
    async cancelPickup() {
      const cur = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s1);
      await patchDoc(h.db, COLLECTIONS.SHIPMENTS, s1, { courierPhone: "13800138000", version: cur!.version + 1 });
    },
    async scheduleDoorstepPickup() {
      return { taskId: "task_ns_2", orderId: "ord_ns_2", carrierCode: "sf", trackingNo: "SF200" };
    },
  };
  const nsRes = await weaverReportCourierNoShow(h.db, { weaverId: "usr_w1", packageId: pkg1, logisticsPort: nsLogistics, nowUtcMs: T0 + 3 * HOUR_MS });
  assert.equal(nsRes.mode, "auto_reship_queued");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s1))?.kuaidi100TaskId, "task_ns_2");

  // 3. releaseAftersaleHold survives concurrent pkg/ship version bump during cancelPickup
  const pkg2 = "pkg_cas_rel";
  const s2 = shipmentId(pkg2);
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkg2, { status: "ready_to_ship", aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: ["ord_r2"] })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkg2, { fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "task_rel_1", trackingNo: "SF300", status: "pickup_scheduled" })],
  ]);
  const relLogistics = {
    async cancelPickup() {
      const p = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pkg2));
      await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkg2, { version: p!.version + 1 });
      const s = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s2);
      await patchDoc(h.db, COLLECTIONS.SHIPMENTS, s2, { courierPhone: "13900001111", version: s!.version + 1 });
    },
  };
  const relPkg = await releaseAftersaleHold(h.db, { packageId: pkg2, adminUserId: "adm_1", logisticsPort: relLogistics, nowUtcMs: T0 + 1000 });
  assert.equal(relPkg.aftersaleState, undefined);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s2))?.status, "ready_to_ship");

  // 4. resolvePendingRefundByAdmin survives concurrent ship/ref version bump during cancelPickup
  const pkg3 = "pkg_cas_ref";
  const s3 = shipmentId(pkg3);
  await putMany(h.db, [
    [COLLECTIONS.STYLES, mkStyle()],
    [COLLECTIONS.ORDERS, mkOrder("ord_cas_ref", { buyerUserId: "usr_b1", status: "paid" })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_cas_ref", { buyerUserId: "usr_b1", status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkg3, { orderIds: ["ord_cas_ref"], assignedWeaverId: "usr_w1", status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkg3, { fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "task_ref_1", status: "pickup_scheduled" })],
    [COLLECTIONS.REFUNDS, mkRefund("ref_cas_1", "ord_cas_ref", pkg3, { trigger: "buyer_in_making", status: "pending_review" })],
  ]);
  const refLogistics = {
    ...h.ports.logistics,
    async cancelPickup() {
      const s = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s3);
      await patchDoc(h.db, COLLECTIONS.SHIPMENTS, s3, { courierPhone: "13700001111", version: s!.version + 1 });
      const r = await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_cas_1"));
      await patchDoc(h.db, COLLECTIONS.REFUNDS, "ref_cas_1", { version: r!.version + 1 });
    },
  };
  const refDone = await resolvePendingRefundByAdmin(h.db, {
    refundId: "ref_cas_1", adminUserId: "adm_1", approve: true,
    paymentPort: h.ports.payment, logisticsPort: refLogistics, nowUtcMs: T0 + 2000,
  });
  assert.equal(refDone.status, "succeeded");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s3))?.status, "cancelled");
});

test("L4-06: buyer.createOrder caches prepayId on PaymentDoc, reuses without closing on retry, and never closes on ambiguous prepay failure", async () => {
  const h = createHarness();
  const wsId = weaverStockId("usr_w1", "TZ-SASA-01");
  await putMany(h.db, [
    [COLLECTIONS.USERS, { _id: "usr_b1", roles: ["buyer"], buyerOpenid: "oid_b1", phone: "13900001111", nickname: "买家1", createdAt: T0, updatedAt: T0 }],
    [COLLECTIONS.USERS, mkWeaver("usr_w1")],
    [COLLECTIONS.YARN_CATALOG, mkYarn()],
    [COLLECTIONS.PATTERNS, mkPattern()],
    [COLLECTIONS.STYLES, mkStyle()],
    [COLLECTIONS.PRODUCTS, mkProduct("prod_rs_01", { saleType: "ready_stock" })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b1", "usr_b1", "buyer_recv")],
    [COLLECTIONS.WEAVER_STOCK, { _id: wsId, weaverId: "usr_w1", skuCode: "TZ-SASA-01", availableQty: 1, reservedQty: 0, reservations: [], items: [{ sourceType: "premade_quota", createdAt: T0 }], oldestCreatedAt: T0, version: 1, updatedAt: T0 }],
  ]);

  let prepayCalls = 0;
  const origPrepay = h.ports.payment.createJsapiPrepay.bind(h.ports.payment);
  h.ports.payment.createJsapiPrepay = async (req) => { prepayCalls++; return origPrepay(req); };

  const first = await h.buyer("oid_b1", "buyer.createOrder", { idempotencyKey: "idem_a1_06", receiverAddrId: "addr_b1", productId: "prod_rs_01", qty: 1 }, T0);
  assert.equal(first.reused, false);
  assert.equal(prepayCalls, 1);
  const payAfterFirst = await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, first.payment._id);
  assert.equal(payAfterFirst?.prepayId, first.prepay.prepayId);

  // Even if gateway now throws timeout, idempotent retry returns cached prepay without calling gateway or closing order!
  h.ports.payment.createJsapiPrepay = async () => { prepayCalls++; throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "WxPay prepay timeout"); };
  const second = await h.buyer("oid_b1", "buyer.createOrder", { idempotencyKey: "idem_a1_06", receiverAddrId: "addr_b1", productId: "prod_rs_01", qty: 1 }, T0 + 2000);
  assert.equal(second.reused, true);
  assert.equal(second.prepay.prepayId, first.prepay.prepayId);
  assert.equal(prepayCalls, 1);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, first.order._id))?.status, "unpaid");
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, wsId))?.reservedQty, 1);

  // Fresh order hitting ambiguous prepay timeout MUST NOT close order or release stock
  await h.db.transaction(async (tx) => {
    await atomicPatchStateDoc(tx, COLLECTIONS.ORDERS, first.order._id, () => true, () => ({ reservedStockDocId: undefined }));
    await tx.put(COLLECTIONS.WEAVER_STOCK, { _id: wsId, weaverId: asUserId("usr_w1"), skuCode: asSkuCode("TZ-SASA-01"), availableQty: 1, reservedQty: 0, reservations: [], items: [{ sourceType: "premade_quota", createdAt: T0 }], oldestCreatedAt: T0, version: 10, updatedAt: T0 });
  });
  await h.buyerErr("oid_b1", "buyer.createOrder", { idempotencyKey: "idem_a1_ambig", receiverAddrId: "addr_b1", productId: "prod_rs_01", qty: 1 }, T0 + 3000);
  const ambigOrds = (await h.db.find<OrderDoc>(COLLECTIONS.ORDERS, (o) => o._id !== first.order._id));
  assert.equal(ambigOrds[0]?.status, "unpaid");
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, wsId))?.reservedQty, 1);
});

test("L4-07: recordAutoReshipOutcome and recordAutoReshipCancelOnly are idempotent on identical retries", async () => {
  const db = new InMemoryDb();
  const pkgId = "pkg_a1_reship";
  const sId = shipmentId(pkgId);
  await putMany(db, [
    [COLLECTIONS.USERS, mkWeaver("usr_w1")],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, { channel: "douyin_online", assignedWeaverId: "usr_w1", status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "douyin_online", trackingNo: "YD_OLD", carrierCode: "yunda", status: "pickup_scheduled" })],
  ]);

  await recordAutoReshipOutcome(db, { packageId: pkgId, failedCarrierCode: "yunda", newTrackingNo: "SF_NEW_1", newCarrierCode: "sf", nowUtcMs: T0 + 1000 });
  await recordAutoReshipOutcome(db, { packageId: pkgId, failedCarrierCode: "yunda", newTrackingNo: "SF_NEW_1", newCarrierCode: "sf", nowUtcMs: T0 + 2000 });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId))?.autoReshipCount, 1);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w1")))?.carrierNoShowCounts?.yunda, 1);

  await recordAutoReshipCancelOnly(db, { packageId: pkgId, failedCarrierCode: "sf", reason: "cancel", nowUtcMs: T0 + 3000 });
  await recordAutoReshipCancelOnly(db, { packageId: pkgId, failedCarrierCode: "sf", reason: "cancel", nowUtcMs: T0 + 4000 });
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w1")))?.carrierNoShowCounts?.sf, 1);
});

test("L4-09: refundLegacyPilotDeposit persists RefundDoc and defers ledger on PROCESSING, then settles on REFUND.SUCCESS", async () => {
  const cryptoCfg = createWxPayTestCrypto();
  const h = createHarness({ extra: { webhookSecrets: { wxpayPlatformPublicKeyPem: cryptoCfg.publicKey, wxpayApiV3Key: cryptoCfg.apiV3Key } } });
  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_w_dep")],
    [COLLECTIONS.WEAVER_ACCOUNTS, { _id: weaverAccountId("usr_w_dep"), userId: "usr_w_dep", payableBalanceFen: asFen(0), yarnPoolBalanceFen: asFen(0), depositFen: WEAVER_DEPOSIT_FEN, version: 1, updatedAt: T0 }],
    [COLLECTIONS.PAYMENTS, {
      _id: "pay_dep_1", orderId: "DEP_usr_w_dep", buyerUserId: "usr_w_dep",
      mchId: "MCH_1", outTradeNo: "DEP_usr_w_dep", amountFen: WEAVER_DEPOSIT_FEN,
      legalEntityId: "ENT_1", wxTransactionId: "wx_dep_1", status: "paid", paidAt: T0,
    }],
  ]);

  h.ports.payment.initiateRefund = async () => ({ wxRefundId: "wx_ref_dep_proc", status: "PROCESSING" });
  const exitRes = await requestWeaverExit(h.db, { weaverId: "usr_w_dep", paymentPort: h.ports.payment, nowUtcMs: T0 + 1000 });
  assert.equal(exitRes.refundedFen, 0);
  assert.equal((await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, asPaymentId("pay_dep_1")))?.status, "paid");
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_dep")))?.depositFen, WEAVER_DEPOSIT_FEN);
  const depRef = await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("REF_DEP_pay_dep_1"));
  assert.equal(depRef?.status, "refunding");
  assert.equal(depRef?.trigger, "pilot_deposit");

  // Webhook REFUND.SUCCESS settles the deposit refund cleanly
  const ev = makeSignedWxPayEvent({
    eventType: "REFUND.SUCCESS",
    payload: { out_refund_no: "REF_DEP_pay_dep_1", refund_id: "wx_ref_dep_proc", out_trade_no: "DEP_usr_w_dep", refund_status: "SUCCESS", amount: { total: WEAVER_DEPOSIT_FEN, refund: WEAVER_DEPOSIT_FEN } },
    platformPrivateKeyPem: cryptoCfg.privateKey, apiV3Key: cryptoCfg.apiV3Key, nowUtcMs: T0 + 5000,
  });
  const whRes = await h.callOk("webhook.wxpay", { headers: ev.headers, rawBody: ev.rawBody }, { invocationSource: "http_gateway", nowUtcMs: T0 + 5000 });
  assert.equal(whRes.refundHandled?.refundStatus, "succeeded");
  assert.equal((await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, asPaymentId("pay_dep_1")))?.status, "closed");
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_dep")))?.depositFen, 0);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("REF_DEP_pay_dep_1")))?.status, "succeeded");
});

test("L4-10 & L3-06: scheduleFunnelSampleShipment books & commits new pickup BEFORE cancelling old, and alerts on failed cancel", async () => {
  const h = createHarness();
  const fId = recruitFunnelId("usr_cand_a1");
  await putMany(h.db, [
    [COLLECTIONS.USERS, { _id: "usr_cand_a1", roles: ["weaver"], weaverOpenid: "oid_c1", phone: "13800009999", nickname: "候选人", defaultSendAddrId: "addr_c1", createdAt: T0, updatedAt: T0 }],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_c1", "usr_cand_a1", "weaver_send", { updatedAt: T0 })],
    [COLLECTIONS.RECRUIT_FUNNEL, {
      _id: fId, userId: "usr_cand_a1", cycleNo: 1, stage: "sample_inspect", sampleAttempts: 1,
      regionCheckPassed: true, quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1,
      sampleShippingMode: "auto_pickup", samplePickupWindow: "今天 14:00-16:00",
      samplePickupTaskId: "kd_sample_old", sampleTrackingNo: "SF_OLD", sampleShippedAt: T0,
      version: 1, updatedAt: T0,
    }],
  ]);

  const cancelledTasks: string[] = [];
  h.ports.logistics.cancelPickup = async (taskId) => { cancelledTasks.push(taskId); };
  h.ports.logistics.scheduleDoorstepPickup = async () => { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "Kuaidi100 transient 502"); };

  await assert.rejects(() => scheduleFunnelSampleShipment(h.db, h.ports.logistics, {
    userId: "usr_cand_a1", mode: "auto_pickup",
    senderAddress: mkAddr("addr_c1", "usr_cand_a1", "weaver_send", { updatedAt: T0 }),
    receiverAddress: mkAddr("addr_wh", "usr_admin", "buyer_recv"),
    pickupWindow: "明天 10:00-12:00", nowUtcMs: T0 + 1000,
  }));
  // Old pickup MUST NOT have been cancelled when booking new pickup failed!
  assert.deepEqual(cancelledTasks, []);
  assert.equal((await h.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId))?.samplePickupTaskId, "kd_sample_old");

  // When new booking succeeds, old pickup is cancelled AFTER commit — and if that cancel fails, a critical ticket + DLQ is emitted (not swallowed!)
  h.ports.logistics.scheduleDoorstepPickup = async () => ({ taskId: "kd_sample_new", orderId: "kd_ord_new", carrierCode: "sf", trackingNo: "SF_NEW" });
  h.ports.logistics.cancelPickup = async () => { throw new Error("cancel 503"); };
  const okRes = await scheduleFunnelSampleShipment(h.db, h.ports.logistics, {
    userId: "usr_cand_a1", mode: "auto_pickup",
    senderAddress: mkAddr("addr_c1", "usr_cand_a1", "weaver_send", { updatedAt: T0 }),
    receiverAddress: mkAddr("addr_wh", "usr_admin", "buyer_recv"),
    pickupWindow: "明天 10:00-12:00", nowUtcMs: T0 + 2000,
  });
  assert.equal(okRes.taskId, "kd_sample_new");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_kd100_sample_cancel_${fId}_kd_sample_old`)))?.alertSeverity, "critical");
  const dlqs = await h.db.find<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, (n) => n.scene === "dlq_external_call");
  assert.ok(dlqs.length >= 1);
});

test("L1-02 / L8-04: admin.refreshSession allows previous token within REFRESH_TOKEN_GRACE_MS grace window, invalidates after new token use or window expiry", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const baseCtx = {
    db, ports, invocationSource: "http_gateway" as const,
    adminJwtSecret: "test-secret-0123456789abcdef", adminPasscode: "Passcode#2026",
  };
  const login = await dispatchCloudAction({ ...baseCtx, nowUtcMs: T0 }, "admin.login", { passcode: "Passcode#2026", deviceLabel: "workstation", persistDevice: true });
  assert.equal(login.ok, true);
  const { deviceId, refreshToken: rt1 } = login.data as { deviceId: string; refreshToken: string };

  // First rotation: rt1 -> rt2 (response dropped on network)
  const r1 = await dispatchCloudAction({ ...baseCtx, nowUtcMs: T0 + 12 * HOUR_MS }, "admin.refreshSession", { deviceId, refreshToken: rt1 });
  assert.equal(r1.ok, true);
  const rt2 = (r1.data as { refreshToken: string }).refreshToken;
  assert.notEqual(rt2, rt1);

  // Retry with rt1 inside 5-minute grace window gets a fresh rotation rt3!
  const rGrace = await dispatchCloudAction({ ...baseCtx, nowUtcMs: T0 + 12 * HOUR_MS + 60_000 }, "admin.refreshSession", { deviceId, refreshToken: rt1 });
  assert.equal(rGrace.ok, true);
  const rt3 = (rGrace.data as { refreshToken: string }).refreshToken;
  assert.notEqual(rt3, rt1);
  assert.notEqual(rt3, rt2);

  // Once the new token (rt3) has been used -> rt1 is immediately invalid!
  const rUseNew = await dispatchCloudAction({ ...baseCtx, nowUtcMs: T0 + 12 * HOUR_MS + 90_000 }, "admin.refreshSession", { deviceId, refreshToken: rt3 });
  assert.equal(rUseNew.ok, true);
  const rt4 = (rUseNew.data as { refreshToken: string }).refreshToken;
  const rOldAfterNew = await dispatchCloudAction({ ...baseCtx, nowUtcMs: T0 + 12 * HOUR_MS + 95_000 }, "admin.refreshSession", { deviceId, refreshToken: rt1 });
  assert.equal(rOldAfterNew.ok, false);
  assert.equal(rOldAfterNew.code, ERROR_CODES.FORBIDDEN);

  // Previous token rt3 outside REFRESH_TOKEN_GRACE_MS grace window is also rejected!
  const rExpiredGrace = await dispatchCloudAction({ ...baseCtx, nowUtcMs: T0 + 12 * HOUR_MS + 90_000 + REFRESH_TOKEN_GRACE_MS + 1 }, "admin.refreshSession", { deviceId, refreshToken: rt3 });
  assert.equal(rExpiredGrace.ok, false);
  assert.equal(rExpiredGrace.code, ERROR_CODES.FORBIDDEN);

  // Current token rt4 still works!
  const rCurrentOk = await dispatchCloudAction({ ...baseCtx, nowUtcMs: T0 + 12 * HOUR_MS + 90_000 + REFRESH_TOKEN_GRACE_MS + MINUTE_MS }, "admin.refreshSession", { deviceId, refreshToken: rt4 });
  assert.equal(rCurrentOk.ok, true);
});
