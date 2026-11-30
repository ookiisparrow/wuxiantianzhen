import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  asFen,
  type AddressDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  computeKuaidi100ApiSign,
  computeKuaidi100Signature,
  createCloudMainHandler,
  createKuaidi100LogisticsPort,
  formatFenToYuanString,
  handleKuaidi100Webhook,
  ledgerKeyShipFee,
  loadKuaidi100ConfigFromEnv,
  normalizeKuaidi100WebhookPayload,
  parseKuaidi100FormBody,
  parsePickupWindow,
  parseYuanStringToFen,
  scheduleMpPickupForShipment,
  shipmentId,
  type CloudBaseSdkLike,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";

function makeMockWxCloudFromMemory(db: InMemoryDb): CloudBaseSdkLike {
  const mkCol = (name: string): WxCloudCollection => ({
    doc(id: string) {
      return {
        async get() {
          const doc = await db.get(name as any, id);
          return doc ? { data: structuredClone(doc) } : {};
        },
        async set({ data }: { data: Record<string, unknown> }) {
          await db.put(name as any, { ...structuredClone(data), _id: id } as any);
          return { stats: { updated: 1 } };
        },
        async remove() {
          return { stats: { removed: 0 } };
        },
      };
    },
    async add({ data }: { data: Record<string, unknown> }) {
      const id = String(data._id ?? `auto_${Date.now()}_${Math.random()}`);
      const res = await db.insert(name as any, { ...structuredClone(data), _id: id } as any);
      if (!res.inserted) {
        throw new Error(`errCode: -502001 duplicate key _id=${id}`);
      }
      return { _id: id };
    },
    where(query: Record<string, unknown>) {
      return {
        limit(n: number) {
          return {
            async get() {
              const rows = await db.findWhere(name as any, query as any);
              return { data: rows.slice(0, n).map((r) => structuredClone(r)) };
            },
          };
        },
      };
    },
  });

  const wxDb: WxCloudDatabase = {
    collection: (name: string) => mkCol(name),
    async runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> {
      return fn(wxDb);
    },
  };

  return {
    DYNAMIC_CURRENT_ENV: Symbol("DYNAMIC_CURRENT_ENV"),
    init() {},
    database: () => wxDb,
    getWXContext: () => ({}),
  };
}

function makeSampleAddresses(t0: number): { sender: AddressDoc; receiver: AddressDoc } {
  return {
    sender: {
      _id: "addr_sender_kd1",
      ownerUserId: "usr_w_kd1",
      type: "weaver_send",
      contactName: "王阿姨",
      contactPhone: "13611112222",
      province: "浙江省",
      city: "杭州市",
      district: "余杭区",
      detail: "良渚文化村 18 号",
      isDefault: true,
      createdAt: t0,
      updatedAt: t0,
    },
    receiver: {
      _id: "addr_buyer_kd1",
      ownerUserId: "usr_b_kd1",
      type: "buyer_recv",
      contactName: "陈小姐",
      contactPhone: "13933334444",
      province: "上海市",
      city: "上海市",
      district: "徐汇区",
      detail: "淮海中路 99 号 3 室",
      isDefault: true,
      createdAt: t0,
      updatedAt: t0,
    },
  };
}

function makeSamplePackageAndShipment(pkgId: string, orderId: string, t0: number): {
  order: OrderDoc;
  pkg: OrderPackageDoc;
  ship: ShipmentDoc;
} {
  return {
    order: {
      _id: orderId,
      channel: "mp_wechat",
      buyerUserId: "usr_b_kd1",
      receiverAddrId: "addr_buyer_kd1",
      skuCode: "TZ-SASA-01",
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: asFen(0),
      status: "paid",
      paidAt: t0 - 3600_000,
      createdAt: t0 - 3600_000,
      updatedAt: t0,
    },
    pkg: {
      _id: pkgId,
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: [orderId],
      externalOrderIds: [],
      buyerUserId: "usr_b_kd1",
      buyerProvince: "上海市",
      buyerCity: "上海市",
      itemsSnapshot: [
        {
          skuCode: "TZ-SASA-01",
          qty: 1,
          standardMin: 90,
          yarnBomSnapshot: [],
          craftFeeFen: asFen(2800),
          materialCostFen: asFen(500),
          yarnPoolAccrualFen: asFen(600),
          weaverShipShareFen: asFen(300),
          saleType: "made_to_order",
        },
      ],
      totalMin: 90,
      status: "ready_to_ship",
      assignedWeaverId: "usr_w_kd1",
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "skip",
      dispatchableAt: t0 - 3600_000,
      acceptedAt: t0 - 3000_000,
      version: 1,
      updatedAt: t0,
    },
    ship: {
      _id: shipmentId(pkgId),
      packageId: pkgId,
      fulfillMode: "kuaidi100_pickup",
      pickupWindow: "今天 14:00-16:00",
      senderAddrId: "addr_sender_kd1",
      receiverAddrId: "addr_buyer_kd1",
      pickupRetryCount: 0,
      status: "ready_to_ship",
      version: 1,
      updatedAt: t0,
    },
  };
}

test("loadKuaidi100ConfigFromEnv returns null when unconfigured, loads complete env, and fails closed on partial env", () => {
  assert.equal(loadKuaidi100ConfigFromEnv({}), null);
  assert.equal(loadKuaidi100ConfigFromEnv({ WXTZ_KD100_SALT: "salt_only_webhook" }), null);

  // Partial outbound env MUST fail closed so prod never silently falls back to mock
  assert.throws(
    () =>
      loadKuaidi100ConfigFromEnv({
        WXTZ_KD100_KEY: "test_key",
        WXTZ_KD100_CALLBACK_URL: "https://api.example.com/webhook/kuaidi100",
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR && /WXTZ_KD100_SECRET/.test(err.message),
  );

  assert.throws(
    () =>
      loadKuaidi100ConfigFromEnv({
        WXTZ_KD100_KEY: "test_key",
        WXTZ_KD100_SECRET: "test_secret",
        WXTZ_KD100_CALLBACK_URL: "ftp://bad.example.com/hook",
        WXTZ_KD100_SALT: "salt_12345678",
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const cfg = loadKuaidi100ConfigFromEnv({
    WXTZ_KD100_KEY: "kd_key_prod",
    WXTZ_KD100_SECRET: "kd_secret_prod",
    WXTZ_KD100_CALLBACK_URL: "https://wxtz.example.com/webhook/kuaidi100",
    WXTZ_KD100_SALT: "kd_salt_2026",
    WXTZ_KD100_DEFAULT_COM: "zhongtong",
    WXTZ_KD100_TIMEOUT_MS: "5000",
  });
  assert.ok(cfg);
  assert.equal(cfg.key, "kd_key_prod");
  assert.equal(cfg.secret, "kd_secret_prod");
  assert.equal(cfg.callbackUrl, "https://wxtz.example.com/webhook/kuaidi100");
  assert.equal(cfg.webhookSalt, "kd_salt_2026");
  assert.equal(cfg.defaultCarrierCode, "zhongtong");
  assert.equal(cfg.timeoutMs, 5000);
});

test("Pure money, window, form, and webhook payload normalizers handle real Kuaidi100 formats without float drift", () => {
  assert.equal(parseYuanStringToFen("6.50"), 650);
  assert.equal(parseYuanStringToFen("6.5"), 650);
  assert.equal(parseYuanStringToFen("12"), 1200);
  assert.equal(parseYuanStringToFen("0.00"), 0);
  assert.equal(parseYuanStringToFen("6.500"), 650);
  assert.equal(parseYuanStringToFen(5.8), 580);
  assert.equal(parseYuanStringToFen(""), undefined);
  assert.equal(parseYuanStringToFen(null), undefined);
  assert.throws(() => parseYuanStringToFen("-5.00"), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(() => parseYuanStringToFen("6.505"), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(() => parseYuanStringToFen("abc"), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);

  assert.equal(formatFenToYuanString(asFen(5800)), "58.00");
  assert.equal(formatFenToYuanString(asFen(5)), "0.05");

  assert.deepEqual(parsePickupWindow("今天 14:00-16:00"), {
    dayType: "今天",
    pickupStartTime: "14:00",
    pickupEndTime: "16:00",
  });
  assert.deepEqual(parsePickupWindow("明天 9:00~11:30"), {
    dayType: "明天",
    pickupStartTime: "09:00",
    pickupEndTime: "11:30",
  });
  assert.deepEqual(parsePickupWindow("随时来取"), {});

  const formParsed = parseKuaidi100FormBody(
    `param=${encodeURIComponent(JSON.stringify({ status: 10, taskId: "T1" }))}&sign=ABCDEF1234567890ABCDEF1234567890`,
  );
  assert.equal(formParsed.paramRaw, '{"status":10,"taskId":"T1"}');
  assert.equal(formParsed.sign, "ABCDEF1234567890ABCDEF1234567890");

  // Official nested Kuaidi100 bOrder push (status 10 = 已取件)
  const normPicked = normalizeKuaidi100WebhookPayload({
    kuaidicom: "zhongtong",
    status: "10",
    data: {
      taskId: "TASK_999",
      orderId: "ORD_999",
      status: 10,
      kuaidinum: "75800001234567",
      freight: "6.50",
    },
  });
  assert.deepEqual(normPicked, {
    packageId: undefined,
    taskId: "TASK_999",
    orderId: "ORD_999",
    state: "picked_up",
    trackingNo: "75800001234567",
    carrierCode: "zhongtong",
    shippingCostFen: 650,
    rawStatusCode: "10",
  });

  // Official status mapping spot checks
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 1 } }).state, "in_progress");
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 11 } }).state, "pickup_failed");
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 12 } }).state, "transit_alert");
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 13 } }).state, "signed");
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 15, freight: "7.20" } }).state, "settled_fee");
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 15, freight: "7.20" } }).shippingCostFen, 720);
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 99 } }).state, "cancelled");
  assert.equal(normalizeKuaidi100WebhookPayload({ data: { status: 610 } }).state, "pickup_failed");
  assert.throws(
    () => normalizeKuaidi100WebhookPayload({ data: { status: 777 } }),
    (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR,
  );
});

test("createKuaidi100LogisticsPort sends exact official bOrder, cOrder, and cancel wire requests and MD5 signatures", async () => {
  const captured: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fixedNow = 1764000000000;

  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    const headers = (init?.headers as Record<string, string>) ?? {};
    captured.push({ url, headers, body });

    const params = new URLSearchParams(body);
    const method = params.get("method");
    if (method === "cancel") {
      return new Response(JSON.stringify({ result: true, returnCode: "200", message: "取消成功" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        result: true,
        returnCode: "200",
        message: "提交成功",
        data: {
          taskId: `KD_TASK_${method}`,
          orderId: `KD_ORD_${method}`,
          kuaidinum: method === "bOrder" ? "75800009998888" : null,
          pickupCode: method === "bOrder" ? "2241" : "4599",
          kuaidicom: "zhongtong",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const port = createKuaidi100LogisticsPort(
    {
      key: "MY_KD_KEY",
      secret: "MY_KD_SECRET",
      callbackUrl: "https://api.wxtz.test/webhook/kuaidi100",
      webhookSalt: "SALT_WXTZ_2026",
      defaultCarrierCode: "zhongtong",
    },
    { fetchImpl: fetchMock, nowUtcMs: () => fixedNow },
  );

  const { sender, receiver } = makeSampleAddresses(fixedNow);

  // 1) Merchant prepaid bOrder
  const bRes = await port.scheduleDoorstepPickup({
    packageId: "pkg_wire_01",
    sender,
    receiver,
    pickupWindow: "今天 14:00-16:00",
    privacyWaybill: true,
    insuredValueFen: asFen(5800),
    billingMode: "platform_prepaid",
  });
  assert.deepEqual(bRes, {
    taskId: "KD_TASK_bOrder",
    orderId: "KD_ORD_bOrder",
    carrierCode: "zhongtong",
    trackingNo: "75800009998888",
    pickupCode: "2241",
  });

  assert.equal(captured[0]!.url, "https://poll.kuaidi100.com/order/borderapi.do");
  assert.match(captured[0]!.headers["Content-Type"] ?? "", /application\/x-www-form-urlencoded/);
  const bForm = new URLSearchParams(captured[0]!.body);
  assert.equal(bForm.get("method"), "bOrder");
  assert.equal(bForm.get("key"), "MY_KD_KEY");
  assert.equal(bForm.get("t"), String(fixedNow));
  const bParamRaw = bForm.get("param")!;
  const expectedBSign = crypto
    .createHash("md5")
    .update(`${bParamRaw}${fixedNow}MY_KD_KEYMY_KD_SECRET`, "utf8")
    .digest("hex")
    .toUpperCase();
  assert.equal(bForm.get("sign"), expectedBSign);
  assert.equal(bForm.get("sign"), computeKuaidi100ApiSign(bParamRaw, String(fixedNow), "MY_KD_KEY", "MY_KD_SECRET"));

  const bParam = JSON.parse(bParamRaw);
  assert.equal(bParam.payment, "SHIPPER");
  assert.equal(bParam.kuaidicom, "zhongtong");
  assert.equal(bParam.sendManName, "王阿姨");
  assert.equal(bParam.sendManPrintAddr, "浙江省杭州市余杭区良渚文化村 18 号");
  assert.equal(bParam.recManName, "陈小姐");
  assert.equal(bParam.recManPrintAddr, "上海市徐汇区淮海中路 99 号 3 室");
  assert.equal(bParam.dayType, "今天");
  assert.equal(bParam.pickupStartTime, "14:00");
  assert.equal(bParam.pickupEndTime, "16:00");
  assert.equal(bParam.valinsPay, "58.00");
  assert.equal(bParam.callBackUrl, "https://api.wxtz.test/webhook/kuaidi100");
  assert.equal(bParam.salt, "SALT_WXTZ_2026");
  assert.equal(bParam.remark, "订单包 pkg_wire_01");

  // 2) Exam sample sender-paid cOrder
  const cRes = await port.scheduleDoorstepPickup({
    packageId: "exam_sample_01",
    sender,
    receiver,
    privacyWaybill: true,
    billingMode: "sender_cod",
  });
  assert.equal(cRes.taskId, "KD_TASK_cOrder");
  assert.equal(captured[1]!.url, "https://order.kuaidi100.com/order/corderapi.do");
  const cForm = new URLSearchParams(captured[1]!.body);
  assert.equal(cForm.get("method"), "cOrder");
  const cParam = JSON.parse(cForm.get("param")!);
  assert.equal(cParam.payment, undefined);

  // 3) Cancel pickup with taskId + orderId (bOrder -> borderUrl, cOrder -> corderUrl)
  await port.cancelPickup("KD_TASK_bOrder", "买家取消订单", "KD_ORD_bOrder", "platform_prepaid");
  assert.equal(captured[2]!.url, "https://poll.kuaidi100.com/order/borderapi.do");
  const cancelForm = new URLSearchParams(captured[2]!.body);
  assert.equal(cancelForm.get("method"), "cancel");
  const cancelParam = JSON.parse(cancelForm.get("param")!);
  assert.deepEqual(cancelParam, {
    taskId: "KD_TASK_bOrder",
    orderId: "KD_ORD_bOrder",
    cancelMsg: "买家取消订单",
  });

  await port.cancelPickup("KD_TASK_cOrder", "取消考级寄件", "KD_ORD_cOrder", "sender_cod");
  assert.equal(captured[3]!.url, "https://order.kuaidi100.com/order/corderapi.do");
});

test("Kuaidi100 gateway failures throw EXTERNAL_GATEWAY_ERROR without leaking secrets and escalate to manual_hold after >2 retries", async () => {
  const t0 = Date.UTC(2026, 10, 30, 2, 0, 0);
  const db = new InMemoryDb();
  const { sender, receiver } = makeSampleAddresses(t0);
  const { order, pkg, ship } = makeSamplePackageAndShipment("pkg_fail_01", "ord_fail_01", t0);
  await db.put(COLLECTIONS.ADDRESSES, sender);
  await db.put(COLLECTIONS.ADDRESSES, receiver);
  await db.put(COLLECTIONS.ORDERS, order);
  await db.put(COLLECTIONS.ORDER_PACKAGES, pkg);
  await db.put(COLLECTIONS.SHIPMENTS, ship);

  const secretVal = "SUPER_SECRET_DO_NOT_LEAK_999";
  const failingPort = createKuaidi100LogisticsPort(
    {
      key: "KD_KEY_FAIL",
      secret: secretVal,
      callbackUrl: "https://api.wxtz.test/webhook/kuaidi100",
      webhookSalt: "SALT_FAIL",
    },
    {
      fetchImpl: async () =>
        new Response(JSON.stringify({ result: false, returnCode: "500", message: "账户预充余额不足" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    },
  );

  // Direct call verifies error code & secret redaction
  await assert.rejects(
    () =>
      failingPort.scheduleDoorstepPickup({
        packageId: pkg._id,
        sender,
        receiver,
        privacyWaybill: true,
      }),
    (err: any) =>
      err?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR &&
      !String(err?.message ?? "").includes(secretVal) &&
      !JSON.stringify(err?.details ?? {}).includes(secretVal),
  );

  // 3 retries via scheduleMpPickupForShipment escalate to cancelled + manual_hold
  const r1 = await scheduleMpPickupForShipment(db, pkg._id, failingPort, t0 + 1000);
  assert.equal(r1.scheduled, false);
  assert.equal(r1.retries, 1);
  assert.equal(r1.movedToManualHold, false);

  const r2 = await scheduleMpPickupForShipment(db, pkg._id, failingPort, t0 + 2000);
  assert.equal(r2.scheduled, false);
  assert.equal(r2.retries, 2);
  assert.equal(r2.movedToManualHold, false);

  const r3 = await scheduleMpPickupForShipment(db, pkg._id, failingPort, t0 + 3000);
  assert.equal(r3.scheduled, false);
  assert.equal(r3.retries, 3);
  assert.equal(r3.movedToManualHold, true);

  const finalShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  const finalPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.equal(finalShip?.status, "cancelled");
  assert.equal(finalShip?.kuaidi100TaskId, undefined);
  assert.equal(finalShip?.kuaidi100OrderId, undefined);
  assert.equal(finalPkg?.status, "manual_hold");
});

test("createCloudMainHandler auto-wires real Kuaidi100 port from env and handles raw HTTP form-urlencoded /webhook/kuaidi100 end-to-end", async () => {
  const t0 = Date.UTC(2026, 10, 30, 3, 0, 0);
  const db = new InMemoryDb();
  const wxCloud = makeMockWxCloudFromMemory(db);
  const { sender, receiver } = makeSampleAddresses(t0);
  const { order, pkg, ship } = makeSamplePackageAndShipment("pkg_e2e_kd", "ord_e2e_kd", t0);
  await db.put(COLLECTIONS.ADDRESSES, sender);
  await db.put(COLLECTIONS.ADDRESSES, receiver);
  await db.put(COLLECTIONS.ORDERS, order);
  await db.put(COLLECTIONS.ORDER_PACKAGES, pkg);
  await db.put(COLLECTIONS.SHIPMENTS, ship);

  let outboundCount = 0;
  const fetchMock: typeof fetch = async () => {
    outboundCount++;
    return new Response(
      JSON.stringify({
        result: true,
        returnCode: "200",
        message: "提交成功",
        data: {
          taskId: "REAL_TASK_E2E_01",
          orderId: "REAL_ORD_E2E_01",
          kuaidicom: "yuantong",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const salt = "WXTZ_PROD_SALT_2026";
  const main = createCloudMainHandler({
    wxCloud,
    adminJwtSecret: "wxtz-e2e-jwt-secret-2026-min32chars",
    env: {
      WXTZ_KD100_KEY: "PROD_KEY_01",
      WXTZ_KD100_SECRET: "PROD_SECRET_01",
      WXTZ_KD100_CALLBACK_URL: "https://wxtz.service.tcloudbase.com/wxtz-api/webhook/kuaidi100",
      WXTZ_KD100_SALT: salt,
    },
    fetchImpl: fetchMock,
  });

  // Step 1: 5-minute watchdog Timer schedules pickup via auto-wired Kuaidi100 adapter
  const watchdogRes = await main({ Type: "Timer", TriggerName: "fiveMinWatchdog" });
  assert.equal(watchdogRes.ok, true);
  assert.equal(outboundCount, 1);

  const shipScheduled = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  assert.equal(shipScheduled?.status, "pickup_scheduled");
  assert.equal(shipScheduled?.kuaidi100TaskId, "REAL_TASK_E2E_01");
  assert.equal(shipScheduled?.kuaidi100OrderId, "REAL_ORD_E2E_01");
  assert.equal(shipScheduled?.carrierCode, "yuantong");

  const buildSignedForm = (obj: Record<string, unknown>, badSign = false) => {
    const paramRaw = JSON.stringify(obj);
    const sign = badSign ? "00000000000000000000000000000000" : computeKuaidi100Signature(paramRaw, salt);
    return new URLSearchParams({ param: paramRaw, sign }).toString();
  };

  // Step 2: Forged raw HTTP webhook -> 403 fail closed with Kuaidi100 ack shape
  const forgedHttp = await main({
    httpMethod: "POST",
    path: "/wxtz-api/webhook/kuaidi100",
    body: buildSignedForm({ data: { taskId: "REAL_TASK_E2E_01", status: 10, freight: "6.50" } }, true),
  });
  assert.equal(forgedHttp.statusCode, 403);
  assert.equal(JSON.parse(forgedHttp.body).result, false);

  // Step 3: Intermediate status=1 (已接单) matched by orderId fallback records trackingNo without premature ship
  const acceptHttp = await main({
    httpMethod: "POST",
    path: "/webhook/kuaidi100",
    body: buildSignedForm({
      data: {
        orderId: "REAL_ORD_E2E_01",
        status: 1,
        kuaidinum: "YT_E2E_888",
        kuaidicom: "yuantong",
      },
    }),
  });
  assert.equal(acceptHttp.statusCode, 200);
  assert.deepEqual(JSON.parse(acceptHttp.body), { result: true, returnCode: "200", message: "成功" });
  const shipAccepted = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  assert.equal(shipAccepted?.status, "pickup_scheduled");
  assert.equal(shipAccepted?.trackingNo, "YT_E2E_888");

  // Step 4: status=10 (已取件, freight="6.50") sent base64-encoded -> shipped + exact 650 Fen ship_fee ledger
  const pickupBody = buildSignedForm({
    data: {
      taskId: "REAL_TASK_E2E_01",
      status: 10,
      kuaidinum: "YT_E2E_888",
      kuaidicom: "yuantong",
      freight: "6.50",
    },
  });
  const pickupHttp = await main({
    httpMethod: "POST",
    path: "/wxtz-api/webhook/kuaidi100",
    body: Buffer.from(pickupBody, "utf8").toString("base64"),
    isBase64Encoded: true,
  });
  assert.equal(pickupHttp.statusCode, 200);
  assert.equal(JSON.parse(pickupHttp.body).result, true);

  const shipInTransit = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  const pkgShipped = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.equal(shipInTransit?.status, "in_transit");
  assert.equal(shipInTransit?.shippingCostFen, 650);
  assert.equal(pkgShipped?.status, "shipped");

  const shipFeeEntry = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee(pkg._id));
  assert.ok(shipFeeEntry);
  assert.equal(shipFeeEntry.lines[0]?.accountCode, LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM);
  assert.equal(shipFeeEntry.lines[0]?.debitFen, 650);
  assert.equal(shipFeeEntry.lines[1]?.accountCode, LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID);
  assert.equal(shipFeeEntry.lines[1]?.creditFen, 650);

  // Step 5: status=12 (已退回 / transit_alert) acks 200 safely without marking signed or lost_or_damaged
  const alertHttp = await main({
    httpMethod: "POST",
    path: "/webhook/kuaidi100",
    body: buildSignedForm({ data: { taskId: "REAL_TASK_E2E_01", status: 12 } }),
  });
  assert.equal(alertHttp.statusCode, 200);
  const shipAfterAlert = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  assert.equal(shipAfterAlert?.status, "in_transit");

  // Step 6: status=13 (已签收) -> signed + 7-day settle window + order fulfilled + zero duplicate ledger
  const signedHttp = await main({
    httpMethod: "POST",
    path: "/webhook/kuaidi100",
    body: buildSignedForm({ data: { taskId: "REAL_TASK_E2E_01", status: 13, freight: "6.50" } }),
  });
  assert.equal(signedHttp.statusCode, 200);
  const shipSigned = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  const pkgSigned = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  const ordFulfilled = await db.get<OrderDoc>(COLLECTIONS.ORDERS, order._id);
  assert.equal(shipSigned?.status, "signed");
  assert.equal(pkgSigned?.status, "signed");
  assert.ok(pkgSigned?.signedAt && pkgSigned?.settleEligibleAt === pkgSigned.signedAt + 7 * DAY_MS);
  assert.equal(ordFulfilled?.status, "fulfilled");

  const allLedger = await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === pkg._id);
  assert.equal(allLedger.length, 1);
});

test("Out-of-order Kuaidi100 status=13 (signed before picked_up) posts ship_fee ledger once and ignores replay", async () => {
  const t0 = Date.UTC(2026, 10, 30, 4, 0, 0);
  const db = new InMemoryDb();
  const { order, pkg, ship } = makeSamplePackageAndShipment("pkg_ooo_kd", "ord_ooo_kd", t0);
  ship.status = "pickup_scheduled";
  ship.kuaidi100TaskId = "TASK_OOO_1";
  ship.kuaidi100OrderId = "ORD_OOO_1";
  await db.put(COLLECTIONS.ORDERS, order);
  await db.put(COLLECTIONS.ORDER_PACKAGES, pkg);
  await db.put(COLLECTIONS.SHIPMENTS, ship);

  const normalized = normalizeKuaidi100WebhookPayload({
    data: {
      orderId: "ORD_OOO_1",
      status: 13,
      kuaidinum: "ZT_OOO_777",
      kuaidicom: "zhongtong",
      freight: "5.80",
    },
  });

  const res1 = await handleKuaidi100Webhook(db, {
    ...normalized,
    nowUtcMs: t0 + 10_000,
  });
  assert.equal(res1.shipmentStatus, "signed");
  assert.equal(res1.packageStatus, "signed");

  const entry = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee(pkg._id));
  assert.ok(entry);
  assert.equal(entry.lines[0]?.debitFen, 580);

  // Replay signed with higher freight MUST NOT alter already-posted ledger
  const res2 = await handleKuaidi100Webhook(db, {
    ...normalized,
    shippingCostFen: 9999,
    nowUtcMs: t0 + 20_000,
  });
  assert.equal(res2.packageStatus, "signed");
  const allEntries = await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === pkg._id);
  assert.equal(allEntries.length, 1);
  assert.equal(allEntries[0]?.lines[0]?.debitFen, 580);
});

test("Real Kuaidi100 status=10 (no freight yet) followed by status=15 (settled_fee) posts ship_fee ledger cleanly once", async () => {
  const t0 = Date.UTC(2026, 10, 30, 5, 0, 0);
  const db = new InMemoryDb();
  const { order, pkg, ship } = makeSamplePackageAndShipment("pkg_s15_kd", "ord_s15_kd", t0);
  ship.status = "pickup_scheduled";
  ship.kuaidi100TaskId = "TASK_S15_1";
  ship.kuaidi100OrderId = "ORD_S15_1";
  await db.put(COLLECTIONS.ORDERS, order);
  await db.put(COLLECTIONS.ORDER_PACKAGES, pkg);
  await db.put(COLLECTIONS.SHIPMENTS, ship);

  // status=10 picked_up without freight -> transitions to shipped/in_transit, no ship_fee entry yet
  const picked = normalizeKuaidi100WebhookPayload({
    data: { orderId: "ORD_S15_1", status: 10, kuaidinum: "73500015594149", kuaidicom: "zhongtong" },
  });
  const r1 = await handleKuaidi100Webhook(db, { ...picked, nowUtcMs: t0 + 1000 });
  assert.equal(r1.shipmentStatus, "in_transit");
  assert.equal(r1.packageStatus, "shipped");
  assert.equal(await db.get(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee(pkg._id)), null);

  // status=15 settled_fee arrives with final weighed freight "6.80" -> posts 680 Fen ship_fee ledger!
  const settled = normalizeKuaidi100WebhookPayload({
    data: { orderId: "ORD_S15_1", status: 15, freight: "6.80" },
  });
  const r2 = await handleKuaidi100Webhook(db, { ...settled, nowUtcMs: t0 + 2000 });
  assert.equal(r2.shipmentStatus, "in_transit");
  assert.equal(r2.packageStatus, "shipped");

  const shipAfter = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  assert.equal(shipAfter?.shippingCostFen, 680);
  const entry = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee(pkg._id));
  assert.ok(entry);
  assert.equal(entry.lines[0]?.debitFen, 680);
  assert.equal(entry.lines[1]?.creditFen, 680);
});
