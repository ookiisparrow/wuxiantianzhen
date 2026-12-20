import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS, HOUR_MS, asFen, asLedgerEntryId,
  type LedgerEntryDoc, type OrderPackageDoc, type PackageItemSnapshot, type SystemConfigDoc, type YarnCatalogDoc, asSkuCode, asYarnCode,
} from "@wxtz/shared";
import {
  confirmPackageSigned,
  externalOrderIndexId,
  holdPackageByAdmin,
  releaseManualHoldPackage,
  shipmentId,
} from "../index.ts";
import {
  T0, createHarness, mkOrder, mkPkg, mkShipment, mkWeaver, patchDoc, putMany, seedCatalog,
} from "./_helpers.ts";

const mkItem = (skuCode: string, skuName: string): PackageItemSnapshot => ({
  skuCode: asSkuCode(skuCode),
  skuName,
  qty: 1,
  standardMin: 60,
  craftFeeFen: asFen(1500),
  materialCostFen: asFen(300),
  yarnPoolAccrualFen: asFen(200),
  weaverShipShareFen: asFen(0),
  saleType: "made_to_order",
  yarnBomSnapshot: [{ yarnCode: asYarnCode("YARN-WHITE-01"), consumedG: 20 }],
});

test("R5-M2 & M5 & M8: holdPackage -> releaseManualHold restores previous status and blocks release when aftersale freeze appears", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-PAPA-01" });
  const weaver = mkWeaver("usr_w_r5_1", { weaverNo: "ZJ26501", doudianAddrSyncState: "synced", pool: "live" });
  const ord = mkOrder("ord_r5_hold_1", { channel: "douyin_online", externalOrderId: "6965000000000050001" });
  const pkg = mkPkg("pkg_r5_hold_1", {
    channel: "douyin_online",
    status: "ready_to_ship",
    assignedWeaverId: weaver._id,
    bagQrCode: "BAG-R5-001",
    orderIds: [ord._id],
    externalOrderIds: [ord.externalOrderId!],
    itemsSnapshot: [mkItem("TZ-SASA-01", "萨萨小狗")],
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ORDERS, ord],
    [COLLECTIONS.ORDER_PACKAGES, pkg],
  ]);

  const held = await holdPackageByAdmin(h.db, { packageId: pkg._id, reason: "人工核对挂起", operatorId: "admin_1", nowUtcMs: T0 + 1000 });
  assert.equal(held.package.status, "manual_hold");
  assert.equal(held.package.preHoldStatus, "ready_to_ship");

  const released = await releaseManualHoldPackage(h.db, { packageId: pkg._id, adminUserId: "admin_1", reason: "核对无误放行", nowUtcMs: T0 + 2000 });
  assert.equal(released.package.status, "ready_to_ship");
  assert.equal(released.package.preHoldStatus, undefined);

  // Re-hold and add an active aftersale freeze -> releaseManualHold must refuse
  await holdPackageByAdmin(h.db, { packageId: pkg._id, reason: "再次挂起", operatorId: "admin_1", nowUtcMs: T0 + 3000 });
  const curHeld = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.ok(curHeld);
  await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, curHeld._id, { aftersaleState: "pending_review", version: curHeld.version + 1 });
  await assert.rejects(
    () => releaseManualHoldPackage(h.db, { packageId: pkg._id, adminUserId: "admin_1", nowUtcMs: T0 + 4000 }),
    /售后|冻结|退单/,
  );
});

test("R5-M3 & M4: Douyin waybill shipped accrues yarn immediately once, and subsequent confirmPackageSigned does not double-accrue", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-PAPA-01" });
  const weaver = mkWeaver("usr_w_r5_2", { weaverNo: "ZJ26502", doudianAddrSyncState: "synced", pool: "live" });
  const ord = mkOrder("ord_r5_ship_1", { channel: "douyin_online", externalOrderId: "6965000000000050002" });
  const pkg = mkPkg("pkg_r5_ship_1", {
    channel: "douyin_online",
    status: "ready_to_ship",
    assignedWeaverId: weaver._id,
    orderIds: [ord._id],
    externalOrderIds: [ord.externalOrderId!],
    itemsSnapshot: [mkItem("TZ-SASA-01", "萨萨小狗")],
  });
  const ship = mkShipment(pkg._id, { status: "pickup_scheduled", fulfillMode: "douyin_online", trackingNo: "YT758888999001" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ORDERS, ord],
    [COLLECTIONS.ORDER_PACKAGES, pkg],
    [COLLECTIONS.SHIPMENTS, ship],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", ord.externalOrderId!), channel: "douyin_online", externalOrderId: ord.externalOrderId!, orderId: ord._id, packageId: pkg._id, createdAt: T0, updatedAt: T0, version: 1 }],
  ]);

  await h.admin("admin.importDouyinLogistics", {
    rows: [{
      externalOrderId: ord.externalOrderId!,
      trackingNo: "YT758888999001",
      carrierCode: "yuantong",
      pickedUpAtMs: T0 + 4500,
    }],
  }, T0 + 5000);

  const yarnEntryAfterShip = await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId(`accrue_yarn:${pkg._id}`));
  assert.ok(yarnEntryAfterShip, "expected accrue_yarn ledger entry immediately on Douyin ship");
  const allYarnAfterShip = (await h.db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, {})).filter((e) => e._id === `accrue_yarn:${pkg._id}`);
  assert.equal(allYarnAfterShip.length, 1);

  await confirmPackageSigned(h.db, { packageId: pkg._id, now: T0 + 2 * HOUR_MS });
  const allYarnAfterSign = (await h.db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, {})).filter((e) => e._id === `accrue_yarn:${pkg._id}`);
  assert.equal(allYarnAfterSign.length, 1);
  assert.equal(((await h.db.get(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id))) as any)?.status, "signed");
});

test("R5-M1 & M7 & M8: commitDouyinImport autoDispatchNow overrides future client dispatchableAtMs, liveSafeStockPlan covers all active styles, and heartbeat tracks criticalHaltSinceAt/riskPausedAt", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-PAPA-01" });
  const weaver = mkWeaver("usr_w_r5_3", { weaverNo: "ZJ26503", doudianAddrSyncState: "synced", pool: "live" });
  await putMany(h.db, [[COLLECTIONS.USERS, weaver]]);

  // M1: admin.commitDouyinCsv with skipCoolingOff: true uses server now (bypassing cooling even when client omits dispatchableAtMs)
  const imp = await h.admin<{ createdPackages: number }>("admin.commitDouyinCsv", {
    orderRows: [{
      externalOrderId: "6965000000000050003",
      skuCode: "TZ-SASA-01",
      qty: 1,
      paidFen: 5800,
      province: "浙江省",
      city: "杭州市",
      maskedName: "林*",
      maskedPhone: "138****0001",
      saleMode: "spot",
    }],
    refundRows: [],
    confirmZeroRefundsToday: true,
    autoDispatchNow: true,
    skipCoolingOff: true,
  }, T0);
  assert.equal(imp.createdPackages, 1);
  const allPkgs = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {});
  const created = allPkgs.find((p) => p.externalOrderIds?.includes("6965000000000050003"));
  assert.ok(created);
  assert.ok((created.dispatchableAt ?? 0) <= T0);

  // M8: liveSafeStockPlan includes all active styles even when shareWeights omits them
  const plan = await h.admin<Record<string, unknown>>(
    "admin.liveSafeStockPlan",
    { horizonDays: 5, shareWeights: { "TZ-SASA-01": 100 } },
    T0 + 60_000,
  );
  assert.ok(plan["TZ-SASA-01"]);
  assert.ok(plan["TZ-PAPA-01"]);

  // M7: workstationHeartbeat resets riskPausedAt on false -> true transition and records/clears criticalHaltSinceAt
  await h.admin("admin.workstationHeartbeat", {
    shopId: "D1",
    riskPaused: true,
    riskReason: "captcha",
    criticalHaltReason: "browser_down",
  }, T0 + 65_000);
  const st1 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
  assert.ok(typeof st1?.value?.riskPausedSinceAt === "number" && st1.value.riskPausedSinceAt > 0);
  assert.ok(typeof st1?.value?.criticalHaltSinceAt === "number" && st1.value.criticalHaltSinceAt > 0);

  await h.admin("admin.workstationHeartbeat", {
    shopId: "D1",
    riskPaused: false,
    criticalHaltReason: "",
  }, T0 + 70_000);
  const st2 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
  assert.equal(st2?.value?.riskPaused, false);
  assert.equal(st2?.value?.criticalHaltSinceAt, null);

  const yarns = await h.db.findWhere<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, {});
  assert.ok(yarns.length >= 1);
});
