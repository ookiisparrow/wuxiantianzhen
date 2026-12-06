import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  ZERO_FEN,
  addAwakeHoursCst,
  asFen,
  calculateBomMaterialCost,
  composeModularPatternAndBom,
  computeSafeLiveStockPlan,
  formatYuan,
  inferRegionFromProvince,
  mulFen,
  type AddressDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type PhotoReviewDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  accrueSettledPackage,
  commitPaidStockReservation,
  compactWeaverQueue,
  consumeReadyStockForAcceptedOffer,
  createKuaidi100LogisticsPort,
  createMockExternalPorts,
  createWeChatOpenApiPorts,
  createWxPayV3PaymentPort,
  decryptBankCard,
  dispatchCloudAction,
  encryptBankCard,
  findWhereChunked,
  getManyByIds,
  hashReviewerPassword,
  loginOrMergeUser,
  reconcileAllWeaverAccounts,
  reconcileWeaverAccount,
  registerCancelledPackageToWeaverStock,
  reserveReadyStock,
  signAdminJwt,
  verifyAdminJwt,
  verifyReviewerPassword,
  verifyReviewerPasswordAsync,
  weaverAccountId,
  weaverStockId,
  type DbAdapter,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";
import { validateIndexSpec } from "../../../../scripts/ensure-indexes.mjs";

const ADMIN_SECRET = "wxtz-core-opt-test-secret-2026";
const BANK_SECRET = "wxtz-bank-crypto-secret-32bytes!";

function generateRsaKeyPair() {
  return crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function makeSignedWxPayEvent(params: {
  platformPrivateKeyPem: string;
  apiV3Key: string;
  eventType: string;
  payload: Record<string, unknown>;
  nowUtcMs: number;
}): { headers: Record<string, string>; rawBody: string } {
  const nonce = "nonce1234567";
  const aad = "transaction";
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(params.apiV3Key, "utf8"), Buffer.from(nonce, "utf8"));
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const plaintext = Buffer.from(JSON.stringify(params.payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString("base64");
  const rawBody = JSON.stringify({
    id: "evt_core_test_1",
    event_type: params.eventType,
    resource: {
      algorithm: "AEAD_AES_256_GCM",
      ciphertext,
      nonce,
      associated_data: aad,
    },
  });
  const ts = String(Math.floor(params.nowUtcMs / 1000));
  const hdrNonce = "hdr_nonce_core";
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${ts}\n${hdrNonce}\n${rawBody}\n`, "utf8");
  signer.end();
  return {
    headers: {
      "Wechatpay-Timestamp": ts,
      "Wechatpay-Nonce": hdrNonce,
      "Wechatpay-Signature": signer.sign(params.platformPrivateKeyPem, "base64"),
    },
    rawBody,
  };
}

test("P0-1: auth.login, weaver.setAcceptingOrders, admin.promoteWeaverPool sanitize bankCardEncrypted & idCardHash", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 11, 5, 10, 0, 0);

  const enc = encryptBankCard("6222021234567890123", BANK_SECRET);
  const { user } = await loginOrMergeUser(db, {
    app: "mp-weaver",
    openid: "oid_w_san_1",
    phone: "13800001111",
    nowUtcMs: now,
  });
  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    user._id,
    () => true,
    (u) => ({
      ...u,
      realName: "陈织女",
      idCardHash: "sha256_secret_idcard",
      bankCardEncrypted: enc.encrypted,
      bankCardLast4: enc.last4,
      funnelStage: "approved",
      pool: "mp",
    }),
  );

  // 1) auth.login strips credentials
  const loginRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_san_1", adminJwtSecret: ADMIN_SECRET, nowUtcMs: now },
    "auth.login",
    {},
  );
  assert.equal(loginRes.ok, true);
  if (loginRes.ok) {
    const u = (loginRes.data as any).user;
    assert.equal(u.bankCardEncrypted, undefined);
    assert.equal(u.idCardHash, undefined);
    assert.equal(u.hasBankCard, true);
    assert.equal(u.bankCardMasked, "**** **** **** 0123");
  }

  // 2) weaver.setAcceptingOrders strips credentials
  const accRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_san_1", adminJwtSecret: ADMIN_SECRET, nowUtcMs: now },
    "weaver.setAcceptingOrders",
    { acceptingOrders: true },
  );
  assert.equal(accRes.ok, true);
  if (accRes.ok) {
    const u = accRes.data as any;
    assert.equal(u.bankCardEncrypted, undefined);
    assert.equal(u.idCardHash, undefined);
    assert.equal(u.acceptingOrders, true);
  }

  // 3) admin.promoteWeaverPool strips credentials
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: now + HOUR_MS }, ADMIN_SECRET);
  const promRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: ADMIN_SECRET, adminToken, nowUtcMs: now },
    "admin.promoteWeaverPool",
    { userId: user._id, pool: "live" },
  );
  assert.equal(promRes.ok, true);
  if (promRes.ok) {
    const u = promRes.data as any;
    assert.equal(u.bankCardEncrypted, undefined);
    assert.equal(u.idCardHash, undefined);
    assert.equal(u.pool, "live");
  }
});

test("P0-2: webhook.wxpay ignores REFUND.SUCCESS, rejects amount mismatch & mchid mismatch", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 11, 5, 11, 0, 0);
  const kp = generateRsaKeyPair();
  const apiV3Key = "12345678901234567890123456789012";

  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_wx_chk_1",
    channel: "mp_wechat",
    buyerUserId: "usr_b_1",
    receiverAddrId: "addr_b_1",
    skuCode: "SKU_1",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    status: "unpaid",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert<PaymentDoc>(COLLECTIONS.PAYMENTS, {
    _id: "pay_ord_wx_chk_1",
    orderId: "ord_wx_chk_1",
    buyerUserId: "usr_b_1",
    mchId: "1900000111",
    outTradeNo: "WXTZ_ord_wx_chk_1",
    amountFen: asFen(5800),
    status: "init",
  });

  const ctxBase = {
    db,
    ports,
    invocationSource: "http_gateway" as const,
    adminJwtSecret: ADMIN_SECRET,
    webhookSecrets: { wxpayPlatformPublicKeyPem: kp.publicKey, wxpayApiV3Key: apiV3Key },
    nowUtcMs: now,
  };

  // 1) Signed REFUND.SUCCESS notification MUST NOT mark order as paid
  const refundHook = makeSignedWxPayEvent({
    platformPrivateKeyPem: kp.privateKey,
    apiV3Key,
    eventType: "REFUND.SUCCESS",
    payload: {
      out_trade_no: "WXTZ_ord_wx_chk_1",
      transaction_id: "420000111",
      refund_status: "SUCCESS",
      mchid: "1900000111",
    },
    nowUtcMs: now,
  });
  const refRes = await dispatchCloudAction(ctxBase, "webhook.wxpay", refundHook);
  assert.equal(refRes.ok, true);
  if (refRes.ok) assert.equal((refRes.data as any).ignoredEventType, "REFUND.SUCCESS");
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_wx_chk_1"))?.status, "unpaid");

  // 2) Amount mismatch (1 Fen vs 5800 Fen) MUST be rejected
  const badAmtHook = makeSignedWxPayEvent({
    platformPrivateKeyPem: kp.privateKey,
    apiV3Key,
    eventType: "TRANSACTION.SUCCESS",
    payload: {
      out_trade_no: "WXTZ_ord_wx_chk_1",
      transaction_id: "420000222",
      trade_state: "SUCCESS",
      mchid: "1900000111",
      amount: { total: 1 },
    },
    nowUtcMs: now,
  });
  const badAmtRes = await dispatchCloudAction(ctxBase, "webhook.wxpay", badAmtHook);
  assert.equal(badAmtRes.ok, false);
  if (!badAmtRes.ok) assert.equal(badAmtRes.code, ERROR_CODES.FORBIDDEN);

  // 3) Merchant mismatch MUST be rejected
  const badMchHook = makeSignedWxPayEvent({
    platformPrivateKeyPem: kp.privateKey,
    apiV3Key,
    eventType: "TRANSACTION.SUCCESS",
    payload: {
      out_trade_no: "WXTZ_ord_wx_chk_1",
      transaction_id: "420000333",
      trade_state: "SUCCESS",
      mchid: "1900000999",
      amount: { total: 5800 },
    },
    nowUtcMs: now,
  });
  const badMchRes = await dispatchCloudAction(ctxBase, "webhook.wxpay", badMchHook);
  assert.equal(badMchRes.ok, false);
  if (!badMchRes.ok) assert.equal(badMchRes.code, ERROR_CODES.FORBIDDEN);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_wx_chk_1"))?.status, "unpaid");
});

test("P0-3: WeChat stable_token force-refresh coalesces concurrent 40001 retries to a single force_refresh call", async () => {
  let tokenFetchCount = 0;
  let forceRefreshCount = 0;

  const wxPorts = createWeChatOpenApiPorts(
    {
      weaver: { appId: "wx_w_herd", appSecret: "sec_w_herd" },
      baseUrl: "https://api.weixin.qq.com",
    },
    {
      nowUtcMs: () => 1_765_000_000_000,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (url.includes("/cgi-bin/stable_token")) {
          tokenFetchCount++;
          if (body.force_refresh === true) {
            forceRefreshCount++;
            // Simulate network delay so concurrent 40001 retries overlap
            await new Promise((r) => setTimeout(r, 25));
            return new Response(JSON.stringify({ access_token: "tok_fresh_2", expires_in: 7200 }), { status: 200 });
          }
          return new Response(JSON.stringify({ access_token: "tok_stale_1", expires_in: 7200 }), { status: 200 });
        }
        if (url.includes("access_token=tok_stale_1")) {
          return new Response(JSON.stringify({ errcode: 40001, errmsg: "invalid credential" }), { status: 200 });
        }
        return new Response(JSON.stringify({ errcode: 0, result: { suggest: "pass" } }), { status: 200 });
      }) as typeof fetch,
    },
  );

  // Prime cache with tok_stale_1
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      wxPorts.contentSec.checkTextSafe({
        app: "mp-weaver",
        openid: `oid_${i}`,
        content: `hello ${i}`,
      }),
    ),
  );
  assert.equal(results.every((r) => r.pass), true);
  assert.equal(tokenFetchCount, 2, "Should fetch initial token once + force-refresh exactly once");
  assert.equal(forceRefreshCount, 1, "10 concurrent 40001 errors MUST coalesce into 1 force_refresh call");
});

test("P0-4: WeChat, WxPay, and Kuaidi100 adapters abort stalled response.text() within timeoutMs", async () => {
  const makeHangingBodyFetch = (): typeof fetch =>
    (async (_input: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal;
      return {
        ok: true,
        status: 200,
        text: () =>
          new Promise<string>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(new Error("aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(new Error("body timeout aborted")), { once: true });
          }),
      } as unknown as Response;
    }) as typeof fetch;

  const wxPorts = createWeChatOpenApiPorts(
    { weaver: { appId: "wx_to", appSecret: "sec_to" }, timeoutMs: 40 },
    { fetchImpl: makeHangingBodyFetch() },
  );
  await assert.rejects(
    () => wxPorts.contentSec.checkTextSafe({ app: "mp-weaver", openid: "oid_1", content: "hi" }),
    (err: any) => err?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
  );

  const kdPort = createKuaidi100LogisticsPort(
    {
      key: "k",
      secret: "s",
      callbackUrl: "https://example.com/hook",
      webhookSalt: "salt",
      timeoutMs: 40,
    },
    { fetchImpl: makeHangingBodyFetch() },
  );
  await assert.rejects(
    () => kdPort.cancelPickup("task_1", "timeout test"),
    (err: any) => err?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
  );

  const kp = generateRsaKeyPair();
  const wxPayPort = createWxPayV3PaymentPort(
    {
      mchId: "1600000001",
      appId: "wx_b",
      serialNo: "SER1",
      privateKeyPem: kp.privateKey,
      notifyUrl: "https://example.com/webhook/wxpay",
      timeoutMs: 40,
    },
    { fetchImpl: makeHangingBodyFetch() },
  );
  await assert.rejects(
    () =>
      wxPayPort.createJsapiPrepay({
        mchId: "1600000001",
        outTradeNo: "WXTZ_to_1",
        buyerOpenid: "oid_b",
        amountFen: asFen(100),
        description: "timeout test",
      }),
    (err: any) => err?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
  );
});

test("P0-5 & P1-3: WxCloudDbAdapter strips undefined keys, handles remove not-found, supports orderBy/limit & >200 $in chunking", async () => {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const recordedPayloads: Record<string, unknown>[] = [];
  const recordedWhereCalls: Record<string, unknown>[] = [];
  const getCol = (name: string) => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };
  const mockDb: WxCloudDatabase = {
    collection(name: string): WxCloudCollection {
      const col = getCol(name);
      return {
        doc(id: string) {
          return {
            async get() {
              const found = col.get(id);
              return found ? { data: structuredClone(found) } : {};
            },
            async set({ data }) {
              recordedPayloads.push(data);
              col.set(id, structuredClone(data));
            },
            async remove() {
              if (!col.has(id)) throw new Error("DOCUMENT_NOT_EXIST");
              col.delete(id);
              return { stats: { removed: 1 } };
            },
          };
        },
        async add({ data }) {
          recordedPayloads.push(data);
          const id = String(data._id ?? "");
          if (col.has(id)) throw new Error("duplicate key -502001");
          const copy = structuredClone(data);
          delete copy._id;
          col.set(id, copy);
        },
        where(query) {
          recordedWhereCalls.push(query);
          return {
            limit(n: number) {
              return {
                async get() {
                  const arr: unknown[] = [];
                  for (const [id, doc] of col.entries()) {
                    if (arr.length >= n) break;
                    arr.push({ ...structuredClone(doc), _id: id });
                  }
                  return { data: arr };
                },
              };
            },
          };
        },
      };
    },
    async runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> {
      return fn(mockDb);
    },
  };

  const adapter = new WxCloudDbAdapter(mockDb, false, "wx");

  // 1) Undefined properties MUST be stripped on insert & put
  await adapter.insert<UserDoc>(COLLECTIONS.USERS, {
    _id: "usr_clean_1",
    phone: "13800002222",
    unionid: undefined,
    nickname: undefined,
    roles: ["weaver"],
    tags: [],
    verifyLevel: "phone",
    funnelStage: "none",
    acceptingOrders: false,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin: 0,
    speedFactor: 1,
    stockQuota: {},
    creditScore: 100,
    consecutiveTimeouts: 0,
    createdAt: 1,
    updatedAt: 1,
  });
  assert.equal("unionid" in recordedPayloads[0]!, false);
  assert.equal("nickname" in recordedPayloads[0]!, false);

  // 2) remove() on non-existent doc returns false instead of throwing
  assert.equal(await adapter.remove(COLLECTIONS.USERS, "usr_nonexistent"), false);

  // 3) >200 `$in` array auto-chunks and orderBy + limit works
  for (let i = 0; i < 230; i++) {
    await adapter.insert(COLLECTIONS.CONFIG, { _id: `cfg_${i}`, value: { i }, updatedAt: i });
  }
  recordedWhereCalls.length = 0;
  const ids230 = Array.from({ length: 230 }, (_, i) => `cfg_${i}`);
  const top5 = await adapter.findWhere<{ _id: string; updatedAt: number }>(
    COLLECTIONS.CONFIG,
    { _id: { $in: ids230 } },
    undefined,
    { orderBy: { field: "updatedAt", direction: "desc" }, limit: 5 },
  );
  assert.equal(recordedWhereCalls.length, 2, "230 `$in` values should chunk into 2 CloudBase queries (200 + 30)");
  assert.deepEqual(
    top5.map((d) => d._id),
    ["cfg_229", "cfg_228", "cfg_227", "cfg_226", "cfg_225"],
  );

  // 4) Duplicate >200-element `$in` array deduplicating to <=200 MUST pass deduplicated array (<=200) to cmd.in(...)
  const cmdInSizes: number[] = [];
  const mockDbWithCmd: WxCloudDatabase = {
    ...mockDb,
    command: {
      in(values) {
        cmdInSizes.push(values.length);
        return { $in: values };
      },
      gt: () => ({}),
      gte: () => ({}),
      lt: () => ({}),
      lte: () => ({}),
    },
  };
  const cmdAdapter = new WxCloudDbAdapter(mockDbWithCmd, false, "wx");
  const dupIds = Array.from({ length: 350 }, (_, i) => `cfg_${i % 50}`); // 350 raw elements, 50 unique
  const dedupedRes = await cmdAdapter.findWhere<{ _id: string; updatedAt: number }>(COLLECTIONS.CONFIG, {
    _id: { $in: dupIds },
  });
  assert.equal(dedupedRes.length, 50);
  assert.deepEqual(cmdInSizes, [50], "cmd.in() must receive deduplicated <=200 array, never raw 350 elements");

  // And 450 raw elements with 260 unique values chunks into [200, 60]
  cmdInSizes.length = 0;
  const dupOverflowIds = [
    ...Array.from({ length: 260 }, (_, i) => `cfg_${i}`),
    ...Array.from({ length: 190 }, (_, i) => `cfg_${i % 50}`),
  ];
  const overflowRes = await cmdAdapter.findWhere<{ _id: string; updatedAt: number }>(COLLECTIONS.CONFIG, {
    _id: { $in: dupOverflowIds },
  });
  assert.equal(overflowRes.length, 230); // cfg_0..cfg_229 exist
  assert.deepEqual(cmdInSizes, [200, 60], "All cmd.in() calls must stay <= CLOUD_IN_CHUNK_LIMIT (200)");
});

test("P0-6, P0-7, P0-8: auth concurrent insert recovery, stockLock partial reservation & oldestCreatedAt, queue CAS guard", async () => {
  const db = new InMemoryDb();
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);

  // P0-6: simulate unique-index insert collision returning { inserted: false } -> returns canonical user
  const first = await loginOrMergeUser(db, {
    app: "mp-weaver",
    openid: "oid_race_1",
    phone: "13900001234",
    nowUtcMs: now,
  });
  let findCount = 0;
  const racingDb: DbAdapter = {
    get: (c, id) => db.get(c, id),
    find: (c, p) => db.find(c, p),
    findWhere: async (c, f, r, o) => {
      findCount++;
      // First two lookups (byOpenid, byPhone) pretend empty to simulate concurrent signup
      if (findCount <= 2) return [];
      return db.findWhere(c, f, r, o);
    },
    insert: async () => ({ inserted: false }),
    put: (c, d) => db.put(c, d),
    atomicUpdate: (c, id, g, m) => db.atomicUpdate(c, id, g, m),
    remove: (c, id) => db.remove(c, id),
    transaction: (fn) => db.transaction(fn),
  };
  const second = await loginOrMergeUser(racingDb, {
    app: "mp-weaver",
    openid: "oid_race_1",
    phone: "13900001234",
    nowUtcMs: now + 10,
  });
  assert.equal(second.created, false);
  assert.equal(second.user._id, first.user._id, "Must return persisted canonical user on unique collision");

  // P0-7: stockLock qty-aligned items, oldestCreatedAt refresh, partial reservation consume, commitPaidStockReservation false
  const pkgCancel: OrderPackageDoc = {
    _id: "pkg_cancel_stk",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_c1"],
    externalOrderIds: [],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "SKU_STK",
        qty: 2,
        standardMin: 60,
        yarnBomSnapshot: [],
        materialCostFen: asFen(500),
        craftFeeFen: asFen(2000),
        yarnPoolAccrualFen: asFen(600),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: 120,
    status: "cancelled_made",
    assignedWeaverId: "usr_w_stk",
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: now,
    version: 1,
    updatedAt: now,
  };
  await registerCancelledPackageToWeaverStock(db, pkgCancel, now);
  const stk1 = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_stk", "SKU_STK"));
  assert.equal(stk1?.availableQty, 2);
  assert.equal(stk1?.items.length, 2);

  // Reserve 1 unit for ord_r1, then consume 2 units (1 reserved + 1 available) -> no leaked reservedQty!
  await reserveReadyStock(db, { weaverId: "usr_w_stk", skuCode: "SKU_STK", orderId: "ord_r1", qty: 1, nowUtcMs: now });
  const badCommit = await commitPaidStockReservation(db, {
    orderId: "ord_nonexistent_res",
    packageId: "pkg_x",
    stockDocId: stk1!._id,
    nowUtcMs: now,
  });
  assert.equal(badCommit, undefined, "commitPaidStockReservation must return undefined when CAS guard fails");

  const cons = await consumeReadyStockForAcceptedOffer(db, {
    weaverId: "usr_w_stk",
    skuCode: "SKU_STK",
    qty: 2,
    orderIds: ["ord_r1"],
    packageId: "pkg_use_2",
    nowUtcMs: now + 1000,
  });
  assert.equal(cons.consumed, true);
  const stkAfter = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stk1!._id);
  assert.equal(stkAfter?.availableQty, 0);
  assert.equal(stkAfter?.reservedQty, 0);
  assert.equal(stkAfter?.reservations.length, 0);

  // Refill 10 days later resets oldestCreatedAt from stale day 0 to day 10
  const tenDaysLater = now + 10 * DAY_MS;
  await registerCancelledPackageToWeaverStock(db, pkgCancel, tenDaysLater);
  const stkRefilled = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stk1!._id);
  assert.equal(stkRefilled?.oldestCreatedAt, tenDaysLater);

  // P0-8: compactWeaverQueue deterministic tie-breaker by acceptedAt + _id
  const makePkg = (id: string, queueSeq: number, acceptedAt: number): OrderPackageDoc => ({
    ...pkgCancel,
    _id: id,
    status: "making",
    assignedWeaverId: "usr_w_q",
    queueSeq,
    acceptedAt,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_q_b", 2, now + 200));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_q_a", 2, now + 100));
  await compactWeaverQueue(db, "usr_w_q", now + 500);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_q_a"))?.queueSeq, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_q_b"))?.queueSeq, 2);
});

test("P0-9, P0-10, P0-13: GCM 16-byte tag enforcement, async scrypt, short provinces, math & boundary guards", async () => {
  // P0-9: truncated GCM auth tag rejected
  const enc = encryptBankCard("6222021234567890123", BANK_SECRET);
  const parts = enc.encrypted.slice("enc:v1:".length).split(":");
  const shortTagB64 = Buffer.from(parts[1]!, "base64").subarray(0, 4).toString("base64");
  const forged = `enc:v1:${parts[0]}:${shortTagB64}:${parts[2]}`;
  assert.throws(() => decryptBankCard(forged, BANK_SECRET), (err: any) => err?.code === ERROR_CODES.FORBIDDEN);

  // Async scrypt verification matches hashReviewerPassword
  const hash = hashReviewerPassword("ReviewPass#2026");
  assert.equal(verifyReviewerPassword("ReviewPass#2026", hash), true);
  assert.equal(await verifyReviewerPasswordAsync("ReviewPass#2026", hash), true);
  assert.equal(await verifyReviewerPasswordAsync("WrongPass", hash), false);

  // Whitespace-only JWT secret rejected
  assert.throws(() => verifyAdminJwt("a.b.c", "                ", Date.now()), /at least 16 chars/);

  // P0-10: short province names route to correct region
  assert.equal(inferRegionFromProvince("四川"), "sw_ygc");
  assert.equal(inferRegionFromProvince("山东"), "north");
  assert.equal(inferRegionFromProvince("内蒙古"), "north");
  assert.equal(inferRegionFromProvince("新疆"), "nw");
  assert.equal(inferRegionFromProvince("陕西"), "nw");
  assert.equal(inferRegionFromProvince("黑龙江"), "north");
  assert.equal(inferRegionFromProvince("广东"), "south_central");

  // Shared math guards
  assert.equal(mulFen(asFen(2800), 3), asFen(8400));
  assert.throws(() => mulFen(asFen(2800), 1.5), (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(() => formatYuan(Number.NaN as any), (err: any) => err?.code === ERROR_CODES.INVALID_AMOUNT);
  assert.throws(() => addAwakeHoursCst(Date.now(), Number.POSITIVE_INFINITY), (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(
    () =>
      calculateBomMaterialCost(
        [{ yarnCode: "Y1", netWeightG: 20 }],
        { Y1: { unitWeightG: 50, unitCostFen: -100 as any } },
      ),
    (err: any) => err?.code === ERROR_CODES.INVALID_AMOUNT,
  );
  assert.throws(
    () =>
      composeModularPatternAndBom(
        [
          {
            module: {
              _id: "m1",
              name: "A",
              category: "body",
              standardMin: 30,
              yarnBom: [{ yarnCode: "Y1", netWeightG: 20 }],
              extraAccessoryCostFen: ZERO_FEN,
              steps: [{ rowNo: 1, text: "R1" }],
              authorUserId: "u1",
              status: "approved",
              updatedAt: 1,
            },
          },
          {
            module: {
              _id: "m2",
              name: "B",
              category: "head",
              standardMin: 30,
              yarnBom: [{ yarnCode: "Y1", netWeightG: -5 }],
              extraAccessoryCostFen: ZERO_FEN,
              steps: [{ rowNo: 1, text: "R1" }],
              authorUserId: "u1",
              status: "approved",
              updatedAt: 1,
            },
          },
        ],
        { Y1: { unitWeightG: 50, unitCostFen: asFen(500) } },
      ),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // computeSafeLiveStockPlan resilient to NaN shareWeight
  const plan = computeSafeLiveStockPlan(
    [
      {
        userId: "w1",
        acceptingOrders: true,
        restDays: [],
        dailyCapacityMin: 240,
        speedFactor: 1,
        backlogMin: 0,
      },
    ],
    [
      { style: { skuCode: "A", standardMin: 60 }, shareWeight: 100, availableReadyStock: 0 },
      { style: { skuCode: "B", standardMin: 60 }, shareWeight: Number.NaN, availableReadyStock: 2 },
    ],
    { nowUtcMs: Date.UTC(2026, 11, 5, 10, 0, 0), horizonDays: 3 },
  );
  assert.ok(plan.A!.craftCapacity > 0);
  assert.equal(plan.B!.totalSafeQty, 2);
});

test("P0-11, P0-12, P0-13e, P0-13: weaver.dashboard exact pendingConfirmFen + trialRejected, signed pattern URLs, router guards", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 11, 5, 13, 0, 0);

  const { user: weaver } = await loginOrMergeUser(db, {
    app: "mp-weaver",
    openid: "oid_w_dash",
    phone: "13811112222",
    nowUtcMs: now,
  });
  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    weaver._id,
    () => true,
    (u) => ({ ...u, funnelStage: "approved", weaverNo: "ZJ26101", pool: "live" }),
  );

  // Seed 15 signed packages (>12 slice) + 5 newer settled packages -> pendingConfirmFen MUST sum all 15 (15 * 1000 = 15000)
  for (let i = 0; i < 15; i++) {
    await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      _id: `pkg_signed_${i}`,
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: [`ord_s_${i}`],
      externalOrderIds: [],
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [
        {
          skuCode: "SKU_1",
          qty: 1,
          standardMin: 60,
          yarnBomSnapshot: [],
          materialCostFen: asFen(400),
          craftFeeFen: asFen(1000),
          yarnPoolAccrualFen: asFen(500),
          weaverShipShareFen: asFen(300),
          saleType: "made_to_order",
        },
      ],
      totalMin: 60,
      status: "signed",
      assignedWeaverId: weaver._id,
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "skip",
      dispatchableAt: now,
      signedAt: now - (20 - i) * 1000,
      updatedAt: now - (20 - i) * 1000,
      version: 1,
    });
  }
  for (let i = 0; i < 5; i++) {
    await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      _id: `pkg_settled_${i}`,
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: [`ord_st_${i}`],
      externalOrderIds: [],
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [
        {
          skuCode: "SKU_1",
          qty: 1,
          standardMin: 60,
          yarnBomSnapshot: [],
          materialCostFen: asFen(400),
          craftFeeFen: asFen(1000),
          yarnPoolAccrualFen: asFen(500),
          weaverShipShareFen: asFen(300),
          saleType: "made_to_order",
        },
      ],
      totalMin: 60,
      status: "settled",
      assignedWeaverId: weaver._id,
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "skip",
      dispatchableAt: now,
      updatedAt: now + (i + 1) * 1000, // Newer than all signed packages!
      version: 1,
    });
  }

  // Seed rejected trial review on funnel
  await db.insert<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: `funnel_${weaver._id}`,
    userId: weaver._id,
    stage: "trial_make",
    regionCheckPassed: true,
    quizAttempts: 1,
    portfolioAttempts: 1,
    trialAttempts: 1,
    trialReviewId: "rev_trial_rej_1",
    sampleAttempts: 0,
    version: 1,
    updatedAt: now,
  });
  await db.insert<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "rev_trial_rej_1",
    scene: "funnel_trial",
    targetId: `funnel_${weaver._id}`,
    weaverId: weaver._id,
    photoFileIds: ["f1", "f2"],
    imageHashes: [],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 1,
    slaDeadlineAt: now + HOUR_MS,
    voteCount: 1,
    status: "rejected",
    verdict: "reject",
    rejectPartTags: ["尺寸超差"],
    rejectReason: "尺寸超差",
    version: 2,
    createdAt: now,
    decidedAt: now,
  });

  const dashRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_dash", adminJwtSecret: ADMIN_SECRET, nowUtcMs: now },
    "weaver.dashboard",
    {},
  );
  assert.equal(dashRes.ok, true);
  if (dashRes.ok) {
    const data = dashRes.data as any;
    assert.equal(data.account.pendingConfirmFen, 15000, "Must sum ALL 15 signed packages, not only top-12 slice");
    assert.equal(data.incomeEntries.length, 12);
    assert.equal(data.funnel.trialReviewStatus, "rejected");
    assert.equal(data.funnel.trialRejected, true);
    assert.equal(data.funnel.trialRejectReason, "尺寸超差");
  }

  // P0-12: weaver.getPatternSignedUrl uses resolveMediaUrls when available
  await db.insert(COLLECTIONS.PATTERNS, {
    _id: "pat_signed_1",
    skuCode: "SKU_1",
    version: 1,
    parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "R1", imageFileId: "cloud://env/pat/r1.png" }] }],
    authorUserId: "usr_admin",
    status: "approved",
    updatedAt: now,
  });
  await db.insert(COLLECTIONS.STYLES, {
    _id: "SKU_1",
    name: "测试款",
    riskClass: "core",
    standardMin: 60,
    patternId: "pat_signed_1",
    yarnBom: [],
    wasteRateBp: 0,
    extraAccessoryCostFen: ZERO_FEN,
    materialCostFen: asFen(400),
    yarnPoolAccrualFen: asFen(500),
    craftFeeFen: asFen(1000),
    weaverShipShareFen: asFen(300),
    ownerType: "platform",
    qcOwner: "reviewer_or_admin",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  });
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_making_head",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_m1"],
    externalOrderIds: [],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "SKU_1",
        qty: 1,
        standardMin: 60,
        yarnBomSnapshot: [],
        materialCostFen: asFen(400),
        craftFeeFen: asFen(1000),
        yarnPoolAccrualFen: asFen(500),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: 60,
    status: "making",
    assignedWeaverId: weaver._id,
    queueSeq: 1,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: now,
    version: 1,
    updatedAt: now,
  });
  const patRes = await dispatchCloudAction(
    {
      db,
      ports,
      app: "mp-weaver",
      openid: "oid_w_dash",
      adminJwtSecret: ADMIN_SECRET,
      resolveMediaUrls: async (ids) => Object.fromEntries(ids.map((id) => [id, `https://cdn.cloudbase.real/${encodeURIComponent(id)}`])),
      nowUtcMs: now,
    },
    "weaver.getPatternSignedUrl",
    { packageId: "pkg_making_head" },
  );
  assert.equal(patRes.ok, true);
  if (patRes.ok) {
    assert.match((patRes.data as any).signedUrls["cloud://env/pat/r1.png"], /^https:\/\/cdn\.cloudbase\.real\//);
  }

  // P0-13: router boundary validation guards
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: now + HOUR_MS }, ADMIN_SECRET);
  const injTickets = await dispatchCloudAction(
    { db, ports, adminJwtSecret: ADMIN_SECRET, adminToken, nowUtcMs: now },
    "admin.listTickets",
    { status: { $in: ["open"] } },
  );
  assert.equal(injTickets.ok, false);
  if (!injTickets.ok) assert.equal(injTickets.code, ERROR_CODES.VALIDATION_ERROR);

  const badRows = await dispatchCloudAction(
    { db, ports, adminJwtSecret: ADMIN_SECRET, adminToken, nowUtcMs: now },
    "admin.importDouyinLogistics",
    { rows: "not-an-array" },
  );
  assert.equal(badRows.ok, false);
  if (!badRows.ok) assert.equal(badRows.code, ERROR_CODES.VALIDATION_ERROR);

  const tooManyPhotos = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_dash", adminJwtSecret: ADMIN_SECRET, nowUtcMs: now },
    "weaver.submitTicket",
    { content: "反馈", photoFileIds: Array.from({ length: 12 }, (_, i) => `f_${i}`) },
  );
  assert.equal(tooManyPhotos.ok, false);
  if (!tooManyPhotos.ok) assert.equal(tooManyPhotos.code, ERROR_CODES.VALIDATION_ERROR);

  // Cross-type address overwrite blocked
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
    _id: "addr_shared_1",
    ownerUserId: weaver._id,
    type: "buyer_recv",
    contactName: "原买家",
    contactPhone: "13811112222",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路 1 号",
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });
  const crossAddr = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_dash", adminJwtSecret: ADMIN_SECRET, nowUtcMs: now },
    "weaver.saveAddress",
    {
      addressId: "addr_shared_1",
      contactName: "改织女",
      contactPhone: "13811112222",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路 2 号",
    },
  );
  assert.equal(crossAddr.ok, false);
  if (!crossAddr.ok) assert.equal(crossAddr.code, ERROR_CODES.FORBIDDEN);
});

test("P0-14 & P1-1/P1-2/P1-3: InMemoryDb OCC conflict guard, getManyByIds/findWhereChunked, single-pass reconcileAllWeaverAccounts & index spec", async () => {
  const idxSummary = validateIndexSpec();
  assert.equal(idxSummary.collectionCount, 30);
  assert.ok(idxSummary.totalIndexes >= 75, `Expected expanded production index coverage, got ${idxSummary.totalIndexes}`);

  const db = new InMemoryDb();
  const now = Date.UTC(2026, 11, 5, 14, 0, 0);

  // InMemoryDb OCC: external mutation of same doc read by in-flight tx MUST abort tx with CAS_CONFLICT
  await db.insert<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId("usr_occ_1"),
    userId: "usr_occ_1",
    yarnPoolBalanceFen: asFen(1000),
    payableBalanceFen: ZERO_FEN,
    depositFen: ZERO_FEN,
    version: 1,
    updatedAt: now,
  });
  let resume!: () => void;
  const txP = db.transaction(async (tx) => {
    const acc = await tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_occ_1"));
    await new Promise<void>((r) => {
      resume = r;
    });
    await tx.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
      ...acc!,
      yarnPoolBalanceFen: asFen(2000),
      version: acc!.version + 1,
    });
  });
  await new Promise((r) => setTimeout(r, 10));
  // Concurrent external write to SAME doc
  await db.atomicUpdate<WeaverAccountDoc>(
    COLLECTIONS.WEAVER_ACCOUNTS,
    weaverAccountId("usr_occ_1"),
    () => true,
    (cur) => ({ ...cur, yarnPoolBalanceFen: asFen(500), version: cur.version + 1 }),
  );
  resume();
  await assert.rejects(() => txP, (err: any) => err?.code === ERROR_CODES.CAS_CONFLICT);
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_occ_1")))?.yarnPoolBalanceFen, asFen(500));

  // Batch helpers getManyByIds & findWhereChunked + single-pass reconcileAllWeaverAccounts
  const weaverIds: string[] = [];
  for (let i = 0; i < 120; i++) {
    const wid = `usr_batch_${i}`;
    weaverIds.push(wid);
    await accrueSettledPackage(db, {
      packageId: `pkg_b_${i}`,
      weaverId: wid,
      craftFeeFen: asFen(1500),
      yarnPoolAccrualFen: asFen(500),
      nowUtcMs: now + i,
    });
  }
  const accIds = weaverIds.map((w) => weaverAccountId(w));
  const fetchedMap = await getManyByIds<WeaverAccountDoc>(db, COLLECTIONS.WEAVER_ACCOUNTS, [...accIds, accIds[0]!], 40);
  assert.equal(fetchedMap.size, 120);

  const chunked = await findWhereChunked<WeaverAccountDoc>(
    db,
    COLLECTIONS.WEAVER_ACCOUNTS,
    "userId",
    weaverIds,
    { payableBalanceFen: { $gt: 0 } },
    35,
  );
  assert.equal(chunked.length, 120);

  // Introduce 1 deliberate drift and verify both reconcileWeaverAccount & reconcileAllWeaverAccounts detect it
  await db.atomicUpdate<WeaverAccountDoc>(
    COLLECTIONS.WEAVER_ACCOUNTS,
    weaverAccountId("usr_batch_42"),
    () => true,
    (cur) => ({ ...cur, payableBalanceFen: asFen(1499) }),
  );
  const single = await reconcileWeaverAccount(db, "usr_batch_42");
  assert.equal(single.ok, false);
  const batch = await reconcileAllWeaverAccounts(db, weaverIds);
  assert.equal(batch.ok, false);
  assert.equal(batch.reconciledWeavers, 120);
  assert.deepEqual(batch.mismatches, ["usr_batch_42"]);

  // Verify admin.overview pushed filters return exact items
  await db.insert<RefundDoc>(COLLECTIONS.REFUNDS, {
    _id: "ref_ret_1",
    orderId: "ord_r1",
    packageId: "pkg_r1",
    channel: "douyin_online",
    trigger: "buyer_return_7d",
    autoApproved: true,
    amountFen: asFen(5000),
    weaverCraftPolicy: "keep_paid",
    status: "succeeded",
    reason: "退货",
    returnStationStatus: "received_at_station",
    version: 1,
    createdAt: now,
  });
  await db.insert<RefundDoc>(COLLECTIONS.REFUNDS, {
    _id: "ref_loss_1",
    orderId: "ord_l1",
    packageId: "pkg_l1",
    channel: "mp_wechat",
    trigger: "logistics_loss",
    autoApproved: true,
    amountFen: asFen(5000),
    weaverCraftPolicy: "keep_paid",
    status: "succeeded",
    reason: "丢件",
    courierClaimStatus: "pending",
    version: 1,
    createdAt: now,
  });
  const ports = createMockExternalPorts();
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: now + HOUR_MS }, ADMIN_SECRET);
  const ov = await dispatchCloudAction(
    { db, ports, adminJwtSecret: ADMIN_SECRET, adminToken, nowUtcMs: now },
    "admin.overview",
    {},
  );
  assert.equal(ov.ok, true);
  if (ov.ok) {
    assert.equal((ov.data as any).returnStationItems.length, 1);
    assert.equal((ov.data as any).pendingCourierClaims.length, 1);
  }
});
