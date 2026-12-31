import test from "node:test";
import assert from "node:assert/strict";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, LEDGER_ACCOUNT_CODES, MINUTE_MS, ORDER_PACKAGE_STATUS_SPEC, ZERO_FEN, addAwakeHoursCst, asBagStickerId, asFen, asLedgerEntryId, asPackageId, asPatternModuleId, asUserId, calculateBomMaterialCost, composeModularPatternAndBom, computeSafeLiveStockPlan, formatYuan, inferRegionFromProvince, mulFen, type BagStickerDoc, type OrderPackageDoc, type RefundDoc, type UserId, type WeaverAccountDoc, type WeaverStockDoc, asBagStickerBatchId, asOrderId, asSkuCode } from "@wxtz/shared";
import { DEFAULT_SKEIN_REDEEM_UNIT_FEN, InMemoryDb, WxCloudDbAdapter, accrueSettledPackage, assertNotSelfOrder, commitPaidStockReservation, compactWeaverQueue, consumeReadyStockForAcceptedOffer, debitYarnPoolAtomic, decryptBankCard, encryptBankCard, encryptBankCardV2, findWhereChunked, getManyByIds, hashReviewerPassword, loginOrMergeUser, matchesDbFilter, postLedgerEntry, reconcileAllWeaverAccounts, reconcileWeaverAccount, recordWeaverDeposit, refundWeaverDeposit, registerCancelledPackageToWeaverStock, releaseExpiredReservations, reserveReadyStock, transitionDoc, transitionStatus, verifyAdminJwt, verifyReviewerPassword, verifyReviewerPasswordAsync, weaverAccountId, weaverStockId, type DbAdapter, type DbFilter, type WxCloudCollection, type WxCloudDatabase } from "../index.ts";
import { CLOUDBASE_MAX_CUSTOM_INDEXES_PER_COLLECTION, CLOUD_INDEX_SPEC, validateIndexSpec } from "../../../../scripts/ensure-indexes.mjs";
import { buildCloudArtifact } from "../../../../scripts/build-cloud.mjs";
import { T0, TEST_BANK_KEY, createHarness, makeTcbDatabaseFromMemory, mkAddr, mkOrder, mkPkg, mkRefund, mkStock, mkWeaver, mkYarn, seedDoc } from "./_helpers.ts";

test("CAS state transition succeeds once, rejects stale version, and throws on illegal edge", async () => {
  const db = new InMemoryDb();
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_001", { status: "offered", totalMin: 120, itemsSnapshot: [], dispatchableAt: 1000, updatedAt: 1000 }));
  const r1 = await transitionStatus(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_001"), ORDER_PACKAGE_STATUS_SPEC, "offered", "making", 1);
  assert.deepEqual([r1.moved, r1.doc?.status, r1.doc?.version], [true, "making", 2]);
  assert.equal((await transitionStatus(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_001"), ORDER_PACKAGE_STATUS_SPEC, "offered", "making", 1)).moved, false);
  await assert.rejects(() => transitionStatus(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_001"), ORDER_PACKAGE_STATUS_SPEC, "making", "settled", 2), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
});

test("Double-entry ledger separates pure craft fee from material cost, blocks overdraft, and reconciles 100%", async () => {
  const db = new InMemoryDb();
  const weaverId = "usr_weaver_01";
  await assert.rejects(() => postLedgerEntry(db, {
    _id: asLedgerEntryId("bad_entry"), eventType: "adjustment", bizId: "test", memo: "unbalanced", createdAt: 1000,
    lines: [{ accountCode: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, debitFen: asFen(100), creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: ZERO_FEN, creditFen: asFen(90) }],
  }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.LEDGER_UNBALANCED);
  assert.equal((await recordWeaverDeposit(db, weaverId, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, 1000)).posted, true);
  for (const pkgId of ["pkg_a", "pkg_b", "pkg_c"]) {
    assert.equal((await accrueSettledPackage(db, { packageId: pkgId, weaverId, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(600), nowUtcMs: 2000 })).posted, true);
  }
  const dup = await accrueSettledPackage(db, { packageId: "pkg_a", weaverId, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(600), nowUtcMs: 2001 });
  assert.deepEqual([dup.posted, dup.alreadyExists], [false, true]);
  const rec1 = await reconcileWeaverAccount(db, weaverId);
  assert.deepEqual([rec1.ok, rec1.computed.payableBalanceFen, rec1.computed.yarnPoolBalanceFen, rec1.computed.depositFen], [true, 8400, 1800, 20000]);
  await assert.rejects(() => debitYarnPoolAtomic(db, { claimId: "claim_too_small", weaverId, totalQty: 2, hasMaterialPack: false, materialsCostFen: asFen(1000), shippingFeeFen: asFen(300) }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.YARN_CLAIM_MIN_QTY);
  await assert.rejects(() => debitYarnPoolAtomic(db, { claimId: "claim_overdraft", weaverId, totalQty: 4, hasMaterialPack: false, materialsCostFen: asFen(2000), shippingFeeFen: asFen(300) }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INSUFFICIENT_YARN_POOL);
  assert.equal((await debitYarnPoolAtomic(db, { claimId: "claim_usr_weaver_01_2026W48", weaverId, totalQty: 3, hasMaterialPack: false, materialsCostFen: asFen(1500), shippingFeeFen: asFen(300), nowUtcMs: 3000 })).posted, true);
  assert.equal((await refundWeaverDeposit(db, weaverId, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, 4000)).posted, true);
  const rec2 = await reconcileWeaverAccount(db, weaverId);
  assert.deepEqual([rec2.ok, rec2.computed.yarnPoolBalanceFen, rec2.computed.depositFen, rec2.computed.payableBalanceFen], [true, 0, 0, 8400]);
});

test("Cross-MP unified identity merges by phone, survives company openid reset, blocks self-orders, and recovers from concurrent insert", async () => {
  const db = new InMemoryDb();
  const r1 = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_weaver_soleprop_1", phone: "13800138000" });
  assert.ok(r1.created && r1.user._id.startsWith("usr_"));
  const r2 = await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_buyer_soleprop_1", phone: "13800138000" });
  assert.deepEqual([r2.created, r2.mergedByPhone, r2.user._id], [false, true, r1.user._id]);
  assert.deepEqual(new Set(r2.user.roles), new Set(["weaver", "buyer"]));
  await assert.rejects(() => loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_weaver_ltd_company_2", phone: "13800138000" }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  const r3 = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_weaver_ltd_company_2", phone: "13800138000", allowOpenidRebind: true });
  assert.deepEqual([r3.user._id, r3.mergedByPhone], [r1.user._id, true]);
  assert.throws(() => assertNotSelfOrder(r2.user._id, r1.user._id), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.SELF_ORDER_FORBIDDEN);
  const first = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_race_1", phone: "13900001234", nowUtcMs: T0 });
  let findCount = 0;
  const racingDb: DbAdapter = {
    get: (c, id) => db.get(c, id), find: (c, p) => db.find(c, p),
    findWhere: async (c, f, r, o) => (++findCount <= 2 ? [] : db.findWhere(c, f, r, o)),
    insert: async () => ({ inserted: false }), put: (c, d) => db.put(c, d),
    atomicUpdate: (c, id, g, m) => db.atomicUpdate(c, id, g, m), remove: (c, id) => db.remove(c, id), transaction: (fn) => db.transaction(fn),
  };
  const second = await loginOrMergeUser(racingDb, { app: "mp-weaver", openid: "oid_race_1", phone: "13900001234", nowUtcMs: T0 + 10 });
  assert.deepEqual([second.created, second.user._id], [false, first.user._id]);
});

test("Hidden yarn pool converts to integer skeins, saves draft, supports 6-skein partial claim (ship 3 keep 3), and reconciles 0 Fen", async () => {
  const h = createHarness({ now: Date.UTC(2026, 10, 24, 1, 0, 0) });
  await h.db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-WHITE-01"));
  await h.db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-PINK-02", { name: "浅粉", unitCostFen: asFen(420), supplierSkuCode: "JZH-4P-002" }));
  const { user } = await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_w_skein", phone: "13900139000", nowUtcMs: h.now });
  await h.db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_w_skein", user._id, "weaver_send"));
  await accrueSettledPackage(h.db, { packageId: "pkg_s1", weaverId: user._id, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: DEFAULT_SKEIN_REDEEM_UNIT_FEN, nowUtcMs: h.now });
  const dash1 = await h.weaver("oid_w_skein", "weaver.dashboard", {}, h.now + 10);
  assert.deepEqual(["yarnPoolBalanceFen" in dash1.account, dash1.yarnSummary.redeemableSkeins], [false, 1]);
  assert.deepEqual((await h.weaver("oid_w_skein", "weaver.saveYarnDraft", { items: [{ yarnCode: "YARN-WHITE-01", qty: 1 }] }, h.now + 20)).savedYarnDraft, { "YARN-WHITE-01": 1 });
  assert.equal((await h.weaverErr("oid_w_skein", "weaver.saveYarnDraft", { items: [{ yarnCode: "YARN-WHITE-01", qty: 2 }] }, h.now + 30)).code, "INSUFFICIENT_YARN_POOL");
  for (let i = 2; i <= 6; i++) {
    await accrueSettledPackage(h.db, { packageId: `pkg_s${i}`, weaverId: user._id, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: DEFAULT_SKEIN_REDEEM_UNIT_FEN, nowUtcMs: h.now + i * 100 });
  }
  const claimRes = await h.weaver("oid_w_skein", "weaver.submitYarnClaim", { sendAddrId: "addr_w_skein", items: [{ yarnCode: "YARN-WHITE-01", qty: 1 }, { yarnCode: "YARN-PINK-02", qty: 2 }] }, h.now + 1000);
  assert.deepEqual([claimRes.totalQty, claimRes.redeemableSkeins], [3, 3]);
  const dashAfter = await h.weaver("oid_w_skein", "weaver.dashboard", {}, h.now + 1100);
  assert.equal(dashAfter.yarnSummary.redeemableSkeins, 3);
  assert.deepEqual(dashAfter.yarnSummary.savedYarnDraft, {});
  const rec = await reconcileWeaverAccount(h.db, user._id);
  assert.deepEqual([rec.ok, rec.computed.yarnPoolBalanceFen], [true, 3 * DEFAULT_SKEIN_REDEEM_UNIT_FEN]);
});

test("StockLock atomic reservation, lazy expiry reclaim, partial consume, idempotent cancel register, oldestCreatedAt refresh, and queue tie-breaker", async () => {
  const db = new InMemoryDb();
  const stockId = weaverStockId("usr_w1", "TZ-SASA-01");
  await db.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w1", "TZ-SASA-01", { oldestCreatedAt: 1000, updatedAt: 1000 }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_b1", { status: "unpaid" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_b2", { status: "unpaid" }));
  const [b1, b2] = await Promise.all([
    reserveReadyStock(db, { weaverId: asUserId("usr_w1"), skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_b1"), qty: 1, nowUtcMs: 10000 }),
    reserveReadyStock(db, { weaverId: asUserId("usr_w1"), skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_b2"), qty: 1, nowUtcMs: 10000 }),
  ]);
  assert.equal(Number(b1.reserved) + Number(b2.reserved), 1);
  assert.equal((await releaseExpiredReservations(db, 10000 + 16 * MINUTE_MS)).releasedUnits, 1);
  const after = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert.deepEqual([after?.availableQty, after?.reservedQty], [1, 0]);
  const pkgCancel = mkPkg("pkg_cancel_stk", { status: "cancelled_made", assignedWeaverId: "usr_w_stk", itemsSnapshot: [{ skuCode: asSkuCode("SKU_STK"), qty: 2, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(600), weaverShipShareFen: asFen(300), saleType: "made_to_order" }], totalMin: 120, reviewMode: "skip" });
  await registerCancelledPackageToWeaverStock(db, pkgCancel, T0);
  await registerCancelledPackageToWeaverStock(db, pkgCancel, T0 + 100);
  const stk1 = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_stk", "SKU_STK"));
  assert.deepEqual([stk1?.availableQty, stk1?.items.length], [2, 2]);
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_r1", { status: "unpaid", skuCode: "SKU_STK" }));
  assert.equal((await reserveReadyStock(db, { weaverId: asUserId("usr_w_stk"), skuCode: asSkuCode("SKU_STK"), orderId: asOrderId("ord_r1"), qty: 1, nowUtcMs: T0 })).reserved, true);
  assert.equal(await commitPaidStockReservation(db, { orderId: asOrderId("ord_nonexistent_res"), packageId: asPackageId("pkg_x"), stockDocId: stk1!._id, nowUtcMs: T0 }), undefined);
  assert.equal((await consumeReadyStockForAcceptedOffer(db, { weaverId: "usr_w_stk", skuCode: "SKU_STK", qty: 2, orderIds: ["ord_r1"], packageId: "pkg_use_2", nowUtcMs: T0 + 1000 })).consumed, true);
  const stkAfter = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stk1!._id);
  assert.deepEqual([stkAfter?.availableQty, stkAfter?.reservedQty, stkAfter?.reservations.length], [0, 0, 0]);
  const tenDaysLater = T0 + 10 * DAY_MS;
  await registerCancelledPackageToWeaverStock(db, { ...pkgCancel, _id: asPackageId("pkg_cancel_stk_2") }, tenDaysLater);
  assert.equal((await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stk1!._id))?.oldestCreatedAt, tenDaysLater);
  const lazyDb = new InMemoryDb();
  await lazyDb.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_lazy", "TZ-SASA-01"));
  await lazyDb.insert(COLLECTIONS.ORDERS, mkOrder("ord_a", { status: "unpaid" }));
  await lazyDb.insert(COLLECTIONS.ORDERS, mkOrder("ord_b", { status: "unpaid" }));
  assert.equal((await reserveReadyStock(lazyDb, { weaverId: asUserId("usr_w_lazy"), skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_a"), qty: 1, nowUtcMs: T0 })).reserved, true);
  assert.equal((await reserveReadyStock(lazyDb, { weaverId: asUserId("usr_w_lazy"), skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_b"), qty: 1, nowUtcMs: T0 + 5 * MINUTE_MS })).reserved, false);
  const rLazy = await reserveReadyStock(lazyDb, { weaverId: asUserId("usr_w_lazy"), skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_b"), qty: 1, nowUtcMs: T0 + 16 * MINUTE_MS });
  assert.deepEqual([rLazy.reserved, rLazy.doc?.availableQty, rLazy.doc?.reservedQty, rLazy.doc?.reservations.map((r) => r.orderId)], [true, 0, 1, ["ord_b"]]);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_q_b", { assignedWeaverId: "usr_w_q", queueSeq: 2, acceptedAt: T0 + 200 }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_q_a", { assignedWeaverId: "usr_w_q", queueSeq: 2, acceptedAt: T0 + 100 }));
  await compactWeaverQueue(db, "usr_w_q", T0 + 500);
  assert.deepEqual([(await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_q_a")))?.queueSeq, (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_q_b")))?.queueSeq], [1, 2]);
});

test("Crypto (GCM tag, V2 key rotation, prod plaintext guard, scrypt <=128 char), provinces, and shared math guards", async () => {
  const card = "6222021234567890123";
  const parts = encryptBankCard(card, TEST_BANK_KEY).encrypted.slice("enc:v1:".length).split(":");
  assert.throws(() => decryptBankCard(`enc:v1:${parts[0]}:${Buffer.from(parts[1]!, "base64").subarray(0, 4).toString("base64")}:${parts[2]}`, TEST_BANK_KEY), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  const keyV1 = "wxtz-bank-key-v1-rotation-secret-2026";
  const keyV2 = "wxtz-bank-key-v2-rotation-secret-2027";
  const encV2 = encryptBankCardV2(card, keyV1, "k1");
  assert.ok(encV2.encrypted.startsWith("enc:v2:k1:") && encV2.last4 === "0123");
  assert.equal(decryptBankCard(encV2.encrypted, keyV2, { fallbackSecrets: [`k1=${keyV1}`] }), card);
  assert.throws(() => decryptBankCard(encV2.encrypted, keyV2), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  assert.throws(() => decryptBankCard(card, keyV2, { nodeEnv: "production" }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  const prevNodeEnv = process.env.NODE_ENV;
  try { process.env.NODE_ENV = "production"; assert.throws(() => decryptBankCard(card, keyV2), (e: any) => e?.code === ERROR_CODES.FORBIDDEN); }
  finally { if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv; }
  const hash = hashReviewerPassword("ReviewPass#2026");
  assert.deepEqual([verifyReviewerPassword("ReviewPass#2026", hash), await verifyReviewerPasswordAsync("ReviewPass#2026", hash), await verifyReviewerPasswordAsync("WrongPass", hash)], [true, true, false]);
  assert.throws(() => hashReviewerPassword("x".repeat(129)), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.ok(hashReviewerPassword("x".repeat(128)).startsWith("scrypt$"));
  assert.throws(() => verifyAdminJwt("a.b.c", "                ", Date.now()), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  for (const [prov, reg] of [["四川", "sw_ygc"], ["山东", "north"], ["内蒙古", "north"], ["新疆", "nw"], ["陕西", "nw"], ["黑龙江", "north"], ["广东", "south_central"]] as const) assert.equal(inferRegionFromProvince(prov), reg);
  assert.equal(mulFen(asFen(2800), 3), asFen(8400));
  assert.throws(() => mulFen(asFen(2800), 1.5), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(() => formatYuan(Number.NaN as any), (e: any) => e?.code === ERROR_CODES.INVALID_AMOUNT);
  assert.throws(() => addAwakeHoursCst(Date.now(), Number.POSITIVE_INFINITY), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(() => calculateBomMaterialCost([{ yarnCode: "Y1", netWeightG: 20 }], { Y1: { unitWeightG: 50, unitCostFen: -100 as any } }), (e: any) => e?.code === ERROR_CODES.INVALID_AMOUNT);
  assert.throws(() => composeModularPatternAndBom([
    { module: { _id: asPatternModuleId("m1"), name: "A", category: "body", standardMin: 30, yarnBom: [{ yarnCode: "Y1", netWeightG: 20 }], extraAccessoryCostFen: ZERO_FEN, steps: [{ rowNo: 1, text: "R1" }], authorUserId: "u1", status: "approved", updatedAt: 1 } },
    { module: { _id: asPatternModuleId("m2"), name: "B", category: "head", standardMin: 30, yarnBom: [{ yarnCode: "Y1", netWeightG: -5 }], extraAccessoryCostFen: ZERO_FEN, steps: [{ rowNo: 1, text: "R1" }], authorUserId: "u1", status: "approved", updatedAt: 1 } },
  ], { Y1: { unitWeightG: 50, unitCostFen: asFen(500) } }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const plan = computeSafeLiveStockPlan([{ userId: "w1", acceptingOrders: true, restDays: [], dailyCapacityMin: 240, speedFactor: 1, backlogMin: 0 }], [{ style: { skuCode: "A", standardMin: 60 }, shareWeight: 100, availableReadyStock: 0 }, { style: { skuCode: "B", standardMin: 60 }, shareWeight: Number.NaN, availableReadyStock: 2 }], { nowUtcMs: Date.UTC(2026, 11, 5, 10, 0, 0), horizonDays: 3 });
  assert.ok(plan.A!.craftCapacity > 0 && plan.B!.totalSafeQty === 2);
});

test("WxCloudDbAdapter indexed scans (<10 of 5000), >200 $in chunking/dedup, undefined & proto-pollution stripping, unsafe IDs, and tcb pgdoc code escaping", async () => {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const byAssignee = new Map<string, Set<string>>();
  let emptyWhereCount = 0; let orderPkgDocsScanned = 0;
  const getCol = (m: Map<string, Map<string, Record<string, unknown>>>, n: string) => { let c = m.get(n); if (!c) { c = new Map(); m.set(n, c); } return c; };
  const pkgCol = getCol(store, COLLECTIONS.ORDER_PACKAGES);
  const targetId = "usr_w_target";
  for (let i = 0; i < 5000; i++) {
    const id = `pkg_perf_${i}`; const isTarget = i < 3; const wid = isTarget ? targetId : `usr_w_other_${i % 500}`;
    pkgCol.set(id, { ...mkPkg(id, { status: isTarget ? "making" : i % 2 === 0 ? "settled" : "making", assignedWeaverId: wid, queueSeq: isTarget ? i + 1 : 1, itemsSnapshot: [] }) });
    let s = byAssignee.get(wid); if (!s) { s = new Set(); byAssignee.set(wid, s); } s.add(id);
  }
  getCol(store, COLLECTIONS.USERS).set(targetId, mkWeaver(targetId, { weaverOpenid: "oid_w_target", weaverNo: "WV-JZH-999", creditScore: 120 }) as unknown as Record<string, unknown>);
  const mkMockDb = (backing: Map<string, Map<string, Record<string, unknown>>>, hooks?: { onWhere?: (name: string, q: Record<string, unknown>) => Iterable<string> | void; onScan?: (name: string) => void; onWrite?: (d: Record<string, unknown>) => void; getAddErr?: () => unknown; throwNotFound?: boolean; onCmdIn?: (n: number) => void }): WxCloudDatabase => {
    const dbObj: WxCloudDatabase = {
      collection: (name: string): WxCloudCollection => {
        const c = getCol(backing, name);
        return {
          doc: (id: string) => ({
            get: async () => (c.has(id) ? { data: structuredClone(c.get(id)) } : {}),
            set: async ({ data }) => { hooks?.onWrite?.(data); c.set(id, structuredClone(data)); },
            remove: async () => { if (!c.has(id) && hooks?.throwNotFound) throw new Error("DOCUMENT_NOT_EXIST"); return { stats: { removed: c.delete(id) ? 1 : 0 } }; },
          }),
          add: async ({ data }) => {
            const err = hooks?.getAddErr?.(); if (err) throw err;
            hooks?.onWrite?.(data);
            const id = String(data._id ?? ""); if (c.has(id)) throw new Error("errCode: -502001 duplicate key error");
            const cp = structuredClone(data); delete cp._id; c.set(id, cp);
          },
          where: (query: Record<string, unknown>) => {
            const customIds = hooks?.onWhere?.(name, query);
            const run = (offset: number, n: number) => {
              const matched: unknown[] = []; let skipped = 0;
              for (const id of customIds ?? c.keys()) {
                const raw = c.get(id); if (!raw) continue;
                hooks?.onScan?.(name);
                const fullDoc = { ...structuredClone(raw), _id: id };
                if (!matchesDbFilter(fullDoc, query as DbFilter)) continue;
                if (skipped < offset) { skipped++; continue; }
                matched.push(fullDoc); if (matched.length >= n) break;
              }
              return matched;
            };
            return { skip: (o: number) => ({ limit: (n: number) => ({ get: async () => ({ data: run(o, n) }) }) }), limit: (n: number) => ({ get: async () => ({ data: run(0, n) }) }) };
          },
        };
      },
      ...(hooks?.onCmdIn ? { command: { in: (v: unknown[]) => { hooks.onCmdIn!(v.length); return { $in: v }; }, gt: () => ({}), gte: () => ({}), lt: () => ({}), lte: () => ({}) } } : {}),
      runTransaction: async (fn) => fn(dbObj),
    };
    return dbObj;
  };
  const mockIndexedDb = mkMockDb(store, {
    onWhere: (name, q) => { if (Object.keys(q).length === 0) emptyWhereCount++; return name === COLLECTIONS.ORDER_PACKAGES && typeof q.assignedWeaverId === "string" ? (byAssignee.get(q.assignedWeaverId) ?? []) : undefined; },
    onScan: (name) => { if (name === COLLECTIONS.ORDER_PACKAGES) orderPkgDocsScanned++; },
  });
  const h = createHarness({ db: new WxCloudDbAdapter(mockIndexedDb) });
  assert.equal((await h.weaver("oid_w_target", "weaver.dashboard")).packages.length, 3);
  assert.ok(emptyWhereCount === 0 && orderPkgDocsScanned < 10);
  await h.buyer("oid_b_any", "buyer.listCatalog");
  await h.admin("admin.overview");
  assert.equal(emptyWhereCount, 0);
  const written: Record<string, unknown>[] = []; const whereCalls: Record<string, unknown>[] = []; const cmdInSizes: number[] = [];
  let addErr: unknown = null;
  const wxAdapter = new WxCloudDbAdapter(mkMockDb(new Map(), { onWhere: (_n, q) => { whereCalls.push(q); }, onWrite: (d) => written.push(d), getAddErr: () => addErr, throwNotFound: true, onCmdIn: (n) => cmdInSizes.push(n) }), false, "wx");
  for (const unsafeId of ["../etc", "a#tx", "a?x=1", "a/b"]) {
    const isVal = (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR;
    const rawUnsafeId = unsafeId as UserId;
    for (const op of [() => wxAdapter.get(COLLECTIONS.USERS, rawUnsafeId), () => wxAdapter.insert(COLLECTIONS.USERS, { _id: rawUnsafeId } as any), () => wxAdapter.put(COLLECTIONS.USERS, { _id: rawUnsafeId } as any), () => wxAdapter.atomicUpdate(COLLECTIONS.USERS, rawUnsafeId, () => true, (c) => c), () => wxAdapter.remove(COLLECTIONS.USERS, rawUnsafeId)]) {
      await assert.rejects(op, isVal);
    }
  }
  await wxAdapter.insert(COLLECTIONS.USERS, mkWeaver("usr_clean_1", { unionid: undefined, nickname: undefined }));
  assert.deepEqual(["unionid" in written[0]!, "nickname" in written[0]!], [false, false]);
  written.length = 0;
  await wxAdapter.put(COLLECTIONS.CONFIG, JSON.parse('{"_id":"safe_doc_1","title":"clean","__proto__":{"polluted":true},"constructor":"bad","nested":{"__proto__":{"deep":1},"prototype":"bad","ok":123}}'));
  const w0 = written[0]!;
  assert.deepEqual([Object.prototype.hasOwnProperty.call(w0, "__proto__"), Object.prototype.hasOwnProperty.call(w0, "constructor"), Object.prototype.hasOwnProperty.call(w0.nested as object, "__proto__"), Object.prototype.hasOwnProperty.call(w0.nested as object, "prototype"), (w0.nested as Record<string, unknown>).ok, ({} as Record<string, unknown>).polluted], [false, false, false, false, 123, undefined]);
  addErr = new Error("errCode: -502005 database collection does not exist");
  await assert.rejects(() => wxAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_miss", value: {}, updatedAt: T0 }), /collection does not exist/i);
  addErr = { errCode: -502005, errMsg: "document does not exist" };
  await assert.rejects(() => wxAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_miss_plain", value: {}, updatedAt: T0 }), (e: unknown) => typeof e === "object" && e !== null && (e as { errCode?: number }).errCode === -502005);
  addErr = new Error("errCode: -502001 duplicate key error");
  assert.deepEqual(await wxAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_dup", value: {}, updatedAt: T0 }), { inserted: false });
  addErr = { errCode: -502001, errMsg: "collection.add:fail -502001 document already exists" };
  assert.deepEqual(await wxAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_dup_plain", value: {}, updatedAt: T0 }), { inserted: false });
  addErr = null;
  assert.equal(await wxAdapter.remove(COLLECTIONS.USERS, asUserId("usr_nonexistent")), false);
  const plainNotFoundAdapter = new WxCloudDbAdapter({
    collection: () => ({
      doc: () => ({
        get: async () => { throw { errCode: -502005, errMsg: "document does not exist" }; },
        set: async () => undefined,
        remove: async () => { throw { errCode: -502005, errMsg: "document does not exist" }; },
      }),
      add: async () => undefined,
      where: () => ({ limit: () => ({ get: async () => ({ data: [] }) }) }),
    }),
    runTransaction: async <T>(fn: (tx: WxCloudDatabase) => Promise<T>) => fn({} as never),
  } as unknown as WxCloudDatabase, false, "wx");
  assert.equal(await plainNotFoundAdapter.get(COLLECTIONS.USERS, asUserId("usr_plain_missing")), null);
  assert.equal(await plainNotFoundAdapter.remove(COLLECTIONS.USERS, asUserId("usr_plain_missing")), false);
  for (let i = 0; i < 230; i++) await wxAdapter.insert(COLLECTIONS.CONFIG, { _id: `cfg_${i}`, value: { i }, updatedAt: i });
  whereCalls.length = 0; cmdInSizes.length = 0;
  const top5 = await wxAdapter.findWhere<{ _id: string; updatedAt: number }>(COLLECTIONS.CONFIG, { _id: { $in: Array.from({ length: 230 }, (_, i) => `cfg_${i}`) } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 5 });
  assert.equal(whereCalls.length, 2);
  assert.deepEqual(top5.map((d) => d._id), ["cfg_229", "cfg_228", "cfg_227", "cfg_226", "cfg_225"]);
  cmdInSizes.length = 0;
  assert.equal((await wxAdapter.findWhere(COLLECTIONS.CONFIG, { _id: { $in: Array.from({ length: 350 }, (_, i) => `cfg_${i % 50}`) } })).length, 50);
  assert.deepEqual(cmdInSizes, [50]);
  cmdInSizes.length = 0;
  assert.equal((await wxAdapter.findWhere(COLLECTIONS.CONFIG, { _id: { $in: [...Array.from({ length: 260 }, (_, i) => `cfg_${i}`), ...Array.from({ length: 190 }, (_, i) => `cfg_${i % 50}`)] } })).length, 230);
  assert.deepEqual(cmdInSizes, [200, 60]);
  whereCalls.length = 0;
  const full100 = await getManyByIds<{ _id: string; updatedAt: number }>(wxAdapter, COLLECTIONS.CONFIG, Array.from({ length: 100 }, (_, i) => `cfg_${i}`));
  assert.equal(full100.size, 100);
  assert.equal(whereCalls.length, 1, "getManyByIds(100) on wx flavor must issue 1 bounded query without trailing empty page");
  const tcbMem = new InMemoryDb();
  const tcbAdapter = new WxCloudDbAdapter(makeTcbDatabaseFromMemory(tcbMem, { simulateCodeBug: true, throwNotFound: true }), false, "tcb");
  assert.equal((await tcbAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_1", value: { a: 1 }, updatedBy: "test", updatedAt: 1 })).inserted, true);
  assert.equal((await tcbAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_1", value: { a: 2 }, updatedBy: "test", updatedAt: 2 })).inserted, false);
  assert.equal((await tcbAdapter.get<{ _id: string; value: { a: number } }>(COLLECTIONS.CONFIG, "cfg_1"))?.value.a, 1);
  const upd = await tcbAdapter.atomicUpdate<{ _id: string; value: { a: number } }>(COLLECTIONS.CONFIG, "cfg_1", (c) => c.value.a === 1, (c) => ({ ...c, value: { a: 9 } }));
  assert.deepEqual([upd.updated, upd.doc?.value.a], [true, 9]);
  assert.deepEqual([await tcbAdapter.remove(COLLECTIONS.CONFIG, "cfg_1"), await tcbAdapter.get(COLLECTIONS.CONFIG, "cfg_1")], [true, null]);
  assert.deepEqual(await tcbAdapter.atomicUpdate<{ _id: string }>(COLLECTIONS.CONFIG, "cfg_missing", () => true, (c) => c), { updated: false, doc: null });
  await seedDoc(tcbMem, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_tcb_bag_01", { assignedWeaverId: "usr_w1", status: "ready_to_ship" }));
  await tcbAdapter.insert(COLLECTIONS.BAG_STICKERS, { _id: asBagStickerId("stk_BAG-TCB-01"), code: "BAG-TCB-01", weaverId: asUserId("usr_w1"), batchId: asBagStickerBatchId("B1"), status: "unused", version: 1 });
  assert.equal((await tcbAdapter.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, asBagStickerId("stk_BAG-TCB-01")))?.code, "BAG-TCB-01");
  const stkWhere = await tcbAdapter.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { code: "BAG-TCB-01" });
  assert.deepEqual([stkWhere.length, stkWhere[0]?.code], [1, "BAG-TCB-01"]);
  const stkDoc = (await tcbAdapter.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, asBagStickerId("stk_BAG-TCB-01")))!;
  const stkUpd = await transitionDoc(tcbAdapter, COLLECTIONS.BAG_STICKERS, stkDoc, "bound", { boundPackageId: asPackageId("pkg_tcb_bag_01") });
  assert.deepEqual([stkUpd.moved, stkUpd.doc?.code, stkUpd.doc?.status], [true, "BAG-TCB-01", "bound"]);
});

test("InMemoryDb OCC guard, batch helpers, single-pass reconcileAllWeaverAccounts, index spec, and cloud bundle cold-start", async () => {
  const idx = validateIndexSpec();
  assert.ok(idx.ok && idx.collectionCount === 30 && idx.totalIndexes >= 75);
  assert.throws(
    () => validateIndexSpec({
      ...CLOUD_INDEX_SPEC,
      [COLLECTIONS.CONFIG]: Array.from({ length: CLOUDBASE_MAX_CUSTOM_INDEXES_PER_COLLECTION + 1 }, (_, i) => ({
        name: `idx_cap_${i}`,
        keys: [{ field: `f_${i}`, direction: 1 as const }],
      })),
    }),
    /CloudBase limit is 20 including _id_ and _openid_1/,
  );
  const bundle = buildCloudArtifact();
  assert.ok(bundle.ok && bundle.collections === 30 && bundle.totalBytes < 1.5 * 1024 * 1024 && bundle.coldStartMs < 150);
  const h = createHarness({ db: new InMemoryDb({ worldInvariantOptions: { skipLedgerReplay: true } }) });
  await h.db.insert<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { _id: weaverAccountId("usr_occ_1"), userId: asUserId("usr_occ_1"), yarnPoolBalanceFen: asFen(1000), payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, version: 1, updatedAt: h.now });
  let resume!: () => void;
  const txP = h.db.transaction(async (tx) => {
    const acc = await tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_occ_1"));
    await new Promise<void>((r) => { resume = r; });
    await tx.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { ...acc!, yarnPoolBalanceFen: asFen(2000), version: acc!.version + 1 });
  });
  await new Promise((r) => setTimeout(r, 10));
  await h.db.atomicUpdate<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_occ_1"), () => true, (c) => ({ ...c, yarnPoolBalanceFen: asFen(500), version: c.version + 1 }));
  resume();
  await assert.rejects(() => txP, (err: any) => err?.code === ERROR_CODES.CAS_CONFLICT);
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_occ_1")))?.yarnPoolBalanceFen, asFen(500));
  const weaverIds: string[] = [];
  for (let i = 0; i < 120; i++) {
    const wid = `usr_batch_${i}`; weaverIds.push(wid);
    await accrueSettledPackage(h.db, { packageId: `pkg_b_${i}`, weaverId: wid, craftFeeFen: asFen(1500), yarnPoolAccrualFen: asFen(500), nowUtcMs: h.now + i });
  }
  const accIds = weaverIds.map((w) => weaverAccountId(w));
  assert.equal((await getManyByIds<WeaverAccountDoc>(h.db, COLLECTIONS.WEAVER_ACCOUNTS, [...accIds, accIds[0]!], 40)).size, 120);
  assert.equal((await findWhereChunked<WeaverAccountDoc>(h.db, COLLECTIONS.WEAVER_ACCOUNTS, "userId", weaverIds, { payableBalanceFen: { $gt: 0 } }, 35)).length, 120);
  await h.db.atomicUpdate<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_batch_42"), () => true, (c) => ({ ...c, payableBalanceFen: asFen(1499) }));
  assert.equal((await reconcileWeaverAccount(h.db, "usr_batch_42")).ok, false);
  const batch = await reconcileAllWeaverAccounts(h.db, weaverIds);
  assert.deepEqual([batch.ok, batch.reconciledWeavers, batch.mismatches], [false, 120, ["usr_batch_42"]]);
  await h.db.insert<RefundDoc>(COLLECTIONS.REFUNDS, mkRefund("ref_ret_1", "ord_r1", "pkg_r1", { channel: "douyin_online", trigger: "buyer_return_7d", autoApproved: true, weaverCraftPolicy: "keep_paid", status: "succeeded", returnStationStatus: "received_at_station" }));
  await h.db.insert<RefundDoc>(COLLECTIONS.REFUNDS, mkRefund("ref_loss_1", "ord_l1", "pkg_l1", { trigger: "logistics_loss", autoApproved: true, weaverCraftPolicy: "keep_paid", status: "succeeded", courierClaimStatus: "pending" }));
  const ov = await h.admin("admin.overview");
  assert.deepEqual([ov.returnStationItems.length, ov.pendingCourierClaims.length], [1, 1]);
});