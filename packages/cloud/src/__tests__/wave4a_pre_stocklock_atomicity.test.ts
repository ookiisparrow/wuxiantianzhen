import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS,
  asOrderId,
  asPackageId,
  asUserId,
  asWeaverStockId,
  type OrderDoc,
  type ShipmentDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import { SEED, seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import { InMemoryDb, shipmentId, weaverStockId, type TxDbAdapter } from "../index.ts";
import {
  commitPaidStockReservationStrict,
  consumeReadyStockForAcceptedOffer,
  releaseExpiredReservations,
  releaseStockReservationForOrderOrPackage,
  reserveReadyStock,
} from "../kit/stockLock.ts";
import { T0, createHarness, mkOrder, mkStock, mkWeaver } from "./_helpers.ts";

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

test("T15a_pre.1: releaseExpiredReservations atomically clears reservedStockDocId on active unpaid/paid orders matching stockDocId, preserves other-stock and closed/refunded orders, and tolerates non-ord_ reservation IDs", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre_w1", { weaverNo: "ZJ26111" });
  const w2 = mkWeaver("usr_pre_w2", { weaverNo: "ZJ26112" });
  await db.insert(COLLECTIONS.USERS, w1);
  await db.insert(COLLECTIONS.USERS, w2);

  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");
  const stock2Id = weaverStockId(w2._id, "TZ-SASA-01");

  const ordUnpaid = mkOrder("ord_pre_exp_unpaid", { status: "unpaid", reservedStockDocId: stock1Id, updatedAt: T0 });
  const ordPaidExpired = mkOrder("ord_pre_exp_paid", { status: "paid", reservedStockDocId: stock1Id, updatedAt: T0 });
  const ordDifferentStock = mkOrder("ord_pre_other_stock", { status: "unpaid", reservedStockDocId: stock2Id, updatedAt: T0 });
  const ordClosed = mkOrder("ord_pre_closed", { status: "closed", reservedStockDocId: stock1Id, updatedAt: T0 - 5000 });
  const ordRefunded = mkOrder("ord_pre_refunded", { status: "refunded", reservedStockDocId: stock1Id, updatedAt: T0 - 5000 });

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
      reservedQty: 4,
      reservations: [
        { orderId: ordUnpaid._id, qty: 1, expireAt: T0 - 1000 },
        { orderId: ordPaidExpired._id, qty: 1, expireAt: T0 - 1000 },
        { orderId: ordDifferentStock._id, qty: 1, expireAt: T0 - 1000 },
        { orderId: "pkg_non_ord_expired_01", qty: 1, expireAt: T0 - 1000 },
      ],
    }),
  );

  const res = await releaseExpiredReservations(db, T0);
  assert.equal(res.releasedUnits, 4);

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
});

test("T15a_pre.2: releaseStockReservationForOrderOrPackage atomically clears reservedStockDocId on active unpaid/paid orders and ignores non-ord_ package IDs", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre2_w1", { weaverNo: "ZJ26121" });
  await db.insert(COLLECTIONS.USERS, w1);
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");

  const ordPaid = mkOrder("ord_pre2_paid", { status: "paid", reservedStockDocId: stock1Id });
  await db.insert(COLLECTIONS.ORDERS, ordPaid);
  await db.insert(
    COLLECTIONS.WEAVER_STOCK,
    mkStock(w1._id, "TZ-SASA-01", {
      availableQty: 0,
      reservedQty: 2,
      reservations: [
        { orderId: ordPaid._id, qty: 1, expireAt: T0 + 600_000, paid: true, packageId: "pkg_pre2_1" },
        { orderId: "pkg_pre2_1", qty: 1, expireAt: T0 + 600_000, packageId: "pkg_pre2_1" },
      ],
    }),
  );

  const released = await releaseStockReservationForOrderOrPackage(db, {
    orderIds: [ordPaid._id],
    packageId: "pkg_pre2_1",
    nowUtcMs: T0 + 100,
  });
  assert.equal(released, 2);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordPaid._id))?.reservedStockDocId, undefined);
});

test("T15a_pre.3: reserveReadyStock (expired-reclaim path) atomically clears reservedStockDocId on the reclaimed expired order", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre3_w1", { weaverNo: "ZJ26131" });
  await db.insert(COLLECTIONS.USERS, w1);
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");

  const ordStale = mkOrder("ord_pre3_stale", { status: "unpaid", reservedStockDocId: stock1Id });
  const ordFresh = mkOrder("ord_pre3_fresh", { status: "unpaid" });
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

  const out = await reserveReadyStock(db, {
    weaverId: w1._id,
    skuCode: "TZ-SASA-01",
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
  await db.insert(COLLECTIONS.USERS, w1);
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");

  const ordExpiredPeer = mkOrder("ord_pre4_peer", { status: "unpaid", reservedStockDocId: stock1Id });
  const ordReclaimer = mkOrder("ord_pre4_reclaimer", { status: "paid", reservedStockDocId: stock1Id });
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

  const reclaimRes = await commitPaidStockReservationStrict(db, {
    orderId: ordReclaimer._id,
    packageId: "pkg_pre4_reclaim",
    stockDocId: stock1Id,
    qty: 1,
    nowUtcMs: T0,
  });
  assert.equal(reclaimRes.status, "reclaimed");
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordExpiredPeer._id))?.reservedStockDocId, undefined);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordReclaimer._id))?.reservedStockDocId, stock1Id);

  const ordExhausted = mkOrder("ord_pre4_exhausted", { status: "paid", reservedStockDocId: stock1Id });
  await db.insert(COLLECTIONS.ORDERS, ordExhausted);
  const exhaustedRes = await commitPaidStockReservationStrict(db, {
    orderId: ordExhausted._id,
    packageId: "pkg_pre4_exhausted",
    stockDocId: stock1Id,
    qty: 1,
    nowUtcMs: T0 + 100,
  });
  assert.equal(exhaustedRes.status, "exhausted");
  assert.equal(
    (await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordExhausted._id))?.reservedStockDocId,
    undefined,
    "commitPaidStockReservationStrict exhausted path must clear stale reservedStockDocId on the active order",
  );

  const txUndefinedStockRes = await db.transaction((tx) =>
    commitPaidStockReservationStrict(tx, {
      orderId: ordExhausted._id,
      packageId: "pkg_pre4_tx_undef",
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
});

test("T15a_pre.5: consumeReadyStockForAcceptedOffer atomically clears reservedStockDocId on active paid orders whose reservation was consumed and tolerates package-ID reservations", async () => {
  const db = new AtomicityGuardedDb();
  const w1 = mkWeaver("usr_pre5_w1", { weaverNo: "ZJ26151" });
  await db.insert(COLLECTIONS.USERS, w1);
  const stock1Id = weaverStockId(w1._id, "TZ-SASA-01");

  const ordPaid = mkOrder("ord_pre5_paid", { status: "paid", reservedStockDocId: stock1Id });
  await db.insert(COLLECTIONS.ORDERS, ordPaid);
  await db.insert(
    COLLECTIONS.WEAVER_STOCK,
    mkStock(w1._id, "TZ-SASA-01", {
      availableQty: 0,
      reservedQty: 2,
      reservations: [
        { orderId: asOrderId(ordPaid._id), qty: 1, expireAt: T0 + 600_000, paid: true, packageId: "pkg_pre5_1" },
        { orderId: "pkg_pre5_1", qty: 1, expireAt: T0 + 600_000, packageId: "pkg_pre5_1" },
      ],
    }),
  );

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
