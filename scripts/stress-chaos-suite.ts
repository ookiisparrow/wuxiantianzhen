#!/usr/bin/env node
/**
 * Multi-Scenario Production Chaos & Stress Suite (S1–S11).
 * Strictly isolated in memory/tmp with zero production writes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, ZERO_FEN,
  asAddressId, asFen, asLedgerAccountId, asOrderId, asPackageId, asProductId, asShipmentId, asUserId,
  computeDoudianPickupSchedule, computeTaxBrakeSafeStock,
  type AddressDoc, type OrderDoc, type OrderPackageDoc, type PatternDoc, type PhotoReviewDoc,
  type ProductDoc, type RecruitFunnelDoc, type ShipmentDoc, type StyleDoc, type SystemConfigDoc,
  type UserDoc, type WeaverAccountDoc, type WeaverStockDoc, type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  CircuitBreaker, InMemoryDb, accrueSettledPackage, computeKuaidi100Signature, createMockExternalPorts,
  dispatchCloudAction, encryptBankCard, loginOrMergeUser, mustTransitionDoc, reconcileAllWeaverAccounts, recordDeadLetter,
  recordWeaverDeposit, signAdminJwt, weaverStockId, type DbAdapter,
} from "@wxtz/cloud";
import {
  WorkstationTaskQueue, createWorkstationServer, evaluateJsonAddressDeleteLocks, mergeDoudianAddressBookResponses,
  parseDoudianAftersaleListJson, parseDoudianShippingBillJson, type EgoBrowserTransport, type WorkstationCloudClient,
} from "@wxtz/workstation";

const T0 = Date.UTC(2025, 11, 10, 2, 0, 0);
const SECRET = "wxtz-chaos-suite-jwt-secret-2026-min32";
const BANK_KEY = "wxtz-chaos-suite-bank-secret-2026-min32";
const KD_SALT = "wxtz-chaos-kd100-salt-2026";

const makeAdminToken = (now = T0) => signAdminJwt({ sub: "usr_admin_chaos", role: "admin", exp: now + 30 * DAY_MS }, SECRET);

function makeWeaverDoc(id: string, idx: number, overrides: Partial<UserDoc> = {}): UserDoc {
  return {
    _id: asUserId(id), roles: ["weaver"], weaverOpenid: `oid_w_${id}`, phone: `138${String(10000000 + idx)}`,
    nickname: `织女${idx}`, realName: `林织${idx}`, weaverNo: `ZJ26${String(1000 + idx)}`,
    pool: "live", funnelStage: "approved", verifyLevel: "payee", tags: [], acceptsTrial: false, restDays: [],
    stockQuota: {}, consecutiveTimeouts: 0, doudianShopId: "D1", doudianAddrSyncState: "synced",
    doudianAddressAlias: `D1-ZJ26${String(1000 + idx)}-林织${idx}`, regionCode: "jzh",
    dailyCapacityMin: 300, speedFactor: 1.0, creditScore: 100, acceptingOrders: true,
    shippingMode: "auto_pickup", completedOrderCount: 0, createdAt: T0 - 30 * DAY_MS, updatedAt: T0,
    ...overrides,
  };
}

function makePkg(id: string, overrides: Partial<OrderPackageDoc> = {}): OrderPackageDoc {
  return {
    _id: asPackageId(id), orderIds: [asOrderId(`ord_${id}`)], externalOrderIds: [`DY_${id}`], channel: "douyin_online",
    poolTarget: "live", status: "waiting_dispatch", totalMin: 60, attemptCount: 1,
    buyerProvince: "浙江省", buyerCity: "杭州市", isReadyStockReuse: false, reviewMode: "required",
    itemsSnapshot: [{
      skuCode: "SKU-HOT-01", qty: 1, standardMin: 60, yarnBomSnapshot: [{ yarnCode: "YARN-W1", consumedG: 20 }],
      materialCostFen: asFen(200), craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), saleType: "made_to_order",
    }],
    dispatchableAt: T0 - 1000, version: 1, updatedAt: T0,
    ...overrides,
  };
}

function createHarness(db: DbAdapter = new InMemoryDb()) {
  const ports = createMockExternalPorts();
  const adminToken = makeAdminToken();
  const seedCatalog = async (now = T0) => {
    await Promise.all([
      db.insert<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, { _id: "YARN-W1", name: "奶白五股棉", colorName: "奶白", netWeightG: 50, unitCostFen: asFen(500), supplierSku: "SUP-W1", status: "active", updatedAt: now } as unknown as YarnCatalogDoc),
      db.insert<PatternDoc>(COLLECTIONS.PATTERNS, { _id: "pat_s1", title: "天真小熊图解", version: 1, rounds: [{ roundNo: 1, text: "环形起针6短针", stitchCount: 6 }], updatedAt: now } as unknown as PatternDoc),
      db.insert<StyleDoc>(COLLECTIONS.STYLES, {
        _id: "SKU-HOT-01", name: "爆款天真挂件", patternId: "pat_s1", standardMin: 60, difficulty: "standard",
        riskClass: "low_risk", craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300),
        extraAccessoryCostFen: asFen(100), materialCostFen: asFen(220), wasteRateBp: 1000,
        yarnBom: [{ yarnCode: "YARN-W1", netWeightG: 20 }], status: "active", createdAt: now, updatedAt: now,
      } as unknown as StyleDoc),
      db.insert<StyleDoc>(COLLECTIONS.STYLES, {
        _id: "SKU-HARD-01", name: "高难限定玩偶", patternId: "pat_s1", standardMin: 120, difficulty: "high",
        riskClass: "trial", craftFeeFen: asFen(4500), yarnPoolAccrualFen: asFen(900), weaverShipShareFen: asFen(300),
        extraAccessoryCostFen: asFen(200), materialCostFen: asFen(440), wasteRateBp: 1000,
        yarnBom: [{ yarnCode: "YARN-W1", netWeightG: 40 }], status: "active", createdAt: now, updatedAt: now,
      } as unknown as StyleDoc),
    ]);
  };
  const callAdmin = (action: string, payload: Record<string, unknown> = {}, nowUtcMs = T0, extra: Record<string, unknown> = {}) =>
    dispatchCloudAction({ db, ports, adminToken, adminJwtSecret: SECRET, bankCryptoSecret: BANK_KEY, nowUtcMs, ...extra }, action, payload);
  const callMp = (app: "mp-weaver" | "mp-buyer", openid: string, action: string, payload: Record<string, unknown>, nowUtcMs = T0, extra: Record<string, unknown> = {}) =>
    dispatchCloudAction({ db, ports, app, openid, adminJwtSecret: SECRET, nowUtcMs, ...extra }, action, payload);
  const callCron = (action: string, nowUtcMs = T0) =>
    dispatchCloudAction({ db, ports, invocationSource: "internal", adminJwtSecret: SECRET, nowUtcMs }, action, {});
  const cloudClient: WorkstationCloudClient = {
    async invoke<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      const r = await callAdmin(action, payload);
      if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
      return r.data as T;
    },
  };
  return { db, ports, adminToken, seedCatalog, callAdmin, callMp, callCron, cloudClient };
}

function makeOrderDoc(id: string, externalOrderId: string, ts = T0): OrderDoc {
  return { _id: id, channel: "douyin_online", externalOrderId, skuCode: "SKU-HOT-01", qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, status: "paid", paidAt: ts, createdAt: ts, updatedAt: ts } as OrderDoc;
}

// S1: Flash-Sale Oversell Storm + CSV Concurrency Dedup + 20x Reviewer CAS Race
async function scenarioS1() {
  const { db, seedCatalog, callAdmin, callMp } = createHarness();
  await seedCatalog();
  for (let i = 1; i <= 10; i++) await db.insert(COLLECTIONS.USERS, makeWeaverDoc(`usr_w_${i}`, i, { pool: i <= 5 ? "mp" : "live" }));
  const stockId = weaverStockId("usr_w_1", "SKU-HOT-01");
  await db.insert<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
    _id: stockId, weaverId: asUserId("usr_w_1"), skuCode: "SKU-HOT-01", availableQty: 5, reservedQty: 0, reservations: [],
    items: Array.from({ length: 5 }, (_, idx) => ({ sourceType: "cancelled_order" as const, sourcePkgId: `pkg_seed_${idx}`, createdAt: T0 - DAY_MS })),
    oldestCreatedAt: T0 - DAY_MS, version: 1, updatedAt: T0,
  });
  await db.insert<ProductDoc>(COLLECTIONS.PRODUCTS, {
    _id: asProductId("prod_hot_ready"), skuCode: "SKU-HOT-01", saleType: "ready_stock", title: "现货爆款天真挂件",
    priceFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, etaText: "48小时发", isOnSale: true, sortOrder: 1, coverFileIds: [], detailFileIds: [], updatedAt: T0,
  });

  const buyerCalls = [];
  for (let b = 1; b <= 40; b++) {
    const oid = `oid_buyer_${b}`, phone = `139${String(20000000 + b)}`, addrId = `addr_buyer_${b}`;
    const { user } = await loginOrMergeUser(db, { app: "mp-buyer", openid: oid, phone, nowUtcMs: T0 });
    await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, { _id: asAddressId(addrId), ownerUserId: user._id, type: "buyer_recv", contactName: `陈买家${b}`, contactPhone: phone, province: "上海市", city: "上海市", district: "徐汇区", detail: `测试路${b}号`, isDefault: true, createdAt: T0, updatedAt: T0 });
    buyerCalls.push(callMp("mp-buyer", oid, "buyer.createOrder", { productId: "prod_hot_ready", receiverAddrId: addrId, qty: 1 }));
  }
  const buyRes = await Promise.all(buyerCalls);
  const buySucceeded = buyRes.filter((r) => r.ok).length;
  const stockAfter = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert(buySucceeded === 5 && buyRes.length - buySucceeded === 35 && stockAfter?.availableQty === 0 && stockAfter?.reservedQty === 5);

  const csvRows = Array.from({ length: 10 }, (_, i) => ({ externalOrderId: `6950001000${i + 1}`, skuCode: "SKU-HOT-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: `抖*${i + 1}`, maskedPhone: `137****10${String(i).padStart(2, "0")}` }));
  const csvStorm = await Promise.all(Array.from({ length: 20 }, () => callAdmin("admin.commitDouyinCsv", { orderRows: csvRows, confirmZeroRefundsToday: true })));
  assert(csvStorm.every((r) => r.ok));
  const douyinPkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.channel === "douyin_online");
  assert.equal(douyinPkgs.length, 10);

  assert.equal((await callAdmin("admin.upsertReviewer", { username: "rev_race", displayName: "压测审核员", password: "RevPassword123!" })).ok, true);
  const revLogin = await callMp("mp-weaver", "oid_rev_caller", "reviewer.login", { username: "rev_race", password: "RevPassword123!" });
  assert(revLogin.ok);
  const revToken = (revLogin.data as { token: string }).token;
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_race_qc", { assignedWeaverId: asUserId("usr_w_6"), status: "photo_review" }));
  await db.insert<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { _id: "rev_race_01", packageId: "pkg_race_qc", weaverId: "usr_w_6", skuCode: "SKU-HOT-01", attemptNo: 1, photoSlots: { frontOnScaleCard: "f.jpg", sidePlumpness: "s.jpg" }, imageHashes: ["h1", "h2"], status: "pending", slaDeadlineAt: T0 + 12 * HOUR_MS, version: 1, createdAt: T0, updatedAt: T0 } as unknown as PhotoReviewDoc);
  const qcWins = (await Promise.all(Array.from({ length: 20 }, () => callMp("mp-weaver", "oid_rev_caller", "reviewer.decide", { reviewId: "rev_race_01", verdict: "pass", dwellMs: 3200 }, T0 + 5000, { reviewerToken: revToken })))).filter((r) => r.ok).length;
  assert.equal(qcWins, 1);

  return { readyStock40Race: { succeeded: 5, rejected: 35, remainingAvail: 0 }, douyinCsv20xStorm: { uniquePackages: 10 }, reviewer20xCasRace: { winners: 1, conflictsRejected: 19 } };
}

// S2: Adversarial Refunds + Overdraft Attack + 0-Mismatch Double-Entry Ledger
async function scenarioS2() {
  const { db, seedCatalog, callAdmin, callMp } = createHarness();
  await seedCatalog();
  const { user } = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_s2", phone: "13810000201", nowUtcMs: T0 - 30 * DAY_MS });
  const wid = user._id;
  const encCard = encryptBankCard("6222021202001234567", BANK_KEY).encrypted;
  await db.put(COLLECTIONS.USERS, { ...makeWeaverDoc(wid, 201, { bankCardEncrypted: encCard }), ...user, roles: ["weaver"], funnelStage: "approved", pool: "live", doudianAddrSyncState: "synced", bankCardEncrypted: encCard });
  await recordWeaverDeposit(db, wid, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 - 10 * DAY_MS);
  await accrueSettledPackage(db, { packageId: "pkg_s2_a", weaverId: wid, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: T0 - 5 * DAY_MS });
  await accrueSettledPackage(db, { packageId: "pkg_s2_b", weaverId: wid, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: T0 - 4 * DAY_MS });

  const overdraftWins = (await Promise.all(Array.from({ length: 10 }, () => callMp("mp-weaver", "oid_w_s2", "weaver.submitYarnClaim", { items: [{ yarnCode: "YARN-W1", qty: 3 }], sendAddrId: "addr_s2_w" })))).filter((r) => r.ok).length;
  assert.equal(overdraftWins, 0);

  await accrueSettledPackage(db, { packageId: "pkg_s2_c", weaverId: wid, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(2000), weaverShipShareFen: asFen(300), nowUtcMs: T0 - 2 * DAY_MS });
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_s2_w"), ownerUserId: wid, type: "weaver_send", contactName: "林织201", contactPhone: "13810000201", province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚1号", isDefault: true, createdAt: T0, updatedAt: T0 });
  const claimWins = (await Promise.all(Array.from({ length: 10 }, () => callMp("mp-weaver", "oid_w_s2", "weaver.submitYarnClaim", { items: [{ yarnCode: "YARN-W1", qty: 3 }], sendAddrId: "addr_s2_w" })))).filter((r) => r.ok).length;
  const acc = (await db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { userId: wid }))[0];
  assert(claimWins >= 1 && claimWins <= 2 && (acc?.yarnPoolBalanceFen ?? -1) >= 0);

  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s2_ret", { assignedWeaverId: wid, status: "signed", externalOrderIds: ["DY_RET_S2_01"] }));
  const r1 = await callAdmin("admin.recordDouyinReturnAtStation", { externalOrderId: "DY_RET_S2_01", packageId: "pkg_s2_ret", returnTrackingNo: "ZT9988776655", inspectionPassed: true });
  assert(r1.ok);
  const r1Data = r1.data as { refund?: { _id: string }; refundId?: string };
  const refundId = r1Data.refund?._id ?? r1Data.refundId;
  assert(refundId);
  assert.equal((await callAdmin("admin.completeReturnStationResale", { refundId, resaleOrderId: "DY_RESALE_01" }, T0 + DAY_MS)).ok, true);

  const recFull = await reconcileAllWeaverAccounts(db, [wid], { incremental: false, nowUtcMs: T0 + 2 * DAY_MS });
  const recInc = await reconcileAllWeaverAccounts(db, [wid], { incremental: true, nowUtcMs: T0 + 2 * DAY_MS + 1000 });
  assert(recFull.ok && recInc.ok && recFull.mismatches.length === 0);
  return { overdraftStormRejected: 10, concurrentClaimRaceWins: claimWins, finalYarnPoolFen: acc?.yarnPoolBalanceFen, returnStationTwoStageOk: true, ledgerMismatches: 0 };
}

// S3: Out-of-Order Webhooks + Forged Sign + 16:45 Cutoff + Loss/Claim
async function scenarioS3() {
  const { db, ports, seedCatalog, callAdmin } = createHarness();
  await seedCatalog();
  await db.insert(COLLECTIONS.USERS, makeWeaverDoc("usr_w_s3", 301));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s3_oo", { assignedWeaverId: asUserId("usr_w_s3"), channel: "mp_wechat", poolTarget: "mp", status: "ready_to_ship" }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { _id: asShipmentId("ship_pkg_s3_oo"), packageId: asPackageId("pkg_s3_oo"), fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "kd_task_s3", status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: T0 });

  const sendKd = (paramObj: Record<string, unknown>, signOverride?: string) => {
    const paramRaw = JSON.stringify(paramObj);
    return dispatchCloudAction({ db, ports, invocationSource: "http_gateway", webhookSecrets: { kuaidi100Salt: KD_SALT }, adminJwtSecret: SECRET, nowUtcMs: T0 + 1000 }, "webhook.kuaidi100", { paramRaw, sign: signOverride ?? computeKuaidi100Signature(paramRaw, KD_SALT) });
  };
  const forged = await sendKd({ taskId: "kd_task_s3", kuaidinum: "ZT1234567890", status: "10" }, "BAD_SIGNATURE");
  assert(!forged.ok && forged.code === ERROR_CODES.FORBIDDEN);
  for (const p of [
    { taskId: "kd_task_s3", packageId: "pkg_s3_oo", kuaidinum: "ZT1234567890", kuaidicom: "zhongtong", status: "13" },
    { taskId: "kd_task_s3", packageId: "pkg_s3_oo", kuaidinum: "ZT1234567890", kuaidicom: "zhongtong", status: "10" },
    { taskId: "kd_task_s3", packageId: "pkg_s3_oo", kuaidinum: "ZT1234567890", kuaidicom: "zhongtong", status: "15", freight: "3.50" },
    { taskId: "kd_task_s3", packageId: "pkg_s3_oo", kuaidinum: "ZT1234567890", kuaidicom: "zhongtong", status: "15", freight: "3.50" },
  ]) assert.equal((await sendKd(p)).ok, true);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s3_oo")))?.status, "signed");
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, asShipmentId("ship_pkg_s3_oo")))?.shippingCostFen, 350);

  const pre = new Date("2025-12-10T16:30:00+08:00").getTime(), post = new Date("2025-12-10T16:50:00+08:00").getTime();
  assert(computeDoudianPickupSchedule({ nowUtcMs: post, promisedShipDeadlineAt: post + 48 * HOUR_MS }).isDeferredToTomorrow);
  assert(computeDoudianPickupSchedule({ nowUtcMs: post, promisedShipDeadlineAt: post + 6 * HOUR_MS }).preferJdUrgentRelay);
  assert(!computeDoudianPickupSchedule({ nowUtcMs: pre, promisedShipDeadlineAt: pre + 48 * HOUR_MS }).isDeferredToTomorrow);

  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s3_loss", { assignedWeaverId: asUserId("usr_w_s3"), status: "shipped" }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { _id: "ship_pkg_s3_loss", packageId: "pkg_s3_loss", fulfillMode: "douyin_online", trackingNo: "ZT_LOST_999", status: "in_transit", pickupRetryCount: 0, version: 1, updatedAt: T0 } as ShipmentDoc);
  const loss = await callAdmin("admin.recordPackageLogisticsLoss", { packageId: "pkg_s3_loss", reason: "中转仓丢件" }, T0 + DAY_MS);
  assert(loss.ok && (await callAdmin("admin.recordCourierClaimRecovery", { refundId: (loss.data as { _id: string })._id, claimedFen: 1800, claimRefNo: "CLM-S3-01" }, T0 + 2 * DAY_MS)).ok);

  const billParse = parseDoudianShippingBillJson({ data: { list: [
    { chargeNo: "79210000111111", settlementAmount: -300, extendMap: { biz_no: "79210000111111", charge_node: "ONLINE-DELIVER_Order_Canceled" } },
    { chargeNo: "79210000222222", settlementAmount: 300, extendMap: { biz_no: "79210000222222" } },
    { chargeNo: "79210000222222", settlementAmount: 80, extendMap: { biz_no: "79210000222222" } },
  ] } });
  const splitBillNetFen = billParse.bills.filter((b) => b.trackingNo === "79210000222222").reduce((s, b) => s + b.totalCostFen, 0);
  assert(billParse.cancelledRefundRowsSkipped === 0 && billParse.bills.length === 3 && splitBillNetFen === 380 && billParse.bills.find((b) => b.trackingNo === "79210000111111")?.totalCostFen === -300);
  return { forgedWebhookRejected: true, outOfOrderFinalStatus: "signed", settledFreightFen: 350, cutoffChecksPassed: true, lossAndClaimRecoveryOk: true, splitBillNetFen };
}

// S4: Skip-Review Guard + Weaver Busy Exit Block + Deposit Refund
async function scenarioS4() {
  const { db, seedCatalog, callMp } = createHarness();
  await seedCatalog();
  const { user } = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_s4", phone: "13810000401", nowUtcMs: T0 - 30 * DAY_MS });
  const wid = user._id;
  await db.put(COLLECTIONS.USERS, { ...makeWeaverDoc(wid, 401), ...user, roles: ["weaver"], funnelStage: "approved", pool: "live", doudianAddrSyncState: "synced" });
  await recordWeaverDeposit(db, wid, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 - 20 * DAY_MS);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s4_active", { assignedWeaverId: wid, status: "making", reviewMode: "skip" }));

  assert.equal((await callMp("mp-weaver", "oid_w_s4", "weaver.submitFinishedWork", { packageId: "pkg_s4_active", photoSlots: { frontOnScaleCard: "f1.jpg", sidePlumpness: "s1.jpg" }, imageHashes: ["h_a", "h_b"], bagStickerCode: "BAG-S4-001" })).ok, false);
  assert.equal((await callMp("mp-weaver", "oid_w_s4", "weaver.requestExit", { reason: "家里有事" })).ok, false);
  let pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s4_active"));
  assert(pkg);
  for (const nextStatus of ["ready_to_ship", "shipped", "signed", "settled_ready", "settled"] as const) {
    pkg = await mustTransitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, nextStatus, undefined, T0 + 1000);
  }
  assert.equal((await callMp("mp-weaver", "oid_w_s4", "weaver.requestExit", { reason: "正常退场" }, T0 + 2000)).ok, true);
  assert.equal((await reconcileAllWeaverAccounts(db, [wid], { incremental: false, nowUtcMs: T0 + 3000 })).ok, true);
  return { skipGuardBlocked: true, exitBlockedWhileBusy: true, cleanExitLedgerZeroMismatch: true };
}

// S5: 500-Slot Wall + Tax-Brake 80k/95k + Entity Switch
async function scenarioS5() {
  const { db, seedCatalog, callAdmin } = createHarness();
  await seedCatalog();
  for (let i = 1; i <= 499; i++) await db.insert(COLLECTIONS.USERS, makeWeaverDoc(`usr_d1_${i}`, 500 + i, { doudianShopId: "D1", doudianAddrSyncState: "synced" }));
  for (const [uid, idx] of [["usr_mp_p1", 1], ["usr_mp_p2", 2]] as const) {
    await db.insert(COLLECTIONS.USERS, makeWeaverDoc(uid, 1500 + idx, { pool: "mp", doudianShopId: undefined, doudianAddrSyncState: undefined }));
    await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, { _id: `addr_${uid}`, ownerUserId: uid, type: "weaver_send", contactName: `促活织女${idx}`, contactPhone: `1381000150${idx}`, province: "浙江省", city: "杭州市", district: "余杭区", detail: `良渚${idx}号`, isDefault: true, updatedAt: T0 } as AddressDoc);
  }
  assert.equal((await callAdmin("admin.promoteWeaverPool", { userId: "usr_mp_p1", pool: "live", doudianShopId: "D1" })).ok, true);
  assert.equal((await callAdmin("admin.promoteWeaverPool", { userId: "usr_mp_p2", pool: "live", doudianShopId: "D1" })).ok, false);
  assert.equal((await callAdmin("admin.promoteWeaverPool", { userId: "usr_mp_p2", pool: "live", doudianShopId: "D2" })).ok, true);

  const [bNorm, bThr, bStop] = [7_000_000, 8_500_000, 9_600_000].map((sales) => computeTaxBrakeSafeStock({ baseSafeQty: 20, readyStockQty: 4, unitPriceFen: 5000, currentMonthSalesFen: sales, warnThresholdFen: 8_000_000, hardStopFen: 9_500_000 }));
  assert(bNorm!.brakeLevel === "normal" && bThr!.brakeLevel === "throttle" && bStop!.brakeLevel === "hard_stop" && bStop!.adjustedSafeQty === 4);

  const u1 = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_old_soleprop", phone: "13688889999", nowUtcMs: T0 });
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "authMigration", value: { allowOpenidRebind: true }, updatedAt: T0 });
  const u2 = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_new_ltd", phone: "13688889999", allowOpenidRebind: true, nowUtcMs: T0 + 1000 });
  assert.equal(u1.user._id, u2.user._id);
  return { d1At500Blocked501st: true, d2SpilloverSucceeded: true, taxBrakeModes: [bNorm!.brakeLevel, bThr!.brakeLevel, bStop!.brakeLevel], hardStopPreservedReadyStock: 4, openidMigrationPreservedUserId: true };
}

// S6: 14-Day Settlement Batch + Partial Bank Transfer Failure + Void & Re-export
async function scenarioS6() {
  const { db, seedCatalog, callAdmin } = createHarness();
  await seedCatalog();
  const weaverIds: string[] = [];
  for (let i = 1; i <= 10; i++) {
    const wid = `usr_w_s6_${i}`; weaverIds.push(wid);
    await db.insert(COLLECTIONS.USERS, makeWeaverDoc(wid, 600 + i, { bankCardEncrypted: encryptBankCard(`62220212020060000${String(i).padStart(2, "0")}`, BANK_KEY).encrypted }));
    await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_s6_${i}`, { assignedWeaverId: asUserId(wid), status: "settled_ready", updatedAt: T0 - 15 * DAY_MS }));
    await accrueSettledPackage(db, { packageId: `pkg_s6_${i}`, weaverId: wid, craftFeeFen: asFen(3000), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: T0 - 15 * DAY_MS });
  }
  const exp1 = await callAdmin("admin.exportBankPayoutCsv", {});
  assert(exp1.ok);
  const batch1 = exp1.data as { batchId: string; payeeCount: number };
  assert.equal(batch1.payeeCount, 10);
  assert.equal((await callAdmin("admin.confirmBankPayoutPaid", { batchId: batch1.batchId, failedWeaverIds: ["usr_w_s6_9", "usr_w_s6_10"], failReasons: { usr_w_s6_9: "卡号户名不符", usr_w_s6_10: "二类卡限额" } }, T0 + HOUR_MS)).ok, true);
  assert.equal((await db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { userId: "usr_w_s6_1" }))[0]?.payableBalanceFen, 0);
  const accFail = (await db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { userId: "usr_w_s6_9" }))[0];
  assert.equal(accFail?.payableBalanceFen, 3000);

  const exp2 = await callAdmin("admin.exportBankPayoutCsv", {}, T0 + DAY_MS);
  assert(exp2.ok);
  const batch2 = exp2.data as { batchId: string; payeeCount: number };
  assert.equal(batch2.payeeCount, 2);
  assert.equal((await callAdmin("admin.voidSettlementBatch", { batchId: batch2.batchId, reason: "等织女换一类卡重导" }, T0 + DAY_MS + HOUR_MS)).ok, true);
  const rec = await reconcileAllWeaverAccounts(db, weaverIds, { incremental: false, nowUtcMs: T0 + 2 * DAY_MS });
  assert(rec.ok && rec.mismatches.length === 0);
  return { initialBatchPayees: 10, partialPaidCount: 8, partialFailedPreservedFen: accFail?.payableBalanceFen, retryBatchPayees: 2, voidBatchOk: true, ledgerMismatches: 0 };
}

// S7: Workstation 5-Lock Dispatch Adversarial + 300-Task WAL Crash Chaos
async function scenarioS7() {
  const mergedBook = mergeDoudianAddressBookResponses([
    { url: "https://fxg.jinritemai.com/address/list?page=1", body: { data: { total: 2, list: [{ id: "a1", user_name: "默认退货仓", is_default: 1, is_send_default: 1 }] } } },
    { url: "https://fxg.jinritemai.com/address/list?page=2", body: { data: { total: 2, list: [{ id: "a2", user_name: "D1-ZJ26701-林织701", is_default: 0, is_send_default: 0 }] } } },
  ]);
  assert.equal(evaluateJsonAddressDeleteLocks({ targetWeaverNo: "默认退货仓", inFlightPackageCount: 0, book: mergedBook }).safeToDelete, false);

  const { db, seedCatalog, cloudClient } = createHarness();
  await seedCatalog();
  await db.insert(COLLECTIONS.USERS, makeWeaverDoc("usr_w_s7", 701));
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, { _id: "addr_s7_w", ownerUserId: "usr_w_s7", type: "weaver_send", contactName: "林织701", contactPhone: "13810000701", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路701号", isDefault: true, updatedAt: T0 } as AddressDoc);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s7_1", { assignedWeaverId: asUserId("usr_w_s7"), status: "ready_to_ship", externalOrderIds: ["DY_S7_CLEAN"] }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { _id: "ship_pkg_s7_1", packageId: "pkg_s7_1", fulfillMode: "douyin_online", doudianAddressAlias: "D1-ZJ261701-林织701", dispatchEligibleAt: T0 - 1000, status: "ready_to_ship", pickupRetryCount: 0, version: 1, updatedAt: T0 } as ShipmentDoc);

  let dispatchAttempts = 0;
  const fakeTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      const resp = pageUrl.includes("aftersale") ? [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { total: 0, list: [] } } }]
        : pageUrl.includes("order/list") ? [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { code: 0, data: [] } }] : [];
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: resp };
    },
    async executeCloneListing() { throw new Error("unused"); },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
    async executeOnlinePostGroup() {
      dispatchAttempts++;
      return { ok: false, submitted: false, firstSnapshot: { selectedOrderIds: ["DY_S7_CLEAN"], matchedAddressOptions: ["D1-ZJ261701-林织701"], selectedAddressText: "D1-ZJ261701-林织701", selectedCarrierText: "中通快递", estimatedFreightFen: 1230, perPackageFreightFen: [280, 950], blockingAlerts: ["单包运费超限：¥9.50 > ¥7.00"], rowRefundedOrderIds: [] }, capturedTrackingNos: [], error: "单包运费超限：¥9.50 > ¥7.00" };
    },
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-s7-"));
  try {
    const ws = createWorkstationServer({ transport: fakeTransport, cloudClient, statePath: path.join(tmpDir, "state.json"), waybillRetryDelaysMs: [0] });
    const wave = await ws.engine.executeDispatchWave({ mode: "full_auto", singleWeaverId: "usr_w_s7" });
    assert(wave.dispatchedWeavers === 0 && wave.blockedExceptions === 1 && dispatchAttempts === 1);

    let clock = T0, authTrip = false, captchaTrip = false;
    const queuePath = path.join(tmpDir, "queue.json"), ran = new Map<string, number>();
    const permFail = new Set(["k_140", "k_141", "k_142", "k_143", "k_144"]);
    const makeExec = () => async (t: { idempotencyKey: string }) => {
      if (!authTrip && t.idempotencyKey === "k_030") { authTrip = true; throw new Error("AUTH_EXPIRED"); }
      if (!captchaTrip && t.idempotencyKey === "k_080") { captchaTrip = true; throw new Error("CAPTCHA_REQUIRED"); }
      if (permFail.has(t.idempotencyKey)) throw new Error("upstream 503");
      ran.set(t.idempotencyKey, (ran.get(t.idempotencyKey) ?? 0) + 1);
      return { ok: true };
    };
    const q1 = new WorkstationTaskQueue({ queuePath, retryBackoffMs: [50, 100], maxAttempts: 3, maxRetainedTasks: 400, nowFn: () => clock, executor: makeExec() });
    for (let i = 1; i <= 150; i++) { const k = `k_${String(i).padStart(3, "0")}`; q1.enqueue({ kind: "sync_orders", idempotencyKey: k }); q1.enqueue({ kind: "sync_orders", idempotencyKey: k }); }
    await q1.drain(); assert.equal(q1.getSnapshot().breakerState, "paused_auth"); q1.resume();
    await q1.drain(); assert.equal(q1.getSnapshot().breakerState, "paused_captcha"); q1.resume();

    const raw = JSON.parse(fs.readFileSync(queuePath, "utf8")) as { tasks: Array<{ status: string }> };
    let crashed = 0;
    for (const t of raw.tasks) if (t.status === "queued" && crashed < 5) { t.status = "running"; crashed++; }
    fs.writeFileSync(queuePath, JSON.stringify(raw), "utf8");

    const q2 = new WorkstationTaskQueue({ queuePath, retryBackoffMs: [50, 100], maxAttempts: 3, maxRetainedTasks: 400, nowFn: () => clock, executor: makeExec() });
    for (let s = 0; s < 5; s++) { clock += 200; await q2.drain(); }
    assert.equal(q2.getSnapshot().counts.dead_letter, 5);
    permFail.clear(); q2.resume(); await q2.drain();
    assert(q2.getSnapshot().counts.succeeded === 150 && [...ran.values()].every((v) => v === 1));
    return { lock2BlockedDefaultAddress: true, mixedFreightBlockedSubmit: true, wal300BurstConverged: 150, walCrashesRecovered: crashed, walDuplicateExecutions: 0 };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// S8: CircuitBreaker 100-Call Meltdown + Multi-Signal Health Canary
async function scenarioS8() {
  let clock = T0, upstream = 0, shed = 0;
  const cb = new CircuitBreaker({ name: "kd100_gateway", failureThreshold: 5, cooldownMs: 1000, now: () => clock });
  for (let i = 0; i < 5; i++) await cb.execute(async () => { upstream++; throw new Error("ECONNRESET"); }).catch(() => {});
  await Promise.all(Array.from({ length: 95 }, () => cb.execute(async () => { upstream++; return 1; }).catch((e: { code?: string }) => { if (e?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR) shed++; })));
  assert(upstream === 5 && shed === 95);
  clock += 1001; await cb.execute(async () => { upstream++; throw new Error("still down"); }).catch(() => {}); assert.equal(cb.getState().state, "open");
  clock += 1001; await cb.execute(async () => { upstream++; return "ok"; }); assert.equal(cb.getState().state, "closed");

  const { db, callAdmin } = createHarness();
  for (let i = 1; i <= 10; i++) await recordDeadLetter(db, { service: "wxpay", operation: "refund", targetId: `r_${i}`, errorMessage: "502", nowUtcMs: T0 });
  for (let i = 1; i <= 20; i++) await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_mh_${i}`, { status: "manual_hold" }));
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "dailyReconcile", value: { ok: false, mismatchCount: 2, reconciledAt: T0 }, updatedAt: T0 });
  const red = await callAdmin("admin.systemHealthCheck", {});
  assert(red.ok);
  const d = red.data as { healthy: boolean; status: string; checks: Record<string, { status: string }> };
  assert(!d.healthy && d.status === "red" && d.checks.ledgerReconcile?.status === "red" && d.checks.deadLetters?.status === "red" && d.checks.manualBacklog?.status === "red");
  return { breakerShed95Of100: shed, halfOpenReopenAndRecoverOk: true, canaryDetectedAll3RedSignals: true };
}

// S9: 10,000-Record Database Scaling Proof
async function scenarioS9() {
  const inner = new InMemoryDb();
  const reads: Record<string, number> = {};
  const db: DbAdapter = {
    async get<T extends { _id: string }>(c: Parameters<DbAdapter["get"]>[0], id: string): Promise<T | null> { const r = await inner.get<T>(c, id); reads[c] = (reads[c] ?? 0) + (r ? 1 : 0); return r; },
    async find<T extends { _id: string }>(c: Parameters<DbAdapter["find"]>[0], p: (doc: T) => boolean): Promise<T[]> { const r = await inner.find<T>(c, p); reads[c] = (reads[c] ?? 0) + r.length; return r; },
    findWhere: (async <T extends { _id: string }>(c: Parameters<DbAdapter["findWhere"]>[0], f: Parameters<DbAdapter["findWhere"]>[1], fb?: (doc: T) => boolean, o?: Parameters<DbAdapter["findWhere"]>[3]): Promise<T[]> => { const r = await inner.findWhere<T>(c, f, fb, o); reads[c] = (reads[c] ?? 0) + r.length; return r; }) as DbAdapter["findWhere"],
    insert: (c, d) => inner.insert(c, d), put: (c, d) => inner.put(c, d), atomicUpdate: (c, id, g, m) => inner.atomicUpdate(c, id, g, m),
    remove: (c, id) => inner.remove(c, id), transaction: (fn) => inner.transaction(fn),
  };
  const resetReads = () => { for (const k of Object.keys(reads)) delete reads[k]; };
  const { seedCatalog, callAdmin } = createHarness(db);
  await seedCatalog();

  const WEAVERS = 400, HIST_PKGS = 10_000, ACTIVE_PKGS = 25, WAITING_FUNNELS = 100;
  const completedCount = new Map<string, number>();
  for (let i = 1; i <= WEAVERS; i++) {
    const wid = `usr_10k_${i}`; completedCount.set(wid, 0);
    await inner.insert(COLLECTIONS.USERS, makeWeaverDoc(wid, 2000 + i, { funnelStage: i <= 300 ? "approved" : "wait_capacity", doudianShopId: i <= 200 ? "D1" : "D2" }));
    if (i > 300) await inner.insert<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, { _id: `fun_${wid}`, userId: wid, stage: "wait_capacity", version: 1, createdAt: T0 - 5 * DAY_MS, updatedAt: T0 } as unknown as RecruitFunnelDoc);
  }
  for (let i = 1; i <= HIST_PKGS; i++) {
    const wid = `usr_10k_${((i - 1) % WEAVERS) + 1}`, ts = T0 - Math.floor(((HIST_PKGS - i) / HIST_PKGS) * 180 * DAY_MS);
    completedCount.set(wid, (completedCount.get(wid) ?? 0) + 1);
    await inner.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_10k_${i}`, { assignedWeaverId: asUserId(wid), status: "settled", updatedAt: ts }));
    await accrueSettledPackage(inner, { packageId: `pkg_10k_${i}`, weaverId: wid, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: ts });
  }
  for (const [wid, cnt] of completedCount) { const u = await inner.get<UserDoc>(COLLECTIONS.USERS, asUserId(wid)); if (u) await inner.put(COLLECTIONS.USERS, { ...u, completedOrderCount: cnt }); }
  for (let i = 1; i <= ACTIVE_PKGS; i++) await inner.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_10k_act_${i}`, { assignedWeaverId: asUserId(`usr_10k_${i}`), status: "making" }));

  const tFull = performance.now(), rFull = await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: T0 + 1000 }), fullMs = Number((performance.now() - tFull).toFixed(2));
  assert(rFull.ok && rFull.entriesScanned === HIST_PKGS);

  const T_NEXT = T0 + DAY_MS;
  for (let i = 1; i <= 100; i++) await accrueSettledPackage(inner, { packageId: `pkg_10k_d2_${i}`, weaverId: `usr_10k_${i}`, craftFeeFen: asFen(2200), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), nowUtcMs: T_NEXT + i * 1000 });
  const tInc = performance.now(), rInc = await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: T_NEXT + 200_000 }), incMs = Number((performance.now() - tInc).toFixed(2));
  const fullScanned = rFull.entriesScanned ?? 0, incScanned = rInc.entriesScanned ?? 0;
  assert(rInc.ok && incScanned <= 105);

  resetReads(); const tLw = performance.now(); assert((await callAdmin("admin.listWeavers", {}, T_NEXT + 300_000)).ok); const lwMs = Number((performance.now() - tLw).toFixed(2)); const lwPkgReads = reads[COLLECTIONS.ORDER_PACKAGES] ?? 0; assert.equal(lwPkgReads, ACTIVE_PKGS);
  resetReads(); const tRc = performance.now(); assert((await callAdmin("admin.getRecruitAdminState", {}, T_NEXT + 300_000)).ok); const rcMs = Number((performance.now() - tRc).toFixed(2)); const rcUserReads = reads[COLLECTIONS.USERS] ?? 0; assert.equal(rcUserReads, WAITING_FUNNELS);
  resetReads(); await callAdmin("admin.getAnalyticsSummary", {}, T_NEXT + 310_000); const coldPkgReads = reads[COLLECTIONS.ORDER_PACKAGES] ?? 0;
  resetReads(); const tAn = performance.now(); await callAdmin("admin.getAnalyticsSummary", {}, T_NEXT + 360_000); const anWarmMs = Number((performance.now() - tAn).toFixed(2)); const warmPkgReads = reads[COLLECTIONS.ORDER_PACKAGES] ?? 0; assert.equal(warmPkgReads, 0);

  return {
    records: { weavers: WEAVERS, packages: HIST_PKGS + ACTIVE_PKGS, ledgerEntries: HIST_PKGS + 100 },
    reconcile: { fullScanEntries: fullScanned, fullMs, incrementalEntries: incScanned, incMs, scanSavedPct: Number((((fullScanned - incScanned) / fullScanned) * 100).toFixed(1)) },
    listWeavers: { ms: lwMs, pkgReads: lwPkgReads, totalPkgs: HIST_PKGS + ACTIVE_PKGS },
    recruitAdminState: { ms: rcMs, userReads: rcUserReads, totalUsers: WEAVERS },
    analyticsSummary: { coldPkgReads, warmPkgReads, warmMs: anWarmMs },
  };
}

// S10: 5-Stage Aftersale Concurrency Storm
async function scenarioS10() {
  const { db, seedCatalog, callAdmin, callCron } = createHarness();
  await seedCatalog();
  await db.insert(COLLECTIONS.LEDGER_ACCOUNTS, { _id: asLedgerAccountId(LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH) as never, name: "对公银行户", category: "asset", normalSide: "debit" });
  const weaverIds = Array.from({ length: 10 }, (_, i) => `usr_w_s10_${i + 1}`);
  for (let i = 0; i < weaverIds.length; i++) await db.insert(COLLECTIONS.USERS, makeWeaverDoc(weaverIds[i]!, 3001 + i, { dailyCapacityMin: 480 }));

  const orderRows = Array.from({ length: 20 }, (_, i) => ({ externalOrderId: `DY_S10_ORD_${String(i + 1).padStart(2, "0")}`, skuCode: "SKU-HOT-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: `客${i + 1}*`, maskedPhone: `138****${String(1000 + i)}` }));
  const pendingRefundRows = orderRows.slice(0, 10).map((r) => ({ externalOrderId: r.externalOrderId, stage: "pending_review" as const, reason: "压测待审退款" }));
  const imp = await callAdmin("admin.commitDouyinCsv", { orderRows, refundRows: pendingRefundRows, dispatchableAtMs: T0 - 1000 });
  assert(imp.ok && (imp.data as { pendingReviewHeld: number }).pendingReviewHeld === 10);

  await Promise.all(Array.from({ length: 5 }, (_, i) => callCron("cron.dispatchTick", T0 + i * 100)));
  const allPkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  assert.equal(allPkgs.filter((p) => p.aftersaleState === "pending_review" && p.status === "confirming").length, 10);
  assert.equal(allPkgs.filter((p) => !p.aftersaleState && p.status === "offered").length, 10);

  const totalUnfrozen = (await Promise.all(Array.from({ length: 5 }, () => callAdmin("admin.commitDouyinCsv", { orderRows: [], refundRows: [], closedRefundExternalIds: pendingRefundRows.map((r) => r.externalOrderId), confirmZeroRefundsToday: true }, T0 + 2000))))
    .reduce((s, r) => s + (r.ok ? Number((r.data as { autoUnfrozenCount?: number })?.autoUnfrozenCount ?? 0) : 0), 0);
  assert.equal(totalUnfrozen, 10);

  await db.insert(COLLECTIONS.ORDERS, makeOrderDoc("ord_s10_pk", "DY_S10_PK_RACE"));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s10_pk_race", { orderIds: [asOrderId("ord_s10_pk")], externalOrderIds: ["DY_S10_PK_RACE"], assignedWeaverId: asUserId("usr_w_s10_1"), status: "ready_to_ship", aftersaleState: "cancel_pickup_pending" }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { _id: "ship_pkg_s10_pk_race", packageId: "pkg_s10_pk_race", fulfillMode: "douyin_online", trackingNo: "ZT_S10_PK_RACE", status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: T0 } as ShipmentDoc);
  const pkWins = (await Promise.all([
    ...Array.from({ length: 10 }, () => callAdmin("admin.confirmDouyinPickupCancelled", { packageId: "pkg_s10_pk_race", outcome: "cancelled" }, T0 + 3000)),
    ...Array.from({ length: 10 }, () => callAdmin("admin.confirmDouyinPickupCancelled", { packageId: "pkg_s10_pk_race", outcome: "already_picked_up" }, T0 + 3000)),
  ])).filter((r) => r.ok).length;
  assert.equal(pkWins, 1);
  if ((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s10_pk_race")))?.status === "cancelled_made") {
    assert.equal((await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_s10_1", "SKU-HOT-01")))?.availableQty, 1);
  }

  await db.insert(COLLECTIONS.ORDERS, makeOrderDoc("ord_s10_tr", "DY_S10_TR_RACE"));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg("pkg_s10_tr_race", { orderIds: [asOrderId("ord_s10_tr")], externalOrderIds: ["DY_S10_TR_RACE"], assignedWeaverId: asUserId("usr_w_s10_2"), status: "shipped", aftersaleState: "in_transit_intercept" }));
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { _id: "ship_pkg_s10_tr_race", packageId: "pkg_s10_tr_race", fulfillMode: "douyin_online", trackingNo: "ZT_S10_TR_RACE", status: "in_transit", pickupRetryCount: 0, version: 1, updatedAt: T0 } as ShipmentDoc);
  const trWins = (await Promise.all([
    ...Array.from({ length: 6 }, () => callAdmin("admin.resolveInTransitReturn", { packageId: "pkg_s10_tr_race", outcome: "return_to_weaver_stock", interceptFeeFen: 800 }, T0 + 4000)),
    ...Array.from({ length: 6 }, () => callAdmin("admin.resolveInTransitReturn", { packageId: "pkg_s10_tr_race", outcome: "return_to_station" }, T0 + 4000)),
    ...Array.from({ length: 6 }, () => callAdmin("admin.resolveInTransitReturn", { packageId: "pkg_s10_tr_race", outcome: "failed_to_signed_return" }, T0 + 4000)),
  ])).filter((r) => r.ok).length;
  assert.equal(trWins, 1);

  for (let i = 1; i <= 50; i++) {
    await db.insert(COLLECTIONS.ORDERS, makeOrderDoc(`ord_s10_sg_${i}`, `DY_S10_SG_${i}`, T0 - 10 * DAY_MS));
    await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_s10_sg_${i}`, {
      orderIds: [asOrderId(`ord_s10_sg_${i}`)], externalOrderIds: [`DY_S10_SG_${i}`], assignedWeaverId: asUserId(`usr_w_s10_${((i - 1) % 10) + 1}`),
      status: "signed", signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS, ...(i <= 25 ? { aftersaleState: "signed_return_pending" as const } : {}),
    }));
  }
  assert.equal((await callCron("cron.dailySettleAndReconcile", T0 + 5000)).ok, true);
  const frozenAfter = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p._id.startsWith("pkg_s10_sg_") && p.aftersaleState === "signed_return_pending");
  const settledAfter = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p._id.startsWith("pkg_s10_sg_") && p.status === "settled_ready");
  assert(frozenAfter.every((p) => p.status === "signed") && settledAfter.length === 25);

  const stationWins = (await Promise.all(Array.from({ length: 10 }, () => callAdmin("admin.recordDouyinReturnAtStation", { packageId: "pkg_s10_sg_1" }, T0 + 6000)))).filter((r) => r.ok).length;
  assert.equal(stationWins, 1);

  const tOv = performance.now(), ov = await callAdmin("admin.overview", {}, T0 + 7000), ovMs = Number((performance.now() - tOv).toFixed(2));
  assert(ov.ok);
  const activeCases = ((ov.data as { aftersaleCases?: unknown[] })?.aftersaleCases ?? []).length;
  assert(activeCases >= 24);
  const rec = await reconcileAllWeaverAccounts(db, weaverIds, { incremental: false, nowUtcMs: T0 + 8000 });
  assert.equal(rec.ok, true);
  return { pendingReviewFrozen: 10, cleanDispatched: 10, unfreeze5xStormExact: 10, pickupCancel20xRaceWinners: 1, inTransit18x3WayRaceWinners: 1, signed7dFrozenHeld: frozenAfter.length, signed7dCleanSettled: 25, returnStation10xRaceWinners: 1, overviewActiveCases: activeCases, overviewMs: ovMs, ledgerMismatches: 0 };
}

// S11: Workstation Auto-Cancel Pickup Storm + Browser Hang Auto-Heal
async function scenarioS11() {
  const items = Array.from({ length: 300 }, (_, i) => {
    const m = i % 3;
    return { shop_order_id: `69581000${String(i).padStart(4, "0")}`, aftersale_status_text: m === 0 ? "待商家审核" : m === 1 ? "退款成功" : "售后关闭", reason_text: m === 0 ? "协商中" : m === 1 ? "已退货" : "买家撤销", ...(m === 1 ? { return_logistics_code: `SF8800${String(i).padStart(4, "0")}` } : {}) };
  });
  const tParse = performance.now(), parsed = parseDoudianAftersaleListJson({ data: { items } }), parseMs = Number((performance.now() - tParse).toFixed(2));
  assert(parsed.rows.filter((r) => r.stage === "pending_review").length === 100 && parsed.rows.filter((r) => r.stage === "confirmed").length === 100 && parsed.closedOrderIds?.length === 100);

  const { db, adminToken, seedCatalog, cloudClient } = createHarness();
  await seedCatalog();
  await db.insert(COLLECTIONS.USERS, makeWeaverDoc("usr_w_s11", 3101));
  for (let i = 1; i <= 10; i++) {
    const extId = `DY_S11_CN_${String(i).padStart(2, "0")}`;
    await db.insert(COLLECTIONS.ORDERS, makeOrderDoc(`ord_s11_${i}`, extId));
    await db.insert(COLLECTIONS.ORDER_PACKAGES, makePkg(`pkg_s11_${i}`, { orderIds: [asOrderId(`ord_s11_${i}`)], externalOrderIds: [extId], assignedWeaverId: asUserId("usr_w_s11"), status: "ready_to_ship", aftersaleState: "cancel_pickup_pending" }));
    await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { _id: `ship_pkg_s11_${i}`, packageId: `pkg_s11_${i}`, fulfillMode: "douyin_online", trackingNo: `ZT_S11_${i}`, status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: T0 } as ShipmentDoc);
  }

  let recoverCount = 0, hangInjected = false;
  const fakeTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      if (!hangInjected) { hangInjected = true; throw new Error(`page.goto: Timeout 35000ms exceeded. navigating to "${pageUrl}", had not committed`); }
      const resp = pageUrl.includes("address") ? [{ url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", status: 200, body: { code: 0, data: { total: 1, list: [{ id: "a1", user_name: "D1-ZJ264101-林织3101", is_default: 0, is_send_default: 0, province: "浙江省", city: "杭州市", mobile: "13810003101" }] } } }]
        : pageUrl.includes("aftersale") ? [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { total: 0, list: [] } } }]
        : pageUrl.includes("order/list") ? [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { code: 0, data: [] } }] : [];
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: resp };
    },
    async recoverBrowserNetwork() { recoverCount++; return { recovered: true, stage: "network_service", detail: "模拟重建 NetworkService 成功" }; },
    async executeCloneListing() { throw new Error("unused"); },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async executeOnlinePostGroup() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
    async cancelOnlinePostPickup({ externalOrderId }) {
      const idx = Number(externalOrderId.slice(-2));
      return idx <= 5 ? { ok: true, outcome: "cancelled", detail: "已自动取消寄件" } : idx <= 8 ? { ok: false, outcome: "already_picked_up", detail: "快递员已揽收" } : { ok: false, outcome: "cancel_failed", detail: "取消按钮未找到" };
    },
  };

  const ws = createWorkstationServer({ statePath: null, transport: fakeTransport, cloudClient });
  await new Promise<void>((r) => ws.server.listen(0, "127.0.0.1", () => r()));
  const port = (ws.server.address() as { port: number }).port;
  try {
    const postSc = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${port}/api/workstation/self-check`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3880", "X-Workstation-Token": ws.workstationToken }, body: JSON.stringify(body) });
    const sc = (await (await postSc({ mode: "light", force: true, cloudAdminToken: adminToken })).json()) as { data: { status: string; items: Array<{ id: string; status: string }> } };
    assert(sc.data.status === "green" && sc.data.items.find((x) => x.id === "doudian_session")?.status === "healed" && recoverCount === 1);

    const tCache = performance.now();
    const cached = await Promise.all(Array.from({ length: 10 }, () => postSc({ mode: "light", force: false }).then((r) => r.json() as Promise<{ ok: boolean; data: { fromCache: boolean } }>)));
    const cacheBurstMs = Number((performance.now() - tCache).toFixed(2));
    assert(cached.every((b) => b.ok && b.data.fromCache));

    await ws.engine.runOrdersAndStockCruise({ pullOnly: true });
    const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p._id.startsWith("pkg_s11_"));
    const cancelledMade = pkgs.filter((p) => p.status === "cancelled_made").length;
    const escalated = pkgs.filter((p) => p.status === "shipped" && p.aftersaleState === "in_transit_intercept").length;
    const stillPending = pkgs.filter((p) => p.status === "ready_to_ship" && p.aftersaleState === "cancel_pickup_pending").length;
    const stock = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_s11", "SKU-HOT-01"));
    assert(cancelledMade === 5 && escalated === 3 && stillPending === 2 && stock?.availableQty === 5);
    return { aftersale300ParseMs: parseMs, browserHangAutoHealed: true, selfCheck10xCachedBurstMs: cacheBurstMs, autoCancelSucceeded: 5, autoCancelEscalatedToInTransit: 3, autoCancelFailedKeptLoud: 2, weaverStockRestored: 5, exceptionCardsRaised: ws.engine.getSnapshot().exceptions.length };
  } finally {
    await ws.closeTransport(); ws.wsHub.closeAll(); await new Promise<void>((r) => ws.server.close(() => r()));
  }
}

const SCENARIOS: ReadonlyArray<[string, string, () => Promise<Record<string, unknown>>]> = [
  ["S1", "Flash-Sale Oversell + 20x CSV Storm + 20x Reviewer CAS Race", scenarioS1],
  ["S2", "Adversarial Overdrafts + 2-Stage Return Station + Double-Entry Parity", scenarioS2],
  ["S3", "Out-of-Order Webhooks + Forged Sign + 16:45 Cutoff + Loss/Claim", scenarioS3],
  ["S4", "Skip-Review Guard + Weaver Busy Exit Block + Deposit Refund", scenarioS4],
  ["S5", "D1 500-Slot Wall -> D2 Spillover + 80k/95k Tax Brake + Entity Migration", scenarioS5],
  ["S6", "14-Day Bank Payout Partial Failure + Retry Export + Void Batch", scenarioS6],
  ["S7", "Workstation 5-Lock Dispatch Adversarial + 300-Task WAL Crash Chaos", scenarioS7],
  ["S8", "CircuitBreaker 100-Call Meltdown + Multi-Signal Health Canary", scenarioS8],
  ["S9", "10,000-Record Database Scaling Proof (Zero Full-Scan Regression)", scenarioS9],
  ["S10", "5-Stage Aftersale Concurrency Storm (20x Races + 7d Freeze + Ledger)", scenarioS10],
  ["S11", "Workstation Auto-Cancel Pickup Storm + Browser Hang Auto-Heal", scenarioS11],
];

async function main() {
  const results = [];
  for (const [id, name, fn] of SCENARIOS) {
    const t0 = performance.now();
    try {
      results.push({ id, name, ok: true, ms: Number((performance.now() - t0).toFixed(1)), metrics: await fn() });
    } catch (err: unknown) {
      results.push({ id, name, ok: false, ms: Number((performance.now() - t0).toFixed(1)), metrics: {}, error: err instanceof Error ? err.stack || err.message : String(err) });
    }
  }
  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({ ok: failed.length === 0, passed: results.length - failed.length, failed: failed.length, results }, null, 2));
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
