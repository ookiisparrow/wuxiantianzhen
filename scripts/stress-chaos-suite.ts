#!/usr/bin/env node
/**
 * Multi-Scenario Production Chaos & Stress Suite (S1–S9).
 * Exercises concurrency races, adversarial refunds, ledger overdrafts, out-of-order webhooks,
 * QC/rework/exit gates, 500-slot & tax-brake walls, partial settlement failure, workstation 5-lock
 * + WAL crash storms, circuit breaker/DLQ/canary health, and 10k-record scaling — strictly isolated
 * in memory/tmp with zero production writes.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  ZERO_FEN,
  asFen,
  computeDoudianPickupSchedule,
  computeTaxBrakeSafeStock,
  type AddressDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PatternDoc,
  type PaymentDoc,
  type PhotoReviewDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type ShipmentDoc,
  type StyleDoc,
  type StyleEnrollmentDoc,
  type SystemConfigDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  CircuitBreaker,
  InMemoryDb,
  accrueSettledPackage,
  computeKuaidi100Signature,
  createMockExternalPorts,
  dispatchCloudAction,
  encryptBankCard,
  loginOrMergeUser,
  reconcileAllWeaverAccounts,
  recordDeadLetter,
  recordWeaverDeposit,
  signAdminJwt,
  weaverStockId,
  type DbAdapter,
} from "@wxtz/cloud";
import {
  WorkstationTaskQueue,
  createWorkstationServer,
  evaluateJsonAddressDeleteLocks,
  mergeDoudianAddressBookResponses,
  parseDoudianAftersaleListJson,
  parseDoudianShippingBillJson,
  type EgoBrowserTransport,
  type WorkstationCloudClient,
} from "@wxtz/workstation";

const T0 = Date.UTC(2025, 11, 10, 2, 0, 0); // 2025-12-10 10:00:00 CST daytime anchor
const SECRET = "wxtz-chaos-suite-jwt-secret-2026-min32";
const BANK_KEY = "wxtz-chaos-suite-bank-secret-2026-min32";
const KD_SALT = "wxtz-chaos-kd100-salt-2026";

interface ScenarioResult {
  id: string;
  name: string;
  ok: boolean;
  ms: number;
  metrics: Record<string, unknown>;
  error?: string;
}

function makeAdminToken(now = T0): string {
  return signAdminJwt({ sub: "usr_admin_chaos", role: "admin", exp: now + 30 * DAY_MS }, SECRET);
}

function makeBaseCatalog(db: InMemoryDb, now = T0) {
  return Promise.all([
    db.insert<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, {
      _id: "YARN-W1",
      name: "奶白五股棉",
      colorName: "奶白",
      netWeightG: 50,
      unitCostFen: asFen(500),
      supplierSku: "SUP-W1",
      status: "active",
      updatedAt: now,
    } as unknown as YarnCatalogDoc),
    db.insert<PatternDoc>(COLLECTIONS.PATTERNS, {
      _id: "pat_s1",
      title: "天真小熊图解",
      version: 1,
      rounds: [{ roundNo: 1, text: "环形起针6短针", stitchCount: 6 }],
      updatedAt: now,
    } as unknown as PatternDoc),
    db.insert<StyleDoc>(COLLECTIONS.STYLES, {
      _id: "SKU-HOT-01",
      name: "爆款天真挂件",
      patternId: "pat_s1",
      standardMin: 60,
      difficulty: "standard",
      riskClass: "low_risk",
      craftFeeFen: asFen(2200),
      yarnPoolAccrualFen: asFen(500),
      weaverShipShareFen: asFen(300),
      extraAccessoryCostFen: asFen(100),
      materialCostFen: asFen(220),
      wasteRateBp: 1000,
      yarnBom: [{ yarnCode: "YARN-W1", netWeightG: 20 }],
      status: "active",
      createdAt: now,
      updatedAt: now,
    } as unknown as StyleDoc),
    db.insert<StyleDoc>(COLLECTIONS.STYLES, {
      _id: "SKU-HARD-01",
      name: "高难限定玩偶",
      patternId: "pat_s1",
      standardMin: 120,
      difficulty: "high",
      riskClass: "trial",
      craftFeeFen: asFen(4500),
      yarnPoolAccrualFen: asFen(900),
      weaverShipShareFen: asFen(300),
      extraAccessoryCostFen: asFen(200),
      materialCostFen: asFen(440),
      wasteRateBp: 1000,
      yarnBom: [{ yarnCode: "YARN-W1", netWeightG: 40 }],
      status: "active",
      createdAt: now,
      updatedAt: now,
    } as unknown as StyleDoc),
  ]);
}

function makeWeaverDoc(id: string, idx: number, overrides: Partial<UserDoc> = {}): UserDoc {
  return {
    _id: id,
    roles: ["weaver"],
    openidWeaver: `oid_w_${id}`,
    phone: `138${String(10000000 + idx)}`,
    nickname: `织女${idx}`,
    realName: `林织${idx}`,
    weaverNo: `ZJ26${String(1000 + idx)}`,
    pool: "live",
    funnelStage: "approved",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    doudianAddressAlias: `D1-ZJ26${String(1000 + idx)}-林织${idx}`,
    regionCode: "jzh",
    dailyCapacityMin: 300,
    speedFactor: 1.0,
    creditScore: 100,
    acceptingOrders: true,
    shippingMode: "auto_pickup",
    completedOrderCount: 0,
    createdAt: T0 - 30 * DAY_MS,
    updatedAt: T0,
    ...overrides,
  } as UserDoc;
}

function makePkg(id: string, overrides: Partial<OrderPackageDoc> = {}): OrderPackageDoc {
  return {
    _id: id,
    orderIds: [`ord_${id}`],
    externalOrderIds: [`DY_${id}`],
    channel: "douyin_online",
    poolTarget: "live",
    status: "waiting_dispatch",
    totalMin: 60,
    attemptCount: 1,
    itemsSnapshot: [
      {
        skuCode: "SKU-HOT-01",
        qty: 1,
        standardMin: 60,
        yarnBomSnapshot: [{ yarnCode: "YARN-W1", consumedG: 20 }],
        materialCostFen: asFen(200),
        craftFeeFen: asFen(2200),
        yarnPoolAccrualFen: asFen(500),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    dispatchableAt: T0 - 1000,
    version: 1,
    createdAt: T0 - 2000,
    updatedAt: T0,
    ...overrides,
  } as OrderPackageDoc;
}

async function runScenario(id: string, name: string, fn: () => Promise<Record<string, unknown>>): Promise<ScenarioResult> {
  const t0 = performance.now();
  try {
    const metrics = await fn();
    return { id, name, ok: true, ms: Number((performance.now() - t0).toFixed(1)), metrics };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    return { id, name, ok: false, ms: Number((performance.now() - t0).toFixed(1)), metrics: {}, error: message };
  }
}

// ============================================================================
// S1: Flash-Sale Oversell Storm + CSV Concurrency Dedup + 20x Reviewer CAS Race
// ============================================================================
async function scenarioS1(): Promise<Record<string, unknown>> {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);

  // Seed 10 weavers + 1 weaver with EXACTLY 5 ready-stock units
  for (let i = 1; i <= 10; i++) {
    await db.insert(COLLECTIONS.USERS, makeWeaverDoc(`usr_w_${i}`, i, { pool: i <= 5 ? "mp" : "live" }));
  }
  const stockId = weaverStockId("usr_w_1", "SKU-HOT-01");
  await db.insert<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
    _id: stockId,
    weaverId: "usr_w_1",
    skuCode: "SKU-HOT-01",
    availableQty: 5,
    reservedQty: 0,
    reservations: [],
    items: Array.from({ length: 5 }, (_, idx) => ({ sourceType: "cancelled_order" as const, sourcePkgId: `pkg_seed_${idx}`, createdAt: T0 - DAY_MS })),
    oldestCreatedAt: T0 - DAY_MS,
    version: 1,
    updatedAt: T0,
  } as WeaverStockDoc);
  await db.insert<ProductDoc>(COLLECTIONS.PRODUCTS, {
    _id: "prod_hot_ready",
    skuCode: "SKU-HOT-01",
    saleType: "ready_stock",
    title: "现货爆款天真挂件",
    priceFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    etaText: "48小时发",
    isOnSale: true,
    sortOrder: 1,
    coverFileIds: [],
    detailFileIds: [],
    updatedAt: T0,
  } as ProductDoc);

  // 40 distinct buyers race concurrently for 5 ready-stock units
  const buyerCalls = [];
  for (let b = 1; b <= 40; b++) {
    const oid = `oid_buyer_${b}`;
    const phone = `139${String(20000000 + b)}`;
    const { user: buyerUser } = await loginOrMergeUser(db, { app: "mp-buyer", openid: oid, phone, nowUtcMs: T0 });
    const uid = buyerUser._id;
    const addrId = `addr_buyer_${b}`;
    await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
      _id: addrId,
      ownerUserId: uid,
      type: "buyer_recv",
      contactName: `陈买家${b}`,
      contactPhone: phone,
      province: "上海市",
      city: "上海市",
      district: "徐汇区",
      detail: `测试路${b}号`,
      isDefault: true,
      updatedAt: T0,
    } as AddressDoc);
    buyerCalls.push(
      dispatchCloudAction(
        { db, ports, app: "mp-buyer", openid: oid, adminJwtSecret: SECRET, nowUtcMs: T0 },
        "buyer.createOrder",
        { productId: "prod_hot_ready", receiverAddrId: addrId, qty: 1 },
      ),
    );
  }
  const buyResults = await Promise.all(buyerCalls);
  const buySucceeded = buyResults.filter((r) => r.ok).length;
  const buyRejected = buyResults.filter((r) => !r.ok).length;
  const stockAfter = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert.equal(buySucceeded, 5, `Expected exact 5 ready-stock orders, got ${buySucceeded}; firstErr=${JSON.stringify(buyResults.find((r) => !r.ok))}`);
  assert.equal(buyRejected, 35);
  assert.equal(stockAfter?.availableQty, 0);
  assert.equal(stockAfter?.reservedQty, 5);

  // 20x concurrent identical Douyin CSV commit storm -> zero duplicate packages
  const csvRows = Array.from({ length: 10 }, (_, idx) => ({
    externalOrderId: `6950001000${idx + 1}`,
    skuCode: "SKU-HOT-01",
    qty: 1,
    paidFen: 5800,
    province: "浙江省",
    city: "杭州市",
    maskedName: `抖*${idx + 1}`,
    maskedPhone: `137****10${String(idx).padStart(2, "0")}`,
  }));
  const csvStorm = await Promise.all(
    Array.from({ length: 20 }, () =>
      dispatchCloudAction(
        { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
        "admin.commitDouyinCsv",
        { orderRows: csvRows, confirmZeroRefundsToday: true },
      ),
    ),
  );
  assert.ok(csvStorm.every((r) => r.ok), `All idempotent CSV commits should return ok; err=${JSON.stringify(csvStorm.find((r) => !r.ok))}`);
  const douyinPkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.channel === "douyin_online");
  assert.equal(douyinPkgs.length, 10, `Expected exact 10 unique Douyin packages, got ${douyinPkgs.length}`);

  // 20x concurrent reviewer.decide CAS race on a single photo_review card
  const revUpsert = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
    "admin.upsertReviewer",
    { username: "rev_race", displayName: "压测审核员", password: "RevPassword123!" },
  );
  assert.equal(revUpsert.ok, true);
  const revLogin = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_rev_caller", adminJwtSecret: SECRET, nowUtcMs: T0 },
    "reviewer.login",
    { username: "rev_race", password: "RevPassword123!" },
  );
  assert.equal(revLogin.ok, true);
  const revToken = (revLogin.data as { token: string }).token;

  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_race_qc", { assignedWeaverId: "usr_w_6", status: "photo_review" }));
  await db.insert<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "rev_race_01",
    packageId: "pkg_race_qc",
    weaverId: "usr_w_6",
    skuCode: "SKU-HOT-01",
    attemptNo: 1,
    photoSlots: { frontOnScaleCard: "f.jpg", sidePlumpness: "s.jpg" },
    imageHashes: ["h1", "h2"],
    status: "pending",
    slaDeadlineAt: T0 + 12 * HOUR_MS,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
  } as unknown as PhotoReviewDoc);

  const raceDecides = await Promise.all(
    Array.from({ length: 20 }, () =>
      dispatchCloudAction(
        { db, ports, app: "mp-weaver", openid: "oid_rev_caller", reviewerToken: revToken, adminJwtSecret: SECRET, nowUtcMs: T0 + 5000 },
        "reviewer.decide",
        { reviewId: "rev_race_01", verdict: "pass", dwellMs: 3200 },
      ),
    ),
  );
  const qcWins = raceDecides.filter((r) => r.ok).length;
  assert.equal(qcWins, 1, `Expected exactly 1 CAS winner on reviewer.decide, got ${qcWins}`);

  return {
    readyStock40Race: { succeeded: buySucceeded, rejected: buyRejected, remainingAvail: stockAfter?.availableQty },
    douyinCsv20xStorm: { uniquePackages: douyinPkgs.length },
    reviewer20xCasRace: { winners: qcWins, conflictsRejected: 20 - qcWins },
  };
}

// ============================================================================
// S2: Adversarial Refunds + Overdraft Attack + 0-Mismatch Double-Entry Ledger
// ============================================================================
async function scenarioS2(): Promise<Record<string, unknown>> {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);

  const { user: s2User } = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_s2", phone: "13810000201", nowUtcMs: T0 - 30 * DAY_MS });
  const wid = s2User._id;
  const encCardS2 = encryptBankCard("6222021202001234567", BANK_KEY).encrypted;
  await db.put(COLLECTIONS.USERS, {
    ...makeWeaverDoc(wid, 201, { bankCardEncrypted: encCardS2 }),
    ...s2User,
    roles: ["weaver"],
    funnelStage: "approved",
    pool: "live",
    doudianAddrSyncState: "synced",
    bankCardEncrypted: encCardS2,
  });
  await recordWeaverDeposit(db, wid, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 - 10 * DAY_MS);

  // Accrue 2 settled packages: payable = 2*(2200+300) = 5000 fen; yarnPool = 2*500 = 1000 fen
  await accrueSettledPackage(db, {
    packageId: "pkg_s2_a", weaverId: wid, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: T0 - 5 * DAY_MS,
  });
  await accrueSettledPackage(db, {
    packageId: "pkg_s2_b", weaverId: wid, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: T0 - 4 * DAY_MS,
  });

  // 10x concurrent yarn-claim overdraft storm (each tries to claim 3 skeins = 1500 fen > 1000 fen pool!)
  const yarnOverdraftCalls = await Promise.all(
    Array.from({ length: 10 }, () =>
      dispatchCloudAction(
        { db, ports, app: "mp-weaver", openid: "oid_w_s2", adminJwtSecret: SECRET, nowUtcMs: T0 },
        "weaver.submitYarnClaim",
        { items: [{ yarnCode: "YARN-W1", qty: 3 }], sendAddrId: "addr_s2_w" },
      ),
    ),
  );
  assert.equal(yarnOverdraftCalls.filter((r) => r.ok).length, 0, "Yarn overdraft must be 100% rejected");

  // Add enough yarn pool for 1 valid claim (total pool = 2500 fen) and fire 10 concurrent claims of 3 skeins (1500 fen + ship)
  await accrueSettledPackage(db, {
    packageId: "pkg_s2_c", weaverId: wid, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(2000), weaverShipShareFen: asFen(300), nowUtcMs: T0 - 2 * DAY_MS,
  });
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
    _id: "addr_s2_w", ownerUserId: wid, type: "weaver_send",
    contactName: "林织201", contactPhone: "13810000201", province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚1号",
    isDefault: true, updatedAt: T0,
  } as AddressDoc);

  const raceClaims = await Promise.all(
    Array.from({ length: 10 }, () =>
      dispatchCloudAction(
        { db, ports, app: "mp-weaver", openid: "oid_w_s2", adminJwtSecret: SECRET, nowUtcMs: T0 },
        "weaver.submitYarnClaim",
        { items: [{ yarnCode: "YARN-W1", qty: 3 }], sendAddrId: "addr_s2_w" },
      ),
    ),
  );
  const claimWins = raceClaims.filter((r) => r.ok).length;
  assert.ok(claimWins >= 1 && claimWins <= 2, `Expected bounded valid claims without overdraft, got ${claimWins}; firstErr=${JSON.stringify(raceClaims.find((r) => !r.ok))}`);
  const accList = await db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { userId: wid });
  assert.ok((accList[0]?.yarnPoolBalanceFen ?? -1) >= 0, "Yarn pool balance must never go negative");

  // Two-stage Douyin return station flow (50% advance + resale completion)
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s2_ret", {
    assignedWeaverId: wid, status: "signed", externalOrderIds: ["DY_RET_S2_01"],
  }));
  const r1 = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
    "admin.recordDouyinReturnAtStation",
    { externalOrderId: "DY_RET_S2_01", packageId: "pkg_s2_ret", returnTrackingNo: "ZT9988776655", inspectionPassed: true },
  );
  assert.equal(r1.ok, true, `recordDouyinReturnAtStation failed: ${JSON.stringify(r1)}`);
  const refundId = (r1.data as { refund?: { _id: string }; refundId?: string }).refund?._id ?? (r1.data as { refundId?: string }).refundId;
  assert.ok(refundId);
  const r2 = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 + DAY_MS },
    "admin.completeReturnStationResale",
    { refundId, resaleOrderId: "DY_RESALE_01" },
  );
  assert.equal(r2.ok, true, `completeReturnStationResale failed: ${JSON.stringify(r2)}`);

  // Verify 0 mismatch across both full & incremental ledger reconciliation
  const recFull = await reconcileAllWeaverAccounts(db, [wid], { incremental: false, nowUtcMs: T0 + 2 * DAY_MS });
  const recInc = await reconcileAllWeaverAccounts(db, [wid], { incremental: true, nowUtcMs: T0 + 2 * DAY_MS + 1000 });
  assert.equal(recFull.ok, true);
  assert.equal(recInc.ok, true);
  assert.equal(recFull.mismatches.length, 0);

  return {
    overdraftStormRejected: 10,
    concurrentClaimRaceWins: claimWins,
    finalYarnPoolFen: accList[0]?.yarnPoolBalanceFen,
    returnStationTwoStageOk: true,
    ledgerMismatches: recFull.mismatches.length,
  };
}

// ============================================================================
// S3: Out-of-Order Logistics Webhooks + Forged Sign + 16:45 Cutoff + Loss/Claim
// ============================================================================
async function scenarioS3(): Promise<Record<string, unknown>> {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);
  await db.insert(COLLECTIONS.USERS, makeWeaverDoc("usr_w_s3", 301));

  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s3_oo", {
    assignedWeaverId: "usr_w_s3", channel: "mp_wechat", poolTarget: "mp", status: "ready_to_ship",
  }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: "ship_pkg_s3_oo",
    packageId: "pkg_s3_oo",
    fulfillMode: "kuaidi100_pickup",
    kd100TaskId: "kd_task_s3",
    status: "pickup_scheduled",
    pickupRetryCount: 0,
    version: 1,
    updatedAt: T0,
  } as ShipmentDoc);

  const sendKd = (paramObj: Record<string, unknown>, signOverride?: string) => {
    const paramRaw = JSON.stringify(paramObj);
    const sign = signOverride ?? computeKuaidi100Signature(paramRaw, KD_SALT);
    return dispatchCloudAction(
      { db, ports, invocationSource: "http_gateway", webhookSecrets: { kuaidi100Salt: KD_SALT }, adminJwtSecret: SECRET, nowUtcMs: T0 + 1000 },
      "webhook.kuaidi100",
      { paramRaw, sign },
    );
  };

  // 1) Forged signature MUST be rejected
  const forged = await sendKd({ taskId: "kd_task_s3", kuaidinum: "ZT1234567890", status: "10" }, "BAD_SIGNATURE");
  assert.equal(forged.ok, false);
  assert.equal(forged.code, ERROR_CODES.FORBIDDEN);

  // 2) Out-of-order status=13 (signed) arrives BEFORE status=10 (picked up)
  const ooSigned = await sendKd({ taskId: "kd_task_s3", packageId: "pkg_s3_oo", kuaidinum: "ZT1234567890", kuaidicom: "zhongtong", status: "13" });
  assert.equal(ooSigned.ok, true, `ooSigned failed: ${JSON.stringify(ooSigned)}`);
  // 3) Delayed status=10 + duplicate status=15 settled freight (¥3.50 = 350 fen)
  const latePickup = await sendKd({ taskId: "kd_task_s3", packageId: "pkg_s3_oo", kuaidinum: "ZT1234567890", kuaidicom: "zhongtong", status: "10" });
  assert.equal(latePickup.ok, true, `latePickup failed: ${JSON.stringify(latePickup)}`);
  const fee1 = await sendKd({ taskId: "kd_task_s3", packageId: "pkg_s3_oo", kuaidinum: "ZT1234567890", kuaidicom: "zhongtong", status: "15", freight: "3.50" });
  const fee2 = await sendKd({ taskId: "kd_task_s3", packageId: "pkg_s3_oo", kuaidinum: "ZT1234567890", kuaidicom: "zhongtong", status: "15", freight: "3.50" });
  assert.equal(fee1.ok, true, `fee1 failed: ${JSON.stringify(fee1)}`);
  assert.equal(fee2.ok, true, `fee2 failed: ${JSON.stringify(fee2)}`);

  const pkgAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_s3_oo");
  const shipAfter = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_pkg_s3_oo");
  assert.equal(pkgAfter?.status, "signed", "Package must remain signed after late pickup callback");
  assert.equal(shipAfter?.shippingCostFen, 350);

  // 4) 16:45 CST cutoff & urgent JD relay boundary
  const preCutoff = new Date("2025-12-10T16:30:00+08:00").getTime();
  const postCutoff = new Date("2025-12-10T16:50:00+08:00").getTime();
  const normalPost = computeDoudianPickupSchedule({ nowUtcMs: postCutoff, promisedShipDeadlineAt: postCutoff + 48 * HOUR_MS });
  const urgentPost = computeDoudianPickupSchedule({ nowUtcMs: postCutoff, promisedShipDeadlineAt: postCutoff + 6 * HOUR_MS });
  const normalPre = computeDoudianPickupSchedule({ nowUtcMs: preCutoff, promisedShipDeadlineAt: preCutoff + 48 * HOUR_MS });
  assert.equal(normalPost.isDeferredToTomorrow, true);
  assert.equal(urgentPost.preferJdUrgentRelay, true);
  assert.equal(normalPre.isDeferredToTomorrow, false);

  // 5) In-transit package logistics loss + partial courier claim recovery
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s3_loss", { assignedWeaverId: "usr_w_s3", status: "shipped" }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: "ship_pkg_s3_loss", packageId: "pkg_s3_loss", fulfillMode: "douyin_online", trackingNo: "ZT_LOST_999",
    status: "in_transit", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);
  const lossRes = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 + DAY_MS },
    "admin.recordPackageLogisticsLoss",
    { packageId: "pkg_s3_loss", reason: "中转仓丢件" },
  );
  assert.equal(lossRes.ok, true, `lossRes failed: ${JSON.stringify(lossRes)}`);
  const lossRefundId = (lossRes.data as { _id: string })._id;
  const claimRes = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 + 2 * DAY_MS },
    "admin.recordCourierClaimRecovery",
    { refundId: lossRefundId, claimedFen: 1800, claimRefNo: "CLM-S3-01" },
  );
  assert.equal(claimRes.ok, true, `claimRes failed: ${JSON.stringify(claimRes)}`);

  // 6) Cross-page split shipping bills + cancelled refund skip
  const billParse = parseDoudianShippingBillJson({
    data: {
      list: [
        { chargeNo: "79210000111111", settlementAmount: -300, extendMap: { biz_no: "79210000111111", charge_node: "ONLINE-DELIVER_Order_Canceled" } },
        { chargeNo: "79210000222222", settlementAmount: 300, extendMap: { biz_no: "79210000222222" } },
        { chargeNo: "79210000222222", settlementAmount: 80, extendMap: { biz_no: "79210000222222" } },
      ],
    },
  });
  assert.equal(billParse.cancelledRefundRowsSkipped, 1);
  assert.equal(billParse.bills.length, 2);
  assert.equal(billParse.bills.reduce((sum, b) => sum + b.totalCostFen, 0), 380);

  return {
    forgedWebhookRejected: true,
    outOfOrderFinalStatus: pkgAfter?.status,
    settledFreightFen: shipAfter?.shippingCostFen,
    cutoffChecksPassed: true,
    lossAndClaimRecoveryOk: true,
    splitBillNetFen: billParse.bills.reduce((sum, b) => sum + b.totalCostFen, 0),
  };
}

// ============================================================================
// S4: QC Rework Escalation + Skip-Review Guard + Weaver Exit Gate & Deposit Refund
// ============================================================================
async function scenarioS4(): Promise<Record<string, unknown>> {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);

  const { user: s4User } = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_s4", phone: "13810000401", nowUtcMs: T0 - 30 * DAY_MS });
  const wid = s4User._id;
  await db.put(COLLECTIONS.USERS, {
    ...makeWeaverDoc(wid, 401),
    ...s4User,
    roles: ["weaver"],
    funnelStage: "approved",
    pool: "live",
    doudianAddrSyncState: "synced",
  });
  await recordWeaverDeposit(db, wid, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 - 20 * DAY_MS);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s4_active", { assignedWeaverId: wid, status: "making", reviewMode: "skip" }));

  // 1) Skip-review without seal photo MUST fail
  const badSkip = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_s4", adminJwtSecret: SECRET, nowUtcMs: T0 },
    "weaver.submitFinishedWork",
    {
      packageId: "pkg_s4_active",
      photoSlots: { frontOnScaleCard: "f1.jpg", sidePlumpness: "s1.jpg" },
      imageHashes: ["h_a", "h_b"],
      bagStickerCode: "BAG-S4-001",
    },
  );
  assert.equal(badSkip.ok, false);

  // 2) Weaver with active in-hand package MUST NOT be able to exit cleanly
  const blockedExit = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_s4", adminJwtSecret: SECRET, nowUtcMs: T0 },
    "weaver.requestExit",
    { reason: "家里有事" },
  );
  assert.equal(blockedExit.ok, false);

  // 3) Clear active package to settled, then requestExit succeeds and refunds 200-Yuan deposit cleanly
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_s4_active");
  await db.put(COLLECTIONS.ORDER_PACKAGES, { ...pkg!, status: "settled", updatedAt: T0 + 1000 });
  const exitOk = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_s4", adminJwtSecret: SECRET, nowUtcMs: T0 + 2000 },
    "weaver.requestExit",
    { reason: "正常退场" },
  );
  assert.equal(exitOk.ok, true, `exitOk failed: ${JSON.stringify(exitOk)}`);
  const rec = await reconcileAllWeaverAccounts(db, [wid], { incremental: false, nowUtcMs: T0 + 3000 });
  assert.equal(rec.ok, true);

  return { skipGuardBlocked: true, exitBlockedWhileBusy: true, cleanExitLedgerZeroMismatch: rec.ok };
}

// ============================================================================
// S5: 500-Slot Wall (D1 Full -> D2 Spillover) + Tax-Brake 80k/95k + Entity Switch
// ============================================================================
async function scenarioS5(): Promise<Record<string, unknown>> {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);

  // Seed 499 live synced weavers on D1
  for (let i = 1; i <= 499; i++) {
    await db.insert(COLLECTIONS.USERS, makeWeaverDoc(`usr_d1_${i}`, 500 + i, {
      doudianShopId: "D1",
      doudianAddrSyncState: "synced",
    }));
  }
  // Seed 2 MP weavers ready to promote (with weaver_send addresses)
  await db.insert(COLLECTIONS.USERS, makeWeaverDoc("usr_mp_p1", 1501, { pool: "mp", doudianShopId: undefined, doudianAddrSyncState: undefined }));
  await db.insert(COLLECTIONS.USERS, makeWeaverDoc("usr_mp_p2", 1502, { pool: "mp", doudianShopId: undefined, doudianAddrSyncState: undefined }));
  for (const [uid, idx] of [["usr_mp_p1", 1], ["usr_mp_p2", 2]] as const) {
    await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
      _id: `addr_${uid}`, ownerUserId: uid, type: "weaver_send",
      contactName: `促活织女${idx}`, contactPhone: `1381000150${idx}`, province: "浙江省", city: "杭州市", district: "余杭区", detail: `良渚${idx}号`,
      isDefault: true, updatedAt: T0,
    } as AddressDoc);
  }

  const p1 = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
    "admin.promoteWeaverPool",
    { userId: "usr_mp_p1", pool: "live", doudianShopId: "D1" },
  );
  assert.equal(p1.ok, true, `500th slot on D1 must succeed: ${JSON.stringify(p1)}`);

  const p2FailD1 = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
    "admin.promoteWeaverPool",
    { userId: "usr_mp_p2", pool: "live", doudianShopId: "D1" },
  );
  assert.equal(p2FailD1.ok, false, "501st slot on D1 must be hard-blocked");

  const p2OkD2 = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
    "admin.promoteWeaverPool",
    { userId: "usr_mp_p2", pool: "live", doudianShopId: "D2" },
  );
  assert.equal(p2OkD2.ok, true, `Spillover promotion to D2 must succeed: ${JSON.stringify(p2OkD2)}`);

  // Tax-brake boundaries (sole_prop: warn 80k, brake 95k)
  const brakeNormal = computeTaxBrakeSafeStock({
    baseSafeQty: 20, readyStockQty: 4, unitPriceFen: 5000,
    currentMonthSalesFen: 7_000_000, warnThresholdFen: 8_000_000, hardStopFen: 9_500_000,
  });
  const brakeThrottle = computeTaxBrakeSafeStock({
    baseSafeQty: 20, readyStockQty: 4, unitPriceFen: 5000,
    currentMonthSalesFen: 8_500_000, warnThresholdFen: 8_000_000, hardStopFen: 9_500_000,
  });
  const brakeStop = computeTaxBrakeSafeStock({
    baseSafeQty: 20, readyStockQty: 4, unitPriceFen: 5000,
    currentMonthSalesFen: 9_600_000, warnThresholdFen: 8_000_000, hardStopFen: 9_500_000,
  });
  assert.equal(brakeNormal.brakeLevel, "normal");
  assert.equal(brakeThrottle.brakeLevel, "throttle");
  assert.equal(brakeStop.brakeLevel, "hard_stop");
  assert.equal(brakeStop.adjustedSafeQty, 4, "Hard stop must preserve existing ready stock while stopping new MTO");

  // Cross-MP identity merge surviving company openid reset via phone
  const uFirst = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_old_soleprop", phone: "13688889999", nowUtcMs: T0 });
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "authMigration", value: { allowOpenidRebind: true }, updatedAt: T0 });
  const uAfter = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_new_ltd", phone: "13688889999", allowOpenidRebind: true, nowUtcMs: T0 + 1000 });
  assert.equal(uFirst.user._id, uAfter.user._id, "Internal usr_* ID must survive entity openid migration");

  return {
    d1At500Blocked501st: true,
    d2SpilloverSucceeded: true,
    taxBrakeModes: [brakeNormal.brakeLevel, brakeThrottle.brakeLevel, brakeStop.brakeLevel],
    hardStopPreservedReadyStock: brakeStop.adjustedSafeQty,
    openidMigrationPreservedUserId: true,
  };
}

// ============================================================================
// S6: 14-Day Settlement Batch + Partial Bank Transfer Failure + Void & Re-export
// ============================================================================
async function scenarioS6(): Promise<Record<string, unknown>> {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);

  const weaverIds: string[] = [];
  for (let i = 1; i <= 10; i++) {
    const wid = `usr_w_s6_${i}`;
    weaverIds.push(wid);
    await db.insert(COLLECTIONS.USERS, makeWeaverDoc(wid, 600 + i, {
      bankCardEncrypted: encryptBankCard(`62220212020060000${String(i).padStart(2, "0")}`, BANK_KEY).encrypted,
    }));
    await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_s6_${i}`, {
      assignedWeaverId: wid, status: "settled_ready", updatedAt: T0 - 15 * DAY_MS,
    }));
    await accrueSettledPackage(db, {
      packageId: `pkg_s6_${i}`, weaverId: wid, craftFeeFen: asFen(3000), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: T0 - 15 * DAY_MS,
    });
  }

  // Export bank payout batch (all 10 weavers, 3300 fen each = 33000 fen)
  const exp1 = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, bankCryptoSecret: BANK_KEY, nowUtcMs: T0 },
    "admin.exportBankPayoutCsv",
    {},
  );
  assert.equal(exp1.ok, true, `exportBankPayoutCsv failed: ${JSON.stringify(exp1)}`);
  const exp1Data = exp1.data as { batchId: string; payeeCount: number };
  assert.equal(exp1Data.payeeCount, 10);

  // Confirm with 2 failed transfers -> 8 paid (payable=0), 2 failed (payable preserved at 3300!)
  const conf1 = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, bankCryptoSecret: BANK_KEY, nowUtcMs: T0 + HOUR_MS },
    "admin.confirmBankPayoutPaid",
    {
      batchId: exp1Data.batchId,
      failedWeaverIds: ["usr_w_s6_9", "usr_w_s6_10"],
      failReasons: { usr_w_s6_9: "卡号户名不符", usr_w_s6_10: "二类卡限额" },
    },
  );
  assert.equal(conf1.ok, true, `confirmBankPayoutPaid failed: ${JSON.stringify(conf1)}`);

  const accPaid = (await db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { userId: "usr_w_s6_1" }))[0];
  const accFailed = (await db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { userId: "usr_w_s6_9" }))[0];
  assert.equal(accPaid?.payableBalanceFen, 0);
  assert.equal(accFailed?.payableBalanceFen, 3000);

  // Re-export next batch -> picks up ONLY the 2 failed weavers, then void batch cleanly
  const exp2 = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, bankCryptoSecret: BANK_KEY, nowUtcMs: T0 + DAY_MS },
    "admin.exportBankPayoutCsv",
    {},
  );
  assert.equal(exp2.ok, true, `exp2 failed: ${JSON.stringify(exp2)}`);
  const exp2Data = exp2.data as { batchId: string; payeeCount: number };
  assert.equal(exp2Data.payeeCount, 2, "Re-export must pick up exact 2 previously failed weavers");

  const voidRes = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, bankCryptoSecret: BANK_KEY, nowUtcMs: T0 + DAY_MS + HOUR_MS },
    "admin.voidSettlementBatch",
    { batchId: exp2Data.batchId, reason: "等织女换一类卡重导" },
  );
  assert.equal(voidRes.ok, true);

  const rec = await reconcileAllWeaverAccounts(db, weaverIds, { incremental: false, nowUtcMs: T0 + 2 * DAY_MS });
  assert.equal(rec.ok, true);
  assert.equal(rec.mismatches.length, 0);

  return {
    initialBatchPayees: 10,
    partialPaidCount: 8,
    partialFailedPreservedFen: accFailed?.payableBalanceFen,
    retryBatchPayees: exp2Data.payeeCount,
    voidBatchOk: true,
    ledgerMismatches: rec.mismatches.length,
  };
}

// ============================================================================
// S7: Workstation 5-Lock Dispatch Adversarial Storm + 300-Task WAL Crash Chaos
// ============================================================================
async function scenarioS7(): Promise<Record<string, unknown>> {
  // Part A: Multi-page address book + Lock 2 default-address protection
  const mergedBook = mergeDoudianAddressBookResponses([
    { url: "https://fxg.jinritemai.com/address/list?page=1", body: { data: { total: 2, list: [{ id: "a1", user_name: "默认退货仓", is_default: 1, is_send_default: 1 }] } } },
    { url: "https://fxg.jinritemai.com/address/list?page=2", body: { data: { total: 2, list: [{ id: "a2", user_name: "D1-ZJ26701-林织701", is_default: 0, is_send_default: 0 }] } } },
  ]);
  const lockDefault = evaluateJsonAddressDeleteLocks({
    targetWeaverNo: "默认退货仓",
    inFlightPackageCount: 0,
    book: mergedBook,
  });
  assert.equal(lockDefault.safeToDelete, false, "Default return address MUST be blocked by Lock 2");

  // Part B: 5-lock dispatch wave under live refund + mixed-freight trap + double-snapshot drift
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);
  await db.insert(COLLECTIONS.USERS, makeWeaverDoc("usr_w_s7", 701));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s7_1", {
    assignedWeaverId: "usr_w_s7", status: "ready_to_ship", externalOrderIds: ["DY_S7_CLEAN"],
  }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: "ship_pkg_s7_1", packageId: "pkg_s7_1", fulfillMode: "douyin_online",
    doudianAddressAlias: "D1-ZJ261701-林织701", dispatchEligibleAt: T0 - 1000, status: "ready_to_ship", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);

  const cloudClient: WorkstationCloudClient = {
    async invoke<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      const res = await dispatchCloudAction(
        { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
        action,
        payload,
      );
      if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
      return res.data as T;
    },
  };

  let dispatchAttempts = 0;
  const fakeTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      if (pageUrl.includes("aftersale")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { total: 0, list: [] } } }],
        };
      }
      if (pageUrl.includes("order/list")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { code: 0, data: [] } }],
        };
      }
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeCloneListing() { throw new Error("unused"); },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
    async executeOnlinePostGroup() {
      dispatchAttempts++;
      // Mixed-freight trap: [¥2.80, ¥9.50] exceeds per-package cap even though average is ¥6.15!
      return {
        ok: false,
        submitted: false,
        firstSnapshot: {
          selectedOrderIds: ["DY_S7_CLEAN"],
          matchedAddressOptions: ["D1-ZJ261701-林织701"],
          selectedAddressText: "D1-ZJ261701-林织701",
          selectedCarrierText: "中通快递",
          estimatedFreightFen: 1230,
          perPackageFreightFen: [280, 950],
          blockingAlerts: ["单包运费超限：¥9.50 > ¥7.00"],
          rowRefundedOrderIds: [],
        },
        capturedTrackingNos: [],
        error: "单包运费超限：¥9.50 > ¥7.00",
      };
    },
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-s7-"));
  try {
    const ws = createWorkstationServer({
      transport: fakeTransport,
      cloudClient,
      statePath: path.join(tmpDir, "state.json"),
      waybillRetryDelaysMs: [0],
    });
    const wave = await ws.engine.executeDispatchWave({ mode: "full_auto", singleWeaverId: "usr_w_s7" });
    assert.equal(wave.dispatchedWeavers, 0, "Mixed-freight trap must block submit");
    assert.equal(wave.blockedExceptions, 1, "Mixed-freight trap must record 1 blocked exception");

    // Part C: 300-task WAL burst + 5 simulated crashes + auth/captcha breaker + dead-letter replay
    let clock = T0;
    const queuePath = path.join(tmpDir, "queue.json");
    const ran = new Map<string, number>();
    let authTrip = false;
    let captchaTrip = false;
    const permFail = new Set(["k_140", "k_141", "k_142", "k_143", "k_144"]);
    const makeExec = () => async (t: { idempotencyKey: string }) => {
      if (!authTrip && t.idempotencyKey === "k_030") { authTrip = true; throw new Error("AUTH_EXPIRED"); }
      if (!captchaTrip && t.idempotencyKey === "k_080") { captchaTrip = true; throw new Error("CAPTCHA_REQUIRED"); }
      if (permFail.has(t.idempotencyKey)) throw new Error("upstream 503");
      ran.set(t.idempotencyKey, (ran.get(t.idempotencyKey) ?? 0) + 1);
      return { ok: true };
    };
    const q1 = new WorkstationTaskQueue({ queuePath, retryBackoffMs: [50, 100], maxAttempts: 3, maxRetainedTasks: 400, nowFn: () => clock, executor: makeExec() });
    for (let i = 1; i <= 150; i++) {
      const k = `k_${String(i).padStart(3, "0")}`;
      q1.enqueue({ kind: "sync_orders", idempotencyKey: k });
      q1.enqueue({ kind: "sync_orders", idempotencyKey: k }); // 150 duplicates = 300 total enqueues
    }
    await q1.drain(); // hits auth
    assert.equal(q1.getSnapshot().breakerState, "paused_auth");
    q1.resume();
    await q1.drain(); // hits captcha
    assert.equal(q1.getSnapshot().breakerState, "paused_captcha");
    q1.resume();

    // Inject 5 crashed `running` tasks on disk and reboot
    const raw = JSON.parse(fs.readFileSync(queuePath, "utf8")) as { tasks: Array<{ status: string }> };
    let crashed = 0;
    for (const t of raw.tasks) if (t.status === "queued" && crashed < 5) { t.status = "running"; crashed++; }
    fs.writeFileSync(queuePath, JSON.stringify(raw), "utf8");

    const q2 = new WorkstationTaskQueue({ queuePath, retryBackoffMs: [50, 100], maxAttempts: 3, maxRetainedTasks: 400, nowFn: () => clock, executor: makeExec() });
    for (let s = 0; s < 5; s++) { clock += 200; await q2.drain(); }
    assert.equal(q2.getSnapshot().counts.dead_letter, 5);
    permFail.clear();
    q2.resume();
    await q2.drain();
    assert.equal(q2.getSnapshot().counts.succeeded, 150);
    assert.equal([...ran.values()].filter((v) => v !== 1).length, 0);

    return {
      lock2BlockedDefaultAddress: true,
      mixedFreightBlockedSubmit: wave.dispatchedWeavers === 0 && wave.blockedExceptions === 1 && dispatchAttempts === 1,
      wal300BurstConverged: 150,
      walCrashesRecovered: crashed,
      walDuplicateExecutions: 0,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ============================================================================
// S8: CircuitBreaker 100-Call Meltdown + Multi-Signal Health Canary Matrix
// ============================================================================
async function scenarioS8(): Promise<Record<string, unknown>> {
  let clock = T0;
  const cb = new CircuitBreaker({ name: "kd100_gateway", failureThreshold: 5, cooldownMs: 1000, now: () => clock });
  let upstream = 0;
  let shed = 0;
  for (let i = 0; i < 5; i++) await cb.execute(async () => { upstream++; throw new Error("ECONNRESET"); }).catch(() => {});
  await Promise.all(
    Array.from({ length: 95 }, () =>
      cb.execute(async () => { upstream++; return 1; }).catch((e: any) => {
        if (e?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR) shed++;
      }),
    ),
  );
  assert.equal(upstream, 5);
  assert.equal(shed, 95);
  clock += 1001;
  // Half-open probe fails -> immediately re-opens!
  await cb.execute(async () => { upstream++; throw new Error("still down"); }).catch(() => {});
  assert.equal(cb.getState().state, "open");
  clock += 1001;
  // Half-open probe succeeds -> closes cleanly!
  await cb.execute(async () => { upstream++; return "ok"; });
  assert.equal(cb.getState().state, "closed");

  // Multi-signal health canary matrix: DLQ red + manualBacklog red + doudianSlots red + ledger red
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  for (let i = 1; i <= 10; i++) {
    await recordDeadLetter(db, { service: "wxpay", operation: "refund", targetId: `r_${i}`, errorMessage: "502", nowUtcMs: T0 });
  }
  for (let i = 1; i <= 20; i++) {
    await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_mh_${i}`, { status: "manual_hold" }));
  }
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "dailyReconcile", value: { ok: false, mismatchCount: 2, reconciledAt: T0 }, updatedAt: T0 });

  const red = await dispatchCloudAction(
    { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
    "admin.systemHealthCheck",
    {},
  );
  assert.equal(red.ok, true);
  const d = red.data as { healthy: boolean; status: string; checks: Record<string, { status: string }> };
  assert.equal(d.healthy, false);
  assert.equal(d.status, "red");
  assert.equal(d.checks.ledgerReconcile?.status, "red");
  assert.equal(d.checks.deadLetters?.status, "red");
  assert.equal(d.checks.manualBacklog?.status, "red");

  return {
    breakerShed95Of100: shed,
    halfOpenReopenAndRecoverOk: true,
    canaryDetectedAll3RedSignals: true,
  };
}

// ============================================================================
// S9: 10,000-Record Database Scaling Proof (Zero Full-Scan Regression)
// ============================================================================
async function scenarioS9(): Promise<Record<string, unknown>> {
  const inner = new InMemoryDb();
  const reads: Record<string, number> = {};
  const db: DbAdapter = {
    async get<T extends { _id: string }>(c: any, id: string): Promise<T | null> { const r = await inner.get<T>(c, id); reads[c] = (reads[c] ?? 0) + (r ? 1 : 0); return r; },
    async find<T extends { _id: string }>(c: any, p: (doc: T) => boolean): Promise<T[]> { const r = await inner.find<T>(c, p); reads[c] = (reads[c] ?? 0) + r.length; return r; },
    async findWhere<T extends { _id: string }>(c: any, f: any, fb?: any, o?: any): Promise<T[]> { const r = await inner.findWhere<T>(c, f, fb, o); reads[c] = (reads[c] ?? 0) + r.length; return r; },
    insert: (c, d) => inner.insert(c, d),
    put: (c, d) => inner.put(c, d),
    atomicUpdate: (c, id, g, m) => inner.atomicUpdate(c, id, g, m),
    remove: (c, id) => inner.remove(c, id),
    transaction: (fn) => inner.transaction(fn),
  };
  const resetReads = () => { for (const k of Object.keys(reads)) delete reads[k]; };
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(inner);

  const WEAVERS = 400;
  const HIST_PKGS = 10_000;
  const ACTIVE_PKGS = 25;
  const WAITING_FUNNELS = 100;

  const completedCount = new Map<string, number>();
  for (let i = 1; i <= WEAVERS; i++) {
    const wid = `usr_10k_${i}`;
    completedCount.set(wid, 0);
    await inner.insert(COLLECTIONS.USERS, makeWeaverDoc(wid, 2000 + i, {
      funnelStage: i <= 300 ? "approved" : "wait_capacity",
      doudianShopId: i <= 200 ? "D1" : "D2",
    }));
    if (i > 300) {
      await inner.insert<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
        _id: `fun_${wid}`, userId: wid, stage: "wait_capacity", version: 1, createdAt: T0 - 5 * DAY_MS, updatedAt: T0,
      } as unknown as RecruitFunnelDoc);
    }
  }

  for (let i = 1; i <= HIST_PKGS; i++) {
    const wid = `usr_10k_${((i - 1) % WEAVERS) + 1}`;
    const ts = T0 - Math.floor(((HIST_PKGS - i) / HIST_PKGS) * 180 * DAY_MS);
    completedCount.set(wid, (completedCount.get(wid) ?? 0) + 1);
    await inner.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_10k_${i}`, {
      assignedWeaverId: wid, status: "settled", updatedAt: ts,
    }));
    await accrueSettledPackage(inner, {
      packageId: `pkg_10k_${i}`, weaverId: wid, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: ts,
    });
  }
  for (const [wid, cnt] of completedCount.entries()) {
    const u = await inner.get<UserDoc>(COLLECTIONS.USERS, wid);
    if (u) await inner.put(COLLECTIONS.USERS, { ...u, completedOrderCount: cnt });
  }
  for (let i = 1; i <= ACTIVE_PKGS; i++) {
    await inner.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_10k_act_${i}`, { assignedWeaverId: `usr_10k_${i}`, status: "making" }));
  }

  const wIds = [...completedCount.keys()];
  const tFull = performance.now();
  const rFull = await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: T0 + 1000 });
  const fullMs = Number((performance.now() - tFull).toFixed(2));
  assert.equal(rFull.ok, true);
  assert.equal(rFull.entriesScanned, HIST_PKGS);

  // Day+1: add 100 new daily entries -> incremental scan must read ~101 instead of 10,100!
  const T_NEXT = T0 + DAY_MS;
  for (let i = 1; i <= 100; i++) {
    await accrueSettledPackage(inner, {
      packageId: `pkg_10k_d2_${i}`, weaverId: `usr_10k_${i}`, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: T_NEXT + i * 1000,
    });
  }
  const tInc = performance.now();
  const rInc = await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: T_NEXT + 200_000 });
  const incMs = Number((performance.now() - tInc).toFixed(2));
  const fullScanned = rFull.entriesScanned ?? 0;
  const incScanned = rInc.entriesScanned ?? 0;
  assert.equal(rInc.ok, true);
  assert.ok(incScanned <= 105, `Expected <=105 entries scanned, got ${incScanned}`);

  const callAdmin = (action: string, nowUtcMs = T_NEXT + 300_000) =>
    dispatchCloudAction({ db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs }, action, {});

  resetReads();
  const tLw = performance.now();
  const lw = await callAdmin("admin.listWeavers");
  const lwMs = Number((performance.now() - tLw).toFixed(2));
  assert.equal(lw.ok, true);
  const lwPkgReads = reads[COLLECTIONS.ORDER_PACKAGES] ?? 0;
  assert.equal(lwPkgReads, ACTIVE_PKGS);

  resetReads();
  const tRecruit = performance.now();
  const rc = await callAdmin("admin.getRecruitAdminState");
  const rcMs = Number((performance.now() - tRecruit).toFixed(2));
  assert.equal(rc.ok, true);
  const rcUserReads = reads[COLLECTIONS.USERS] ?? 0;
  assert.equal(rcUserReads, WAITING_FUNNELS);

  resetReads();
  await callAdmin("admin.getAnalyticsSummary", T_NEXT + 310_000);
  const coldPkgReads = reads[COLLECTIONS.ORDER_PACKAGES] ?? 0;
  resetReads();
  const tAnWarm = performance.now();
  await callAdmin("admin.getAnalyticsSummary", T_NEXT + 360_000);
  const anWarmMs = Number((performance.now() - tAnWarm).toFixed(2));
  const warmPkgReads = reads[COLLECTIONS.ORDER_PACKAGES] ?? 0;
  assert.equal(warmPkgReads, 0);

  return {
    records: { weavers: WEAVERS, packages: HIST_PKGS + ACTIVE_PKGS, ledgerEntries: HIST_PKGS + 100 },
    reconcile: {
      fullScanEntries: fullScanned, fullMs,
      incrementalEntries: incScanned, incMs,
      scanSavedPct: Number((((fullScanned - incScanned) / fullScanned) * 100).toFixed(1)),
    },
    listWeavers: { ms: lwMs, pkgReads: lwPkgReads, totalPkgs: HIST_PKGS + ACTIVE_PKGS },
    recruitAdminState: { ms: rcMs, userReads: rcUserReads, totalUsers: WEAVERS },
    analyticsSummary: { coldPkgReads, warmPkgReads, warmMs: anWarmMs },
  };
}

// ============================================================================
// S10: 5-Stage Aftersale Concurrency Storm (20x Races + 7d Freeze + Ledger Parity)
// ============================================================================
async function scenarioS10(): Promise<Record<string, unknown>> {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);

  await db.insert(COLLECTIONS.LEDGER_ACCOUNTS, {
    _id: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH,
    name: "对公银行户",
    category: "asset",
    balanceFen: asFen(5_000_000),
    updatedAt: T0,
  });

  const weaverIds: string[] = [];
  for (let i = 1; i <= 10; i++) {
    const wid = `usr_w_s10_${i}`;
    weaverIds.push(wid);
    await db.insert(COLLECTIONS.USERS, makeWeaverDoc(wid, 3000 + i, { dailyCapacityMin: 480 }));
  }

  const callAdmin = (action: string, payload: Record<string, unknown>, nowUtcMs = T0) =>
    dispatchCloudAction({ db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs }, action, payload);
  const callCron = (action: string, nowUtcMs = T0) =>
    dispatchCloudAction({ db, ports, invocationSource: "internal", adminJwtSecret: SECRET, nowUtcMs }, action, {});

  // 1) 10 pending_review orders + 10 clean orders + 5x concurrent dispatchTick race
  const orderRows = Array.from({ length: 20 }, (_, idx) => ({
    externalOrderId: `DY_S10_ORD_${String(idx + 1).padStart(2, "0")}`,
    skuCode: "SKU-HOT-01",
    qty: 1,
    paidFen: 5800,
    province: "浙江省",
    city: "杭州市",
    maskedName: `客${idx + 1}*`,
    maskedPhone: `138****${String(1000 + idx)}`,
  }));
  const pendingRefundRows = orderRows.slice(0, 10).map((r) => ({
    externalOrderId: r.externalOrderId,
    stage: "pending_review" as const,
    reason: "压测待审退款",
  }));

  const imp = await callAdmin("admin.commitDouyinCsv", {
    orderRows,
    refundRows: pendingRefundRows,
    dispatchableAtMs: T0 - 1000,
  });
  assert.equal(imp.ok, true, `S10 commitDouyinCsv failed: ${JSON.stringify(imp)}`);
  assert.equal((imp.data as any).pendingReviewHeld, 10);

  await Promise.all(Array.from({ length: 5 }, (_, i) => callCron("cron.dispatchTick", T0 + i * 100)));
  const allCreatedPkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  const frozenStillConfirming = allCreatedPkgs.filter((p) => p.aftersaleState === "pending_review" && p.status === "confirming");
  const cleanDispatched = allCreatedPkgs.filter((p) => !p.aftersaleState && p.status === "offered");
  assert.equal(frozenStillConfirming.length, 10, "All 10 pending_review packages must stay frozen");
  assert.equal(cleanDispatched.length, 10, "All 10 clean packages must dispatch normally");

  // 5x concurrent duplicate closedRefundExternalIds unfreeze storm
  const closedIds = pendingRefundRows.map((r) => r.externalOrderId);
  const unfreezeStorm = await Promise.all(
    Array.from({ length: 5 }, () =>
      callAdmin("admin.commitDouyinCsv", {
        orderRows: [],
        refundRows: [],
        closedRefundExternalIds: closedIds,
        confirmZeroRefundsToday: true,
      }, T0 + 2000),
    ),
  );
  const totalUnfrozen = unfreezeStorm.reduce((s, r) => s + (r.ok ? Number((r.data as any)?.autoUnfrozenCount ?? 0) : 0), 0);
  assert.equal(totalUnfrozen, 10, `Expected exactly 10 total unfreezes across 5x storm, got ${totalUnfrozen}`);

  // 2) 20x concurrent confirmDouyinPickupCancelled CAS race (10 cancelled vs 10 already_picked_up)
  await db.insert(COLLECTIONS.ORDERS, {
    _id: "ord_s10_pk", channel: "douyin_online", externalOrderId: "DY_S10_PK_RACE",
    skuCode: "SKU-HOT-01", qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN,
    status: "paid", paidAt: T0, createdAt: T0, updatedAt: T0,
  } as OrderDoc);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s10_pk_race", {
    orderIds: ["ord_s10_pk"], externalOrderIds: ["DY_S10_PK_RACE"],
    assignedWeaverId: "usr_w_s10_1", status: "ready_to_ship", aftersaleState: "cancel_pickup_pending",
  }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: "ship_pkg_s10_pk_race", packageId: "pkg_s10_pk_race", fulfillMode: "douyin_online",
    trackingNo: "ZT_S10_PK_RACE", status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);

  const pkRaceRes = await Promise.all([
    ...Array.from({ length: 10 }, () => callAdmin("admin.confirmDouyinPickupCancelled", { packageId: "pkg_s10_pk_race", outcome: "cancelled" }, T0 + 3000)),
    ...Array.from({ length: 10 }, () => callAdmin("admin.confirmDouyinPickupCancelled", { packageId: "pkg_s10_pk_race", outcome: "already_picked_up" }, T0 + 3000)),
  ]);
  const pkRaceWins = pkRaceRes.filter((r) => r.ok).length;
  assert.equal(pkRaceWins, 1, `Expected exactly 1 winner in 20x pickup cancel race, got ${pkRaceWins}`);
  const stockPkRace = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_s10_1", "SKU-HOT-01"));
  const pkAfterRace = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_s10_pk_race");
  if (pkAfterRace?.status === "cancelled_made") {
    assert.equal(stockPkRace?.availableQty, 1, "Winner cancelled must add exactly 1 weaverStock");
  }

  // 3) 18x concurrent resolveInTransitReturn 3-way race (6 weaver_stock + 6 station + 6 failed_to_signed)
  await db.insert(COLLECTIONS.ORDERS, {
    _id: "ord_s10_tr", channel: "douyin_online", externalOrderId: "DY_S10_TR_RACE",
    skuCode: "SKU-HOT-01", qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN,
    status: "paid", paidAt: T0, createdAt: T0, updatedAt: T0,
  } as OrderDoc);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s10_tr_race", {
    orderIds: ["ord_s10_tr"], externalOrderIds: ["DY_S10_TR_RACE"],
    assignedWeaverId: "usr_w_s10_2", status: "shipped", aftersaleState: "in_transit_intercept",
  }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: "ship_pkg_s10_tr_race", packageId: "pkg_s10_tr_race", fulfillMode: "douyin_online",
    trackingNo: "ZT_S10_TR_RACE", status: "in_transit", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);

  const trRaceRes = await Promise.all([
    ...Array.from({ length: 6 }, () => callAdmin("admin.resolveInTransitReturn", { packageId: "pkg_s10_tr_race", outcome: "return_to_weaver_stock", interceptFeeFen: 800 }, T0 + 4000)),
    ...Array.from({ length: 6 }, () => callAdmin("admin.resolveInTransitReturn", { packageId: "pkg_s10_tr_race", outcome: "return_to_station" }, T0 + 4000)),
    ...Array.from({ length: 6 }, () => callAdmin("admin.resolveInTransitReturn", { packageId: "pkg_s10_tr_race", outcome: "failed_to_signed_return" }, T0 + 4000)),
  ]);
  const trRaceWins = trRaceRes.filter((r) => r.ok).length;
  assert.equal(trRaceWins, 1, `Expected exactly 1 winner in 18x in-transit 3-way race, got ${trRaceWins}`);

  // 4) 50-package 7-day settlement freeze storm: 25 signed_return_pending vs 25 clean signed
  for (let i = 1; i <= 50; i++) {
    const wid = `usr_w_s10_${((i - 1) % 10) + 1}`;
    const isFrozen = i <= 25;
    await db.insert(COLLECTIONS.ORDERS, {
      _id: `ord_s10_sg_${i}`, channel: "douyin_online", externalOrderId: `DY_S10_SG_${i}`,
      skuCode: "SKU-HOT-01", qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN,
      status: "paid", paidAt: T0 - 10 * DAY_MS, createdAt: T0 - 10 * DAY_MS, updatedAt: T0 - 10 * DAY_MS,
    } as OrderDoc);
    await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_s10_sg_${i}`, {
      orderIds: [`ord_s10_sg_${i}`],
      externalOrderIds: [`DY_S10_SG_${i}`],
      assignedWeaverId: wid,
      status: "signed",
      signedAt: T0 - 8 * DAY_MS,
      settleEligibleAt: T0 - DAY_MS,
      ...(isFrozen ? { aftersaleState: "signed_return_pending" as const } : {}),
    }));
  }
  const settleRes = await callCron("cron.dailySettleAndReconcile", T0 + 5000);
  assert.equal(settleRes.ok, true, `dailySettle failed: ${JSON.stringify(settleRes)}`);
  const frozenAfterSettle = await db.find<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    (p) => p._id.startsWith("pkg_s10_sg_") && p.aftersaleState === "signed_return_pending",
  );
  const settledAfterSettle = await db.find<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    (p) => p._id.startsWith("pkg_s10_sg_") && p.status === "settled_ready",
  );
  assert.equal(frozenAfterSettle.every((p) => p.status === "signed"), true, "All 25 signed_return_pending must stay frozen");
  assert.equal(settledAfterSettle.length, 25, "All 25 clean signed packages must settle");

  // 5) 10x concurrent recordDouyinReturnAtStation on same signed_return_pending package -> exactly 1 wins
  const stationRace = await Promise.all(
    Array.from({ length: 10 }, () => callAdmin("admin.recordDouyinReturnAtStation", { packageId: "pkg_s10_sg_1" }, T0 + 6000)),
  );
  const stationRaceWins = stationRace.filter((r) => r.ok).length;
  assert.equal(stationRaceWins, 1, `Expected exactly 1 winner in 10x return-at-station race, got ${stationRaceWins}`);

  // 6) Overview performance with 24+ active aftersaleCases + full ledger reconciliation
  const tOv = performance.now();
  const ovRes = await callAdmin("admin.overview", {}, T0 + 7000);
  const ovMs = Number((performance.now() - tOv).toFixed(2));
  assert.equal(ovRes.ok, true);
  const activeCases = ((ovRes.data as any)?.aftersaleCases ?? []).length;
  assert.ok(activeCases >= 24, `Expected >=24 active aftersaleCases in overview, got ${activeCases}`);

  const rec = await reconcileAllWeaverAccounts(db, weaverIds, { incremental: false, nowUtcMs: T0 + 8000 });
  assert.equal(rec.ok, true, `Ledger mismatch in S10: ${JSON.stringify(rec.mismatches)}`);

  return {
    pendingReviewFrozen: frozenStillConfirming.length,
    cleanDispatched: cleanDispatched.length,
    unfreeze5xStormExact: totalUnfrozen,
    pickupCancel20xRaceWinners: pkRaceWins,
    inTransit18x3WayRaceWinners: trRaceWins,
    signed7dFrozenHeld: frozenAfterSettle.length,
    signed7dCleanSettled: settledAfterSettle.length,
    returnStation10xRaceWinners: stationRaceWins,
    overviewActiveCases: activeCases,
    overviewMs: ovMs,
    ledgerMismatches: rec.mismatches.length,
  };
}

// ============================================================================
// S11: Workstation Auto-Cancel Pickup Storm + Browser Hang Auto-Heal Under Load
// ============================================================================
async function scenarioS11(): Promise<Record<string, unknown>> {
  // 1) Stress-parse 300 mixed aftersale JSON rows (100 pending_review + 100 confirmed + 100 closed)
  const items = Array.from({ length: 300 }, (_, i) => {
    const mod = i % 3;
    return {
      shop_order_id: `69581000${String(i).padStart(4, "0")}`,
      aftersale_status_text: mod === 0 ? "待商家审核" : mod === 1 ? "退款成功" : "售后关闭",
      reason_text: mod === 0 ? "协商中" : mod === 1 ? "已退货" : "买家撤销",
      ...(mod === 1 ? { return_logistics_code: `SF8800${String(i).padStart(4, "0")}` } : {}),
    };
  });
  const tParse = performance.now();
  const parsed = parseDoudianAftersaleListJson({ data: { items } });
  const parseMs = Number((performance.now() - tParse).toFixed(2));
  assert.equal(parsed.rows.filter((r) => r.stage === "pending_review").length, 100);
  assert.equal(parsed.rows.filter((r) => r.stage === "confirmed").length, 100);
  assert.equal(parsed.closedOrderIds?.length, 100);

  // 2) Auto-cancel pickup cruise on 10 mixed packages (5 cancelled, 3 already_picked_up, 2 cancel_failed)
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  await makeBaseCatalog(db);
  await db.insert(COLLECTIONS.USERS, makeWeaverDoc("usr_w_s11", 3101));

  for (let i = 1; i <= 10; i++) {
    const extId = `DY_S11_CN_${String(i).padStart(2, "0")}`;
    await db.insert(COLLECTIONS.ORDERS, {
      _id: `ord_s11_${i}`, channel: "douyin_online", externalOrderId: extId,
      skuCode: "SKU-HOT-01", qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN,
      status: "paid", paidAt: T0, createdAt: T0, updatedAt: T0,
    } as OrderDoc);
    await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_s11_${i}`, {
      orderIds: [`ord_s11_${i}`], externalOrderIds: [extId],
      assignedWeaverId: "usr_w_s11", status: "ready_to_ship", aftersaleState: "cancel_pickup_pending",
    }));
    await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
      _id: `ship_pkg_s11_${i}`, packageId: `pkg_s11_${i}`, fulfillMode: "douyin_online",
      trackingNo: `ZT_S11_${i}`, status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: T0,
    } as ShipmentDoc);
  }

  const cloudClient: WorkstationCloudClient = {
    async invoke<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      const res = await dispatchCloudAction(
        { db, ports, adminToken, adminJwtSecret: SECRET, nowUtcMs: T0 },
        action,
        payload,
      );
      if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
      return res.data as T;
    },
  };

  let recoverCount = 0;
  let hangInjected = false;
  const fakeTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      if (!hangInjected) {
        hangInjected = true;
        throw new Error(`page.goto: Timeout 35000ms exceeded. navigating to "${pageUrl}", had not committed`);
      }
      if (pageUrl.includes("address")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/address/list", status: 200, body: { data: { total: 1, list: [{ id: "a1", user_name: "D1-ZJ263101-林织3101" }] } } }],
        };
      }
      if (pageUrl.includes("aftersale")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { total: 0, list: [] } } }],
        };
      }
      if (pageUrl.includes("order/list")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { code: 0, data: [] } }],
        };
      }
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async recoverBrowserNetwork() {
      recoverCount++;
      return { recovered: true, stage: "network_service", detail: "模拟重建 NetworkService 成功" };
    },
    async executeCloneListing() { throw new Error("unused"); },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async executeOnlinePostGroup() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
    async cancelOnlinePostPickup({ externalOrderId }) {
      const idx = Number(externalOrderId.slice(-2));
      if (idx <= 5) return { ok: true, outcome: "cancelled", detail: "已自动取消寄件" };
      if (idx <= 8) return { ok: false, outcome: "already_picked_up", detail: "快递员已揽收" };
      return { ok: false, outcome: "cancel_failed", detail: "取消按钮未找到" };
    },
  };

  const ws = createWorkstationServer({ statePath: null, transport: fakeTransport, cloudClient });
  await new Promise<void>((resolve) => ws.server.listen(0, "127.0.0.1", () => resolve()));
  const addr = ws.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    // Run self-check -> hits hang on first probe, auto-heals via recoverBrowserNetwork, marks L2 healed
    const scRes = await fetch(`http://127.0.0.1:${port}/api/workstation/self-check`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:3880",
        "X-Workstation-Token": ws.workstationToken,
      },
      body: JSON.stringify({ mode: "light", force: true, cloudAdminToken: adminToken }),
    });
    assert.equal(scRes.status, 200);
    const scJson = (await scRes.json()) as { ok: boolean; data: { status: string; items: Array<{ id: string; status: string }> } };
    assert.equal(scJson.data.status, "green");
    assert.equal(scJson.data.items.find((x) => x.id === "doudian_session")?.status, "healed");
    assert.equal(recoverCount, 1);

    // 10x concurrent cached self-check burst -> 0 extra browser calls, all 200 OK
    const tCache = performance.now();
    const cachedBurst = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`http://127.0.0.1:${port}/api/workstation/self-check`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3880",
            "X-Workstation-Token": ws.workstationToken,
          },
          body: JSON.stringify({ mode: "light", force: false }),
        }).then((r) => r.json() as Promise<{ ok: boolean; data: { fromCache: boolean } }>),
      ),
    );
    const cacheBurstMs = Number((performance.now() - tCache).toFixed(2));
    assert.equal(cachedBurst.every((b) => b.ok && b.data.fromCache), true);

    // Run orders cruise -> processes all 10 cancel_pickup_pending packages
    await ws.engine.runOrdersAndStockCruise({ pullOnly: true });
    const pkgsAfter = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p._id.startsWith("pkg_s11_"));
    const cancelledMade = pkgsAfter.filter((p) => p.status === "cancelled_made").length;
    const escalatedInTransit = pkgsAfter.filter((p) => p.status === "shipped" && p.aftersaleState === "in_transit_intercept").length;
    const stillCancelPending = pkgsAfter.filter((p) => p.status === "ready_to_ship" && p.aftersaleState === "cancel_pickup_pending").length;
    const stock = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_s11", "SKU-HOT-01"));
    assert.equal(cancelledMade, 5);
    assert.equal(escalatedInTransit, 3);
    assert.equal(stillCancelPending, 2);
    assert.equal(stock?.availableQty, 5);

    return {
      aftersale300ParseMs: parseMs,
      browserHangAutoHealed: recoverCount === 1,
      selfCheck10xCachedBurstMs: cacheBurstMs,
      autoCancelSucceeded: cancelledMade,
      autoCancelEscalatedToInTransit: escalatedInTransit,
      autoCancelFailedKeptLoud: stillCancelPending,
      weaverStockRestored: stock?.availableQty ?? 0,
      exceptionCardsRaised: ws.engine.getSnapshot().exceptions.length,
    };
  } finally {
    ws.closeTransport();
    ws.wsHub.closeAll();
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
  }
}

async function main() {
  const results: ScenarioResult[] = [];
  results.push(await runScenario("S1", "Flash-Sale Oversell + 20x CSV Storm + 20x Reviewer CAS Race", scenarioS1));
  results.push(await runScenario("S2", "Adversarial Overdrafts + 2-Stage Return Station + Double-Entry Parity", scenarioS2));
  results.push(await runScenario("S3", "Out-of-Order Webhooks + Forged Sign + 16:45 Cutoff + Loss/Claim", scenarioS3));
  results.push(await runScenario("S4", "Skip-Review Guard + Weaver Busy Exit Block + Deposit Refund", scenarioS4));
  results.push(await runScenario("S5", "D1 500-Slot Wall -> D2 Spillover + 80k/95k Tax Brake + Entity Migration", scenarioS5));
  results.push(await runScenario("S6", "14-Day Bank Payout Partial Failure + Retry Export + Void Batch", scenarioS6));
  results.push(await runScenario("S7", "Workstation 5-Lock Dispatch Adversarial + 300-Task WAL Crash Chaos", scenarioS7));
  results.push(await runScenario("S8", "CircuitBreaker 100-Call Meltdown + Multi-Signal Health Canary", scenarioS8));
  results.push(await runScenario("S9", "10,000-Record Database Scaling Proof (Zero Full-Scan Regression)", scenarioS9));
  results.push(await runScenario("S10", "5-Stage Aftersale Concurrency Storm (20x Races + 7d Freeze + Ledger)", scenarioS10));
  results.push(await runScenario("S11", "Workstation Auto-Cancel Pickup Storm + Browser Hang Auto-Heal", scenarioS11));

  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({ ok: failed.length === 0, passed: results.length - failed.length, failed: failed.length, results }, null, 2));
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
