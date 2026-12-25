import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, asFen, asLedgerEntryId, asNotificationId, asOrderId, asPackageId, asTicketId, outcomeFromGatewayError, type LedgerEntryDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type ShipmentDoc, type TicketDoc, type UserDoc } from "@wxtz/shared";
import { CircuitBreaker, InMemoryDb, buildAppByAppIdFromEnv, buildWxPayMiniProgramPayParams, commitDouyinImport, computeCurrentMonthSalesFen, computeKuaidi100ApiSign, computeKuaidi100Signature, computeWxPayV3AuthHeader, createCloudMainHandler, createKuaidi100LogisticsPort, createMockExternalPorts, createWeChatOpenApiPorts, createWxPayV3PaymentPort, defaultShouldCountCircuitFailure, formatFenToYuanString, formatRfc3339Cst, handleKuaidi100Webhook, ledgerKeyShipFee, loadKuaidi100ConfigFromEnv, loadWeChatMiniAppConfigFromEnv, loadWxPayV3ConfigFromEnv, loadWxPayV3LegacyMerchantsFromEnv, mapCarrierToWeChatExpressCompany, maskPhoneForWeChatShipping, normalizeKuaidi100WebhookPayload, normalizePemEnv, parseKuaidi100FormBody, parsePickupWindow, parseYuanStringToFen, runDailyDueAndStockAlerts, scheduleMpPickupForShipment, shipmentId, sweepPendingWeChatShippingUploads, verifyAndDecryptWxPayV3NotificationWithKeys } from "../index.ts";
import { T0, createHarness, createWxPayTestCrypto, generateRsaKeyPair, makeJsonResponse, makeMockWxCloud, makeSignedWxPayEvent, mkAddr, mkDyRow, mkOrder, mkPayment, mkPkg, mkShipment, mkStyle, mkWeaver, seedDoc } from "./_helpers.ts";

let mpHooksRegistered = false;
function ensureMpTsHooks(): void {
  if (mpHooksRegistered) return;
  mpHooksRegistered = true;
  registerHooks({
    resolve(spec, ctx, next) {
      const ts = spec.startsWith(".") && !path.extname(spec) && ctx.parentURL
        ? path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`)
        : "";
      return ts && fs.existsSync(ts) ? next(pathToFileURL(ts).href, ctx) : next(spec, ctx);
    },
  });
}

test("Kuaidi100 config loader, pure money/window/form/webhook normalizers (incl. numeric codes 3/102/200/600)", () => {
  assert.equal(loadKuaidi100ConfigFromEnv({}), null);
  assert.equal(loadKuaidi100ConfigFromEnv({ WXTZ_KD100_SALT: "salt_only" }), null);
  assert.throws(() => loadKuaidi100ConfigFromEnv({ WXTZ_KD100_KEY: "k", WXTZ_KD100_CALLBACK_URL: "https://api.example.com/hook" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR && /WXTZ_KD100_SECRET/.test(e.message));
  assert.throws(() => loadKuaidi100ConfigFromEnv({ WXTZ_KD100_KEY: "k", WXTZ_KD100_SECRET: "s", WXTZ_KD100_CALLBACK_URL: "ftp://bad.example.com/hook", WXTZ_KD100_SALT: "salt_1234" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const cfg = loadKuaidi100ConfigFromEnv({ WXTZ_KD100_KEY: "kd_key_prod", WXTZ_KD100_SECRET: "kd_secret_prod", WXTZ_KD100_CALLBACK_URL: "https://wxtz.example.com/webhook/kuaidi100", WXTZ_KD100_SALT: "kd_salt_2026", WXTZ_KD100_DEFAULT_COM: "zhongtong", WXTZ_KD100_TIMEOUT_MS: "5000" });
  assert.deepEqual([Boolean(cfg), cfg?.defaultCarrierCode, cfg?.timeoutMs], [true, "zhongtong", 5000]);
  for (const [raw, fen] of [["6.50", 650], ["6.5", 650], ["12", 1200], ["0.00", 0], ["6.500", 650], [5.8, 580]] as const) assert.equal(parseYuanStringToFen(raw), fen);
  assert.deepEqual([parseYuanStringToFen(""), parseYuanStringToFen(null)], [undefined, undefined]);
  for (const bad of ["-5.00", "6.505", "abc"]) assert.throws(() => parseYuanStringToFen(bad), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.deepEqual([formatFenToYuanString(asFen(5800)), formatFenToYuanString(asFen(5))], ["58.00", "0.05"]);
  assert.deepEqual(parsePickupWindow("今天 14:00-16:00"), { dayType: "今天", pickupStartTime: "14:00", pickupEndTime: "16:00" });
  assert.deepEqual(parsePickupWindow("明天 9:00~11:30"), { dayType: "明天", pickupStartTime: "09:00", pickupEndTime: "11:30" });
  assert.deepEqual(parsePickupWindow("随时来取"), {});
  const form = parseKuaidi100FormBody(`param=${encodeURIComponent(JSON.stringify({ status: 10, taskId: "T1" }))}&sign=ABCDEF1234567890ABCDEF1234567890`);
  assert.deepEqual([form.paramRaw, form.sign], ['{"status":10,"taskId":"T1"}', "ABCDEF1234567890ABCDEF1234567890"]);
  assert.deepEqual(normalizeKuaidi100WebhookPayload({ kuaidicom: "zhongtong", status: "10", data: { taskId: "TASK_999", orderId: "ORD_999", status: 10, kuaidinum: "75800001234567", freight: "6.50" } }), {
    packageId: undefined, taskId: "TASK_999", orderId: "ORD_999", state: "picked_up", trackingNo: "75800001234567", carrierCode: "zhongtong", shippingCostFen: 650, rawStatusCode: "10",
  });
  for (const [code, state] of [[1, "in_progress"], [3, "in_progress"], ["102", "in_progress"], [200, "in_progress"], ["600", "in_progress"], [11, "pickup_failed"], [12, "transit_alert"], [13, "signed"], [15, "settled_fee"], [99, "cancelled"], [610, "pickup_failed"]] as const) {
    assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: code, freight: "7.20" } }).state, state);
  }
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 15, freight: "7.20" } }).shippingCostFen, 720);
  assert.throws(() => normalizeKuaidi100WebhookPayload({ data: { status: 777 } }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
});

test("Kuaidi100 bOrder (privacyNumber/needDesensitization/thirdOrderId), cOrder, cancel wire protocol & failure secret redaction + manual_hold", async () => {
  const captured: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fixedNow = 1764000000000;
  const sender = mkAddr("addr_s_kd", "usr_w_kd1", "weaver_send", { contactName: "王阿姨", district: "余杭区", detail: "良渚文化村 18 号" });
  const receiver = mkAddr("addr_r_kd", "usr_b_kd1", "buyer_recv", { contactName: "陈小姐", province: "上海市", city: "上海市", district: "徐汇区", detail: "淮海中路 99 号 3 室" });
  const port = createKuaidi100LogisticsPort(
    { key: "MY_KD_KEY", secret: "MY_KD_SECRET", callbackUrl: "https://api.wxtz.test/webhook/kuaidi100", webhookSalt: "SALT_WXTZ_2026", defaultCarrierCode: "zhongtong" },
    {
      nowUtcMs: () => fixedNow,
      fetchImpl: async (input, init) => {
        const body = String(init?.body ?? "");
        captured.push({ url: String(input), headers: (init?.headers as Record<string, string>) ?? {}, body });
        const method = new URLSearchParams(body).get("method");
        if (method === "cancel") return makeJsonResponse({ result: true, returnCode: "200", message: "取消成功" });
        return makeJsonResponse({ result: true, returnCode: "200", message: "提交成功", data: { taskId: `KD_TASK_${method}`, orderId: `KD_ORD_${method}`, kuaidinum: method === "bOrder" ? "75800009998888" : null, pickupCode: method === "bOrder" ? "2241" : "4599", kuaidicom: "zhongtong" } });
      },
    },
  );
  const bRes = await port.scheduleDoorstepPickup({ packageId: "pkg_wire_01", thirdOrderId: "pkg_wire_01_r0", sender, receiver, pickupWindow: "今天 14:00-16:00", privacyWaybill: true, insuredValueFen: asFen(5800), billingMode: "platform_prepaid" });
  assert.deepEqual(bRes, { taskId: "KD_TASK_bOrder", orderId: "KD_ORD_bOrder", carrierCode: "zhongtong", trackingNo: "75800009998888", pickupCode: "2241" });
  assert.equal(captured[0]!.url, "https://poll.kuaidi100.com/order/borderapi.do");
  const bForm = new URLSearchParams(captured[0]!.body);
  const bParamRaw = bForm.get("param")!;
  assert.equal(bForm.get("sign"), computeKuaidi100ApiSign(bParamRaw, String(fixedNow), "MY_KD_KEY", "MY_KD_SECRET"));
  const bParam = JSON.parse(bParamRaw);
  assert.deepEqual([bParam.payment, bParam.privacyNumber, bParam.needDesensitization, bParam.thirdOrderId, bParam.valinsPay, bParam.dayType, bParam.pickupStartTime, bParam.pickupEndTime, bParam.salt], ["SHIPPER", "1", true, "pkg_wire_01_r0", "58.00", "今天", "14:00", "16:00", "SALT_WXTZ_2026"]);
  assert.equal((await port.scheduleDoorstepPickup({ packageId: "exam_sample_01", sender, receiver, privacyWaybill: true, billingMode: "sender_cod" })).taskId, "KD_TASK_cOrder");
  assert.equal(captured[1]!.url, "https://order.kuaidi100.com/order/corderapi.do");
  assert.equal(JSON.parse(new URLSearchParams(captured[1]!.body).get("param")!).payment, undefined);
  await port.cancelPickup("KD_TASK_bOrder", "买家取消订单", "KD_ORD_bOrder", "platform_prepaid");
  assert.equal(captured[2]!.url, "https://poll.kuaidi100.com/order/borderapi.do");
  assert.deepEqual(JSON.parse(new URLSearchParams(captured[2]!.body).get("param")!), { taskId: "KD_TASK_bOrder", orderId: "KD_ORD_bOrder", cancelMsg: "买家取消订单" });
  await port.cancelPickup("KD_TASK_cOrder", "取消考级寄件", "KD_ORD_cOrder", "sender_cod");
  assert.equal(captured[3]!.url, "https://order.kuaidi100.com/order/corderapi.do");
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.ADDRESSES, sender);
  await db.put(COLLECTIONS.ADDRESSES, receiver);
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_fail_01", { buyerUserId: "usr_b_kd1", receiverAddrId: receiver._id }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_fail_01", { orderIds: ["ord_fail_01"], buyerUserId: "usr_b_kd1", assignedWeaverId: "usr_w_kd1", status: "ready_to_ship", reviewMode: "skip" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_fail_01", { senderAddrId: sender._id, receiverAddrId: receiver._id, status: "ready_to_ship" }));
  const secretVal = "SUPER_SECRET_DO_NOT_LEAK_999";
  const failPort = createKuaidi100LogisticsPort({ key: "KD_KEY_FAIL", secret: secretVal, callbackUrl: "https://api.wxtz.test/hook", webhookSalt: "SALT_FAIL" }, { fetchImpl: async () => makeJsonResponse({ result: false, returnCode: "601", message: "账户预充余额不足" }) });
  await assert.rejects(() => failPort.scheduleDoorstepPickup({ packageId: "pkg_fail_01", sender, receiver, privacyWaybill: true }), (err: any) => err?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR && !String(err?.message).includes(secretVal) && !JSON.stringify(err?.details ?? {}).includes(secretVal));
  assert.equal((await scheduleMpPickupForShipment(db, "pkg_fail_01", failPort, T0 + 1000)).movedToManualHold, false);
  assert.equal((await scheduleMpPickupForShipment(db, "pkg_fail_01", failPort, T0 + 2000)).movedToManualHold, false);
  const r3 = await scheduleMpPickupForShipment(db, "pkg_fail_01", failPort, T0 + 3000);
  assert.deepEqual([r3.retries, r3.movedToManualHold, (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_fail_01")))?.status, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_fail_01")))?.status], [3, true, "cancelled", "manual_hold"]);
});

test("Kuaidi100 E2E HTTP form-urlencoded webhook, out-of-order status=13, and status=10 -> status=15 settled_fee", async () => {
  const db = new InMemoryDb();
  const sender = mkAddr("addr_s_e2e", "usr_w_kd1", "weaver_send");
  const receiver = mkAddr("addr_r_e2e", "usr_b_kd1", "buyer_recv");
  await db.put(COLLECTIONS.ADDRESSES, sender);
  await db.put(COLLECTIONS.ADDRESSES, receiver);
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_e2e_kd", { buyerUserId: "usr_b_kd1", receiverAddrId: receiver._id }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_e2e_kd", { orderIds: ["ord_e2e_kd"], buyerUserId: "usr_b_kd1", assignedWeaverId: "usr_w_kd1", status: "ready_to_ship", reviewMode: "skip" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_e2e_kd", { senderAddrId: sender._id, receiverAddrId: receiver._id, status: "ready_to_ship" }));
  let outbound = 0;
  const salt = "WXTZ_PROD_SALT_2026";
  const main = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db), adminJwtSecret: "wxtz-e2e-jwt-secret-2026-min32chars",
    env: { WXTZ_KD100_KEY: "PROD_KEY_01", WXTZ_KD100_SECRET: "PROD_SECRET_01", WXTZ_KD100_CALLBACK_URL: "https://wxtz.test/webhook/kuaidi100", WXTZ_KD100_SALT: salt },
    fetchImpl: async () => { outbound++; return makeJsonResponse({ result: true, returnCode: "200", data: { taskId: "REAL_TASK_E2E_01", orderId: "REAL_ORD_E2E_01", kuaidicom: "yuantong" } }); },
  });
  assert.equal((await main({ Type: "Timer", TriggerName: "fiveMinWatchdog" })).ok, true);
  assert.deepEqual([outbound, (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_e2e_kd")))?.kuaidi100TaskId], [1, "REAL_TASK_E2E_01"]);
  const signForm = (obj: Record<string, unknown>, bad = false) => {
    const paramRaw = JSON.stringify(obj);
    return new URLSearchParams({ param: paramRaw, sign: bad ? "0".repeat(32) : computeKuaidi100Signature(paramRaw, salt) }).toString();
  };
  assert.equal((await main({ httpMethod: "POST", path: "/wxtz-api/webhook/kuaidi100", body: signForm({ data: { taskId: "REAL_TASK_E2E_01", status: 10 } }, true) })).statusCode, 403);
  assert.equal((await main({ httpMethod: "POST", path: "/webhook/kuaidi100", body: signForm({ data: { orderId: "REAL_ORD_E2E_01", status: 1, kuaidinum: "YT_E2E_888", kuaidicom: "yuantong" } }) })).statusCode, 200);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_e2e_kd")))?.trackingNo, "YT_E2E_888");
  const pickBody = signForm({ data: { taskId: "REAL_TASK_E2E_01", status: 10, kuaidinum: "YT_E2E_888", kuaidicom: "yuantong", freight: "6.50" } });
  assert.equal((await main({ httpMethod: "POST", path: "/wxtz-api/webhook/kuaidi100", body: Buffer.from(pickBody, "utf8").toString("base64"), isBase64Encoded: true })).statusCode, 200);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_e2e_kd")))?.status, "shipped");
  const fee = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_e2e_kd"));
  assert.deepEqual([fee?.lines[0]?.accountCode, fee?.lines[0]?.debitFen, fee?.lines[1]?.accountCode], [LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, 650, LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID]);
  assert.equal((await main({ httpMethod: "POST", path: "/webhook/kuaidi100", body: signForm({ data: { taskId: "REAL_TASK_E2E_01", status: 12 } }) })).statusCode, 200);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_e2e_kd")))?.status, "in_transit");
  assert.equal((await main({ httpMethod: "POST", path: "/webhook/kuaidi100", body: signForm({ data: { taskId: "REAL_TASK_E2E_01", status: 13, freight: "6.50" } }) })).statusCode, 200);
  const pkgSigned = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_e2e_kd"));
  assert.deepEqual([pkgSigned?.status, pkgSigned?.settleEligibleAt, (await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_e2e_kd")))?.status, (await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === "pkg_e2e_kd" && e._id === ledgerKeyShipFee("pkg_e2e_kd"))).length], ["signed", pkgSigned!.signedAt! + 7 * DAY_MS, "fulfilled", 1]);
  for (const [ordId, pkgId, tid, oid] of [["ord_ooo_kd", "pkg_ooo_kd", "TASK_OOO_1", "ORD_OOO_1"], ["ord_s15_kd", "pkg_s15_kd", "TASK_S15_1", "ORD_S15_1"]] as const) {
    await db.insert(COLLECTIONS.ORDERS, mkOrder(ordId));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, { orderIds: [ordId], status: "ready_to_ship", reviewMode: "skip" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { kuaidi100TaskId: tid, kuaidi100OrderId: oid }));
  }
  const normOoo = normalizeKuaidi100WebhookPayload({ data: { orderId: "ORD_OOO_1", status: 13, kuaidinum: "ZT_OOO_777", kuaidicom: "zhongtong", freight: "5.80" } });
  assert.equal((await handleKuaidi100Webhook(db, { ...normOoo, nowUtcMs: T0 + 10_000 })).packageStatus, "signed");
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_ooo_kd")))?.lines[0]?.debitFen, 580);
  await handleKuaidi100Webhook(db, { ...normOoo, shippingCostFen: 9999, nowUtcMs: T0 + 20_000 });
  assert.equal((await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === "pkg_ooo_kd"))[0]?.lines[0]?.debitFen, 580);
  await handleKuaidi100Webhook(db, { ...normalizeKuaidi100WebhookPayload({ data: { orderId: "ORD_S15_1", status: 10, kuaidinum: "73500015594149", kuaidicom: "zhongtong" } }), nowUtcMs: T0 + 1000 });
  assert.equal(await db.get(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_s15_kd")), null);
  await handleKuaidi100Webhook(db, { ...normalizeKuaidi100WebhookPayload({ data: { orderId: "ORD_S15_1", status: 15, freight: "6.80" } }), nowUtcMs: T0 + 2000 });
  assert.deepEqual([(await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_s15_kd")))?.shippingCostFen, (await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_s15_kd")))?.lines[0]?.debitFen], [680, 680]);
});

test("WxPay v3 config, JSAPI prepay/paySign/refund signing, HTTP /webhook/wxpay auto-wiring, and appByAppId enforcement", async () => {
  assert.deepEqual([loadWxPayV3ConfigFromEnv({}), loadWxPayV3ConfigFromEnv({ WXTZ_WXPAY_MCH_ID: "1600000001" })], [null, null]);
  assert.throws(() => loadWxPayV3ConfigFromEnv({ WXTZ_WXPAY_MCH_ID: "1600000001", WXTZ_WXPAY_CERT_SERIAL_NO: "S1" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const kp = generateRsaKeyPair();
  const escaped = kp.privateKey.replace(/\n/g, "\\n");
  const cfg = loadWxPayV3ConfigFromEnv({ WXTZ_WXPAY_MCH_ID: "1600000001", WXTZ_WX_BUYER_APP_ID: "wxbuyer0001", WXTZ_WXPAY_CERT_SERIAL_NO: "CERT_SERIAL_99", WXTZ_WXPAY_PRIVATE_KEY_PEM: escaped, WXTZ_WXPAY_NOTIFY_URL: "https://api.wxtz.example/webhook/wxpay" })!;
  assert.deepEqual([cfg.appId, normalizePemEnv(escaped)], ["wxbuyer0001", kp.privateKey.trim()]);
  const calls: Array<{ url: string; auth: string; body: string }> = [];
  let seq = 0;
  const port = createWxPayV3PaymentPort(cfg, {
    nowUtcMs: () => 1796025600_000, nonceGenerator: () => `nonce_fixed_${++seq}`,
    fetchImpl: async (input, init) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") ?? "", body: String(init?.body ?? "") });
      return url.endsWith("/v3/pay/transactions/jsapi") ? makeJsonResponse({ prepay_id: "wx20261130_prepay_001" }) : makeJsonResponse({ refund_id: "503011223344", status: "PROCESSING" });
    },
  });
  const prepay = await port.createJsapiPrepay({ mchId: "MCH_DEFAULT", outTradeNo: "WXTZ_ord_1001", buyerOpenid: "oid_b_1", amountFen: asFen(5800), description: "小萨萨" });
  assert.deepEqual([prepay.prepayId, prepay.payParams.signType], ["wx20261130_prepay_001", "RSA"]);
  const sigMatch = /signature="([^"]+)"/.exec(calls[0]!.auth);
  assert.ok(sigMatch?.[1]);
  assert.equal(crypto.createVerify("RSA-SHA256").update(`POST\n/v3/pay/transactions/jsapi\n1796025600\nnonce_fixed_1\n${calls[0]!.body}\n`, "utf8").verify(kp.publicKey, Buffer.from(sigMatch[1], "base64")), true);
  assert.equal(crypto.createVerify("RSA-SHA256").update(`wxbuyer0001\n${prepay.payParams.timeStamp}\n${prepay.payParams.nonceStr}\n${prepay.payParams.package}\n`, "utf8").verify(kp.publicKey, Buffer.from(prepay.payParams.paySign!, "base64")), true);
  assert.equal(computeWxPayV3AuthHeader({ method: "POST", canonicalPath: "/v3/pay/transactions/jsapi", timestampSec: "1796025600", nonceStr: "nonce_fixed_1", bodyText: calls[0]!.body, mchId: "1600000001", serialNo: "CERT_SERIAL_99", privateKeyPem: kp.privateKey }), calls[0]!.auth);
  assert.deepEqual(buildWxPayMiniProgramPayParams({ appId: "wxbuyer0001", prepayId: "wx20261130_prepay_001", timestampSec: "1796025600", nonceStr: "nonce_fixed_2", privateKeyPem: kp.privateKey }), prepay.payParams);
  assert.equal((await port.initiateRefund({ mchId: "1600000001", outTradeNo: "WXTZ_ord_1001", outRefundNo: "REF_ord_1001", refundFen: asFen(5800), totalFen: asFen(5800), reason: "未制作取消" })).wxRefundId, "503011223344");
  await assert.rejects(() => port.initiateRefund({ mchId: "1699999999", outTradeNo: "WXTZ_ord_1001", outRefundNo: "REF_bad", refundFen: asFen(100), totalFen: asFen(5800), reason: "x" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  await assert.rejects(() => port.initiateRefund({ mchId: "1600000001", outTradeNo: "WXTZ_ord_1001", outRefundNo: "REF_over", refundFen: asFen(6000), totalFen: asFen(5800), reason: "x" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const wxCrypto = createWxPayTestCrypto();
  const db = new InMemoryDb();
  const now = Date.now();
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_b_http", { roles: ["buyer"], buyerOpenid: "oid_b_http" }));
  await db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_b_http", "usr_b_http", "buyer_recv"));
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01"));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_http_wxpay_1", { buyerUserId: "usr_b_http", receiverAddrId: "addr_b_http", status: "unpaid" }));
  await db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_http_wxpay_1", { buyerUserId: "usr_b_http", mchId: "1600000001" }));
  const env = {
    WXTZ_ADMIN_JWT_SECRET: "wxtz-test-admin-jwt-secret-min32chars", WXTZ_WX_BUYER_APP_ID: "wxbuyer0001", WXTZ_WX_BUYER_APP_SECRET: "sec_buyer",
    WXTZ_WXPAY_MCH_ID: "1600000001", WXTZ_WXPAY_CERT_SERIAL_NO: "SERIAL_01", WXTZ_WXPAY_PRIVATE_KEY_PEM: escaped,
    WXTZ_WXPAY_NOTIFY_URL: "https://api.wxtz.example/webhook/wxpay", WXTZ_WXPAY_PLATFORM_PUB_PEM: wxCrypto.publicKey.replace(/\n/g, "\\n"), WXTZ_WXPAY_API_V3_KEY: wxCrypto.apiV3Key,
  };
  const handler = createCloudMainHandler({ wxCloud: makeMockWxCloud(db), env });
  const evt = makeSignedWxPayEvent({ platformPrivateKeyPem: wxCrypto.privateKey, apiV3Key: wxCrypto.apiV3Key, nowUtcMs: now, payload: { out_trade_no: "WXTZ_ord_http_wxpay_1", transaction_id: "420000999888777", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 5800 } } });
  const okHttp = await handler({ httpMethod: "POST", path: "/webhook/wxpay", headers: evt.headers, body: evt.rawBody });
  assert.equal(okHttp.statusCode, 200);
  assert.deepEqual(JSON.parse(okHttp.body), { code: "SUCCESS", message: "成功" });
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_http_wxpay_1")))?.status, "paid");
  assert.equal((await handler({ httpMethod: "POST", path: "/webhook/wxpay", headers: { ...evt.headers, "Wechatpay-Signature": "invalid" }, body: evt.rawBody })).statusCode, 403);
  const mpHandler = createCloudMainHandler({ wxCloud: makeMockWxCloud(db, { OPENID: "oid_b_http", APPID: "wxbuyer0001" }), env });
  const blocked = await mpHandler({ action: "weaver.dashboard", app: "mp-weaver", payload: {} });
  assert.equal(!blocked.ok && blocked.code, ERROR_CODES.FORBIDDEN);
});

test("WeChat OpenAPI ports: stable_token caching/40001 singleflight/short TTL, phone/media/msgSec/subscribe, 10060004, auto-carrier defer, and response timeout abort", async () => {
  assert.equal(loadWeChatMiniAppConfigFromEnv({}), null);
  assert.throws(() => loadWeChatMiniAppConfigFromEnv({ WXTZ_WX_BUYER_APP_ID: "only" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const env = { WXTZ_WX_BUYER_APP_ID: "wxbuyer0001", WXTZ_WX_BUYER_APP_SECRET: "sec_buyer", WXTZ_WX_WEAVER_APP_ID: "wxweaver0002", WXTZ_WX_WEAVER_APP_SECRET: "sec_weaver", WXTZ_WX_MINIPROGRAM_STATE: "trial" };
  const cfg = loadWeChatMiniAppConfigFromEnv(env)!;
  assert.deepEqual(buildAppByAppIdFromEnv(env), { wxbuyer0001: "mp-buyer", wxweaver0002: "mp-weaver" });
  let tokenCount = 0; let phoneAttempts = 0;
  const wxPorts = createWeChatOpenApiPorts(cfg, {
    fetchImpl: async (input, init) => {
      const url = String(input); const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("/cgi-bin/stable_token")) { tokenCount++; return makeJsonResponse({ access_token: `tok_${body.appid === "wxbuyer0001" ? "b" : "w"}_${body.force_refresh ? "r" : "1"}`, expires_in: 7200 }); }
      if (url.includes("/getuserphonenumber")) return ++phoneAttempts === 1 ? makeJsonResponse({ errcode: 40001, errmsg: "invalid credential" }) : makeJsonResponse({ errcode: 0, phone_info: { purePhoneNumber: "13800138000" } });
      if (url.includes("/media_check_async")) return makeJsonResponse({ errcode: 0, trace_id: "trace_img_77" });
      if (url.includes("/msg_sec_check")) return body.content.includes("违规词") ? makeJsonResponse({ errcode: 0, result: { suggest: "risky" } }) : body.content.includes("87014") ? makeJsonResponse({ errcode: 87014 }) : makeJsonResponse({ errcode: 0, result: { suggest: "pass" } });
      if (url.includes("/subscribe/send")) { assert.equal(body.miniprogram_state, "trial"); return body.touser === "oid_refused" ? makeJsonResponse({ errcode: 43101 }) : makeJsonResponse({ errcode: 0 }); }
      return makeJsonResponse({ errcode: 404 }, 404);
    },
  });
  assert.equal((await wxPorts.identity.resolvePhoneByCode({ app: "mp-buyer", code: "c1" })).phone, "13800138000");
  assert.equal(phoneAttempts, 2);
  assert.equal((await wxPorts.contentSec.submitImageCheckAsync({ app: "mp-weaver", openid: "oid_w1", mediaUrl: "https://cdn/p1.jpg", scene: 2 })).traceId, "trace_img_77");
  assert.deepEqual(await wxPorts.contentSec.checkTextSafe({ app: "mp-weaver", openid: "oid_w1", content: "正常" }), { pass: true });
  assert.deepEqual(await wxPorts.contentSec.checkTextSafe({ app: "mp-weaver", openid: "oid_w1", content: "含违规词" }), { pass: false });
  assert.deepEqual(await wxPorts.contentSec.checkTextSafe({ app: "mp-weaver", openid: "oid_w1", content: "含87014" }), { pass: false });
  assert.deepEqual(await wxPorts.notify.sendMiniProgramSubscribe({ app: "mp-weaver", openid: "oid_w1", templateId: "t1", page: "p", data: {} }), { delivered: true });
  assert.deepEqual(await wxPorts.notify.sendMiniProgramSubscribe({ app: "mp-weaver", openid: "oid_refused", templateId: "t1", page: "p", data: {} }), { delivered: false });
  assert.equal(tokenCount, 3);
  let herdFetch = 0; let herdForce = 0;
  const herdPorts = createWeChatOpenApiPorts({ weaver: { appId: "wx_w_herd", appSecret: "sec" } }, {
    nowUtcMs: () => T0,
    fetchImpl: async (input, init) => {
      const url = String(input); const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.includes("/stable_token")) {
        herdFetch++;
        if (body.force_refresh) { herdForce++; await new Promise((r) => setTimeout(r, 25)); return makeJsonResponse({ access_token: "tok_fresh", expires_in: 7200 }); }
        return makeJsonResponse({ access_token: "tok_stale", expires_in: 7200 });
      }
      return url.includes("tok_stale") ? makeJsonResponse({ errcode: 40001 }) : makeJsonResponse({ errcode: 0, result: { suggest: "pass" } });
    },
  });
  const herdRes = await Promise.all(Array.from({ length: 10 }, (_, i) => herdPorts.contentSec.checkTextSafe({ app: "mp-weaver", openid: `o_${i}`, content: `hi ${i}` })));
  assert.deepEqual([herdRes.every((r) => r.pass), herdFetch, herdForce], [true, 2, 1]);
  let clockMs = T0; let shortTokCalls = 0; let shipHttpCalls = 0;
  const hardPorts = createWeChatOpenApiPorts({ buyer: { appId: "wx_b_hard", appSecret: "sec" } }, {
    nowUtcMs: () => clockMs,
    fetchImpl: async (input, init) => {
      const url = String(input); const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("/stable_token")) return makeJsonResponse({ access_token: `st_${++shortTokCalls}`, expires_in: 20 });
      if (url.includes("/upload_shipping_info")) { shipHttpCalls++; assert.notEqual(body.shipping_list?.[0]?.express_company, "AUTO"); return makeJsonResponse({ errcode: 10060004, errmsg: "already uploaded" }); }
      return makeJsonResponse({ errcode: 0, result: {} });
    },
  });
  assert.deepEqual(await hardPorts.contentSec.checkTextSafe({ app: "mp-buyer", openid: "oid_b", content: "ok" }), { pass: false, label: "missing_suggest" });
  clockMs += 10_000; await hardPorts.contentSec.checkTextSafe({ app: "mp-buyer", openid: "oid_b", content: "cached" }); assert.equal(shortTokCalls, 1);
  clockMs += 6_000; await hardPorts.contentSec.checkTextSafe({ app: "mp-buyer", openid: "oid_b", content: "refreshed" }); assert.equal(shortTokCalls, 2);
  assert.deepEqual(await hardPorts.shipping.uploadMiniProgramShippingInfo({ app: "mp-buyer", wxTransactionId: "420000111", trackingNo: "ZT1", carrierCode: "zhongtong", itemDesc: "x", buyerOpenid: "oid_b" }), { uploaded: true, alreadyUploaded: true });
  assert.equal(shipHttpCalls, 1);
  const autoRes = await hardPorts.shipping.uploadMiniProgramShippingInfo({ app: "mp-buyer", wxTransactionId: "420000111", trackingNo: "ZT_AUTO", carrierCode: "auto", itemDesc: "x", buyerOpenid: "oid_b" });
  assert.deepEqual([autoRes.uploaded, autoRes.deferredReason, shipHttpCalls], [false, "unresolved_carrier_auto", 1]);
  const autoDb = new InMemoryDb();
  await autoDb.put(COLLECTIONS.USERS, mkWeaver("usr_b_auto", { roles: ["buyer"], buyerOpenid: "oid_b_auto" }));
  await autoDb.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_auto_1", { buyerUserId: "usr_b_auto", mchId: "1600000001", wxTransactionId: "420000111", status: "paid", paidAt: T0 - HOUR_MS }));
  await autoDb.seedBatch(async () => {
    await seedDoc(autoDb, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_auto_1", { orderIds: ["ord_auto_1"], buyerUserId: "usr_b_auto", status: "shipped", reviewMode: "skip" }));
    await autoDb.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_auto_1", { trackingNo: "UNKNOWN_AUTO_123", carrierCode: "auto", wxShippingSyncStatus: "pending", status: "in_transit" }));
  });
  assert.equal((await sweepPendingWeChatShippingUploads(autoDb, hardPorts.shipping, T0)).failedCount, 0);
  const autoShip = await autoDb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_auto_1"));
  assert.deepEqual([autoShip?.wxShippingSyncStatus, autoShip?.wxShippingRetryCount ?? 0], ["pending", 0]);
  const hangingFetch = (async (_u: string | URL | Request, init?: RequestInit) => ({
    ok: true, status: 200,
    text: () => new Promise<string>((_res, rej) => { if (init?.signal?.aborted) { rej(new Error("aborted")); return; } init?.signal?.addEventListener("abort", () => rej(new Error("timeout")), { once: true }); }),
  }) as unknown as Response) as typeof fetch;
  const toWx = createWeChatOpenApiPorts({ weaver: { appId: "wx_to", appSecret: "sec" }, timeoutMs: 40 }, { fetchImpl: hangingFetch });
  await assert.rejects(() => toWx.contentSec.checkTextSafe({ app: "mp-weaver", openid: "o", content: "hi" }), (e: any) => e?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
  const toKd = createKuaidi100LogisticsPort({ key: "k", secret: "s", callbackUrl: "https://example.com/h", webhookSalt: "salt", timeoutMs: 40 }, { fetchImpl: hangingFetch });
  await assert.rejects(() => toKd.cancelPickup("t1", "timeout"), (e: any) => e?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
  const kp = generateRsaKeyPair();
  const toPay = createWxPayV3PaymentPort({ mchId: "1600000001", appId: "wx_b", serialNo: "S1", privateKeyPem: kp.privateKey, notifyUrl: "https://example.com/h", timeoutMs: 40 }, { fetchImpl: hangingFetch });
  await assert.rejects(() => toPay.createJsapiPrepay({ mchId: "1600000001", outTradeNo: "O1", buyerOpenid: "o", amountFen: asFen(100), description: "t" }), (e: any) => e?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
});

test("Company upgrade: multi-merchant legacy refund routing, dual-key webhook verification, and WeChat shipping upload retry", async () => {
  const ltdKp = generateRsaKeyPair();
  const soleKp = generateRsaKeyPair();
  assert.throws(() => loadWxPayV3LegacyMerchantsFromEnv({ WXTZ_WXPAY_LEGACY_MCHS_JSON: "{bad" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(() => loadWxPayV3LegacyMerchantsFromEnv({ WXTZ_WXPAY_LEGACY_MCHS_JSON: JSON.stringify([{ mchId: "19001" }]) }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const cfg = loadWxPayV3ConfigFromEnv({
    WXTZ_WXPAY_MCH_ID: "1900000222", WXTZ_WXPAY_APP_ID: "wxbuyer_prod_01", WXTZ_WXPAY_CERT_SERIAL_NO: "LTD_SERIAL_222",
    WXTZ_WXPAY_PRIVATE_KEY_PEM: ltdKp.privateKey.replace(/\n/g, "\\n"), WXTZ_WXPAY_NOTIFY_URL: "https://api.example.com/webhook/wxpay",
    WXTZ_WXPAY_LEGACY_MCHS_JSON: JSON.stringify([{ mchId: "1900000111", serialNo: "SOLE_SERIAL_111", privateKeyPem: soleKp.privateKey.replace(/\n/g, "\\n") }]),
  })!;
  assert.equal(cfg.legacyMerchants?.length, 1);
  const calls: Array<{ url: string; auth: string; body: string }> = [];
  const port = createWxPayV3PaymentPort(cfg, {
    nowUtcMs: () => 1_765_000_000_000, nonceGenerator: () => "fixednonce01",
    fetchImpl: async (input, init) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") ?? "", body: String(init?.body ?? "") });
      return url.endsWith("/jsapi") ? makeJsonResponse({ prepay_id: "wx_prepay_ltd_1" }) : makeJsonResponse({ refund_id: "wx_ref_ok_1", status: "SUCCESS" });
    },
  });
  assert.equal((await port.createJsapiPrepay({ mchId: "1900000222", outTradeNo: "WXTZ_new", buyerOpenid: "o", amountFen: asFen(4900), description: "d" })).prepayId, "wx_prepay_ltd_1");
  assert.match(calls[0]!.auth, /mchid="1900000222".*serial_no="LTD_SERIAL_222"/);
  await assert.rejects(() => port.createJsapiPrepay({ mchId: "1900000111", outTradeNo: "WXTZ_old", buyerOpenid: "o", amountFen: asFen(4900), description: "d" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await port.initiateRefund({ mchId: "1900000111", outTradeNo: "WXTZ_old", outRefundNo: "ref_old", refundFen: asFen(4900), totalFen: asFen(4900), reason: "7天" })).wxRefundId, "wx_ref_ok_1");
  assert.match(calls[1]!.auth, /mchid="1900000111".*serial_no="SOLE_SERIAL_111"/);
  const sig = /signature="([^"]+)"/.exec(calls[1]!.auth)![1]!;
  assert.equal(crypto.createVerify("RSA-SHA256").update(`POST\n/v3/refund/domestic/refunds\n1765000000\nfixednonce01\n${calls[1]!.body}\n`, "utf8").verify(soleKp.publicKey, Buffer.from(sig, "base64")), true);
  await assert.rejects(() => port.initiateRefund({ mchId: "9999999999", outTradeNo: "x", outRefundNo: "rx", refundFen: asFen(100), totalFen: asFen(100), reason: "x" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const keys = [{ mchId: "1900000222", platformPublicKeyPem: ltdKp.publicKey, apiV3Key: "12345678901234567890123456789012" }, { mchId: "1900000111", platformPublicKeyPem: soleKp.publicKey, apiV3Key: "abcdefghijklmnopqrstuvwxyz123456" }];
  const hook = makeSignedWxPayEvent({ platformPrivateKeyPem: soleKp.privateKey, apiV3Key: "abcdefghijklmnopqrstuvwxyz123456", payload: { out_trade_no: "WXTZ_ord_legacy_01", transaction_id: "420000111", trade_state: "SUCCESS", mchid: "1900000111" }, nowUtcMs: 1_765_000_000_000 });
  const dec = verifyAndDecryptWxPayV3NotificationWithKeys({ headers: hook.headers, rawBody: hook.rawBody, keys, nowUtcMs: 1_765_000_000_000 });
  assert.deepEqual([dec.out_trade_no, dec.mchid], ["WXTZ_ord_legacy_01", "1900000111"]);
  assert.throws(() => verifyAndDecryptWxPayV3NotificationWithKeys({ headers: hook.headers, rawBody: `${hook.rawBody} `, keys, nowUtcMs: 1_765_000_000_000 }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  assert.deepEqual([mapCarrierToWeChatExpressCompany("zhongtong"), mapCarrierToWeChatExpressCompany("shunfeng"), mapCarrierToWeChatExpressCompany("jtexpress"), maskPhoneForWeChatShipping("13805716611"), formatRfc3339Cst(Date.UTC(2026, 11, 5, 9, 5, 3))], ["ZTO", "SF", "JTSD", "138****6611", "2026-12-05T17:05:03+08:00"]);
  const shipCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let att = 0;
  const wxShip = createWeChatOpenApiPorts({ buyer: { appId: "wx_b", appSecret: "sec" } }, {
    nowUtcMs: () => Date.UTC(2026, 11, 5, 9, 0, 0),
    fetchImpl: async (input, init) => {
      const url = String(input); const body = JSON.parse(String(init?.body ?? "{}"));
      shipCalls.push({ url, body });
      return url.includes("/stable_token") ? makeJsonResponse({ access_token: `tok_${shipCalls.length}`, expires_in: 7200 }) : ++att === 1 ? makeJsonResponse({ errcode: 40001 }) : makeJsonResponse({ errcode: 0 });
    },
  });
  const up = await wxShip.shipping.uploadMiniProgramShippingInfo({ wxTransactionId: "420000999888", trackingNo: "SF100200300400", carrierCode: "shunfeng", itemDesc: "天真挂件×1", buyerOpenid: "oid_b_real", receiverContactPhone: "13900008899", uploadTimeMs: Date.UTC(2026, 11, 5, 9, 0, 0) });
  assert.deepEqual([up.uploaded, att], [true, 2]);
  const last = shipCalls.at(-1)!;
  assert.deepEqual(last.body.order_key, { order_number_type: 2, transaction_id: "420000999888" });
  assert.equal(last.body.upload_time, "2026-12-05T17:00:00+08:00");
  assert.deepEqual((last.body.shipping_list as any[])[0].contact, { receiver_contact: "139****8899" });
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_b_01", { roles: ["buyer"], buyerOpenid: "oid_b_01" }));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_b_01", "usr_b_01", "buyer_recv"));
  await db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_wx_01", { buyerUserId: "usr_b_01", legalEntityId: "sole_prop", mchId: "1900000111", wxTransactionId: "420000123456", status: "paid", paidAt: T0 }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_wx_01", { legalEntityId: "sole_prop", orderIds: ["ord_wx_01"], buyerUserId: "usr_b_01", assignedWeaverId: "usr_w_01", status: "ready_to_ship", reviewMode: "skip" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_wx_01", { receiverAddrId: "addr_b_01", kuaidi100TaskId: "kd_task_01", carrierCode: "zhongtong" }));
  let failOnce = true;
  const mockPorts = createMockExternalPorts();
  const flakyShip = { async uploadMiniProgramShippingInfo(p: Parameters<NonNullable<typeof mockPorts.shipping>["uploadMiniProgramShippingInfo"]>[0]) { if (failOnce) { failOnce = false; throw new Error("WeChat 502"); } return mockPorts.shipping!.uploadMiniProgramShippingInfo(p); } };
  const hRes = await handleKuaidi100Webhook(db, { taskId: "kd_task_01", state: "picked_up", trackingNo: "ZT7788990011", carrierCode: "zhongtong", shippingCostFen: 650, shippingPort: flakyShip, nowUtcMs: T0 + 1000 });
  assert.deepEqual([hRes.packageStatus, hRes.wxShippingSyncStatus, (await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("ship_fee:pkg_wx_01")))?.legalEntityId], ["shipped", "failed", "sole_prop"]);
  assert.equal((await sweepPendingWeChatShippingUploads(db, flakyShip, T0 + 5 * MINUTE_MS)).uploadedCount, 1);
  assert.equal((await sweepPendingWeChatShippingUploads(db, flakyShip, T0 + 10 * MINUTE_MS)).checkedCount, 0);
  assert.equal(mockPorts.logs.shippingUploads.length, 1);
});

test("Company upgrade: legalEntityId tax cap isolation, doudianShopId merge isolation, authMigration rebind, and shared wx.cloud.Cloud init", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 5, 4, 0, 0) });
  await h.db.insert(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01"));
  const r1 = await commitDouyinImport(h.db, { orderRows: [mkDyRow("DY_SHOP1_001", { paidFen: 5_000_000 })], confirmZeroRefundsToday: true, legalEntityId: "sole_prop", doudianShopId: "D1", dispatchableAtMs: h.now + DAY_MS, nowUtcMs: h.now });
  const r2 = await commitDouyinImport(h.db, { orderRows: [mkDyRow("DY_SHOP2_001", { paidFen: 4_500_000 })], confirmZeroRefundsToday: true, legalEntityId: "ltd", doudianShopId: "D2", dispatchableAtMs: h.now + DAY_MS, nowUtcMs: h.now + 1000 });
  assert.deepEqual([r1.createdPackages, r2.createdPackages, r2.mergedOrders], [1, 1, 0]);
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_legacy_no_entity", { totalPaidFen: asFen(1_000_000), paidAt: h.now, createdAt: h.now, updatedAt: h.now }));
  assert.deepEqual([await computeCurrentMonthSalesFen(h.db, h.now, "sole_prop"), await computeCurrentMonthSalesFen(h.db, h.now, "ltd"), await computeCurrentMonthSalesFen(h.db, h.now)], [asFen(6_000_000), asFen(4_500_000), asFen(10_500_000)]);
  await h.db.put(COLLECTIONS.CONFIG, { _id: "finance", value: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 8_000_000 }, legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 8_000_000, updatedAt: h.now });
  const alert = await runDailyDueAndStockAlerts(h.db, h.now);
  assert.deepEqual([alert.legalEntityId, alert.currentMonthSalesFen, alert.taxAlertTriggered], ["ltd", asFen(4_500_000), false]);
  const origId = (await h.weaver("oid_w_old", "auth.login", { phoneCode: "wx_phone_13911112222" }, { unionid: "uid_old", invocationSource: "mp_client" })).user._id as string;
  assert.equal((await h.weaverErr("oid_w_new", "auth.login", { phoneCode: "wx_phone_13911112222" }, { unionid: "uid_new", invocationSource: "mp_client", nowUtcMs: h.now + 1000 })).code, ERROR_CODES.FORBIDDEN);
  await h.admin("admin.setConfig", { key: "authMigration", value: { allowOpenidRebind: true, allowUnionidRebind: true } }, { invocationSource: "http_gateway", nowUtcMs: h.now + 2000 });
  const user = (await h.weaver("oid_w_new", "auth.login", { phoneCode: "wx_phone_13911112222" }, { unionid: "uid_new", invocationSource: "mp_client", nowUtcMs: h.now + 3000 })).user as UserDoc;
  assert.deepEqual([user._id, user.weaverOpenid, user.unionid, user.legacyWeaverOpenids, user.legacyUnionids], [origId, "oid_w_new", "uid_new", ["oid_w_old"], ["uid_old"]]);
  const initCalls: unknown[] = []; const sharedCtors: unknown[] = []; let sharedInits = 0;
  class FakeSharedCloud { opts: unknown; constructor(opts: unknown) { this.opts = opts; sharedCtors.push(opts); } async init() { sharedInits++; } }
  const prevWx = (globalThis as any).wx;
  ensureMpTsHooks();
  const buyerCloud = (await import(new URL("../../../mp-buyer/utils/cloud.ts", import.meta.url).href)) as {
    initBuyerCloudRuntime: (gd: Record<string, unknown>) => void;
  };
  const weaverCloud = (await import(new URL("../../../mp-weaver/utils/cloud.ts", import.meta.url).href)) as {
    initWeaverCloudRuntime: (gd: Record<string, unknown>) => void;
  };
  try {
    (globalThis as any).wx = { cloud: { init: (o: unknown) => { initCalls.push(o); }, Cloud: FakeSharedCloud } };
    weaverCloud.initWeaverCloudRuntime({ cloudEnvId: "prod-env-01", cloudResourceAppid: "" });
    assert.deepEqual(initCalls, [{ env: "prod-env-01", traceUser: true }]);
    assert.equal(sharedCtors.length, 0);
    const secData: Record<string, any> = { cloudEnvId: "prod-env-01", cloudResourceAppid: "wx_host_appid_01" };
    buyerCloud.initBuyerCloudRuntime(secData);
    assert.deepEqual(sharedCtors, [{ resourceAppid: "wx_host_appid_01", resourceEnv: "prod-env-01" }]);
    assert.equal(await secData._cloudInitPromise, secData._cloudInstance);
    assert.equal(sharedInits, 1);
  } finally {
    if (prevWx === undefined) delete (globalThis as any).wx; else (globalThis as any).wx = prevWx;
  }
  assert.equal(fs.readFileSync(path.resolve(process.cwd(), "packages/mp-weaver/app.ts"), "utf8").includes("buyerCashierAppId"), false);
});

test("PR-06: Kuaidi100 pickup outcome matrix (success, definitive 400/601 reject, circuit_open, timeout/500/503/429/200/missing-taskId unknown, DB commit failure & orphan cancel fallback)", async (t) => {
  const sender = mkAddr("addr_s_pr06", "usr_w_pr06", "weaver_send", { contactName: "王阿姨", district: "余杭区", detail: "良渚文化村 18 号" });
  const receiver = mkAddr("addr_r_pr06", "usr_b_pr06", "buyer_recv", { contactName: "陈小姐", province: "上海市", city: "上海市", district: "徐汇区", detail: "淮海中路 99 号 3 室" });
  const kdCfg = { key: "PR06_KEY", secret: "PR06_SEC", callbackUrl: "https://api.wxtz.test/hook", webhookSalt: "PR06_SALT", defaultCarrierCode: "zhongtong", timeoutMs: 40 };
  const seedReady = async (db: InMemoryDb, pkgId: string, shipOverrides: Partial<ShipmentDoc> = {}) => {
    await db.put(COLLECTIONS.ADDRESSES, sender);
    await db.put(COLLECTIONS.ADDRESSES, receiver);
    await db.insert(COLLECTIONS.ORDERS, mkOrder(`ord_${pkgId}`, { buyerUserId: "usr_b_pr06", receiverAddrId: receiver._id }));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, { orderIds: [`ord_${pkgId}`], buyerUserId: "usr_b_pr06", assignedWeaverId: "usr_w_pr06", status: "ready_to_ship", reviewMode: "skip" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { senderAddrId: sender._id, receiverAddrId: receiver._id, status: "ready_to_ship", pickupRetryCount: 0, ...shipOverrides }));
  };
  const extractThirdOrderId = (body: unknown): string => JSON.parse(new URLSearchParams(String(body ?? "")).get("param") ?? "{}").thirdOrderId ?? "";

  await t.test("success path persists taskId and clears lock", async () => {
    const dbOk = new InMemoryDb();
    await seedReady(dbOk, "pkg_pr06_ok");
    const okIds: string[] = [];
    const okPort = createKuaidi100LogisticsPort(kdCfg, {
      fetchImpl: async (_u, init) => {
        okIds.push(extractThirdOrderId(init?.body));
        return makeJsonResponse({ result: true, returnCode: "200", message: "ok", data: { taskId: "T_PR06_OK", orderId: "O_PR06_OK", kuaidinum: "ZT_PR06_OK", kuaidicom: "zhongtong", pickupCode: "8899" } });
      },
    });
    const okRes = await scheduleMpPickupForShipment(dbOk, "pkg_pr06_ok", okPort, T0);
    const okShip = await dbOk.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_ok"));
    assert.deepEqual([okRes.scheduled, okRes.taskId, okRes.retries, okRes.movedToManualHold, okIds], [true, "T_PR06_OK", 0, false, ["pkg_pr06_ok_r0"]]);
    assert.deepEqual([okShip?.status, okShip?.kuaidi100TaskId, okShip?.pickupSchedulingLockAt, okShip?.pickupAmbiguousRetryCount], ["pickup_scheduled", "T_PR06_OK", undefined, 0]);
  });

  await t.test("definitive 400 rejection rotates _r0.._r2 and escalates on 3rd failure", async () => {
    const dbRej = new InMemoryDb();
    await seedReady(dbRej, "pkg_pr06_rej");
    const rejIds: string[] = [];
    const rejPort = createKuaidi100LogisticsPort(kdCfg, {
      fetchImpl: async (_u, init) => {
        rejIds.push(extractThirdOrderId(init?.body));
        return makeJsonResponse({ result: false, returnCode: "400", message: "收件地址超区" });
      },
    });
    await assert.rejects(() => rejPort.scheduleDoorstepPickup({ packageId: "pkg_pr06_rej", thirdOrderId: "pkg_pr06_rej_probe", sender, receiver, privacyWaybill: true }), (err: any) => {
      assert.equal(err?.code, ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
      const out = outcomeFromGatewayError(err);
      assert.equal(out.status === "failed" && out.retryable === false && out.faultCode === ERROR_CODES.EXTERNAL_GATEWAY_ERROR, true);
      return true;
    });
    rejIds.length = 0;
    const rej1 = await scheduleMpPickupForShipment(dbRej, "pkg_pr06_rej", rejPort, T0 + 1000);
    const rej2 = await scheduleMpPickupForShipment(dbRej, "pkg_pr06_rej", rejPort, T0 + 2000);
    const rej3 = await scheduleMpPickupForShipment(dbRej, "pkg_pr06_rej", rejPort, T0 + 3000);
    assert.deepEqual([rej1.retries, rej1.movedToManualHold, rej2.retries, rej2.movedToManualHold, rej3.retries, rej3.movedToManualHold], [1, false, 2, false, 3, true]);
    assert.deepEqual(rejIds, ["pkg_pr06_rej_r0", "pkg_pr06_rej_r1", "pkg_pr06_rej_r2"]);
    assert.equal((await dbRej.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr06_rej")))?.status, "manual_hold");
    assert.equal((await dbRej.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_rej")))?.status, "cancelled");
  });

  await t.test("circuit_open skips outbound HTTP, preserves counters, and aligns circuit failure counting with outcome classifier", async () => {
    const dbCb = new InMemoryDb();
    await seedReady(dbCb, "pkg_pr06_cb", { pickupRetryCount: 2, pickupAmbiguousRetryCount: 1 });
    let cbHttpCalls = 0;
    const rawCbPort = createKuaidi100LogisticsPort(kdCfg, { fetchImpl: async () => { cbHttpCalls++; return makeJsonResponse({ result: false, returnCode: "429", message: "请求限流" }); } });
    const breaker = new CircuitBreaker({ name: "kuaidi100", failureThreshold: 1, cooldownMs: 60_000, now: () => T0 + 1000, shouldCountFailure: defaultShouldCountCircuitFailure });
    await assert.rejects(() => breaker.execute(() => rawCbPort.scheduleDoorstepPickup({ packageId: "pkg_trip", sender, receiver, privacyWaybill: true })));
    assert.equal(breaker.getState().state, "open");
    cbHttpCalls = 0;
    const cbWrappedPort = { ...rawCbPort, scheduleDoorstepPickup: (r: Parameters<typeof rawCbPort.scheduleDoorstepPickup>[0]) => breaker.execute(() => rawCbPort.scheduleDoorstepPickup(r)) };
    const cbRes = await scheduleMpPickupForShipment(dbCb, "pkg_pr06_cb", cbWrappedPort, T0 + 2000);
    const cbShip = await dbCb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_cb"));
    assert.deepEqual([cbHttpCalls, cbRes.scheduled, cbRes.retries, cbRes.movedToManualHold], [0, false, 2, false]);
    assert.deepEqual([cbShip?.status, cbShip?.pickupRetryCount, cbShip?.pickupAmbiguousRetryCount, cbShip?.pickupSchedulingLockAt], ["ready_to_ship", 2, 1, undefined]);

    for (const rc of ["30001", "30002", "400", "601"]) {
      const bizPort = createKuaidi100LogisticsPort(kdCfg, { fetchImpl: async () => makeJsonResponse({ result: false, returnCode: rc, message: "biz reject" }) });
      const bizBreaker = new CircuitBreaker({ name: "kuaidi100", failureThreshold: 1, cooldownMs: 60_000, shouldCountFailure: defaultShouldCountCircuitFailure });
      await assert.rejects(() => bizBreaker.execute(() => bizPort.scheduleDoorstepPickup({ packageId: "pkg_biz", sender, receiver, privacyWaybill: true })));
      assert.equal(bizBreaker.getState().state, "closed", `returnCode=${rc} must not trip circuit breaker`);
    }
    for (const rc of ["200", "408", "429", "500", "503"]) {
      const unkPort = createKuaidi100LogisticsPort(kdCfg, { fetchImpl: async () => makeJsonResponse({ result: false, returnCode: rc, message: "upstream err" }) });
      const unkBreaker = new CircuitBreaker({ name: "kuaidi100", failureThreshold: 1, cooldownMs: 60_000, shouldCountFailure: defaultShouldCountCircuitFailure });
      await assert.rejects(() => unkBreaker.execute(() => unkPort.scheduleDoorstepPickup({ packageId: "pkg_unk", sender, receiver, privacyWaybill: true })));
      assert.equal(unkBreaker.getState().state, "open", `returnCode=${rc} must trip circuit breaker`);
    }
  });

  await t.test("unknown outcomes (timeout, 500, 503, 429, missing taskId, contradictory envelopes) keep _r0 and cap at manual_hold", async () => {
    const dbUnk = new InMemoryDb();
    await seedReady(dbUnk, "pkg_pr06_unk");
    const unkIds: string[] = [];
    const unkSteps: Array<() => Promise<Response>> = [
      () => Promise.reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
      async () => makeJsonResponse({ result: false, returnCode: "500", message: "服务器异常" }),
      async () => makeJsonResponse({ result: false, returnCode: "503", message: "服务暂不可用" }),
      async () => makeJsonResponse({ result: false, returnCode: "429", message: "请求限流" }),
      async () => makeJsonResponse({ result: true, returnCode: "200", message: "提交成功", data: {} }),
    ];
    let unkIdx = 0;
    const unkPort = createKuaidi100LogisticsPort(kdCfg, {
      fetchImpl: async (_u, init) => {
        unkIds.push(extractThirdOrderId(init?.body));
        return unkSteps[unkIdx++]!();
      },
    });
    for (let i = 0; i < 4; i++) {
      const r = await scheduleMpPickupForShipment(dbUnk, "pkg_pr06_unk", unkPort, T0 + (i + 1) * 1000);
      const s = await dbUnk.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_unk"));
      assert.deepEqual([r.scheduled, r.retries, r.movedToManualHold, s?.pickupAmbiguousRetryCount, s?.pickupSchedulingLockAt], [false, 0, false, i + 1, undefined]);
    }
    const unk5 = await scheduleMpPickupForShipment(dbUnk, "pkg_pr06_unk", unkPort, T0 + 5000);
    assert.deepEqual([unk5.scheduled, unk5.retries, unk5.movedToManualHold], [false, 0, true]);
    assert.deepEqual(unkIds, ["pkg_pr06_unk_r0", "pkg_pr06_unk_r0", "pkg_pr06_unk_r0", "pkg_pr06_unk_r0", "pkg_pr06_unk_r0"]);
    assert.equal((await dbUnk.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr06_unk")))?.status, "manual_hold");

    const dbUnk200 = new InMemoryDb();
    await seedReady(dbUnk200, "pkg_pr06_u200");
    const u200Ids: string[] = [];
    const malformedSteps = [
      { result: false, returnCode: "200", message: "状态未明" },
      { result: false, message: "缺少返回码" },
      { result: true, returnCode: "400", message: "contradictory", data: { taskId: "T_MAYBE_LIVE" } },
      { returnCode: "400", message: "missing result" },
      { result: false, returnCode: [400], message: "non-primitive code" },
    ];
    for (const body of malformedSteps) {
      const p = createKuaidi100LogisticsPort(kdCfg, { fetchImpl: async () => makeJsonResponse(body) });
      await assert.rejects(() => p.scheduleDoorstepPickup({ packageId: "pkg_mal", sender, receiver, privacyWaybill: true }), (err: unknown) => {
        assert.equal(outcomeFromGatewayError(err).status, "unknown");
        return true;
      });
    }
    let u200Idx = 0;
    const u200Port = createKuaidi100LogisticsPort(kdCfg, {
      fetchImpl: async (_u, init) => {
        u200Ids.push(extractThirdOrderId(init?.body));
        u200Idx++;
        if (u200Idx === 1) return makeJsonResponse({ result: true, returnCode: "400", message: "partial", data: { taskId: "T_LIVE_R0" } });
        return makeJsonResponse({ result: false, returnCode: "400", message: "thirdOrderId 重复" });
      },
    });
    assert.equal((await scheduleMpPickupForShipment(dbUnk200, "pkg_pr06_u200", u200Port, T0 + 1000)).movedToManualHold, false);
    const u200Hold = await scheduleMpPickupForShipment(dbUnk200, "pkg_pr06_u200", u200Port, T0 + 2000);
    assert.deepEqual([u200Hold.retries, u200Hold.movedToManualHold, u200Ids], [0, true, ["pkg_pr06_u200_r0", "pkg_pr06_u200_r0"]]);
    assert.equal((await dbUnk200.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr06_u200")))?.status, "manual_hold");
  });

  await t.test("DB commit failure compensation, orphan cancel fallback, post-commit safety, and unknown read guard", async () => {
    const dbCompA = new InMemoryDb();
    await seedReady(dbCompA, "pkg_pr06_comp_a");
    const compACancels: string[] = [];
    const compAPort = {
      scheduleDoorstepPickup: async () => ({ taskId: "T_COMP_A", orderId: "O_COMP_A", carrierCode: "zhongtong", trackingNo: "ZT_A" }),
      cancelPickup: async (tid: string) => { compACancels.push(tid); },
    };
    const failTxOnceDb = Object.create(dbCompA) as InMemoryDb;
    let trippedA = false;
    failTxOnceDb.transaction = async (fn) => {
      if (!trippedA) { trippedA = true; throw new Error("DB_TX_ABORT_A"); }
      return dbCompA.transaction(fn);
    };
    await assert.rejects(() => scheduleMpPickupForShipment(failTxOnceDb, "pkg_pr06_comp_a", compAPort, T0 + 1000), /DB_TX_ABORT_A/);
    const shipCompA = await dbCompA.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_comp_a"));
    assert.deepEqual([compACancels, shipCompA?.status, shipCompA?.pickupSchedulingLockAt, shipCompA?.pickupRetryCount, shipCompA?.pickupAmbiguousRetryCount ?? 0], [["T_COMP_A"], "ready_to_ship", undefined, 0, 0]);
    assert.equal((await scheduleMpPickupForShipment(failTxOnceDb, "pkg_pr06_comp_a", compAPort, T0 + 2000)).scheduled, true);

    const dbCompB = new InMemoryDb();
    await seedReady(dbCompB, "pkg_pr06_comp_b");
    const compBPort = {
      scheduleDoorstepPickup: async () => ({ taskId: "T_COMP_B", orderId: "O_COMP_B", carrierCode: "zhongtong" }),
      cancelPickup: async () => { throw new Error("KD100_CANCEL_503"); },
    };
    const failTxBDb = Object.create(dbCompB) as InMemoryDb;
    let trippedB = false;
    failTxBDb.transaction = async (fn) => {
      if (!trippedB) { trippedB = true; throw new Error("DB_TX_ABORT_B"); }
      return dbCompB.transaction(fn);
    };
    await assert.rejects(() => scheduleMpPickupForShipment(failTxBDb, "pkg_pr06_comp_b", compBPort, T0 + 1000), /DB_TX_ABORT_B/);
    const shipCompB = await dbCompB.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_comp_b"));
    assert.deepEqual([shipCompB?.status, shipCompB?.pickupSchedulingLockAt, shipCompB?.pickupRetryCount, shipCompB?.pickupAmbiguousRetryCount], ["ready_to_ship", undefined, 0, 1]);
    assert.ok(await dbCompB.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("dlq_kuaidi100_cancel_orphan_pickup_T_COMP_B")));
    assert.equal((await dbCompB.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_kd100_orphan_cancel_pkg_pr06_comp_b_T_COMP_B")))?.alertSeverity, "critical");
    assert.ok(await dbCompB.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("alert_kd100_orphan_cancel_pkg_pr06_comp_b_T_COMP_B")));

    const dbCompC = new InMemoryDb();
    await seedReady(dbCompC, "pkg_pr06_comp_c");
    const compCCancels: string[] = [];
    const compCPort = {
      scheduleDoorstepPickup: async () => ({ taskId: "T_COMP_C", orderId: "O_COMP_C", carrierCode: "zhongtong" }),
      cancelPickup: async (tid: string) => { compCCancels.push(tid); },
    };
    const postCommitThrowDb = Object.create(dbCompC) as InMemoryDb;
    postCommitThrowDb.transaction = async (fn) => {
      await dbCompC.transaction(fn);
      await handleKuaidi100Webhook(dbCompC, { packageId: "pkg_pr06_comp_c", thirdOrderId: "pkg_pr06_comp_c_r0", taskId: "T_COMP_C", orderId: "O_COMP_C", state: "picked_up", trackingNo: "ZT_C", carrierCode: "zhongtong", nowUtcMs: T0 + 1050 });
      throw new Error("DB_ACK_TIMEOUT_AFTER_COMMIT");
    };
    const compCRes = await scheduleMpPickupForShipment(postCommitThrowDb, "pkg_pr06_comp_c", compCPort, T0 + 1000);
    assert.deepEqual([compCRes.scheduled, compCRes.taskId, compCCancels], [true, "T_COMP_C", []]);

    const dbCompD = new InMemoryDb();
    await seedReady(dbCompD, "pkg_pr06_comp_d");
    const compDCancels: string[] = [];
    const compDPort = {
      scheduleDoorstepPickup: async () => ({ taskId: "T_COMP_D", orderId: "O_COMP_D", carrierCode: "zhongtong" }),
      cancelPickup: async (tid: string) => { compDCancels.push(tid); },
    };
    const unknownReadDb = Object.create(dbCompD) as InMemoryDb;
    let failReadOnce = false;
    unknownReadDb.transaction = async (fn) => {
      await dbCompD.transaction(fn);
      failReadOnce = true;
      throw new Error("DB_CONN_DROPPED");
    };
    unknownReadDb.get = async (col, id) => {
      if (failReadOnce && col === COLLECTIONS.SHIPMENTS) { failReadOnce = false; throw new Error("DB_CONN_DROPPED"); }
      return dbCompD.get(col, id);
    };
    await assert.rejects(() => scheduleMpPickupForShipment(unknownReadDb, "pkg_pr06_comp_d", compDPort, T0 + 1000), /DB_CONN_DROPPED/);
    assert.deepEqual(compDCancels, []);
  });
});