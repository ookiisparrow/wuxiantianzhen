import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS, HOUR_MS, MINUTE_MS, asPatternId, asSkuCode, asTrackingNo, asUserId, formatCstYmd,
  type ShipmentDoc, type StyleDoc, type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb, bindStyleDoudianProduct, buildDoudianDispatchQueue, computeLiveSafeStockSnapshot,
  dispatchPoolTick, publishUnifiedCatalogItem, resumeExpiredTimedPauses, shipmentId, upsertStyleWithBom,
  type DbAdapter,
} from "../index.ts";
import { createHarness, mkPattern, mkPkg, mkSnap, mkStock, mkStyle, mkWeaver, putMany, seedCatalog, T0 } from "./_helpers.ts";

test("Wave 5 [M4-01 D8a]: buildDoudianDispatchQueue excludes already pickup_scheduled packages from collision_high_risk", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-SASA-01" });
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-PAPA-01" });
  const weaver = mkWeaver("usr_w_w5_col", { weaverNo: "ZJ26501", pool: "live", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26501", defaultSendAddrId: "addr_w5_col" });
  // Package 1: ALREADY pickup_scheduled to Hangzhou with SKU-A
  const pkg1 = mkPkg("pkg_w5_sched", {
    channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", assignedWeaverId: weaver._id,
    status: "ready_to_ship", buyerProvince: "浙江省", buyerCity: "杭州市",
    externalOrderIds: ["6965000000000000001"], itemsSnapshot: [{ skuCode: asSkuCode("TZ-SASA-01"), skuName: "SASA", qty: 1, standardMin: 30, craftFeeFen: 1200 as any, yarnPoolAccrualFen: 300 as any, yarnBomSnapshot: [], materialCostFen: 200 as any, weaverShipShareFen: 300 as any, saleType: "made_to_order" }],
  });
  const ship1: ShipmentDoc = { _id: shipmentId(pkg1._id), packageId: pkg1._id, fulfillMode: "douyin_online", trackingNo: asTrackingNo("YD500001"), pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: T0 };
  // Package 2: UNSCHEDULED to Hangzhou with SKU-B (different SKU, same city, but pkg1 is ALREADY scheduled!)
  const pkg2 = mkPkg("pkg_w5_unsched", {
    channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", assignedWeaverId: weaver._id,
    status: "ready_to_ship", buyerProvince: "浙江省", buyerCity: "杭州市",
    externalOrderIds: ["6965000000000000002"], itemsSnapshot: [{ skuCode: asSkuCode("TZ-PAPA-01"), skuName: "PAPA", qty: 1, standardMin: 30, craftFeeFen: 1200 as any, yarnPoolAccrualFen: 300 as any, yarnBomSnapshot: [], materialCostFen: 200 as any, weaverShipShareFen: 300 as any, saleType: "made_to_order" }],
  });
  const ship2: ShipmentDoc = { _id: shipmentId(pkg2._id), packageId: pkg2._id, fulfillMode: "douyin_online", pickupRetryCount: 0, status: "ready_to_ship", version: 1, updatedAt: T0 };
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ADDRESSES, { _id: "addr_w5_col", ownerUserId: weaver._id, type: "weaver_send", contactName: "张", contactPhone: "13800050001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号", isDefault: true, createdAt: T0, updatedAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, pkg1], [COLLECTIONS.SHIPMENTS, ship1],
    [COLLECTIONS.ORDER_PACKAGES, pkg2], [COLLECTIONS.SHIPMENTS, ship2],
  ]);

  const queue = await buildDoudianDispatchQueue(h.db, { nowUtcMs: T0 + 1000 });
  assert.equal(queue.length, 1);
  assert.equal(queue[0]!.riskLevel, "single", "already pickup_scheduled pkg1 must NOT cause collision_high_risk with single unscheduled pkg2");
});

test("Wave 5 [M8-06 D6]: newly published/bound styles default autoSyncDoudianStock=true while unbound legacy styles stay protected", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-SASA-01" });

  // 1) Unbound legacy style via upsertStyleWithBom stays undefined (protected)
  await h.db.put(COLLECTIONS.PATTERNS, { _id: asPatternId("pat_leg_w5"), skuCode: asSkuCode("SKU-LEG-W5"), version: 1, status: "approved", authorUserId: "usr_admin", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "6X", stitchCount: 6 }] }], updatedAt: T0 });
  await upsertStyleWithBom(h.db, {
    _id: asSkuCode("SKU-LEG-W5"), name: "旧款测试", riskClass: "core", standardMin: 40, patternId: asPatternId("pat_leg_w5"),
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], wasteRateBp: 1000, extraAccessoryCostFen: 0,
    yarnPoolAccrualFen: 300, craftFeeFen: 1200, weaverShipShareFen: 300, status: "active",
  });
  const leg = await h.db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("SKU-LEG-W5"));
  assert.equal(leg?.autoSyncDoudianStock, undefined, "unbound legacy style must NOT silently auto-enable stock increase");

  // 2) Binding a doudianProductId on a style with undefined autoSyncDoudianStock defaults to true
  const bound = await bindStyleDoudianProduct(h.db, { skuCode: asSkuCode("SKU-LEG-W5"), doudianProductId: "385899990099" });
  assert.equal(bound.autoSyncDoudianStock, true, "newly bound Doudian product must default autoSyncDoudianStock=true");

  // 3) Explicitly turning it off stays false even on subsequent productId rebind
  await bindStyleDoudianProduct(h.db, { skuCode: asSkuCode("SKU-LEG-W5"), autoSyncDoudianStock: false });
  const rebound = await bindStyleDoudianProduct(h.db, { skuCode: asSkuCode("SKU-LEG-W5"), doudianProductId: "385899990100" });
  assert.equal(rebound.autoSyncDoudianStock, false, "explicit autoSyncDoudianStock=false must stay protected");

  // 4) publishUnifiedProduct defaults autoSyncDoudianStock=true for new products
  const pub = await publishUnifiedCatalogItem(h.db, {
    skuCode: asSkuCode("TZ-NEW-W5"), title: "原创手工毛线钩织可爱小挂件新款", priceFen: 6800, craftFeeFen: 1500, yarnPoolAccrualFen: 300, standardMin: 45,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], patternId: asPatternId("pat_sasa_01"),
  }, T0);
  assert.equal(pub.style.autoSyncDoudianStock, true, "newly published unified style must default autoSyncDoudianStock=true");
});

function createWriteSpyDb(inner: DbAdapter): { db: DbAdapter; writeOps: string[]; resetWrites: () => void } {
  const writeOps: string[] = [];
  const db: DbAdapter = {
    get: (...args) => inner.get(...args),
    find: (...args) => inner.find(...args),
    findWhere: (...args) => inner.findWhere(...args),
    insert: (...args) => {
      writeOps.push(`insert:${String(args[0])}`);
      return inner.insert(...args);
    },
    put: (...args) => {
      writeOps.push(`put:${String(args[0])}`);
      return inner.put(...args);
    },
    atomicUpdate: (...args) => {
      writeOps.push(`atomicUpdate:${String(args[0])}:${String(args[1])}`);
      return inner.atomicUpdate(...args);
    },
    remove: (...args) => {
      writeOps.push(`remove:${String(args[0])}:${String(args[1])}`);
      return inner.remove(...args);
    },
    transaction: (...args) => {
      writeOps.push("transaction");
      return inner.transaction(...args);
    },
  };
  return { db, writeOps, resetWrites: () => { writeOps.length = 0; } };
}

async function seedLiveCapacityTimedPauseFixture(db: DbAdapter, pauseDeadline: number) {
  await seedCatalog(db, { now: T0, skuCode: "TZ-SASA-01", products: true });
  await putMany(db, [
    [COLLECTIONS.PATTERNS, mkPattern("pat_pro_01", "TZ-PRO-01")],
    [COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { standardMin: 60, requiresEnrollment: false })],
    [COLLECTIONS.STYLES, mkStyle("TZ-PRO-01", { name: "进阶款", patternId: asPatternId("pat_pro_01"), standardMin: 60, requiresEnrollment: true })],
  ]);

  const deadlineYmd = formatCstYmd(pauseDeadline);
  const weavers: Array<{ doc: UserDoc; sasaStock?: number; proStock?: number }> = [
    {
      doc: mkWeaver("usr_w_pr01a_active", {
        weaverNo: "ZJ26701", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: true, dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 2,
    },
    {
      doc: mkWeaver("usr_w_pr01a_timed", {
        weaverNo: "ZJ26702", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: false, pauseUntil: pauseDeadline, dailyCapacityMin: 300, speedFactor: 1.0,
      }),
      sasaStock: 3,
      proStock: 1,
    },
    {
      doc: mkWeaver("usr_w_pr01a_timed_rest", {
        weaverNo: "ZJ26703", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: false, pauseUntil: pauseDeadline, restDays: [deadlineYmd], dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 4,
    },
    {
      doc: mkWeaver("usr_w_pr01a_other_shop", {
        weaverNo: "ZJ26704", pool: "live", doudianShopId: "D2", doudianAddrSyncState: "synced",
        acceptingOrders: false, pauseUntil: pauseDeadline, dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 5,
    },
    {
      doc: mkWeaver("usr_w_pr01a_low_credit", {
        weaverNo: "ZJ26705", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: false, pauseUntil: pauseDeadline, creditScore: 59, dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 5,
    },
    {
      doc: mkWeaver("usr_w_pr01a_perm_paused", {
        weaverNo: "ZJ26706", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: false, dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 6,
    },
    {
      doc: mkWeaver("usr_w_pr01a_exiting", {
        weaverNo: "ZJ26707", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: false, pauseUntil: pauseDeadline, exitStatus: "exiting", dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 7,
    },
    {
      doc: mkWeaver("usr_w_pr01a_exited", {
        weaverNo: "ZJ26708", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: false, pauseUntil: pauseDeadline, exitStatus: "exited", dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 8,
    },
    {
      doc: mkWeaver("usr_w_pr01a_penalty", {
        weaverNo: "ZJ26709", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: false, pauseUntil: pauseDeadline, penaltyPauseUntil: pauseDeadline + HOUR_MS,
        dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 9,
    },
    {
      doc: mkWeaver("usr_w_pr01a_stalled", {
        weaverNo: "ZJ26710", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
        acceptingOrders: false, pauseUntil: pauseDeadline, dailyCapacityMin: 240, speedFactor: 1.0,
      }),
      sasaStock: 2,
    },
  ];

  await putMany(db, [
    ...weavers.map((item) => [COLLECTIONS.USERS, item.doc] as const),
    ...weavers.flatMap((item) => [
      ...(item.sasaStock ? [[COLLECTIONS.WEAVER_STOCK, mkStock(item.doc._id, "TZ-SASA-01", { availableQty: item.sasaStock })] as const] : []),
      ...(item.proStock ? [[COLLECTIONS.WEAVER_STOCK, mkStock(item.doc._id, "TZ-PRO-01", { availableQty: item.proStock })] as const] : []),
    ]),
    [COLLECTIONS.STYLE_ENROLLMENTS, {
      _id: "TZ-PRO-01__usr_w_pr01a_timed",
      skuCode: asSkuCode("TZ-PRO-01"),
      weaverId: asUserId("usr_w_pr01a_timed"),
      creatorUserId: asUserId("usr_admin"),
      status: "certified",
      createdAt: T0,
    }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr01a_stalled_head", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
      assignedWeaverId: asUserId("usr_w_pr01a_stalled"),
      status: "making", queueSeq: 1, stallPromptedAt: T0,
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), qty: 1, standardMin: 60 })],
      totalMin: 60,
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr01a_unassigned", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
      assignedWeaverId: undefined, status: "waiting_dispatch", attemptCount: 0,
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), qty: 1, standardMin: 60 })],
      totalMin: 60,
    })],
  ]);
}

test("PR-01a: admin.liveSafeStockPlan and computeLiveSafeStockSnapshot are strictly read-only with exact parity across all 4 timed-pause states", async () => {
  const pauseDeadline = T0 + 2 * HOUR_MS;
  const queryPayload = { horizonDays: 5, doudianShopId: "D1", shareWeights: { "TZ-SASA-01": 60, "TZ-PRO-01": 40 } };

  const rawReadOnlyDb = new InMemoryDb();
  await seedLiveCapacityTimedPauseFixture(rawReadOnlyDb, pauseDeadline);
  const spy = createWriteSpyDb(rawReadOnlyDb);
  const hReadOnly = createHarness({ db: spy.db, now: T0 });

  const runLegacyOnFreshCopy = async (nowUtcMs: number) => {
    const copyDb = new InMemoryDb();
    await seedLiveCapacityTimedPauseFixture(copyDb, pauseDeadline);
    await resumeExpiredTimedPauses(copyDb, nowUtcMs);
    const hCopy = createHarness({ db: copyDb, now: nowUtcMs });
    const plan = await hCopy.admin("admin.liveSafeStockPlan", queryPayload, nowUtcMs);
    const snap = await computeLiveSafeStockSnapshot(copyDb, {
      nowUtcMs, horizonDays: 5, shopFilter: "D1", shareWeights: queryPayload.shareWeights,
    });
    return { plan, snap };
  };

  // 1) Before pauseUntil (now < pauseUntil)
  const tBefore = pauseDeadline - 1;
  spy.resetWrites();
  const planBefore = await hReadOnly.admin("admin.liveSafeStockPlan", queryPayload, tBefore);
  const snapBefore = await computeLiveSafeStockSnapshot(spy.db, {
    nowUtcMs: tBefore, horizonDays: 5, shopFilter: "D1", shareWeights: queryPayload.shareWeights,
  });
  assert.deepEqual(spy.writeOps, [], "before pauseUntil: capacity query must perform zero DB writes");
  const legacyBefore = await runLegacyOnFreshCopy(tBefore);
  assert.deepEqual(planBefore, legacyBefore.plan, "before pauseUntil: admin.liveSafeStockPlan must match legacy behavior");
  assert.deepEqual(snapBefore, legacyBefore.snap, "before pauseUntil: computeLiveSafeStockSnapshot must match legacy behavior");
  assert.equal(planBefore["TZ-SASA-01"].readyStock, 1, "before pauseUntil: only active weaver stock (2) minus 1 unassigned backlog = 1");
  assert.equal(planBefore["TZ-PRO-01"].readyStock, 0, "before pauseUntil: timed-paused certified weaver stock must be excluded");
  assert.equal(planBefore["TZ-PRO-01"].craftCapacity, 0, "before pauseUntil: timed-paused certified weaver capacity must be excluded");

  // 2) Exactly at pauseUntil (now === pauseUntil)
  const tExact = pauseDeadline;
  spy.resetWrites();
  const planExact = await hReadOnly.admin("admin.liveSafeStockPlan", queryPayload, tExact);
  const snapExact = await computeLiveSafeStockSnapshot(spy.db, {
    nowUtcMs: tExact, horizonDays: 5, shopFilter: "D1", shareWeights: queryPayload.shareWeights,
  });
  assert.deepEqual(spy.writeOps, [], "at pauseUntil: capacity query must perform zero DB writes");
  const legacyExact = await runLegacyOnFreshCopy(tExact);
  assert.deepEqual(planExact, legacyExact.plan, "at pauseUntil: admin.liveSafeStockPlan must match legacy behavior");
  assert.deepEqual(snapExact, legacyExact.snap, "at pauseUntil: computeLiveSafeStockSnapshot must match legacy behavior");
  assert.equal(planExact["TZ-SASA-01"].readyStock, 4, "at pauseUntil: active(2) + timed(3) - unassigned(1) = 4; rest/otherShop/lowCredit/perm/exiting/exited/penalty/stalled all excluded");
  assert.equal(planExact["TZ-PRO-01"].readyStock, 1, "at pauseUntil: expired timed-pause certified weaver stock is included");
  assert.ok(planExact["TZ-PRO-01"].craftCapacity > 0, "at pauseUntil: expired timed-pause certified weaver capacity is included");
  assert.ok(planExact["TZ-SASA-01"].craftCapacity > planBefore["TZ-SASA-01"].craftCapacity, "at pauseUntil: expired timed-pause weavers increase craft capacity");

  const timedDocAfterExact = await rawReadOnlyDb.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w_pr01a_timed"));
  assert.equal(timedDocAfterExact?.acceptingOrders, false, "read-only query must NOT mutate acceptingOrders in DB");
  assert.equal(timedDocAfterExact?.pauseUntil, pauseDeadline, "read-only query must NOT delete pauseUntil in DB");

  // 3) After pauseUntil before cron sweep (now > pauseUntil, DB still has acceptingOrders: false)
  const tAfterBeforeSweep = pauseDeadline + 10 * MINUTE_MS;
  spy.resetWrites();
  const planAfter1 = await hReadOnly.admin("admin.liveSafeStockPlan", queryPayload, tAfterBeforeSweep);
  const planAfter2 = await hReadOnly.admin("admin.liveSafeStockPlan", queryPayload, tAfterBeforeSweep);
  assert.deepEqual(spy.writeOps, [], "repeated after-pauseUntil queries must perform zero DB writes");
  assert.deepEqual(planAfter1, planAfter2, "repeated read-only queries must return identical results");
  const legacyAfter = await runLegacyOnFreshCopy(tAfterBeforeSweep);
  assert.deepEqual(planAfter1, legacyAfter.plan, "after pauseUntil before sweep: must match legacy behavior");
  const timedDocBeforeSweep = await rawReadOnlyDb.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w_pr01a_timed"));
  assert.equal(timedDocBeforeSweep?.acceptingOrders, false, "repeated queries must leave DB acceptingOrders unchanged");
  assert.equal(timedDocBeforeSweep?.pauseUntil, pauseDeadline, "repeated queries must leave DB pauseUntil unchanged");

  // 4) After cron sweep (dispatchPoolTick runs resumeExpiredTimedPauses write-back)
  await dispatchPoolTick(rawReadOnlyDb, { nowUtcMs: tAfterBeforeSweep });
  const timedDocAfterSweep = await rawReadOnlyDb.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w_pr01a_timed"));
  assert.equal(timedDocAfterSweep?.acceptingOrders, true, "cron dispatchPoolTick must still persist acceptingOrders=true write-back");
  assert.equal(timedDocAfterSweep?.pauseUntil, undefined, "cron dispatchPoolTick must still clear pauseUntil write-back");
  assert.equal((await rawReadOnlyDb.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w_pr01a_perm_paused")))?.acceptingOrders, false, "permanently paused weaver stays paused after sweep");
  assert.equal((await rawReadOnlyDb.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w_pr01a_exiting")))?.acceptingOrders, false, "exiting weaver stays paused after sweep");
  assert.equal((await rawReadOnlyDb.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w_pr01a_exited")))?.acceptingOrders, false, "exited weaver stays paused after sweep");

  // Compare pre-sweep vs post-sweep parity using resumeExpiredTimedPauses directly (without dispatchPoolTick consuming unassigned package)
  const sweepParityDb = new InMemoryDb();
  await seedLiveCapacityTimedPauseFixture(sweepParityDb, pauseDeadline);
  const sweepParitySpy = createWriteSpyDb(sweepParityDb);
  const hSweepParity = createHarness({ db: sweepParitySpy.db, now: tAfterBeforeSweep });
  sweepParitySpy.resetWrites();
  const planPreSweep = await hSweepParity.admin("admin.liveSafeStockPlan", queryPayload, tAfterBeforeSweep);
  assert.deepEqual(sweepParitySpy.writeOps, [], "pre-sweep query must perform zero DB writes");
  const resumedCount = await resumeExpiredTimedPauses(sweepParityDb, tAfterBeforeSweep);
  assert.ok(resumedCount >= 2, "resumeExpiredTimedPauses must persist expired timed pauses");
  sweepParitySpy.resetWrites();
  const planPostSweep = await hSweepParity.admin("admin.liveSafeStockPlan", queryPayload, tAfterBeforeSweep);
  assert.deepEqual(sweepParitySpy.writeOps, [], "post-sweep query must perform zero DB writes");
  assert.deepEqual(planPostSweep, planPreSweep, "post-sweep plan must match pre-sweep in-memory resumed plan identically");

  // 5) After penaltyPauseUntil expires, penalty-paused weaver becomes eligible without DB writes
  const tAfterPenalty = pauseDeadline + HOUR_MS;
  const penaltyDb = new InMemoryDb();
  await seedLiveCapacityTimedPauseFixture(penaltyDb, pauseDeadline);
  const penaltySpy = createWriteSpyDb(penaltyDb);
  const hPenalty = createHarness({ db: penaltySpy.db, now: tAfterPenalty });
  penaltySpy.resetWrites();
  const planAfterPenalty = await hPenalty.admin("admin.liveSafeStockPlan", queryPayload, tAfterPenalty);
  assert.deepEqual(penaltySpy.writeOps, [], "after penalty expiry: query must perform zero DB writes");
  const legacyAfterPenalty = await runLegacyOnFreshCopy(tAfterPenalty);
  assert.deepEqual(planAfterPenalty, legacyAfterPenalty.plan, "after penalty expiry: must match legacy behavior");
  assert.equal(planAfterPenalty["TZ-SASA-01"].readyStock, 13, "after penalty expiry: penalty weaver readyStock(9) is now included (4 + 9 = 13)");
});

test("PR-01a: computeLiveSafeStockSnapshot deduplicates by weaver _id if concurrent sweep causes overlap across both user queries", async () => {
  const pauseDeadline = T0 + HOUR_MS;
  const now = pauseDeadline + MINUTE_MS;
  const inner = new InMemoryDb();
  await seedCatalog(inner, { now: T0, skuCode: "TZ-SASA-01", products: true });
  const weaver = mkWeaver("usr_w_pr01a_dup", {
    weaverNo: "ZJ26799", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    acceptingOrders: true, dailyCapacityMin: 240, speedFactor: 1.0,
  });
  await putMany(inner, [
    [COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { standardMin: 60 })],
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.WEAVER_STOCK, mkStock(weaver._id, "TZ-SASA-01", { availableQty: 3 })],
  ]);

  const overlapDb: DbAdapter = {
    get: (...args) => inner.get(...args),
    find: (...args) => inner.find(...args),
    findWhere: async (col, filter, refine, options) => {
      if (col === COLLECTIONS.USERS && (filter as Record<string, unknown>).acceptingOrders === false) {
        const staleDoc: UserDoc = { ...weaver, acceptingOrders: false, pauseUntil: pauseDeadline };
        return (refine ? [staleDoc].filter(refine as (d: UserDoc) => boolean) : [staleDoc]) as never;
      }
      return inner.findWhere(col, filter, refine, options);
    },
    insert: (...args) => inner.insert(...args),
    put: (...args) => inner.put(...args),
    atomicUpdate: (...args) => inner.atomicUpdate(...args),
    remove: (...args) => inner.remove(...args),
    transaction: (...args) => inner.transaction(...args),
  };

  const singleSnap = await computeLiveSafeStockSnapshot(inner, { nowUtcMs: now, horizonDays: 5, shopFilter: "D1" });
  const overlapSnap = await computeLiveSafeStockSnapshot(overlapDb, { nowUtcMs: now, horizonDays: 5, shopFilter: "D1" });
  assert.deepEqual(overlapSnap, singleSnap, "overlapping weaver across both queries must be deduplicated without double-counting");
});
