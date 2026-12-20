import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  ZERO_FEN,
  asBagStickerId,
  asDispatchOfferId,
  asFen,
  asLedgerEntryId,
  asOrderId,
  asPackageId,
  asShipmentId,
  asSkuCode,
  asWeaverStockId,
  parseEntityId,
  type DispatchOfferDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PackageId,
  type ShipmentDoc,
  type ShipmentId,
  type SystemConfigDoc,
  type WeaverStockDoc, asBagStickerBatchId, asTrackingNo,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  atomicPatchStateDoc,
  checkWorldInvariantsSync,
  shipmentId,
  type WorldCollectionsSnapshot,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";
import {
  reconcileCancelledShipmentPickupTx,
  replaceShipmentOnResealTx,
} from "../kit/transition.ts";
import { T0, mkOrder, mkPkg, mkShipment, mkWeaver } from "./_helpers.ts";

function _compileTimeParseEntityIdBrandProof(): void {
  const pkgId: PackageId = asPackageId("pkg_w4a_f08");
  // @ts-expect-error F-08: parseEntityId<"OrderId"> must reject an already-branded PackageId
  parseEntityId<"OrderId">(pkgId);
  // @ts-expect-error F-08: contextual parseEntityId inference must not launder PackageId into OrderId
  const _launderedOrderId: OrderDoc["_id"] = parseEntityId(pkgId);
  void _launderedOrderId;
}
void _compileTimeParseEntityIdBrandProof;

function emptySnapshot(overrides: Partial<WorldCollectionsSnapshot> = {}): WorldCollectionsSnapshot {
  return {
    ledgerEntries: [],
    weaverAccounts: [],
    settlementBatches: [],
    stocks: [],
    orders: [],
    packages: [],
    externalIndices: [],
    shipments: [],
    offers: [],
    stickers: [],
    openTickets: [],
    ...overrides,
  };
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
                return Object.entries(query).every(([k, v]) => full[k] === v);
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

test("T15a.1 (F-01): WxCloudDbAdapter.atomicUpdate freezes snapshot passed to guard so atomicPatchStateDoc cannot mutate cur.status in place", async () => {
  const { rawDb, seedRaw } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);
  const weaver = mkWeaver("usr_f01_w1");
  const ord = mkOrder("ord_f01_1");
  const pkg = mkPkg("pkg_f01_1", {
    orderIds: [ord._id],
    status: "confirming",
    assignedWeaverId: weaver._id,
    version: 1,
  });
  seedRaw(COLLECTIONS.USERS, weaver._id, { ...weaver });
  seedRaw(COLLECTIONS.ORDERS, ord._id, { ...ord });
  seedRaw(COLLECTIONS.ORDER_PACKAGES, pkg._id, { ...pkg });

  await assert.rejects(
    () =>
      atomicPatchStateDoc(
        wx,
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        (cur) => {
          cur.status = "settled";
          return true;
        },
        (cur) => ({ version: cur.version + 1 }),
      ),
    (err: unknown) => err instanceof TypeError,
    "Mutating frozen guard snapshot in WxCloudDbAdapter must throw TypeError",
  );

  const stored = await wx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.equal(stored?.status, "confirming", "Package status must remain 'confirming' after rejected guard mutation");
  assert.equal(stored?.version, 1, "Package version must remain 1 after rejected guard mutation");
});

test("T15a.2 (F-03 DB/IDs): InMemoryDb and WxCloudDbAdapter reject '.', '..', '../etc/shadow', '__proto__', 'constructor', and 'prototype' across CONFIG and entity collections", async () => {
  const forbiddenIds = [".", "..", "../etc/shadow", "__proto__", "constructor", "prototype"] as const;
  const mem = new InMemoryDb();
  const { rawDb } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);

  for (const [label, db] of [
    ["InMemoryDb", mem],
    ["WxCloudDbAdapter", wx],
  ] as const) {
    for (const badId of forbiddenIds) {
      const cfgDoc: SystemConfigDoc = {
        _id: badId,
        kind: "probe",
        updatedAt: T0,
        value: { probed: 1 },
      };
      await assert.rejects(
        () => Reflect.apply(db.put, db, [COLLECTIONS.CONFIG, cfgDoc]),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
        `${label}.put(CONFIG) must reject unsafe _id "${badId}" with VALIDATION_ERROR`,
      );
      await assert.rejects(
        () => Reflect.apply(db.get, db, [COLLECTIONS.CONFIG, badId]),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
        `${label}.get(CONFIG) must reject unsafe _id "${badId}" with VALIDATION_ERROR`,
      );
      await assert.rejects(
        () => Reflect.apply(db.insert, db, [COLLECTIONS.USERS, { ...mkWeaver("usr_f03_ok"), _id: badId }]),
        (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
        `${label}.insert(USERS) must reject unsafe _id "${badId}" with VALIDATION_ERROR`,
      );
    }
  }
});

test("T15a.3 (F-06a): WxCloudDbAdapter.insert(SHIPMENTS) rejects non-canonical ShipmentId != shipmentId(packageId) and orphan shipments missing OrderPackageDoc", async () => {
  const { rawDb, seedRaw } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);
  const weaver = mkWeaver("usr_f06_w1");
  const ord = mkOrder("ord_f06_1");
  const pkg = mkPkg("pkg_f06_1", {
    orderIds: [ord._id],
    status: "ready_to_ship",
    assignedWeaverId: weaver._id,
    bagQrCode: "WXTZ-BAG-F06-1",
  });
  seedRaw(COLLECTIONS.USERS, weaver._id, { ...weaver });
  seedRaw(COLLECTIONS.ORDERS, ord._id, { ...ord });
  seedRaw(COLLECTIONS.ORDER_PACKAGES, pkg._id, { ...pkg });

  const nonCanonicalShip: ShipmentDoc = {
    ...mkShipment(pkg._id, { status: "pickup_scheduled", trackingNo: "SF1000000001" }),
    _id: asShipmentId("ship_NONCANON_F06"),
  };
  await assert.rejects(
    () => wx.insert(COLLECTIONS.SHIPMENTS, nonCanonicalShip),
    (err: unknown) =>
      err instanceof AppError &&
      (err.code === ERROR_CODES.INVALID_STATE_TRANSITION || err.code === ERROR_CODES.VALIDATION_ERROR),
    "WxCloudDbAdapter.insert(SHIPMENTS) must reject non-canonical ShipmentId != shipmentId(packageId)",
  );

  const missingPkgId = asPackageId("pkg_f06_missing");
  const orphanShip: ShipmentDoc = {
    ...mkShipment(missingPkgId, { status: "ready_to_ship" }),
    _id: shipmentId(missingPkgId),
  };
  await assert.rejects(
    () => wx.insert(COLLECTIONS.SHIPMENTS, orphanShip),
    (err: unknown) =>
      err instanceof AppError &&
      (err.code === ERROR_CODES.INVALID_STATE_TRANSITION || err.code === ERROR_CODES.NOT_FOUND),
    "WxCloudDbAdapter.insert(SHIPMENTS) must reject orphan shipment whose OrderPackageDoc does not exist",
  );
});

test("T15a.4 (F-06b): checkWorldInvariantsSync and InMemoryDb({ enforceWorldInvariants: true }) catch all 5 Law 1-5 blind spots", async () => {
  const unattributedPayable: LedgerEntryDoc = {
    _id: asLedgerEntryId("le_f06_law1"),
    eventType: "pkg_accrue",
    bizId: "pkg_f06_law1",
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(2800), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, debitFen: ZERO_FEN, creditFen: asFen(2800) },
    ],
    memo: "missing subAccountId on LIAB_WEAVER_PAYABLE",
    createdAt: T0,
  };
  assert.ok(
    checkWorldInvariantsSync(emptySnapshot({ ledgerEntries: [unattributedPayable] }), { skipLedgerReplay: false }).length > 0,
    "Law 1 must reject LIAB_WEAVER_PAYABLE ledger line missing subAccountId",
  );
  const dbLaw1 = new InMemoryDb();
  await assert.rejects(
    () => dbLaw1.insert(COLLECTIONS.LEDGER_ENTRIES, unattributedPayable),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "InMemoryDb must reject LIAB_WEAVER_PAYABLE ledger entry missing subAccountId",
  );

  const weaver = mkWeaver("usr_f06_law2");
  const ghostStock: WeaverStockDoc = {
    _id: asWeaverStockId("ws_f06_ghost"),
    weaverId: weaver._id,
    skuCode: asSkuCode("TZ-SASA-01"),
    availableQty: 1,
    reservedQty: 1,
    reservations: [{ orderId: asOrderId("ord_f06_ghost"), qty: 1, expireAt: T0 + 600_000 }],
    items: [
      { sourceType: "cancelled_order", createdAt: T0 - 2000 },
      { sourceType: "cancelled_order", createdAt: T0 - 1000 },
    ],
    oldestCreatedAt: T0 - 2000,
    version: 1,
    updatedAt: T0,
  };
  assert.ok(
    checkWorldInvariantsSync(emptySnapshot({ stocks: [ghostStock] })).length > 0,
    "Law 2 must reject WeaverStockDoc reservation referencing nonexistent orderId",
  );
  const dbLaw2a = new InMemoryDb();
  await dbLaw2a.insert(COLLECTIONS.USERS, weaver);
  await assert.rejects(
    () => dbLaw2a.insert(COLLECTIONS.WEAVER_STOCK, ghostStock),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "InMemoryDb must reject WeaverStockDoc reservation referencing nonexistent OrderDoc",
  );

  const unbackedStock: WeaverStockDoc = {
    ...ghostStock,
    _id: asWeaverStockId("ws_f06_unbacked"),
    availableQty: 1,
    reservedQty: 0,
    reservations: [],
    items: [{ sourceType: "cancelled_order", createdAt: T0 - 2000 }],
  };
  const unbackedOrder: OrderDoc = mkOrder("ord_f06_unbacked", {
    status: "paid",
    reservedStockDocId: unbackedStock._id,
  });
  assert.ok(
    checkWorldInvariantsSync(emptySnapshot({ stocks: [unbackedStock], orders: [unbackedOrder] })).length > 0,
    "Law 2 must reject active OrderDoc with reservedStockDocId lacking a matching stock reservation",
  );
  const dbLaw2b = new InMemoryDb();
  await dbLaw2b.insert(COLLECTIONS.USERS, weaver);
  await dbLaw2b.insert(COLLECTIONS.WEAVER_STOCK, unbackedStock);
  await assert.rejects(
    () => dbLaw2b.insert(COLLECTIONS.ORDERS, unbackedOrder),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "InMemoryDb must reject active OrderDoc with unbacked reservedStockDocId",
  );

  const ordDup = mkOrder("ord_f06_dup1");
  const pkgDup = mkPkg("pkg_f06_dup", {
    orderIds: [ordDup._id, ordDup._id],
    status: "waiting_dispatch",
  });
  assert.ok(
    checkWorldInvariantsSync(emptySnapshot({ orders: [ordDup], packages: [pkgDup] })).length > 0,
    "Law 3 must reject intra-package duplicate orderIds [ord1, ord1]",
  );
  const dbLaw3 = new InMemoryDb();
  await dbLaw3.insert(COLLECTIONS.ORDERS, ordDup);
  await assert.rejects(
    () => dbLaw3.insert(COLLECTIONS.ORDER_PACKAGES, pkgDup),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "InMemoryDb must reject OrderPackageDoc with duplicate intra-package orderIds",
  );

  for (const postPickupStatus of ["shipped", "signed", "settled"] as const) {
    const ord4 = mkOrder(`ord_f06_l4_${postPickupStatus}`);
    const pkg4 = mkPkg(`pkg_f06_l4_${postPickupStatus}`, {
      orderIds: [ord4._id],
      status: postPickupStatus,
      assignedWeaverId: weaver._id,
      bagQrCode: `EMG-F06L4${postPickupStatus.toUpperCase()}`,
      shippedAt: T0,
      ...(postPickupStatus !== "shipped" ? { signedAt: T0 + 1000, settleEligibleAt: T0 + 2000 } : {}),
      ...(postPickupStatus === "settled" ? { settledAt: T0 + 3000 } : {}),
    });
    assert.ok(
      checkWorldInvariantsSync(
        emptySnapshot({
          orders: [ord4],
          packages: [pkg4],
          stickers: [
            {
              _id: asBagStickerId(`stk_${postPickupStatus}`),
              code: pkg4.bagQrCode!,
              weaverId: weaver._id,
              batchId: asBagStickerBatchId("EMERGENCY_HANDWRITTEN"),
              status: "bound",
              boundPackageId: pkg4._id,
              boundAt: T0,
              version: 1,
            },
          ],
        }),
      ).length > 0,
      `Law 4 must reject post-pickup "${postPickupStatus}" package with 0 ShipmentDocs`,
    );
  }

  const ord5 = mkOrder("ord_f06_law5");
  const weaver2 = mkWeaver("usr_f06_law5_w2", { weaverNo: "ZJ26882" });
  const pkg5 = mkPkg("pkg_f06_law5", {
    orderIds: [ord5._id],
    status: "making",
    assignedWeaverId: weaver._id,
  });
  const offerAccepted: DispatchOfferDoc = {
    _id: asDispatchOfferId("off_f06_acc"),
    packageId: pkg5._id,
    attemptNo: 1,
    weaverId: weaver._id,
    matchTier: "same_region",
    status: "accepted",
    offeredAt: T0 - 2000,
    expireAt: T0 + 60_000,
    respondedAt: T0 - 1000,
    yarnAvailabilityConfirmed: true,
    version: 2,
  };
  const offerPending: DispatchOfferDoc = {
    _id: asDispatchOfferId("off_f06_pend"),
    packageId: pkg5._id,
    attemptNo: 2,
    weaverId: weaver2._id,
    matchTier: "national",
    status: "pending",
    offeredAt: T0,
    expireAt: T0 + 60_000,
    yarnAvailabilityConfirmed: false,
    version: 1,
  };
  assert.ok(
    checkWorldInvariantsSync(emptySnapshot({ orders: [ord5], packages: [pkg5], offers: [offerAccepted, offerPending] })).length > 0,
    "Law 5 must reject simultaneous pending + accepted DispatchOfferDocs on the same package",
  );
  const dbLaw5 = new InMemoryDb();
  await dbLaw5.insert(COLLECTIONS.USERS, weaver);
  await dbLaw5.insert(COLLECTIONS.USERS, weaver2);
  await dbLaw5.insert(COLLECTIONS.ORDERS, ord5);
  await dbLaw5.insert(COLLECTIONS.ORDER_PACKAGES, pkg5);
  await dbLaw5.insert(COLLECTIONS.DISPATCH_OFFERS, offerAccepted);
  await assert.rejects(
    () => dbLaw5.insert(COLLECTIONS.DISPATCH_OFFERS, offerPending),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "InMemoryDb must reject inserting a pending DispatchOfferDoc when the package already has an accepted offer",
  );
});

async function assertShipmentHelperBlocksIllegalMove(
  db: InMemoryDb,
  shipId: ShipmentId,
  expectedStatus: ShipmentDoc["status"],
  op: () => Promise<{ updated: boolean; doc: ShipmentDoc | null }>,
  label: string,
): Promise<void> {
  try {
    const res = await op();
    assert.equal(res.updated, false, `${label}: expected updated=false or thrown AppError, got updated=true`);
  } catch (err: unknown) {
    assert.ok(
      err instanceof AppError &&
        (err.code === ERROR_CODES.INVALID_STATE_TRANSITION || err.code === ERROR_CODES.FORBIDDEN),
      `${label}: expected AppError(INVALID_STATE_TRANSITION|FORBIDDEN), got ${String(err)}`,
    );
  }
  const stored = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipId);
  assert.equal(stored?.status, expectedStatus, `${label}: stored ShipmentDoc status must remain "${expectedStatus}"`);
}

test("T15a.5 (F-09): reconcileCancelledShipmentPickupTx rejects non-'cancelled' source status and replaceShipmentOnResealTx blocks awaiting_seal->signed and signed->cancelled", async () => {
  const db = new InMemoryDb({ enforceWorldInvariants: false });
  const weaver = mkWeaver("usr_f09_w1");
  const pkg1 = mkPkg("pkg_f09_1", { status: "awaiting_seal", assignedWeaverId: weaver._id });
  const shipAwaiting = mkShipment(pkg1._id, { status: "awaiting_seal", version: 1 });
  await db.insert(COLLECTIONS.USERS, weaver);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg1);
  await db.insert(COLLECTIONS.SHIPMENTS, shipAwaiting);

  await assertShipmentHelperBlocksIllegalMove(
    db,
    shipAwaiting._id,
    "awaiting_seal",
    () =>
      reconcileCancelledShipmentPickupTx(
        db,
        shipAwaiting._id,
        () => true,
        "signed",
        () => ({ trackingNo: asTrackingNo("SF_ILLEGAL_JUMP"), pickedUpAt: T0 }),
        T0 + 1000,
      ),
    "reconcileCancelledShipmentPickupTx on awaiting_seal -> signed",
  );

  await assertShipmentHelperBlocksIllegalMove(
    db,
    shipAwaiting._id,
    "awaiting_seal",
    () =>
      replaceShipmentOnResealTx(db, shipAwaiting.version, {
        ...shipAwaiting,
        status: "signed",
        trackingNo: asTrackingNo("SF_RESEAL_JUMP"),
        pickedUpAt: T0,
      }),
    "replaceShipmentOnResealTx on awaiting_seal -> signed",
  );

  const pkg2 = mkPkg("pkg_f09_2", { status: "signed", assignedWeaverId: weaver._id, shippedAt: T0, signedAt: T0 + 1000 });
  const shipSigned = mkShipment(pkg2._id, {
    status: "signed",
    trackingNo: "SF_SIGNED_01",
    pickedUpAt: T0,
    version: 3,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg2);
  await db.insert(COLLECTIONS.SHIPMENTS, shipSigned);

  await assertShipmentHelperBlocksIllegalMove(
    db,
    shipSigned._id,
    "signed",
    () =>
      replaceShipmentOnResealTx(db, shipSigned.version, {
        ...shipSigned,
        status: "cancelled",
      }),
    "replaceShipmentOnResealTx on signed -> cancelled",
  );
});
