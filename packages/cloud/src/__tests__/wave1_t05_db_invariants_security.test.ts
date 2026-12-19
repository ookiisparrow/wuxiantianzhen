import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  ZERO_FEN,
  asAuditLogId,
  asFen,
  asLedgerEntryId,
  asOrderId,
  asPackageId,
  asShipmentId,
  asSkuCode,
  asUserId,
  asWeaverAccountId,
  asWeaverStockId,
  parseEntityId,
  type Fen,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import * as cloudNamespace from "../index.ts";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  atomicPatchStateDoc,
  checkWorldInvariantsSync,
  findWhereChunked,
  type AuditLogDoc,
  type DbAdapter,
  type WorldCollectionsSnapshot,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";
import { T0, mkOrder, mkPkg, mkShipment, mkWeaver } from "./_helpers.ts";

function _compileTimeDbAndIdProofs(
  memDb: InMemoryDb,
  wxDb: WxCloudDbAdapter,
  abstractDb: DbAdapter,
): void {
  const ord: OrderDoc = mkOrder("ord_ct_rt02");
  const pkgId = asPackageId("pkg_ct_rt02");
  const leId = asLedgerEntryId("le_ct_rt02");

  // @ts-expect-error RT-02: concrete InMemoryDb.put must reject state-machine collection ORDERS
  void memDb.put(COLLECTIONS.ORDERS, ord);
  // @ts-expect-error RT-02: concrete InMemoryDb.remove must reject append-only collection LEDGER_ENTRIES
  void memDb.remove(COLLECTIONS.LEDGER_ENTRIES, leId);
  // @ts-expect-error RT-02: concrete InMemoryDb.get must reject mismatched entity ID brand (PackageId on ORDERS)
  void memDb.get(COLLECTIONS.ORDERS, pkgId);
  // @ts-expect-error RT-02: concrete InMemoryDb.findWhere must reject unindexed field on ORDERS
  void memDb.findWhere(COLLECTIONS.ORDERS, { unindexedField: 1 });

  // @ts-expect-error RT-02: concrete WxCloudDbAdapter.put must reject state-machine collection ORDERS
  void wxDb.put(COLLECTIONS.ORDERS, ord);
  // @ts-expect-error RT-02: concrete WxCloudDbAdapter.remove must reject append-only collection LEDGER_ENTRIES
  void wxDb.remove(COLLECTIONS.LEDGER_ENTRIES, leId);
  // @ts-expect-error RT-02: concrete WxCloudDbAdapter.get must reject mismatched entity ID brand (PackageId on ORDERS)
  void wxDb.get(COLLECTIONS.ORDERS, pkgId);
  // @ts-expect-error RT-02: concrete WxCloudDbAdapter.findWhere must reject unindexed field on ORDERS
  void wxDb.findWhere(COLLECTIONS.ORDERS, { unindexedField: 1 });

  // @ts-expect-error RT-14: asOrderId must reject an already-branded PackageId
  asOrderId(pkgId);
  // @ts-expect-error RT-14: findWhereChunked must reject PackageId[] when querying ORDERS._id
  void findWhereChunked(abstractDb, COLLECTIONS.ORDERS, "_id", [pkgId]);
}
void _compileTimeDbAndIdProofs;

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

test("T05-RT01: mutating docs inside InMemoryDb.find, InMemoryDb.findWhere(refine), and atomicPatchStateDoc(guard=>false) never mutates stored LEDGER_ENTRIES, AUDIT_LOG, or ORDER_PACKAGES", async () => {
  const db = new InMemoryDb();
  const weaver = mkWeaver("usr_rt01_w");
  await db.insert(COLLECTIONS.USERS, weaver);

  const ledgerDoc: LedgerEntryDoc = {
    _id: asLedgerEntryId("le_rt01_1"),
    eventType: "mp_pay",
    bizId: "ord_rt01_1",
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: asFen(100), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: ZERO_FEN, creditFen: asFen(100) },
    ],
    memo: "immutable-ledger-memo",
    createdAt: T0,
  };
  await db.insert(COLLECTIONS.LEDGER_ENTRIES, ledgerDoc);

  const auditDoc: AuditLogDoc = {
    _id: asAuditLogId("al_rt01_1"),
    actorUserId: "usr_admin_rt01",
    action: "test.audit",
    summary: "immutable-audit-summary",
    createdAt: T0,
  };
  await db.insert(COLLECTIONS.AUDIT_LOG, auditDoc);

  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_rt01_1"));
  const pkgDoc: OrderPackageDoc = mkPkg("pkg_rt01_1", {
    orderIds: [asOrderId("ord_rt01_1")],
    externalOrderIds: ["DY_RT01_ORIG"],
    buyerCity: "杭州市",
    status: "making",
    assignedWeaverId: weaver._id,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkgDoc);

  const attemptMutate = (fn: () => void): void => {
    try {
      fn();
    } catch (err: unknown) {
      assert.ok(err instanceof TypeError, `Unexpected error type on frozen doc mutation: ${String(err)}`);
    }
  };

  await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (d) => {
    attemptMutate(() => {
      d.memo = "TAMPERED_VIA_FIND";
      d.lines[0]!.debitFen = asFen(999_999);
    });
    return true;
  });
  await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { bizId: "ord_rt01_1" }, (d) => {
    attemptMutate(() => {
      d.memo = "TAMPERED_VIA_FIND_WHERE";
      d.lines[0]!.debitFen = asFen(888_888);
    });
    return true;
  });

  await db.find<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, (d) => {
    attemptMutate(() => {
      d.summary = "TAMPERED_AUDIT_FIND";
    });
    return true;
  });
  await db.findWhere<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, { _id: auditDoc._id }, (d) => {
    attemptMutate(() => {
      d.summary = "TAMPERED_AUDIT_FIND_WHERE";
    });
    return true;
  });

  await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (d) => {
    attemptMutate(() => {
      d.buyerCity = "TAMPERED_PKG_FIND";
      d.externalOrderIds[0] = "TAMPERED_EXT_FIND";
    });
    return true;
  });
  await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making" }, (d) => {
    attemptMutate(() => {
      d.buyerCity = "TAMPERED_PKG_FIND_WHERE";
      d.externalOrderIds[0] = "TAMPERED_EXT_FIND_WHERE";
    });
    return true;
  });
  const patchRes = await atomicPatchStateDoc(
    db,
    COLLECTIONS.ORDER_PACKAGES,
    pkgDoc._id,
    (cur) => {
      attemptMutate(() => {
        cur.buyerCity = "TAMPERED_PKG_GUARD";
        cur.externalOrderIds[0] = "TAMPERED_EXT_GUARD";
      });
      return false;
    },
    () => ({ buyerCity: "SHOULD_NOT_APPLY" }),
  );
  assert.equal(patchRes.updated, false);

  const storedLedger = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerDoc._id);
  assert.equal(storedLedger?.memo, "immutable-ledger-memo");
  assert.equal(storedLedger?.lines[0]?.debitFen, 100);

  const storedAudit = await db.get<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, auditDoc._id);
  assert.equal(storedAudit?.summary, "immutable-audit-summary");

  const storedPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc._id);
  assert.equal(storedPkg?.buyerCity, "杭州市");
  assert.deepEqual(storedPkg?.externalOrderIds, ["DY_RT01_ORIG"]);
});

test("T05-RT02: direct atomicTransitionStateDoc cannot bypass state-machine transitions to jump confirming -> settled", async () => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_rt02_jump"));
  const pkg = mkPkg("pkg_rt02_jump", {
    orderIds: [asOrderId("ord_rt02_jump")],
    status: "confirming",
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, pkg);

  const maybeTransition = (cloudNamespace as Record<string, unknown>).atomicTransitionStateDoc;
  if (typeof maybeTransition === "function") {
    const rawFn = maybeTransition as (
      targetDb: DbAdapter,
      col: typeof COLLECTIONS.ORDER_PACKAGES,
      id: OrderPackageDoc["_id"],
      guard: (c: OrderPackageDoc) => boolean,
      mutate: (c: OrderPackageDoc) => OrderPackageDoc,
    ) => Promise<{ updated: boolean; doc: OrderPackageDoc | null }>;

    await assert.rejects(
      () =>
        rawFn(
          db,
          COLLECTIONS.ORDER_PACKAGES,
          pkg._id,
          () => true,
          (cur) => ({ ...cur, status: "settled", version: cur.version + 1 }),
        ),
      (err: unknown) => err instanceof AppError,
      "Direct atomicTransitionStateDoc must reject unprivileged or illegal confirming -> settled jump",
    );
  } else {
    assert.equal(maybeTransition, undefined);
  }

  const after = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.equal(after?.status, "confirming");
});

test("T05-RT07-world: worldInvariants detects Law3 duplicate active orderId across making packages, Law1 duplicate WeaverAccountDoc & NaN balance without replay, and Law5 unbound duplicate bagQrCode", () => {
  const sharedOrd = mkOrder("ord_dup_active");
  const law3Violations = checkWorldInvariantsSync(
    emptySnapshot({
      orders: [sharedOrd],
      packages: [
        mkPkg("pkg_dup_1", { orderIds: [sharedOrd._id], status: "making" }),
        mkPkg("pkg_dup_2", { orderIds: [sharedOrd._id], status: "making" }),
      ],
    }),
  );
  assert.ok(
    law3Violations.some((v) => v.includes("Law3") && v.includes("ord_dup_active")),
    `Expected Law3 duplicate active orderId violation, got: ${JSON.stringify(law3Violations)}`,
  );

  const dupUserId = asUserId("usr_law1_dup");
  const acc1: WeaverAccountDoc = {
    _id: asWeaverAccountId("wa_dup_1"),
    userId: dupUserId,
    yarnPoolBalanceFen: ZERO_FEN,
    payableBalanceFen: ZERO_FEN,
    depositFen: ZERO_FEN,
    version: 1,
    updatedAt: T0,
  };
  const acc2: WeaverAccountDoc = {
    _id: asWeaverAccountId("wa_dup_2"),
    userId: dupUserId,
    yarnPoolBalanceFen: ZERO_FEN,
    payableBalanceFen: ZERO_FEN,
    depositFen: ZERO_FEN,
    version: 1,
    updatedAt: T0,
  };
  const skipOptKey = ["skip", "Ledger", "Replay"].join("");
  const law1DupViolations = checkWorldInvariantsSync(
    emptySnapshot({ weaverAccounts: [acc1, acc2] }),
    { [skipOptKey]: true },
  );
  assert.ok(
    law1DupViolations.some((v) => v.includes("Law1") && v.includes("usr_law1_dup")),
    `Expected Law1 duplicate WeaverAccountDoc violation for same userId, got: ${JSON.stringify(law1DupViolations)}`,
  );

  const nanAcc: WeaverAccountDoc = {
    _id: asWeaverAccountId("wa_nan_1"),
    userId: asUserId("usr_law1_nan"),
    yarnPoolBalanceFen: Number.NaN as Fen,
    payableBalanceFen: ZERO_FEN,
    depositFen: ZERO_FEN,
    version: 1,
    updatedAt: T0,
  };
  const law1NanViolations = checkWorldInvariantsSync(
    emptySnapshot({ weaverAccounts: [nanAcc] }),
    { [skipOptKey]: true },
  );
  assert.ok(
    law1NanViolations.some((v) => v.includes("Law1") && v.includes("wa_nan_1")),
    `Expected Law1 NaN balance violation when replay skipped, got: ${JSON.stringify(law1NanViolations)}`,
  );

  const ordA = mkOrder("ord_qr_a");
  const ordB = mkOrder("ord_qr_b");
  const law5Violations = checkWorldInvariantsSync(
    emptySnapshot({
      orders: [ordA, ordB],
      packages: [
        mkPkg("pkg_qr_a", { orderIds: [ordA._id], status: "awaiting_seal", bagQrCode: "BAG-UNBOUND-99" }),
        mkPkg("pkg_qr_b", { orderIds: [ordB._id], status: "awaiting_seal", bagQrCode: "BAG-UNBOUND-99" }),
      ],
      stickers: [],
    }),
  );
  assert.ok(
    law5Violations.some((v) => v.includes("Law5") && v.includes("BAG-UNBOUND-99")),
    `Expected Law5 unbound duplicate bagQrCode violation, got: ${JSON.stringify(law5Violations)}`,
  );
});

test("T05-RT07-wxadapter: WxCloudDbAdapter.insert rejects illegal (shipped pkg, pickup_scheduled ship), both-side/zero-zero ledger lines, WeaverStock reserved-sum mismatch, and tx non-canonical ShipmentId", async () => {
  const { rawDb, seedRaw } = createRawWxDatabase();
  const wx = new WxCloudDbAdapter(rawDb);

  const shippedPkg = mkPkg("pkg_wx_shipped_1", { status: "shipped" });
  seedRaw(COLLECTIONS.ORDER_PACKAGES, shippedPkg._id, shippedPkg as unknown as Record<string, unknown>);
  await assert.rejects(
    () =>
      wx.insert(
        COLLECTIONS.SHIPMENTS,
        mkShipment("pkg_wx_shipped_1", { status: "pickup_scheduled", trackingNo: "YD_BAD_PAIR" }),
      ),
    (err: unknown) => err instanceof AppError,
    "WxCloudDbAdapter.insert must reject pickup_scheduled shipment when package is already shipped",
  );

  const bothSideLedger: LedgerEntryDoc = {
    _id: asLedgerEntryId("le_wx_both_side"),
    eventType: "adjustment",
    bizId: "ord_wx_1",
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: asFen(100), creditFen: asFen(100) },
      { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: asFen(100), creditFen: asFen(100) },
    ],
    memo: "both-side positive",
    createdAt: T0,
  };
  await assert.rejects(
    () => wx.insert(COLLECTIONS.LEDGER_ENTRIES, bothSideLedger),
    (err: unknown) => err instanceof AppError,
    "WxCloudDbAdapter.insert must reject ledger line with both debitFen > 0 and creditFen > 0",
  );

  const zeroZeroLedger: LedgerEntryDoc = {
    _id: asLedgerEntryId("le_wx_zero_zero"),
    eventType: "adjustment",
    bizId: "ord_wx_2",
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: asFen(100), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: ZERO_FEN, creditFen: asFen(100) },
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: ZERO_FEN, creditFen: ZERO_FEN },
    ],
    memo: "zero-zero line",
    createdAt: T0,
  };
  await assert.rejects(
    () => wx.insert(COLLECTIONS.LEDGER_ENTRIES, zeroZeroLedger),
    (err: unknown) => err instanceof AppError,
    "WxCloudDbAdapter.insert must reject ledger line with debitFen === 0 and creditFen === 0",
  );

  const mismatchedStock: WeaverStockDoc = {
    _id: asWeaverStockId("ws_usr_w1_TZ-SASA-01"),
    weaverId: asUserId("usr_w1"),
    skuCode: asSkuCode("TZ-SASA-01"),
    items: [],
    availableQty: 0,
    reservedQty: 2,
    oldestCreatedAt: T0,
    reservations: [
      {
        orderId: asOrderId("ord_res_1"),
        packageId: asPackageId("pkg_res_1"),
        qty: 1,
        expireAt: T0 + 60_000,
      },
    ],
    version: 1,
    updatedAt: T0,
  };
  await assert.rejects(
    () => wx.insert(COLLECTIONS.WEAVER_STOCK, mismatchedStock),
    (err: unknown) => err instanceof AppError,
    "WxCloudDbAdapter.insert must reject WeaverStockDoc whose reservedQty != sum(reservations.qty)",
  );

  await assert.rejects(
    () =>
      wx.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_tx_noncanon", { status: "ready_to_ship" }));
        const nonCanonShip: ShipmentDoc = {
          ...mkShipment("pkg_tx_noncanon", { status: "pickup_scheduled", trackingNo: "YD_NONCANON" }),
          _id: asShipmentId("ship_WRONG_ID_FOR_PKG"),
        };
        await tx.insert(COLLECTIONS.SHIPMENTS, nonCanonShip);
      }),
    (err: unknown) => err instanceof AppError,
    "WxCloudDbAdapter.transaction must reject non-canonical ShipmentId != shipmentId(packageId)",
  );
});

test("T05-RT14: parseEntityId rejects dot-segment and prototype-key identifiers", () => {
  for (const badId of [".", "..", " . ", "__proto__", "constructor", "prototype", " __proto__ "]) {
    assert.throws(
      () => parseEntityId(badId, "entityId"),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
      `Expected parseEntityId(${JSON.stringify(badId)}) to throw VALIDATION_ERROR`,
    );
  }
});
