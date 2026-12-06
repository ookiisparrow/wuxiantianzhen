import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  ZERO_FEN,
  asFen,
  type PatternDoc,
  type PhotoReviewDoc,
  type StyleDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  createCloudMainHandler,
  createMockExternalPorts,
  dispatchCloudAction,
  signAdminJwt,
  signReviewerJwt,
  verifyAdminJwt,
  verifyReviewerJwt,
  type AuditLogDoc,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";

const TEST_SECRET = "wxtz-unit-test-admin-jwt-secret-key-2026";

test("Admin JWT signing, verification, expiry, and tampering rejection", () => {
  const now = 1_760_000_000_000;
  const token = signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: now + 3600_000 }, TEST_SECRET);

  const verified = verifyAdminJwt(token, TEST_SECRET, now + 10_000);
  assert.equal(verified.sub, "usr_admin_01");
  assert.equal(verified.role, "admin");

  // Expired token rejected
  assert.throws(() => verifyAdminJwt(token, TEST_SECRET, now + 3600_001), /过期/);

  // Tampered signature rejected
  const tampered = `${token.slice(0, -2)}xx`;
  assert.throws(() => verifyAdminJwt(tampered, TEST_SECRET, now), /签名无效/);

  // Missing token rejected
  assert.throws(() => verifyAdminJwt(undefined, TEST_SECRET, now), /缺少运营后台登录凭证/);
});

test("WxCloudDbAdapter + createCloudMainHandler mock CloudBase SDK integration", async () => {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const getColMap = (name: string) => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };

  const mockDb: WxCloudDatabase = {
    collection(name: string): WxCloudCollection {
      const col = getColMap(name);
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
          if (col.has(id)) {
            throw new Error("errCode: -502001 duplicate key error");
          }
          const copy = structuredClone(data);
          delete copy._id;
          col.set(id, copy);
        },
        where() {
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

  const adapter = new WxCloudDbAdapter(mockDb);
  const ins1 = await adapter.insert(COLLECTIONS.SYSTEM_CONFIG, { _id: "cfg_1", val: 1 });
  const ins2 = await adapter.insert(COLLECTIONS.SYSTEM_CONFIG, { _id: "cfg_1", val: 2 });
  assert.equal(ins1.inserted, true);
  assert.equal(ins2.inserted, false);

  const cas = await adapter.atomicUpdate<{ _id: string; val: number }>(
    COLLECTIONS.SYSTEM_CONFIG,
    "cfg_1",
    (cur) => cur.val === 1,
    (cur) => ({ ...cur, val: 42 }),
  );
  assert.equal(cas.updated, true);
  assert.equal(cas.doc?.val, 42);

  // Wire createCloudMainHandler without any hardcoded envId
  const main = createCloudMainHandler({
    wxCloud: {
      DYNAMIC_CURRENT_ENV: "DYNAMIC",
      init() {},
      database() {
        return mockDb;
      },
      getWXContext() {
        return { OPENID: "oid_mp_buyer_1", APPID: "wxtz-mp-buyer-placeholder" };
      },
    },
    adminJwtSecret: TEST_SECRET,
    appByAppId: { "wxtz-mp-buyer-placeholder": "mp-buyer" },
  });

  const loginRes = await main({
    action: "auth.login",
    payload: { phoneCode: "wx_phone_13900008888", nickname: "测试买家" },
  });
  assert.equal(loginRes.ok, true);
});

test("Unified router dispatchCloudAction: auth, weaver UGC check, zero-deposit contract signing, admin JWT + audit, SLA escalation & arbitration", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 24, 1, 0, 0);

  // Seed catalog & style
  await db.insert<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, {
    _id: "YARN-WHITE-01",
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
  });
  await db.insert<PatternDoc>(COLLECTIONS.PATTERNS, {
    _id: "pat_sasa_01",
    skuCode: "TZ-SASA-01",
    version: 1,
    parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6 }] }],
    authorUserId: "usr_admin",
    status: "approved",
    updatedAt: t0,
  });
  await db.insert<StyleDoc>(COLLECTIONS.STYLES, {
    _id: "TZ-SASA-01",
    name: "天真宝宝·sasa",
    riskClass: "core",
    standardMin: 90,
    patternId: "pat_sasa_01",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    wasteRateBp: 1000,
    extraAccessoryCostFen: ZERO_FEN,
    materialCostFen: asFen(176),
    yarnPoolAccrualFen: asFen(300),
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

  // 1. Cross-app login merges same phone into single usr_xxx
  const wLogin = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_01", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 },
    "auth.login",
    { phone: "13812345678", nickname: "苏杭巧手" },
  );
  assert.equal(wLogin.ok, true);
  const weaverId = (wLogin as any).data.user._id as string;

  const bLogin = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_01", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 100 },
    "auth.login",
    { phone: "13812345678" },
  );
  assert.equal(bLogin.ok, true);
  assert.equal((bLogin as any).data.user._id, weaverId);

  // 2. Deprecated deposit cashier route is removed cleanly (zero deposit policy)
  const depCashier = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_01", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 200 },
    "buyer.payWeaverDeposit",
    {},
  );
  assert.equal(depCashier.ok, false);
  if (!depCashier.ok) assert.equal(depCashier.code, "NOT_FOUND");
  assert.equal(ports.logs.prepays.length, 0);

  // 3. Admin endpoint without JWT fails with FORBIDDEN
  const unauthAdmin = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, nowUtcMs: t0 },
    "admin.liveSafeStockPlan",
    {},
  );
  assert.equal(unauthAdmin.ok, false);
  if (!unauthAdmin.ok) assert.equal(unauthAdmin.code, "FORBIDDEN");

  // 4. Complete 4-step zero-deposit funnel via router + Admin JWT
  const adminToken = signAdminJwt({ sub: "usr_admin_root", role: "admin", exp: t0 + 24 * HOUR_MS }, TEST_SECRET);
  await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_01", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 },
    "weaver.funnelStep1",
    { province: "浙江省", city: "嘉兴市", ageConfirmed: true, quizCorrectCount: 8, portfolioPhotoFileIds: ["f1", "f2", "f3"] },
  );
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 500 },
    "admin.funnelPassPortfolio",
    { userId: weaverId },
  );
  await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_01", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 1000 },
    "weaver.unlockExamSample",
    {},
  );
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 2000 },
    "admin.funnelPassTrialPhotos",
    { userId: weaverId },
  );
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 3000 },
    "admin.funnelSampleInspect",
    { userId: weaverId, trackingNo: "SF1001", passed: true, shippingModeConfirmed: "auto_pickup" },
  );
  const approveRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 4000 },
    "admin.funnelApproveContract",
    {
      userId: weaverId,
      weaverNo: "WV-JZH-001",
      contractVersion: "v2026.11",
    },
  );
  assert.equal(approveRes.ok, true);
  assert.equal((approveRes as any).data.contractVersion, "v2026.11");

  // Graduate weaver from mp trial pool to live pool
  const promRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 4500 },
    "admin.promoteWeaverPool",
    { userId: weaverId, pool: "live" },
  );
  assert.equal(promRes.ok, true);

  // 5. Tonight's Live Safe Stock Plan + Douyin Dual-CSV Commit + Audit Log
  const planRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 5000 },
    "admin.liveSafeStockPlan",
    { horizonDays: 5 },
  );
  assert.equal(planRes.ok, true);
  assert.ok((planRes as any).data["TZ-SASA-01"].totalSafeQty > 0);

  const csvRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 6000 },
    "admin.commitDouyinCsv",
    {
      confirmZeroRefundsToday: true,
      dispatchableAtMs: t0 + 6000,
      orderRows: [
        {
          externalOrderId: "DY99001",
          skuCode: "TZ-SASA-01",
          qty: 1,
          paidFen: 4900,
          province: "浙江省",
          city: "杭州市",
          maskedName: "林*",
          maskedPhone: "137****9999",
        },
      ],
    },
  );
  assert.equal(csvRes.ok, true);
  assert.equal((csvRes as any).data.createdPackages, 1);

  const audits = await db.find<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, () => true);
  assert.equal(audits.length, 3); // funnelApproveContract + promoteWeaverPool + commitDouyinCsv

  // 6. Cron dispatch -> weaver accepts -> weaver submits 3-slot photos (triggers UGC image checks!)
  await dispatchCloudAction({ db, ports, adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 7000 }, "cron.dispatchTick", {});
  const dashRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_01", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 7500 },
    "weaver.dashboard",
    {},
  );
  assert.equal(dashRes.ok, true);
  assert.equal("yarnPoolBalanceFen" in (dashRes as any).data.account, false);
  const pkgId = (dashRes as any).data.packages[0]._id as string;

  await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_01", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 8000 },
    "weaver.respondOffer",
    { packageId: pkgId, decision: "accept" },
  );

  const subRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_01", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 9000 },
    "weaver.submitFinishedWork",
    {
      packageId: pkgId,
      photoSlots: {
        frontOnScaleCard: "cloud://front.jpg",
        sidePlumpness: "cloud://side.jpg",
      },
      imageHashes: ["h1", "h2", "h3"],
    },
  );
  assert.equal(subRes.ok, true);
  assert.equal(ports.logs.imageChecks.length, 5); // 3 funnel portfolio photos + 2 finished-work QC photos checked!
  const reviewId = (subRes as any).data.reviewId as string;

  // 7. 5-minute watchdog after 2h SLA with 0 votes escalates to needs_admin -> admin arbitrates in 10s
  const watchdogRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 9000 + 2 * HOUR_MS + 1000 },
    "cron.fiveMinuteWatchdog",
    {},
  );
  assert.equal(watchdogRes.ok, true);
  assert.equal((watchdogRes as any).data.sla.escalatedToAdmin, 1);

  const arbRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 9000 + 2 * HOUR_MS + 5000 },
    "admin.arbitratePhotoReview",
    { reviewId, approve: true },
  );
  assert.equal(arbRes.ok, true);
  assert.equal((arbRes as any).data.reviewStatus, "approved");
});

test("Reviewer router contract: admin.upsertReviewer/listReviewers, cross-role JWT isolation, mp-weaver-only login, and legacy volunteer.* removal", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 28, 2, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin_rev", role: "admin", exp: t0 + 12 * HOUR_MS }, TEST_SECRET);

  // Admin creates reviewer account & passwordHash is never returned
  const created = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 },
    "admin.upsertReviewer",
    { username: "Rev_Staff_01", displayName: "审照员A", password: "secret_01" },
  );
  assert.equal(created.ok, true);
  assert.equal((created as any).data._id, "revacc_rev_staff_01");
  assert.equal((created as any).data.username, "rev_staff_01");
  assert.equal("passwordHash" in (created as any).data, false);

  const list = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 10 },
    "admin.listReviewers",
    {},
  );
  assert.equal(list.ok, true);
  assert.equal((list as any).data.length, 1);
  assert.equal("passwordHash" in (list as any).data[0], false);

  // Reviewer login succeeds on mp-weaver even with an unregistered openid (no users record)
  const loginRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_unregistered_staff", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 100 },
    "reviewer.login",
    { username: "REV_STAFF_01", password: "secret_01" },
  );
  assert.equal(loginRes.ok, true);
  const reviewerToken = (loginRes as any).data.token as string;
  const parsedClaims = verifyReviewerJwt(reviewerToken, TEST_SECRET, t0 + 200);
  assert.equal(parsedClaims.sub, "revacc_rev_staff_01");
  assert.equal(parsedClaims.role, "reviewer");

  // Reviewer login rejected on mp-buyer & rejected on wrong password
  const buyerLogin = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_buyer_try", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 100 },
    "reviewer.login",
    { username: "rev_staff_01", password: "secret_01" },
  );
  assert.equal(buyerLogin.ok, false);
  if (!buyerLogin.ok) assert.equal(buyerLogin.code, ERROR_CODES.FORBIDDEN);

  const wrongPwd = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_unregistered_staff", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 100 },
    "reviewer.login",
    { username: "rev_staff_01", password: "wrong_pwd" },
  );
  assert.equal(wrongPwd.ok, false);
  if (!wrongPwd.ok) assert.equal(wrongPwd.code, ERROR_CODES.FORBIDDEN);

  // Cross-role JWT isolation: admin JWT rejected by reviewer.*, reviewer JWT rejected by admin.*
  const adminOnReviewer = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_unregistered_staff", adminJwtSecret: TEST_SECRET, reviewerToken: adminToken, nowUtcMs: t0 + 200 },
    "reviewer.listPending",
    {},
  );
  assert.equal(adminOnReviewer.ok, false);
  if (!adminOnReviewer.ok) assert.equal(adminOnReviewer.code, ERROR_CODES.FORBIDDEN);

  const reviewerOnAdmin = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken: reviewerToken, nowUtcMs: t0 + 200 },
    "admin.listReviewers",
    {},
  );
  assert.equal(reviewerOnAdmin.ok, false);
  if (!reviewerOnAdmin.ok) assert.equal(reviewerOnAdmin.code, ERROR_CODES.FORBIDDEN);

  // Pending review -> decide -> update displayName without password preserves counters and passwordHash
  await db.insert<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "rev_rt_01",
    scene: "funnel_portfolio",
    targetId: "funnel_usr_x",
    weaverId: "usr_x",
    skuCode: "TZ-SASA-01",
    photoFileIds: ["f1", "f2"],
    imageHashes: [],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 1,
    slaDeadlineAt: t0 + 2 * HOUR_MS,
    voteCount: 0,
    status: "pending",
    version: 1,
    createdAt: t0,
  });

  const dec = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_unregistered_staff", adminJwtSecret: TEST_SECRET, reviewerToken, nowUtcMs: t0 + 500 },
    "reviewer.decide",
    { reviewId: "rev_rt_01", verdict: "pass", dwellMs: 2100 },
  );
  assert.equal(dec.ok, true);

  // Updating displayName without password preserves counters & existing password
  const updated = await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 600 },
    "admin.upsertReviewer",
    { username: "rev_staff_01", displayName: "审照员A-改名" },
  );
  assert.equal(updated.ok, true);
  assert.equal((updated as any).data.totalCount, 1);
  assert.equal((updated as any).data.passCount, 1);
  const reLogin = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_unregistered_staff", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 700 },
    "reviewer.login",
    { username: "rev_staff_01", password: "secret_01" },
  );
  assert.equal(reLogin.ok, true);

  // Disabling reviewer immediately blocks both login and existing JWT calls
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: TEST_SECRET, adminToken, nowUtcMs: t0 + 800 },
    "admin.upsertReviewer",
    { username: "rev_staff_01", displayName: "审照员A-改名", status: "disabled" },
  );
  const disabledLogin = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_unregistered_staff", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 900 },
    "reviewer.login",
    { username: "rev_staff_01", password: "secret_01" },
  );
  assert.equal(disabledLogin.ok, false);
  if (!disabledLogin.ok) assert.equal(disabledLogin.code, ERROR_CODES.FORBIDDEN);

  const disabledCall = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_unregistered_staff", adminJwtSecret: TEST_SECRET, reviewerToken, nowUtcMs: t0 + 900 },
    "reviewer.listPending",
    {},
  );
  assert.equal(disabledCall.ok, false);
  if (!disabledCall.ok) assert.equal(disabledCall.code, ERROR_CODES.FORBIDDEN);

  // All legacy volunteer.* actions return NOT_FOUND
  for (const legacyAction of [
    "volunteer.getExam",
    "volunteer.passExam",
    "volunteer.listPending",
    "volunteer.getCard",
    "volunteer.vote",
  ]) {
    const res = await dispatchCloudAction(
      { db, ports, app: "mp-buyer", openid: "oid_buyer_try", adminJwtSecret: TEST_SECRET, nowUtcMs: t0 + 900 },
      legacyAction,
      {},
    );
    assert.equal(res.ok, false, `Expected ${legacyAction} to fail`);
    if (!res.ok) assert.equal(res.code, ERROR_CODES.NOT_FOUND);
  }
});

test("createCloudMainHandler forwards reviewerToken on RPC invocations", async () => {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const getColMap = (name: string) => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };
  const mockDb: WxCloudDatabase = {
    collection(name: string): WxCloudCollection {
      const col = getColMap(name);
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
              return { stats: { removed: col.delete(id) ? 1 : 0 } };
            },
          };
        },
        async add({ data }) {
          const id = String(data._id ?? "");
          if (col.has(id)) throw new Error("errCode: -502001 duplicate key error");
          const copy = structuredClone(data);
          delete copy._id;
          col.set(id, copy);
        },
        where() {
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

  let curOpenid: string | undefined;
  let curAppId: string | undefined;
  const main = createCloudMainHandler({
    wxCloud: {
      DYNAMIC_CURRENT_ENV: "DYNAMIC",
      init() {},
      database() {
        return mockDb;
      },
      getWXContext() {
        return { OPENID: curOpenid, APPID: curAppId };
      },
    },
    adminJwtSecret: TEST_SECRET,
    appByAppId: { "wxtz-mp-weaver-placeholder": "mp-weaver" },
  });

  const adminToken = signAdminJwt({ sub: "usr_admin_rpc", role: "admin", exp: Date.now() + HOUR_MS }, TEST_SECRET);
  const up = await main({
    action: "admin.upsertReviewer",
    adminToken,
    payload: { username: "rev_rpc_01", displayName: "RPC审照员", password: "password123" },
  });
  assert.equal(up.ok, true);

  curOpenid = "oid_rpc_staff";
  curAppId = "wxtz-mp-weaver-placeholder";
  const login = await main({
    action: "reviewer.login",
    payload: { username: "rev_rpc_01", password: "password123" },
  });
  assert.equal(login.ok, true);
  const reviewerToken = (login as any).data.token as string;
  const signCheck = signReviewerJwt(
    { sub: "revacc_rev_rpc_01", username: "rev_rpc_01", displayName: "RPC审照员", role: "reviewer", exp: Date.now() + HOUR_MS },
    TEST_SECRET,
  );
  assert.equal(typeof signCheck, "string");

  const pending = await main({
    action: "reviewer.listPending",
    reviewerToken,
    payload: {},
  });
  assert.equal(pending.ok, true);
  assert.equal((pending as any).data.stats.pendingCount, 0);
});
