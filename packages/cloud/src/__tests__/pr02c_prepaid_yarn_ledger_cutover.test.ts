import test from "node:test";
import assert from "node:assert/strict";
import {
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  ZERO_FEN,
  asExternalOrderIndexId,
  asFen,
  asLedgerEntryId,
  asOrderId,
  asPackageId,
  asSkuCode,
  asUserId,
  asWeaverAccountId,
  type LedgerEntryDoc,
  type OrderPackageDoc,
  type SystemConfigDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  accrueSettledPackage,
  accrueYarnOnShippedTx,
  assertWorldInvariants,
  checkWorldInvariants,
  ledgerKeyAccrueYarn,
  ledgerKeyPrepaidYarnReturn,
  mergeSystemConfig,
  postLedgerEntry,
  postLedgerPair,
  reconcileAllWeaverAccounts,
  reconcileWeaverAccount,
  recordPrepaidYarnReturnTx,
  resolveInTransitReturn,
  weaverAccountId,
  type DbAdapter,
  type TxDbAdapter,
} from "../index.ts";
import { T0, makeMockWxDb, mkOrder, mkPkg, mkShipment, mkSnap, mkStyle, mkWeaver, seedDoc } from "./_helpers.ts";

function wrapTxLedgerInsertFail(db: InMemoryDb, errorMessage: string): DbAdapter {
  return {
    get: db.get.bind(db), find: db.find.bind(db), findWhere: db.findWhere.bind(db),
    insert: db.insert.bind(db), put: db.put.bind(db), atomicUpdate: db.atomicUpdate.bind(db), remove: db.remove.bind(db),
    transaction: <T>(fn: (tx: TxDbAdapter) => Promise<T>) => db.transaction(async (realTx) => {
      const faultyTx: TxDbAdapter = {
        isTransaction: true,
        get: realTx.get.bind(realTx),
        put: realTx.put.bind(realTx), atomicUpdate: realTx.atomicUpdate.bind(realTx), remove: realTx.remove.bind(realTx),
        transaction: async (inner) => inner(faultyTx),
        insert: async (col, doc) => { if (col === COLLECTIONS.LEDGER_ENTRIES) throw new Error(errorMessage); return realTx.insert(col, doc); },
      };
      return fn(faultyTx);
    }),
  };
}

test("PR-02c [1/4]: end-to-end ship accrual, in-transit return, partial/full reuse offset, re-return, and replay idempotency use LIAB_YARN_PREPAID_RETURN with 0 legacy CONFIG keys", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }));
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-BIG-01", { craftFeeFen: asFen(4000), yarnPoolAccrualFen: asFen(800) }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_02c_1", { weaverNo: "ZJ26201" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_02c_1", { totalPaidFen: asFen(5800) }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_02c_2", { skuCode: asSkuCode("TZ-BIG-01"), totalPaidFen: asFen(8800) }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_02c_3", { totalPaidFen: asFen(5800) }));
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_02c_1", {
      channel: "douyin_online", orderIds: [asOrderId("ord_02c_1")], assignedWeaverId: asUserId("usr_w_02c_1"), status: "shipped",
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
    }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_02c_1", { status: "in_transit" }));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_02c_2", {
      channel: "douyin_online", orderIds: [asOrderId("ord_02c_2")], assignedWeaverId: asUserId("usr_w_02c_1"), status: "shipped", isReadyStockReuse: true,
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-BIG-01"), craftFeeFen: asFen(4000), yarnPoolAccrualFen: asFen(800) })],
    }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_02c_2", { status: "in_transit" }));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_02c_3", {
      channel: "douyin_online", orderIds: [asOrderId("ord_02c_3")], assignedWeaverId: asUserId("usr_w_02c_1"), status: "shipped", isReadyStockReuse: true,
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
    }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_02c_3", { status: "in_transit" }));
  });

  // 1) Initial ship accrual: Dr EXP_MATERIAL_COST 510 / Cr LIAB_YARN_POOL 510
  const s1 = await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_02c_1", weaverId: "usr_w_02c_1", yarnPoolAccrualFen: asFen(510), nowUtcMs: T0,
  }));
  assert.deepEqual(s1, { posted: true, alreadyExists: false });

  // 2) In-transit return to weaver stock: Dr LIAB_YARN_PREPAID_RETURN 510 / Cr EXP_MATERIAL_COST 510
  await resolveInTransitReturn(db, {
    packageId: "pkg_02c_1", adminUserId: "usr_admin", outcome: "return_to_weaver_stock", nowUtcMs: T0 + 1000,
  });
  const retEntry1 = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyPrepaidYarnReturn("pkg_02c_1"));
  assert.ok(retEntry1);
  assert.equal(retEntry1!.eventType, "yarn_prepaid_return");
  assert.deepEqual(retEntry1!.lines, [
    { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, subAccountId: "usr_w_02c_1", debitFen: asFen(510), creditFen: ZERO_FEN },
    { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: ZERO_FEN, creditFen: asFen(510) },
  ]);
  const acc1 = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_02c_1"));
  assert.deepEqual([acc1?.yarnPoolBalanceFen, acc1?.prepaidYarnBalanceFen], [asFen(510), asFen(510)]);

  // Replay of recordPrepaidYarnReturnTx is strictly idempotent
  const retReplay = await db.transaction((tx) => recordPrepaidYarnReturnTx(tx, {
    sourcePackageId: "pkg_02c_1", targetPackageId: "pkg_02c_1", weaverId: "usr_w_02c_1", restockYarnCapFen: asFen(510), nowUtcMs: T0 + 1100,
  }));
  assert.equal(retReplay.posted, false);
  assert.equal(retReplay.alreadyExists, true);

  // 3) Ready-stock reuse ship with higher yarn (800): Dr EXP_MATERIAL_COST 800 / Cr LIAB_YARN_PREPAID_RETURN 510 / Cr LIAB_YARN_POOL 290
  const s2 = await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_02c_2", weaverId: "usr_w_02c_1", yarnPoolAccrualFen: asFen(800), isReadyStockReuse: true, nowUtcMs: T0 + 2000,
  }));
  assert.deepEqual(s2, { posted: true, alreadyExists: false });
  const s2Replay = await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_02c_2", weaverId: "usr_w_02c_1", yarnPoolAccrualFen: asFen(800), isReadyStockReuse: true, nowUtcMs: T0 + 2100,
  }));
  assert.deepEqual(s2Replay, { posted: false, alreadyExists: true });
  const shipEntry2 = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyAccrueYarn("pkg_02c_2"));
  assert.deepEqual(shipEntry2?.lines, [
    { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: asFen(800), creditFen: ZERO_FEN },
    { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, subAccountId: "usr_w_02c_1", debitFen: ZERO_FEN, creditFen: asFen(510) },
    { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: "usr_w_02c_1", debitFen: ZERO_FEN, creditFen: asFen(290) },
  ]);
  const acc2 = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_02c_1"));
  assert.deepEqual([acc2?.yarnPoolBalanceFen, acc2?.prepaidYarnBalanceFen], [asFen(800), ZERO_FEN]);

  // 4) Re-return of partially offset pkg_02c_2 restores full 800 (290 pool + 510 prepaid) into LIAB_YARN_PREPAID_RETURN
  await resolveInTransitReturn(db, {
    packageId: "pkg_02c_2", adminUserId: "usr_admin", outcome: "return_to_weaver_stock", nowUtcMs: T0 + 3000,
  });
  const acc3 = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_02c_1"));
  assert.deepEqual([acc3?.yarnPoolBalanceFen, acc3?.prepaidYarnBalanceFen], [asFen(800), asFen(800)]);

  // 5) Third reuse ship (510) + 7-day settlement: consumes 510 prepaid -> 290 left; settlement skips duplicate yarn
  await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_02c_3", weaverId: "usr_w_02c_1", yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 4000,
  }));
  await accrueSettledPackage(db, {
    packageId: "pkg_02c_3", weaverId: "usr_w_02c_1", craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 8 * DAY_MS,
  });
  const accFinal = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_02c_1"));
  assert.deepEqual(
    [accFinal?.yarnPoolBalanceFen, accFinal?.prepaidYarnBalanceFen, accFinal?.payableBalanceFen],
    [asFen(800), asFen(290), asFen(2800)],
  );

  // Full reconciliation, incremental reconciliation, world invariants, and zero legacy CONFIG keys
  const singleRec = await reconcileWeaverAccount(db, "usr_w_02c_1");
  assert.equal(singleRec.ok, true);
  assert.equal(singleRec.computed.prepaidYarnBalanceFen, asFen(290));
  assert.equal((await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: T0 + 9 * DAY_MS })).ok, true);
  assert.equal((await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: T0 + 10 * DAY_MS })).ok, true);
  await assertWorldInvariants(db);
  assert.equal((await db.find(COLLECTIONS.CONFIG, (d) => d._id.startsWith("yarn_prepaid_"))).length, 0);
});

test("PR-02c [2/4]: merged package partial split return and sibling return credit LIAB_YARN_PREPAID_RETURN accurately without exceeding prior ship yarn", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }));
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-PAPA-01", { craftFeeFen: asFen(1800), yarnPoolAccrualFen: asFen(300) }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_02c_sp", { weaverNo: "ZJ26202" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_02c_sp1", { externalOrderId: "DY_02C_SP1", skuCode: asSkuCode("TZ-SASA-01"), totalPaidFen: asFen(5800) }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_02c_sp2", { externalOrderId: "DY_02C_SP2", skuCode: asSkuCode("TZ-PAPA-01"), totalPaidFen: asFen(3800) }));
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_02c_merged", {
      channel: "douyin_online", doudianShopId: "D1",
      orderIds: [asOrderId("ord_02c_sp1"), asOrderId("ord_02c_sp2")],
      externalOrderIds: ["DY_02C_SP1", "DY_02C_SP2"],
      assignedWeaverId: asUserId("usr_w_02c_sp"), status: "shipped",
      aftersaleState: "in_transit_intercept", confirmedRefundOrderIds: ["DY_02C_SP1"], aftersaleOrderIds: ["DY_02C_SP1"],
      itemsSnapshot: [
        mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }),
        mkSnap({ skuCode: asSkuCode("TZ-PAPA-01"), craftFeeFen: asFen(1800), yarnPoolAccrualFen: asFen(300) }),
      ],
    }));
    await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: asExternalOrderIndexId("douyin_online:DY_02C_SP1"), orderId: asOrderId("ord_02c_sp1"), packageId: asPackageId("pkg_02c_merged"), createdAt: T0 });
    await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: asExternalOrderIndexId("douyin_online:DY_02C_SP2"), orderId: asOrderId("ord_02c_sp2"), packageId: asPackageId("pkg_02c_merged"), createdAt: T0 });
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_02c_merged", { status: "in_transit" }));
  });

  await db.transaction((tx) => accrueYarnOnShippedTx(tx, {
    packageId: "pkg_02c_merged", weaverId: "usr_w_02c_sp", yarnPoolAccrualFen: asFen(810), nowUtcMs: T0,
  }));
  await resolveInTransitReturn(db, { packageId: "pkg_02c_merged", adminUserId: "usr_admin", outcome: "return_to_weaver_stock", nowUtcMs: T0 + 1000 });
  const splitChild = (await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p._id !== "pkg_02c_merged"))[0]!;
  assert.ok(await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyPrepaidYarnReturn(splitChild._id)));
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_02c_sp")))?.prepaidYarnBalanceFen, asFen(510));

  await resolveInTransitReturn(db, { packageId: "pkg_02c_merged", adminUserId: "usr_admin", outcome: "return_to_weaver_stock", nowUtcMs: T0 + 2000 });
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_02c_sp")))?.prepaidYarnBalanceFen, asFen(810));
  assert.equal((await reconcileAllWeaverAccounts(db)).ok, true);
  await assertWorldInvariants(db);
});

test("PR-02c [3/4]: concurrent reuse offsets never drive prepaidYarnBalanceFen negative, stale over-debit is rejected, and tx failure rolls back atomically", async () => {
  const db = new InMemoryDb();
  await postLedgerPair(db, {
    _id: ledgerKeyPrepaidYarnReturn("pkg_seed_prepaid"), eventType: "yarn_prepaid_return", bizId: "pkg_seed_prepaid", payeeId: "usr_w_02c_race",
    debitAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, debitSubAccountId: "usr_w_02c_race",
    creditAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, amountFen: asFen(510), memo: "seed prepaid balance", createdAt: T0,
  });

  // 3 concurrent ready-stock reuse ships (each 510) compete for 510 prepaid balance
  const raceResults = await Promise.all([
    accrueYarnOnShippedTx(db, { packageId: "pkg_race_a", weaverId: "usr_w_02c_race", yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 100 }),
    accrueYarnOnShippedTx(db, { packageId: "pkg_race_b", weaverId: "usr_w_02c_race", yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 100 }),
    accrueYarnOnShippedTx(db, { packageId: "pkg_race_c", weaverId: "usr_w_02c_race", yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 100 }),
  ]);
  assert.equal(raceResults.every((r) => r.posted), true);
  const accAfterRace = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_02c_race"));
  assert.deepEqual([accAfterRace?.prepaidYarnBalanceFen, accAfterRace?.yarnPoolBalanceFen], [ZERO_FEN, asFen(1020)]);
  assert.equal((await reconcileWeaverAccount(db, "usr_w_02c_race")).ok, true);
  await assertWorldInvariants(db);

  // Over-crediting LIAB_YARN_PREPAID_RETURN beyond balance (simulating stale read race) is rejected by CAS guard
  await assert.rejects(
    () => postLedgerPair(db, {
      _id: asLedgerEntryId("accrue_yarn:pkg_over_offset"), eventType: "yarn_accrue_ship", bizId: "pkg_over_offset", payeeId: "usr_w_02c_race",
      debitAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
      creditAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, creditSubAccountId: "usr_w_02c_race",
      amountFen: asFen(100), memo: "illegal over-offset", createdAt: T0 + 200,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INSUFFICIENT_ACCOUNT_BALANCE,
  );
  assert.equal(await db.get(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("accrue_yarn:pkg_over_offset")), null);

  // Ledger insert failure rolls back prepaidYarnBalanceFen atomically
  await postLedgerPair(db, {
    _id: ledgerKeyPrepaidYarnReturn("pkg_seed_rb"), eventType: "yarn_prepaid_return", bizId: "pkg_seed_rb", payeeId: "usr_w_02c_race",
    debitAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, debitSubAccountId: "usr_w_02c_race",
    creditAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, amountFen: asFen(510), memo: "seed rollback check", createdAt: T0 + 300,
  });
  await assert.rejects(
    () => accrueSettledPackage(wrapTxLedgerInsertFail(db, "SIM_LEDGER_FAIL"), {
      packageId: "pkg_rb_fail", weaverId: "usr_w_02c_race", craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510), isReadyStockReuse: true, nowUtcMs: T0 + 400,
    }),
    /SIM_LEDGER_FAIL/,
  );
  const accAfterRb = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_02c_race"));
  assert.equal(accAfterRb?.prepaidYarnBalanceFen, asFen(510));
  assert.equal((await reconcileWeaverAccount(db, "usr_w_02c_race")).ok, true);
});

test("PR-02c [4/4]: legacy WeaverAccountDoc defaults prepaidYarnBalanceFen to 0, legacy checkpoint auto-rebuilds, CONFIG yarn_prepaid_* stays write-protected, and db/world guards enforce LIAB_YARN_PREPAID_RETURN invariants", async () => {
  const db = new InMemoryDb();
  // Legacy WeaverAccountDoc without prepaidYarnBalanceFen field
  await db.insert(COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId("usr_w_legacy"), userId: asUserId("usr_w_legacy"),
    yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, version: 1, updatedAt: T0,
  });
  // Legacy checkpoint with old 4-field digest automatically triggers clean full-scan rebuild
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "ledgerReconcileCheckpoint",
    value: { upToCreatedAt: T0, boundaryEntryIds: [], balancesByUser: { usr_w_legacy: { yarn: 0, payable: 0, deposit: 0 } }, totalEntriesVerified: 0, updatedAt: T0, snapshotDigest: "legacy_stale_digest" },
    updatedAt: T0,
  });
  assert.equal((await reconcileWeaverAccount(db, "usr_w_legacy")).ok, true);
  assert.equal((await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: T0 + 100 })).ok, true);
  await assertWorldInvariants(db);

  // Legacy account seamlessly upgrades on first prepaid return
  await postLedgerPair(db, {
    _id: ledgerKeyPrepaidYarnReturn("pkg_leg_ret"), eventType: "yarn_prepaid_return", bizId: "pkg_leg_ret", payeeId: "usr_w_legacy",
    debitAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, debitSubAccountId: "usr_w_legacy",
    creditAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, amountFen: asFen(300), memo: "legacy upgrade", createdAt: T0 + 200,
  });
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_legacy")))?.prepaidYarnBalanceFen, asFen(300));
  assert.equal((await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: T0 + 300 })).ok, true);

  // Reserved prefix protection remains active in kit/config.ts
  for (const key of ["yarn_prepaid_bal:usr_w_legacy", "yarn_prepaid_used:pkg_1", "yarn_prepaid_ret:pkg_1"]) {
    await assert.rejects(
      () => mergeSystemConfig(db, key, { balanceFen: 999 }, T0 + 400),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  }

  // WxCloudDbAdapter single-doc invariant rejects unattributed LIAB_YARN_PREPAID_RETURN and negative prepaidYarnBalanceFen
  const wx = new WxCloudDbAdapter(makeMockWxDb(new InMemoryDb()));
  await assert.rejects(
    () => wx.insert(COLLECTIONS.LEDGER_ENTRIES, {
      _id: asLedgerEntryId("le_prepaid_nosub"), eventType: "yarn_prepaid_return", bizId: "pkg_bad",
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, debitFen: asFen(510), creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: ZERO_FEN, creditFen: asFen(510) },
      ],
      memo: "missing subAccountId", createdAt: T0,
    }),
    (err: unknown) => err instanceof AppError,
  );
  await assert.rejects(
    () => wx.insert(COLLECTIONS.WEAVER_ACCOUNTS, {
      _id: asWeaverAccountId("acc_usr_bad_prepaid"), userId: asUserId("usr_bad_prepaid"),
      yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, prepaidYarnBalanceFen: asFen(-10), version: 1, updatedAt: T0,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // Law 1 world invariant detects prepaidYarnBalanceFen drift vs LIAB_YARN_PREPAID_RETURN ledger replay
  const rawDb = new InMemoryDb({ enforceWorldInvariants: false });
  await rawDb.insert(COLLECTIONS.LEDGER_ENTRIES, {
    _id: ledgerKeyPrepaidYarnReturn("pkg_drift"), eventType: "yarn_prepaid_return", bizId: "pkg_drift", payeeId: "usr_w_drift", subAccountIds: ["usr_w_drift"],
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, subAccountId: "usr_w_drift", debitFen: asFen(510), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: ZERO_FEN, creditFen: asFen(510) },
    ],
    memo: "drift check", createdAt: T0,
  });
  await rawDb.insert(COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId("usr_w_drift"), userId: asUserId("usr_w_drift"),
    yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: ZERO_FEN, depositFen: ZERO_FEN, prepaidYarnBalanceFen: asFen(100), version: 1, updatedAt: T0,
  });
  const violations = await checkWorldInvariants(rawDb);
  assert.ok(violations.some((v) => v.includes("prepaidYarn=100") && v.includes("prepaidYarn=510")));

  // Attempting skipAccountDelta bypass on weaver sub-account entry is forbidden (PR-09a)
  await assert.rejects(
    () => (postLedgerPair as any)(rawDb, {
      _id: asLedgerEntryId("adj:prepaid_fix:usr_w_drift"), eventType: "adjustment", bizId: "usr_w_drift", payeeId: "usr_w_drift",
      debitAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
      creditAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, creditSubAccountId: "usr_w_drift",
      amountFen: asFen(410), memo: "禁止绕过织女账户同事务更新", createdAt: T0 + 500,
      options: { skipAccountDelta: true },
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );

  // Forward correction via balanced adjustment entry updates both ledger and account atomically without mutating history
  const fixDb = new InMemoryDb();
  await postLedgerPair(fixDb, {
    _id: ledgerKeyPrepaidYarnReturn("pkg_fix_base"), eventType: "yarn_prepaid_return", bizId: "pkg_fix_base", payeeId: "usr_w_fix",
    debitAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, debitSubAccountId: "usr_w_fix",
    creditAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
    amountFen: asFen(510), memo: "预付毛线入账", createdAt: T0,
  });
  await postLedgerPair(fixDb, {
    _id: asLedgerEntryId("adj:prepaid_fix:usr_w_fix"), eventType: "adjustment", bizId: "usr_w_fix", payeeId: "usr_w_fix",
    debitAccount: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST,
    creditAccount: LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN, creditSubAccountId: "usr_w_fix",
    amountFen: asFen(410), memo: "前向纠正分录对齐预付毛线余额", createdAt: T0 + 500,
  });
  assert.equal((await fixDb.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_fix")))?.prepaidYarnBalanceFen, asFen(100));
  assert.deepEqual(await checkWorldInvariants(fixDb), []);
});
