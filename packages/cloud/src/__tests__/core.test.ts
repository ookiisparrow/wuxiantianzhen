import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  ORDER_PACKAGE_STATUS_SPEC,
  ZERO_FEN,
  addAwakeHoursCst,
  asFen,
  calculateBomMaterialCost,
  composeModularPatternAndBom,
  computeSafeLiveStockPlan,
  formatYuan,
  inferRegionFromProvince,
  mulFen,
  type OrderPackageDoc,
  type RefundDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  DEFAULT_SKEIN_REDEEM_UNIT_FEN,
  InMemoryDb,
  WxCloudDbAdapter,
  accrueSettledPackage,
  assertNotSelfOrder,
  commitPaidStockReservation,
  compactWeaverQueue,
  consumeReadyStockForAcceptedOffer,
  debitYarnPoolAtomic,
  decryptBankCard,
  encryptBankCard,
  encryptBankCardV2,
  findWhereChunked,
  getManyByIds,
  hashReviewerPassword,
  loginOrMergeUser,
  matchesDbFilter,
  postLedgerEntry,
  reconcileAllWeaverAccounts,
  reconcileWeaverAccount,
  recordWeaverDeposit,
  refundWeaverDeposit,
  registerCancelledPackageToWeaverStock,
  releaseExpiredReservations,
  reserveReadyStock,
  transitionStatus,
  verifyAdminJwt,
  verifyReviewerPassword,
  verifyReviewerPasswordAsync,
  weaverAccountId,
  weaverStockId,
  type DbAdapter,
  type DbFilter,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";
import { validateIndexSpec } from "../../../../scripts/ensure-indexes.mjs";
import { buildCloudArtifact } from "../../../../scripts/build-cloud.mjs";
import {
  T0,
  TEST_BANK_KEY,
  createHarness,
  makeTcbDatabaseFromMemory,
  mkAddr,
  mkPkg,
  mkRefund,
  mkStock,
  mkWeaver,
  mkYarn,
} from "./_helpers.ts";

test("CAS state transition succeeds once, rejects stale version, and throws on illegal edge", async () => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_001", { status: "offered", totalMin: 120, itemsSnapshot: [], dispatchableAt: 1000, updatedAt: 1000 }));

  const r1 = await transitionStatus(db, COLLECTIONS.ORDER_PACKAGES, "pkg_001", ORDER_PACKAGE_STATUS_SPEC, "offered", "making", 1);
  assert.equal(r1.moved, true);
  assert.equal(r1.doc?.status, "making");
  assert.equal(r1.doc?.version, 2);

  const r2 = await transitionStatus(db, COLLECTIONS.ORDER_PACKAGES, "pkg_001", ORDER_PACKAGE_STATUS_SPEC, "offered", "making", 1);
  assert.equal(r2.moved, false);

  await assert.rejects(
    () => transitionStatus(db, COLLECTIONS.ORDER_PACKAGES, "pkg_001", ORDER_PACKAGE_STATUS_SPEC, "making", "settled", 2),
    /Illegal state transition/,
  );
});

test("Double-entry ledger separates pure craft fee from material cost, blocks overdraft, and reconciles 100%", async () => {
  const db = new InMemoryDb();
  const weaverId = "usr_weaver_01";

  await assert.rejects(
    () => postLedgerEntry(db, {
      _id: "bad_entry",
      eventType: "adjustment",
      bizId: "test",
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, debitFen: asFen(100), creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: ZERO_FEN, creditFen: asFen(90) },
      ],
      memo: "unbalanced",
      createdAt: 1000,
    }),
    /Ledger unbalanced/,
  );

  assert.equal((await recordWeaverDeposit(db, weaverId, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, 1000)).posted, true);

  for (const pkgId of ["pkg_a", "pkg_b", "pkg_c"]) {
    const res = await accrueSettledPackage(db, {
      packageId: pkgId, weaverId, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(600), nowUtcMs: 2000,
    });
    assert.equal(res.posted, true);
  }
  const dup = await accrueSettledPackage(db, {
    packageId: "pkg_a", weaverId, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(600), nowUtcMs: 2001,
  });
  assert.equal(dup.posted, false);
  assert.equal(dup.alreadyExists, true);

  const rec1 = await reconcileWeaverAccount(db, weaverId);
  assert.equal(rec1.ok, true);
  assert.equal(rec1.computed.payableBalanceFen, 8400);
  assert.equal(rec1.computed.yarnPoolBalanceFen, 1800);
  assert.equal(rec1.computed.depositFen, 20000);

  await assert.rejects(
    () => debitYarnPoolAtomic(db, { claimId: "claim_too_small", weaverId, totalQty: 2, hasMaterialPack: false, materialsCostFen: asFen(1000), shippingFeeFen: asFen(300) }),
    /at least 3 skeins/,
  );
  await assert.rejects(
    () => debitYarnPoolAtomic(db, { claimId: "claim_overdraft", weaverId, totalQty: 4, hasMaterialPack: false, materialsCostFen: asFen(2000), shippingFeeFen: asFen(300) }),
    /Insufficient yarn pool balance/,
  );

  const claimOk = await debitYarnPoolAtomic(db, {
    claimId: "claim_usr_weaver_01_2026W48", weaverId, totalQty: 3, hasMaterialPack: false, materialsCostFen: asFen(1500), shippingFeeFen: asFen(300), nowUtcMs: 3000,
  });
  assert.equal(claimOk.posted, true);
  assert.equal((await refundWeaverDeposit(db, weaverId, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, 4000)).posted, true);

  const rec2 = await reconcileWeaverAccount(db, weaverId);
  assert.equal(rec2.ok, true);
  assert.equal(rec2.computed.yarnPoolBalanceFen, 0);
  assert.equal(rec2.computed.depositFen, 0);
  assert.equal(rec2.computed.payableBalanceFen, 8400);
});

test("Cross-MP unified identity merges by phone, survives company openid reset, blocks self-orders, and recovers from concurrent insert", async () => {
  const db = new InMemoryDb();
  const r1 = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_weaver_soleprop_1", phone: "13800138000" });
  assert.equal(r1.created, true);
  assert.ok(r1.user._id.startsWith("usr_"));

  const r2 = await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_buyer_soleprop_1", phone: "13800138000" });
  assert.equal(r2.created, false);
  assert.equal(r2.mergedByPhone, true);
  assert.equal(r2.user._id, r1.user._id);
  assert.deepEqual(new Set(r2.user.roles), new Set(["weaver", "buyer"]));

  await assert.rejects(
    () => loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_weaver_ltd_company_2", phone: "13800138000" }),
    /openid|迁移|绑定|FORBIDDEN/i,
  );
  const r3 = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_weaver_ltd_company_2", phone: "13800138000", allowOpenidRebind: true });
  assert.equal(r3.user._id, r1.user._id);
  assert.equal(r3.mergedByPhone, true);
  assert.throws(() => assertNotSelfOrder(r2.user._id, r1.user._id), /cannot be assigned their own buyer order/);

  // Concurrent unique-index insert collision returning { inserted: false } resolves to canonical user
  const first = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_race_1", phone: "13900001234", nowUtcMs: T0 });
  let findCount = 0;
  const racingDb: DbAdapter = {
    get: (c, id) => db.get(c, id),
    find: (c, p) => db.find(c, p),
    findWhere: async (c, f, r, o) => (++findCount <= 2 ? [] : db.findWhere(c, f, r, o)),
    insert: async () => ({ inserted: false }),
    put: (c, d) => db.put(c, d),
    atomicUpdate: (c, id, g, m) => db.atomicUpdate(c, id, g, m),
    remove: (c, id) => db.remove(c, id),
    transaction: (fn) => db.transaction(fn),
  };
  const second = await loginOrMergeUser(racingDb, { app: "mp-weaver", openid: "oid_race_1", phone: "13900001234", nowUtcMs: T0 + 10 });
  assert.equal(second.created, false);
  assert.equal(second.user._id, first.user._id);
});

test("Hidden yarn pool converts to integer skeins, saves draft, supports 6-skein partial claim (ship 3 keep 3), and reconciles 0 Fen", async () => {
  const h = createHarness({ now: Date.UTC(2026, 10, 24, 1, 0, 0) });
  await h.db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-WHITE-01"));
  await h.db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-PINK-02", { name: "浅粉", unitCostFen: asFen(420), supplierSkuCode: "JZH-4P-002" }));

  const { user } = await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_w_skein", phone: "13900139000", nowUtcMs: h.now });
  await h.db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_w_skein", user._id, "weaver_send"));

  await accrueSettledPackage(h.db, {
    packageId: "pkg_s1", weaverId: user._id, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: DEFAULT_SKEIN_REDEEM_UNIT_FEN, nowUtcMs: h.now,
  });

  const dash1 = await h.weaver("oid_w_skein", "weaver.dashboard", {}, h.now + 10);
  assert.equal("yarnPoolBalanceFen" in dash1.account, false);
  assert.equal(dash1.yarnSummary.redeemableSkeins, 1);

  const draftOk = await h.weaver("oid_w_skein", "weaver.saveYarnDraft", { items: [{ yarnCode: "YARN-WHITE-01", qty: 1 }] }, h.now + 20);
  assert.deepEqual(draftOk.savedYarnDraft, { "YARN-WHITE-01": 1 });
  const draftOver = await h.weaverErr("oid_w_skein", "weaver.saveYarnDraft", { items: [{ yarnCode: "YARN-WHITE-01", qty: 2 }] }, h.now + 30);
  assert.equal(draftOver.code, "INSUFFICIENT_YARN_POOL");

  for (let i = 2; i <= 6; i++) {
    await accrueSettledPackage(h.db, {
      packageId: `pkg_s${i}`, weaverId: user._id, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: DEFAULT_SKEIN_REDEEM_UNIT_FEN, nowUtcMs: h.now + i * 100,
    });
  }

  const claimRes = await h.weaver("oid_w_skein", "weaver.submitYarnClaim", {
    sendAddrId: "addr_w_skein",
    items: [{ yarnCode: "YARN-WHITE-01", qty: 1 }, { yarnCode: "YARN-PINK-02", qty: 2 }],
  }, h.now + 1000);
  assert.equal(claimRes.totalQty, 3);
  assert.equal(claimRes.redeemableSkeins, 3);

  const dashAfter = await h.weaver("oid_w_skein", "weaver.dashboard", {}, h.now + 1100);
  assert.equal(dashAfter.yarnSummary.redeemableSkeins, 3);
  assert.deepEqual(dashAfter.yarnSummary.savedYarnDraft, {});

  const rec = await reconcileWeaverAccount(h.db, user._id);
  assert.equal(rec.ok, true);
  assert.equal(rec.computed.yarnPoolBalanceFen, 3 * DEFAULT_SKEIN_REDEEM_UNIT_FEN);
});

test("StockLock atomic reservation, lazy expiry reclaim, partial consume, idempotent cancel register, oldestCreatedAt refresh, and queue tie-breaker", async () => {
  const db = new InMemoryDb();
  const stockId = weaverStockId("usr_w1", "TZ-SASA-01");
  await db.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w1", "TZ-SASA-01", { oldestCreatedAt: 1000, updatedAt: 1000 }));

  const [b1, b2] = await Promise.all([
    reserveReadyStock(db, { weaverId: "usr_w1", skuCode: "TZ-SASA-01", orderId: "ord_b1", qty: 1, nowUtcMs: 10000 }),
    reserveReadyStock(db, { weaverId: "usr_w1", skuCode: "TZ-SASA-01", orderId: "ord_b2", qty: 1, nowUtcMs: 10000 }),
  ]);
  assert.equal(Number(b1.reserved) + Number(b2.reserved), 1);

  assert.equal((await releaseExpiredReservations(db, 10000 + 16 * MINUTE_MS)).releasedUnits, 1);
  const after = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert.equal(after?.availableQty, 1);
  assert.equal(after?.reservedQty, 0);

  // Lazy expiry reclaim without cron & idempotent registerCancelledPackageToWeaverStock
  const pkgCancel = mkPkg("pkg_cancel_stk", {
    status: "cancelled_made",
    assignedWeaverId: "usr_w_stk",
    itemsSnapshot: [{ skuCode: "SKU_STK", qty: 2, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(600), weaverShipShareFen: asFen(300), saleType: "made_to_order" }],
    totalMin: 120,
    reviewMode: "skip",
  });
  await registerCancelledPackageToWeaverStock(db, pkgCancel, T0);
  await registerCancelledPackageToWeaverStock(db, pkgCancel, T0 + 100); // idempotent on same sourcePkgId
  const stk1 = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_stk", "SKU_STK"));
  assert.equal(stk1?.availableQty, 2);
  assert.equal(stk1?.items.length, 2);

  assert.equal((await reserveReadyStock(db, { weaverId: "usr_w_stk", skuCode: "SKU_STK", orderId: "ord_r1", qty: 1, nowUtcMs: T0 })).reserved, true);
  assert.equal(await commitPaidStockReservation(db, { orderId: "ord_nonexistent_res", packageId: "pkg_x", stockDocId: stk1!._id, nowUtcMs: T0 }), undefined);

  const cons = await consumeReadyStockForAcceptedOffer(db, {
    weaverId: "usr_w_stk", skuCode: "SKU_STK", qty: 2, orderIds: ["ord_r1"], packageId: "pkg_use_2", nowUtcMs: T0 + 1000,
  });
  assert.equal(cons.consumed, true);
  const stkAfter = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stk1!._id);
  assert.equal(stkAfter?.availableQty, 0);
  assert.equal(stkAfter?.reservedQty, 0);
  assert.equal(stkAfter?.reservations.length, 0);

  // Refill 10 days later (distinct pkgId) resets oldestCreatedAt from stale day 0 to day 10
  const tenDaysLater = T0 + 10 * DAY_MS;
  await registerCancelledPackageToWeaverStock(db, { ...pkgCancel, _id: "pkg_cancel_stk_2" }, tenDaysLater);
  assert.equal((await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stk1!._id))?.oldestCreatedAt, tenDaysLater);

  // Reserve 2 units at T0, blocked at +5m, lazily reclaimed at +16m without running cron
  const lazyDb = new InMemoryDb();
  await lazyDb.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_lazy", "TZ-SASA-01"));
  assert.equal((await reserveReadyStock(lazyDb, { weaverId: "usr_w_lazy", skuCode: "TZ-SASA-01", orderId: "ord_a", qty: 1, nowUtcMs: T0 })).reserved, true);
  assert.equal((await reserveReadyStock(lazyDb, { weaverId: "usr_w_lazy", skuCode: "TZ-SASA-01", orderId: "ord_b", qty: 1, nowUtcMs: T0 + 5 * MINUTE_MS })).reserved, false);
  const rLazy = await reserveReadyStock(lazyDb, { weaverId: "usr_w_lazy", skuCode: "TZ-SASA-01", orderId: "ord_b", qty: 1, nowUtcMs: T0 + 16 * MINUTE_MS });
  assert.equal(rLazy.reserved, true);
  assert.equal(rLazy.doc?.availableQty, 0);
  assert.equal(rLazy.doc?.reservedQty, 1);
  assert.deepEqual(rLazy.doc?.reservations.map((r) => r.orderId), ["ord_b"]);

  // compactWeaverQueue deterministic tie-breaker by acceptedAt + _id
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_q_b", { assignedWeaverId: "usr_w_q", queueSeq: 2, acceptedAt: T0 + 200 }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_q_a", { assignedWeaverId: "usr_w_q", queueSeq: 2, acceptedAt: T0 + 100 }));
  await compactWeaverQueue(db, "usr_w_q", T0 + 500);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_q_a"))?.queueSeq, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_q_b"))?.queueSeq, 2);
});

test("Crypto (GCM tag, V2 key rotation, prod plaintext guard, scrypt <=128 char), provinces, and shared math guards", async () => {
  const card = "6222021234567890123";
  const enc = encryptBankCard(card, TEST_BANK_KEY);
  const parts = enc.encrypted.slice("enc:v1:".length).split(":");
  const forged = `enc:v1:${parts[0]}:${Buffer.from(parts[1]!, "base64").subarray(0, 4).toString("base64")}:${parts[2]}`;
  assert.throws(() => decryptBankCard(forged, TEST_BANK_KEY), (err: any) => err?.code === ERROR_CODES.FORBIDDEN);

  const keyV1 = "wxtz-bank-key-v1-rotation-secret-2026";
  const keyV2 = "wxtz-bank-key-v2-rotation-secret-2027";
  const encV2 = encryptBankCardV2(card, keyV1, "k1");
  assert.ok(encV2.encrypted.startsWith("enc:v2:k1:"));
  assert.equal(encV2.last4, "0123");
  assert.equal(decryptBankCard(encV2.encrypted, keyV2, { fallbackSecrets: [`k1=${keyV1}`] }), card);
  assert.throws(() => decryptBankCard(encV2.encrypted, keyV2), (err: any) => err?.code === ERROR_CODES.FORBIDDEN);
  assert.throws(() => decryptBankCard(card, keyV2, { nodeEnv: "production" }), (err: any) => err?.code === ERROR_CODES.FORBIDDEN);

  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(() => decryptBankCard(card, keyV2), (err: any) => err?.code === ERROR_CODES.FORBIDDEN);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }

  const hash = hashReviewerPassword("ReviewPass#2026");
  assert.equal(verifyReviewerPassword("ReviewPass#2026", hash), true);
  assert.equal(await verifyReviewerPasswordAsync("ReviewPass#2026", hash), true);
  assert.equal(await verifyReviewerPasswordAsync("WrongPass", hash), false);
  assert.throws(() => hashReviewerPassword("x".repeat(129)), (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.ok(hashReviewerPassword("x".repeat(128)).startsWith("scrypt$"));
  assert.throws(() => verifyAdminJwt("a.b.c", "                ", Date.now()), /at least 16 chars/);

  for (const [prov, reg] of [
    ["四川", "sw_ygc"], ["山东", "north"], ["内蒙古", "north"], ["新疆", "nw"], ["陕西", "nw"], ["黑龙江", "north"], ["广东", "south_central"],
  ] as const) {
    assert.equal(inferRegionFromProvince(prov), reg);
  }

  assert.equal(mulFen(asFen(2800), 3), asFen(8400));
  assert.throws(() => mulFen(asFen(2800), 1.5), (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(() => formatYuan(Number.NaN as any), (err: any) => err?.code === ERROR_CODES.INVALID_AMOUNT);
  assert.throws(() => addAwakeHoursCst(Date.now(), Number.POSITIVE_INFINITY), (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR);
  assert.throws(
    () => calculateBomMaterialCost([{ yarnCode: "Y1", netWeightG: 20 }], { Y1: { unitWeightG: 50, unitCostFen: -100 as any } }),
    (err: any) => err?.code === ERROR_CODES.INVALID_AMOUNT,
  );
  assert.throws(
    () => composeModularPatternAndBom(
      [
        { module: { _id: "m1", name: "A", category: "body", standardMin: 30, yarnBom: [{ yarnCode: "Y1", netWeightG: 20 }], extraAccessoryCostFen: ZERO_FEN, steps: [{ rowNo: 1, text: "R1" }], authorUserId: "u1", status: "approved", updatedAt: 1 } },
        { module: { _id: "m2", name: "B", category: "head", standardMin: 30, yarnBom: [{ yarnCode: "Y1", netWeightG: -5 }], extraAccessoryCostFen: ZERO_FEN, steps: [{ rowNo: 1, text: "R1" }], authorUserId: "u1", status: "approved", updatedAt: 1 } },
      ],
      { Y1: { unitWeightG: 50, unitCostFen: asFen(500) } },
    ),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const plan = computeSafeLiveStockPlan(
    [{ userId: "w1", acceptingOrders: true, restDays: [], dailyCapacityMin: 240, speedFactor: 1, backlogMin: 0 }],
    [
      { style: { skuCode: "A", standardMin: 60 }, shareWeight: 100, availableReadyStock: 0 },
      { style: { skuCode: "B", standardMin: 60 }, shareWeight: Number.NaN, availableReadyStock: 2 },
    ],
    { nowUtcMs: Date.UTC(2026, 11, 5, 10, 0, 0), horizonDays: 3 },
  );
  assert.ok(plan.A!.craftCapacity > 0);
  assert.equal(plan.B!.totalSafeQty, 2);
});

test("WxCloudDbAdapter indexed scans (<10 of 5000), >200 $in chunking/dedup, undefined & proto-pollution stripping, unsafe IDs, and tcb pgdoc code escaping", async () => {
  // 1. Indexed scan proof: <10 of 5,000 orderPackages & zero empty where({})
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const byAssignee = new Map<string, Set<string>>();
  let emptyWhereCount = 0;
  let orderPkgDocsScanned = 0;
  const getCol = (name: string) => {
    let m = store.get(name);
    if (!m) { m = new Map(); store.set(name, m); }
    return m;
  };
  const pkgCol = getCol(COLLECTIONS.ORDER_PACKAGES);
  const targetId = "usr_w_target";
  for (let i = 0; i < 5000; i++) {
    const id = `pkg_perf_${i}`;
    const isTarget = i < 3;
    const weaverId = isTarget ? targetId : `usr_w_other_${i % 500}`;
    pkgCol.set(id, {
      ...mkPkg(id, { status: isTarget ? "making" : i % 2 === 0 ? "settled" : "making", assignedWeaverId: weaverId, queueSeq: isTarget ? i + 1 : 1, itemsSnapshot: [] }),
    });
    let set = byAssignee.get(weaverId);
    if (!set) { set = new Set(); byAssignee.set(weaverId, set); }
    set.add(id);
  }
  getCol(COLLECTIONS.USERS).set(targetId, mkWeaver(targetId, { weaverOpenid: "oid_w_target", weaverNo: "WV-JZH-999", creditScore: 120 }) as unknown as Record<string, unknown>);

  const mockIndexedDb: WxCloudDatabase = {
    collection(name: string): WxCloudCollection {
      const col = getCol(name);
      return {
        doc: (id: string) => ({
          get: async () => (col.has(id) ? { data: structuredClone(col.get(id)) } : {}),
          set: async ({ data }) => { col.set(id, structuredClone(data)); },
          remove: async () => ({ stats: { removed: col.delete(id) ? 1 : 0 } }),
        }),
        add: async ({ data }) => {
          const id = String(data._id ?? "");
          if (col.has(id)) throw new Error("-502001 duplicate key");
          const copy = structuredClone(data);
          delete copy._id;
          col.set(id, copy);
        },
        where(query: Record<string, unknown>) {
          if (Object.keys(query).length === 0) emptyWhereCount++;
          const run = (offset: number, maxN: number) => {
            const matched: unknown[] = [];
            const ids = name === COLLECTIONS.ORDER_PACKAGES && typeof query.assignedWeaverId === "string"
              ? (byAssignee.get(query.assignedWeaverId) ?? [])
              : col.keys();
            let skipped = 0;
            for (const id of ids) {
              const raw = col.get(id);
              if (!raw) continue;
              if (name === COLLECTIONS.ORDER_PACKAGES) orderPkgDocsScanned++;
              const fullDoc = { ...structuredClone(raw), _id: id };
              if (!matchesDbFilter(fullDoc, query as DbFilter)) continue;
              if (skipped < offset) { skipped++; continue; }
              matched.push(fullDoc);
              if (matched.length >= maxN) break;
            }
            return matched;
          };
          return {
            skip: (o: number) => ({ limit: (n: number) => ({ get: async () => ({ data: run(o, n) }) }) }),
            limit: (n: number) => ({ get: async () => ({ data: run(0, n) }) }),
          };
        },
      };
    },
    runTransaction: async (fn) => fn(mockIndexedDb),
  };

  const h = createHarness({ db: new WxCloudDbAdapter(mockIndexedDb) });
  const dash = await h.weaver("oid_w_target", "weaver.dashboard");
  assert.equal(dash.packages.length, 3);
  assert.equal(emptyWhereCount, 0);
  assert.ok(orderPkgDocsScanned < 10, `Expected < 10 orderPackages scanned, got ${orderPkgDocsScanned}`);
  await h.buyer("oid_b_any", "buyer.listCatalog");
  await h.admin("admin.overview");
  assert.equal(emptyWhereCount, 0);

  // 2. Undefined/proto-pollution stripping, unsafe IDs, collection-not-exist vs dup key, remove not-found, orderBy/limit, >200 $in chunking & dedup
  const written: Record<string, unknown>[] = [];
  const whereCalls: Record<string, unknown>[] = [];
  const cmdInSizes: number[] = [];
  let addErr: Error | null = null;
  const col2 = new Map<string, Map<string, Record<string, unknown>>>();
  const getCol2 = (n: string) => { let m = col2.get(n); if (!m) { m = new Map(); col2.set(n, m); } return m; };
  const mockWx: WxCloudDatabase = {
    collection(name: string): WxCloudCollection {
      const c = getCol2(name);
      return {
        doc: (id: string) => ({
          get: async () => (c.has(id) ? { data: structuredClone(c.get(id)) } : {}),
          set: async ({ data }) => { written.push(data); c.set(id, structuredClone(data)); },
          remove: async () => { if (!c.has(id)) throw new Error("DOCUMENT_NOT_EXIST"); c.delete(id); return { stats: { removed: 1 } }; },
        }),
        add: async ({ data }) => {
          if (addErr) throw addErr;
          written.push(data);
          const id = String(data._id ?? "");
          if (c.has(id)) throw new Error("errCode: -502001 duplicate key error");
          const cp = structuredClone(data); delete cp._id; c.set(id, cp);
        },
        where(query) {
          whereCalls.push(query);
          const run = (offset: number, n: number) => {
            const matched: unknown[] = [];
            let skipped = 0;
            for (const [id, doc] of c.entries()) {
              const fullDoc = { ...structuredClone(doc), _id: id };
              if (!matchesDbFilter(fullDoc, query as DbFilter)) continue;
              if (skipped < offset) { skipped++; continue; }
              matched.push(fullDoc);
              if (matched.length >= n) break;
            }
            return matched;
          };
          return {
            skip: (o: number) => ({ limit: (n: number) => ({ get: async () => ({ data: run(o, n) }) }) }),
            limit: (n: number) => ({ get: async () => ({ data: run(0, n) }) }),
          };
        },
      };
    },
    command: {
      in: (vals) => { cmdInSizes.push(vals.length); return { $in: vals }; },
      gt: () => ({}), gte: () => ({}), lt: () => ({}), lte: () => ({}),
    },
    runTransaction: async (fn) => fn(mockWx),
  };

  const wxAdapter = new WxCloudDbAdapter(mockWx, false, "wx");
  for (const unsafeId of ["../etc", "a#tx", "a?x=1", "a/b"]) {
    await assert.rejects(() => wxAdapter.get(COLLECTIONS.USERS, unsafeId), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
    await assert.rejects(() => wxAdapter.insert(COLLECTIONS.USERS, { _id: unsafeId } as any), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
    await assert.rejects(() => wxAdapter.put(COLLECTIONS.USERS, { _id: unsafeId } as any), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
    await assert.rejects(() => wxAdapter.atomicUpdate(COLLECTIONS.USERS, unsafeId, () => true, (c) => c), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
    await assert.rejects(() => wxAdapter.remove(COLLECTIONS.USERS, unsafeId), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  }

  await wxAdapter.insert(COLLECTIONS.USERS, mkWeaver("usr_clean_1", { unionid: undefined, nickname: undefined }));
  assert.equal("unionid" in written[0]!, false);
  assert.equal("nickname" in written[0]!, false);

  written.length = 0;
  await wxAdapter.put(COLLECTIONS.CONFIG, JSON.parse('{"_id":"safe_doc_1","title":"clean","__proto__":{"polluted":true},"constructor":"bad","nested":{"__proto__":{"deep":1},"prototype":"bad","ok":123}}'));
  assert.equal(Object.prototype.hasOwnProperty.call(written[0]!, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(written[0]!, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(written[0]!.nested as object, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(written[0]!.nested as object, "prototype"), false);
  assert.equal((written[0]!.nested as Record<string, unknown>).ok, 123);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  addErr = new Error("errCode: -502005 database collection does not exist");
  await assert.rejects(() => wxAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_miss", value: {}, updatedAt: T0 }), /collection does not exist/i);
  addErr = new Error("errCode: -502001 duplicate key error");
  assert.deepEqual(await wxAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_dup", value: {}, updatedAt: T0 }), { inserted: false });
  addErr = null;
  assert.equal(await wxAdapter.remove(COLLECTIONS.USERS, "usr_nonexistent"), false);

  for (let i = 0; i < 230; i++) await wxAdapter.insert(COLLECTIONS.CONFIG, { _id: `cfg_${i}`, value: { i }, updatedAt: i });
  whereCalls.length = 0;
  cmdInSizes.length = 0;
  const top5 = await wxAdapter.findWhere<{ _id: string; updatedAt: number }>(
    COLLECTIONS.CONFIG,
    { _id: { $in: Array.from({ length: 230 }, (_, i) => `cfg_${i}`) } },
    undefined,
    { orderBy: { field: "updatedAt", direction: "desc" }, limit: 5 },
  );
  assert.equal(whereCalls.length, 2);
  assert.deepEqual(top5.map((d) => d._id), ["cfg_229", "cfg_228", "cfg_227", "cfg_226", "cfg_225"]);

  cmdInSizes.length = 0;
  const deduped = await wxAdapter.findWhere(COLLECTIONS.CONFIG, { _id: { $in: Array.from({ length: 350 }, (_, i) => `cfg_${i % 50}`) } });
  assert.equal(deduped.length, 50);
  assert.deepEqual(cmdInSizes, [50]);

  cmdInSizes.length = 0;
  const overflow = await wxAdapter.findWhere(COLLECTIONS.CONFIG, {
    _id: { $in: [...Array.from({ length: 260 }, (_, i) => `cfg_${i}`), ...Array.from({ length: 190 }, (_, i) => `cfg_${i % 50}`)] },
  });
  assert.equal(overflow.length, 230);
  assert.deepEqual(cmdInSizes, [200, 60]);

  // 3. TCB flavor CRUD + duplicate 23505 + missing doc atomicUpdate + top-level `code` escaping on BagStickerDoc
  const tcbMem = new InMemoryDb();
  const tcbAdapter = new WxCloudDbAdapter(makeTcbDatabaseFromMemory(tcbMem, { simulateCodeBug: true, throwNotFound: true }), false, "tcb");
  assert.equal((await tcbAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_1", value: { a: 1 }, updatedBy: "test", updatedAt: 1 })).inserted, true);
  assert.equal((await tcbAdapter.insert(COLLECTIONS.CONFIG, { _id: "cfg_1", value: { a: 2 }, updatedBy: "test", updatedAt: 2 })).inserted, false);
  assert.equal((await tcbAdapter.get<{ _id: string; value: { a: number } }>(COLLECTIONS.CONFIG, "cfg_1"))?.value.a, 1);
  const upd = await tcbAdapter.atomicUpdate<{ _id: string; value: { a: number } }>(COLLECTIONS.CONFIG, "cfg_1", (c) => c.value.a === 1, (c) => ({ ...c, value: { a: 9 } }));
  assert.equal(upd.updated, true);
  assert.equal(upd.doc?.value.a, 9);
  assert.equal(await tcbAdapter.remove(COLLECTIONS.CONFIG, "cfg_1"), true);
  assert.equal(await tcbAdapter.get(COLLECTIONS.CONFIG, "cfg_1"), null);
  assert.deepEqual(await tcbAdapter.atomicUpdate<{ _id: string }>(COLLECTIONS.CONFIG, "cfg_missing", () => true, (c) => c), { updated: false, doc: null });

  await tcbAdapter.insert(COLLECTIONS.BAG_STICKERS, { _id: "stk_BAG-TCB-01", code: "BAG-TCB-01", weaverId: "usr_w1", batchId: "B1", status: "unused", version: 1 });
  assert.equal((await tcbAdapter.get<{ _id: string; code: string }>(COLLECTIONS.BAG_STICKERS, "stk_BAG-TCB-01"))?.code, "BAG-TCB-01");
  const stkWhere = await tcbAdapter.findWhere<{ _id: string; code: string }>(COLLECTIONS.BAG_STICKERS, { code: "BAG-TCB-01" });
  assert.equal(stkWhere.length, 1);
  assert.equal(stkWhere[0]?.code, "BAG-TCB-01");
  const stkUpd = await tcbAdapter.atomicUpdate<{ _id: string; code: string; status: string; version: number }>(
    COLLECTIONS.BAG_STICKERS, "stk_BAG-TCB-01", (c) => c.status === "unused", (c) => ({ ...c, status: "bound", version: c.version + 1 }),
  );
  assert.equal(stkUpd.updated, true);
  assert.equal(stkUpd.doc?.code, "BAG-TCB-01");
  assert.equal(stkUpd.doc?.status, "bound");
});

test("InMemoryDb OCC guard, batch helpers, single-pass reconcileAllWeaverAccounts, index spec, and cloud bundle cold-start", async () => {
  const idx = validateIndexSpec();
  assert.equal(idx.ok, true);
  assert.equal(idx.collectionCount, 30);
  assert.ok(idx.totalIndexes >= 75, `Expected >=75 indexes, got ${idx.totalIndexes}`);

  const bundle = buildCloudArtifact();
  assert.equal(bundle.ok, true);
  assert.equal(bundle.collections, 30);
  assert.ok(bundle.totalBytes < 1.5 * 1024 * 1024);
  assert.ok(bundle.coldStartMs < 150);

  const h = createHarness();
  await h.db.insert<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId("usr_occ_1"), userId: "usr_occ_1", yarnPoolBalanceFen: asFen(1000), payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, version: 1, updatedAt: h.now,
  });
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
    const wid = `usr_batch_${i}`;
    weaverIds.push(wid);
    await accrueSettledPackage(h.db, { packageId: `pkg_b_${i}`, weaverId: wid, craftFeeFen: asFen(1500), yarnPoolAccrualFen: asFen(500), nowUtcMs: h.now + i });
  }
  const accIds = weaverIds.map((w) => weaverAccountId(w));
  assert.equal((await getManyByIds<WeaverAccountDoc>(h.db, COLLECTIONS.WEAVER_ACCOUNTS, [...accIds, accIds[0]!], 40)).size, 120);
  assert.equal((await findWhereChunked<WeaverAccountDoc>(h.db, COLLECTIONS.WEAVER_ACCOUNTS, "userId", weaverIds, { payableBalanceFen: { $gt: 0 } }, 35)).length, 120);

  await h.db.atomicUpdate<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_batch_42"), () => true, (c) => ({ ...c, payableBalanceFen: asFen(1499) }));
  assert.equal((await reconcileWeaverAccount(h.db, "usr_batch_42")).ok, false);
  const batch = await reconcileAllWeaverAccounts(h.db, weaverIds);
  assert.equal(batch.ok, false);
  assert.equal(batch.reconciledWeavers, 120);
  assert.deepEqual(batch.mismatches, ["usr_batch_42"]);

  // admin.overview pushed filters return exact returnStationItems and pendingCourierClaims
  await h.db.insert<RefundDoc>(COLLECTIONS.REFUNDS, mkRefund("ref_ret_1", "ord_r1", "pkg_r1", {
    channel: "douyin_online", trigger: "buyer_return_7d", autoApproved: true, weaverCraftPolicy: "keep_paid", status: "succeeded", returnStationStatus: "received_at_station",
  }));
  await h.db.insert<RefundDoc>(COLLECTIONS.REFUNDS, mkRefund("ref_loss_1", "ord_l1", "pkg_l1", {
    trigger: "logistics_loss", autoApproved: true, weaverCraftPolicy: "keep_paid", status: "succeeded", courierClaimStatus: "pending",
  }));
  const ov = await h.admin("admin.overview");
  assert.equal(ov.returnStationItems.length, 1);
  assert.equal(ov.pendingCourierClaims.length, 1);
});
