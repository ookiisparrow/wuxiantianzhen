import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import {
  COLLECTIONS,
  DAY_MS,
  asFen,
  asProductId,
  asSkuCode,
  asUserId,
  type CollectionName,
  type ProductDoc,
  type StyleDoc,
  type StyleEnrollmentDoc,
  type UserDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  checkProductSellability,
  createMockExternalPorts,
  createMpBuyerOrder,
  dispatchCloudAction,
  isMpSellableStockWeaver,
  loginOrMergeUser,
  styleEnrollmentId,
  type DbAdapter,
  type DbFilter,
  type TxDbAdapter,
} from "../index.ts";
import { listBuyerCatalog } from "../services/buyerPortalService.ts";
import { T0, TEST_SECRET, mkAddr, mkPkg, mkProduct, mkStock, mkStyle, mkWeaver, seedDoc } from "./_helpers.ts";

interface DbCallRecord {
  op: "get" | "find" | "findWhere" | "insert" | "put" | "atomicUpdate" | "remove";
  col: CollectionName;
  id?: string;
  filter?: DbFilter;
  wave: number;
}

class InstrumentedDb implements DbAdapter {
  private readonly inner: DbAdapter;
  private readonly delayMs: number;
  private inFlight = 0;
  public waves = 0;
  public calls: DbCallRecord[] = [];

  constructor(inner: DbAdapter, delayMs = 0) {
    this.inner = inner;
    this.delayMs = delayMs;
  }

  reset(): void {
    this.inFlight = 0;
    this.waves = 0;
    this.calls = [];
  }

  usersReadCount(): number {
    return this.calls.filter((c) => c.col === COLLECTIONS.USERS && (c.op === "get" || c.op === "find" || c.op === "findWhere")).length;
  }

  usersGetIds(): string[] {
    const ids: string[] = [];
    for (const c of this.calls) {
      if (c.col !== COLLECTIONS.USERS) continue;
      if (c.op === "get" && c.id) ids.push(c.id);
      if (c.op === "findWhere" && c.filter && typeof c.filter._id === "object" && c.filter._id !== null && "$in" in c.filter._id) {
        for (const v of c.filter._id.$in) ids.push(String(v));
      }
    }
    return ids;
  }

  private async track<R>(
    op: DbCallRecord["op"],
    col: CollectionName,
    meta: { id?: string; filter?: DbFilter },
    fn: () => Promise<R>,
  ): Promise<R> {
    if (this.inFlight === 0) this.waves += 1;
    const wave = this.waves;
    this.inFlight += 1;
    this.calls.push({ op, col, ...meta, wave });
    try {
      if (this.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return await fn();
    } finally {
      this.inFlight -= 1;
    }
  }

  get: DbAdapter["get"] = (col, id) =>
    this.track("get", col, { id: String(id) }, () => this.inner.get(col as never, id as never)) as ReturnType<DbAdapter["get"]>;

  find: DbAdapter["find"] = (col, predicate) =>
    this.track("find", col, {}, () => this.inner.find(col as never, predicate as never)) as ReturnType<DbAdapter["find"]>;

  findWhere: DbAdapter["findWhere"] = (col, filter, refine, options) =>
    this.track("findWhere", col, { filter: filter as DbFilter }, () => this.inner.findWhere(col as never, filter as never, refine as never, options as never)) as ReturnType<DbAdapter["findWhere"]>;

  insert: DbAdapter["insert"] = (col, doc) =>
    this.track("insert", col, { id: doc._id }, () => this.inner.insert(col as never, doc as never)) as ReturnType<DbAdapter["insert"]>;

  put: DbAdapter["put"] = (col, doc) =>
    this.track("put", col, { id: doc._id }, () => this.inner.put(col as never, doc as never)) as ReturnType<DbAdapter["put"]>;

  atomicUpdate: DbAdapter["atomicUpdate"] = (col, id, guard, mutate) =>
    this.track("atomicUpdate", col, { id: String(id) }, () => this.inner.atomicUpdate(col as never, id as never, guard as never, mutate as never)) as ReturnType<DbAdapter["atomicUpdate"]>;

  remove: DbAdapter["remove"] = (col, id) =>
    this.track("remove", col, { id: String(id) }, () => this.inner.remove(col as never, id as never)) as ReturnType<DbAdapter["remove"]>;

  transaction<T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> {
    return this.inner.transaction(fn);
  }
}

async function seedBuyerPerfWorld(db: InMemoryDb, now = T0, opts?: { seedActiveStocks?: boolean }) {
  const skuMto = asSkuCode("SKU-PERF-MTO");
  const skuEnroll = asSkuCode("SKU-PERF-ENROLL");
  const skuReady = asSkuCode("SKU-PERF-READY");

  const styles: StyleDoc[] = [
    mkStyle(skuMto, { name: "手织小熊", standardMin: 60, craftFeeFen: asFen(2500), yarnPoolAccrualFen: asFen(300), requiresEnrollment: false, status: "active" }),
    mkStyle(skuEnroll, { name: "手织认证款", standardMin: 60, craftFeeFen: asFen(3000), yarnPoolAccrualFen: asFen(300), requiresEnrollment: true, status: "active" }),
    mkStyle(skuReady, { name: "手织现货款", standardMin: 60, craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(300), requiresEnrollment: false, status: "active" }),
  ];
  for (const st of styles) await seedDoc(db, COLLECTIONS.STYLES, st);

  const prodMto: ProductDoc = mkProduct("prod_perf_mto", { skuCode: skuMto, saleType: "made_to_order", sortOrder: 1, updatedAt: now });
  const prodEnroll: ProductDoc = mkProduct("prod_perf_enroll", { skuCode: skuEnroll, saleType: "made_to_order", sortOrder: 2, updatedAt: now });
  const prodReady: ProductDoc = mkProduct("prod_perf_ready", { skuCode: skuReady, saleType: "ready_stock", sortOrder: 3, updatedAt: now });
  for (const p of [prodMto, prodEnroll, prodReady]) await seedDoc(db, COLLECTIONS.PRODUCTS, p);

  const wActive = mkWeaver("usr_w_active", {
    weaverNo: "ZJ26101", dailyCapacityMin: 300, acceptingOrders: true, funnelStage: "approved", creditScore: 100, updatedAt: now,
  });
  await seedDoc(db, COLLECTIONS.USERS, wActive);

  const enrollDoc: StyleEnrollmentDoc = {
    _id: styleEnrollmentId(skuEnroll, wActive._id), weaverId: wActive._id, skuCode: skuEnroll, creatorUserId: "usr_kol", status: "certified", createdAt: now,
  };
  await seedDoc(db, COLLECTIONS.STYLE_ENROLLMENTS, enrollDoc);

  if (opts?.seedActiveStocks !== false) {
    await seedDoc(db, COLLECTIONS.WEAVER_STOCK, mkStock(wActive._id, skuMto, { availableQty: 2, oldestCreatedAt: now - DAY_MS, updatedAt: now }));
    await seedDoc(db, COLLECTIONS.WEAVER_STOCK, mkStock(wActive._id, skuReady, { availableQty: 3, oldestCreatedAt: now - DAY_MS, updatedAt: now }));
  }

  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_perf_buyer", phone: "13988887777", nowUtcMs: now })).user;
  await seedDoc(db, COLLECTIONS.ADDRESSES, mkAddr("addr_perf_buyer", buyer._id, "buyer_recv", { contactPhone: "13988887777" }));

  return { skuMto, skuEnroll, skuReady, prodMto, prodEnroll, prodReady, wActive, buyer };
}

test("listBuyerCatalog collapses sequential DB waterfalls and avoids double-fetching active stock weavers", async () => {
  const baseDb = new InMemoryDb();
  const { prodMto, prodEnroll, wActive } = await seedBuyerPerfWorld(baseDb, T0);
  // Remove enrollment product first to test the 2-hop active-weaver catalog case
  await baseDb.remove(COLLECTIONS.PRODUCTS, prodEnroll._id);

  const probe = new InstrumentedDb(baseDb, 20);
  const tStart = performance.now();
  const res = await listBuyerCatalog(probe, {
    includeSellability: true,
    app: "mp-buyer",
    openid: "oid_perf_buyer",
    nowUtcMs: T0,
    isSellableWeaver: isMpSellableStockWeaver,
  });
  const elapsedMs = performance.now() - tStart;

  assert.equal(res.products.length, 2);
  assert.equal(res.sellabilityByProductId?.[prodMto._id]?.sellable, true);
  assert.equal(res.readyStockBySku[prodMto.skuCode], 2);
  // Active stock weaver is already in Batch 1 approved weaver list -> 2 sequential hops, no getManyByIds on USERS
  assert.ok(probe.waves <= 2, `Expected <=2 sequential DB hops for listBuyerCatalog (no enrollments/missing weavers), got ${probe.waves}`);
  assert.equal(probe.usersGetIds().includes(wActive._id), false, "Active stock weaver must not be re-fetched via USERS getManyByIds");
  // Under 20 ms/hop, 2 waves should finish well below the 5-hop baseline (~100+ ms)
  assert.ok(elapsedMs < 85, `Expected 2-hop simulated latency < 85ms (vs 5-hop >=100ms), got ${elapsedMs.toFixed(1)}ms`);

  // With an enrollment-gated product present, STYLE_ENROLLMENTS runs in Batch 3 -> <=3 hops total
  await seedDoc(baseDb, COLLECTIONS.PRODUCTS, prodEnroll);
  probe.reset();
  const resWithEnroll = await listBuyerCatalog(probe, {
    includeSellability: true,
    app: "mp-buyer",
    openid: "oid_perf_buyer",
    nowUtcMs: T0,
    isSellableWeaver: isMpSellableStockWeaver,
  });
  assert.equal(resWithEnroll.sellabilityByProductId?.[prodEnroll._id]?.sellable, true);
  assert.ok(probe.waves <= 3, `Expected <=3 sequential DB hops for listBuyerCatalog with enrollments, got ${probe.waves}`);
  assert.equal(probe.usersGetIds().includes(wActive._id), false, "Active stock weaver must not be re-fetched via USERS getManyByIds");
});

test("buyer.checkSellability collapses caller and helper hops to 2-3 sequential hops and deduplicates USERS reads", async () => {
  const baseDb = new InMemoryDb();
  const { prodMto, prodEnroll, prodReady, wActive } = await seedBuyerPerfWorld(baseDb, T0);
  const probe = new InstrumentedDb(baseDb, 20);
  const ports = createMockExternalPorts();

  // MTO without enrollment: 1 caller hop (buyer+horizon+product) + 1 helper hop = 2 hops
  const tStart = performance.now();
  const mtoRes = await dispatchCloudAction(
    { db: probe, ports, adminJwtSecret: TEST_SECRET, app: "mp-buyer", openid: "oid_perf_buyer", nowUtcMs: T0 },
    "buyer.checkSellability",
    { productId: prodMto._id, qty: 1 },
  );
  const mtoElapsedMs = performance.now() - tStart;
  assert.equal(mtoRes.ok, true);
  if (mtoRes.ok) {
    assert.equal((mtoRes.data as { sellable: boolean; availableReadyUnits: number }).sellable, true);
    assert.equal((mtoRes.data as { sellable: boolean; availableReadyUnits: number }).availableReadyUnits, 2);
  }
  assert.ok(probe.waves <= 2, `Expected <=2 sequential DB hops for MTO buyer.checkSellability, got ${probe.waves}`);
  assert.equal(probe.usersGetIds().includes(wActive._id), false, "Active stock weaver must not be double-fetched from USERS");
  assert.ok(mtoElapsedMs < 85, `Expected 2-hop simulated latency < 85ms (vs 6-hop >=120ms), got ${mtoElapsedMs.toFixed(1)}ms`);

  // MTO with enrollment: 1 caller hop + 2 helper hops = 3 hops
  probe.reset();
  const enrollRes = await dispatchCloudAction(
    { db: probe, ports, adminJwtSecret: TEST_SECRET, app: "mp-buyer", openid: "oid_perf_buyer", nowUtcMs: T0 },
    "buyer.checkSellability",
    { productId: prodEnroll._id, qty: 1 },
  );
  assert.equal(enrollRes.ok, true);
  if (enrollRes.ok) assert.equal((enrollRes.data as { sellable: boolean }).sellable, true);
  assert.ok(probe.waves <= 3, `Expected <=3 sequential DB hops for enrolled MTO buyer.checkSellability, got ${probe.waves}`);

  // ready_stock with stock: 1 caller hop + 2 helper hops (WEAVER_STOCK, then USERS + making ORDER_PACKAGES in parallel) = 3 hops
  probe.reset();
  const readyRes = await dispatchCloudAction(
    { db: probe, ports, adminJwtSecret: TEST_SECRET, app: "mp-buyer", openid: "oid_perf_buyer", nowUtcMs: T0 },
    "buyer.checkSellability",
    { productId: prodReady._id, qty: 1 },
  );
  assert.equal(readyRes.ok, true);
  if (readyRes.ok) {
    assert.equal((readyRes.data as { sellable: boolean; availableReadyUnits: number }).sellable, true);
    assert.equal((readyRes.data as { sellable: boolean; availableReadyUnits: number }).availableReadyUnits, 3);
  }
  assert.ok(probe.waves <= 3, `Expected <=3 sequential DB hops for ready_stock buyer.checkSellability, got ${probe.waves}`);
});

test("createMpBuyerOrder batches preferredWeaverShortCode lookup and collapses evaluateProductSellability hops", async () => {
  const baseDb = new InMemoryDb();
  const { prodMto, wActive, buyer } = await seedBuyerPerfWorld(baseDb, T0);
  const probe = new InstrumentedDb(baseDb, 20);

  const tStart = performance.now();
  const created = await createMpBuyerOrder(probe, {
    buyerUserId: buyer._id,
    productId: prodMto._id,
    receiverAddrId: "addr_perf_buyer",
    qty: 1,
    preferredWeaverShortCode: "ZJ26101",
    mchId: "MCH_PERF",
    mpHorizonDays: 3,
    nowUtcMs: T0,
  });
  const elapsedMs = performance.now() - tStart;

  assert.equal(created.order.preferredWeaverId, wActive._id);
  assert.equal(created.order.preferredWeaverShortCode, "ZJ26101");
  // Wave 1: [prod, addr, buyerUser, preferredWeaverShortCode]
  // Wave 2: evaluateProductSellability Batch 1 [WEAVER_STOCK, STYLES, approved USERS, pipeline ORDER_PACKAGES]
  // Wave 3: final db.get(PAYMENTS) after tx (transaction runs on inner)
  const prefLookup = probe.calls.find((c) => c.col === COLLECTIONS.USERS && c.op === "findWhere" && c.filter?.weaverNo === "ZJ26101");
  const prodGet = probe.calls.find((c) => c.col === COLLECTIONS.PRODUCTS && c.op === "get");
  assert.ok(prefLookup && prodGet, "Expected both preferredWeaver lookup and product get");
  assert.equal(prefLookup.wave, prodGet.wave, "preferredWeaverShortCode lookup must run in the same parallel batch as [prod, addr, buyerUser]");
  assert.equal(probe.usersGetIds().includes(wActive._id), false, "Active stock weaver must not be double-fetched from USERS");
  assert.ok(probe.waves <= 3, `Expected <=3 outer DB waves for createMpBuyerOrder, got ${probe.waves}`);
  assert.ok(elapsedMs < 110, `Expected collapsed createMpBuyerOrder latency < 110ms, got ${elapsedMs.toFixed(1)}ms`);

  // Also verify full buyer.createOrder route via dispatchCloudAction stays within budget and avoids active stock weaver double-fetch
  probe.reset();
  const ports = createMockExternalPorts();
  const routeRes = await dispatchCloudAction(
    { db: probe, ports, adminJwtSecret: TEST_SECRET, app: "mp-buyer", openid: "oid_perf_buyer", nowUtcMs: T0 + 1000 },
    "buyer.createOrder",
    { productId: prodMto._id, receiverAddrId: "addr_perf_buyer", qty: 1, preferredWeaverShortCode: "ZJ26101" },
  );
  assert.equal(routeRes.ok, true);
  assert.equal(probe.usersGetIds().includes(wActive._id), false, "buyer.createOrder must not double-fetch active stock weaver from USERS");
  assert.ok(probe.waves <= 6, `Expected <=6 outer DB waves for buyer.createOrder route, got ${probe.waves}`);
});

test("isMpSellableStockWeaver excludes inactive/paused weavers holding WEAVER_STOCK while treating missing weaver docs as sellable", async () => {
  const baseDb = new InMemoryDb();
  const { skuMto, skuReady, prodMto, prodReady, wActive } = await seedBuyerPerfWorld(baseDb, T0, { seedActiveStocks: false });

  const wPaused: UserDoc = mkWeaver("usr_w_paused", {
    acceptingOrders: false,
    pauseUntil: T0 + 2 * DAY_MS,
    funnelStage: "approved",
    creditScore: 100,
    updatedAt: T0,
  });
  await seedDoc(baseDb, COLLECTIONS.USERS, wPaused);
  const ghostWeaverId = asUserId("usr_w_missing_doc");

  const pausedStock: WeaverStockDoc = mkStock(wPaused._id, skuMto, { availableQty: 4, oldestCreatedAt: T0 - DAY_MS, updatedAt: T0 });
  const ghostStock: WeaverStockDoc = mkStock(ghostWeaverId, skuMto, { availableQty: 2, oldestCreatedAt: T0 - DAY_MS, updatedAt: T0 });
  const pausedReadyStock: WeaverStockDoc = mkStock(wPaused._id, skuReady, { availableQty: 5, oldestCreatedAt: T0 - DAY_MS, updatedAt: T0 });
  const ghostReadyStock: WeaverStockDoc = mkStock(ghostWeaverId, skuReady, { availableQty: 1, oldestCreatedAt: T0 - DAY_MS, updatedAt: T0 });
  for (const s of [pausedStock, ghostStock, pausedReadyStock, ghostReadyStock]) {
    await seedDoc(baseDb, COLLECTIONS.WEAVER_STOCK, s);
  }
  // Also ensure a stalled making head package exists to verify ready_stock queue-head fetch still works
  await seedDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_head_dummy", {
    assignedWeaverId: wActive._id, status: "making", queueSeq: 1, updatedAt: T0,
  }));

  const probe = new InstrumentedDb(baseDb, 0);
  const cat = await listBuyerCatalog(probe, {
    includeSellability: true,
    app: "mp-buyer",
    openid: "oid_perf_buyer",
    nowUtcMs: T0,
    isSellableWeaver: isMpSellableStockWeaver,
  });
  // Paused weaver's 4 units excluded; missing weaver doc's 2 units retained
  assert.equal(cat.readyStockBySku[skuMto], 2);
  assert.equal(cat.sellabilityByProductId?.[prodMto._id]?.availableReadyUnits, 2);
  // Paused weaver's 5 ready units excluded; missing weaver doc's 1 ready unit retained
  assert.equal(cat.readyStockBySku[skuReady], 1);
  assert.equal(cat.sellabilityByProductId?.[prodReady._id]?.sellable, true);
  assert.equal(cat.sellabilityByProductId?.[prodReady._id]?.availableReadyUnits, 1);

  probe.reset();
  const checkMto = await checkProductSellability(probe, { productId: prodMto._id, qty: 1, mpHorizonDays: 3, nowUtcMs: T0 });
  assert.equal(checkMto.availableReadyUnits, 2);
  assert.equal(probe.usersGetIds().includes(wPaused._id), true, "Paused stock weaver absent from approved set must be looked up in USERS");
  assert.equal(probe.usersGetIds().includes(ghostWeaverId), true, "Missing stock weaver absent from approved set must be looked up in USERS");

  probe.reset();
  const checkReady = await checkProductSellability(probe, { productId: prodReady._id, qty: 1, mpHorizonDays: 3, nowUtcMs: T0 });
  assert.equal(checkReady.sellable, true);
  assert.equal(checkReady.availableReadyUnits, 1);
  assert.equal(isMpSellableStockWeaver(wPaused, T0), false);
  assert.equal(isMpSellableStockWeaver(undefined, T0), true);
  // Check off-sale product still returns off_sale in 1 hop
  const offSaleRes = await checkProductSellability(probe, { productId: asProductId("prod_nonexistent"), qty: 1, nowUtcMs: T0 });
  assert.equal(offSaleRes.sellable, false);
  assert.equal(offSaleRes.reason, "off_sale");
});
