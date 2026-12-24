import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COLLECTIONS,
  DAY_MS,
  LEDGER_ACCOUNT_CODES,
  asExternalOrderIndexId,
  asFen,
  asOrderId,
  asPackageId,
  asSkuCode,
  asUserId,
  type OrderPackageDoc,
  type SystemConfigDoc,
  type WeaverAccountDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  accrueSettledPackage,
  accrueYarnOnShippedTx,
  assertWorldInvariants,
  reconcileAllWeaverAccounts,
  resolveInTransitReturn,
  weaverAccountId,
  type DbAdapter,
} from "../index.ts";
import {
  PREPAID_YARN_ACCOUNTING_SPEC,
  assertReadOnlyTcbCommands,
  auditPrepaidYarnSnapshot,
  collectPrepaidYarnSnapshotFromReadOnlyDb,
  formatPrepaidYarnAuditMarkdown,
  loadPrepaidYarnSnapshotFromDbJson,
  loadPrepaidYarnSnapshotFromExportDir,
  loadPrepaidYarnSnapshotFromTcb,
  parseAuditCliArgs,
  type ReadOnlyPrepaidYarnDb,
} from "../../../../scripts/audit-prepaid-yarn.ts";
import { T0, mkOrder, mkPkg, mkShipment, mkSnap, mkStyle, mkWeaver, seedDoc } from "./_helpers.ts";

function makeStrictReadOnlyDbProxy(inner: DbAdapter): { db: ReadOnlyPrepaidYarnDb; readCalls: number } {
  let readCalls = 0;
  const forbid = (op: string) => () => {
    throw new Error(`Read-only audit attempted forbidden DB write: ${op}`);
  };
  const proxy = {
    find: (...args: Parameters<DbAdapter["find"]>) => {
      readCalls += 1;
      return inner.find(...args);
    },
    get: inner.get.bind(inner),
    findWhere: inner.findWhere.bind(inner),
    put: forbid("put"),
    insert: forbid("insert"),
    remove: forbid("remove"),
    atomicUpdate: forbid("atomicUpdate"),
    transaction: forbid("transaction"),
  };
  return {
    db: proxy as unknown as ReadOnlyPrepaidYarnDb,
    get readCalls() {
      return readCalls;
    },
  };
}

function assertReportDesensitized(report: unknown, forbiddenRawTokens: readonly string[]): void {
  const jsonText = JSON.stringify(report);
  for (const tok of forbiddenRawTokens) {
    assert.equal(jsonText.includes(tok), false, `Serialized report must not leak raw identifier/PII "${tok}"`);
  }
}

test("PR-02a [1/4 all-zero]: empty legacy prepaid yarn keys with normal shipped/settled orders passes read-only audit and qualifies for 3.2 one-step cutover", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_zero_01", { weaverNo: "ZJ26001", realName: "林零", phone: "13800138001" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_zero_01", { totalPaidFen: asFen(5800) }));
  await db.seedBatch(async () => {
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_zero_01", {
        channel: "douyin_online",
        orderIds: [asOrderId("ord_zero_01")],
        assignedWeaverId: asUserId("usr_w_zero_01"),
        status: "shipped",
        isReadyStockReuse: false,
        itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
      }),
    );
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_zero_01", { status: "in_transit" }));
  });

  await db.transaction((tx) =>
    accrueYarnOnShippedTx(tx, {
      packageId: "pkg_zero_01",
      weaverId: "usr_w_zero_01",
      yarnPoolAccrualFen: asFen(510),
      isReadyStockReuse: false,
      nowUtcMs: T0,
    }),
  );
  await accrueSettledPackage(db, {
    packageId: "pkg_zero_01",
    weaverId: "usr_w_zero_01",
    craftFeeFen: asFen(2800),
    yarnPoolAccrualFen: asFen(510),
    isReadyStockReuse: false,
    nowUtcMs: T0 + 8 * DAY_MS,
  });
  await assertWorldInvariants(db);
  assert.equal((await reconcileAllWeaverAccounts(db)).ok, true);

  const ro = makeStrictReadOnlyDbProxy(db);
  const snap = await collectPrepaidYarnSnapshotFromReadOnlyDb(ro.db);
  assert.ok(ro.readCalls >= 6);
  const report = auditPrepaidYarnSnapshot(snap, { maskSalt: "salt_zero", sourceLabel: "test:all_zero" });

  assert.equal(report.readonlyMode, true);
  assert.equal(report.writesPerformed, 0);
  assert.equal(report.inventory.balKeyCount, 0);
  assert.equal(report.inventory.usedKeyCount, 0);
  assert.equal(report.inventory.retKeyCount, 0);
  assert.equal(report.inventory.totalLegacyKeyCount, 0);
  assert.equal(report.inventory.totalActualBalanceFen, 0);
  assert.equal(report.inventory.totalBalanceDriftFen, 0);
  assert.equal(report.emptyTableCutover.allLegacyKeysZero, true);
  assert.equal(report.emptyTableCutover.hasZeroBalanceWithHistory, false);
  assert.equal(report.emptyTableCutover.totalAnomalyCount, 0);
  assert.equal(report.emptyTableCutover.eligibleForOneStepCutover, true);
  assert.equal(report.emptyTableCutover.recommendation, "one_step_empty_table_cutover");
  assertReportDesensitized(report, ["usr_w_zero_01", "pkg_zero_01", "ord_zero_01", "ZJ26001", "林零", "13800138001"]);
});

test("PR-02a [2/4 zero balance with historical offset]: fully offset balance=0 still detects legacy history and blocks empty-table cutover shortcut", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_hist0", { weaverNo: "ZJ26002", realName: "周清零", phone: "13800138002" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_hist0_1", { totalPaidFen: asFen(5800) }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_hist0_2", { totalPaidFen: asFen(5800) }));
  await db.seedBatch(async () => {
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_hist0_1", {
        channel: "douyin_online",
        orderIds: [asOrderId("ord_hist0_1")],
        assignedWeaverId: asUserId("usr_w_hist0"),
        status: "shipped",
        shippedAt: T0,
        itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
      }),
    );
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_hist0_1", { status: "in_transit" }));
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_hist0_2", {
        channel: "douyin_online",
        orderIds: [asOrderId("ord_hist0_2")],
        assignedWeaverId: asUserId("usr_w_hist0"),
        status: "shipped",
        isReadyStockReuse: true,
        shippedAt: T0 + 2000,
        itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
      }),
    );
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_hist0_2", { status: "in_transit" }));
  });

  await db.transaction((tx) =>
    accrueYarnOnShippedTx(tx, { packageId: "pkg_hist0_1", weaverId: "usr_w_hist0", yarnPoolAccrualFen: asFen(510), nowUtcMs: T0 }),
  );
  // Seed historical legacy CONFIG keys (pre-PR-02c snapshot) for audit script verification
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_ret:pkg_hist0_1", value: { packageId: "pkg_hist0_1", weaverId: "usr_w_hist0", amountFen: 510 }, updatedAt: T0 + 1000 });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_used:pkg_hist0_2", value: { packageId: "pkg_hist0_2", weaverId: "usr_w_hist0", usedFen: 510 }, updatedAt: T0 + 2000 });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_bal:usr_w_hist0", value: { weaverId: "usr_w_hist0", balanceFen: 0 }, updatedAt: T0 + 2000 });
  assert.equal((await reconcileAllWeaverAccounts(db)).ok, true);

  const ro = makeStrictReadOnlyDbProxy(db);
  const report = auditPrepaidYarnSnapshot(await collectPrepaidYarnSnapshotFromReadOnlyDb(ro.db), { maskSalt: "salt_hist0" });

  assert.equal(report.inventory.balKeyCount, 1);
  assert.equal(report.inventory.usedKeyCount, 1);
  assert.equal(report.inventory.retKeyCount, 1);
  assert.equal(report.inventory.totalLegacyKeyCount, 3);
  assert.equal(report.inventory.totalActualBalanceFen, 0);
  assert.equal(report.inventory.totalExpectedBalanceFen, 0);
  assert.equal(report.inventory.totalRetFen, 510);
  assert.equal(report.inventory.totalUsedFen, 510);
  assert.equal(report.inventory.totalBalanceDriftFen, 0);
  assert.equal(report.emptyTableCutover.totalAnomalyCount, 0);
  assert.equal(report.emptyTableCutover.allLegacyKeysZero, false);
  assert.equal(report.emptyTableCutover.hasZeroBalanceWithHistory, true);
  assert.equal(report.emptyTableCutover.eligibleForOneStepCutover, false);
  assert.equal(report.emptyTableCutover.recommendation, "four_step_hot_migration");
  assert.equal(report.weavers.length, 1);
  assert.equal(report.weavers[0]?.zeroBalanceWithHistory, true);
  assert.equal(report.weavers[0]?.ledgerYarnPoolBalanceFen, 510);
  assert.equal(report.weavers[0]?.accountSnapshotYarnPoolFen, 510);

  const md = formatPrepaidYarnAuditMarkdown(report);
  assert.ok(md.includes("four_step_hot_migration"));
  assertReportDesensitized(report, ["usr_w_hist0", "pkg_hist0_1", "pkg_hist0_2", "ZJ26002", "周清零", "13800138002"]);
  assertReportDesensitized(md, ["usr_w_hist0", "pkg_hist0_1", "pkg_hist0_2", "ZJ26002", "周清零"]);
});

test("PR-02a [3/4 partial offset then re-return]: reconciles priorLedger + priorUsed re-return and subsequent partial reuse with zero drift", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }));
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-BIG-01", { craftFeeFen: asFen(4000), yarnPoolAccrualFen: asFen(800) }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_part", { weaverNo: "ZJ26003" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_part_1", { totalPaidFen: asFen(5800) }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_part_2", { skuCode: asSkuCode("TZ-BIG-01"), totalPaidFen: asFen(8800) }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_part_3", { totalPaidFen: asFen(5800) }));
  await db.seedBatch(async () => {
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_part_1", {
        channel: "douyin_online",
        orderIds: [asOrderId("ord_part_1")],
        assignedWeaverId: asUserId("usr_w_part"),
        status: "shipped",
        shippedAt: T0,
        itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
      }),
    );
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_part_1", { status: "in_transit" }));
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_part_2", {
        channel: "douyin_online",
        orderIds: [asOrderId("ord_part_2")],
        assignedWeaverId: asUserId("usr_w_part"),
        status: "shipped",
        isReadyStockReuse: true,
        shippedAt: T0 + 2000,
        itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-BIG-01"), craftFeeFen: asFen(4000), yarnPoolAccrualFen: asFen(800) })],
      }),
    );
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_part_2", { status: "in_transit" }));
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_part_3", {
        channel: "douyin_online",
        orderIds: [asOrderId("ord_part_3")],
        assignedWeaverId: asUserId("usr_w_part"),
        status: "shipped",
        isReadyStockReuse: true,
        shippedAt: T0 + 4000,
        itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
      }),
    );
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_part_3", { status: "in_transit" }));
  });

  await db.transaction((tx) =>
    accrueYarnOnShippedTx(tx, { packageId: "pkg_part_1", weaverId: "usr_w_part", yarnPoolAccrualFen: asFen(510), nowUtcMs: T0 }),
  );
  await db.transaction((tx) =>
    accrueYarnOnShippedTx(tx, { packageId: "pkg_part_2", weaverId: "usr_w_part", yarnPoolAccrualFen: asFen(290), nowUtcMs: T0 + 2000 }),
  );
  await db.insert(COLLECTIONS.REFUNDS, {
    _id: "ref_part_2" as never,
    orderId: asOrderId("ord_part_2"),
    packageId: asPackageId("pkg_part_2"),
    channel: "douyin_online",
    trigger: "in_transit_intercept",
    autoApproved: false,
    amountFen: asFen(8800),
    weaverCraftPolicy: "keep_as_stock",
    status: "succeeded",
    operatorId: "usr_admin",
    reason: "legacy partial re-return",
    version: 1,
    createdAt: T0 + 3000,
    completedAt: T0 + 3000,
  });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_ret:pkg_part_1", value: { packageId: "pkg_part_1", weaverId: "usr_w_part", amountFen: 510 }, updatedAt: T0 + 1000 });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_used:pkg_part_2", value: { packageId: "pkg_part_2", weaverId: "usr_w_part", usedFen: 510 }, updatedAt: T0 + 2000 });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_ret:pkg_part_2", value: { packageId: "pkg_part_2", weaverId: "usr_w_part", amountFen: 800 }, updatedAt: T0 + 3000 });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_used:pkg_part_3", value: { packageId: "pkg_part_3", weaverId: "usr_w_part", usedFen: 510 }, updatedAt: T0 + 4000 });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_bal:usr_w_part", value: { weaverId: "usr_w_part", balanceFen: 290 }, updatedAt: T0 + 4000 });

  const acc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_part"));
  assert.equal(acc?.yarnPoolBalanceFen, asFen(800));
  assert.equal((await reconcileAllWeaverAccounts(db)).ok, true);

  const ro = makeStrictReadOnlyDbProxy(db);
  const report = auditPrepaidYarnSnapshot(await collectPrepaidYarnSnapshotFromReadOnlyDb(ro.db), { maskSalt: "salt_part" });

  assert.equal(report.emptyTableCutover.totalAnomalyCount, 0);
  assert.equal(report.inventory.balKeyCount, 1);
  assert.equal(report.inventory.retKeyCount, 2);
  assert.equal(report.inventory.usedKeyCount, 2);
  assert.equal(report.inventory.totalRetFen, 1310);
  assert.equal(report.inventory.totalUsedFen, 1020);
  assert.equal(report.inventory.totalActualBalanceFen, 290);
  assert.equal(report.inventory.totalExpectedBalanceFen, 290);
  assert.equal(report.inventory.totalBalanceDriftFen, 0);
  const pkg2 = report.packages.find((p) => p.retFen === 800 && p.usedFen === 510);
  assert.ok(pkg2, "pkg_part_2 must show both partial offset (510), net ledger accrual (290), and full re-return (800)");
  assert.equal(pkg2!.accrueYarnLedgerFen, 290);
  assert.equal(pkg2!.effectivePriorYarnFen, 800);
  assert.equal(pkg2!.hasInTransitInterceptRefund, true);
  assertReportDesensitized(report, ["usr_w_part", "pkg_part_1", "pkg_part_2", "pkg_part_3"]);
});

test("PR-02a [4/4 merged package split]: resolves split return target back to parent accrual, supports second return of surviving sibling, and handles merged reuse split", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }));
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-PAPA-01", { craftFeeFen: asFen(1800), yarnPoolAccrualFen: asFen(300) }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_split", { weaverNo: "ZJ26004" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_sp_1", { externalOrderId: "DY_SP_1", skuCode: asSkuCode("TZ-SASA-01"), totalPaidFen: asFen(5800) }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_sp_2", { externalOrderId: "DY_SP_2", skuCode: asSkuCode("TZ-PAPA-01"), totalPaidFen: asFen(3800) }));
  await db.seedBatch(async () => {
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_merged_parent", {
        channel: "douyin_online",
        doudianShopId: "D1",
        orderIds: [asOrderId("ord_sp_1"), asOrderId("ord_sp_2")],
        externalOrderIds: ["DY_SP_1", "DY_SP_2"],
        assignedWeaverId: asUserId("usr_w_split"),
        status: "shipped",
        shippedAt: T0,
        aftersaleState: "in_transit_intercept",
        confirmedRefundOrderIds: ["DY_SP_1"],
        aftersaleOrderIds: ["DY_SP_1"],
        itemsSnapshot: [
          mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }),
          mkSnap({ skuCode: asSkuCode("TZ-PAPA-01"), craftFeeFen: asFen(1800), yarnPoolAccrualFen: asFen(300) }),
        ],
      }),
    );
    await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: asExternalOrderIndexId("douyin_online:DY_SP_1"), orderId: asOrderId("ord_sp_1"), packageId: asPackageId("pkg_merged_parent"), createdAt: T0 });
    await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: asExternalOrderIndexId("douyin_online:DY_SP_2"), orderId: asOrderId("ord_sp_2"), packageId: asPackageId("pkg_merged_parent"), createdAt: T0 });
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_merged_parent", { status: "in_transit" }));
  });

  await db.transaction((tx) =>
    accrueYarnOnShippedTx(tx, {
      packageId: "pkg_merged_parent",
      weaverId: "usr_w_split",
      yarnPoolAccrualFen: asFen(810),
      nowUtcMs: T0,
    }),
  );

  await resolveInTransitReturn(db, {
    packageId: "pkg_merged_parent",
    adminUserId: "usr_admin",
    outcome: "return_to_weaver_stock",
    nowUtcMs: T0 + 1000,
  });
  const splitChildDoc = (await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p._id !== "pkg_merged_parent"))[0]!;
  await db.put(COLLECTIONS.CONFIG, { _id: `yarn_prepaid_ret:${splitChildDoc._id}`, value: { packageId: splitChildDoc._id, weaverId: "usr_w_split", amountFen: 510 }, updatedAt: T0 + 1000 });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_bal:usr_w_split", value: { weaverId: "usr_w_split", balanceFen: 510 }, updatedAt: T0 + 1000 });

  const ro1 = makeStrictReadOnlyDbProxy(db);
  const report1 = auditPrepaidYarnSnapshot(await collectPrepaidYarnSnapshotFromReadOnlyDb(ro1.db), { maskSalt: "salt_split" });
  assert.equal(report1.emptyTableCutover.totalAnomalyCount, 0);
  assert.equal(report1.inventory.splitReturnPackageCount, 1);
  assert.equal(report1.inventory.retKeyCount, 1);
  assert.equal(report1.inventory.totalRetFen, 510);
  assert.equal(report1.inventory.totalActualBalanceFen, 510);
  assert.equal(report1.inventory.totalExpectedBalanceFen, 510);
  assert.equal(report1.inventory.totalBalanceDriftFen, 0);
  const splitChildView = report1.packages.find((p) => p.isSplitChild);
  const parentView = report1.packages.find((p) => !p.isSplitChild && p.accrueYarnLedgerFen === 810);
  assert.ok(splitChildView && parentView);
  assert.equal(splitChildView!.sourcePackageMask, parentView!.packageMask);
  assert.equal(splitChildView!.retFen, 510);
  assert.equal(splitChildView!.effectivePriorYarnFen, 810);

  // Also return the surviving sibling item on pkg_merged_parent -> total returned 510 + 300 = 810 <= 810
  await resolveInTransitReturn(db, {
    packageId: "pkg_merged_parent",
    adminUserId: "usr_admin",
    outcome: "return_to_weaver_stock",
    nowUtcMs: T0 + 2000,
  });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_ret:pkg_merged_parent", value: { packageId: "pkg_merged_parent", weaverId: "usr_w_split", amountFen: 300 }, updatedAt: T0 + 2000 });
  await db.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_bal:usr_w_split", value: { weaverId: "usr_w_split", balanceFen: 810 }, updatedAt: T0 + 2000 });
  const ro2 = makeStrictReadOnlyDbProxy(db);
  const report2 = auditPrepaidYarnSnapshot(await collectPrepaidYarnSnapshotFromReadOnlyDb(ro2.db), { maskSalt: "salt_split" });
  assert.equal(report2.emptyTableCutover.totalAnomalyCount, 0);
  assert.equal(report2.inventory.retKeyCount, 2);
  assert.equal(report2.inventory.totalRetFen, 810);
  assert.equal(report2.inventory.totalActualBalanceFen, 810);
  assert.equal(report2.inventory.totalBalanceDriftFen, 0);
  assertReportDesensitized(report2, ["usr_w_split", "pkg_merged_parent", "ord_sp_1", "ord_sp_2"]);

  // Merged ready-stock reuse package partial split: parent has used=510 + accrue_yarn=300, split child detaches 510
  const dbReuseSplit = new InMemoryDb();
  await dbReuseSplit.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }));
  await dbReuseSplit.put(COLLECTIONS.STYLES, mkStyle("TZ-PAPA-01", { craftFeeFen: asFen(1800), yarnPoolAccrualFen: asFen(300) }));
  await dbReuseSplit.put(COLLECTIONS.USERS, mkWeaver("usr_w_rs", { weaverNo: "ZJ26005" }));
  await dbReuseSplit.insert(COLLECTIONS.ORDERS, mkOrder("ord_rs_0", { externalOrderId: "DY_RS_0", totalPaidFen: asFen(5800) }));
  await dbReuseSplit.insert(COLLECTIONS.ORDERS, mkOrder("ord_rs_1", { externalOrderId: "DY_RS_1", skuCode: asSkuCode("TZ-SASA-01"), totalPaidFen: asFen(5800) }));
  await dbReuseSplit.insert(COLLECTIONS.ORDERS, mkOrder("ord_rs_2", { externalOrderId: "DY_RS_2", skuCode: asSkuCode("TZ-PAPA-01"), totalPaidFen: asFen(3800) }));
  await dbReuseSplit.seedBatch(async () => {
    await seedDoc(
      dbReuseSplit,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_rs_0", {
        channel: "douyin_online",
        orderIds: [asOrderId("ord_rs_0")],
        assignedWeaverId: asUserId("usr_w_rs"),
        status: "shipped",
        shippedAt: T0,
        itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) })],
      }),
    );
    await dbReuseSplit.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_rs_0", { status: "in_transit" }));
    await seedDoc(
      dbReuseSplit,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg("pkg_rs_merged", {
        channel: "douyin_online",
        doudianShopId: "D1",
        orderIds: [asOrderId("ord_rs_1"), asOrderId("ord_rs_2")],
        externalOrderIds: ["DY_RS_1", "DY_RS_2"],
        assignedWeaverId: asUserId("usr_w_rs"),
        status: "shipped",
        isReadyStockReuse: true,
        shippedAt: T0 + 5000,
        aftersaleState: "in_transit_intercept",
        confirmedRefundOrderIds: ["DY_RS_1"],
        aftersaleOrderIds: ["DY_RS_1"],
        itemsSnapshot: [
          mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(510) }),
          mkSnap({ skuCode: asSkuCode("TZ-PAPA-01"), craftFeeFen: asFen(1800), yarnPoolAccrualFen: asFen(300) }),
        ],
      }),
    );
    await dbReuseSplit.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: asExternalOrderIndexId("douyin_online:DY_RS_1"), orderId: asOrderId("ord_rs_1"), packageId: asPackageId("pkg_rs_merged"), createdAt: T0 });
    await dbReuseSplit.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: asExternalOrderIndexId("douyin_online:DY_RS_2"), orderId: asOrderId("ord_rs_2"), packageId: asPackageId("pkg_rs_merged"), createdAt: T0 });
    await dbReuseSplit.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_rs_merged", { status: "in_transit" }));
  });
  await dbReuseSplit.transaction((tx) =>
    accrueYarnOnShippedTx(tx, { packageId: "pkg_rs_0", weaverId: "usr_w_rs", yarnPoolAccrualFen: asFen(510), nowUtcMs: T0 }),
  );
  await resolveInTransitReturn(dbReuseSplit, {
    packageId: "pkg_rs_0",
    adminUserId: "usr_admin",
    outcome: "return_to_weaver_stock",
    nowUtcMs: T0 + 1000,
  });
  await dbReuseSplit.transaction((tx) =>
    accrueYarnOnShippedTx(tx, {
      packageId: "pkg_rs_merged",
      weaverId: "usr_w_rs",
      yarnPoolAccrualFen: asFen(810),
      isReadyStockReuse: true,
      nowUtcMs: T0 + 5000,
    }),
  );
  await resolveInTransitReturn(dbReuseSplit, {
    packageId: "pkg_rs_merged",
    adminUserId: "usr_admin",
    outcome: "return_to_weaver_stock",
    nowUtcMs: T0 + 6000,
  });
  const rsSplitChild = (await dbReuseSplit.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p._id !== "pkg_rs_0" && p._id !== "pkg_rs_merged"))[0]!;
  await dbReuseSplit.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_ret:pkg_rs_0", value: { packageId: "pkg_rs_0", weaverId: "usr_w_rs", amountFen: 510 }, updatedAt: T0 + 1000 });
  await dbReuseSplit.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_used:pkg_rs_merged", value: { packageId: "pkg_rs_merged", weaverId: "usr_w_rs", usedFen: 510 }, updatedAt: T0 + 5000 });
  await dbReuseSplit.put(COLLECTIONS.CONFIG, { _id: `yarn_prepaid_ret:${rsSplitChild._id}`, value: { packageId: rsSplitChild._id, weaverId: "usr_w_rs", amountFen: 510 }, updatedAt: T0 + 6000 });
  await dbReuseSplit.put(COLLECTIONS.CONFIG, { _id: "yarn_prepaid_bal:usr_w_rs", value: { weaverId: "usr_w_rs", balanceFen: 510 }, updatedAt: T0 + 6000 });
  const reportRs = auditPrepaidYarnSnapshot(await collectPrepaidYarnSnapshotFromReadOnlyDb(makeStrictReadOnlyDbProxy(dbReuseSplit).db), { maskSalt: "salt_rs" });
  assert.equal(reportRs.emptyTableCutover.totalAnomalyCount, 0);
  assert.equal(reportRs.inventory.totalRetFen, 1020);
  assert.equal(reportRs.inventory.totalUsedFen, 510);
  assert.equal(reportRs.inventory.totalActualBalanceFen, 510);
  assert.equal(reportRs.inventory.totalBalanceDriftFen, 0);

  // Tampered split-group overflow: split child + parent total ret (510 + 300 = 810) exceeds parent's actual prior yarn (700)
  const snapTampered = await collectPrepaidYarnSnapshotFromReadOnlyDb(makeStrictReadOnlyDbProxy(db).db);
  const tamperedEntries = snapTampered.ledgerEntries.map((e) =>
    e._id === "accrue_yarn:pkg_merged_parent"
      ? {
          ...e,
          lines: [
            { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: asFen(700), creditFen: asFen(0) },
            { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: "usr_w_split", debitFen: asFen(0), creditFen: asFen(700) },
          ],
        }
      : e,
  );
  const overflowReport = auditPrepaidYarnSnapshot({ ...snapTampered, ledgerEntries: tamperedEntries }, { maskSalt: "salt_split_ovf" });
  assert.ok(
    overflowReport.anomalies.discrepancies.some((d) => d.kind === "return_exceeds_cap" && d.actualFen === 810 && d.expectedFen === 700),
    "Split group total return exceeding parent prior yarn must be flagged as return_exceeds_cap",
  );
});

test("PR-02a anomalies: detects duplicates, negatives, malformed keys, orphans, balance drift, and cap overflow without leaking raw IDs", () => {
  const pkgValid = mkPkg("pkg_ok_1", {
    assignedWeaverId: asUserId("usr_w_a"),
    status: "shipped",
    isReadyStockReuse: false,
    itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), yarnPoolAccrualFen: asFen(510) })],
  });
  const pkgReuse = mkPkg("pkg_reuse_bad", {
    assignedWeaverId: asUserId("usr_w_a"),
    status: "shipped",
    isReadyStockReuse: true,
    itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), yarnPoolAccrualFen: asFen(510) })],
  });
  const pkgNoAccrue = mkPkg("pkg_no_accrue", {
    assignedWeaverId: asUserId("usr_w_b"),
    status: "cancelled_made",
    itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), yarnPoolAccrualFen: asFen(510) })],
  });
  const dupAcc1: WeaverAccountDoc = {
    _id: weaverAccountId("usr_w_a"),
    userId: asUserId("usr_w_a"),
    yarnPoolBalanceFen: asFen(510),
    payableBalanceFen: asFen(0),
    depositFen: asFen(0),
    version: 1,
    updatedAt: T0,
  };

  const report = auditPrepaidYarnSnapshot(
    {
      configDocs: [
        // duplicate _id + drift
        { _id: "yarn_prepaid_bal:usr_w_a", value: { weaverId: "usr_w_a", balanceFen: 999 } },
        { _id: "yarn_prepaid_bal:usr_w_a", value: { weaverId: "usr_w_a", balanceFen: 999 } },
        // duplicate logical key via whitespace + negative
        { _id: "yarn_prepaid_bal: usr_w_a ", value: { weaverId: "usr_w_a", balanceFen: -50 } },
        // bal without history
        { _id: "yarn_prepaid_bal:usr_w_orphan_bal", value: { weaverId: "usr_w_orphan_bal", balanceFen: 300 } },
        // used on non-reuse + weaver mismatch + over package yarn
        { _id: "yarn_prepaid_used:pkg_ok_1", value: { packageId: "pkg_ok_1", weaverId: "usr_w_other", usedFen: 700 } },
        // used missing package + negative
        { _id: "yarn_prepaid_used:pkg_ghost_used", value: { packageId: "pkg_ghost_used", weaverId: "usr_w_b", usedFen: -10 } },
        // used partial mismatch on shipped reuse package
        { _id: "yarn_prepaid_used:pkg_reuse_bad", value: { packageId: "pkg_reuse_bad", weaverId: "usr_w_a", usedFen: 200 } },
        // ret missing package
        { _id: "yarn_prepaid_ret:pkg_ghost_ret", value: { packageId: "pkg_ghost_ret", weaverId: "usr_w_b", amountFen: 510 } },
        // ret without prior accrual
        { _id: "yarn_prepaid_ret:pkg_no_accrue", value: { packageId: "pkg_no_accrue", weaverId: "usr_w_b", amountFen: 510 } },
        // ret exceeding restock cap on pkg_ok_1
        { _id: "yarn_prepaid_ret:pkg_ok_1", value: { packageId: "pkg_ok_1", weaverId: "usr_w_a", amountFen: 600 } },
        // malformed keys: unknown prefix, empty suffix, fractional amount, key/payload mismatch, top/value conflict
        { _id: "yarn_prepaid_legacy:foo", value: { balanceFen: 100 } },
        { _id: "yarn_prepaid_bal:", value: { balanceFen: 100 } },
        { _id: "yarn_prepaid_bal:usr_w_mal", balanceFen: 100, value: { weaverId: "usr_w_wrong", balanceFen: 12.5 } },
      ],
      ledgerEntries: [
        {
          _id: "accrue_yarn:pkg_ok_1" as never,
          eventType: "yarn_accrue_ship",
          bizId: "pkg_ok_1",
          payeeId: "usr_w_a",
          lines: [
            { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: asFen(510), creditFen: asFen(0) },
            { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: "usr_w_a", debitFen: asFen(0), creditFen: asFen(510) },
          ],
          memo: "test",
          createdAt: T0,
        },
      ],
      orderPackages: [pkgValid, pkgReuse, pkgNoAccrue],
      styles: [mkStyle("TZ-SASA-01", { yarnPoolAccrualFen: asFen(510) })],
      weaverAccounts: [dupAcc1, { ...dupAcc1 }],
    },
    { maskSalt: "salt_anom" },
  );

  assert.equal(report.emptyTableCutover.eligibleForOneStepCutover, false);
  assert.equal(report.emptyTableCutover.recommendation, "blocked_resolve_anomalies_first");
  assert.ok(report.anomalies.duplicates.some((d) => d.kind === "duplicate_config_id"));
  assert.ok(report.anomalies.duplicates.some((d) => d.kind === "duplicate_logical_key"));
  assert.ok(report.anomalies.duplicates.some((d) => d.kind === "duplicate_weaver_account"));
  assert.ok(report.anomalies.negatives.some((n) => n.keyKind === "bal" && n.rawValue === -50));
  assert.ok(report.anomalies.negatives.some((n) => n.keyKind === "used" && n.rawValue === -10));
  assert.ok(report.anomalies.malformed.some((m) => m.kind === "unknown_prefix"));
  assert.ok(report.anomalies.malformed.some((m) => m.kind === "empty_key_suffix"));
  assert.ok(report.anomalies.malformed.some((m) => m.kind === "invalid_amount"));
  assert.ok(report.anomalies.malformed.some((m) => m.kind === "key_payload_mismatch"));
  assert.ok(report.anomalies.malformed.some((m) => m.kind === "top_level_value_conflict"));
  assert.ok(report.anomalies.orphans.some((o) => o.kind === "used_missing_package"));
  assert.ok(report.anomalies.orphans.some((o) => o.kind === "ret_missing_package"));
  assert.ok(report.anomalies.orphans.some((o) => o.kind === "used_on_non_reuse_package"));
  assert.ok(report.anomalies.orphans.some((o) => o.kind === "used_weaver_mismatch"));
  assert.ok(report.anomalies.orphans.some((o) => o.kind === "ret_without_prior_accrual"));
  assert.ok(report.anomalies.orphans.some((o) => o.kind === "bal_without_history"));
  assert.ok(report.anomalies.orphans.some((o) => o.kind === "history_without_bal"));
  assert.ok(report.anomalies.discrepancies.some((d) => d.kind === "weaver_balance_drift"));
  assert.ok(report.anomalies.discrepancies.some((d) => d.kind === "over_consumed_prepaid"));
  assert.ok(report.anomalies.discrepancies.some((d) => d.kind === "package_accrual_offset_mismatch"));
  assert.ok(report.anomalies.discrepancies.some((d) => d.kind === "return_exceeds_cap"));

  assertReportDesensitized(report, [
    "usr_w_a",
    "usr_w_b",
    "usr_w_other",
    "usr_w_orphan_bal",
    "usr_w_mal",
    "usr_w_wrong",
    "pkg_ok_1",
    "pkg_reuse_bad",
    "pkg_ghost_used",
    "pkg_ghost_ret",
    "pkg_no_accrue",
  ]);
});

test("PR-02a loaders, TCB read-only guardrail, CLI args, and LIAB_YARN_PREPAID_RETURN accounting spec vs docs/05 F-4", () => {
  // Accounting spec verification
  assert.equal(PREPAID_YARN_ACCOUNTING_SPEC.accountCode, "LIAB_YARN_PREPAID_RETURN");
  assert.equal(PREPAID_YARN_ACCOUNTING_SPEC.accountNature, "contra_liability");
  assert.equal(PREPAID_YARN_ACCOUNTING_SPEC.normalSide, "debit");
  assert.equal(PREPAID_YARN_ACCOUNTING_SPEC.entries.inTransitReturnToWeaverStock.debit, "LIAB_YARN_PREPAID_RETURN");
  assert.equal(PREPAID_YARN_ACCOUNTING_SPEC.entries.inTransitReturnToWeaverStock.credit, LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST);
  assert.equal(PREPAID_YARN_ACCOUNTING_SPEC.entries.readyStockReuseOffset.debit, LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST);
  assert.equal(PREPAID_YARN_ACCOUNTING_SPEC.entries.readyStockReuseOffset.credit, "LIAB_YARN_PREPAID_RETURN");
  assert.ok(PREPAID_YARN_ACCOUNTING_SPEC.docs05F4Boundary.includes("quality_defect"));

  // TCB read-only guard refuses any write CommandType or non-find payload
  assert.doesNotThrow(() =>
    assertReadOnlyTcbCommands([
      { TableName: "config", CommandType: "QUERY", Command: JSON.stringify({ find: "config", filter: {}, sort: { _id: 1 }, skip: 0, limit: 100 }) },
    ]),
  );
  assert.throws(
    () => assertReadOnlyTcbCommands([{ TableName: "config", CommandType: "UPDATE" as never, Command: JSON.stringify({ update: "config" }) }]),
    /non-QUERY/i,
  );
  assert.throws(
    () => assertReadOnlyTcbCommands([{ TableName: "config", CommandType: "QUERY", Command: JSON.stringify({ find: "config", delete: "config" }) }]),
    /disallowed TCB query key/i,
  );

  // TCB pagination works read-only and fails closed on page cap truncation
  const queriedTables: string[] = [];
  const tcbSnap = loadPrepaidYarnSnapshotFromTcb({
    envId: "cloud1-test-env",
    pageSize: 2,
    maxPagesPerCollection: 5,
    execQuery: (args) => {
      const cmdIdx = args.indexOf("--command");
      const cmdArr = JSON.parse(args[cmdIdx + 1]!) as Array<{ TableName: string; CommandType: string; Command: string }>;
      assert.equal(cmdArr[0]?.CommandType, "QUERY");
      const inner = JSON.parse(cmdArr[0]!.Command) as { find: string; skip: number };
      queriedTables.push(`${inner.find}:${inner.skip}`);
      if (inner.find === COLLECTIONS.CONFIG && inner.skip === 0) {
        return JSON.stringify({ Data: [JSON.stringify({ _id: "yarn_prepaid_bal:usr_tcb_1", value: { balanceFen: 0 } })] });
      }
      return JSON.stringify({ Data: [] });
    },
  });
  assert.equal(tcbSnap.configDocs.length, 1);
  assert.ok(queriedTables.includes("config:0"));

  assert.throws(
    () =>
      loadPrepaidYarnSnapshotFromTcb({
        envId: "cloud1-test-env",
        pageSize: 1,
        maxPagesPerCollection: 1,
        execQuery: () => JSON.stringify({ Data: [JSON.stringify({ _id: "yarn_prepaid_bal:usr_full" })] }),
      }),
    /hit maxPages=1/i,
  );
  assert.throws(
    () =>
      loadPrepaidYarnSnapshotFromTcb({
        envId: "cloud1-test-env",
        execQuery: () => JSON.stringify({ unexpectedField: { ok: true } }),
      }),
    /Unrecognized read-only TCB output shape/i,
  );
  assert.throws(
    () =>
      loadPrepaidYarnSnapshotFromTcb({
        envId: "cloud1-test-env",
        execQuery: () => JSON.stringify({ Response: { Error: { Code: "AuthFailure", Message: "denied" } } }),
      }),
    /error envelope/i,
  );

  // db.json and export-dir (.json array + CloudBase NDJSON in .json + .jsonl) loaders
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr02a-"));
  try {
    const dbJsonPath = path.join(tmpDir, "db.json");
    fs.writeFileSync(
      dbJsonPath,
      JSON.stringify({
        collections: {
          config: [{ _id: "finance", value: { legalEntityId: "sole_prop" } }],
          ledgerEntries: [],
          orderPackages: [],
        },
      }),
      "utf8",
    );
    const fromDbJson = loadPrepaidYarnSnapshotFromDbJson(dbJsonPath);
    const dbReport = auditPrepaidYarnSnapshot(fromDbJson, { maskSalt: "salt_tmp", sourceLabel: "tmp:db.json" });
    assert.equal(dbReport.emptyTableCutover.eligibleForOneStepCutover, true);

    const exportDir = path.join(tmpDir, "export");
    fs.mkdirSync(exportDir);
    fs.writeFileSync(
      path.join(exportDir, "config.json"),
      `${JSON.stringify({ _id: "yarn_prepaid_bal:usr_exp_1", value: { balanceFen: 0 } })}\n${JSON.stringify({ _id: "finance", value: {} })}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(exportDir, "ledgerEntries.jsonl"), "", "utf8");
    fs.writeFileSync(path.join(exportDir, "orderPackages.json"), "[]", "utf8");
    const fromExport = loadPrepaidYarnSnapshotFromExportDir(exportDir);
    assert.equal(fromExport.configDocs.length, 2);

    // Execute standalone CLI end-to-end on clean db.json (exit 0) and anomalous export-dir (exit 2 with --fail-on-anomaly)
    const scriptPath = path.resolve(process.cwd(), "scripts/audit-prepaid-yarn.ts");
    const cliClean = spawnSync(process.execPath, [scriptPath, "--db-file", dbJsonPath, "--fail-on-anomaly", "--salt", "cli_salt"], { encoding: "utf8" });
    assert.equal(cliClean.status, 0, cliClean.stderr);
    const cliCleanReport = JSON.parse(cliClean.stdout) as { emptyTableCutover: { eligibleForOneStepCutover: boolean }; writesPerformed: number };
    assert.equal(cliCleanReport.writesPerformed, 0);
    assert.equal(cliCleanReport.emptyTableCutover.eligibleForOneStepCutover, true);

    const cliAnom = spawnSync(process.execPath, [scriptPath, "--export-dir", exportDir, "--fail-on-anomaly", "--salt", "cli_salt"], { encoding: "utf8" });
    assert.equal(cliAnom.status, 2, "bal_without_history anomaly must exit 2 when --fail-on-anomaly is set");
    const cliAnomReport = JSON.parse(cliAnom.stdout) as { emptyTableCutover: { recommendation: string; totalAnomalyCount: number } };
    assert.equal(cliAnomReport.emptyTableCutover.recommendation, "blocked_resolve_anomalies_first");
    assert.ok(cliAnomReport.emptyTableCutover.totalAnomalyCount >= 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // CLI arg validation
  assert.deepEqual(parseAuditCliArgs(["--db-file", "/tmp/x.json", "--markdown", "--fail-on-anomaly"]), {
    dbFile: "/tmp/x.json",
    format: "markdown",
    failOnAnomaly: true,
    help: false,
  });
  assert.throws(() => parseAuditCliArgs(["--db-file", "a", "--export-dir", "b"]), /at most one source/i);
  assert.throws(() => parseAuditCliArgs(["--db-file"]), /Missing value/i);
  assert.throws(() => parseAuditCliArgs(["--format", "xml"]), /Invalid --format/i);
});
