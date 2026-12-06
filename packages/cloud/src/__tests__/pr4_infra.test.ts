import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  COLLECTIONS,
  DAY_MS,
  ZERO_FEN,
  asFen,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  computeKuaidi100Signature,
  createCloudMainHandler,
  createMockExternalPorts,
  dispatchCloudAction,
  matchesDbFilter,
  paymentId,
  shipmentId,
  signAdminJwt,
  type CloudBaseSdkLike,
  type DbFilter,
  type TcbCloudCollection,
  type TcbCloudDatabase,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";
import { validateIndexSpec } from "../../../../scripts/ensure-indexes.mjs";
import { buildCloudArtifact } from "../../../../scripts/build-cloud.mjs";

const SECRET = "wxtz-pr4-indexed-and-webhook-secret-2026";

test("PR-4 Indexed WxCloudDbAdapter eliminates where({}) full scans and scans <10 docs out of 5,000 orderPackages", async () => {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const byAssigneeIndex = new Map<string, Set<string>>();
  let emptyWhereCount = 0;
  let orderPkgDocsScanned = 0;

  const getCol = (name: string) => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };

  // Seed 5,000 orderPackages across 500 weavers; target weaver usr_w_target owns only 3 active packages
  const pkgCol = getCol(COLLECTIONS.ORDER_PACKAGES);
  const targetId = "usr_w_target";
  for (let i = 0; i < 5000; i++) {
    const id = `pkg_perf_${i}`;
    const isTarget = i < 3;
    const weaverId = isTarget ? targetId : `usr_w_other_${i % 500}`;
    const status = isTarget ? "making" : i % 2 === 0 ? "settled" : "making";
    pkgCol.set(id, {
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: [`ord_${i}`],
      externalOrderIds: [],
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: [],
      totalMin: 90,
      status,
      assignedWeaverId: weaverId,
      queueSeq: isTarget ? i + 1 : 1,
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "required",
      dispatchableAt: 1000,
      version: 1,
      updatedAt: 1000,
    });
    let set = byAssigneeIndex.get(weaverId);
    if (!set) {
      set = new Set();
      byAssigneeIndex.set(weaverId, set);
    }
    set.add(id);
  }

  getCol(COLLECTIONS.USERS).set(targetId, {
    weaverOpenid: "oid_w_target",
    phone: "13800009999",
    roles: ["weaver"],
    tags: [],
    verifyLevel: "phone",
    weaverNo: "WV-JZH-999",
    pool: "mp",
    funnelStage: "approved",
    acceptingOrders: true,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin: 300,
    speedFactor: 1.0,
    stockQuota: {},
    creditScore: 120,
    consecutiveTimeouts: 0,
    createdAt: 1000,
    updatedAt: 1000,
  });

  const mockIndexedCloudDb: WxCloudDatabase = {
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
              col.set(id, structuredClone(data));
            },
            async remove() {
              const existed = col.delete(id);
              return { stats: { removed: existed ? 1 : 0 } };
            },
          };
        },
        async add({ data }) {
          const id = String(data._id ?? "");
          if (col.has(id)) throw new Error("-502001 duplicate key");
          const copy = structuredClone(data);
          delete copy._id;
          col.set(id, copy);
        },
        where(query: Record<string, unknown>) {
          if (Object.keys(query).length === 0) {
            emptyWhereCount++;
          }
          const runQuery = (offset: number, maxN: number) => {
            const matched: unknown[] = [];
            // Simulate MongoDB index seek on assignedWeaverId when provided in query
            const candidateIds: Iterable<string> =
              name === COLLECTIONS.ORDER_PACKAGES && typeof query.assignedWeaverId === "string"
                ? (byAssigneeIndex.get(query.assignedWeaverId) ?? [])
                : col.keys();

            let skipped = 0;
            for (const id of candidateIds) {
              const raw = col.get(id);
              if (!raw) continue;
              if (name === COLLECTIONS.ORDER_PACKAGES) orderPkgDocsScanned++;
              const fullDoc = { ...structuredClone(raw), _id: id };
              if (!matchesDbFilter(fullDoc, query as DbFilter)) continue;
              if (skipped < offset) {
                skipped++;
                continue;
              }
              matched.push(fullDoc);
              if (matched.length >= maxN) break;
            }
            return matched;
          };
          return {
            skip(offset: number) {
              return {
                limit(n: number) {
                  return {
                    async get() {
                      return { data: runQuery(offset, n) };
                    },
                  };
                },
              };
            },
            limit(n: number) {
              return {
                async get() {
                  return { data: runQuery(0, n) };
                },
              };
            },
          };
        },
      };
    },
    async runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> {
      return fn(mockIndexedCloudDb);
    },
  };

  const adapter = new WxCloudDbAdapter(mockIndexedCloudDb);
  const ports = createMockExternalPorts();
  const now = 1_765_000_000_000;

  const dash = await dispatchCloudAction(
    { db: adapter, ports, app: "mp-weaver", openid: "oid_w_target", adminJwtSecret: SECRET, nowUtcMs: now },
    "weaver.dashboard",
    {},
  );
  assert.equal(dash.ok, true);
  assert.equal((dash as any).data.packages.length, 3);
  assert.equal(emptyWhereCount, 0, "Hot routes must never issue an unindexed where({}) query");
  assert.ok(
    orderPkgDocsScanned < 10,
    `Expected < 10 orderPackages scanned via index, got ${orderPkgDocsScanned}`,
  );

  // Also verify buyer.listCatalog and admin.overview trigger zero empty where({})
  const cat = await dispatchCloudAction(
    { db: adapter, ports, app: "mp-buyer", openid: "oid_b_any", adminJwtSecret: SECRET, nowUtcMs: now },
    "buyer.listCatalog",
    {},
  );
  assert.equal(cat.ok, true);
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: now + DAY_MS }, SECRET);
  const ov = await dispatchCloudAction(
    { db: adapter, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now },
    "admin.overview",
    {},
  );
  assert.equal(ov.ok, true);
  assert.equal(emptyWhereCount, 0);
});

test("PR-4 Webhook verifiers enforce RSA-SHA256 + AES-256-GCM on WeChat Pay v3 and MD5 on Kuaidi100", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = 1_765_000_000_000;

  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const apiV3Key = "0123456789abcdef0123456789abcdef"; // exact 32 bytes
  const kd100Salt = "wxtz-kd100-webhook-salt-2026";

  // Seed style + unpaid order for WeChat Pay v3 encrypted callback
  await db.insert<StyleDoc>(COLLECTIONS.STYLES, {
    _id: "TZ-SASA-01",
    name: "天真宝宝",
    riskClass: "core",
    standardMin: 90,
    patternId: "pat_1",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    wasteRateBp: 1000,
    extraAccessoryCostFen: ZERO_FEN,
    materialCostFen: asFen(176),
    yarnPoolAccrualFen: asFen(510),
    craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300),
    ownerType: "platform",
    qcOwner: "reviewer_or_admin",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  });
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_wxv3_1",
    channel: "mp_wechat",
    buyerUserId: "usr_b_1",
    skuCode: "TZ-SASA-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    paymentId: paymentId("ord_wxv3_1"),
    status: "unpaid",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert<PaymentDoc>(COLLECTIONS.PAYMENTS, {
    _id: paymentId("ord_wxv3_1"),
    orderId: "ord_wxv3_1",
    buyerUserId: "usr_b_1",
    mchId: "MCH_01",
    outTradeNo: "WXTZ_ord_wxv3_1",
    amountFen: asFen(5800),
    status: "init",
  });

  // Encrypt resource with AES-256-GCM
  const nonceIv = "123456789012";
  const aad = "transaction";
  const plainJson = JSON.stringify({
    out_trade_no: "WXTZ_ord_wxv3_1",
    transaction_id: "420000202611280001",
    trade_state: "SUCCESS",
    amount: { total: 5800 },
  });
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(apiV3Key, "utf8"), Buffer.from(nonceIv, "utf8"));
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plainJson, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const ciphertextB64 = Buffer.concat([encrypted, authTag]).toString("base64");

  const rawBody = JSON.stringify({
    id: "evt_wx_1",
    event_type: "TRANSACTION.SUCCESS",
    resource: {
      algorithm: "AEAD_AES_256_GCM",
      ciphertext: ciphertextB64,
      nonce: nonceIv,
      associated_data: aad,
    },
  });
  const tsStr = String(Math.floor(now / 1000));
  const headerNonce = "nonce_abc_123";
  const signPayload = `${tsStr}\n${headerNonce}\n${rawBody}\n`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signPayload, "utf8");
  signer.end();
  const validSigB64 = signer.sign(privateKey).toString("base64");

  const webhookSecrets = {
    wxpayPlatformPublicKeyPem: publicKey,
    wxpayApiV3Key: apiV3Key,
    kuaidi100Salt: kd100Salt,
  };

  // 1. Forged WeChat Pay signature MUST be rejected with FORBIDDEN
  const badWx = await dispatchCloudAction(
    { db, ports, invocationSource: "http_gateway", adminJwtSecret: SECRET, webhookSecrets, nowUtcMs: now },
    "webhook.wxpay",
    {
      headers: {
        "Wechatpay-Timestamp": tsStr,
        "Wechatpay-Nonce": headerNonce,
        "Wechatpay-Signature": Buffer.from("forged-signature").toString("base64"),
      },
      rawBody,
    },
  );
  assert.equal(badWx.ok, false);
  if (!badWx.ok) assert.equal(badWx.code, "FORBIDDEN");

  // 2. Valid signed & encrypted WeChat Pay v3 notification succeeds and creates orderPackage
  const okWx = await dispatchCloudAction(
    { db, ports, invocationSource: "http_gateway", adminJwtSecret: SECRET, webhookSecrets, nowUtcMs: now },
    "webhook.wxpay",
    {
      headers: {
        "wechatpay-timestamp": tsStr,
        "wechatpay-nonce": headerNonce,
        "wechatpay-signature": validSigB64,
      },
      rawBody,
    },
  );
  assert.equal(okWx.ok, true);
  const pkgId = (okWx as any).data.packageId as string;
  assert.ok(pkgId.startsWith("pkg_"));

  // 3. Kuaidi100 webhook signature verification (forged rejected, valid accepted)
  await db.atomicUpdate<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    pkgId,
    () => true,
    (p) => ({ ...p, status: "ready_to_ship" }),
  );
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId(pkgId),
    packageId: pkgId,
    fulfillMode: "kuaidi100_pickup",
    kuaidi100TaskId: "kd_task_pr4",
    pickupRetryCount: 0,
    status: "pickup_scheduled",
    version: 1,
    updatedAt: now,
  });

  const kdParamRaw = JSON.stringify({
    taskId: "kd_task_pr4",
    state: "picked_up",
    trackingNo: "ZT_PR4_888",
    shippingCostFen: 550,
  });
  const badKd = await dispatchCloudAction(
    { db, ports, invocationSource: "http_gateway", adminJwtSecret: SECRET, webhookSecrets, nowUtcMs: now },
    "webhook.kuaidi100",
    { paramRaw: kdParamRaw, sign: "00000000000000000000000000000000" },
  );
  assert.equal(badKd.ok, false);
  if (!badKd.ok) assert.equal(badKd.code, "FORBIDDEN");

  const validKdSign = computeKuaidi100Signature(kdParamRaw, kd100Salt);
  const okKd = await dispatchCloudAction(
    { db, ports, invocationSource: "http_gateway", adminJwtSecret: SECRET, webhookSecrets, nowUtcMs: now },
    "webhook.kuaidi100",
    { paramRaw: kdParamRaw, sign: validKdSign },
  );
  assert.equal(okKd.ok, true);
  assert.equal((okKd as any).data.packageStatus, "shipped");
});

test("PR-4 30-collection index spec validates 100% and cloud bundle cold-starts <150ms under 1.5MB", () => {
  const idxRes = validateIndexSpec();
  assert.equal(idxRes.ok, true);
  assert.equal(idxRes.collectionCount, 30);
  assert.ok(idxRes.totalIndexes >= 40);

  const bundleRes = buildCloudArtifact();
  assert.equal(bundleRes.ok, true);
  assert.equal(bundleRes.collections, 30);
  assert.ok(bundleRes.totalBytes < 1.5 * 1024 * 1024);
  assert.ok(bundleRes.coldStartMs < 150);
});

test("CloudBase TCB flavor adapter, HTTP Gateway /wxtz-api + admin.login, and cloud:// media URL exchange work end-to-end", async () => {
  // Simulate @cloudbase/node-sdk (tcb flavor): plain add(doc)/set(doc), array doc().get()={data:[doc]}, remove()={deleted:1}
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  const bucket = (name: string) => {
    let b = tables.get(name);
    if (!b) {
      b = new Map();
      tables.set(name, b);
    }
    return b;
  };
  const fakeTcbDb: TcbCloudDatabase = {
    collection(name: string): TcbCloudCollection {
      const b = bucket(name);
      return {
        doc(id: string) {
          return {
            async get() {
              const found = b.get(id);
              if (!found) {
                const err = new Error("Document not found") as Error & { code?: string };
                err.code = "DOCUMENT_NOT_FOUND";
                throw err;
              }
              if (Object.prototype.hasOwnProperty.call(found, "code") && found.code) {
                // Mirror @cloudbase/js-sdk v3 gateway bug: top-level doc.code triggers createCloudbaseError
                const err = new Error("") as Error & { code?: string };
                err.code = String(found.code);
                throw err;
              }
              return { data: [structuredClone(found)] };
            },
            async set(doc: Record<string, unknown>) {
              assert.equal("data" in doc && Object.keys(doc).length === 1, false, "tcb flavor must pass plain doc, not { data }");
              b.set(id, { ...structuredClone(doc), _id: id });
              return { updated: 1 };
            },
            async remove() {
              const existed = b.delete(id);
              return { deleted: existed ? 1 : 0 };
            },
          };
        },
        async add(doc: Record<string, unknown>) {
          const id = String(doc._id || "");
          if (b.has(id)) {
            throw new Error("ERROR: duplicate key value violates unique constraint (23505)");
          }
          b.set(id, structuredClone(doc));
          return { id };
        },
        where(query: Record<string, unknown>) {
          const run = () => [...b.values()].filter((d) => matchesDbFilter(d, query as DbFilter)).map((d) => structuredClone(d));
          return {
            skip(offset: number) {
              return {
                limit(n: number) {
                  return { async get() { return { data: run().slice(offset, offset + n) }; } };
                },
              };
            },
            limit(n: number) {
              return { async get() { return { data: run().slice(0, n) }; } };
            },
          };
        },
      };
    },
    async runTransaction<T>(fn: (tx: TcbCloudDatabase) => Promise<T>): Promise<T> {
      return fn(fakeTcbDb);
    },
  };

  // 1. Direct WxCloudDbAdapter(tcb) CRUD + duplicate 23505 + atomicUpdate + remove
  const tcbAdapter = new WxCloudDbAdapter(fakeTcbDb, false, "tcb");
  const ins1 = await tcbAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_1", value: { a: 1 }, updatedBy: "test", updatedAt: 1 });
  const ins2 = await tcbAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_1", value: { a: 2 }, updatedBy: "test", updatedAt: 2 });
  assert.equal(ins1.inserted, true);
  assert.equal(ins2.inserted, false);
  const got = await tcbAdapter.get<{ _id: string; value: { a: number } }>(COLLECTIONS.CONFIG, "cfg_1");
  assert.equal(got?.value.a, 1);
  const upd = await tcbAdapter.atomicUpdate<{ _id: string; value: { a: number } }>(
    COLLECTIONS.CONFIG,
    "cfg_1",
    (c) => c.value.a === 1,
    (c) => ({ ...c, value: { a: 9 } }),
  );
  assert.equal(upd.updated, true);
  assert.equal(upd.doc?.value.a, 9);
  assert.equal(await tcbAdapter.remove(COLLECTIONS.CONFIG, "cfg_1"), true);
  assert.equal(await tcbAdapter.get(COLLECTIONS.CONFIG, "cfg_1"), null);
  const missingUpd = await tcbAdapter.atomicUpdate<{ _id: string }>(
    COLLECTIONS.CONFIG,
    "cfg_missing",
    () => true,
    (c) => c,
  );
  assert.deepEqual(missingUpd, { updated: false, doc: null });

  // Regression: documents with a top-level `code` field (e.g. BagStickerDoc) survive @cloudbase/node-sdk v4 doc.get/atomicUpdate
  await tcbAdapter.insert(COLLECTIONS.BAG_STICKERS, {
    _id: "stk_BAG-TCB-01",
    code: "BAG-TCB-01",
    weaverId: "usr_w1",
    batchId: "B1",
    status: "unused",
    version: 1,
  });
  const stkGot = await tcbAdapter.get<{ _id: string; code: string; status: string }>(COLLECTIONS.BAG_STICKERS, "stk_BAG-TCB-01");
  assert.equal(stkGot?.code, "BAG-TCB-01");
  const stkWhere = await tcbAdapter.findWhere<{ _id: string; code: string }>(COLLECTIONS.BAG_STICKERS, { code: "BAG-TCB-01" });
  assert.equal(stkWhere.length, 1);
  assert.equal(stkWhere[0]?.code, "BAG-TCB-01");
  const stkUpd = await tcbAdapter.atomicUpdate<{ _id: string; code: string; status: string; version: number }>(
    COLLECTIONS.BAG_STICKERS,
    "stk_BAG-TCB-01",
    (c) => c.status === "unused",
    (c) => ({ ...c, status: "bound", version: c.version + 1 }),
  );
  assert.equal(stkUpd.updated, true);
  assert.equal(stkUpd.doc?.code, "BAG-TCB-01");
  assert.equal(stkUpd.doc?.status, "bound");

  // 2. CloudBase HTTP Gateway: OPTIONS (no duplicate CORS), GET /health, POST /wxtz-api admin.login & Bearer auth
  const ports = createMockExternalPorts();
  const fakeWxCloud: CloudBaseSdkLike = {
    DYNAMIC_CURRENT_ENV: "gengduomi-test",
    init() {},
    database() {
      return fakeTcbDb;
    },
    getWXContext() {
      return {};
    },
    async getTempFileURL({ fileList }) {
      return {
        fileList: fileList.map((fileID) => ({
          fileID,
          tempFileURL: `https://cdn.example.com/${encodeURIComponent(fileID)}`,
        })),
      };
    },
  };
  const main = createCloudMainHandler({
    wxCloud: fakeWxCloud,
    sdkFlavor: "tcb",
    ports,
    adminJwtSecret: SECRET,
    adminPasscode: "WxtzTestPass2026!",
  });

  const optRes = await main({ httpMethod: "OPTIONS", path: "/wxtz-api" });
  assert.equal(optRes.statusCode, 204);
  assert.equal("Access-Control-Allow-Origin" in optRes.headers, false);

  const healthRes = await main({ httpMethod: "GET", path: "/wxtz-api/health" });
  assert.equal(healthRes.statusCode, 200);
  assert.deepEqual(JSON.parse(healthRes.body), { ok: true, service: "wxtz-api" });

  // Wrong passcode fails closed
  const badLogin = await main({
    httpMethod: "POST",
    path: "/wxtz-api",
    body: JSON.stringify({ action: "admin.login", payload: { passcode: "wrong-pass" } }),
  });
  assert.equal(badLogin.statusCode, 200);
  assert.equal(JSON.parse(badLogin.body).ok, false);
  assert.equal(JSON.parse(badLogin.body).code, "FORBIDDEN");

  // Correct passcode issues signed JWT usable via Authorization: Bearer
  const okLogin = await main({
    httpMethod: "POST",
    path: "/wxtz-api",
    body: JSON.stringify({ action: "admin.login", payload: { passcode: "WxtzTestPass2026!" } }),
  });
  const loginJson = JSON.parse(okLogin.body) as { ok: boolean; data: { token: string } };
  assert.equal(loginJson.ok, true);
  assert.ok(loginJson.data.token.split(".").length === 3);

  const overviewRes = await main({
    httpMethod: "POST",
    path: "/wxtz-api",
    headers: { Authorization: `Bearer ${loginJson.data.token}` },
    body: JSON.stringify({ action: "admin.overview", payload: {} }),
  });
  const ovJson = JSON.parse(overviewRes.body) as { ok: boolean; data: { readyToShipCount: number } };
  assert.equal(ovJson.ok, true);
  assert.equal(ovJson.data.readyToShipCount, 0);

  // 3. cloud:// fileID is exchanged to HTTPS tempFileURL before WeChat media_check_async
  const mpMain = createCloudMainHandler({
    wxCloud: {
      ...fakeWxCloud,
      getWXContext() {
        return { OPENID: "oid_w_cloud_url" };
      },
    },
    sdkFlavor: "tcb",
    ports,
    adminJwtSecret: SECRET,
  });
  await tcbAdapter.insert<UserDoc>(COLLECTIONS.USERS, {
    _id: "usr_w_cloud_url",
    weaverOpenid: "oid_w_cloud_url",
    phone: "13800009999",
    roles: ["weaver"],
    tags: [],
    verifyLevel: "phone",
    funnelStage: "apply_entry",
    acceptingOrders: false,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin: 0,
    speedFactor: 1.0,
    stockQuota: {},
    creditScore: 100,
    consecutiveTimeouts: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const step1 = await mpMain({
    action: "weaver.funnelStep1",
    app: "mp-weaver",
    payload: {
      province: "浙江省",
      city: "杭州市",
      quizCorrectCount: 8,
      portfolioPhotoFileIds: [
        "cloud://gengduomi-test/weaver-qc/demo1.jpg",
        "cloud://gengduomi-test/weaver-qc/demo2.jpg",
        "cloud://gengduomi-test/weaver-qc/demo3.jpg",
      ],
    },
  });
  assert.equal(step1.ok, true);
  assert.equal(ports.logs.imageChecks.length, 3);
  assert.ok(ports.logs.imageChecks.every((c) => c.mediaUrl.startsWith("https://cdn.example.com/")));
});
