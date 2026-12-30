import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  COLLECTIONS,
  ERROR_CODES,
  asAddressId,
  asFen,
  asOrderId,
  asSkuCode,
  type AddressDoc,
  type ProductDoc,
  type StyleEnrollmentDoc,
} from "@wxtz/shared";
import {
  checkProductSellability,
  createMpBuyerOrder,
  styleEnrollmentId,
  type DbAdapter,
} from "../index.ts";
import { isMpSellableStockWeaver } from "../services/buyerMall.ts";
import {
  checkBuyerProductSellability,
  listBuyerCatalog,
} from "../services/buyerPortalService.ts";
import {
  T0,
  createHarness,
  mkOrder,
  mkProduct,
  mkStock,
  mkStyle,
  mkWeaver,
  putMany,
  seedBuyerWithAddr,
  seedCatalog,
  seedDoc,
} from "./_helpers.ts";

interface ReadProbe {
  waves: number;
  maxInFlight: number;
  calls: Array<{ wave: number; op: "get" | "findWhere" | "find"; col: string; detail?: string }>;
  reset: () => void;
  countByCol: (col: string, op?: "get" | "findWhere" | "find") => number;
  waveOf: (col: string, op: "get" | "findWhere" | "find", detailIncludes?: string) => number | undefined;
}

function instrumentDb(base: DbAdapter): { db: DbAdapter; probe: ReadProbe } {
  let inFlight = 0;
  let currentWave = 0;
  let waves = 0;
  let maxInFlight = 0;
  const calls: ReadProbe["calls"] = [];

  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const track = async <T>(op: "get" | "findWhere" | "find", col: string, detail: string, fn: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    if (inFlight === 1) {
      waves += 1;
      currentWave = waves;
    }
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    calls.push({ wave: currentWave, op, col, detail });
    await tick();
    try {
      return await fn();
    } finally {
      inFlight -= 1;
    }
  };

  const db = new Proxy(base, {
    get(target, prop, receiver) {
      const raw = target as unknown as {
        get: (c: string, i: string) => Promise<unknown>;
        findWhere: (c: string, f: unknown, r?: unknown, o?: unknown) => Promise<unknown>;
        find: (c: string, p: unknown) => Promise<unknown>;
      };
      if (prop === "get") {
        return (col: string, id: string) => track("get", col, String(id), () => raw.get(col, id));
      }
      if (prop === "findWhere") {
        return (col: string, filter: Record<string, unknown>, refine?: unknown, opts?: unknown) =>
          track("findWhere", col, JSON.stringify(filter), () => raw.findWhere(col, filter, refine, opts));
      }
      if (prop === "find") {
        return (col: string, pred: unknown) => track("find", col, "predicate", () => raw.find(col, pred));
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const probe: ReadProbe = {
    get waves() { return waves; },
    get maxInFlight() { return maxInFlight; },
    calls,
    reset() {
      inFlight = 0;
      currentWave = 0;
      waves = 0;
      maxInFlight = 0;
      calls.length = 0;
    },
    countByCol(col, op) {
      return calls.filter((c) => c.col === col && (op === undefined || c.op === op)).length;
    },
    waveOf(col, op, detailIncludes) {
      return calls.find((c) => c.col === col && c.op === op && (!detailIncludes || (c.detail ?? "").includes(detailIncludes)))?.wave;
    },
  };
  return { db, probe };
}

async function seedCatalogPerfFixture() {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: false });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_perf", "13900090001", T0);
  const activeWeaver = mkWeaver("usr_w_active", {
    pool: "mp",
    weaverNo: "ZJ26111",
    phone: "13800090001",
    acceptingOrders: true,
    creditScore: 110,
  });
  const pausedWeaver = mkWeaver("usr_w_paused", {
    pool: "mp",
    weaverNo: "ZJ26112",
    phone: "13800090002",
    acceptingOrders: false,
    creditScore: 110,
  });
  const buyerWeaver = mkWeaver(buyerId, {
    roles: ["buyer", "weaver"],
    buyerOpenid: "oid_b_perf",
    pool: "mp",
    weaverNo: "ZJ26113",
    phone: "13900090001",
    acceptingOrders: true,
    creditScore: 110,
  });
  const activeAddr: AddressDoc = {
    _id: asAddressId("addr_w_active"),
    ownerUserId: activeWeaver._id,
    type: "weaver_send",
    contactName: "活跃手艺人",
    contactPhone: "13800090001",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文一西路99号",
    isDefault: true,
    createdAt: T0,
    updatedAt: T0,
  };
  const mtoStyle = mkStyle("SKU-MTO-PERF", { standardMin: 60, status: "active", requiresEnrollment: true });
  const mtoProd = mkProduct("prod_mto_perf", { skuCode: "SKU-MTO-PERF", saleType: "made_to_order", priceFen: asFen(7900), sortOrder: 1 });
  const rsProd = mkProduct("prod_rs_perf", { skuCode: "SKU-RS-PERF", saleType: "ready_stock", priceFen: asFen(5900), sortOrder: 2 });
  const cert: StyleEnrollmentDoc = {
    _id: styleEnrollmentId("SKU-MTO-PERF", activeWeaver._id),
    skuCode: asSkuCode("SKU-MTO-PERF"),
    weaverId: activeWeaver._id,
    creatorUserId: "usr_admin",
    status: "certified",
    certifiedBy: "usr_admin",
    certifiedAt: T0,
    createdAt: T0,
  };
  const rsActiveStock = mkStock(activeWeaver._id, "SKU-RS-PERF", { availableQty: 2 });
  const mtoActiveStock = mkStock(activeWeaver._id, "SKU-MTO-PERF", { availableQty: 1 });
  const mtoSelfStock = mkStock(buyerId, "SKU-MTO-PERF", { availableQty: 5 });
  await putMany(h.db, [
    [COLLECTIONS.USERS, activeWeaver],
    [COLLECTIONS.USERS, pausedWeaver],
    [COLLECTIONS.USERS, buyerWeaver],
    [COLLECTIONS.ADDRESSES, activeAddr],
    [COLLECTIONS.STYLES, mtoStyle],
    [COLLECTIONS.PRODUCTS, mtoProd],
    [COLLECTIONS.PRODUCTS, rsProd],
    [COLLECTIONS.STYLE_ENROLLMENTS, cert],
    [COLLECTIONS.WEAVER_STOCK, rsActiveStock],
    [COLLECTIONS.WEAVER_STOCK, mtoActiveStock],
    [COLLECTIONS.WEAVER_STOCK, mtoSelfStock],
  ]);
  return { h, buyerId, addrId, activeWeaver, pausedWeaver, mtoProd, rsProd };
}

test("BP12-D1: listBuyerCatalog collapses independent reads into <=3 waves, reuses active weaver map, and keeps paused vs missing and self-exclusion semantics", async () => {
  const { h, activeWeaver, pausedWeaver, mtoProd, rsProd } = await seedCatalogPerfFixture();
  // Add paused weaver stock (must be excluded) and missing weaver stock (must be included per isMpSellableStockWeaver)
  await putMany(h.db, [
    [COLLECTIONS.WEAVER_STOCK, mkStock(pausedWeaver._id, "SKU-RS-PERF", { availableQty: 10 })],
    [COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_missing_doc", "SKU-RS-PERF", { availableQty: 3 })],
  ]);
  const { db, probe } = instrumentDb(h.db);

  // 1) includeSellability: true with paused + missing weaver + enrollment
  const cat = await listBuyerCatalog(db, {
    includeSellability: true,
    app: "mp-buyer",
    openid: "oid_b_perf",
    nowUtcMs: T0,
    isSellableWeaver: isMpSellableStockWeaver,
  });
  assert.ok(probe.waves <= 3, `expected listBuyerCatalog <=3 waves, got ${probe.waves}: ${JSON.stringify(probe.calls)}`);
  assert.equal(probe.waveOf(COLLECTIONS.PRODUCTS, "findWhere"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.ORDER_PACKAGES, "findWhere"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.CONFIG, "get"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.USERS, "findWhere", "acceptingOrders"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.WEAVER_STOCK, "findWhere"), 2);
  assert.equal(probe.waveOf(COLLECTIONS.STYLES, "get") ?? probe.waveOf(COLLECTIONS.STYLES, "findWhere"), 2);
  assert.equal(probe.waveOf(COLLECTIONS.STYLE_ENROLLMENTS, "findWhere"), 3);
  assert.equal(
    probe.calls.some((c) => c.col === COLLECTIONS.USERS && c.op === "get" && c.detail === activeWeaver._id),
    false,
    "active stock weaver must be reused from Wave 1 USERS map without refetching",
  );
  assert.equal(
    probe.calls.some((c) => c.col === COLLECTIONS.USERS && c.op === "get" && c.detail === pausedWeaver._id),
    true,
    "paused stock weaver missing from Wave 1 must be fetched so isMpSellableStockWeaver returns false",
  );
  // Active (2) + missing (3) = 5; paused (10) excluded
  assert.equal(cat.readyStockBySku["SKU-RS-PERF"], 5);
  assert.equal(cat.sellabilityByProductId?.[rsProd._id]?.availableReadyUnits, 5);
  // Self-stock (5) excluded from buyer's sellability view; active weaver stock (1) remains
  assert.equal(cat.sellabilityByProductId?.[mtoProd._id]?.availableReadyUnits, 1);

  // 2) Active-only stock with no enrollment-required SKU finishes in 2 waves and skips Wave 3 USERS reads
  const h2 = createHarness({ now: T0 });
  await seedCatalog(h2.db, { now: T0, products: false });
  const wOnly = mkWeaver("usr_w_only", { pool: "mp", weaverNo: "ZJ26911", acceptingOrders: true, creditScore: 110 });
  await putMany(h2.db, [
    [COLLECTIONS.USERS, wOnly],
    [COLLECTIONS.PRODUCTS, mkProduct("prod_simple", { skuCode: "SKU-SIMPLE", saleType: "ready_stock", sortOrder: 1 })],
    [COLLECTIONS.WEAVER_STOCK, mkStock(wOnly._id, "SKU-SIMPLE", { availableQty: 4 })],
  ]);
  const inst2 = instrumentDb(h2.db);
  const cat2 = await listBuyerCatalog(inst2.db, {
    includeSellability: true,
    nowUtcMs: T0,
    isSellableWeaver: isMpSellableStockWeaver,
  });
  assert.equal(inst2.probe.waves, 2, `active-only catalog without enrollments should take 2 waves, got ${inst2.probe.waves}`);
  assert.equal(inst2.probe.countByCol(COLLECTIONS.USERS), 1, "must query USERS exactly once");
  assert.equal(cat2.readyStockBySku["SKU-SIMPLE"], 4);

  // 3) includeSellability: false skips capacity pipeline, styles, enrollments, and config
  probe.reset();
  const catLight = await listBuyerCatalog(db, {
    includeSellability: false,
    nowUtcMs: T0,
    isSellableWeaver: isMpSellableStockWeaver,
  });
  assert.equal(probe.waves, 3);
  assert.equal(probe.countByCol(COLLECTIONS.ORDER_PACKAGES), 0);
  assert.equal(probe.countByCol(COLLECTIONS.STYLES), 0);
  assert.equal(probe.countByCol(COLLECTIONS.STYLE_ENROLLMENTS), 0);
  assert.equal(probe.countByCol(COLLECTIONS.CONFIG), 0);
  assert.equal(catLight.sellabilityByProductId, undefined);
});

test("BP12-D1: checkBuyerProductSellability preloads product in Wave 1 and checkProductSellability avoids duplicate reads while keeping paused/missing/self semantics", async () => {
  const { h, activeWeaver, pausedWeaver, mtoProd, rsProd } = await seedCatalogPerfFixture();
  await putMany(h.db, [
    [COLLECTIONS.WEAVER_STOCK, mkStock(pausedWeaver._id, "SKU-RS-PERF", { availableQty: 7 })],
    [COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_missing_rs", "SKU-RS-PERF", { availableQty: 4 })],
  ]);
  const { db, probe } = instrumentDb(h.db);

  // Made-to-order with enrollment + active/self stocks: 3 waves, 1 product read, no active weaver refetch
  const mtoRes = await checkBuyerProductSellability(
    db,
    { productId: mtoProd._id, qty: 1, app: "mp-buyer", openid: "oid_b_perf", nowUtcMs: T0 },
    (args) => checkProductSellability(db, args),
  );
  assert.equal(mtoRes.sellable, true);
  assert.equal(mtoRes.availableReadyUnits, 1, "buyer self stock must be excluded");
  assert.equal(probe.countByCol(COLLECTIONS.PRODUCTS, "get"), 1, "preloaded product must not be fetched twice");
  assert.equal(probe.waveOf(COLLECTIONS.PRODUCTS, "get"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.USERS, "findWhere", "buyerOpenid"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.CONFIG, "get"), 1);
  assert.ok(probe.waves <= 3, `expected checkSellability(mto) <=3 waves, got ${probe.waves}`);
  assert.equal(
    probe.calls.some((c) => c.col === COLLECTIONS.USERS && c.op === "get" && c.detail === activeWeaver._id),
    false,
    "active stock weaver must be reused without getManyByIds refetch",
  );

  // Ready-stock product: 3 waves (Wave 1: buyer/horizon/prod, Wave 2: stocks, Wave 3: stockWeavers + makingPkgs)
  probe.reset();
  const rsRes = await checkBuyerProductSellability(
    db,
    { productId: rsProd._id, qty: 1, app: "mp-buyer", openid: "oid_b_perf", nowUtcMs: T0 },
    (args) => checkProductSellability(db, args),
  );
  assert.equal(rsRes.sellable, true);
  assert.equal(rsRes.availableReadyUnits, 6, "active(2) + missing(4) = 6; paused(7) excluded");
  assert.equal(probe.countByCol(COLLECTIONS.PRODUCTS, "get"), 1);
  assert.equal(probe.waves, 3, `expected checkSellability(ready_stock) == 3 waves, got ${probe.waves}`);
  assert.equal(probe.countByCol(COLLECTIONS.USERS, "findWhere"), 1, "ready_stock must not scan active weavers");

  // Missing product (preloaded null) returns off_sale with exactly 1 PRODUCTS get
  probe.reset();
  const missRes = await checkBuyerProductSellability(
    db,
    { productId: "prod_does_not_exist", qty: 1, app: "mp-buyer", openid: "oid_b_perf", nowUtcMs: T0 },
    (args) => checkProductSellability(db, args),
  );
  assert.deepEqual(missRes, { sellable: false, availableReadyUnits: 0, reason: "off_sale" });
  assert.equal(probe.countByCol(COLLECTIONS.PRODUCTS, "get"), 1);
  assert.equal(probe.waves, 1);

  // Direct caller without preloaded product still works
  const directRes = await checkProductSellability(h.db, { productId: rsProd._id, qty: 1, nowUtcMs: T0 });
  assert.equal(directRes.sellable, true);
  assert.equal(directRes.availableReadyUnits, 6);
});

test("BP12-D1: createMpBuyerOrder batches Wave 1 reads, reuses stockWeaverMap for anti-self filtering, and preserves exact error precedence", async () => {
  const { h, buyerId, addrId, activeWeaver, mtoProd, rsProd } = await seedCatalogPerfFixture();
  const offSaleProd = mkProduct("prod_off_sale_perf", { skuCode: "SKU-OFF-PERF", isOnSale: false });
  const antiSelfWeaver = mkWeaver("usr_w_antiself", {
    pool: "mp",
    weaverNo: "ZJ26115",
    phone: "13900090001", // shares phone with buyer
    acceptingOrders: true,
    creditScore: 110,
  });
  const mtoNoEnrollStyle = mkStyle("SKU-MTO-PLAIN", { standardMin: 60, status: "active", requiresEnrollment: false });
  const mtoNoEnrollProd = mkProduct("prod_mto_plain", { skuCode: "SKU-MTO-PLAIN", saleType: "made_to_order", priceFen: asFen(6900) });
  await putMany(h.db, [
    [COLLECTIONS.PRODUCTS, offSaleProd],
    [COLLECTIONS.USERS, antiSelfWeaver],
    [COLLECTIONS.STYLES, mtoNoEnrollStyle],
    [COLLECTIONS.PRODUCTS, mtoNoEnrollProd],
    [COLLECTIONS.WEAVER_STOCK, mkStock(antiSelfWeaver._id, "SKU-RS-PERF", { availableQty: 5 })],
  ]);

  const { db, probe } = instrumentDb(h.db);

  // 1) Error precedence: idempotency ownership beats off-sale product & bad address
  const otherBuyer = mkWeaver("usr_other_buyer", { roles: ["buyer"], buyerOpenid: "oid_other_b", phone: "13900099999" });
  const otherOrd = mkOrder("ord_idem_placeholder", { buyerUserId: otherBuyer._id });
  await h.db.put(COLLECTIONS.USERS, otherBuyer);
  const foreignIdemId = asOrderId(`ord_idem_${crypto.createHash("sha256").update(`${buyerId}::foreign_key_test`).digest("hex").slice(0, 20)}`);
  await seedDoc(h.db, COLLECTIONS.ORDERS, { ...otherOrd, _id: foreignIdemId, buyerUserId: otherBuyer._id, status: "unpaid" });
  await assert.rejects(
    () => createMpBuyerOrder(db, {
      buyerUserId: buyerId,
      productId: offSaleProd._id,
      receiverAddrId: "addr_invalid",
      preferredWeaverShortCode: "BAD",
      idempotencyKey: "foreign_key_test",
      mchId: "MCH_1",
      nowUtcMs: T0,
    }),
    (err: unknown) => (err as { code?: string; message?: string }).code === ERROR_CODES.FORBIDDEN && String((err as { message?: string }).message).includes("幂等单号归属不匹配"),
  );

  // 2) Error precedence: off-sale product beats invalid address & invalid preferredWeaverShortCode
  await assert.rejects(
    () => createMpBuyerOrder(db, {
      buyerUserId: buyerId,
      productId: offSaleProd._id,
      receiverAddrId: "addr_invalid",
      preferredWeaverShortCode: "BAD",
      mchId: "MCH_1",
      nowUtcMs: T0,
    }),
    (err: unknown) => (err as { code?: string; message?: string }).code === ERROR_CODES.NOT_FOUND && String((err as { message?: string }).message).includes("商品不存在或已下架"),
  );

  // 3) Error precedence: invalid address beats invalid preferredWeaverShortCode
  await assert.rejects(
    () => createMpBuyerOrder(db, {
      buyerUserId: buyerId,
      productId: mtoProd._id,
      receiverAddrId: "addr_invalid",
      preferredWeaverShortCode: "BAD",
      mchId: "MCH_1",
      nowUtcMs: T0,
    }),
    (err: unknown) => (err as { code?: string; message?: string }).code === ERROR_CODES.FORBIDDEN && String((err as { message?: string }).message).includes("收货地址无效"),
  );

  // 4) Invalid short code format throws VALIDATION_ERROR without querying USERS by weaverNo
  probe.reset();
  await assert.rejects(
    () => createMpBuyerOrder(db, {
      buyerUserId: buyerId,
      productId: mtoProd._id,
      receiverAddrId: addrId,
      preferredWeaverShortCode: "BAD",
      mchId: "MCH_1",
      nowUtcMs: T0,
    }),
    (err: unknown) => (err as { code?: string }).code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.equal(probe.countByCol(COLLECTIONS.USERS, "findWhere"), 0);

  // 5) Nonexistent valid-format short code throws NOT_FOUND
  await assert.rejects(
    () => createMpBuyerOrder(db, {
      buyerUserId: buyerId,
      productId: mtoProd._id,
      receiverAddrId: addrId,
      preferredWeaverShortCode: "ZJ26999",
      mchId: "MCH_1",
      nowUtcMs: T0,
    }),
    (err: unknown) => (err as { code?: string; message?: string }).code === ERROR_CODES.NOT_FOUND && String((err as { message?: string }).message).includes("ZJ26999"),
  );

  // 6) Ready-stock order with preferredWeaverShortCode pointing to anti-self weaver reuses stockWeaverMap (no duplicate USERS get) and skips anti-self stock
  probe.reset();
  const rsOrder = await createMpBuyerOrder(db, {
    buyerUserId: buyerId,
    productId: rsProd._id,
    receiverAddrId: addrId,
    qty: 1,
    preferredWeaverShortCode: "ZJ26115",
    idempotencyKey: "idem_rs_perf_1",
    mchId: "MCH_1",
    nowUtcMs: T0,
  });
  assert.equal(rsOrder.reservedStockWeaverId, activeWeaver._id, "anti-self weaver stock must be excluded in favor of activeWeaver");
  assert.equal(probe.waveOf(COLLECTIONS.ORDERS, "get"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.PRODUCTS, "get"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.ADDRESSES, "get"), 1);
  assert.equal(probe.waveOf(COLLECTIONS.USERS, "get", buyerId), 1);
  assert.equal(probe.waveOf(COLLECTIONS.USERS, "findWhere", "ZJ26115"), 1);
  const stockWeaverGetCount = probe.calls.filter((c) => c.col === COLLECTIONS.USERS && c.op === "get" && c.detail === activeWeaver._id).length;
  assert.equal(stockWeaverGetCount, 1, "anti-self filtering must reuse stockWeaverMap instead of refetching USERS");

  // 7) Idempotent replay with off-sale product still returns reused: true
  await h.db.put<ProductDoc>(COLLECTIONS.PRODUCTS, { ...rsProd, isOnSale: false });
  const replayed = await createMpBuyerOrder(db, {
    buyerUserId: buyerId,
    productId: rsProd._id,
    receiverAddrId: addrId,
    qty: 1,
    idempotencyKey: "idem_rs_perf_1",
    mchId: "MCH_1",
    nowUtcMs: T0 + 1000,
  });
  assert.equal(replayed.reused, true);
  assert.equal(replayed.order._id, rsOrder.order._id);

  // 8) Brand-new made_to_order (no enrollment) with idempotencyKey + preferredWeaverShortCode finishes pre-tx in 2 waves
  probe.reset();
  const baseTx = db.transaction.bind(db);
  let preTxWaves = 0;
  const spyTxDb: DbAdapter = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return <T>(fn: Parameters<DbAdapter["transaction"]>[0]) => {
          preTxWaves = probe.waves;
          return baseTx(fn) as Promise<T>;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  const mtoOrder = await createMpBuyerOrder(spyTxDb, {
    buyerUserId: buyerId,
    productId: mtoNoEnrollProd._id,
    receiverAddrId: addrId,
    qty: 1,
    preferredWeaverShortCode: "ZJ26111",
    idempotencyKey: "idem_mto_perf_1",
    mchId: "MCH_1",
    nowUtcMs: T0 + 2000,
  });
  assert.equal(mtoOrder.order.preferredWeaverId, activeWeaver._id);
  assert.equal(preTxWaves, 2, `expected made_to_order pre-tx waves == 2, got ${preTxWaves}: ${JSON.stringify(probe.calls)}`);
});

test("BP12-D1: speculative parallel reads preserve error precedence and isolate unrelated transient DB failures", async () => {
  const { h, buyerId, addrId, pausedWeaver, mtoProd, rsProd } = await seedCatalogPerfFixture();
  const missingStyleProd = mkProduct("prod_no_style", { skuCode: "SKU-NO-STYLE", saleType: "made_to_order", priceFen: asFen(4900) });
  const pausedOnlyRsProd = mkProduct("prod_paused_rs", { skuCode: "SKU-PAUSED-RS", saleType: "ready_stock", priceFen: asFen(4900) });
  await putMany(h.db, [
    [COLLECTIONS.PRODUCTS, missingStyleProd],
    [COLLECTIONS.PRODUCTS, pausedOnlyRsProd],
    [COLLECTIONS.WEAVER_STOCK, mkStock(pausedWeaver._id, "SKU-PAUSED-RS", { availableQty: 3 })],
  ]);

  const created = await createMpBuyerOrder(h.db, {
    buyerUserId: buyerId,
    productId: rsProd._id,
    receiverAddrId: addrId,
    qty: 1,
    idempotencyKey: "idem_err_iso_1",
    mchId: "MCH_1",
    nowUtcMs: T0,
  });

  const makeFailingDb = (failFn: (op: "get" | "findWhere", col: string, arg: unknown) => boolean): DbAdapter =>
    new Proxy(h.db, {
      get(target, prop, receiver) {
        const raw = target as unknown as {
          get: (c: string, i: string) => Promise<unknown>;
          findWhere: (c: string, f: unknown, r?: unknown, o?: unknown) => Promise<unknown>;
        };
        if (prop === "get") {
          return async (col: string, id: string) => {
            if (failFn("get", col, id)) throw new Error(`FAIL_GET_${col}_${id}`);
            return raw.get(col, id);
          };
        }
        if (prop === "findWhere") {
          return async (col: string, filter: unknown, refine?: unknown, opts?: unknown) => {
            if (failFn("findWhere", col, filter)) throw new Error(`FAIL_FIND_${col}`);
            return raw.findWhere(col, filter, refine, opts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

  // Finding 1: replay survives unsafe productId and unrelated PRODUCTS/USERS read failures
  const replayUnsafe = await createMpBuyerOrder(h.db, {
    buyerUserId: buyerId,
    productId: "../bad/product?x=1",
    receiverAddrId: addrId,
    qty: 1,
    idempotencyKey: "idem_err_iso_1",
    mchId: "MCH_1",
    nowUtcMs: T0 + 100,
  });
  assert.equal(replayUnsafe.reused, true);
  assert.equal(replayUnsafe.order._id, created.order._id);

  const failProdAndWeaverDb = makeFailingDb(
    (op, col) => (op === "get" && col === COLLECTIONS.PRODUCTS) || (op === "findWhere" && col === COLLECTIONS.USERS),
  );
  const replayFaultTolerant = await createMpBuyerOrder(failProdAndWeaverDb, {
    buyerUserId: buyerId,
    productId: rsProd._id,
    receiverAddrId: addrId,
    qty: 1,
    preferredWeaverShortCode: "ZJ26111",
    idempotencyKey: "idem_err_iso_1",
    mchId: "MCH_1",
    nowUtcMs: T0 + 200,
  });
  assert.equal(replayFaultTolerant.reused, true);

  await h.db.put<ProductDoc>(COLLECTIONS.PRODUCTS, { ...mtoProd, isOnSale: false });
  const failWeaverFindDb = makeFailingDb((op, col) => op === "findWhere" && col === COLLECTIONS.USERS);
  await assert.rejects(
    () => createMpBuyerOrder(failWeaverFindDb, {
      buyerUserId: buyerId,
      productId: mtoProd._id,
      receiverAddrId: addrId,
      preferredWeaverShortCode: "ZJ26111",
      mchId: "MCH_1",
      nowUtcMs: T0 + 300,
    }),
    (err: unknown) => (err as { code?: string; message?: string }).code === ERROR_CODES.NOT_FOUND && String((err as { message?: string }).message).includes("商品不存在或已下架"),
  );

  // Finding 2: checkBuyerProductSellability validates qty before parsing productId or reading PRODUCTS
  const failProdGetDb = makeFailingDb((op, col) => op === "get" && col === COLLECTIONS.PRODUCTS);
  await assert.rejects(
    () => createMpBuyerOrder(failProdGetDb, {
      buyerUserId: buyerId,
      productId: rsProd._id,
      receiverAddrId: addrId,
      mchId: "MCH_1",
      nowUtcMs: T0 + 350,
    }),
    (err: unknown) => err instanceof Error && err.message === `FAIL_GET_${COLLECTIONS.PRODUCTS}_${rsProd._id}`,
  );
  await assert.rejects(
    () => checkBuyerProductSellability(
      failProdGetDb,
      { productId: "../bad/id", qty: 0, app: "mp-buyer", openid: "oid_b_perf", nowUtcMs: T0 },
      (args) => checkProductSellability(failProdGetDb, args),
    ),
    (err: unknown) => (err as { code?: string; message?: string }).code === ERROR_CODES.VALIDATION_ERROR && String((err as { message?: string }).message).includes("购买数量须为正整数"),
  );

  // Finding 3: evaluateProductSellability ignores speculative ORDER_PACKAGES failures when no capacity/stock check is needed
  const failPkgFindDb = makeFailingDb((op, col) => op === "findWhere" && col === COLLECTIONS.ORDER_PACKAGES);
  const noStyleRes = await checkProductSellability(failPkgFindDb, { productId: missingStyleProd._id, qty: 1, nowUtcMs: T0 });
  assert.equal(noStyleRes.sellable, false);
  assert.equal(noStyleRes.availableReadyUnits, 0);

  const pausedRsRes = await checkProductSellability(failPkgFindDb, { productId: pausedOnlyRsProd._id, qty: 1, nowUtcMs: T0 });
  assert.equal(pausedRsRes.sellable, false);
  assert.equal(pausedRsRes.availableReadyUnits, 0);
});

