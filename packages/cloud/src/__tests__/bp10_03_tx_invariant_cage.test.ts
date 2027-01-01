import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  ZERO_FEN,
  asBagStickerBatchId,
  asBagStickerId,
  asDispatchOfferId,
  asExternalOrderIndexId,
  asFen,
  asLedgerEntryId,
  asOrderId,
  asPackageId,
  asRefundId,
  asSettlementBatchId,
  asShipmentId,
  asSkuCode,
  asUserId,
  asWeaverAccountId,
  asWeaverStockId,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type ExternalOrderIndexDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type SettlementBatchDoc,
  type ShipmentDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  WxCloudDbAdapter,
  atomicPatchStateDoc,
  type BaseDoc,
  type TcbCloudCollection,
  type TcbCloudDatabase,
} from "../index.ts";
import { bagStickerId } from "../kit/ids.ts";
import { assertTxCommitInvariants } from "../kit/txInvariantCage.ts";
import { detachOrCancelPreDispatchResaleOrderTx } from "../kit/orderLifecycle.ts";
import { acceptPackageDispatchOfferTx, mustTransitionDoc, transitionOrderStatus } from "../kit/transition.ts";
import { T0, mkOffer, mkOrder, mkPkg, mkShipment, mkSnap, mkSticker } from "./_helpers.ts";

interface MockTcbHarness {
  rawDb: TcbCloudDatabase;
  adapter: WxCloudDbAdapter;
  seed(col: string, doc: BaseDoc): void;
  snapshot(): Map<string, Map<string, Record<string, unknown>>>;
  resetReadCount(): void;
  getReadCount(): number;
}

function createRollbackTcbHarness(): MockTcbHarness {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  let readCount = 0;

  const ensureCol = (name: string): Map<string, Record<string, unknown>> => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };

  const cloneStore = (): Map<string, Map<string, Record<string, unknown>>> => {
    const copy = new Map<string, Map<string, Record<string, unknown>>>();
    for (const [col, bucket] of store) {
      const bc = new Map<string, Record<string, unknown>>();
      for (const [id, doc] of bucket) bc.set(id, structuredClone(doc));
      copy.set(col, bc);
    }
    return copy;
  };

  const restoreStore = (snap: Map<string, Map<string, Record<string, unknown>>>): void => {
    store.clear();
    for (const [col, bucket] of snap) store.set(col, bucket);
  };

  const makeCollection = (name: string): TcbCloudCollection => ({
    doc: (id: string) => ({
      get: async () => {
        readCount++;
        const doc = ensureCol(name).get(id);
        return doc ? { data: [structuredClone({ ...doc, _id: id })] } : { data: [] };
      },
      set: async (arg: Record<string, unknown>) => {
        const copy = structuredClone(arg);
        delete copy._id;
        ensureCol(name).set(id, copy);
        return { updated: 1 };
      },
      remove: async () => {
        const removed = ensureCol(name).delete(id) ? 1 : 0;
        return { deleted: removed };
      },
    }),
    add: async (arg: Record<string, unknown>) => {
      const id = String(arg._id ?? "");
      const col = ensureCol(name);
      if (col.has(id)) {
        throw Object.assign(new Error(`duplicate key value violates unique constraint (23505) id=${id}`), { code: "23505" });
      }
      const copy = structuredClone(arg);
      delete copy._id;
      col.set(id, copy);
      return { id };
    },
    where: () => {
      throw new Error("TX_QUERY_FORBIDDEN: where() must not be called inside a transaction");
    },
  });

  const rawDb: TcbCloudDatabase = {
    collection: (name: string) => makeCollection(name),
    runTransaction: async <T>(fn: (tx: TcbCloudDatabase) => Promise<T>): Promise<T> => {
      const backup = cloneStore();
      try {
        return await fn(rawDb);
      } catch (err) {
        restoreStore(backup);
        throw err;
      }
    },
  };

  return {
    rawDb,
    adapter: new WxCloudDbAdapter(rawDb, false, "tcb"),
    seed: (col, doc) => {
      const copy = structuredClone(doc as unknown as Record<string, unknown>);
      delete copy._id;
      ensureCol(col).set(doc._id, copy);
    },
    snapshot: () => cloneStore(),
    resetReadCount: () => {
      readCount = 0;
    },
    getReadCount: () => readCount,
  };
}

function mkAcc(userId: string, o: Partial<WeaverAccountDoc> = {}): WeaverAccountDoc {
  return {
    _id: asWeaverAccountId(`acc_${userId}`),
    userId: asUserId(userId),
    yarnPoolBalanceFen: ZERO_FEN,
    payableBalanceFen: ZERO_FEN,
    depositFen: ZERO_FEN,
    prepaidYarnBalanceFen: ZERO_FEN,
    version: 1,
    updatedAt: T0,
    ...o,
  };
}

function mkCraftAccrueEntry(id: string, weaverId: string, fen: number): LedgerEntryDoc {
  return {
    _id: asLedgerEntryId(id),
    eventType: "pkg_accrue",
    bizId: "pkg_acc",
    payeeId: weaverId,
    subAccountIds: [weaverId],
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(fen), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: asFen(fen) },
    ],
    memo: "craft accrue",
    createdAt: T0,
  };
}

function mkStock(weaverId: string, skuCode: string, o: Partial<WeaverStockDoc> = {}): WeaverStockDoc {
  return {
    _id: asWeaverStockId(`stock_${weaverId}_${skuCode}`),
    weaverId: asUserId(weaverId),
    skuCode: asSkuCode(skuCode),
    availableQty: 1,
    reservedQty: 0,
    reservations: [],
    items: [{ sourceType: "premade_quota", createdAt: T0 }],
    oldestCreatedAt: T0,
    version: 1,
    updatedAt: T0,
    ...o,
  };
}

async function assertTrippedZeroDirtyWrites(h: MockTcbHarness, fn: () => Promise<unknown>, label: string): Promise<void> {
  const before = h.snapshot();
  await assert.rejects(
    fn,
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVARIANT_CAGE_TRIPPED,
    `${label}: expected AppError(INVARIANT_CAGE_TRIPPED)`,
  );
  assert.deepEqual(h.snapshot(), before, `${label}: underlying TCB store must have 0 dirty writes`);
}

test("BP10-03 Law1: catches ledger without balance delta, balance without ledger, bare outside-tx writes, duplicate batch packageIds, and mismatched settledBatchId", async () => {
  const h = createRollbackTcbHarness();
  const w1 = asUserId("usr_w_cage1");
  h.seed(COLLECTIONS.WEAVER_ACCOUNTS, mkAcc(w1, { payableBalanceFen: asFen(1000) }));

  // Fault 1: write balanced ledger entry without updating weaver account
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.LEDGER_ENTRIES, mkCraftAccrueEntry("accrue:pkg_leak_1", w1, 2800));
      }),
    "Law1 write ledger without updating balance",
  );

  // Fault 2: update weaver account balance without writing ledger entry
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.atomicUpdate(
          COLLECTIONS.WEAVER_ACCOUNTS,
          asWeaverAccountId(`acc_${w1}`),
          () => true,
          (cur) => ({ ...cur, payableBalanceFen: asFen(3800), version: cur.version + 1 }),
        );
      }),
    "Law1 update balance without ledger entry",
  );

  // Fault 3: bare write to ledgerEntries / weaverAccounts outside tx
  await assertTrippedZeroDirtyWrites(
    h,
    () => h.adapter.insert(COLLECTIONS.LEDGER_ENTRIES, mkCraftAccrueEntry("accrue:bare_1", w1, 500)),
    "Law1 bare insert LEDGER_ENTRIES outside tx",
  );
  await assertTrippedZeroDirtyWrites(
    h,
    () => h.adapter.put(COLLECTIONS.WEAVER_ACCOUNTS, mkAcc(w1, { payableBalanceFen: asFen(9999) })),
    "Law1 bare put WEAVER_ACCOUNTS outside tx",
  );

  // Fault 4: SettlementBatchDoc duplicate packageIds inside same batch
  const dupPkgId = asPackageId("pkg_batch_dup");
  const dupBatch: SettlementBatchDoc = {
    _id: asSettlementBatchId("batch_dup_1"),
    batchDate: "20261228",
    payeeCount: 1,
    totalAmountFen: asFen(2800),
    status: "exported",
    createdAt: T0,
    items: [
      { weaverId: w1, realName: "林芳", bankCard: "****1234", amountFen: asFen(2800), packageIds: [dupPkgId, dupPkgId], status: "pending" },
    ],
  };
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.SETTLEMENT_BATCHES, dupBatch);
      }),
    "Law1 duplicate packageId in settlement batch",
  );

  // Fault 5: OrderPackageDoc settledBatchId references batch missing this package
  const otherBatch: SettlementBatchDoc = {
    _id: asSettlementBatchId("batch_other_1"),
    batchDate: "20261228",
    payeeCount: 1,
    totalAmountFen: asFen(2800),
    status: "confirming",
    createdAt: T0,
    items: [
      { weaverId: w1, realName: "林芳", bankCard: "****1234", amountFen: asFen(2800), packageIds: [asPackageId("pkg_in_batch")], status: "pending" },
    ],
  };
  const pkgBadBatch = mkPkg("pkg_not_in_batch", { status: "settled_ready", assignedWeaverId: w1 });
  h.seed(COLLECTIONS.SETTLEMENT_BATCHES, otherBatch);
  h.seed(COLLECTIONS.ORDER_PACKAGES, pkgBadBatch);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          pkgBadBatch._id,
          () => true,
          (cur) => ({ settledBatchId: otherBatch._id, version: cur.version + 1 }),
        );
      }),
    "Law1 package settledBatchId missing from batch items",
  );
});

test("BP10-03 Law2: catches terminal order leaving leaked stock reservation and mismatched stock totals", async () => {
  const h = createRollbackTcbHarness();
  const ord = mkOrder("ord_leak_stock", {
    status: "unpaid",
    reservedStockDocId: asWeaverStockId("stock_usr_w2_TZ-SASA-01"),
  });
  const stock = mkStock("usr_w2", "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: ord._id, qty: 1, expireAt: T0 + 60_000 }],
    items: [{ sourceType: "premade_quota", createdAt: T0 }],
  });
  h.seed(COLLECTIONS.ORDERS, ord);
  h.seed(COLLECTIONS.WEAVER_STOCK, stock);

  // Fault 6: close order without releasing stock reservation (never even touches stock doc in tx)
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await transitionOrderStatus(
          tx,
          ord._id,
          "closed",
          () => true,
          () => ({ reservedStockDocId: undefined }),
          T0 + 1000,
        );
      }),
    "Law2 close order leaking stock reservation",
  );

  // Direct pure-cage check for corrupted stock totals
  const badStock: WeaverStockDoc = { ...stock, availableQty: 2 };
  assert.throws(
    () =>
      assertTxCommitInvariants({
        preDocs: new Map(),
        postDocs: new Map([[COLLECTIONS.WEAVER_STOCK, new Map([[badStock._id, badStock]])]]),
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVARIANT_CAGE_TRIPPED,
    "Law2 direct cage rejects availableQty + reservedQty != active items",
  );
});

test("BP10-03 Law3: catches split package dropping order/items, mutating split totals, and dangling ExternalOrderIndex", async () => {
  const h = createRollbackTcbHarness();
  const ord1 = mkOrder("ord_sp_1", { channel: "douyin_online", externalOrderId: "DY_SP_1", qty: 1 });
  const ord2 = mkOrder("ord_sp_2", { channel: "douyin_online", externalOrderId: "DY_SP_2", qty: 1 });
  const parentPkg = mkPkg("pkg_sp_parent", {
    channel: "douyin_online",
    orderIds: [ord1._id, ord2._id],
    externalOrderIds: ["DY_SP_1", "DY_SP_2"],
    itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 }), mkSnap({ qty: 1, standardMin: 90 })],
    totalMin: 180,
    status: "waiting_dispatch",
  });
  h.seed(COLLECTIONS.ORDERS, ord1);
  h.seed(COLLECTIONS.ORDERS, ord2);
  h.seed(COLLECTIONS.ORDER_PACKAGES, parentPkg);

  // Fault 7: split drops ord2 without creating child package or terminating ord2
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          parentPkg._id,
          () => true,
          (cur) => ({
            orderIds: [ord1._id],
            externalOrderIds: ["DY_SP_1"],
            itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 })],
            totalMin: 90,
            version: cur.version + 1,
          }),
        );
      }),
    "Law3 split drops order without child package",
  );

  // Fault 8: split creates child package but drops totalMin (180 -> 90 + 60)
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          parentPkg._id,
          () => true,
          (cur) => ({
            orderIds: [ord1._id],
            externalOrderIds: ["DY_SP_1"],
            itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 })],
            totalMin: 90,
            version: cur.version + 1,
          }),
        );
        await tx.insert(
          COLLECTIONS.ORDER_PACKAGES,
          mkPkg("pkg_sp_child_bad", {
            channel: "douyin_online",
            orderIds: [ord2._id],
            externalOrderIds: ["DY_SP_2"],
            itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 })],
            totalMin: 60,
            status: "cancelled_full",
          }),
        );
      }),
    "Law3 split mutates totalMin",
  );

  // Fault 9: ExternalOrderIndex points to non-existent package
  const badIdx: ExternalOrderIndexDoc = {
    _id: asExternalOrderIndexId("douyin_online:DY_GHOST"),
    orderId: ord1._id,
    packageId: asPackageId("pkg_does_not_exist"),
    indexPurpose: "fulfillment",
    createdAt: T0,
  };
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, badIdx);
      }),
    "Law3 dangling externalOrderIndex",
  );
});

test("BP10-03 Law4 & Law5: catches orphan shipment, illegal pkg/ship pair, offer mismatch, and one-way bag sticker bind", async () => {
  const h = createRollbackTcbHarness();
  const w1 = asUserId("usr_w_l5");

  // Fault 10: orphan shipment inside tx
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_orphan_tx", { status: "ready_to_ship" }));
      }),
    "Law4 orphan shipment in tx",
  );

  // Fault 11: illegal (making pkg, in_transit ship)
  const makingPkg = mkPkg("pkg_l4_pair", { status: "making", assignedWeaverId: w1 });
  h.seed(COLLECTIONS.ORDER_PACKAGES, makingPkg);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.SHIPMENTS, mkShipment(makingPkg._id, { status: "in_transit", trackingNo: "ZT_BAD", pickedUpAt: T0 }));
      }),
    "Law4 illegal making + in_transit pair",
  );

  // Fault 12: pending dispatch offer when package is NOT offered
  const waitPkg = mkPkg("pkg_l5_offer", { status: "waiting_dispatch", attemptCount: 1 });
  h.seed(COLLECTIONS.ORDER_PACKAGES, waitPkg);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.DISPATCH_OFFERS, mkOffer("offer_pkg_l5_offer_1", waitPkg._id, w1, { status: "pending", attemptNo: 1 }));
      }),
    "Law5 pending offer with non-offered package",
  );

  // Fault 13: one-way bound sticker (sticker bound -> pkg has no bagQrCode)
  const sealPkg = mkPkg("pkg_l5_stk", { status: "awaiting_seal", assignedWeaverId: w1 });
  const unusedStk: BagStickerDoc = mkSticker("BAG-ONEWAY-1", w1, { status: "unused", batchId: asBagStickerBatchId("B1") });
  h.seed(COLLECTIONS.ORDER_PACKAGES, sealPkg);
  h.seed(COLLECTIONS.BAG_STICKERS, unusedStk);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await mustTransitionDoc(tx, COLLECTIONS.BAG_STICKERS, unusedStk, "bound", { boundPackageId: sealPkg._id, boundAt: T0 }, T0, "sticker conflict");
      }),
    "Law5 one-way bound bag sticker",
  );

  // Fault 14: reverse one-way (pkg sets bagQrCode while sticker remains unused)
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          sealPkg._id,
          () => true,
          (cur) => ({ bagQrCode: unusedStk.code, version: cur.version + 1 }),
        );
      }),
    "Law5 one-way pkg.bagQrCode without bound sticker",
  );

  // Fault 15: non-canonical ShipmentId in tx
  const rtsPkg = mkPkg("pkg_l4_nc", { status: "ready_to_ship" });
  h.seed(COLLECTIONS.ORDER_PACKAGES, rtsPkg);
  const badShip: ShipmentDoc = {
    ...mkShipment(rtsPkg._id, { status: "ready_to_ship" }),
    _id: asShipmentId("ship_NOT_CANONICAL"),
  };
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.SHIPMENTS, badShip);
      }),
    "Law4 non-canonical ShipmentId in tx",
  );
});

test("BP10-03 happy paths & metrics: valid multi-table txs commit with <= 2 extra point reads and < 3ms check time", async () => {
  const h = createRollbackTcbHarness();
  const w1 = asUserId("usr_w_happy");
  h.seed(COLLECTIONS.WEAVER_ACCOUNTS, mkAcc(w1, { payableBalanceFen: ZERO_FEN }));

  // 1. Valid ledger + weaver account delta (0 extra point reads)
  h.resetReadCount();
  await h.adapter.transaction(async (tx) => {
    const acc = await tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, asWeaverAccountId(`acc_${w1}`));
    assert.ok(acc);
    await tx.atomicUpdate(
      COLLECTIONS.WEAVER_ACCOUNTS,
      acc._id,
      () => true,
      (cur) => ({ ...cur, payableBalanceFen: asFen(2800), version: cur.version + 1 }),
    );
    await tx.insert(COLLECTIONS.LEDGER_ENTRIES, mkCraftAccrueEntry("accrue:happy_1", w1, 2800));
  });
  assert.equal(h.getReadCount(), 2, "tx read count should be only the tx's own get + atomicUpdate read (0 extra cage reads)");

  // 2. Valid bidirectional offer + sticker + package + shipment
  const pkg = mkPkg("pkg_happy_offer", { status: "waiting_dispatch", attemptCount: 0 });
  const stk = mkSticker("BAG-HAPPY-1", w1, { status: "unused", batchId: asBagStickerBatchId("B1") });
  h.seed(COLLECTIONS.ORDER_PACKAGES, pkg);
  h.seed(COLLECTIONS.BAG_STICKERS, stk);
  h.resetReadCount();
  await h.adapter.transaction(async (tx) => {
    await mustTransitionDoc(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg,
      "offered",
      { assignedWeaverId: w1, attemptCount: 1 },
      T0,
      "offer conflict",
    );
    await tx.insert<DispatchOfferDoc>(
      COLLECTIONS.DISPATCH_OFFERS,
      mkOffer("offer_pkg_happy_offer_1", pkg._id, w1, { status: "pending", attemptNo: 1 }),
    );
  });
  // Only 1 extra read: SHIPMENTS/ship_pkg_happy_offer (<= 2 budget)
  assert.ok(h.getReadCount() <= 3, `expected <= 2 extra point reads, got total reads=${h.getReadCount()}`);

  await h.adapter.transaction(async (tx) => {
    const offeredPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
    await acceptPackageDispatchOfferTx(tx, offeredPkg, w1, T0);
    await mustTransitionDoc(tx, COLLECTIONS.BAG_STICKERS, stk, "bound", { boundPackageId: pkg._id, boundAt: T0 }, T0, "stk conflict");
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, offeredPkg, "making", { acceptedAt: T0, lastProgressAt: T0 }, T0, "accept conflict");
    const makingPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
    const reviewPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, makingPkg, "photo_review", {}, T0, "review conflict");
    const awaitingPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, reviewPkg, "awaiting_seal", {}, T0, "awaiting conflict");
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, awaitingPkg, "ready_to_ship", { bagQrCode: stk.code }, T0, "rts conflict");
    await tx.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkg._id, { status: "ready_to_ship" }));
  });

  // 3. Valid pre-dispatch split & valid merge with new OrderDoc
  const oA = mkOrder("ord_hm_a", { channel: "douyin_online", externalOrderId: "DY_HM_A", qty: 1 });
  const oB = mkOrder("ord_hm_b", { channel: "douyin_online", externalOrderId: "DY_HM_B", qty: 1 });
  const oNew = mkOrder("ord_hm_new", { channel: "douyin_online", externalOrderId: "DY_HM_NEW", qty: 1 });
  const mergePkg = mkPkg("pkg_hm", {
    channel: "douyin_online",
    orderIds: [oA._id, oB._id],
    externalOrderIds: ["DY_HM_A", "DY_HM_B"],
    itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 }), mkSnap({ qty: 1, standardMin: 90 })],
    totalMin: 180,
    status: "confirming",
  });
  h.seed(COLLECTIONS.ORDERS, oA);
  h.seed(COLLECTIONS.ORDERS, oB);
  h.seed(COLLECTIONS.ORDER_PACKAGES, mergePkg);

  await h.adapter.transaction(async (tx) => {
    await tx.insert<OrderDoc>(COLLECTIONS.ORDERS, oNew);
    await atomicPatchStateDoc(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      mergePkg._id,
      () => true,
      (cur) => ({
        orderIds: [...cur.orderIds, oNew._id],
        externalOrderIds: [...cur.externalOrderIds, "DY_HM_NEW"],
        itemsSnapshot: [...cur.itemsSnapshot, mkSnap({ qty: 1, standardMin: 90 })],
        totalMin: 270,
        version: cur.version + 1,
      }),
    );
    await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: asExternalOrderIndexId("douyin_online:DY_HM_NEW"),
      orderId: oNew._id,
      packageId: mergePkg._id,
      indexPurpose: "fulfillment",
      createdAt: T0,
    });
  });

  // 4. Valid split package preserving conservation
  await h.adapter.transaction(async (tx) => {
    await atomicPatchStateDoc(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      mergePkg._id,
      () => true,
      (cur) => ({
        orderIds: [oA._id, oB._id],
        externalOrderIds: ["DY_HM_A", "DY_HM_B"],
        itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 }), mkSnap({ qty: 1, standardMin: 90 })],
        totalMin: 180,
        version: cur.version + 1,
      }),
    );
    await tx.insert(
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_hm_split", {
        channel: "douyin_online",
        orderIds: [oNew._id],
        externalOrderIds: ["DY_HM_NEW"],
        itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 })],
        totalMin: 90,
        status: "cancelled_full",
      }),
    );
  });

  // 5. Pure calculation latency budget (< 3ms per tx commit check)
  const snapAccPre = mkAcc("usr_perf");
  const snapAccPost = mkAcc("usr_perf", { payableBalanceFen: asFen(2800), version: 2 });
  const snapLedger = mkCraftAccrueEntry("accrue:perf", "usr_perf", 2800);
  const perfSnap = {
    preDocs: new Map([
      [COLLECTIONS.WEAVER_ACCOUNTS, new Map<string, BaseDoc | null>([[snapAccPre._id, snapAccPre]])],
      [COLLECTIONS.LEDGER_ENTRIES, new Map<string, BaseDoc | null>([[snapLedger._id, null]])],
    ]),
    postDocs: new Map([
      [COLLECTIONS.WEAVER_ACCOUNTS, new Map<string, BaseDoc | null>([[snapAccPost._id, snapAccPost]])],
      [COLLECTIONS.LEDGER_ENTRIES, new Map<string, BaseDoc | null>([[snapLedger._id, snapLedger]])],
    ]),
  };
  const iterations = 100;
  let minAvgMs = Infinity;
  for (let round = 0; round < 5; round++) {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) assertTxCommitInvariants(perfSnap);
    minAvgMs = Math.min(minAvgMs, (performance.now() - t0) / iterations);
  }
  const maxAvgMs = process.env.CI ? 15 : 3;
  assert.ok(minAvgMs < maxAvgMs, `expected best-of-5 avg check time < ${maxAvgMs}ms, got ${minAvgMs.toFixed(4)}ms`);
});

test("BP10-03 standalone checks cover sticker missing packageId and duplicate offers", () => {
  const w1 = asUserId("usr_w_multi");
  const pkg = mkPkg("pkg_multi_off", { status: "offered", assignedWeaverId: w1, attemptCount: 1 });
  const off1 = mkOffer("offer_pkg_multi_off_1", pkg._id, w1, { status: "pending", attemptNo: 1 });
  const off2 = mkOffer("offer_pkg_multi_off_2", pkg._id, w1, { status: "accepted", attemptNo: 2 });
  assert.throws(
    () =>
      assertTxCommitInvariants({
        preDocs: new Map([[COLLECTIONS.ORDER_PACKAGES, new Map([[pkg._id, pkg]])]]),
        postDocs: new Map([
          [
            COLLECTIONS.DISPATCH_OFFERS,
            new Map<string, BaseDoc | null>([
              [off1._id, off1],
              [off2._id, off2],
            ]),
          ],
        ]),
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVARIANT_CAGE_TRIPPED,
    "Law5 rejects simultaneous pending + accepted offers",
  );
  const badStk: BagStickerDoc = {
    _id: asBagStickerId("stk_nobound"),
    code: "BAG-NO-BOUND",
    weaverId: w1,
    batchId: asBagStickerBatchId("B1"),
    status: "bound",
    version: 2,
  };
  assert.throws(
    () =>
      assertTxCommitInvariants({
        preDocs: new Map(),
        postDocs: new Map([[COLLECTIONS.BAG_STICKERS, new Map([[badStk._id, badStk]])]]),
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVARIANT_CAGE_TRIPPED,
    "Law5 rejects bound sticker without boundPackageId",
  );
  const orphanOfferedPkg = mkPkg("pkg_offered_no_offer", { status: "offered", assignedWeaverId: w1, attemptCount: 1 });
  assert.throws(
    () =>
      assertTxCommitInvariants({
        preDocs: new Map(),
        postDocs: new Map([[COLLECTIONS.ORDER_PACKAGES, new Map([[orphanOfferedPkg._id, orphanOfferedPkg]])]]),
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVARIANT_CAGE_TRIPPED,
    "Law5 rejects newly-offered package missing matching pending offer even without pre-read",
  );
  const pkgA = mkPkg("pkg_stk_a", { status: "making", assignedWeaverId: w1, bagQrCode: "BAG-R1" });
  const pkgB = mkPkg("pkg_stk_b", { status: "making", assignedWeaverId: w1, bagQrCode: "BAG-R1" });
  const preBoundStk: BagStickerDoc = {
    _id: bagStickerId("BAG-R1"), code: "BAG-R1", weaverId: w1, batchId: asBagStickerBatchId("B1"), status: "bound", boundPackageId: pkgA._id, version: 1,
  };
  const reboundStk: BagStickerDoc = { ...preBoundStk, boundPackageId: pkgB._id, version: 2 };
  const pkgA2: OrderPackageDoc = { ...pkgA, version: pkgA.version + 1 };
  const pkgBPre: OrderPackageDoc = { ...pkgB, bagQrCode: undefined };
  const hasViolation = (substr: string) => (err: unknown) =>
    err instanceof AppError && err.code === ERROR_CODES.INVARIANT_CAGE_TRIPPED && err.message.includes(substr);
  assert.throws(
    () => assertTxCommitInvariants({
      preDocs: new Map([
        [COLLECTIONS.ORDER_PACKAGES, new Map<string, BaseDoc | null>([[pkgA._id, pkgA], [pkgB._id, pkgBPre]])],
        [COLLECTIONS.BAG_STICKERS, new Map<string, BaseDoc | null>([[preBoundStk._id, preBoundStk]])],
      ]),
      postDocs: new Map([
        [COLLECTIONS.ORDER_PACKAGES, new Map<string, BaseDoc | null>([[pkgA._id, pkgA2], [pkgB._id, pkgB]])],
        [COLLECTIONS.BAG_STICKERS, new Map<string, BaseDoc | null>([[reboundStk._id, reboundStk]])],
      ]),
    }),
    hasViolation("rebound to"),
    "Law5 rejects rebinding sticker from active pkgA to pkgB while pkgA still holds bagQrCode",
  );
  assert.throws(
    () => assertTxCommitInvariants({
      preDocs: new Map([
        [COLLECTIONS.ORDER_PACKAGES, new Map<string, BaseDoc | null>([[pkgA._id, pkgA]])],
        [COLLECTIONS.BAG_STICKERS, new Map<string, BaseDoc | null>([[preBoundStk._id, preBoundStk]])],
      ]),
      postDocs: new Map([
        [COLLECTIONS.ORDER_PACKAGES, new Map<string, BaseDoc | null>([[pkgA._id, pkgA2]])],
        [COLLECTIONS.BAG_STICKERS, new Map<string, BaseDoc | null>([[preBoundStk._id, null]])],
      ]),
    }),
    hasViolation("was deleted"),
    "Law5 rejects deleting bound sticker while active pkgA still holds bagQrCode",
  );
});

test("BP10-03 interrogate regressions: all verified adversarial bypasses & false positives fixed", async () => {
  const h = createRollbackTcbHarness();
  const w1 = asUserId("usr_w_ir1");
  const w2 = asUserId("usr_w_ir2");

  // 1. Law 3: merge zeroing existing item craftFeeFen/yarn/material/shipShare/standardMin is tripped
  const o1 = mkOrder("ord_ir_1", { channel: "douyin_online", externalOrderId: "DY_IR_1", qty: 1 });
  const oNew = mkOrder("ord_ir_2", { channel: "douyin_online", externalOrderId: "DY_IR_2", qty: 1 });
  const p1 = mkPkg("pkg_ir_m", {
    channel: "douyin_online",
    orderIds: [o1._id],
    externalOrderIds: ["DY_IR_1"],
    itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90, craftFeeFen: asFen(2800) })],
    totalMin: 90,
    status: "confirming",
  });
  h.seed(COLLECTIONS.ORDERS, o1);
  h.seed(COLLECTIONS.ORDER_PACKAGES, p1);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.ORDERS, oNew);
        await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          p1._id,
          () => true,
          (cur) => ({
            orderIds: [o1._id, oNew._id],
            externalOrderIds: ["DY_IR_1", "DY_IR_2"],
            itemsSnapshot: [
              mkSnap({ qty: 1, standardMin: 0, craftFeeFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN, materialCostFen: ZERO_FEN, weaverShipShareFen: ZERO_FEN }),
              mkSnap({ qty: 1, standardMin: 0, craftFeeFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN, materialCostFen: ZERO_FEN, weaverShipShareFen: ZERO_FEN }),
            ],
            totalMin: 0,
            version: cur.version + 1,
          }),
        );
      }),
    "IR L3-1 merge zeroes craft/yarn/min",
  );

  // 2. Law 3: duplicate/missing externalOrderIds on merge when pre had empty externalOrderIds
  const pNoExt = mkPkg("pkg_ir_noext", {
    channel: "douyin_online",
    orderIds: [o1._id],
    externalOrderIds: [],
    itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 })],
    totalMin: 90,
    status: "confirming",
  });
  h.seed(COLLECTIONS.ORDER_PACKAGES, pNoExt);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.ORDERS, oNew);
        await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          pNoExt._id,
          () => true,
          (cur) => ({
            orderIds: [o1._id, oNew._id],
            externalOrderIds: ["DY_IR_2", "DY_IR_2"],
            itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 }), mkSnap({ qty: 1, standardMin: 90 })],
            totalMin: 180,
            version: cur.version + 1,
          }),
        );
      }),
    "IR L3-4 duplicate externalOrderIds on merge",
  );

  // 3. Law 3: ambiguous resale_dedup ExternalOrderIndex rejected
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
          _id: asExternalOrderIndexId("douyin_online:DY_AMBIG"),
          orderId: o1._id,
          packageId: p1._id,
          indexPurpose: "resale_dedup",
          returnStationResale: false,
          createdAt: T0,
        });
      }),
    "IR L3-6 ambiguous resale_dedup index",
  );

  // 4. Law 3 false-positive fix: detachOrCancelPreDispatchResaleOrderTx succeeds when dupOrd.externalOrderId is undefined
  const oNoExt1 = mkOrder("ord_ir_ne1", { channel: "douyin_online", qty: 1 });
  const oNoExt2 = mkOrder("ord_ir_ne2", { channel: "douyin_online", qty: 1 });
  const pNoExtPair = mkPkg("pkg_ir_ne", {
    channel: "douyin_online",
    orderIds: [oNoExt1._id, oNoExt2._id],
    externalOrderIds: ["DY_NE_1", "DY_NE_2"],
    itemsSnapshot: [mkSnap({ qty: 1, standardMin: 90 }), mkSnap({ qty: 1, standardMin: 90 })],
    totalMin: 180,
    status: "waiting_dispatch",
  });
  h.seed(COLLECTIONS.ORDERS, oNoExt1);
  h.seed(COLLECTIONS.ORDERS, oNoExt2);
  h.seed(COLLECTIONS.ORDER_PACKAGES, pNoExtPair);
  await h.adapter.transaction(async (tx) => {
    await detachOrCancelPreDispatchResaleOrderTx(tx, {
      dupPkg: pNoExtPair,
      dupOrd: oNoExt2,
      expectedOrderId: oNoExt2._id,
      externalOrderId: "DY_NE_2", returnedItems: [mkSnap({ qty: 1, standardMin: 90 })],
      refundId: asRefundId("ref_ir_1"),
      nowUtcMs: T0 + 1000,
      conflictMsg: "detach conflict",
    });
  });
  const afterDetach = await h.adapter.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pNoExtPair._id);
  assert.deepEqual(afterDetach?.orderIds, [oNoExt1._id]);
  assert.deepEqual(afterDetach?.externalOrderIds, ["DY_NE_1"]);

  // 5. Law 2: inserting stock reservation for already-closed order (not read in tx) is tripped via pre-read
  const closedOrd = mkOrder("ord_ir_closed", { status: "closed", qty: 1 });
  h.seed(COLLECTIONS.ORDERS, closedOrd);
  const badStock = mkStock(w1, "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: closedOrd._id, qty: 1, expireAt: T0 + 60_000 }],
    items: [{ sourceType: "premade_quota", createdAt: T0 }],
  });
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.WEAVER_STOCK, badStock);
      }),
    "IR L2-1 stock reservation for already-closed order",
  );

  // 6. Law 5: leaving offered without updating pending offer, non-canonical offer/sticker IDs, wrong weaver on accepted offer
  const offeredPkg = mkPkg("pkg_ir_off", { status: "offered", assignedWeaverId: w1, attemptCount: 1 });
  const pendingOff = mkOffer("offer_pkg_ir_off_1", offeredPkg._id, w1, { status: "pending", attemptNo: 1 });
  h.seed(COLLECTIONS.ORDER_PACKAGES, offeredPkg);
  h.seed(COLLECTIONS.DISPATCH_OFFERS, pendingOff);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, offeredPkg, "making", { acceptedAt: T0 }, T0, "conflict");
      }),
    "IR L5-4 offered->making leaving offer pending",
  );
  const makingPkg = mkPkg("pkg_ir_mk", { status: "making", assignedWeaverId: w1, attemptCount: 1 });
  h.seed(COLLECTIONS.ORDER_PACKAGES, makingPkg);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.DISPATCH_OFFERS, mkOffer("offer_pkg_ir_mk_1", makingPkg._id, w2, { status: "accepted", attemptNo: 1 }));
      }),
    "IR L5-1 accepted offer wrong weaverId",
  );
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.DISPATCH_OFFERS, mkOffer("offer_BAD_ID", offeredPkg._id, w1, { status: "pending", attemptNo: 2 }));
      }),
    "IR L5-2 non-canonical DispatchOfferId",
  );

  // 7. Law 5: clearing bagQrCode while sticker stays bound & voiding sticker while active pkg holds bagQrCode
  const boundPkg = mkPkg("pkg_ir_bag", { status: "awaiting_seal", assignedWeaverId: w1, bagQrCode: "BAG-IR-1" });
  const boundStk = mkSticker("BAG-IR-1", w1, { status: "bound", boundPackageId: boundPkg._id });
  h.seed(COLLECTIONS.ORDER_PACKAGES, boundPkg);
  h.seed(COLLECTIONS.BAG_STICKERS, boundStk);
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await atomicPatchStateDoc(tx, COLLECTIONS.ORDER_PACKAGES, boundPkg._id, () => true, (c) => ({ bagQrCode: undefined, version: c.version + 1 }));
      }),
    "IR L5-5 clearing bagQrCode leaving sticker bound",
  );
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await mustTransitionDoc(tx, COLLECTIONS.BAG_STICKERS, boundStk, "void", undefined, T0, "void conflict");
      }),
    "IR L5-6 voiding sticker while active pkg holds bagQrCode",
  );

  // 8. Malformed docs throw AppError(INVARIANT_CAGE_TRIPPED), never uncaught TypeError
  assert.throws(
    () =>
      assertTxCommitInvariants({
        preDocs: new Map(),
        postDocs: new Map([
          [COLLECTIONS.LEDGER_ENTRIES, new Map<string, BaseDoc | null>([["le_mal", { _id: "le_mal", lines: [null, null] } as unknown as BaseDoc]])],
          [COLLECTIONS.WEAVER_STOCK, new Map<string, BaseDoc | null>([["ws_mal", { _id: "ws_mal", availableQty: 0, reservedQty: 0, reservations: [null], items: [] } as unknown as BaseDoc]])],
          [COLLECTIONS.ORDER_PACKAGES, new Map<string, BaseDoc | null>([["pkg_mal", { _id: "pkg_mal", orderIds: ["o1"], externalOrderIds: [], itemsSnapshot: undefined, status: "waiting_dispatch" } as unknown as BaseDoc]])],
        ]),
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVARIANT_CAGE_TRIPPED,
    "Malformed docs must trip INVARIANT_CAGE_TRIPPED instead of crashing with TypeError",
  );

  // 9. Law 1: SettlementBatch totalAmountFen mismatch
  const badSumBatch: SettlementBatchDoc = {
    _id: asSettlementBatchId("batch_badsum_1"),
    batchDate: "20261228",
    payeeCount: 1,
    totalAmountFen: asFen(9999),
    status: "exported",
    createdAt: T0,
    items: [{ weaverId: w1, realName: "林芳", bankCard: "****1234", amountFen: asFen(100), packageIds: [asPackageId("pkg_s1")], status: "pending" }],
  };
  await assertTrippedZeroDirtyWrites(
    h,
    () =>
      h.adapter.transaction(async (tx) => {
        await tx.insert(COLLECTIONS.SETTLEMENT_BATCHES, badSumBatch);
      }),
    "IR L1 SettlementBatch totalAmountFen mismatch",
  );
});

test("BP14-D4 Law6: rejects contradictory orderAftersaleMap against confirmedRefundOrderIds and pendingAftersaleOrderIds", async () => {
  const h = createRollbackTcbHarness();
  const basePkg = mkPkg("pkg_d4_law6_cage", {
    channel: "douyin_online",
    poolTarget: "live",
    orderIds: ["ord_d4_1", "ord_d4_2"],
    externalOrderIds: ["DY_D4_1", "DY_D4_2"],
    status: "manual_hold",
    aftersaleState: "pending_review",
  });
  h.seed(COLLECTIONS.ORDER_PACKAGES, basePkg);

  const before = h.snapshot();
  await assert.rejects(
    () =>
      h.adapter.transaction(async (tx) => {
        await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          basePkg._id,
          () => true,
          (c) => ({
            orderAftersaleMap: { DY_D4_1: "pending_review" as const },
            confirmedRefundOrderIds: ["DY_D4_1"],
            pendingAftersaleOrderIds: undefined,
            version: c.version + 1,
          }),
        );
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION && /Law6/.test(err.message),
  );
  assert.deepEqual(h.snapshot(), before);

  await assert.rejects(
    () =>
      h.adapter.transaction(async (tx) => {
        await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          basePkg._id,
          () => true,
          (c) => ({
            orderAftersaleMap: { DY_D4_2: "confirmed" as const },
            confirmedRefundOrderIds: undefined,
            pendingAftersaleOrderIds: ["DY_D4_2"],
            version: c.version + 1,
          }),
        );
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION && /Law6/.test(err.message),
  );
  assert.deepEqual(h.snapshot(), before);

  const badPkg: OrderPackageDoc = {
    ...basePkg,
    orderAftersaleMap: { DY_D4_1: "pending_review" },
    confirmedRefundOrderIds: ["DY_D4_1"],
  };
  assert.throws(
    () =>
      assertTxCommitInvariants({
        preDocs: new Map([[COLLECTIONS.ORDER_PACKAGES, new Map<string, BaseDoc | null>([[basePkg._id, basePkg]])]]),
        postDocs: new Map([[COLLECTIONS.ORDER_PACKAGES, new Map<string, BaseDoc | null>([[basePkg._id, badPkg]])]]),
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVARIANT_CAGE_TRIPPED && /Law6/.test(err.message),
  );
});
