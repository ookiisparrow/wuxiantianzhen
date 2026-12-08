import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  asFen,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  buildAppByAppIdFromEnv,
  buildWxPayMiniProgramPayParams,
  commitDouyinImport,
  computeCurrentMonthSalesFen,
  computeKuaidi100ApiSign,
  computeKuaidi100Signature,
  computeWxPayV3AuthHeader,
  createCloudMainHandler,
  createKuaidi100LogisticsPort,
  createMockExternalPorts,
  createWeChatOpenApiPorts,
  createWxPayV3PaymentPort,
  formatFenToYuanString,
  formatRfc3339Cst,
  handleKuaidi100Webhook,
  ledgerKeyShipFee,
  loadKuaidi100ConfigFromEnv,
  loadWeChatMiniAppConfigFromEnv,
  loadWxPayV3ConfigFromEnv,
  loadWxPayV3LegacyMerchantsFromEnv,
  mapCarrierToWeChatExpressCompany,
  maskPhoneForWeChatShipping,
  normalizeKuaidi100WebhookPayload,
  normalizePemEnv,
  parseKuaidi100FormBody,
  parsePickupWindow,
  parseYuanStringToFen,
  runDailyDueAndStockAlerts,
  scheduleMpPickupForShipment,
  shipmentId,
  sweepPendingWeChatShippingUploads,
  verifyAndDecryptWxPayV3NotificationWithKeys,
} from "../index.ts";
import { initBuyerCloudRuntime } from "../../../mp-buyer/utils/cloud.ts";
import { initWeaverCloudRuntime } from "../../../mp-weaver/utils/cloud.ts";
import {
  T0,
  createHarness,
  createWxPayTestCrypto,
  generateRsaKeyPair,
  makeJsonResponse,
  makeMockWxCloud,
  makeSignedWxPayEvent,
  mkAddr,
  mkOrder,
  mkPayment,
  mkPkg,
  mkShipment,
  mkStyle,
  mkWeaver,
} from "./_helpers.ts";

// ============================================================================
// Part A: Kuaidi100 Adapter (Config, Normalizers, Wire Protocol, Retries, E2E)
// ============================================================================

test("Kuaidi100 config loader, pure money/window/form/webhook normalizers (incl. numeric codes 3/102/200/600)", () => {
  assert.equal(loadKuaidi100ConfigFromEnv({}), null);
  assert.equal(loadKuaidi100ConfigFromEnv({ WXTZ_KD100_SALT: "salt_only" }), null);
  assert.throws(
    () => loadKuaidi100ConfigFromEnv({ WXTZ_KD100_KEY: "k", WXTZ_KD100_CALLBACK_URL: "https://api.example.com/hook" }),
    (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR && /WXTZ_KD100_SECRET/.test(e.message),
  );
  assert.throws(
    () => loadKuaidi100ConfigFromEnv({ WXTZ_KD100_KEY: "k", WXTZ_KD100_SECRET: "s", WXTZ_KD100_CALLBACK_URL: "ftp://bad.example.com/hook", WXTZ_KD100_SALT: "salt_1234" }),
    (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const cfg = loadKuaidi100ConfigFromEnv({
    WXTZ_KD100_KEY: "kd_key_prod", WXTZ_KD100_SECRET: "kd_secret_prod", WXTZ_KD100_CALLBACK_URL: "https://wxtz.example.com/webhook/kuaidi100",
    WXTZ_KD100_SALT: "kd_salt_2026", WXTZ_KD100_DEFAULT_COM: "zhongtong", WXTZ_KD100_TIMEOUT_MS: "5000",
  });
  assert.ok(cfg);
  assert.equal(cfg.defaultCarrierCode, "zhongtong");
  assert.equal(cfg.timeoutMs, 5000);

  for (const [raw, fen] of [["6.50", 650], ["6.5", 650], ["12", 1200], ["0.00", 0], ["6.500", 650], [5.8, 580]] as const) {
    assert.equal(parseYuanStringToFen(raw), fen);
  }
  assert.equal(parseYuanStringToFen(""), undefined);
  assert.equal(parseYuanStringToFen(null), undefined);
  for (const bad of ["-5.00", "6.505", "abc"]) {
    assert.throws(() => parseYuanStringToFen(bad), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  }
  assert.equal(formatFenToYuanString(asFen(5800)), "58.00");
  assert.equal(formatFenToYuanString(asFen(5)), "0.05");

  assert.deepEqual(parsePickupWindow("今天 14:00-16:00"), { dayType: "今天", pickupStartTime: "14:00", pickupEndTime: "16:00" });
  assert.deepEqual(parsePickupWindow("明天 9:00~11:30"), { dayType: "明天", pickupStartTime: "09:00", pickupEndTime: "11:30" });
  assert.deepEqual(parsePickupWindow("随时来取"), {});

  const form = parseKuaidi100FormBody(`param=${encodeURIComponent(JSON.stringify({ status: 10, taskId: "T1" }))}&sign=ABCDEF1234567890ABCDEF1234567890`);
  assert.equal(form.paramRaw, '{"status":10,"taskId":"T1"}');
  assert.equal(form.sign, "ABCDEF1234567890ABCDEF1234567890");

  assert.deepEqual(normalizeKuaidi100WebhookPayload({
    kuaidicom: "zhongtong", status: "10",
    data: { taskId: "TASK_999", orderId: "ORD_999", status: 10, kuaidinum: "75800001234567", freight: "6.50" },
  }), {
    packageId: undefined, taskId: "TASK_999", orderId: "ORD_999", state: "picked_up",
    trackingNo: "75800001234567", carrierCode: "zhongtong", shippingCostFen: 650, rawStatusCode: "10",
  });

  for (const [code, state] of [
    [1, "in_progress"], [3, "in_progress"], ["102", "in_progress"], [200, "in_progress"], ["600", "in_progress"],
    [11, "pickup_failed"], [12, "transit_alert"], [13, "signed"], [15, "settled_fee"], [99, "cancelled"], [610, "pickup_failed"],
  ] as const) {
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
        return makeJsonResponse({
          result: true, returnCode: "200", message: "提交成功",
          data: { taskId: `KD_TASK_${method}`, orderId: `KD_ORD_${method}`, kuaidinum: method === "bOrder" ? "75800009998888" : null, pickupCode: method === "bOrder" ? "2241" : "4599", kuaidicom: "zhongtong" },
        });
      },
    },
  );

  // bOrder with privacyWaybill + thirdOrderId + insured value
  const bRes = await port.scheduleDoorstepPickup({
    packageId: "pkg_wire_01", thirdOrderId: "pkg_wire_01_r0", sender, receiver,
    pickupWindow: "今天 14:00-16:00", privacyWaybill: true, insuredValueFen: asFen(5800), billingMode: "platform_prepaid",
  });
  assert.deepEqual(bRes, { taskId: "KD_TASK_bOrder", orderId: "KD_ORD_bOrder", carrierCode: "zhongtong", trackingNo: "75800009998888", pickupCode: "2241" });
  assert.equal(captured[0]!.url, "https://poll.kuaidi100.com/order/borderapi.do");
  const bForm = new URLSearchParams(captured[0]!.body);
  const bParamRaw = bForm.get("param")!;
  assert.equal(bForm.get("sign"), computeKuaidi100ApiSign(bParamRaw, String(fixedNow), "MY_KD_KEY", "MY_KD_SECRET"));
  const bParam = JSON.parse(bParamRaw);
  assert.equal(bParam.payment, "SHIPPER");
  assert.equal(bParam.privacyNumber, "1");
  assert.equal(bParam.needDesensitization, true);
  assert.equal(bParam.thirdOrderId, "pkg_wire_01_r0");
  assert.equal(bParam.valinsPay, "58.00");
  assert.equal(bParam.dayType, "今天");
  assert.equal(bParam.pickupStartTime, "14:00");
  assert.equal(bParam.pickupEndTime, "16:00");
  assert.equal(bParam.salt, "SALT_WXTZ_2026");

  // cOrder + cancel bOrder/cOrder
  const cRes = await port.scheduleDoorstepPickup({ packageId: "exam_sample_01", sender, receiver, privacyWaybill: true, billingMode: "sender_cod" });
  assert.equal(cRes.taskId, "KD_TASK_cOrder");
  assert.equal(captured[1]!.url, "https://order.kuaidi100.com/order/corderapi.do");
  assert.equal(JSON.parse(new URLSearchParams(captured[1]!.body).get("param")!).payment, undefined);

  await port.cancelPickup("KD_TASK_bOrder", "买家取消订单", "KD_ORD_bOrder", "platform_prepaid");
  assert.equal(captured[2]!.url, "https://poll.kuaidi100.com/order/borderapi.do");
  assert.deepEqual(JSON.parse(new URLSearchParams(captured[2]!.body).get("param")!), { taskId: "KD_TASK_bOrder", orderId: "KD_ORD_bOrder", cancelMsg: "买家取消订单" });
  await port.cancelPickup("KD_TASK_cOrder", "取消考级寄件", "KD_ORD_cOrder", "sender_cod");
  assert.equal(captured[3]!.url, "https://order.kuaidi100.com/order/corderapi.do");

  // Gateway failure throws EXTERNAL_GATEWAY_ERROR without leaking secrets & 3 retries -> manual_hold
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.ADDRESSES, sender);
  await db.put(COLLECTIONS.ADDRESSES, receiver);
  await db.put(COLLECTIONS.ORDERS, mkOrder("ord_fail_01", { buyerUserId: "usr_b_kd1", receiverAddrId: receiver._id }));
  await db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_fail_01", { orderIds: ["ord_fail_01"], buyerUserId: "usr_b_kd1", assignedWeaverId: "usr_w_kd1", status: "ready_to_ship", reviewMode: "skip" }));
  await db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_fail_01", { senderAddrId: sender._id, receiverAddrId: receiver._id, status: "ready_to_ship" }));

  const secretVal = "SUPER_SECRET_DO_NOT_LEAK_999";
  const failPort = createKuaidi100LogisticsPort(
    { key: "KD_KEY_FAIL", secret: secretVal, callbackUrl: "https://api.wxtz.test/hook", webhookSalt: "SALT_FAIL" },
    { fetchImpl: async () => makeJsonResponse({ result: false, returnCode: "500", message: "账户预充余额不足" }) },
  );
  await assert.rejects(
    () => failPort.scheduleDoorstepPickup({ packageId: "pkg_fail_01", sender, receiver, privacyWaybill: true }),
    (err: any) => err?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR && !String(err?.message).includes(secretVal) && !JSON.stringify(err?.details ?? {}).includes(secretVal),
  );
  assert.equal((await scheduleMpPickupForShipment(db, "pkg_fail_01", failPort, T0 + 1000)).movedToManualHold, false);
  assert.equal((await scheduleMpPickupForShipment(db, "pkg_fail_01", failPort, T0 + 2000)).movedToManualHold, false);
  const r3 = await scheduleMpPickupForShipment(db, "pkg_fail_01", failPort, T0 + 3000);
  assert.equal(r3.retries, 3);
  assert.equal(r3.movedToManualHold, true);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_fail_01")))?.status, "cancelled");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_fail_01"))?.status, "manual_hold");
});

test("Kuaidi100 E2E HTTP form-urlencoded webhook, out-of-order status=13, and status=10 -> status=15 settled_fee", async () => {
  const db = new InMemoryDb();
  const sender = mkAddr("addr_s_e2e", "usr_w_kd1", "weaver_send");
  const receiver = mkAddr("addr_r_e2e", "usr_b_kd1", "buyer_recv");
  await db.put(COLLECTIONS.ADDRESSES, sender);
  await db.put(COLLECTIONS.ADDRESSES, receiver);
  await db.put(COLLECTIONS.ORDERS, mkOrder("ord_e2e_kd", { buyerUserId: "usr_b_kd1", receiverAddrId: receiver._id }));
  await db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_e2e_kd", { orderIds: ["ord_e2e_kd"], buyerUserId: "usr_b_kd1", assignedWeaverId: "usr_w_kd1", status: "ready_to_ship", reviewMode: "skip" }));
  await db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_e2e_kd", { senderAddrId: sender._id, receiverAddrId: receiver._id, status: "ready_to_ship" }));

  let outbound = 0;
  const salt = "WXTZ_PROD_SALT_2026";
  const main = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db),
    adminJwtSecret: "wxtz-e2e-jwt-secret-2026-min32chars",
    env: { WXTZ_KD100_KEY: "PROD_KEY_01", WXTZ_KD100_SECRET: "PROD_SECRET_01", WXTZ_KD100_CALLBACK_URL: "https://wxtz.test/webhook/kuaidi100", WXTZ_KD100_SALT: salt },
    fetchImpl: async () => { outbound++; return makeJsonResponse({ result: true, returnCode: "200", data: { taskId: "REAL_TASK_E2E_01", orderId: "REAL_ORD_E2E_01", kuaidicom: "yuantong" } }); },
  });

  assert.equal((await main({ Type: "Timer", TriggerName: "fiveMinWatchdog" })).ok, true);
  assert.equal(outbound, 1);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_e2e_kd")))?.kuaidi100TaskId, "REAL_TASK_E2E_01");

  const signForm = (obj: Record<string, unknown>, bad = false) => {
    const paramRaw = JSON.stringify(obj);
    return new URLSearchParams({ param: paramRaw, sign: bad ? "0".repeat(32) : computeKuaidi100Signature(paramRaw, salt) }).toString();
  };

  assert.equal((await main({ httpMethod: "POST", path: "/wxtz-api/webhook/kuaidi100", body: signForm({ data: { taskId: "REAL_TASK_E2E_01", status: 10 } }, true) })).statusCode, 403);
  const acc = await main({ httpMethod: "POST", path: "/webhook/kuaidi100", body: signForm({ data: { orderId: "REAL_ORD_E2E_01", status: 1, kuaidinum: "YT_E2E_888", kuaidicom: "yuantong" } }) });
  assert.equal(acc.statusCode, 200);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_e2e_kd")))?.trackingNo, "YT_E2E_888");

  // Base64 status=10 picked_up -> shipped + 650 Fen ledger; status=12 transit_alert stays in_transit; status=13 signed -> 7d + fulfilled
  const pickBody = signForm({ data: { taskId: "REAL_TASK_E2E_01", status: 10, kuaidinum: "YT_E2E_888", kuaidicom: "yuantong", freight: "6.50" } });
  assert.equal((await main({ httpMethod: "POST", path: "/wxtz-api/webhook/kuaidi100", body: Buffer.from(pickBody, "utf8").toString("base64"), isBase64Encoded: true })).statusCode, 200);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_e2e_kd"))?.status, "shipped");
  const fee = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_e2e_kd"));
  assert.equal(fee?.lines[0]?.accountCode, LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM);
  assert.equal(fee?.lines[0]?.debitFen, 650);
  assert.equal(fee?.lines[1]?.accountCode, LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID);

  assert.equal((await main({ httpMethod: "POST", path: "/webhook/kuaidi100", body: signForm({ data: { taskId: "REAL_TASK_E2E_01", status: 12 } }) })).statusCode, 200);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_e2e_kd")))?.status, "in_transit");

  assert.equal((await main({ httpMethod: "POST", path: "/webhook/kuaidi100", body: signForm({ data: { taskId: "REAL_TASK_E2E_01", status: 13, freight: "6.50" } }) })).statusCode, 200);
  const pkgSigned = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_e2e_kd");
  assert.equal(pkgSigned?.status, "signed");
  assert.equal(pkgSigned?.settleEligibleAt, pkgSigned!.signedAt! + 7 * DAY_MS);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_e2e_kd"))?.status, "fulfilled");
  assert.equal((await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === "pkg_e2e_kd")).length, 1);

  // Out-of-order status=13 posts ship_fee once and ignores replay with higher freight
  await db.put(COLLECTIONS.ORDERS, mkOrder("ord_ooo_kd"));
  await db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ooo_kd", { orderIds: ["ord_ooo_kd"], status: "ready_to_ship", reviewMode: "skip" }));
  await db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ooo_kd", { kuaidi100TaskId: "TASK_OOO_1", kuaidi100OrderId: "ORD_OOO_1" }));
  const normOoo = normalizeKuaidi100WebhookPayload({ data: { orderId: "ORD_OOO_1", status: 13, kuaidinum: "ZT_OOO_777", kuaidicom: "zhongtong", freight: "5.80" } });
  assert.equal((await handleKuaidi100Webhook(db, { ...normOoo, nowUtcMs: T0 + 10_000 })).packageStatus, "signed");
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_ooo_kd")))?.lines[0]?.debitFen, 580);
  await handleKuaidi100Webhook(db, { ...normOoo, shippingCostFen: 9999, nowUtcMs: T0 + 20_000 });
  assert.equal((await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === "pkg_ooo_kd"))[0]?.lines[0]?.debitFen, 580);

  // status=10 without freight followed by status=15 settled_fee posts 680 Fen once
  await db.put(COLLECTIONS.ORDERS, mkOrder("ord_s15_kd"));
  await db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s15_kd", { orderIds: ["ord_s15_kd"], status: "ready_to_ship", reviewMode: "skip" }));
  await db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_s15_kd", { kuaidi100TaskId: "TASK_S15_1", kuaidi100OrderId: "ORD_S15_1" }));
  await handleKuaidi100Webhook(db, { ...normalizeKuaidi100WebhookPayload({ data: { orderId: "ORD_S15_1", status: 10, kuaidinum: "73500015594149", kuaidicom: "zhongtong" } }), nowUtcMs: T0 + 1000 });
  assert.equal(await db.get(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_s15_kd")), null);
  await handleKuaidi100Webhook(db, { ...normalizeKuaidi100WebhookPayload({ data: { orderId: "ORD_S15_1", status: 15, freight: "6.80" } }), nowUtcMs: T0 + 2000 });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_s15_kd")))?.shippingCostFen, 680);
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_s15_kd")))?.lines[0]?.debitFen, 680);
});

// ============================================================================
// Part B: WeChat MiniApp OpenAPI & WxPay v3 Adapters (incl. Singleflight, Timeouts, Short TTL, Auto-Defer)
// ============================================================================

test("WxPay v3 config, JSAPI prepay/paySign/refund signing, HTTP /webhook/wxpay auto-wiring, and appByAppId enforcement", async () => {
  assert.equal(loadWxPayV3ConfigFromEnv({}), null);
  assert.equal(loadWxPayV3ConfigFromEnv({ WXTZ_WXPAY_MCH_ID: "1600000001" }), null);
  assert.throws(() => loadWxPayV3ConfigFromEnv({ WXTZ_WXPAY_MCH_ID: "1600000001", WXTZ_WXPAY_CERT_SERIAL_NO: "S1" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);

  const kp = generateRsaKeyPair();
  const escaped = kp.privateKey.replace(/\n/g, "\\n");
  const cfg = loadWxPayV3ConfigFromEnv({
    WXTZ_WXPAY_MCH_ID: "1600000001", WXTZ_WX_BUYER_APP_ID: "wxbuyer0001", WXTZ_WXPAY_CERT_SERIAL_NO: "CERT_SERIAL_99",
    WXTZ_WXPAY_PRIVATE_KEY_PEM: escaped, WXTZ_WXPAY_NOTIFY_URL: "https://api.wxtz.example/webhook/wxpay",
  })!;
  assert.equal(cfg.appId, "wxbuyer0001");
  assert.equal(normalizePemEnv(escaped), kp.privateKey.trim());

  const calls: Array<{ url: string; auth: string; body: string }> = [];
  let seq = 0;
  const fixedNow = 1796025600_000;
  const port = createWxPayV3PaymentPort(cfg, {
    nowUtcMs: () => fixedNow,
    nonceGenerator: () => `nonce_fixed_${++seq}`,
    fetchImpl: async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const body = String(init?.body ?? "");
      calls.push({ url, auth, body });
      if (url.endsWith("/v3/pay/transactions/jsapi")) return makeJsonResponse({ prepay_id: "wx20261130_prepay_001" });
      return makeJsonResponse({ refund_id: "503011223344", status: "PROCESSING" });
    },
  });

  const prepay = await port.createJsapiPrepay({ mchId: "MCH_DEFAULT", outTradeNo: "WXTZ_ord_1001", buyerOpenid: "oid_b_1", amountFen: asFen(5800), description: "小萨萨" });
  assert.equal(prepay.prepayId, "wx20261130_prepay_001");
  assert.equal(prepay.payParams.signType, "RSA");

  const sigMatch = /signature="([^"]+)"/.exec(calls[0]!.auth);
  assert.ok(sigMatch?.[1]);
  assert.equal(crypto.createVerify("RSA-SHA256").update(`POST\n/v3/pay/transactions/jsapi\n1796025600\nnonce_fixed_1\n${calls[0]!.body}\n`, "utf8").verify(kp.publicKey, Buffer.from(sigMatch[1], "base64")), true);
  assert.equal(crypto.createVerify("RSA-SHA256").update(`wxbuyer0001\n${prepay.payParams.timeStamp}\n${prepay.payParams.nonceStr}\n${prepay.payParams.package}\n`, "utf8").verify(kp.publicKey, Buffer.from(prepay.payParams.paySign!, "base64")), true);
  assert.equal(computeWxPayV3AuthHeader({ method: "POST", canonicalPath: "/v3/pay/transactions/jsapi", timestampSec: "1796025600", nonceStr: "nonce_fixed_1", bodyText: calls[0]!.body, mchId: "1600000001", serialNo: "CERT_SERIAL_99", privateKeyPem: kp.privateKey }), calls[0]!.auth);
  assert.deepEqual(buildWxPayMiniProgramPayParams({ appId: "wxbuyer0001", prepayId: "wx20261130_prepay_001", timestampSec: "1796025600", nonceStr: "nonce_fixed_2", privateKeyPem: kp.privateKey }), prepay.payParams);

  const ref = await port.initiateRefund({ mchId: "1600000001", outTradeNo: "WXTZ_ord_1001", outRefundNo: "REF_ord_1001", refundFen: asFen(5800), totalFen: asFen(5800), reason: "未制作取消" });
  assert.equal(ref.wxRefundId, "503011223344");
  await assert.rejects(() => port.initiateRefund({ mchId: "1699999999", outTradeNo: "WXTZ_ord_1001", outRefundNo: "REF_bad", refundFen: asFen(100), totalFen: asFen(5800), reason: "x" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  await assert.rejects(() => port.initiateRefund({ mchId: "1600000001", outTradeNo: "WXTZ_ord_1001", outRefundNo: "REF_over", refundFen: asFen(6000), totalFen: asFen(5800), reason: "x" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);

  // Auto-wired HTTP POST /webhook/wxpay + appByAppId cross-app block
  const wxCrypto = createWxPayTestCrypto();
  const db = new InMemoryDb();
  const now = Date.now();
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_b_http", { roles: ["buyer"], buyerOpenid: "oid_b_http" }));
  await db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_b_http", "usr_b_http", "buyer_recv"));
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01"));
  await db.put(COLLECTIONS.ORDERS, mkOrder("ord_http_wxpay_1", { buyerUserId: "usr_b_http", receiverAddrId: "addr_b_http", status: "unpaid" }));
  await db.put(COLLECTIONS.PAYMENTS, mkPayment("ord_http_wxpay_1", { buyerUserId: "usr_b_http", mchId: "1600000001" }));

  const env = {
    WXTZ_ADMIN_JWT_SECRET: "wxtz-test-admin-jwt-secret-min32chars",
    WXTZ_WX_BUYER_APP_ID: "wxbuyer0001", WXTZ_WX_BUYER_APP_SECRET: "sec_buyer",
    WXTZ_WXPAY_MCH_ID: "1600000001", WXTZ_WXPAY_CERT_SERIAL_NO: "SERIAL_01", WXTZ_WXPAY_PRIVATE_KEY_PEM: escaped,
    WXTZ_WXPAY_NOTIFY_URL: "https://api.wxtz.example/webhook/wxpay",
    WXTZ_WXPAY_PLATFORM_PUB_PEM: wxCrypto.publicKey.replace(/\n/g, "\\n"), WXTZ_WXPAY_API_V3_KEY: wxCrypto.apiV3Key,
  };
  const handler = createCloudMainHandler({ wxCloud: makeMockWxCloud(db), env });
  const evt = makeSignedWxPayEvent({
    platformPrivateKeyPem: wxCrypto.privateKey, apiV3Key: wxCrypto.apiV3Key, nowUtcMs: now,
    payload: { out_trade_no: "WXTZ_ord_http_wxpay_1", transaction_id: "420000999888777", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 5800 } },
  });
  const okHttp = await handler({ httpMethod: "POST", path: "/webhook/wxpay", headers: evt.headers, body: evt.rawBody });
  assert.equal(okHttp.statusCode, 200);
  assert.deepEqual(JSON.parse(okHttp.body), { code: "SUCCESS", message: "成功" });
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_http_wxpay_1"))?.status, "paid");
  assert.equal((await handler({ httpMethod: "POST", path: "/webhook/wxpay", headers: { ...evt.headers, "Wechatpay-Signature": "invalid" }, body: evt.rawBody })).statusCode, 403);

  const mpHandler = createCloudMainHandler({ wxCloud: makeMockWxCloud(db, { OPENID: "oid_b_http", APPID: "wxbuyer0001" }), env });
  const blocked = await mpHandler({ action: "weaver.dashboard", app: "mp-weaver", payload: {} });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, ERROR_CODES.FORBIDDEN);
});

test("WeChat OpenAPI ports: stable_token caching/40001 singleflight/short TTL, phone/media/msgSec/subscribe, 10060004, auto-carrier defer, and response timeout abort", async () => {
  assert.equal(loadWeChatMiniAppConfigFromEnv({}), null);
  assert.throws(() => loadWeChatMiniAppConfigFromEnv({ WXTZ_WX_BUYER_APP_ID: "only" }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const env = { WXTZ_WX_BUYER_APP_ID: "wxbuyer0001", WXTZ_WX_BUYER_APP_SECRET: "sec_buyer", WXTZ_WX_WEAVER_APP_ID: "wxweaver0002", WXTZ_WX_WEAVER_APP_SECRET: "sec_weaver", WXTZ_WX_MINIPROGRAM_STATE: "trial" };
  const cfg = loadWeChatMiniAppConfigFromEnv(env)!;
  assert.deepEqual(buildAppByAppIdFromEnv(env), { wxbuyer0001: "mp-buyer", wxweaver0002: "mp-weaver" });

  // 1. Standard caching, 40001 retry, phone, mediaCheck, msgSecCheck, subscribeMessage
  let tokenCount = 0;
  let phoneAttempts = 0;
  const wxPorts = createWeChatOpenApiPorts(cfg, {
    fetchImpl: async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("/cgi-bin/stable_token")) {
        tokenCount++;
        return makeJsonResponse({ access_token: `tok_${body.appid === "wxbuyer0001" ? "b" : "w"}_${body.force_refresh ? "r" : "1"}`, expires_in: 7200 });
      }
      if (url.includes("/getuserphonenumber")) {
        if (++phoneAttempts === 1) return makeJsonResponse({ errcode: 40001, errmsg: "invalid credential" });
        return makeJsonResponse({ errcode: 0, phone_info: { purePhoneNumber: "13800138000" } });
      }
      if (url.includes("/media_check_async")) return makeJsonResponse({ errcode: 0, trace_id: "trace_img_77" });
      if (url.includes("/msg_sec_check")) {
        if (body.content.includes("违规词")) return makeJsonResponse({ errcode: 0, result: { suggest: "risky" } });
        if (body.content.includes("87014")) return makeJsonResponse({ errcode: 87014 });
        return makeJsonResponse({ errcode: 0, result: { suggest: "pass" } });
      }
      if (url.includes("/subscribe/send")) {
        assert.equal(body.miniprogram_state, "trial");
        return body.touser === "oid_refused" ? makeJsonResponse({ errcode: 43101 }) : makeJsonResponse({ errcode: 0 });
      }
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
  assert.equal(tokenCount, 3); // 2 buyer + 1 cached weaver

  // 2. 10-way concurrent 40001 force-refresh singleflight coalescing
  let herdFetch = 0;
  let herdForce = 0;
  const herdPorts = createWeChatOpenApiPorts(
    { weaver: { appId: "wx_w_herd", appSecret: "sec" } },
    {
      nowUtcMs: () => T0,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (url.includes("/stable_token")) {
          herdFetch++;
          if (body.force_refresh) { herdForce++; await new Promise((r) => setTimeout(r, 25)); return makeJsonResponse({ access_token: "tok_fresh", expires_in: 7200 }); }
          return makeJsonResponse({ access_token: "tok_stale", expires_in: 7200 });
        }
        return url.includes("tok_stale") ? makeJsonResponse({ errcode: 40001 }) : makeJsonResponse({ errcode: 0, result: { suggest: "pass" } });
      },
    },
  );
  const herdRes = await Promise.all(Array.from({ length: 10 }, (_, i) => herdPorts.contentSec.checkTextSafe({ app: "mp-weaver", openid: `o_${i}`, content: `hi ${i}` })));
  assert.equal(herdRes.every((r) => r.pass), true);
  assert.equal(herdFetch, 2);
  assert.equal(herdForce, 1);

  // 3. Short TTL (expires_in=20 not clamped to 60), 10060004 alreadyUploaded, checkTextSafe missing suggest fail-closed, carrierCode='auto' defer
  let clockMs = T0;
  let shortTokCalls = 0;
  let shipHttpCalls = 0;
  const hardPorts = createWeChatOpenApiPorts(
    { buyer: { appId: "wx_b_hard", appSecret: "sec" } },
    {
      nowUtcMs: () => clockMs,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (url.endsWith("/stable_token")) return makeJsonResponse({ access_token: `st_${++shortTokCalls}`, expires_in: 20 });
        if (url.includes("/upload_shipping_info")) {
          shipHttpCalls++;
          assert.notEqual(body.shipping_list?.[0]?.express_company, "AUTO");
          return makeJsonResponse({ errcode: 10060004, errmsg: "already uploaded" });
        }
        return makeJsonResponse({ errcode: 0, result: {} });
      },
    },
  );
  assert.deepEqual(await hardPorts.contentSec.checkTextSafe({ app: "mp-buyer", openid: "oid_b", content: "ok" }), { pass: false, label: "missing_suggest" });
  clockMs += 10_000;
  await hardPorts.contentSec.checkTextSafe({ app: "mp-buyer", openid: "oid_b", content: "cached" });
  assert.equal(shortTokCalls, 1);
  clockMs += 6_000;
  await hardPorts.contentSec.checkTextSafe({ app: "mp-buyer", openid: "oid_b", content: "refreshed" });
  assert.equal(shortTokCalls, 2);
  assert.deepEqual(await hardPorts.shipping.uploadMiniProgramShippingInfo({ app: "mp-buyer", wxTransactionId: "420000111", trackingNo: "ZT1", carrierCode: "zhongtong", itemDesc: "x", buyerOpenid: "oid_b" }), { uploaded: true, alreadyUploaded: true });
  assert.equal(shipHttpCalls, 1);

  const autoRes = await hardPorts.shipping.uploadMiniProgramShippingInfo({ app: "mp-buyer", wxTransactionId: "420000111", trackingNo: "ZT_AUTO", carrierCode: "auto", itemDesc: "x", buyerOpenid: "oid_b" });
  assert.equal(autoRes.uploaded, false);
  assert.equal(autoRes.deferredReason, "unresolved_carrier_auto");
  assert.equal(shipHttpCalls, 1); // unchanged!

  const autoDb = new InMemoryDb();
  await autoDb.put(COLLECTIONS.USERS, mkWeaver("usr_b_auto", { roles: ["buyer"], buyerOpenid: "oid_b_auto" }));
  await autoDb.put(COLLECTIONS.PAYMENTS, mkPayment("ord_auto_1", { buyerUserId: "usr_b_auto", mchId: "1600000001", wxTransactionId: "420000111", status: "paid", paidAt: T0 - HOUR_MS }));
  await autoDb.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_auto_1", { orderIds: ["ord_auto_1"], buyerUserId: "usr_b_auto", status: "shipped", reviewMode: "skip" }));
  await autoDb.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_auto_1", { trackingNo: "ZT_AUTO", carrierCode: "auto", wxShippingSyncStatus: "pending", status: "in_transit" }));
  assert.equal((await sweepPendingWeChatShippingUploads(autoDb, hardPorts.shipping, T0)).failedCount, 0);
  const autoShip = await autoDb.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_auto_1"));
  assert.equal(autoShip?.wxShippingSyncStatus, "pending");
  assert.equal(autoShip?.wxShippingRetryCount ?? 0, 0);

  // 4. All 3 adapters abort stalled response.text() within timeoutMs
  const hangingFetch = (async (_u: string | URL | Request, init?: RequestInit) => ({
    ok: true, status: 200,
    text: () => new Promise<string>((_res, rej) => {
      if (init?.signal?.aborted) { rej(new Error("aborted")); return; }
      init?.signal?.addEventListener("abort", () => rej(new Error("timeout")), { once: true });
    }),
  }) as unknown as Response) as typeof fetch;

  const toWx = createWeChatOpenApiPorts({ weaver: { appId: "wx_to", appSecret: "sec" }, timeoutMs: 40 }, { fetchImpl: hangingFetch });
  await assert.rejects(() => toWx.contentSec.checkTextSafe({ app: "mp-weaver", openid: "o", content: "hi" }), (e: any) => e?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
  const toKd = createKuaidi100LogisticsPort({ key: "k", secret: "s", callbackUrl: "https://example.com/h", webhookSalt: "salt", timeoutMs: 40 }, { fetchImpl: hangingFetch });
  await assert.rejects(() => toKd.cancelPickup("t1", "timeout"), (e: any) => e?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
  const kp = generateRsaKeyPair();
  const toPay = createWxPayV3PaymentPort({ mchId: "1600000001", appId: "wx_b", serialNo: "S1", privateKeyPem: kp.privateKey, notifyUrl: "https://example.com/h", timeoutMs: 40 }, { fetchImpl: hangingFetch });
  await assert.rejects(() => toPay.createJsapiPrepay({ mchId: "1600000001", outTradeNo: "O1", buyerOpenid: "o", amountFen: asFen(100), description: "t" }), (e: any) => e?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
});

// ============================================================================
// Part C: Company Upgrade Readiness (Sole-Prop -> Ltd Migration Seams)
// ============================================================================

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
    nowUtcMs: () => 1_765_000_000_000,
    nonceGenerator: () => "fixednonce01",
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

  // Dual-key webhook verifier verifies legacy key & fails closed on tampering
  const ltdKey = "12345678901234567890123456789012";
  const soleKey = "abcdefghijklmnopqrstuvwxyz123456";
  const keys = [
    { mchId: "1900000222", platformPublicKeyPem: ltdKp.publicKey, apiV3Key: ltdKey },
    { mchId: "1900000111", platformPublicKeyPem: soleKp.publicKey, apiV3Key: soleKey },
  ];
  const hook = makeSignedWxPayEvent({ platformPrivateKeyPem: soleKp.privateKey, apiV3Key: soleKey, payload: { out_trade_no: "WXTZ_ord_legacy_01", transaction_id: "420000111", trade_state: "SUCCESS", mchid: "1900000111" }, nowUtcMs: 1_765_000_000_000 });
  const dec = verifyAndDecryptWxPayV3NotificationWithKeys({ headers: hook.headers, rawBody: hook.rawBody, keys, nowUtcMs: 1_765_000_000_000 });
  assert.equal(dec.out_trade_no, "WXTZ_ord_legacy_01");
  assert.equal(dec.mchid, "1900000111");
  assert.throws(() => verifyAndDecryptWxPayV3NotificationWithKeys({ headers: hook.headers, rawBody: `${hook.rawBody} `, keys, nowUtcMs: 1_765_000_000_000 }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);

  // WeChat upload_shipping_info pure helpers, 40001 retry, and Kuaidi100 -> best-effort failure -> 5m watchdog retry
  assert.equal(mapCarrierToWeChatExpressCompany("zhongtong"), "ZTO");
  assert.equal(mapCarrierToWeChatExpressCompany("shunfeng"), "SF");
  assert.equal(mapCarrierToWeChatExpressCompany("jtexpress"), "JTSD");
  assert.equal(maskPhoneForWeChatShipping("13805716611"), "138****6611");
  assert.equal(formatRfc3339Cst(Date.UTC(2026, 11, 5, 9, 5, 3)), "2026-12-05T17:05:03+08:00");

  const shipCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let att = 0;
  const wxShip = createWeChatOpenApiPorts({ buyer: { appId: "wx_b", appSecret: "sec" } }, {
    nowUtcMs: () => Date.UTC(2026, 11, 5, 9, 0, 0),
    fetchImpl: async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      shipCalls.push({ url, body });
      if (url.includes("/stable_token")) return makeJsonResponse({ access_token: `tok_${shipCalls.length}`, expires_in: 7200 });
      return ++att === 1 ? makeJsonResponse({ errcode: 40001 }) : makeJsonResponse({ errcode: 0 });
    },
  });
  const up = await wxShip.shipping.uploadMiniProgramShippingInfo({
    wxTransactionId: "420000999888", trackingNo: "SF100200300400", carrierCode: "shunfeng",
    itemDesc: "天真挂件×1", buyerOpenid: "oid_b_real", receiverContactPhone: "13900008899", uploadTimeMs: Date.UTC(2026, 11, 5, 9, 0, 0),
  });
  assert.equal(up.uploaded, true);
  assert.equal(att, 2);
  const last = shipCalls[shipCalls.length - 1]!;
  assert.deepEqual(last.body.order_key, { order_number_type: 2, transaction_id: "420000999888" });
  assert.equal(last.body.upload_time, "2026-12-05T17:00:00+08:00");
  assert.deepEqual((last.body.shipping_list as any[])[0].contact, { receiver_contact: "139****8899" });

  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_b_01", { roles: ["buyer"], buyerOpenid: "oid_b_01" }));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_b_01", "usr_b_01", "buyer_recv"));
  await db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_wx_01", { buyerUserId: "usr_b_01", legalEntityId: "sole_prop", mchId: "1900000111", wxTransactionId: "420000123456", status: "paid", paidAt: T0 }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_wx_01", { legalEntityId: "sole_prop", orderIds: ["ord_wx_01"], buyerUserId: "usr_b_01", assignedWeaverId: "usr_w_01", status: "ready_to_ship", reviewMode: "skip" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_wx_01", { receiverAddrId: "addr_b_01", kuaidi100TaskId: "kd_task_01", carrierCode: "zhongtong" }));

  let failOnce = true;
  const mockPorts = createMockExternalPorts();
  const flakyShip = {
    async uploadMiniProgramShippingInfo(p: Parameters<NonNullable<typeof mockPorts.shipping>["uploadMiniProgramShippingInfo"]>[0]) {
      if (failOnce) { failOnce = false; throw new Error("WeChat 502"); }
      return mockPorts.shipping!.uploadMiniProgramShippingInfo(p);
    },
  };
  const hRes = await handleKuaidi100Webhook(db, { taskId: "kd_task_01", state: "picked_up", trackingNo: "ZT7788990011", carrierCode: "zhongtong", shippingCostFen: 650, shippingPort: flakyShip, nowUtcMs: T0 + 1000 });
  assert.equal(hRes.packageStatus, "shipped");
  assert.equal(hRes.wxShippingSyncStatus, "failed");
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, "ship_fee:pkg_wx_01"))?.legalEntityId, "sole_prop");
  assert.equal((await sweepPendingWeChatShippingUploads(db, flakyShip, T0 + 5 * MINUTE_MS)).uploadedCount, 1);
  assert.equal((await sweepPendingWeChatShippingUploads(db, flakyShip, T0 + 10 * MINUTE_MS)).checkedCount, 0);
  assert.equal(mockPorts.logs.shippingUploads.length, 1);
});

test("Company upgrade: legalEntityId tax cap isolation, doudianShopId merge isolation, authMigration rebind, and shared wx.cloud.Cloud init", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 5, 4, 0, 0) });
  await h.db.insert(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01"));

  const r1 = await commitDouyinImport(h.db, {
    orderRows: [{ externalOrderId: "DY_SHOP1_001", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5_000_000, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "138****0001" }],
    confirmZeroRefundsToday: true, legalEntityId: "sole_prop", doudianShopId: "D1", dispatchableAtMs: h.now + DAY_MS, nowUtcMs: h.now,
  });
  const r2 = await commitDouyinImport(h.db, {
    orderRows: [{ externalOrderId: "DY_SHOP2_001", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4_500_000, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "138****0001" }],
    confirmZeroRefundsToday: true, legalEntityId: "ltd", doudianShopId: "D2", dispatchableAtMs: h.now + DAY_MS, nowUtcMs: h.now + 1000,
  });
  assert.equal(r1.createdPackages, 1);
  assert.equal(r2.createdPackages, 1);
  assert.equal(r2.mergedOrders, 0);

  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_legacy_no_entity", { totalPaidFen: asFen(1_000_000), paidAt: h.now, createdAt: h.now, updatedAt: h.now }));
  assert.equal(await computeCurrentMonthSalesFen(h.db, h.now, "sole_prop"), asFen(6_000_000));
  assert.equal(await computeCurrentMonthSalesFen(h.db, h.now, "ltd"), asFen(4_500_000));
  assert.equal(await computeCurrentMonthSalesFen(h.db, h.now), asFen(10_500_000));

  await h.db.put(COLLECTIONS.CONFIG, { _id: "finance", value: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 8_000_000 }, legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 8_000_000, updatedAt: h.now });
  const alert = await runDailyDueAndStockAlerts(h.db, h.now);
  assert.equal(alert.legalEntityId, "ltd");
  assert.equal(alert.currentMonthSalesFen, asFen(4_500_000));
  assert.equal(alert.taxAlertTriggered, false);

  // auth.login rebind block by default + archival when authMigration window enabled
  const first = await h.weaver("oid_w_old", "auth.login", { phoneCode: "wx_phone_13911112222" }, { unionid: "uid_old", invocationSource: "mp_client" });
  const origId = first.user._id as string;
  assert.equal((await h.weaverErr("oid_w_new", "auth.login", { phoneCode: "wx_phone_13911112222" }, { unionid: "uid_new", invocationSource: "mp_client", nowUtcMs: h.now + 1000 })).code, ERROR_CODES.FORBIDDEN);

  await h.admin("admin.setConfig", { key: "authMigration", value: { allowOpenidRebind: true, allowUnionidRebind: true } }, { invocationSource: "http_gateway", nowUtcMs: h.now + 2000 });
  const rebound = await h.weaver("oid_w_new", "auth.login", { phoneCode: "wx_phone_13911112222" }, { unionid: "uid_new", invocationSource: "mp_client", nowUtcMs: h.now + 3000 });
  const user = rebound.user as UserDoc;
  assert.equal(user._id, origId);
  assert.equal(user.weaverOpenid, "oid_w_new");
  assert.equal(user.unionid, "uid_new");
  assert.deepEqual(user.legacyWeaverOpenids, ["oid_w_old"]);
  assert.deepEqual(user.legacyUnionids, ["uid_old"]);

  // Dual mini-program shared wx.cloud.Cloud initialization + mp-weaver drops obsolete buyerCashierAppId
  const initCalls: unknown[] = [];
  const sharedCtors: unknown[] = [];
  let sharedInits = 0;
  class FakeSharedCloud {
    opts: unknown;
    constructor(opts: unknown) { this.opts = opts; sharedCtors.push(opts); }
    async init() { sharedInits++; }
  }
  const prevWx = (globalThis as any).wx;
  try {
    (globalThis as any).wx = { cloud: { init: (o: unknown) => { initCalls.push(o); }, Cloud: FakeSharedCloud } };
    const hostData: Record<string, any> = { cloudEnvId: "prod-env-01", cloudResourceAppid: "" };
    initWeaverCloudRuntime(hostData);
    assert.deepEqual(initCalls, [{ env: "prod-env-01", traceUser: true }]);
    assert.equal(sharedCtors.length, 0);

    const secData: Record<string, any> = { cloudEnvId: "prod-env-01", cloudResourceAppid: "wx_host_appid_01" };
    initBuyerCloudRuntime(secData);
    assert.deepEqual(sharedCtors, [{ resourceAppid: "wx_host_appid_01", resourceEnv: "prod-env-01" }]);
    assert.equal(await secData._cloudInitPromise, secData._cloudInstance);
    assert.equal(sharedInits, 1);
  } finally {
    if (prevWx === undefined) delete (globalThis as any).wx;
    else (globalThis as any).wx = prevWx;
  }
  assert.equal(fs.readFileSync(path.resolve(process.cwd(), "packages/mp-weaver/app.ts"), "utf8").includes("buyerCashierAppId"), false);
});
