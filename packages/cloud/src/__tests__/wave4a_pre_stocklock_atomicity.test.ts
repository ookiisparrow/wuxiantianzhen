import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  WEAVER_DEPOSIT_FEN,
  ZERO_FEN,
  asBagStickerBatchId,
  asFen,
  asOrderId,
  asPackageId,
  asSkuCode,
  asUserId,
  asWeaverStockId,
  type BagStickerDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type RecruitFunnelDoc,
  type ShipmentDoc,
  type SystemConfigDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import { SEED, seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  bagStickerId,
  createMpBuyerOrder,
  dispatchPoolTick,
  externalOrderIndexId,
  handleWxPaySuccessWebhook,
  recruitFunnelId,
  requestMpBuyerRefund,
  requestWeaverExit,
  shipmentId,
  sweepExpiredUnpaidOrders,
  upsertWeaverProfileService,
  weaverAccountId,
  weaverStockId,
  type TxDbAdapter,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";
import { ledgerKeyDepositOut } from "../kit/ids.ts";
import { recordWeaverDeposit } from "../kit/ledger.ts";
import {
  commitPaidStockReservationStrict,
  consumeReadyStockForAcceptedOffer,
  findStockDocIdsForOrderOrPackage,
  releaseExpiredReservations,
  releasePackageStockReservationsTx,
  releaseReservationsByDocIdsTx,
  releaseStockReservationByIdsTx,
  releaseStockReservationForOrderOrPackage,
  reserveReadyStock,
} from "../kit/stockLock.ts";
import { confirmPendingAftersaleRefundWorkflow } from "../services/adminConsoleService.ts";
import { recordBagStickerReplenishment } from "../services/catalogAdmin.ts";
import { T0, createHarness, mkOrder, mkPkg, mkStock, mkWeaver, patchDoc, putMany, seedBuyerWithAddr, seedCatalog, seedDoc } from "./_helpers.ts";

class AtomicityGuardedDb extends InMemoryDb {
  private txDepth = 0;

  override async transaction<T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> {
    this.txDepth++;
    try {
      const out = await super.transaction(fn);
      if (this.txDepth === 1) {
        await this.assertNoDanglingActiveOrderStockRefs("transaction-commit");
      }
      return out;
    } finally {
      this.txDepth--;
    }
  }

  override async atomicUpdate<T extends { _id: string }, C extends Parameters<InMemoryDb["atomicUpdate"]>[0] = never>(
    col: C,
    id: Parameters<InMemoryDb["atomicUpdate"]>[1],
    guard: Parameters<InMemoryDb["atomicUpdate"]>[2],
    mutate: Parameters<InMemoryDb["atomicUpdate"]>[3],
  ): Promise<{ updated: boolean; doc: T | null }> {
    const res = await super.atomicUpdate(col, id, guard, mutate);
    if (this.txDepth === 0) {
      await this.assertNoDanglingActiveOrderStockRefs(`non-tx atomicUpdate(${String(col)}/${String(id)})`);
    }
    return res as { updated: boolean; doc: T | null };
  }

  async assertNoDanglingActiveOrderStockRefs(where: string): Promise<void> {
    const orders = await this.find<OrderDoc>(COLLECTIONS.ORDERS, () => true);
    for (const ord of orders) {
      if (!ord.reservedStockDocId || ord.status === "closed" || ord.status === "refunded" || ord.status === "fulfilled") {
        continue;
      }
      const stock = await this.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, asWeaverStockId(ord.reservedStockDocId));
      const backed = Boolean(stock?.reservations.some((r) => r.orderId === ord._id));
      assert.equal(
        backed,
        true,
        `[${where}] active ${ord.status} order ${ord._id} has dangling reservedStockDocId=${ord.reservedStockDocId} with no backing reservation`,
      );
    }
  }
}

function createRawWxDatabase(): {
  rawDb: WxCloudDatabase;
  seedRaw: (col: string, id: string, doc: Record<string, unknown>) => void;
} {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const colMap = (name: string): Map<string, Record<string, unknown>> => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };
  const matchesValue = (actual: unknown, cond: unknown): boolean => {
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      const rec = cond as Record<string, unknown>;
      if ("$gt" in rec && typeof rec.$gt === "number") {
        return typeof actual === "number" && actual > rec.$gt;
      }
    }
    return actual === cond;
  };
  const makeCol = (name: string): WxCloudCollection => ({
    doc: (id: string) => ({
      get: async () => {
        const found = colMap(name).get(id);
        return found ? { data: structuredClone(found) } : {};
      },
      set: async ({ data }) => {
        colMap(name).set(id, structuredClone(data));
        return {};
      },
      remove: async () => ({
        stats: { removed: colMap(name).delete(id) ? 1 : 0 },
      }),
    }),
    add: async ({ data }) => {
      const id = String(data._id ?? "");
      if (colMap(name).has(id)) {
        throw new Error("errCode: -502001 duplicate key error");
      }
      const copy = structuredClone(data);
      delete copy._id;
      colMap(name).set(id, copy);
      return {};
    },
    where: (query: Record<string, unknown>) => {
      const buildQuery = (offset: number) => ({
        skip: (s: number) => buildQuery(s),
        limit: (n: number) => ({
          get: async () => {
            const rows = [...colMap(name).entries()]
              .filter(([id, doc]) => {
                const full: Record<string, unknown> = { ...doc, _id: id };
                return Object.entries(query).every(([k, v]) => matchesValue(full[k], v));
              })
              .slice(offset, offset + n)
              .map(([id, doc]) => ({ ...structuredClone(doc), _id: id }));
            return { data: rows };
          },
        }),
      });
      return buildQuery(0);
    },
  });
  const rawDb: WxCloudDatabase = {
    collection: (name: string) => makeCol(name),
    runTransaction: async <T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> => fn(rawDb),
  };
  return {
    rawDb,
    seedRaw: (col, id, doc) => {
      const copy = structuredClone(doc);
      delete copy._id;
      colMap(col).set(id, copy);
    },
  };
}

test("T15a_pre.1: releaseExpiredReservations atomically clears reservedStockDocId on active unpaid/paid orders matching stockDocId, preserves other-stock and closed/refunded orders, and tolerates non-ord_ reservation IDs", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre_w1", { weaverNo: "ZJ26111" });
  const w2 = mkWeaver("usr_pre_w2", { weaverNo: "ZJ26112" });
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");
  const stock2Id = weaverStockId(w2._id, "TZ-SASA-01");

  const ordUnpaid = mkOrder("ord_pre_exp_unpaid", { status: "unpaid", reservedStockDocId: stock1Id, updatedAt: T0 });
  const ordPaidExpired = mkOrder("ord_pre_exp_paid", { status: "paid", reservedStockDocId: stock1Id, updatedAt: T0 });
  const ordDifferentStock = mkOrder("ord_pre_other_stock", { status: "unpaid", reservedStockDocId: stock2Id, updatedAt: T0 });
  const ordClosed = mkOrder("ord_pre_closed", { status: "closed", reservedStockDocId: stock1Id, updatedAt: T0 - 5000 });
  const ordRefunded = mkOrder("ord_pre_refunded", { status: "refunded", reservedStockDocId: stock1Id, updatedAt: T0 - 5000 });

  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.USERS, w1);
    await db.insert(COLLECTIONS.USERS, w2);
    for (const ord of [ordUnpaid, ordPaidExpired, ordDifferentStock, ordClosed, ordRefunded]) {
      await db.insert(COLLECTIONS.ORDERS, ord);
    }
    await db.insert(
      COLLECTIONS.WEAVER_STOCK,
      mkStock(w2._id, "TZ-SASA-01", {
        availableQty: 0,
        reservedQty: 1,
        reservations: [{ orderId: ordDifferentStock._id, qty: 1, expireAt: T0 + 600_000 }],
      }),
    );
    await db.insert(
      COLLECTIONS.WEAVER_STOCK,
      mkStock(w1._id, "TZ-SASA-01", {
        availableQty: 0,
        reservedQty: 3,
        reservations: [
          { orderId: ordUnpaid._id, qty: 1, expireAt: T0 - 1000 },
          { orderId: ordPaidExpired._id, qty: 1, expireAt: T0 - 1000 },
          { orderId: ordDifferentStock._id, qty: 1, expireAt: T0 - 1000 },
        ],
      }),
    );
  });

  const res = await releaseExpiredReservations(db, T0);
  assert.equal(res.releasedUnits, 3);

  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordUnpaid._id))?.reservedStockDocId, undefined);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordPaidExpired._id))?.reservedStockDocId, undefined);
  assert.equal(
    (await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordDifferentStock._id))?.reservedStockDocId,
    stock2Id,
    "Order pointing to a different stockDocId must not have its reservedStockDocId cleared",
  );
  const closedAfter = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordClosed._id);
  assert.equal(closedAfter?.status, "closed");
  assert.equal(closedAfter?.reservedStockDocId, stock1Id);
  assert.equal(closedAfter?.updatedAt, T0 - 5000, "Closed order must remain untouched");
  const refundedAfter = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordRefunded._id);
  assert.equal(refundedAfter?.status, "refunded");
  assert.equal(refundedAfter?.reservedStockDocId, stock1Id);
  assert.equal(refundedAfter?.updatedAt, T0 - 5000, "Refunded order must remain untouched");

  const { rawDb, seedRaw } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);
  const wxOrd = mkOrder("ord_pre_wx_exp", { status: "unpaid", reservedStockDocId: stock1Id, updatedAt: T0 });
  const wxStock = mkStock(w1._id, "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 2,
    reservations: [
      { orderId: wxOrd._id, qty: 1, expireAt: T0 - 1000 },
      { orderId: asOrderId("pkg_non_ord_expired_01"), qty: 1, expireAt: T0 - 1000 },
    ],
  });
  seedRaw(COLLECTIONS.ORDERS, wxOrd._id, { ...wxOrd });
  seedRaw(COLLECTIONS.WEAVER_STOCK, wxStock._id, { ...wxStock });
  const wxRes = await releaseExpiredReservations(wx, T0);
  assert.equal(wxRes.releasedUnits, 2);
  assert.equal((await wx.get<OrderDoc>(COLLECTIONS.ORDERS, wxOrd._id))?.reservedStockDocId, undefined);
});

test("T15a_pre.2: releaseStockReservationForOrderOrPackage atomically clears reservedStockDocId on active unpaid/paid orders and ignores non-ord_ package IDs", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre2_w1", { weaverNo: "ZJ26121" });
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");
  const ordPaid = mkOrder("ord_pre2_paid", { status: "paid", reservedStockDocId: stock1Id });

  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.USERS, w1);
    await db.insert(COLLECTIONS.ORDERS, ordPaid);
    await db.insert(
      COLLECTIONS.WEAVER_STOCK,
      mkStock(w1._id, "TZ-SASA-01", {
        availableQty: 0,
        reservedQty: 1,
        reservations: [
          { orderId: ordPaid._id, qty: 1, expireAt: T0 + 600_000, paid: true, packageId: asPackageId("pkg_pre2_1") },
        ],
      }),
    );
  });

  const released = await releaseStockReservationForOrderOrPackage(db, {
    orderIds: [ordPaid._id],
    packageId: "pkg_pre2_1",
    nowUtcMs: T0 + 100,
  });
  assert.equal(released, 1);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordPaid._id))?.reservedStockDocId, undefined);

  const { rawDb, seedRaw } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);
  const wxOrd = mkOrder("ord_pre2_wx_paid", { status: "paid", reservedStockDocId: stock1Id });
  const wxStock = mkStock(w1._id, "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 2,
    reservations: [
      { orderId: wxOrd._id, qty: 1, expireAt: T0 + 600_000, paid: true, packageId: asPackageId("pkg_pre2_wx") },
      { orderId: asOrderId("pkg_pre2_wx"), qty: 1, expireAt: T0 + 600_000, packageId: asPackageId("pkg_pre2_wx") },
    ],
  });
  seedRaw(COLLECTIONS.ORDERS, wxOrd._id, { ...wxOrd });
  seedRaw(COLLECTIONS.WEAVER_STOCK, wxStock._id, { ...wxStock });
  const wxReleased = await releaseStockReservationForOrderOrPackage(wx, {
    orderIds: [wxOrd._id],
    packageId: "pkg_pre2_wx",
    nowUtcMs: T0 + 100,
  });
  assert.equal(wxReleased, 2);
  assert.equal((await wx.get<OrderDoc>(COLLECTIONS.ORDERS, wxOrd._id))?.reservedStockDocId, undefined);
});

test("T15a_pre.3: reserveReadyStock (expired-reclaim path) atomically clears reservedStockDocId on the reclaimed expired order", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre3_w1", { weaverNo: "ZJ26131" });
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");

  const ordStale = mkOrder("ord_pre3_stale", { status: "unpaid", reservedStockDocId: stock1Id });
  const ordFresh = mkOrder("ord_pre3_fresh", { status: "unpaid" });
  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.USERS, w1);
    await db.insert(COLLECTIONS.ORDERS, ordStale);
    await db.insert(COLLECTIONS.ORDERS, ordFresh);
    await db.insert(
      COLLECTIONS.WEAVER_STOCK,
      mkStock(w1._id, "TZ-SASA-01", {
        availableQty: 0,
        reservedQty: 1,
        reservations: [{ orderId: ordStale._id, qty: 1, expireAt: T0 - 500 }],
      }),
    );
  });

  const out = await reserveReadyStock(db, {
    weaverId: w1._id,
    skuCode: asSkuCode("TZ-SASA-01"),
    orderId: ordFresh._id,
    qty: 1,
    nowUtcMs: T0,
  });
  assert.equal(out.reserved, true);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordStale._id))?.reservedStockDocId, undefined);
});

test("T15a_pre.4: commitPaidStockReservationStrict atomically clears reservedStockDocId on reclaimed expired peers and on exhausted caller order", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre4_w1", { weaverNo: "ZJ26132" });
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");

  const ordExpiredPeer = mkOrder("ord_pre4_peer", { status: "unpaid", reservedStockDocId: stock1Id });
  const ordReclaimer = mkOrder("ord_pre4_reclaimer", { status: "paid" });
  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.USERS, w1);
    await db.insert(COLLECTIONS.ORDERS, ordExpiredPeer);
    await db.insert(COLLECTIONS.ORDERS, ordReclaimer);
    await db.insert(
      COLLECTIONS.WEAVER_STOCK,
      mkStock(w1._id, "TZ-SASA-01", {
        availableQty: 0,
        reservedQty: 1,
        reservations: [{ orderId: ordExpiredPeer._id, qty: 1, expireAt: T0 - 500 }],
      }),
    );
  });

  const reclaimRes = await commitPaidStockReservationStrict(db, {
    orderId: ordReclaimer._id,
    packageId: asPackageId("pkg_pre4_reclaim"),
    stockDocId: stock1Id,
    qty: 1,
    nowUtcMs: T0,
  });
  assert.equal(reclaimRes.status, "reclaimed");
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordExpiredPeer._id))?.reservedStockDocId, undefined);

  const ordExhausted = mkOrder("ord_pre4_exhausted", { status: "paid" });
  await db.insert(COLLECTIONS.ORDERS, ordExhausted);
  const exhaustedRes = await commitPaidStockReservationStrict(db, {
    orderId: ordExhausted._id,
    packageId: asPackageId("pkg_pre4_exhausted"),
    stockDocId: stock1Id,
    qty: 1,
    nowUtcMs: T0 + 100,
  });
  assert.equal(exhaustedRes.status, "exhausted");
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordExhausted._id))?.reservedStockDocId, undefined);

  const txUndefinedStockRes = await db.transaction((tx) =>
    commitPaidStockReservationStrict(tx, {
      orderId: ordExhausted._id,
      packageId: asPackageId("pkg_pre4_tx_undef"),
      stockDocId: undefined,
      qty: 1,
      nowUtcMs: T0 + 150,
    }),
  );
  assert.equal(
    txUndefinedStockRes.status,
    "exhausted",
    "commitPaidStockReservationStrict inside tx with explicit stockDocId: undefined must return exhausted instead of throwing TX_QUERY_FORBIDDEN",
  );

  const { rawDb, seedRaw } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);
  const wxStaleOrd = mkOrder("ord_pre4_wx_stale", { status: "paid", reservedStockDocId: stock1Id });
  const wxFullStock = mkStock(w1._id, "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: ordReclaimer._id, qty: 1, expireAt: T0 + 600_000, paid: true, packageId: asPackageId("pkg_pre4_reclaim") }],
  });
  seedRaw(COLLECTIONS.ORDERS, wxStaleOrd._id, { ...wxStaleOrd });
  seedRaw(COLLECTIONS.WEAVER_STOCK, wxFullStock._id, { ...wxFullStock });
  const wxExhausted = await commitPaidStockReservationStrict(wx, {
    orderId: wxStaleOrd._id,
    packageId: asPackageId("pkg_pre4_wx_exhausted"),
    stockDocId: stock1Id,
    qty: 1,
    nowUtcMs: T0 + 100,
  });
  assert.equal(wxExhausted.status, "exhausted");
  assert.equal(
    (await wx.get<OrderDoc>(COLLECTIONS.ORDERS, wxStaleOrd._id))?.reservedStockDocId,
    undefined,
    "commitPaidStockReservationStrict exhausted path must clear legacy stale reservedStockDocId on active order",
  );
});

test("T15a_pre.5: consumeReadyStockForAcceptedOffer atomically clears reservedStockDocId on active paid orders whose reservation was consumed and tolerates package-ID reservations", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre5_w1", { weaverNo: "ZJ26151" });
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");
  const ordPaid = mkOrder("ord_pre5_paid", { status: "paid", reservedStockDocId: stock1Id });

  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.USERS, w1);
    await db.insert(COLLECTIONS.ORDERS, ordPaid);
    await db.insert(
      COLLECTIONS.WEAVER_STOCK,
      mkStock(w1._id, "TZ-SASA-01", {
        availableQty: 1,
        reservedQty: 1,
        reservations: [
          { orderId: asOrderId(ordPaid._id), qty: 1, expireAt: T0 + 600_000, paid: true, packageId: asPackageId("pkg_pre5_1") },
        ],
      }),
    );
  });

  const consumed = await consumeReadyStockForAcceptedOffer(db, {
    weaverId: asUserId(w1._id),
    skuCode: "TZ-SASA-01",
    qty: 2,
    orderIds: [ordPaid._id],
    packageId: "pkg_pre5_1",
    nowUtcMs: T0 + 200,
  });
  assert.equal(consumed.consumed, true);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordPaid._id))?.reservedStockDocId, undefined);

  const { rawDb, seedRaw } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);
  const wxOrd = mkOrder("ord_pre5_wx_paid", { status: "paid", reservedStockDocId: stock1Id });
  const wxStock = mkStock(w1._id, "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 2,
    reservations: [
      { orderId: asOrderId(wxOrd._id), qty: 1, expireAt: T0 + 600_000, paid: true, packageId: asPackageId("pkg_pre5_wx") },
      { orderId: asOrderId("pkg_pre5_wx"), qty: 1, expireAt: T0 + 600_000, packageId: asPackageId("pkg_pre5_wx") },
    ],
  });
  seedRaw(COLLECTIONS.ORDERS, wxOrd._id, { ...wxOrd });
  seedRaw(COLLECTIONS.WEAVER_STOCK, wxStock._id, { ...wxStock });
  const wxConsumed = await consumeReadyStockForAcceptedOffer(wx, {
    weaverId: asUserId(w1._id),
    skuCode: "TZ-SASA-01",
    qty: 2,
    orderIds: [wxOrd._id],
    packageId: "pkg_pre5_wx",
    nowUtcMs: T0 + 200,
  });
  assert.equal(wxConsumed.consumed, true);
  assert.equal((await wx.get<OrderDoc>(COLLECTIONS.ORDERS, wxOrd._id))?.reservedStockDocId, undefined);
});

test("T15a_pre.6: seedDevBaseline seeds canonical ShipmentDocs with numeric pickedUpAt for pkg_settled_seed_01 (and post-pickup seed packages)", async () => {
  const now = Date.UTC(2026, 10, 30, 6, 0, 0);
  const h = createHarness({ now, extra: { allowPlaintextPhoneLogin: true } });
  await seedDevBaseline(h.db, { nowUtcMs: now, bankCryptoSecret: h.bankKey });

  for (const pkgIdRaw of [SEED.packages.settledReady, "pkg_signed_seed_01", "pkg_paid_seed_01"] as const) {
    const expectedShipId = shipmentId(asPackageId(pkgIdRaw));
    const ship = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, expectedShipId);
    assert.ok(ship, `seedDevBaseline must seed canonical ShipmentDoc ${expectedShipId} for ${pkgIdRaw}`);
    assert.equal(ship.packageId, asPackageId(pkgIdRaw));
    assert.equal(typeof ship.pickedUpAt, "number", `Seeded ShipmentDoc ${expectedShipId} must record numeric pickedUpAt`);
  }
});

test("PR-10a.1: two concurrent orders competing for the last ready-stock unit let strictly one succeed and keep stock & reservedStockDocId consistent", async () => {
  const db = new AtomicityGuardedDb();
  const h = createHarness({ db, now: T0 });
  await seedCatalog(db, { now: T0, products: true });
  const weaver = mkWeaver("usr_pr10a_w1", { weaverNo: "ZJ26201", pool: "mp", acceptingOrders: true });
  await db.insert(COLLECTIONS.USERS, weaver);
  await db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(weaver._id, "TZ-SASA-01", { availableQty: 1 }));
  const b1 = await seedBuyerWithAddr(h, "oid_pr10a_b1", "13920001001");
  const b2 = await seedBuyerWithAddr(h, "oid_pr10a_b2", "13920001002");

  const settled = await Promise.allSettled([
    createMpBuyerOrder(db, { buyerUserId: b1.buyerId, productId: "prod_rs_01", receiverAddrId: b1.addrId, qty: 1, mchId: "MCH_1", idempotencyKey: "race_last_1", nowUtcMs: T0 }),
    createMpBuyerOrder(db, { buyerUserId: b2.buyerId, productId: "prod_rs_01", receiverAddrId: b2.addrId, qty: 1, mchId: "MCH_1", idempotencyKey: "race_last_2", nowUtcMs: T0 }),
  ]);
  const wins = settled.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof createMpBuyerOrder>>> => r.status === "fulfilled");
  const losses = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(wins.length, 1, "Exactly one order must win the last ready-stock unit");
  assert.equal(losses.length, 1, "Second competing order must fail");
  assert.ok(losses[0]!.reason instanceof AppError && losses[0]!.reason.code === ERROR_CODES.INSUFFICIENT_STOCK);

  const stockId = weaverStockId(weaver._id, "TZ-SASA-01");
  const stock = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert.equal(stock?.availableQty, 0);
  assert.equal(stock?.reservedQty, 1);
  assert.equal(stock?.reservations.length, 1);
  assert.equal(stock?.reservations[0]?.orderId, wins[0]!.value.order._id);
  const winnerOrder = await db.get<OrderDoc>(COLLECTIONS.ORDERS, wins[0]!.value.order._id);
  assert.equal(winnerOrder?.reservedStockDocId, stockId);
});

test("PR-10a.2: timeout close, late-pay after close, prepay circuit_open rollback, and pre-dispatch cancel keep reservations and orders.reservedStockDocId strictly consistent", async () => {
  const db = new AtomicityGuardedDb();
  const h = createHarness({ db, now: T0 });
  await seedCatalog(db, { now: T0, products: true });
  const weaver = mkWeaver("usr_pr10a_w2", { weaverNo: "ZJ26202", pool: "mp", acceptingOrders: true });
  await db.insert(COLLECTIONS.USERS, weaver);
  const stockId = weaverStockId(weaver._id, "TZ-SASA-01");
  await db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(weaver._id, "TZ-SASA-01", { availableQty: 1 }));
  const b1 = await seedBuyerWithAddr(h, "oid_pr10a_r1", "13920002001");

  // 1) Prepay circuit_open rolls back stock reservation AND clears orders.reservedStockDocId
  const breakerPorts = {
    ...h.ports,
    payment: {
      ...h.ports.payment,
      createJsapiPrepay: async () => { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "WxPay circuit open", { state: "open" }); },
    },
  };
  await h.buyerErr("oid_pr10a_r1", "buyer.createOrder", { productId: "prod_rs_01", receiverAddrId: b1.addrId, qty: 1, idempotencyKey: "cb_open_1" }, { ports: breakerPorts, invocationSource: "mp_client", nowUtcMs: T0 });
  const cbOrders = await db.find<OrderDoc>(COLLECTIONS.ORDERS, () => true);
  assert.equal(cbOrders.length, 1);
  assert.equal(cbOrders[0]!.status, "closed");
  assert.equal(cbOrders[0]!.reservedStockDocId, undefined, "Prepay circuit_open rollback must clear orders.reservedStockDocId");
  const stockAfterCb = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert.deepEqual([stockAfterCb?.availableQty, stockAfterCb?.reservedQty, stockAfterCb?.reservations.length], [1, 0, 0]);

  // 2) Timeout close clears both reservation and orders.reservedStockDocId; subsequent late wxpay webhook succeeds cleanly into manual_hold without Law2 dangling pointer
  const created = await createMpBuyerOrder(db, { buyerUserId: b1.buyerId, productId: "prod_rs_01", receiverAddrId: b1.addrId, qty: 1, mchId: "MCH_1", idempotencyKey: "timeout_late_pay", nowUtcMs: T0 + 1000 });
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, created.order._id))?.reservedStockDocId, stockId);
  const sweepRes = await sweepExpiredUnpaidOrders(db, T0 + 30 * MINUTE_MS);
  assert.equal(sweepRes.closedOrders, 1);
  assert.equal(sweepRes.releasedStockUnits, 1);
  const closedOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, created.order._id);
  assert.equal(closedOrd?.status, "closed");
  assert.equal(closedOrd?.reservedStockDocId, undefined, "sweepExpiredUnpaidOrders must clear orders.reservedStockDocId on close");
  const stockAfterClose = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert.deepEqual([stockAfterClose?.availableQty, stockAfterClose?.reservedQty], [1, 0]);

  const latePay = await handleWxPaySuccessWebhook(db, { orderId: created.order._id, wxTransactionId: "WX_LATE_RS_1", nowUtcMs: T0 + 31 * MINUTE_MS });
  assert.equal(latePay.manualHoldReason, "late_pay_after_close");
  const paidLateOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, created.order._id);
  assert.equal(paidLateOrd?.status, "paid");
  assert.equal(paidLateOrd?.reservedStockDocId, undefined);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(latePay.packageId)))?.status, "manual_hold");

  // 3) Pre-dispatch buyer refund releases paid reservation and clears both order and package reservedStockDocId
  const created2 = await createMpBuyerOrder(db, { buyerUserId: b1.buyerId, productId: "prod_rs_01", receiverAddrId: b1.addrId, qty: 1, mchId: "MCH_1", idempotencyKey: "cancel_pre_disp", nowUtcMs: T0 + 32 * MINUTE_MS });
  const paid2 = await handleWxPaySuccessWebhook(db, { orderId: created2.order._id, wxTransactionId: "WX_CANCEL_RS_2", nowUtcMs: T0 + 33 * MINUTE_MS });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(paid2.packageId)))?.reservedStockDocId, stockId);
  await requestMpBuyerRefund(db, { orderId: created2.order._id, buyerUserId: b1.buyerId, reason: "拍错了", nowUtcMs: T0 + 34 * MINUTE_MS });
  const stockAfterRefund = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  const pkgAfterRefund = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(paid2.packageId));
  const ordAfterRefund = await db.get<OrderDoc>(COLLECTIONS.ORDERS, created2.order._id);
  assert.deepEqual([stockAfterRefund?.availableQty, stockAfterRefund?.reservedQty, stockAfterRefund?.reservations.length], [1, 0, 0]);
  assert.equal(pkgAfterRefund?.reservedStockDocId, undefined);
  assert.equal(ordAfterRefund?.reservedStockDocId, undefined);
});

test("PR-10a.3: duplicate release never inflates stock, no-reservation returns 0 safely, and cross-order release/consume is rejected", async () => {
  const db = new AtomicityGuardedDb();
  const w = mkWeaver("usr_pr10a_w3", { weaverNo: "ZJ26203", pool: "mp" });
  const stockId = weaverStockId(w._id, "TZ-SASA-01");
  const ordA = mkOrder("ord_pr10a_a", { status: "paid", reservedStockDocId: stockId });
  const ordB = mkOrder("ord_pr10a_b", { status: "paid" });
  const pkgA = mkPkg("pkg_pr10a_a", { orderIds: [ordA._id], status: "offered", assignedWeaverId: w._id, isReadyStockReuse: true, reservedStockDocId: stockId });
  const pkgB = mkPkg("pkg_pr10a_b", { orderIds: [ordB._id], status: "offered", assignedWeaverId: w._id, isReadyStockReuse: true, reservedStockDocId: stockId });

  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.USERS, w);
    await db.insert(COLLECTIONS.ORDERS, ordA);
    await db.insert(COLLECTIONS.ORDERS, ordB);
    await db.insert(COLLECTIONS.ORDER_PACKAGES, pkgA);
    await db.insert(COLLECTIONS.ORDER_PACKAGES, pkgB);
    await db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-01", { availableQty: 1 }));
    await reserveReadyStock(db, { weaverId: w._id, skuCode: asSkuCode("TZ-SASA-01"), orderId: ordA._id, qty: 1, nowUtcMs: T0 });
    await commitPaidStockReservationStrict(db, { orderId: ordA._id, packageId: pkgA._id, stockDocId: stockId, qty: 1, nowUtcMs: T0 });
  });

  // 1) Cross-order release attempts (by ordB, by pkgB, and even spoofed ordB + pkgA) MUST be rejected (0 released, ordA untouched)
  assert.equal(await releaseStockReservationForOrderOrPackage(db, { orderIds: [ordB._id], nowUtcMs: T0 + 100 }), 0);
  assert.equal(await releaseStockReservationForOrderOrPackage(db, { orderIds: [ordB._id], packageId: pkgB._id, nowUtcMs: T0 + 100 }), 0);
  assert.equal(await releaseStockReservationForOrderOrPackage(db, { orderIds: [ordB._id], packageId: pkgA._id, nowUtcMs: T0 + 100 }), 0);
  assert.equal((await db.transaction((tx) => releasePackageStockReservationsTx(tx, pkgB, T0 + 100))).releasedUnits, 0);
  assert.equal((await db.transaction((tx) => releaseReservationsByDocIdsTx(tx, [stockId], (r) => r.orderId === ordB._id, T0 + 100))).releasedUnits, 0);
  // Cross-order consume with spoofed ordB + pkgA MUST NOT steal ordA's reservation
  assert.equal((await consumeReadyStockForAcceptedOffer(db, { weaverId: w._id, skuCode: "TZ-SASA-01", qty: 1, orderIds: [ordB._id], packageId: pkgA._id, nowUtcMs: T0 + 100 })).consumed, false);

  const stockStillHeld = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert.deepEqual([stockStillHeld?.availableQty, stockStillHeld?.reservedQty, stockStillHeld?.reservations.length], [0, 1, 1]);
  assert.equal(stockStillHeld?.reservations[0]?.orderId, ordA._id);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordA._id))?.reservedStockDocId, stockId);

  // 2) Legitimate release succeeds once; duplicate release never inflates availableQty
  assert.equal(await releaseStockReservationForOrderOrPackage(db, { orderIds: [ordA._id], packageId: pkgA._id, nowUtcMs: T0 + 200 }), 1);
  assert.equal(await releaseStockReservationForOrderOrPackage(db, { orderIds: [ordA._id], packageId: pkgA._id, nowUtcMs: T0 + 300 }), 0);
  assert.equal((await db.transaction((tx) => releasePackageStockReservationsTx(tx, pkgA, T0 + 400))).releasedUnits, 0);
  const stockAfterRelease = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  assert.deepEqual([stockAfterRelease?.availableQty, stockAfterRelease?.reservedQty, stockAfterRelease?.reservations.length], [1, 0, 0]);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordA._id))?.reservedStockDocId, undefined);

  // 3) No-reservation / empty-id / missing-doc safe no-op return
  assert.equal(await releaseStockReservationForOrderOrPackage(db, { orderIds: [], nowUtcMs: T0 + 500 }), 0);
  assert.equal(await releaseStockReservationForOrderOrPackage(db, { orderIds: [asOrderId("ord_never_existed")], nowUtcMs: T0 + 500 }), 0);
  assert.deepEqual(await db.transaction((tx) => releaseReservationsByDocIdsTx(tx, [], () => true, T0 + 500)), { releasedUnits: 0, touchedDocs: 0 });
  assert.deepEqual(await db.transaction((tx) => releaseReservationsByDocIdsTx(tx, [weaverStockId("usr_missing", "TZ-SASA-01")], (r) => r.orderId === ordA._id, T0 + 500)), { releasedUnits: 0, touchedDocs: 0 });
});

test("PR-10a.4: consolidated exit-clear & premade-stock entries maintain active-item invariant across exit and re-upsert", async () => {
  const db = new AtomicityGuardedDb();
  const baseProf = {
    userId: asUserId("usr_pr10a_exit_reup"),
    phone: "13820009988",
    realName: "林测试",
    weaverNo: "ZJ26209",
    pool: "mp" as const,
    sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路 9 号" },
  };
  await upsertWeaverProfileService(db, { ...baseProf, stockBySku: { "TZ-SASA-01": 2 } }, { now: T0 });
  const sid = weaverStockId(baseProf.userId, "TZ-SASA-01");
  assert.equal((await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, sid))?.availableQty, 2);

  // Exit clears available stock via clearWeaverAvailableStockOnExitTx (marks items clearedAt)
  await requestWeaverExit(db, { weaverId: baseProf.userId, nowUtcMs: T0 + 1000 });
  const cleared = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, sid);
  assert.equal(cleared?.availableQty, 0);
  assert.equal(cleared?.items.every((it) => Boolean(it.clearedAt)), true);

  // Re-upserting premade stock after exit preserves cleared history AND satisfies availableQty + reservedQty === active items
  await upsertWeaverProfileService(db, { ...baseProf, stockBySku: { "TZ-SASA-01": 3 } }, { now: T0 + 2000 });
  const restored = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, sid);
  assert.equal(restored?.availableQty, 3);
  assert.equal(restored?.items.filter((it) => !it.clearedAt).length, 3);
  assert.equal(restored?.items.filter((it) => Boolean(it.clearedAt)).length, 2);
});

test("BP14-D6.1 (W13): dispatchPoolTick manual_hold paths release stock atomically in tx and never clear pointers on failure", async () => {
  const baseDb = new InMemoryDb();
  const w = mkWeaver("usr_w_d6_w13");
  const stockId = weaverStockId(w._id, "TZ-SASA-01");
  const ordExhaust = mkOrder("ord_d6_exh", { status: "paid", reservedStockDocId: stockId });
  const pkgExhaust = mkPkg("pkg_d6_exh", {
    orderIds: [ordExhaust._id],
    status: "waiting_dispatch",
    attemptCount: 5,
    isReadyStockReuse: true,
    reservedStockDocId: stockId,
    dispatchableAt: T0 - 1000,
  });
  await baseDb.seedBatch(async () => {
    await baseDb.put(COLLECTIONS.USERS, w);
    await seedDoc(baseDb, COLLECTIONS.ORDERS, ordExhaust);
    await seedDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, pkgExhaust);
    await seedDoc(baseDb, COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-01", {
      availableQty: 0,
      reservedQty: 1,
      reservations: [
        { orderId: ordExhaust._id, packageId: pkgExhaust._id, qty: 1, expireAt: T0 + DAY_MS, paid: true },
      ],
      items: [
        { sourceType: "cancelled_order", createdAt: T0 - DAY_MS },
      ],
    }));
  });

  let failStockUpdates = true;
  const wrappedDb: InMemoryDb = Object.create(baseDb);
  wrappedDb.transaction = async <T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> =>
    baseDb.transaction(async (rawTx) => {
      const txProxy: TxDbAdapter = Object.create(rawTx);
      txProxy.atomicUpdate = async (col, id, guard, mutate) => {
          if (failStockUpdates && col === COLLECTIONS.WEAVER_STOCK) throw new Error("STOCK_WRITE_FAILED");
          return rawTx.atomicUpdate(col, id, guard, mutate);
      };
      return fn(txProxy);
    });
  wrappedDb.atomicUpdate = async (col, id, guard, mutate) => {
    if (failStockUpdates && col === COLLECTIONS.WEAVER_STOCK) throw new Error("STOCK_WRITE_FAILED");
    return baseDb.atomicUpdate(col, id, guard, mutate);
  };

  await dispatchPoolTick(wrappedDb, { nowUtcMs: T0, maxDispatchAttempts: 5 });
  const exhAfterFail = await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgExhaust._id);
  assert.equal(exhAfterFail?.status, "manual_hold");
  assert.equal(exhAfterFail?.reservedStockDocId, stockId, "failed stock release must not wipe reservedStockDocId");
  assert.equal(exhAfterFail?.isReadyStockReuse, true, "failed stock release must not wipe isReadyStockReuse");
  assert.equal((await baseDb.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId))?.reservedQty, 1);

  // Success path: both transition and stock release execute in one transaction (exhausted + holdPlans)
  const stockId2 = weaverStockId(w._id, "TZ-SASA-02");
  const pkgPlan = mkPkg("pkg_d6_plan", {
    orderIds: [asOrderId("ord_d6_plan")],
    buyerUserId: w._id,
    status: "waiting_dispatch",
    totalMin: 0,
    isReadyStockReuse: false,
    reservedStockDocId: stockId2,
    dispatchableAt: T0 - 1000,
    itemsSnapshot: [{ ...pkgExhaust.itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-02"), qty: 1 }],
  });
  await baseDb.seedBatch(async () => {
    await seedDoc(baseDb, COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-02", {
      availableQty: 0,
      reservedQty: 1,
      reservations: [{ orderId: asOrderId("ord_d6_plan"), packageId: pkgPlan._id, qty: 1, expireAt: T0 + DAY_MS, paid: true }],
      items: [{ sourceType: "cancelled_order", createdAt: T0 - DAY_MS }],
    }));
    await seedDoc(baseDb, COLLECTIONS.ORDERS, mkOrder("ord_d6_plan", { status: "paid", reservedStockDocId: stockId2 }));
    await seedDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, pkgPlan);
    await patchDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, pkgExhaust._id, { status: "waiting_dispatch", preHoldStatus: undefined, pendingRiskHoldReason: undefined });
  });
  failStockUpdates = false;
  await dispatchPoolTick(wrappedDb, { nowUtcMs: T0 + 1000, maxDispatchAttempts: 5 });
  const stockFinal = await baseDb.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId);
  const stockFinal2 = await baseDb.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId2);
  assert.deepEqual([stockFinal?.reservedQty, stockFinal?.availableQty, stockFinal?.reservations.length], [0, 1, 0]);
  assert.deepEqual([stockFinal2?.reservedQty, stockFinal2?.availableQty, stockFinal2?.reservations.length], [0, 1, 0]);
  assert.equal((await baseDb.get<OrderDoc>(COLLECTIONS.ORDERS, ordExhaust._id))?.reservedStockDocId, undefined);
  assert.equal((await baseDb.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_d6_plan")))?.reservedStockDocId, undefined);
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgPlan._id))?.status, "manual_hold");
});

test("BP14-D6.2 (W10 & W18d): requestWeaverExit reclaims expired exiting lease and keeps deposit refund atomic with funnel", async () => {
  const db = new InMemoryDb();
  const wId = asUserId("usr_w_d6_exit");
  await db.put(COLLECTIONS.USERS, mkWeaver(wId, { exitStatus: "exiting", acceptingOrders: false, updatedAt: T0 - 10 * MINUTE_MS }));
  await seedDoc(db, COLLECTIONS.RECRUIT_FUNNEL, {
    _id: recruitFunnelId(wId), userId: wId, stage: "approved", regionCheckPassed: true,
    quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1,
    depositStatus: "paid", version: 1, updatedAt: T0 - DAY_MS,
  });
  await recordWeaverDeposit(db, wId, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, T0 - DAY_MS);

  // Within TTL (fresh exiting lease) -> still rejects with CAS_CONFLICT
  await assert.rejects(
    () => requestWeaverExit(db, { weaverId: wId, nowUtcMs: T0 - 6 * MINUTE_MS }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT,
  );

  // Precondition failure before phase1 leaves state unchanged
  const blockPkg = mkPkg("pkg_d6_blk", { assignedWeaverId: wId, status: "making" });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, blockPkg);
  await assert.rejects(() => requestWeaverExit(db, { weaverId: wId, nowUtcMs: T0 }), /在途/);
  const afterBlock = await db.get<UserDoc>(COLLECTIONS.USERS, wId);
  assert.equal(afterBlock?.exitStatus, "exiting");

  await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, blockPkg._id, { status: "cancelled_full" });

  // Simulate crash on RECRUIT_FUNNEL update during refundLegacyPilotDeposit (no depPay doc)
  let crashFunnelOnce = true;
  const flakyFunnelDb: InMemoryDb = Object.create(db);
  flakyFunnelDb.transaction = async <T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> =>
    db.transaction(async (rawTx) => {
      const txProxy: TxDbAdapter = Object.create(rawTx);
      txProxy.atomicUpdate = async (col, id, guard, mutate) => {
          if (crashFunnelOnce && col === COLLECTIONS.RECRUIT_FUNNEL && String(id) === recruitFunnelId(wId)) {
            const cur = await rawTx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(wId));
            if (cur?.depositStatus === "paid" && (await rawTx.get<UserDoc>(COLLECTIONS.USERS, wId))?.exitStatus === "exited") {
              crashFunnelOnce = false;
              throw new Error("CRASH_ON_FUNNEL");
            }
          }
          return rawTx.atomicUpdate(col, id, guard, mutate);
      };
      return fn(txProxy);
    });

  await assert.rejects(() => requestWeaverExit(flakyFunnelDb, { weaverId: wId, nowUtcMs: T0 }), /CRASH_ON_FUNNEL/);
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))?.depositFen, WEAVER_DEPOSIT_FEN, "deposit refund must roll back when funnel patch fails");
  assert.equal(await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyDepositOut(wId, 1)), null, "deposit_out ledger entry must roll back");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(wId)))?.depositStatus, "paid");

  // Retry converges: refunds deposit AND marks funnel depositStatus='refunded'
  const retry = await requestWeaverExit(db, { weaverId: wId, nowUtcMs: T0 + 1000 });
  assert.equal(retry.refundedFen, WEAVER_DEPOSIT_FEN);
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))?.depositFen, ZERO_FEN);
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(wId)))?.depositStatus, "refunded");
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, wId))?.exitStatus, "exited");
});

test("BP14-D6.3 (W19): recordBagStickerReplenishment takes over stale inFlight lease with deterministic sticker IDs", async () => {
  const db = new InMemoryDb();
  const wId = asUserId("usr_w_d6_bag");
  await db.put(COLLECTIONS.USERS, mkWeaver(wId, { weaverNo: "ZJ26601" }));
  const idemKey = "idem_d6_stuck";
  const idemDocId = `bag_sticker_replenish:idem:${idemKey}`;
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: idemDocId, kind: "bag_sticker_replenish_idem",
    value: { weaverId: wId, mode: "solo", qty: 4, inFlight: true },
    updatedBy: "adm_1", updatedAt: T0,
  });

  // Active lease (< 5 min) rejects duplicate
  await assert.rejects(
    () => recordBagStickerReplenishment(db, { weaverId: wId, mode: "solo", qty: 4, idempotencyKey: idemKey, operatorId: "adm_1", nowUtcMs: T0 + 60_000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );

  // Simulate partial crash: 2 of 4 stickers inserted before failing on the 3rd insert
  let insertCount = 0;
  let crashMidBatch = true;
  const flakyDb: InMemoryDb = Object.create(db);
  flakyDb.insert = async (col, doc) => {
    if (crashMidBatch && col === COLLECTIONS.BAG_STICKERS) {
      insertCount++;
      if (insertCount >= 3) throw new Error("CRASH_MID_STICKER_BATCH");
    }
    return db.insert(col, doc);
  };

  await assert.rejects(
    () => recordBagStickerReplenishment(flakyDb, { weaverId: wId, mode: "solo", qty: 4, idempotencyKey: idemKey, operatorId: "adm_2", nowUtcMs: T0 + 24 * 60 * MINUTE_MS }),
    /CRASH_MID_STICKER_BATCH/,
  );
  crashMidBatch = false;
  const partialStickers = await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: wId });
  assert.equal(partialStickers.length, 2);

  // Retry converges using the exact same deterministic batchId + sticker IDs (total 4, not 6!)
  const done = await recordBagStickerReplenishment(db, { weaverId: wId, mode: "solo", qty: 4, idempotencyKey: idemKey, operatorId: "adm_2", nowUtcMs: T0 + 24 * 60 * MINUTE_MS + 1000 });
  const finalStickers = await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: wId });
  assert.equal(finalStickers.length, 4, "retry must converge to exact qty=4 deterministic stickers");
  assert.equal(done.codes.length, 4);
  assert.equal(done.remainingCountAfter, 4);
  const replay = await recordBagStickerReplenishment(db, { weaverId: wId, mode: "solo", qty: 4, idempotencyKey: idemKey, operatorId: "adm_2", nowUtcMs: T0 + 24 * 60 * MINUTE_MS + 2000 });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.batchId, done.batchId);
  assert.deepEqual(replay.codes, done.codes);
  assert.ok(await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(done.codes[0]!)));
});

test("BP14-D6.4: confirmPendingAftersaleRefundWorkflow atomically inserts realIds index + unfreezes sibling and handles split retry", async () => {
  const h = createHarness({ now: T0 });
  const snap = { ...mkPkg("t_d6_as").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 1 };
  const survId = asPackageId("pkg_d6_surv");
  const splitId = asPackageId("pkg_d6_split");
  const ord1 = mkOrder("ord_d6_s1", { channel: "douyin_online", externalOrderId: "200001_1", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
  const ord2 = mkOrder("ord_d6_s2", { channel: "douyin_online", externalOrderId: "200001_2", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, ord1],
    [COLLECTIONS.ORDERS, ord2],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(survId, {
      channel: "douyin_online", poolTarget: "live", orderIds: [ord1._id, ord2._id], externalOrderIds: ["200001_1", "200001_2"],
      itemsSnapshot: [snap, snap], status: "manual_hold", aftersaleState: "pending_review",
      orderAftersaleMap: { "200001_1": "pending_review", "200001_2": "pending_review" },
      aftersaleOrderIds: ["200001_1", "200001_2"], pendingAftersaleOrderIds: ["200001_1", "200001_2"],
      aftersaleNote: "多SKU合成子单局部退单待核对（真实退单 888888，父单 200001）",
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "200001_1"), orderId: ord1._id, packageId: survId, parentExternalOrderId: "200001", createdAt: T0 }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "200001_2"), orderId: ord2._id, packageId: survId, parentExternalOrderId: "200001", createdAt: T0 }],
  ]);

  let failUnfreezeOnce = true;
  const flakyDb: InMemoryDb = Object.create(h.db);
  flakyDb.transaction = async <T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> =>
    h.db.transaction(async (rawTx) => {
      const txProxy: TxDbAdapter = Object.create(rawTx);
      txProxy.atomicUpdate = async (col, id, guard, mutate) => {
          if (failUnfreezeOnce && col === COLLECTIONS.ORDER_PACKAGES && String(id) === survId) {
            failUnfreezeOnce = false;
            throw new Error("CRASH_ON_UNFREEZE");
          }
          return rawTx.atomicUpdate(col, id, guard, mutate);
      };
      return fn(txProxy);
    });

  const commitRefundsMock = async () => {
    const curSurv = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, survId);
    if (curSurv && curSurv.externalOrderIds.includes("200001_1")) {
      await h.db.seedBatch(async () => {
        await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(splitId, { channel: "douyin_online", poolTarget: "live", orderIds: [ord1._id], externalOrderIds: ["200001_1"], itemsSnapshot: [snap], status: "cancelled_full" }));
        await h.db.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "200001_1"), orderId: ord1._id, packageId: splitId, parentExternalOrderId: "200001", indexPurpose: "fulfillment", createdAt: T0 });
        await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, survId, {
          orderIds: [ord2._id], externalOrderIds: ["200001_2"], itemsSnapshot: [snap],
          orderAftersaleMap: { "200001_2": "pending_review" }, aftersaleOrderIds: ["200001_2"], pendingAftersaleOrderIds: ["200001_2"],
        });
      });
    }
    return { ok: true };
  };

  await assert.rejects(() => confirmPendingAftersaleRefundWorkflow(flakyDb, {
    packageId: survId, confirmedExternalOrderIds: ["200001_1"], resolvedRealRefundIds: ["888888"], now: T0 + 100, commitRefunds: commitRefundsMock,
  }), /CRASH_ON_UNFREEZE/);
  assert.equal(await h.db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "888888")), null, "realIds index must roll back when unfreeze fails");

  // Unrelated externalOrderId still rejected
  await assert.rejects(() => confirmPendingAftersaleRefundWorkflow(h.db, {
    packageId: survId, confirmedExternalOrderIds: ["UNRELATED_999"], resolvedRealRefundIds: [], now: T0 + 200, commitRefunds: commitRefundsMock,
  }), (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR);

  // Blind retry without confirmedExternalOrderIds must NOT cancel surviving healthy sibling 200001_2
  await assert.rejects(() => confirmPendingAftersaleRefundWorkflow(h.db, {
    packageId: survId, resolvedRealRefundIds: ["888888"], now: T0 + 250, commitRefunds: commitRefundsMock,
  }), (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR);

  // Retry with the same confirmedExternalOrderIds converges: inserts 888888 and unfreezes healthy sibling 200001_2
  await confirmPendingAftersaleRefundWorkflow(h.db, {
    packageId: survId, confirmedExternalOrderIds: ["200001_1"], resolvedRealRefundIds: ["888888"], now: T0 + 300, commitRefunds: commitRefundsMock,
  });
  assert.equal((await h.db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "888888")))?.packageId, splitId);
  const survAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, survId);
  assert.deepEqual([survAfter?.status, survAfter?.aftersaleState, survAfter?.externalOrderIds], ["waiting_dispatch", undefined, ["200001_2"]]);

  // Second retry is fully idempotent
  await confirmPendingAftersaleRefundWorkflow(h.db, {
    packageId: survId, confirmedExternalOrderIds: ["200001_1"], resolvedRealRefundIds: ["888888"], now: T0 + 400, commitRefunds: commitRefundsMock,
  });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, survId))?.status, "waiting_dispatch");
});

test("BP14-D6.5: interrogate hardening covers TOCTOU stock sweep, exit lease fence, bag sticker guards, and split-retry isolation", async () => {
  const db = new InMemoryDb({ enforceWorldInvariants: false });
  const w = mkWeaver("usr_w_d65", { weaverNo: "ZJ26501" });
  const sId = weaverStockId(w._id, "TZ-SASA-01"), sId2 = weaverStockId(w._id, "TZ-SASA-02");
  const ordRace = mkOrder("ord_d65_r", { status: "paid" }), ordKeep = mkOrder("ord_d65_k", { status: "paid" });
  const pkgRace = mkPkg("pkg_d65_r", { orderIds: [ordRace._id], buyerUserId: w._id, status: "waiting_dispatch", totalMin: 0, dispatchableAt: T0 - 1000, itemsSnapshot: [{ ...mkPkg("t_d65").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 1 }] });
  const pkgKeep = mkPkg("pkg_d65_k", { orderIds: [ordKeep._id], status: "waiting_dispatch", attemptCount: 5, isReadyStockReuse: true, reservedStockDocId: sId2, dispatchableAt: T0 - 1000, itemsSnapshot: [{ ...mkPkg("t_d65").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-02"), qty: 1 }] });
  await putMany(db, [[COLLECTIONS.USERS, w], [COLLECTIONS.ORDERS, ordRace], [COLLECTIONS.ORDERS, ordKeep], [COLLECTIONS.ORDER_PACKAGES, pkgRace], [COLLECTIONS.ORDER_PACKAGES, pkgKeep],
    [COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-01", { availableQty: 1, reservedQty: 0, items: [{ sourceType: "cancelled_order", createdAt: T0 - DAY_MS }] })],
    [COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-02", { availableQty: 0, reservedQty: 1, reservations: [{ orderId: asOrderId("ord_d65_other"), packageId: pkgKeep._id, qty: 1, expireAt: T0 + DAY_MS, paid: true }], items: [{ sourceType: "cancelled_order", createdAt: T0 - DAY_MS }] })],
  ]);
  assert.deepEqual(await findStockDocIdsForOrderOrPackage(db, { orderIds: [null as unknown as string, "   "], packageId: "   " }), []);
  assert.equal(await db.transaction((tx) => releaseStockReservationByIdsTx(tx, { stockDocIds: [sId], orderIds: [null as unknown as string, "  "], packageId: " ", nowUtcMs: T0 })), 0);
  let raced = false;
  const raceDb: InMemoryDb = Object.create(db);
  raceDb.transaction = async <T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> => {
    if (!raced) { raced = true; await commitPaidStockReservationStrict(db, { orderId: ordRace._id, packageId: pkgRace._id, stockDocId: sId, qty: 1, nowUtcMs: T0 }); }
    return db.transaction(fn);
  };
  await dispatchPoolTick(raceDb, { nowUtcMs: T0, maxDispatchAttempts: 5 });
  assert.equal((await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, sId))?.reservedQty, 0);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgKeep._id))?.reservedStockDocId, sId2);

  // Governance: cycle-2 deposit_out retry + stale exit lease holder rejected with CAS_CONFLICT
  const wE = mkWeaver("usr_w_d65e");
  await db.put(COLLECTIONS.USERS, wE);
  await seedDoc(db, COLLECTIONS.RECRUIT_FUNNEL, { _id: recruitFunnelId(wE._id), userId: wE._id, stage: "approved", regionCheckPassed: true, quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1, depositStatus: "paid", version: 1, updatedAt: T0 });
  await recordWeaverDeposit(db, wE._id, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, T0 - DAY_MS);
  await requestWeaverExit(db, { weaverId: wE._id, nowUtcMs: T0 });
  await recordWeaverDeposit(db, wE._id, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, T0 + 1000);
  await patchDoc(db, COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(wE._id), { depositStatus: "paid" });
  assert.equal((await requestWeaverExit(db, { weaverId: wE._id, nowUtcMs: T0 + 2000 })).refundedFen, WEAVER_DEPOSIT_FEN);
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(wE._id)))?.depositStatus, "refunded");
  assert.ok(await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyDepositOut(wE._id, 2)));
  const wL = mkWeaver("usr_w_d65l");
  await db.put(COLLECTIONS.USERS, wL);
  let releaseA!: () => void, aReady!: () => void;
  const pAReady = new Promise<void>((r) => { aReady = r; }), pAGate = new Promise<void>((r) => { releaseA = r; });
  let stallOnce = true;
  const dbA: InMemoryDb = Object.create(db);
  dbA.transaction = async <T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> => {
    if (stallOnce) { stallOnce = false; aReady(); await pAGate; }
    return db.transaction(fn);
  };
  const callA = requestWeaverExit(dbA, { weaverId: wL._id, nowUtcMs: T0 });
  await pAReady;
  await requestWeaverExit(db, { weaverId: wL._id, nowUtcMs: T0 + 6 * MINUTE_MS });
  releaseA();
  await assert.rejects(() => callA, (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.CAS_CONFLICT);

  // CatalogAdmin: invalid qty rejected before claim; legacy TTL=0 reclaimed; explicitBatchId takeover replays; weaverNo rename stable
  await assert.rejects(() => recordBagStickerReplenishment(db, { weaverId: w._id, mode: "solo", qty: 1.5, idempotencyKey: "k_bad", operatorId: "adm", nowUtcMs: T0 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  assert.equal(await db.get(COLLECTIONS.CONFIG, "bag_sticker_replenish:idem:k_bad"), null);
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "bag_sticker_replenish:idem:k_miss", kind: "bag_sticker_replenish_idem", value: { mode: "solo", qty: 2, inFlight: true, inFlightExpiresAt: 0 }, updatedBy: "adm", updatedAt: Number.NaN });
  await assert.rejects(() => recordBagStickerReplenishment(db, { weaverId: w._id, mode: "solo", qty: 2, idempotencyKey: "k_miss", operatorId: "adm", nowUtcMs: T0 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "bag_sticker_replenish:batch:EX_B1", kind: "bag_sticker_replenish_idem", value: { weaverId: w._id, mode: "solo", qty: 2, inFlight: true, inFlightBatchId: "EX_B1", inFlightExpiresAt: 0 }, updatedBy: "adm", updatedAt: Number.NaN });
  await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId("LEG-1"), code: "LEG-1", weaverId: w._id, batchId: asBagStickerBatchId("EX_B1"), status: "unused", version: 1 });
  await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId("LEG-2"), code: "LEG-2", weaverId: w._id, batchId: asBagStickerBatchId("EX_B1"), status: "unused", version: 1 });
  await assert.rejects(() => recordBagStickerReplenishment(db, { weaverId: w._id, mode: "yarn", qty: 2, batchId: "EX_B1", operatorId: "adm", nowUtcMs: T0 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);
  const repEx = await recordBagStickerReplenishment(db, { weaverId: w._id, mode: "solo", qty: 2, batchId: "EX_B1", operatorId: "adm", nowUtcMs: T0 });
  assert.deepEqual([repEx.idempotentReplay, (await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: w._id, batchId: "EX_B1" })).length], [true, 2]);
  let failAt2 = true, insN = 0;
  const flakyBag: InMemoryDb = Object.create(db);
  flakyBag.insert = async (col, doc) => { if (failAt2 && col === COLLECTIONS.BAG_STICKERS && ++insN >= 2) throw new Error("MID"); return db.insert(col, doc); };
  await assert.rejects(() => recordBagStickerReplenishment(flakyBag, { weaverId: w._id, mode: "solo", qty: 2, idempotencyKey: "k_ren", operatorId: "adm", nowUtcMs: T0 }), /MID/);
  failAt2 = false;
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w._id, () => true, (u) => ({ ...u, weaverNo: "ZJ99999" }));
  const renDone = await recordBagStickerReplenishment(db, { weaverId: w._id, mode: "solo", qty: 2, idempotencyKey: "k_ren", operatorId: "adm", nowUtcMs: T0 + 1000 });
  assert.equal((await db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: w._id, batchId: renDone.batchId })).length, 2);
  assert.ok(renDone.codes.every((c) => c.startsWith("ZJ26501-")));

  // AdminConsoleService: blank ID rejection, empty realIds unfreeze, 2-child/foreign-alias/mixed guards
  const snap = { ...mkPkg("t_d65s").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 1 };
  const sA = asPackageId("pkg_d65_sa"), sB = asPackageId("pkg_d65_sb"), oldS = asPackageId("pkg_d65_old");
  const o1 = mkOrder("ord_d65_a1", { channel: "douyin_online", externalOrderId: "400001_1", status: "refunded" });
  const o2 = mkOrder("ord_d65_a2", { channel: "douyin_online", externalOrderId: "400001_2", status: "paid" });
  const o3 = mkOrder("ord_d65_a3", { channel: "douyin_online", externalOrderId: "400001_3", status: "paid" });
  await putMany(db, [
    [COLLECTIONS.ORDERS, o1], [COLLECTIONS.ORDERS, o2], [COLLECTIONS.ORDERS, o3],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(oldS, { channel: "douyin_online", poolTarget: "live", orderIds: [o1._id], externalOrderIds: ["400001_1"], itemsSnapshot: [snap], status: "cancelled_full", aftersaleState: "resolved" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(sA, { channel: "douyin_online", poolTarget: "live", orderIds: [o2._id], externalOrderIds: ["400001_2"], itemsSnapshot: [snap], status: "manual_hold", aftersaleState: "pending_review", orderAftersaleMap: { "400001_2": "pending_review" }, aftersaleOrderIds: ["400001_2"], pendingAftersaleOrderIds: ["400001_2"], aftersaleNote: "多SKU合成子单局部退单待核对" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(sB, { channel: "douyin_online", poolTarget: "live", orderIds: [o2._id, o3._id], externalOrderIds: ["400001_2", "400001_3"], itemsSnapshot: [snap, snap], status: "manual_hold", aftersaleState: "pending_review", orderAftersaleMap: { "400001_2": "pending_review", "400001_3": "pending_review" }, aftersaleOrderIds: ["400001_2", "400001_3"], pendingAftersaleOrderIds: ["400001_2", "400001_3"], aftersaleNote: "多SKU合成子单局部退单待核对" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "400001_1"), orderId: o1._id, packageId: oldS, parentExternalOrderId: "400001", indexPurpose: "fulfillment", createdAt: T0 }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "400001_2"), orderId: o2._id, packageId: sA, parentExternalOrderId: "400001", indexPurpose: "fulfillment", createdAt: T0 }],
  ]);
  await assert.rejects(() => confirmPendingAftersaleRefundWorkflow(db, { packageId: sA, confirmedExternalOrderIds: ["   "], resolvedRealRefundIds: [], now: T0, commitRefunds: async () => ({ ok: true }) }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  await assert.rejects(() => confirmPendingAftersaleRefundWorkflow(db, { packageId: sB, confirmedExternalOrderIds: ["400001_1", "400001_2"], resolvedRealRefundIds: [], now: T0, commitRefunds: async () => ({ ok: true }) }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  await confirmPendingAftersaleRefundWorkflow(db, { packageId: sA, confirmedExternalOrderIds: ["400001_1"], resolvedRealRefundIds: [], now: T0 + 100, commitRefunds: async () => ({ ok: true }) });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, sA))?.status, "waiting_dispatch");
  await db.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "777701"), orderId: o1._id, packageId: oldS, parentExternalOrderId: "400001", indexPurpose: "fulfillment", createdAt: T0 });
  await assert.rejects(() => confirmPendingAftersaleRefundWorkflow(db, { packageId: sB, confirmedExternalOrderIds: ["400001_1"], resolvedRealRefundIds: ["888801"], now: T0 + 200, commitRefunds: async () => ({ ok: true }) }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, sB))?.status, "manual_hold");
});
