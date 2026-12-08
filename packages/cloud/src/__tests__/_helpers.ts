import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  ZERO_FEN,
  asFen,
  type AddressDoc,
  type BagStickerDoc,
  type CollectionName,
  type DispatchOfferDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PackageItemSnapshot,
  type PatternDoc,
  type PaymentDoc,
  type PhotoReviewDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc,
  type WeaverStockDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  bagStickerId,
  createMockExternalPorts,
  dispatchCloudAction,
  paymentId,
  recruitFunnelId,
  shipmentId,
  signAdminJwt,
  weaverStockId,
  type ApiResponse,
  type CloudBaseSdkLike,
  type CloudRequestContext,
  type DbAdapter,
  type DbFilter,
  type TcbCloudDatabase,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";

export const TEST_SECRET = "wxtz-test-admin-jwt-secret-key-2026";
export const TEST_BANK_KEY = "wxtz-test-bank-aes256-key-2026-min32";
export const T0 = Date.UTC(2026, 10, 25, 2, 0, 0); // 2026-11-25 10:00:00 CST

export type ExtraCtx = number | Partial<CloudRequestContext>;
const toExtra = (x?: ExtraCtx): Partial<CloudRequestContext> => (typeof x === "number" ? { nowUtcMs: x } : (x ?? {}));

export function createHarness<D extends DbAdapter = InMemoryDb>(opts?: {
  now?: number;
  secret?: string;
  bankKey?: string;
  db?: D;
  ports?: ReturnType<typeof createMockExternalPorts>;
  extra?: Partial<CloudRequestContext>;
}) {
  const db = (opts?.db ?? new InMemoryDb()) as D;
  const ports = opts?.ports ?? createMockExternalPorts();
  const secret = opts?.secret ?? TEST_SECRET;
  const bankKey = opts?.bankKey ?? TEST_BANK_KEY;
  const now = opts?.now ?? T0;
  const adminToken = signAdminJwt({ sub: "usr_admin_test", role: "admin", exp: now + 30 * DAY_MS }, secret);

  const call = (action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx): Promise<ApiResponse> =>
    dispatchCloudAction(
      { db, ports, adminJwtSecret: secret, bankCryptoSecret: bankKey, nowUtcMs: now, ...opts?.extra, ...toExtra(extra) },
      action,
      payload,
    );

  const callOk = async <T = any>(action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx): Promise<T> => {
    const res = await call(action, payload, extra);
    assert.equal(res.ok, true, `${action} failed: ${res.ok ? "" : `${res.code}: ${res.message}`}`);
    return (res as { ok: true; data: T }).data;
  };

  const callErr = async (action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) => {
    const res = await call(action, payload, extra);
    assert.equal(res.ok, false, `Expected ${action} to fail`);
    return res as Extract<ApiResponse, { ok: false }>;
  };

  const merge = (base: Partial<CloudRequestContext>, extra?: ExtraCtx): Partial<CloudRequestContext> => ({ ...base, ...toExtra(extra) });

  return {
    db,
    ports,
    secret,
    bankKey,
    now,
    adminToken,
    call,
    callOk,
    callErr,
    admin: <T = any>(action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callOk<T>(action, payload, merge({ adminToken }, extra)),
    adminErr: (action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callErr(action, payload, merge({ adminToken }, extra)),
    weaver: <T = any>(openid: string, action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callOk<T>(action, payload, merge({ app: "mp-weaver", openid }, extra)),
    weaverErr: (openid: string, action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callErr(action, payload, merge({ app: "mp-weaver", openid }, extra)),
    buyer: <T = any>(openid: string, action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callOk<T>(action, payload, merge({ app: "mp-buyer", openid }, extra)),
    buyerErr: (openid: string, action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callErr(action, payload, merge({ app: "mp-buyer", openid }, extra)),
    reviewer: <T = any>(openid: string, reviewerToken: string, action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callOk<T>(action, payload, merge({ app: "mp-weaver", openid, reviewerToken }, extra)),
    reviewerErr: (openid: string, reviewerToken: string, action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callErr(action, payload, merge({ app: "mp-weaver", openid, reviewerToken }, extra)),
    internal: <T = any>(action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callOk<T>(action, payload, merge({ invocationSource: "internal" }, extra)),
    cron: <T = any>(action: string, payload: Record<string, unknown> = {}, extra?: ExtraCtx) =>
      callOk<T>(action, payload, merge({ invocationSource: "timer" }, extra)),
  };
}
export type TestHarness = ReturnType<typeof createHarness>;

export function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

export function generateRsaKeyPair() {
  return crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

export function createWxPayTestCrypto() {
  return { ...generateRsaKeyPair(), apiV3Key: "0123456789abcdef0123456789abcdef" };
}

export function makeSignedWxPayEvent(params: {
  eventType?: string;
  payload: Record<string, unknown>;
  platformPrivateKeyPem: string;
  apiV3Key: string;
  nowUtcMs: number;
  associatedData?: string;
}): { headers: Record<string, string>; rawBody: string } {
  const eventType = params.eventType ?? "TRANSACTION.SUCCESS";
  const nonce = "1234567890ab";
  const aad = params.associatedData ?? (eventType.startsWith("REFUND.") ? "refund" : "transaction");
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(params.apiV3Key, "utf8"), Buffer.from(nonce, "utf8"));
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(params.payload), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
  const rawBody = JSON.stringify({
    id: `EV_${params.nowUtcMs}`,
    event_type: eventType,
    resource_type: "encrypt-resource",
    resource: { algorithm: "AEAD_AES_256_GCM", ciphertext, nonce, associated_data: aad },
  });
  const ts = String(Math.floor(params.nowUtcMs / 1000));
  const hdrNonce = "hdr_nonce_wxpay_v3";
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

export function makeMockWxDb(db: DbAdapter): WxCloudDatabase {
  const mkCol = (name: string): WxCloudCollection => {
    const col = name as CollectionName;
    return {
      doc(id: string) {
        return {
          async get() {
            const doc = await db.get(col, id);
            return doc ? { data: structuredClone(doc) } : {};
          },
          async set({ data }) {
            await db.put(col, { ...structuredClone(data), _id: id });
            return { stats: { updated: 1 } };
          },
          async remove() {
            return { stats: { removed: (await db.remove(col, id)) ? 1 : 0 } };
          },
        };
      },
      async add({ data }) {
        const id = String(data._id ?? `auto_${Date.now()}_${Math.random()}`);
        const res = await db.insert(col, { ...structuredClone(data), _id: id });
        if (!res.inserted) throw new Error(`errCode: -502001 duplicate key _id=${id}`);
        return { _id: id };
      },
      where(query: Record<string, unknown>) {
        const run = async (offset: number, n: number) => {
          const rows = await db.findWhere(col, query as DbFilter);
          return { data: rows.slice(offset, offset + n).map((r) => structuredClone(r)) };
        };
        return {
          skip: (offset: number) => ({ limit: (n: number) => ({ get: () => run(offset, n) }) }),
          limit: (n: number) => ({ get: () => run(0, n) }),
        };
      },
    };
  };
  const wxDb: WxCloudDatabase = {
    collection: mkCol,
    async runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> {
      return fn(wxDb);
    },
  };
  return wxDb;
}

export type WxContextLike = { OPENID?: string; UNIONID?: string; APPID?: string; SOURCE?: string; TRIGGER_SRC?: string };

export function makeMockWxCloud(
  db: DbAdapter,
  wxContext: WxContextLike | (() => WxContextLike) = {},
  extra: Partial<CloudBaseSdkLike> = {},
): CloudBaseSdkLike {
  const wxDb = makeMockWxDb(db);
  return {
    DYNAMIC_CURRENT_ENV: "DYNAMIC",
    init() {},
    database: () => wxDb,
    getWXContext: typeof wxContext === "function" ? wxContext : () => wxContext,
    ...extra,
  };
}

export function makeTcbDatabaseFromMemory(
  db: DbAdapter,
  hooks?: { onWhereGet?: (colName: string, query: Record<string, unknown>) => Promise<void>; simulateCodeBug?: boolean; throwNotFound?: boolean },
): TcbCloudDatabase {
  const tcbDb: TcbCloudDatabase = {
    collection(name: string) {
      const col = name as CollectionName;
      return {
        doc(id: string) {
          return {
            async get() {
              const doc = await db.get<Record<string, unknown> & { _id: string }>(col, id);
              if (!doc) {
                if (hooks?.throwNotFound) {
                  const err = new Error("Document not found") as Error & { code?: string };
                  err.code = "DOCUMENT_NOT_FOUND";
                  throw err;
                }
                return { data: [] };
              }
              if (hooks?.simulateCodeBug && Object.prototype.hasOwnProperty.call(doc, "code") && doc.code) {
                const err = new Error("") as Error & { code?: string };
                err.code = String(doc.code);
                throw err;
              }
              return { data: [structuredClone(doc)] };
            },
            async set(doc: Record<string, unknown>) {
              assert.equal("data" in doc && Object.keys(doc).length === 1, false, "tcb flavor must pass plain doc, not { data }");
              await db.put(col, { ...structuredClone(doc), _id: id });
              return { updated: 1 };
            },
            async remove() {
              return { deleted: (await db.remove(col, id)) ? 1 : 0 };
            },
          };
        },
        async add(doc: Record<string, unknown>) {
          const id = String(doc._id ?? `auto_${Date.now()}_${Math.random()}`);
          const res = await db.insert(col, { ...structuredClone(doc), _id: id });
          if (!res.inserted) throw new Error(`ERROR: duplicate key value violates unique constraint (23505) id=${id}`);
          return { id };
        },
        where(query: Record<string, unknown>) {
          const run = async (offset: number, n: number) => {
            if (hooks?.onWhereGet) await hooks.onWhereGet(name, query);
            const rows = await db.findWhere(col, query as DbFilter);
            return { data: rows.slice(offset, offset + n).map((r) => structuredClone(r)) };
          };
          return {
            skip: (offset: number) => ({ limit: (n: number) => ({ get: () => run(offset, n) }) }),
            limit: (n: number) => ({ get: () => run(0, n) }),
          };
        },
      };
    },
    async runTransaction<T>(fn: (tx: TcbCloudDatabase) => Promise<T>): Promise<T> {
      return fn(tcbDb);
    },
  };
  return tcbDb;
}

// ---- Domain Fixture Factories ----

export const mkYarn = (id = "YARN-WHITE-01", overrides: Partial<YarnCatalogDoc> = {}): YarnCatalogDoc => ({
  _id: id,
  name: "奶白4股棉",
  brand: "江南线厂",
  itemType: "yarn",
  isBase12: true,
  isMaterialPack: false,
  unitWeightG: 50,
  unitCostFen: asFen(400),
  supplierId: "SUP_JZH_01",
  supplierSkuCode: "JZH-4P-001",
  status: "active",
  ...overrides,
});

export const mkPattern = (id = "pat_sasa_01", skuCode = "TZ-SASA-01", overrides: Partial<PatternDoc> = {}): PatternDoc => ({
  _id: id,
  skuCode,
  version: 1,
  parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6 }] }],
  authorUserId: "usr_admin",
  status: "approved",
  updatedAt: T0,
  ...overrides,
});

export const mkStyle = (id = "TZ-SASA-01", overrides: Partial<StyleDoc> = {}): StyleDoc => ({
  _id: id,
  name: "天真宝宝·小萨萨",
  riskClass: "core",
  standardMin: 90,
  patternId: "pat_sasa_01",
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
  ...overrides,
});

export const mkProduct = (id = "prod_mto_01", overrides: Partial<ProductDoc> = {}): ProductDoc => ({
  _id: id,
  skuCode: "TZ-SASA-01",
  saleType: "made_to_order",
  title: "天真宝宝·小萨萨",
  coverFileIds: ["c1"],
  detailFileIds: ["d1"],
  priceFen: asFen(5800),
  buyerShipFeeFen: ZERO_FEN,
  etaText: "3-5天",
  sortOrder: 1,
  isOnSale: true,
  updatedAt: T0,
  ...overrides,
});

export const mkWeaver = (id: string, overrides: Partial<UserDoc> = {}): UserDoc => ({
  _id: id,
  roles: ["weaver"],
  weaverOpenid: `oid_${id}`,
  phone: `1380000${id.slice(-4).padStart(4, "0").replace(/\D/g, "1")}`,
  nickname: `织女_${id}`,
  realName: "林芳",
  regionCode: "jzh",
  cityQuotaKey: "浙江省-杭州市",
  pool: "mp",
  funnelStage: "approved",
  verifyLevel: "payee",
  tags: [],
  acceptingOrders: true,
  acceptsTrial: false,
  restDays: [],
  dailyCapacityMin: 240,
  speedFactor: 1.0,
  creditScore: 100,
  stockQuota: {},
  consecutiveTimeouts: 0,
  shippingMode: "auto_pickup",
  exitStatus: "active",
  createdAt: T0,
  updatedAt: T0,
  ...overrides,
});

export const mkAddr = (
  id: string,
  ownerUserId: string,
  type: AddressDoc["type"] = "buyer_recv",
  overrides: Partial<AddressDoc> = {},
): AddressDoc => ({
  _id: id,
  ownerUserId,
  type,
  contactName: type === "weaver_send" ? "林织女" : "陈买家",
  contactPhone: type === "weaver_send" ? "13600001111" : "13900002222",
  province: "浙江省",
  city: "杭州市",
  district: "西湖区",
  detail: "文三路 88 号",
  isDefault: true,
  createdAt: T0,
  updatedAt: T0,
  ...overrides,
});

export const mkSnap = (overrides: Partial<PackageItemSnapshot> = {}): PackageItemSnapshot => ({
  skuCode: "TZ-SASA-01",
  skuName: "天真宝宝·小萨萨",
  qty: 1,
  standardMin: 90,
  yarnBomSnapshot: [],
  materialCostFen: asFen(176),
  craftFeeFen: asFen(2800),
  yarnPoolAccrualFen: asFen(510),
  weaverShipShareFen: asFen(300),
  saleType: "made_to_order",
  ...overrides,
});

export const mkOrder = (id: string, overrides: Partial<OrderDoc> = {}): OrderDoc => ({
  _id: id,
  channel: "mp_wechat",
  buyerUserId: "usr_buyer_1",
  skuCode: "TZ-SASA-01",
  qty: 1,
  totalPaidFen: asFen(5800),
  buyerShipFeeFen: ZERO_FEN,
  status: "paid",
  createdAt: T0,
  updatedAt: T0,
  ...overrides,
});

export const mkPkg = (id: string, overrides: Partial<OrderPackageDoc> = {}): OrderPackageDoc => ({
  _id: id,
  channel: "mp_wechat",
  poolTarget: "mp",
  orderIds: [`ord_${id}`],
  externalOrderIds: [],
  buyerProvince: "浙江省",
  buyerCity: "杭州市",
  itemsSnapshot: [mkSnap()],
  totalMin: 90,
  status: "making",
  isReadyStockReuse: false,
  attemptCount: 1,
  reviewMode: "required",
  dispatchableAt: T0,
  version: 1,
  updatedAt: T0,
  ...overrides,
});

export const mkOffer = (id: string, packageId: string, weaverId: string, overrides: Partial<DispatchOfferDoc> = {}): DispatchOfferDoc => ({
  _id: id,
  packageId,
  attemptNo: 1,
  weaverId,
  matchTier: "same_province",
  status: "pending",
  offeredAt: T0,
  expireAt: T0 + HOUR_MS,
  yarnAvailabilityConfirmed: true,
  version: 1,
  ...overrides,
});

export const mkReview = (id: string, overrides: Partial<PhotoReviewDoc> = {}): PhotoReviewDoc => ({
  _id: id,
  scene: "shipment_qc",
  targetId: `pkg_${id}`,
  weaverId: "usr_w_1",
  photoFileIds: ["f1", "f2"],
  imageHashes: [],
  duplicateFlag: false,
  isCalibrationSample: false,
  requiredVotes: 1,
  slaDeadlineAt: T0 + 2 * HOUR_MS,
  voteCount: 0,
  status: "pending",
  version: 1,
  createdAt: T0,
  ...overrides,
});

export const mkShipment = (pkgId: string, overrides: Partial<ShipmentDoc> = {}): ShipmentDoc => ({
  _id: shipmentId(pkgId),
  packageId: pkgId,
  fulfillMode: "kuaidi100_pickup",
  pickupRetryCount: 0,
  status: "pickup_scheduled",
  version: 1,
  updatedAt: T0,
  ...overrides,
});

export const mkPayment = (orderId: string, overrides: Partial<PaymentDoc> = {}): PaymentDoc => ({
  _id: paymentId(orderId),
  orderId,
  buyerUserId: "usr_buyer_1",
  mchId: "MCH_01",
  outTradeNo: `WXTZ_${orderId}`,
  amountFen: asFen(5800),
  status: "init",
  ...overrides,
});

export const mkRefund = (id: string, orderId: string, packageId: string, overrides: Partial<RefundDoc> = {}): RefundDoc => ({
  _id: id,
  orderId,
  packageId,
  channel: "mp_wechat",
  trigger: "buyer_in_making",
  autoApproved: false,
  amountFen: asFen(5800),
  weaverCraftPolicy: "keep_as_stock",
  status: "pending_review",
  reason: "买家取消",
  version: 1,
  createdAt: T0,
  ...overrides,
});

export const mkSticker = (code: string, weaverId: string, overrides: Partial<BagStickerDoc> = {}): BagStickerDoc => ({
  _id: bagStickerId(code),
  code,
  weaverId,
  batchId: "B1",
  status: "unused",
  version: 1,
  ...overrides,
});

export const mkStock = (weaverId: string, skuCode = "TZ-SASA-01", overrides: Partial<WeaverStockDoc> = {}): WeaverStockDoc => ({
  _id: weaverStockId(weaverId, skuCode),
  weaverId,
  skuCode,
  availableQty: 1,
  reservedQty: 0,
  reservations: [],
  items: [{ sourceType: "cancelled_order", createdAt: T0 }],
  oldestCreatedAt: T0,
  version: 1,
  updatedAt: T0,
  ...overrides,
});

export const mkFunnel = (userId: string, overrides: Partial<RecruitFunnelDoc> = {}): RecruitFunnelDoc => ({
  _id: recruitFunnelId(userId),
  userId,
  stage: "pending_contract",
  silentPool: "priority",
  regionCheckPassed: true,
  ageConfirmed: true,
  quizAttempts: 1,
  portfolioAttempts: 1,
  trialAttempts: 1,
  sampleAttempts: 1,
  version: 3,
  updatedAt: T0,
  ...overrides,
});

export async function seedCatalog(
  db: DbAdapter,
  opts?: { now?: number; products?: boolean; withAccKit?: boolean; skuCode?: string; styleOverrides?: Partial<StyleDoc>; yarnCostFen?: number },
): Promise<{ mtoProductId: string; readyStockProductId: string }> {
  const now = opts?.now ?? T0;
  const skuCode = opts?.skuCode ?? "TZ-SASA-01";
  await db.put(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-WHITE-01", opts?.yarnCostFen !== undefined ? { unitCostFen: asFen(opts.yarnCostFen) } : {}));
  if (opts?.withAccKit) {
    await db.put(COLLECTIONS.YARN_CATALOG, mkYarn("ACC-KIT-01", {
      name: "标准PP棉+安全眼辅料包", itemType: "accessory_kit", isBase12: false, unitWeightG: 0, unitCostFen: asFen(300), supplierSkuCode: "JZH-ACC-STD",
    }));
  }
  await db.put(COLLECTIONS.PATTERNS, mkPattern("pat_sasa_01", skuCode, { updatedAt: now }));
  await db.put(COLLECTIONS.STYLES, mkStyle(skuCode, opts?.styleOverrides));
  if (opts?.products) {
    await db.put(COLLECTIONS.PRODUCTS, mkProduct("prod_mto_01", { skuCode, saleType: "made_to_order", title: "定制sasa", updatedAt: now }));
    await db.put(COLLECTIONS.PRODUCTS, mkProduct("prod_rs_01", { skuCode, saleType: "ready_stock", title: "现货sasa", sortOrder: 2, updatedAt: now }));
  }
  return { mtoProductId: "prod_mto_01", readyStockProductId: "prod_rs_01" };
}

export async function onboardWeaver(
  h: TestHarness,
  opts: {
    openid: string;
    phone: string;
    weaverNo?: string;
    province?: string;
    city?: string;
    realName?: string;
    shippingMode?: "auto_pickup" | "self_dropoff";
    pool?: "mp" | "live";
    markSynced?: boolean;
    creditScore?: number;
    setBankCard?: boolean;
    now?: number;
  },
): Promise<{ userId: string; user: UserDoc }> {
  const t = opts.now ?? h.now;
  const province = opts.province ?? "浙江省";
  const city = opts.city ?? "杭州市";
  const login = await h.weaver(opts.openid, "auth.login", { phone: opts.phone, nickname: opts.weaverNo ?? opts.realName ?? "织女" }, t);
  const userId = login.user._id as string;
  await h.weaver(opts.openid, "weaver.saveAddress", {
    contactName: opts.realName ?? `织女${opts.weaverNo ?? ""}`,
    contactPhone: opts.phone,
    province,
    city,
    district: "余杭区",
    detail: "良渚10号",
    isDefault: true,
  }, t);
  await h.weaver(opts.openid, "weaver.funnelStep1", {
    province,
    city,
    ageConfirmed: true,
    quizCorrectCount: 8,
    portfolioPhotoFileIds: ["p1", "p2", "p3"],
  }, t);
  await h.admin("admin.funnelPassPortfolio", { userId }, t);
  await h.weaver(opts.openid, "weaver.unlockExamSample", {}, t);
  await h.admin("admin.funnelPassTrialPhotos", { userId }, t);
  await h.admin("admin.funnelSampleInspect", {
    userId,
    trackingNo: `SF_${opts.weaverNo ?? opts.phone}`,
    passed: true,
    shippingModeConfirmed: opts.shippingMode ?? "auto_pickup",
  }, t);
  const approved = await h.admin<UserDoc>("admin.funnelApproveContract", {
    userId,
    ...(opts.weaverNo ? { weaverNo: opts.weaverNo } : {}),
    contractVersion: "v2026.11",
    dailyCapacityMin: 300,
  }, t);
  if (opts.creditScore !== undefined || opts.setBankCard) {
    await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, userId, () => true, (u) => ({
      ...u,
      ...(opts.creditScore !== undefined ? { creditScore: opts.creditScore } : {}),
      ...(opts.setBankCard ? { verifyLevel: "payee", realName: opts.realName ?? `实名${opts.weaverNo ?? userId}`, bankCardEncrypted: `CARD_${opts.weaverNo ?? userId}` } : {}),
    }));
  }
  if (opts.pool === "live") {
    await h.admin("admin.promoteWeaverPool", { userId, pool: "live", ...(opts.markSynced ? { markSynced: true } : {}) }, t);
  }
  const latest = (await h.db.get<UserDoc>(COLLECTIONS.USERS, userId)) ?? approved;
  return { userId, user: latest };
}

export async function seedBuyerWithAddr(
  h: TestHarness,
  openid: string,
  phone: string,
  now?: number,
): Promise<{ buyerId: string; addrId: string }> {
  const t = now ?? h.now;
  const login = await h.buyer(openid, "auth.login", { phone, nickname: "买家" }, t);
  const buyerId = login.user._id as string;
  const addr = await h.buyer(openid, "buyer.saveAddress", {
    contactName: "陈买家",
    contactPhone: phone,
    province: "上海市",
    city: "上海市",
    district: "徐汇区",
    detail: "安福路1号",
  }, t);
  return { buyerId, addrId: addr._id as string };
}
