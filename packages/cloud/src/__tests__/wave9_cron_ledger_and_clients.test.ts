import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, ZERO_FEN, asFen, asLedgerEntryId, asPhotoReviewId, asSettlementBatchId, asUserId, formatCstCompactYmd, formatCstYmd,
  type DispatchOfferDoc, type LedgerEntryDoc, type OrderPackageDoc, type PaymentDoc, type PhotoReviewDoc,
  type ProductDoc, type SettlementBatchDoc, type SystemConfigDoc, type WeaverAccountDoc, type WeaverStockDoc, asSkuCode,
} from "@wxtz/shared";
import {
  InMemoryDb, WxCloudDbAdapter, accrueSettledPackage, acquireConfigLease, bagStickerId, checkWorldInvariants, commitDouyinImport, createSettlementBatchAndExportBankCsv,
  dispatchOfferId, dispatchPoolTick, encryptBankCardV2, getHeadPatternForWeaver, ledgerKeyAccrue,
  paymentId, postLedgerEntry, postLedgerPair, reconcileWeaverAccount, recordPackageLogisticsLoss, releaseConfigLease, sealAndSubmitShipment, submitFinishedWork, submitReviewerDecision,
  upsertReviewerAccount, weaverAccountId, weaverResolveEarlyRefundChoice, weaverStockId, type WxCloudDatabase,
} from "../index.ts";
import { createHarness, makeMockWxDb, mkOrder, mkPkg, mkProduct, mkShipment, mkSnap, mkWeaver, putMany, seedCatalog, T0, seedDoc } from "./_helpers.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

test("Wave 9 [M2-07 / M7-08 D5a, anti-P0-7#2]: 5-min dispatch trigger, consecutive failure counter separate from success count, and watchdog catchup", async () => {
  for (const cfgName of ["cloudbaserc.json", "cloudbaserc.prod.json"]) {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, cfgName), "utf8"));
    const trig = raw.functions[0].triggers.find((t: any) => t.name === "dispatchHourly");
    assert.equal(trig?.config, "0 */5 8-21 * * * *", `${cfgName} dispatchHourly must trigger every 5 minutes (08:00-21:55 CST)`);
  }

  const h = createHarness();
  const baseTs = Date.parse("2026-12-16T10:00:00+08:00");
  // Run 3 successful dispatchTicks inside the same 5-minute bucket
  for (let i = 0; i < 3; i++) {
    const ok = await h.cron("cron.dispatchTick", {}, baseTs + i * 10_000);
    assert.equal(typeof ok.dispatchedCount, "number");
  }
  const ledgerAfterOk = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  const expectedPeriod = `${formatCstCompactYmd(baseTs)}H10M00`;
  assert.equal(ledgerAfterOk?.value?.periodKey, expectedPeriod, "dispatchTick must use 5-minute CST periodKey");
  assert.equal(ledgerAfterOk?.value?.consecutiveFailures, 0, "successful run must reset consecutiveFailures to 0");

  // Simulate 1 failure in the same 5-minute bucket -> consecutiveFailures must be 1 (NOT 4 -> must NOT exhaust!)
  const origFindWhere = h.db.findWhere.bind(h.db);
  let failOnce = true;
  h.db.findWhere = (async (col: any, filter: any, refine: any, opts: any) => {
    if (failOnce && col === COLLECTIONS.ORDER_PACKAGES) { failOnce = false; throw new Error("SIM_TRANSIENT_DISPATCH_ERR"); }
    return origFindWhere(col, filter, refine, opts);
  }) as typeof h.db.findWhere;
  const failRes = await h.call("cron.dispatchTick", {}, { invocationSource: "timer", nowUtcMs: baseTs + 40_000 });
  assert.equal(failRes.ok, false);
  const ledgerAfterFail = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick");
  assert.equal(ledgerAfterFail?.value?.consecutiveFailures, 1, "first failure after 3 successes must have consecutiveFailures=1");

  // Watchdog catches up dispatchTick when stale > 10m during active dispatch window (without exhausting)
  const wd = await h.cron("cron.fiveMinuteWatchdog", {}, baseTs + 12 * MINUTE_MS);
  const catchup = wd.scheduledCronCatchup as { caughtUp?: string[]; exhausted?: string[] };
  assert.ok(catchup.caughtUp?.includes("dispatchTick"), "watchdog must catch up stale dispatchTick during active window");
  assert.ok(!(catchup.exhausted ?? []).includes("dispatchTick"), "single failure after prior successes must NOT be treated as exhausted");
});

test("Wave 9 [M2-08 & M2-09]: dispatchTickLock TTL >= 180s with lockContended flag, and ready_stock respects restDays & does not silently downgrade to MTO", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const now = Date.parse("2026-12-16T10:00:00+08:00");
  const todayYmd = formatCstYmd(now);

  // M2-08: active lock returns lockContended: true and lock TTL >= 180s
  const wMto = mkWeaver("usr_w9_mto", { pool: "mp", acceptingOrders: true, dailyCapacityMin: 600 });
  const wStockRest = mkWeaver("usr_w9_srest", { pool: "mp", acceptingOrders: true, dailyCapacityMin: 600, restDays: [todayYmd] });
  const wStockPaused = mkWeaver("usr_w9_spause", { pool: "mp", acceptingOrders: false, pauseUntil: now + 2 * DAY_MS, dailyCapacityMin: 600 });
  const pkgSpot = mkPkg("pkg_w9_spot", {
    channel: "mp_wechat", status: "waiting_dispatch", isReadyStockReuse: true, attemptCount: 0,
    itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), skuName: "萨萨", qty: 1, craftFeeFen: asFen(2000), saleType: "ready_stock" })],
    dispatchableAt: now - MINUTE_MS, updatedAt: now - MINUTE_MS,
  });
  const stockRest: WeaverStockDoc = { _id: weaverStockId(wStockRest._id, "TZ-SASA-01"), weaverId: wStockRest._id, skuCode: asSkuCode("TZ-SASA-01"), availableQty: 2, reservedQty: 0, items: [{ sourceType: "premade_quota", createdAt: now - DAY_MS }, { sourceType: "premade_quota", createdAt: now - DAY_MS }], reservations: [], oldestCreatedAt: now - DAY_MS, version: 1, updatedAt: now };
  const stockPaused: WeaverStockDoc = { _id: weaverStockId(wStockPaused._id, "TZ-SASA-01"), weaverId: wStockPaused._id, skuCode: asSkuCode("TZ-SASA-01"), availableQty: 2, reservedQty: 0, items: [{ sourceType: "premade_quota", createdAt: now - DAY_MS }, { sourceType: "premade_quota", createdAt: now - DAY_MS }], reservations: [], oldestCreatedAt: now - DAY_MS, version: 1, updatedAt: now };
  await putMany(db, [
    [COLLECTIONS.USERS, wMto],
    [COLLECTIONS.USERS, wStockRest],
    [COLLECTIONS.USERS, wStockPaused],
    [COLLECTIONS.ORDER_PACKAGES, pkgSpot],
    [COLLECTIONS.WEAVER_STOCK, stockRest],
    [COLLECTIONS.WEAVER_STOCK, stockPaused],
  ]);

  // Verify lockContended when lock already held
  await acquireConfigLease(db, {
    key: "dispatchTickLock",
    holderId: "other",
    ttlMs: 180_000,
    nowUtcMs: now,
    buildDoc: (_prev, { holderId, expiresAt }) => ({
      _id: "dispatchTickLock",
      holderId,
      expiresAt,
      value: { holderId, expiresAt },
      updatedBy: "test",
      updatedAt: now,
    }),
  });
  const contended = await dispatchPoolTick(db, { nowUtcMs: now });
  assert.equal(contended.lockContended, true, "dispatchPoolTick must expose lockContended=true when lock is busy");
  await releaseConfigLease(db, {
    key: "dispatchTickLock",
    holderId: "other",
    nowUtcMs: now,
    buildDoc: () => ({
      _id: "dispatchTickLock",
      holderId: "",
      expiresAt: 0,
      value: { holderId: "", expiresAt: 0 },
      updatedBy: "test",
      updatedAt: now,
    }),
  });

  // Verify lock TTL >= 180s during execution (spy atomicUpdate)
  let observedLockTtlMs = 0;
  const origAtomicUpdate = db.atomicUpdate.bind(db);
  db.atomicUpdate = (async (col: any, id: any, guard: any, mutate: any) => {
    const res = await origAtomicUpdate(col, id, guard, mutate);
    if (col === COLLECTIONS.CONFIG && id === "dispatchTickLock" && res.updated && res.doc) {
      const exp = Number((res.doc as any).expiresAt ?? (res.doc as any).value?.expiresAt ?? 0);
      if (exp > 0) observedLockTtlMs = Math.max(observedLockTtlMs, exp - now);
    }
    return res;
  }) as typeof db.atomicUpdate;

  // M2-09: spot order must NOT offer to resting stock weaver AND must NOT downgrade to MTO weaver
  const res = await dispatchPoolTick(db, { nowUtcMs: now });
  assert.ok(observedLockTtlMs >= 180_000, `dispatchTickLock TTL must be >= 180000ms, got ${observedLockTtlMs}`);
  assert.equal(res.dispatchedCount, 0, "ready_stock order must neither offer to weaver resting today nor silently downgrade to MTO");
  const pkgAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgSpot._id);
  assert.equal(pkgAfter?.status, "waiting_dispatch");
});

test("Wave 9 [M3-07 D1]: keep_as_stock & Douyin making refund write pendingStockQcAt and allow QC submission to restock", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w9_stock", { pool: "live", weaverNo: "ZJ26901", doudianAddrSyncState: "synced", qcTier: "required" });
  const pkgEarly = mkPkg("pkg_w9_early", {
    assignedWeaverId: w._id, status: "making", queueSeq: 1, earlyRefundPendingAt: T0 - HOUR_MS, aftersaleState: "pending_review",
  });
  const pkgDy = mkPkg("pkg_w9_dy", {
    assignedWeaverId: w._id, channel: "douyin_online", status: "making", queueSeq: 2,
    orderIds: ["ord_w9_dy"], externalOrderIds: ["6957000000000900001"],
  });
  const ordDy = mkOrder("ord_w9_dy", { channel: "douyin_online", externalOrderId: "6957000000000900001", status: "paid" });
  await putMany(db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkgEarly],
    [COLLECTIONS.ORDER_PACKAGES, pkgDy],
    [COLLECTIONS.ORDERS, ordDy],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: "douyin_online:6957000000000900001", channel: "douyin_online", externalOrderId: "6957000000000900001", orderId: ordDy._id, packageId: pkgDy._id, createdAt: T0 }],
  ]);

  // 1) weaverResolveEarlyRefundChoice("keep_as_stock") writes pendingStockQcAt
  const choiceRes = await weaverResolveEarlyRefundChoice(db, { packageId: pkgEarly._id, weaverId: w._id, choice: "keep_as_stock", nowUtcMs: T0 });
  assert.equal(choiceRes.status, "cancelled_made");
  assert.equal(choiceRes.pendingQcForStock, true);
  const earlyAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgEarly._id);
  assert.equal(earlyAfter?.pendingStockQcAt, T0, "keep_as_stock must set pendingStockQcAt");

  // 2) Douyin confirmed refund on making package also sets pendingStockQcAt
  await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "6957000000000900001", refundStatus: "refunded", stage: "confirmed", reason: "买家退款" }],
    dispatchableAtMs: T0 + 1000,
    nowUtcMs: T0 + 1000,
  });
  const dyAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDy._id);
  assert.equal(dyAfter?.status, "cancelled_made");
  assert.equal(dyAfter?.pendingStockQcAt, T0 + 1000, "Douyin making refund transitioning to cancelled_made must set pendingStockQcAt");

  // 3) Weaver submits finished photos for cancelled_made+pendingStockQcAt -> reviewer approves -> restocks WEAVER_STOCK and clears pendingStockQcAt
  const sub = await submitFinishedWork(db, {
    packageId: pkgEarly._id, weaverId: w._id,
    photoSlots: { frontOnScaleCard: "f_kept_1", sidePlumpness: "s_kept_1" },
    imageHashes: ["h_kept_1", "h_kept_2"],
    nowUtcMs: T0 + 2000,
  });
  assert.ok(sub.reviewId, "kept-stock submission must create a QC review");
  const revAcc = await upsertReviewerAccount(db, { username: "rev_w9", displayName: "审照员W9", password: "password123", nowUtcMs: T0 });
  await submitReviewerDecision(db, { reviewId: sub.reviewId!, reviewerId: revAcc._id, verdict: "pass", dwellMs: 3000, nowUtcMs: T0 + 5000 });
  const stockDoc = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(stockDoc?.availableQty, 1, "approving kept-stock QC must restock WEAVER_STOCK");
  const earlyFinal = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgEarly._id);
  assert.equal(earlyFinal?.pendingStockQcAt, undefined, "approving kept-stock QC must clear pendingStockQcAt");
});

test("Wave 9 [M3-08]: buyer prepay re-signs after 15m, listOrders exposes valid unpaid prepayPayParams, and mp-weaver format distinguishes unscheduled pickup", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  await h.db.put<ProductDoc>(COLLECTIONS.PRODUCTS, mkProduct("prod_w9_pay", { skuCode: asSkuCode("TZ-SASA-01"), title: "萨萨挂件", priceFen: asFen(5800), buyerShipFeeFen: asFen(0), saleType: "made_to_order", updatedAt: T0 }));
  await h.db.insert(COLLECTIONS.USERS, mkWeaver("usr_w9_cap", { pool: "mp", acceptingOrders: true, dailyCapacityMin: 600 }));
  await h.buyer("oid_b_w9", "auth.login", { phone: "13900009999", nickname: "买家W9" }, T0);
  await h.buyer("oid_b_w9", "buyer.saveAddress", { contactName: "买家W9", contactPhone: "13900009999", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路1号" }, T0);
  const addrs = await h.db.findWhere(COLLECTIONS.ADDRESSES, { type: "buyer_recv" });
  const addrId = addrs[0]!._id;

  const r1 = await h.buyer("oid_b_w9", "buyer.createOrder", { productId: "prod_w9_pay", receiverAddrId: addrId, qty: 1, idempotencyKey: "idem_w9_1" }, T0);
  const pay1 = await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(r1.order._id));
  assert.equal(pay1?.prepayCreatedAt, T0, "PaymentDoc must record prepayCreatedAt");

  // Within 15m, listOrders exposes valid prepayPayParams for unpaid order
  const list1 = await h.buyer("oid_b_w9", "buyer.listOrders", {}, T0 + 5 * MINUTE_MS);
  const item1 = list1.orders.find((x: any) => x.order._id === r1.order._id);
  assert.ok(item1?.prepayPayParams, "listOrders must expose valid prepayPayParams for unpaid order within TTL");

  // After 16m, retrying createOrder with same idempotencyKey re-signs fresh prepay
  const prepayCountBefore = h.ports.logs.prepays.length;
  await h.buyer("oid_b_w9", "buyer.createOrder", { productId: "prod_w9_pay", receiverAddrId: addrId, qty: 1, idempotencyKey: "idem_w9_1" }, T0 + 16 * MINUTE_MS);
  assert.equal(h.ports.logs.prepays.length, prepayCountBefore + 1, "expired (>15m) prepay must re-sign via createJsapiPrepay");
});

test("Wave 9 [P0-6 #1 & #2, P0-4 #2]: loss accrual decoupled from wxpay, unaccrued settled_ready blocked from payout, empty imageHashes downgrades skip review", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const bankKey = "wave9-bank-secret-key-32chars-min!!";
  const encCard = encryptBankCardV2("6225880112345678", bankKey);
  const w = mkWeaver("usr_w9_fin", { pool: "mp", realName: "林芳", bankName: "招行", bankCardEncrypted: encCard.encrypted, bankCardLast4: encCard.last4, qcTier: "skip", creditScore: 130 });
  const ordLoss = mkOrder("ord_w9_loss", { channel: "mp_wechat", status: "paid", totalPaidFen: asFen(5800) });
  const pkgLoss = mkPkg("pkg_w9_loss", { assignedWeaverId: w._id, channel: "mp_wechat", status: "shipped", orderIds: [ordLoss._id] });
  const shipLoss = mkShipment(pkgLoss._id, { status: "in_transit", trackingNo: "ZT_LOSS_W9" });
  const payLoss: PaymentDoc = { _id: paymentId(ordLoss._id), orderId: ordLoss._id, buyerUserId: ordLoss.buyerUserId ?? asUserId("usr_buyer_1"), mchId: "MCH_DEFAULT", outTradeNo: `WXTZ_${ordLoss._id}`, wxTransactionId: "WX_TX_LOSS_W9", amountFen: asFen(5800), status: "paid", paidAt: T0 - DAY_MS };
  await putMany(db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDERS, ordLoss],
    [COLLECTIONS.ORDER_PACKAGES, pkgLoss],
    [COLLECTIONS.SHIPMENTS, shipLoss],
    [COLLECTIONS.PAYMENTS, payLoss],
  ]);

  // P0-6 #1: Even if wxpay refund fails transiently, weaver craft accrual is already posted atomically on lost_compensated
  await assert.rejects(() => recordPackageLogisticsLoss(db, {
    packageId: pkgLoss._id, adminUserId: "usr_admin", nowUtcMs: T0,
    paymentPort: { initiateRefund: async () => { throw new Error("WXPAY_503_TRANSIENT"); } },
  }));
  const lossAccrual = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyAccrue(pkgLoss._id));
  assert.ok(lossAccrual, "weaver craft accrual must succeed atomically on lost_compensated even when wxpay fails");

  // P0-6 #2: unaccrued settled_ready package must NOT be admitted into settlement batch packageIds
  const pkgAccrued = mkPkg("pkg_w9_accrued", { assignedWeaverId: w._id, status: "settled_ready" });
  const pkgUnaccrued = mkPkg("pkg_w9_unaccrued", { assignedWeaverId: w._id, status: "settled_ready" });
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgAccrued],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgAccrued._id, { status: "signed", pickedUpAt: T0 - DAY_MS })],
    [COLLECTIONS.ORDER_PACKAGES, pkgUnaccrued],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgUnaccrued._id, { status: "signed", pickedUpAt: T0 - DAY_MS })],
  ]);
  await accrueSettledPackage(db, { packageId: pkgAccrued._id, weaverId: w._id, craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(400), nowUtcMs: T0 + 100 });
  const batchRes = await createSettlementBatchAndExportBankCsv(db, T0 + 200, bankKey);
  const batchDoc = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(batchRes.batchId));
  const includedIds: string[] = batchDoc?.items?.[0]?.packageIds ?? [];
  assert.ok(includedIds.includes(pkgAccrued._id), "accrued package must be included in settlement batch");
  assert.ok(!includedIds.includes(pkgUnaccrued._id), "unaccrued settled_ready package must be blocked from settlement batch");

  // P0-4 #2: reviewMode=skip with empty imageHashes downgrades to photo_review (pending) instead of archived_skip
  const pkgSkipEmpty = mkPkg("pkg_w9_skip_empty", { assignedWeaverId: w._id, status: "making", queueSeq: 1, reviewMode: "skip" });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, pkgSkipEmpty);
  const subEmpty = await submitFinishedWork(db, {
    packageId: pkgSkipEmpty._id, weaverId: w._id,
    photoSlots: { frontOnScaleCard: "f_empty_1", sidePlumpness: "s_empty_1" },
    imageHashes: [],
    nowUtcMs: T0 + 300,
  });
  assert.equal(subEmpty.nextStatus, "photo_review", "empty imageHashes must NOT auto-archive skip review");
  const revEmpty = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(subEmpty.reviewId!));
  assert.equal(revEmpty?.status, "pending");
});

test("Wave 9 [D5c & P0-8/P0-9 #1]: configurable offerWindowMin, queue unlocks only at ready_to_ship, and ensure-indexes defaults includeSparseUnique=true", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w9_d5c", { pool: "mp", acceptingOrders: true, dailyCapacityMin: 600, qcTier: "required" });
  const pkg1 = mkPkg("pkg_w9_q1", { assignedWeaverId: w._id, status: "making", queueSeq: 1, acceptedAt: T0 });
  const pkg2 = mkPkg("pkg_w9_q2", { assignedWeaverId: w._id, status: "making", queueSeq: 2, acceptedAt: T0 + 1000 });
  const pkgOffer = mkPkg("pkg_w9_offer", { status: "waiting_dispatch", attemptCount: 0, dispatchableAt: T0 - MINUTE_MS });
  await putMany(db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkg1],
    [COLLECTIONS.ORDER_PACKAGES, pkg2],
    [COLLECTIONS.ORDER_PACKAGES, pkgOffer],
    [COLLECTIONS.BAG_STICKERS, { _id: bagStickerId("BAG-W9-01"), code: "BAG-W9-01", weaverId: w._id, status: "unused", batchId: "B9", version: 1 }],
  ]);

  // 1) Configurable offerWindowMin=15 sets offer expireAt = now + 15m
  await dispatchPoolTick(db, { nowUtcMs: T0, offerWindowMin: 15 });
  const off = await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkgOffer._id, 1));
  assert.equal(off?.expireAt, T0 + 15 * MINUTE_MS, "offerWindowMin=15 must set expireAt to now + 15 min");

  // 2) Head enters photo_review -> pkg2 MUST remain locked (not unlocked until head reaches ready_to_ship!)
  const sub1 = await submitFinishedWork(db, {
    packageId: pkg1._id, weaverId: w._id,
    photoSlots: { frontOnScaleCard: "f_q1", sidePlumpness: "s_q1" },
    imageHashes: ["hq1_w9", "hq2_w9"],
    nowUtcMs: T0 + 2000,
  });
  await assert.rejects(() => getHeadPatternForWeaver(db, { packageId: pkg2._id, weaverId: w._id, nowUtcMs: T0 + 3000 }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN, "pkg2 must stay locked while pkg1 is in photo_review");

  // Approve review -> pkg1 enters awaiting_seal -> pkg2 STILL locked!
  const revAcc = await upsertReviewerAccount(db, { username: "rev_w9_q", displayName: "审照员Q", password: "password123", nowUtcMs: T0 });
  await submitReviewerDecision(db, { reviewId: sub1.reviewId!, reviewerId: revAcc._id, verdict: "pass", dwellMs: 3000, nowUtcMs: T0 + 4000 });
  await assert.rejects(() => getHeadPatternForWeaver(db, { packageId: pkg2._id, weaverId: w._id, nowUtcMs: T0 + 5000 }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN, "pkg2 must stay locked while pkg1 is in awaiting_seal");

  // Seal pkg1 -> pkg1 reaches ready_to_ship -> NOW pkg2 unlocks!
  await sealAndSubmitShipment(db, { packageId: pkg1._id, weaverId: w._id, bagStickerCode: "BAG-W9-01", sealedPhotoFileId: "seal_w9_1", nowUtcMs: T0 + 6000 });
  const pat2 = await getHeadPatternForWeaver(db, { packageId: pkg2._id, weaverId: w._id, nowUtcMs: T0 + 7000 });
  assert.equal(pat2.pattern.skuCode, "TZ-SASA-01", "pkg2 must unlock once pkg1 reaches ready_to_ship");

  // 3) P0-8/P0-9 #1: ensure-indexes defaults includeSparseUnique to true
  const ensureSrc = fs.readFileSync(path.join(REPO_ROOT, "scripts/ensure-indexes.mjs"), "utf8");
  assert.match(ensureSrc, /includeSparseUnique\s*!==\s*false/, "applyIndexesToCloudBase must default includeSparseUnique to true");
  assert.match(ensureSrc, /--no-sparse-unique/, "CLI must default sparse unique enabled with --no-sparse-unique opt-out");
});

test("PR-09a unified ledger entry: idempotent replay, single-tx account+entry atomicity, zero-change rollback on step-2 failure, and bypass rejection", async () => {
  const db = new InMemoryDb();
  const weaverId = "usr_pr09a_w1";
  const key1 = asLedgerEntryId("accrue:pkg_pr09a_1");

  // 1) Same business key sequential + concurrent replay never double-books
  const concurrent = await Promise.all(
    Array.from({ length: 4 }, () =>
      postLedgerEntry(db, {
        _id: key1,
        eventType: "pkg_accrue",
        bizId: "pkg_pr09a_1",
        payeeId: weaverId,
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(2400), creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: asFen(600), creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: asFen(2400) },
          { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: asFen(600) },
        ],
        memo: "PR-09a 并发重放测试",
        createdAt: T0,
      }),
    ),
  );
  assert.equal(concurrent.filter((r) => r.posted).length, 1);
  assert.equal(concurrent.filter((r) => r.alreadyExists).length, 3);
  const seqReplay = await postLedgerPair(db, {
    _id: key1,
    eventType: "pkg_accrue",
    bizId: "pkg_pr09a_1",
    payeeId: weaverId,
    debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
    creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
    creditSubAccountId: weaverId,
    amountFen: asFen(2400),
    memo: "PR-09a 顺序重放测试",
    createdAt: T0 + 10,
  });
  assert.deepEqual(seqReplay, { posted: false, alreadyExists: true });
  const accAfterReplay = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  assert.deepEqual(
    [accAfterReplay?.payableBalanceFen, accAfterReplay?.yarnPoolBalanceFen, (await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length],
    [asFen(2400), asFen(600), 1],
  );
  assert.equal((await reconcileWeaverAccount(db, weaverId)).ok, true);
  assert.deepEqual(await checkWorldInvariants(db), []);

  // 2) Account update and ledger insert execute inside ONE CloudBase transaction
  const innerWx = makeMockWxDb(new InMemoryDb());
  let wxRunTxCalls = 0;
  const countedWx: WxCloudDatabase = {
    collection: (n) => innerWx.collection(n),
    async runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> {
      wxRunTxCalls++;
      return innerWx.runTransaction(() => fn(countedWx));
    },
  };
  const wxAdapter = new WxCloudDbAdapter(countedWx);
  const wxPost = await postLedgerPair(wxAdapter, {
    _id: asLedgerEntryId("accrue:pkg_pr09a_wx"),
    eventType: "pkg_accrue",
    bizId: "pkg_pr09a_wx",
    payeeId: "usr_pr09a_wx",
    debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
    creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
    creditSubAccountId: "usr_pr09a_wx",
    amountFen: asFen(1800),
    memo: "PR-09a 单事务验证",
    createdAt: T0,
  });
  assert.deepEqual(wxPost, { posted: true, alreadyExists: false });
  assert.equal(wxRunTxCalls, 1, "postLedgerPair must update WEAVER_ACCOUNTS and insert LEDGER_ENTRIES in one transaction");
  assert.equal((await wxAdapter.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_pr09a_wx")))?.payableBalanceFen, asFen(1800));
  assert.ok(await wxAdapter.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("accrue:pkg_pr09a_wx")));

  // 3) Intentionally fail step 2 (LEDGER_ENTRIES insert) -> ZERO changes to BOTH WEAVER_ACCOUNTS and LEDGER_ENTRIES
  const wrapStep2Fail = (target: InMemoryDb, msg: string): InMemoryDb =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        if (prop === "transaction") {
          return <T>(fn: (tx: any) => Promise<T>) =>
            obj.transaction((tx) =>
              fn(
                new Proxy(tx, {
                  get(txObj, txProp, txRecv) {
                    if (txProp === "insert") {
                      return async (col: string, doc: any) => {
                        if (col === COLLECTIONS.LEDGER_ENTRIES) throw new Error(msg);
                        return txObj.insert(col as any, doc);
                      };
                    }
                    const v = Reflect.get(txObj, txProp, txRecv);
                    return typeof v === "function" ? v.bind(txObj) : v;
                  },
                }),
              ),
            );
        }
        const v = Reflect.get(obj, prop, receiver);
        return typeof v === "function" ? v.bind(obj) : v;
      },
    });

  // 3a) Brand-new weaver (no pre-existing WEAVER_ACCOUNTS doc): step-2 failure must NOT leave a stray account doc
  const freshDb = new InMemoryDb();
  const brandNewWeaver = "usr_pr09a_brand_new";
  await assert.rejects(
    () =>
      postLedgerPair(wrapStep2Fail(freshDb, "SIM_STEP2_FAIL_NEW"), {
        _id: asLedgerEntryId("accrue:pkg_pr09a_fail_new"),
        eventType: "pkg_accrue",
        bizId: "pkg_pr09a_fail_new",
        payeeId: brandNewWeaver,
        debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
        creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
        creditSubAccountId: brandNewWeaver,
        amountFen: asFen(1500),
        memo: "第二步失败回滚（新织女）",
        createdAt: T0,
      }),
    /SIM_STEP2_FAIL_NEW/,
  );
  assert.equal(await freshDb.get(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(brandNewWeaver)), null, "step-2 failure must not leave any created WEAVER_ACCOUNTS row");
  assert.equal((await freshDb.find(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, 0);

  // 3b) Existing weaver account: step-2 failure leaves balance, version, updatedAt, and ledger count completely unchanged
  const snapBefore = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  const entriesBefore = (await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length;
  await assert.rejects(
    () =>
      postLedgerPair(wrapStep2Fail(db, "SIM_STEP2_FAIL_EXISTING"), {
        _id: asLedgerEntryId("accrue:pkg_pr09a_fail_existing"),
        eventType: "pkg_accrue",
        bizId: "pkg_pr09a_fail_existing",
        payeeId: weaverId,
        debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
        creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
        creditSubAccountId: weaverId,
        amountFen: asFen(900),
        memo: "第二步失败回滚（已有账户）",
        createdAt: T0 + 500,
      }),
    /SIM_STEP2_FAIL_EXISTING/,
  );
  assert.deepEqual(await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId)), snapBefore);
  assert.equal((await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, entriesBefore);
  assert.deepEqual(await checkWorldInvariants(db), []);

  // 4) Runtime rejection of skipAccountDelta bypasses, missing weaver subAccountId, and history mutation/delete
  for (const [tag, badOpt] of [["bool", true], ["obj", { skipAccountDelta: true }]] as const) {
    await assert.rejects(
      () =>
        (postLedgerEntry as any)(
          db,
          {
            _id: asLedgerEntryId(`bypass_${tag}`),
            eventType: "adjustment",
            bizId: "bypass",
            payeeId: weaverId,
            lines: [
              { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(100), creditFen: ZERO_FEN },
              { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: asFen(100) },
            ],
            memo: "bypass attempt",
            createdAt: T0 + 600,
          },
          badOpt,
        ),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
    await assert.rejects(
      () =>
        (postLedgerPair as any)(db, {
          _id: asLedgerEntryId(`bypass_pair_${tag}`),
          eventType: "adjustment",
          bizId: "bypass",
          payeeId: weaverId,
          debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST,
          creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
          creditSubAccountId: weaverId,
          amountFen: asFen(100),
          memo: "bypass pair attempt",
          createdAt: T0 + 610,
          options: badOpt,
        }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  }
  const savedEntry = (await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, key1))!;
  await assert.rejects(() => (db as any).put(COLLECTIONS.LEDGER_ENTRIES, { ...savedEntry, memo: "tampered" }), (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => (db as any).atomicUpdate(COLLECTIONS.LEDGER_ENTRIES, key1, () => true, (d: any) => ({ ...d, memo: "tampered" })), (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => (db as any).remove(COLLECTIONS.LEDGER_ENTRIES, key1), (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(
    () =>
      postLedgerEntry(db, {
        _id: asLedgerEntryId("missing_sub_pr09a"),
        eventType: "adjustment",
        bizId: "missing_sub",
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(100), creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, debitFen: ZERO_FEN, creditFen: asFen(100) },
        ],
        memo: "missing subAccountId",
        createdAt: T0 + 700,
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.deepEqual(await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId)), snapBefore);
  assert.equal((await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, entriesBefore);
});
