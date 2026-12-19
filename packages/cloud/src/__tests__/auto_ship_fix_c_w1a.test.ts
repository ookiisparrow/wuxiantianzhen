import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  asPackageId,
  classifyDoudianAftersaleStage,
  classifyDoudianPreDispatchAction,
  evaluateFourDispatchGates,
  parseDouyinCsvText,
  type DoudianAftersaleClassification,
  type ExternalOrderIndexDoc,
  type OrderPackageDoc,
  type ParcelsReconcileResult,
  type ShipmentDoc,
  type StyleDoc,
  type TicketDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  buildCustomerMergeKey,
  buildDoudianDispatchQueue,
  commitDouyinImport,
  confirmDouyinPickupCancelled,
  deduplicateDouyinLogisticsRows,
  dispatchPoolTick,
  externalOrderIndexId,
  getDoudianCopilotStateSnapshot,
  importDouyinLogisticsCsv,
  isRestockableStyle,
  resolveInTransitReturn,
  shipmentId,
  weaverStockId,
} from "../index.ts";
import { createHarness, mkDyRow, mkOrder, mkPkg, mkShipment, mkStyle, mkWeaver, patchDoc, putMany, seedCatalog, T0 } from "./_helpers.ts";

test("W1A-1 (S1-1 / S6-1): commitDouyinImport same-batch new order + refund (by child or parent ID) atomically cancels or freezes", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const extConfirmed = "6950000000000001001";
  const extPending = "6950000000000001002";
  const singleParentAsExt = "6950000000000001003";
  const childOfSingleParent = "6950000000000001099";
  const siblingParent = "6950000000000001100";
  const siblingRefunded = "6950000000000001101";
  const siblingHealthy = "6950000000000001102";

  await commitDouyinImport(db, {
    orderRows: [
      mkDyRow(extConfirmed, { maskedName: "甲*", maskedPhone: "138****1001" }),
      mkDyRow(extPending, { maskedName: "乙*", maskedPhone: "139****1002" }),
      mkDyRow(singleParentAsExt, { maskedName: "丙*", maskedPhone: "137****1003" }),
      mkDyRow(siblingRefunded, { parentExternalOrderId: siblingParent, maskedName: "丁*", maskedPhone: "136****1100" }),
      mkDyRow(siblingHealthy, { parentExternalOrderId: siblingParent, maskedName: "丁*", maskedPhone: "136****1100" }),
    ],
    refundRows: [
      { externalOrderId: extConfirmed, refundStatus: "refunded", stage: "confirmed", reason: "极速退款" },
      { externalOrderId: extPending, refundStatus: "refunding", stage: "pending_review", reason: "待商家处理" },
      { externalOrderId: childOfSingleParent, parentExternalOrderId: singleParentAsExt, refundStatus: "refunded", stage: "confirmed", reason: "子单退款" },
      { externalOrderId: siblingRefunded, parentExternalOrderId: siblingParent, refundStatus: "refunded", stage: "confirmed", reason: "仅退一个子单" },
    ],
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0,
  });

  const idx1 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extConfirmed));
  const idx2 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extPending));
  const idx3 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", singleParentAsExt));
  const idx4 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", siblingRefunded));
  const idx5 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", siblingHealthy));
  assert.ok(idx1 && idx2 && idx3 && idx4 && idx5);

  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx1.packageId))?.status, "cancelled_full");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx2.packageId))?.aftersaleState, "pending_review");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx3.packageId))?.status, "cancelled_full");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx4.packageId))?.status, "cancelled_full");
  const healthyPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx5.packageId);
  assert.equal(healthyPkg?.status, "confirming");
  assert.equal(healthyPkg?.aftersaleState, undefined);
});

test("W1A-2 (S1-2): archived style on existing indexed order must NOT block new active orders", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  await db.put<StyleDoc>(COLLECTIONS.STYLES, mkStyle("TZ-ARCH-01", { name: "即将归档款", status: "active" }));

  const oldOid = "6950000000000002001";
  const newOid = "6950000000000002002";
  await commitDouyinImport(db, {
    orderRows: [mkDyRow(oldOid, { skuCode: "TZ-ARCH-01", maskedName: "甲*", maskedPhone: "138****2001" })],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0,
  });

  await db.put<StyleDoc>(COLLECTIONS.STYLES, mkStyle("TZ-ARCH-01", { name: "即将归档款", status: "archived" }));

  const res = await commitDouyinImport(db, {
    orderRows: [
      mkDyRow(oldOid, { skuCode: "TZ-ARCH-01", maskedName: "甲*", maskedPhone: "138****2001" }),
      mkDyRow(newOid, { skuCode: "TZ-SASA-01", maskedName: "周*", maskedPhone: "137****2002" }),
    ],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0 + 1000,
  });
  assert.equal(res.createdPackages, 1);
  assert.ok(await db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", newOid)));
});

test("W1A-3 (S1-5 + S2-5b): same-parent merges across masked phone & coolMin=0; different-parent respects 840min ceiling; over-budget single parent goes manual_hold + critical ticket", async (t) => {
  await t.test("same parent order with masked phone without 4 trailing digits merges into 1 package", async () => {
    const db = new InMemoryDb();
    await seedCatalog(db, { now: T0 });
    const k1 = buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "***********", externalOrderId: "6950000000000005001", parentExternalOrderId: "6950000000000005000" });
    const k2 = buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "***********", externalOrderId: "6950000000000005002", parentExternalOrderId: "6950000000000005000" });
    assert.equal(k1, k2);

    const res = await commitDouyinImport(db, {
      orderRows: [
        mkDyRow("6950000000000005001", { parentExternalOrderId: "6950000000000005000", maskedName: "林*", maskedPhone: "***********" }),
        mkDyRow("6950000000000005002", { parentExternalOrderId: "6950000000000005000", maskedName: "林*", maskedPhone: "***********" }),
      ],
      refundRows: [],
      confirmZeroRefundsToday: true,
      dispatchableAtMs: T0 + HOUR_MS,
      nowUtcMs: T0,
    });
    assert.equal(res.createdPackages, 1);
    assert.equal(res.mergedOrders, 1);
  });

  await t.test("same parent order with coolMin=0 (dispatchableAtMs === now) merges into 1 package", async () => {
    const db = new InMemoryDb();
    await seedCatalog(db, { now: T0 });
    const res = await commitDouyinImport(db, {
      orderRows: [
        mkDyRow("6950000000000005101", { parentExternalOrderId: "6950000000000005100", maskedName: "王*", maskedPhone: "138****5100" }),
        mkDyRow("6950000000000005102", { parentExternalOrderId: "6950000000000005100", maskedName: "王*", maskedPhone: "138****5100" }),
      ],
      refundRows: [],
      confirmZeroRefundsToday: true,
      dispatchableAtMs: T0,
      nowUtcMs: T0,
    });
    assert.equal(res.createdPackages, 1);
    assert.equal(res.mergedOrders, 1);
  });

  await t.test("different parent orders respect 840min default ceiling (and support override) and dispatch automatically", async () => {
    const db = new InMemoryDb();
    await seedCatalog(db, { now: T0, skuCode: "SKU-LARGE", styleOverrides: { standardMin: 480 } });
    await db.insert(COLLECTIONS.USERS, mkWeaver("usr_w_s2_5b", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240, speedFactor: 1.0 }));

    const imp = await commitDouyinImport(db, {
      orderRows: [
        mkDyRow("DY_MERGE_1", { skuCode: "SKU-LARGE", qty: 1 }),
        mkDyRow("DY_MERGE_2", { skuCode: "SKU-LARGE", qty: 1 }),
      ],
      refundRows: [],
      confirmZeroRefundsToday: true,
      dispatchableAtMs: T0 + 2 * HOUR_MS,
      nowUtcMs: T0,
    });
    assert.equal(imp.createdPackages, 2);
    assert.equal(imp.mergedOrders, 0);

    const tick = await dispatchPoolTick(db, { nowUtcMs: T0 + 2 * HOUR_MS + 1000 });
    assert.ok(tick.dispatchedCount > 0 && tick.movedToManualHold === 0);

    // D2/M4-04: distinct parent orders without shared parentExternalOrderId never merge even with higher maxSingleCustomerMin.
    const overrideImp = await commitDouyinImport(db, {
      orderRows: [
        mkDyRow("DY_OVR_1", { skuCode: "SKU-LARGE", qty: 1, maskedName: "赵*", maskedPhone: "139****5555" }),
        mkDyRow("DY_OVR_2", { skuCode: "SKU-LARGE", qty: 1, maskedName: "赵*", maskedPhone: "139****5555" }),
      ],
      refundRows: [],
      confirmZeroRefundsToday: true,
      maxSingleCustomerMin: 1200,
      dispatchableAtMs: T0 + 2 * HOUR_MS,
      nowUtcMs: T0,
    });
    assert.equal(overrideImp.createdPackages, 2);
    assert.equal(overrideImp.mergedOrders, 0);
  });

  await t.test("over-budget same parent order stays in 1 manual_hold package with critical alert ticket even across 3 children", async () => {
    const db = new InMemoryDb();
    await seedCatalog(db, { now: T0, skuCode: "SKU-LARGE", styleOverrides: { standardMin: 480 } });
    const res = await commitDouyinImport(db, {
      orderRows: [
        mkDyRow("6950000000000005201", { parentExternalOrderId: "6950000000000005200", skuCode: "SKU-LARGE", qty: 1 }),
        mkDyRow("6950000000000005202", { parentExternalOrderId: "6950000000000005200", skuCode: "SKU-LARGE", qty: 1 }),
        mkDyRow("6950000000000005203", { parentExternalOrderId: "6950000000000005200", skuCode: "SKU-LARGE", qty: 1 }),
      ],
      refundRows: [],
      confirmZeroRefundsToday: true,
      dispatchableAtMs: T0 + HOUR_MS,
      nowUtcMs: T0,
    });
    assert.equal(res.createdPackages, 1);
    assert.equal(res.mergedOrders, 2);
    const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
    assert.equal(pkgs.length, 1);
    assert.equal(pkgs[0]!.status, "manual_hold");
    assert.equal(pkgs[0]!.totalMin, 1440);
    assert.deepEqual(pkgs[0]!.externalOrderIds, ["6950000000000005201", "6950000000000005202", "6950000000000005203"]);
    const tickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, () => true);
    assert.ok(tickets.some((tk) => tk.relatedId === pkgs[0]!._id && tk.alertSeverity === "critical"));
  });
});

test("W1A-4 (S6-13): new order hitting both hold_for_review and pending_review refund preserves aftersaleState=pending_review", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const extId = "6948000000000009001";
  const res = await commitDouyinImport(db, {
    orderRows: [mkDyRow(extId, { buyerNote: "请帮我改地址到上海" })],
    refundRows: [{ externalOrderId: extId, refundStatus: "refunding", stage: "pending_review", reason: "买家申请退款" }],
    dispatchableAtMs: T0,
    nowUtcMs: T0,
  });
  const idx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extId));
  assert.ok(idx);
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
  assert.equal(pkg?.status, "manual_hold");
  assert.equal(pkg?.aftersaleState, "pending_review");
  assert.deepEqual(pkg?.aftersaleOrderIds, [extId]);
  assert.equal(res.pendingReviewHeld, 1);
});

test("W1A-5 (S1-6 / S6-3): classifyDoudianAftersaleStage unifies statusCode & text across shared and csvParsers", () => {
  const cases: Array<[number | undefined, string | undefined, DoudianAftersaleClassification]> = [
    [27, "商家已拒绝", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [29, "商家已拒绝", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [27, "商家已拒绝，待买家修改", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [6, "待商家处理", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [14, "售后关闭", { kind: "closed" }],
    [28, undefined, { kind: "closed" }],
    [undefined, "平台已拒绝", { kind: "closed" }],
    [undefined, "售后关闭", { kind: "closed" }],
    [undefined, "售后已关闭", { kind: "closed" }],
    [undefined, "退款关闭", { kind: "closed" }],
    [undefined, "退款已关闭", { kind: "closed" }],
    [undefined, "维权关闭", { kind: "closed" }],
    [undefined, "已撤销", { kind: "closed" }],
    [undefined, "买家撤销", { kind: "closed" }],
    [undefined, "商家已拒绝", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "等待商家处理", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "待审核", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "待处理", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "等待买家修改", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "修改申请", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "申请退款", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "申请退货", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "退款申请中", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [undefined, "退货申请中", { kind: "active", refundStatus: "refunding", stage: "pending_review" }],
    [7, "待买家退货", { kind: "active", refundStatus: "refunding", stage: "confirmed" }],
    [11, "待商家收货", { kind: "active", refundStatus: "refunding", stage: "confirmed" }],
    [12, "退款成功", { kind: "active", refundStatus: "refunded", stage: "confirmed" }],
    [39, undefined, { kind: "active", refundStatus: "refunded", stage: "confirmed" }],
    [undefined, "已同意", { kind: "active", refundStatus: "refunding", stage: "confirmed" }],
    [undefined, "待退货", { kind: "active", refundStatus: "refunding", stage: "confirmed" }],
    [undefined, "待收货", { kind: "active", refundStatus: "refunding", stage: "confirmed" }],
    [undefined, "仲裁中", { kind: "active", refundStatus: "refunding", stage: "confirmed" }],
    [undefined, "待平台介入", { kind: "active", refundStatus: "refunding", stage: "confirmed" }],
    [undefined, "神秘未知状态XYZ", { kind: "unknown" }],
  ];
  for (const [code, text, expected] of cases) {
    assert.deepEqual(classifyDoudianAftersaleStage(code, text), expected, `mismatch for (${String(code)}, ${String(text)})`);
  }
});

test("W1A-6 (S6-2): parent closed aftersale + active child refund must NOT auto-unfreeze in csvParsers or commitDouyinImport", async () => {
  const parentId = "6948000000000002000";
  const child1 = "6948000000000002001";
  const child2 = "6948000000000002002";

  const csv = [
    "主订单编号,子订单编号,售后状态,售后原因",
    `${parentId},${parentId},售后关闭,历史撤销`,
    `${parentId},${child1},待商家处理,重新申请`,
  ].join("\r\n");
  const parsed = parseDouyinCsvText(csv, "aftersales.csv");
  assert.equal(parsed.kind, "refunds");
  assert.equal(parsed.refundRows?.length, 1);
  assert.equal(parsed.closedRefundExternalIds?.includes(parentId) ?? false, false);

  const csvReverse = [
    "主订单编号,子订单编号,售后状态,售后原因",
    `${parentId},${child1},售后关闭,子单撤销`,
    `${parentId},${parentId},待商家处理,主单仍在退`,
  ].join("\r\n");
  const parsedReverse = parseDouyinCsvText(csvReverse, "aftersales_rev.csv");
  assert.equal(parsedReverse.closedRefundExternalIds?.includes(child1) ?? false, false);

  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s62", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", weaverNo: "ZJ26102" });
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDERS, mkOrder("ord_s62_1", { channel: "douyin_online", externalOrderId: child1 })],
    [COLLECTIONS.ORDERS, mkOrder("ord_s62_2", { channel: "douyin_online", externalOrderId: child2 })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", child1), orderId: "ord_s62_1", packageId: "pkg_s62", parentExternalOrderId: parentId, createdAt: T0 }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", child2), orderId: "ord_s62_2", packageId: "pkg_s62", parentExternalOrderId: parentId, createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s62", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w1._id,
      orderIds: ["ord_s62_1", "ord_s62_2"], externalOrderIds: [child1, child2],
      aftersaleState: "pending_review", aftersaleOrderIds: [child1, child2],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s62", { fulfillMode: "douyin_online", status: "ready_to_ship" })],
  ]);

  const res = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: child1, parentExternalOrderId: parentId, refundStatus: "refunding", stage: "pending_review" }],
    closedRefundExternalIds: [parentId, child2],
    dispatchableAtMs: T0,
    nowUtcMs: T0 + 1000,
  });
  assert.equal(res.autoUnfrozenCount, 0);
  const pkgAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s62"));
  assert.equal(pkgAfter?.aftersaleState, "pending_review");
});

test("W1A-7 (S6-6): logistics sync auto-upgrades cancel_pickup_pending on shipped/signed, and confirmDouyinPickupCancelled handles signed idempotently", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s66", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const extShip = "6948000000000006001";
  const extSigned = "6948000000000006002";
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDERS, mkOrder("ord_s66_1", { channel: "douyin_online", externalOrderId: extShip })],
    [COLLECTIONS.ORDERS, mkOrder("ord_s66_2", { channel: "douyin_online", externalOrderId: extSigned })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", extShip), orderId: "ord_s66_1", packageId: "pkg_s66_ship", createdAt: T0 }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", extSigned), orderId: "ord_s66_2", packageId: "pkg_s66_signed", createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s66_ship", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w1._id,
      orderIds: ["ord_s66_1"], externalOrderIds: [extShip], aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: [extShip],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s66_ship", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD6601" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s66_signed", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w1._id,
      orderIds: ["ord_s66_2"], externalOrderIds: [extSigned], aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: [extSigned],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s66_signed", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD6602" })],
  ]);

  await importDouyinLogisticsCsv(db, {
    rows: [
      { externalOrderId: extShip, trackingNo: "YD6601", pickedUpAtMs: T0 + 1000 },
      { externalOrderId: extSigned, trackingNo: "YD6602", pickedUpAtMs: T0 + 1000, signedAtMs: T0 + 2000 },
    ],
    nowUtcMs: T0 + 3000,
  });

  const pkgShip = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s66_ship"));
  const pkgSigned = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s66_signed"));
  assert.equal(pkgShip?.status, "shipped");
  assert.equal(pkgShip?.aftersaleState, "in_transit_intercept");
  assert.equal(pkgSigned?.status, "signed");
  assert.equal(pkgSigned?.aftersaleState, "signed_return_pending");

  const idemRes = await confirmDouyinPickupCancelled(db, {
    packageId: "pkg_s66_signed", outcome: "already_picked_up", adminUserId: "usr_admin", nowUtcMs: T0 + 4000,
  });
  assert.equal(idemRes.package.aftersaleState, "signed_return_pending");
});

test("W1A-8 (S6-10): live trackingNo arriving for already-cancelled package records shipment, sets cancel_pickup_pending, surfaces in urgentCancelShipments & creates critical ticket", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const w1 = mkWeaver("usr_w_s610", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", weaverNo: "ZJ26110" });
  const extId = "6948000000000007001";
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDERS, mkOrder("ord_s610", { channel: "douyin_online", externalOrderId: extId })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", extId), orderId: "ord_s610", packageId: "pkg_s610", createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s610", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w1._id,
      orderIds: ["ord_s610"], externalOrderIds: [extId],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s610", { fulfillMode: "douyin_online", status: "ready_to_ship" })],
  ]);

  await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [{ externalOrderId: extId, refundStatus: "refunded", stage: "confirmed", reason: "极速退款" }],
    dispatchableAtMs: T0,
    nowUtcMs: T0,
  });

  await importDouyinLogisticsCsv(h.db, {
    rows: [{ externalOrderId: extId, trackingNo: "YT7001123456", carrierCode: "yunda" }],
    nowUtcMs: T0 + 1000,
  });

  const pkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s610"));
  const ship = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_s610"));
  const snap = await getDoudianCopilotStateSnapshot(h.db, { shopId: "D1", nowUtcMs: T0 + 2000 });
  const overview = await h.admin<{ aftersaleCases: Array<{ packageId: string; aftersaleState: string; trackingNo: string }> }>("admin.overview", {});
  const tickets = await h.db.find<TicketDoc>(COLLECTIONS.TICKETS, () => true);

  assert.equal(ship?.trackingNo, "YT7001123456");
  assert.equal(pkg?.aftersaleState, "cancel_pickup_pending");
  assert.ok(snap.urgentCancelShipments.some((u) => u.packageId === "pkg_s610" && u.trackingNo === "YT7001123456"));
  assert.ok(overview.aftersaleCases.some((c) => c.packageId === "pkg_s610" && c.aftersaleState === "cancel_pickup_pending" && c.trackingNo === "YT7001123456"));
  assert.ok(tickets.some((tk) => tk.relatedId === "pkg_s610" && tk.alertSeverity === "critical"));

  const closeout = await confirmDouyinPickupCancelled(h.db, {
    packageId: "pkg_s610", outcome: "cancelled", adminUserId: "usr_admin", nowUtcMs: T0 + 3000,
  });
  assert.equal(closeout.package.aftersaleState, "resolved");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_s610")))?.status, "cancelled");
});

test("W1A-9 (S7-1): deduplicateDouyinLogisticsRows preserves parentExternalOrderId and importDouyinLogisticsCsv / reportDoudianAnomalies fall back to parentExternalOrderId", async () => {
  const dedup = deduplicateDouyinLogisticsRows([
    { externalOrderId: "6948000000000000099", parentExternalOrderId: "6948000000000000001", trackingNo: "YT888000111222" },
    { externalOrderId: "6948000000000000099", trackingNo: "YT888000111222", carrierCode: "yuantong" },
  ]);
  assert.equal(dedup.rows[0]?.parentExternalOrderId, "6948000000000000001");

  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w1", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", weaverNo: "ZJ10001" }));
  await commitDouyinImport(h.db, {
    orderRows: [mkDyRow("6948000000000000001")],
    refundRows: [],
    confirmZeroRefundsToday: true,
    doudianShopId: "D1",
    dispatchableAtMs: T0,
    nowUtcMs: T0,
  });
  const [pkg] = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online" });
  assert.ok(pkg);
  await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkg._id, { assignedWeaverId: "usr_w1", status: "ready_to_ship", version: pkg.version + 1, updatedAt: T0 });

  const anomRes = await h.admin<{ ticketsCreated: number; logisticsSynced: number }>("admin.reportDoudianAnomalies", {
    items: [{
      externalOrderId: "6948000000000000099",
      parentExternalOrderId: "6948000000000000001",
      trackingNo: "YT888000111222",
      carrierCode: "yuantong",
      anomalyTypes: ["即将揽收超时"],
    }],
  }, T0 + 1000);
  assert.equal(anomRes.ticketsCreated, 1);
  assert.equal(anomRes.logisticsSynced, 1);

  const logRes = await importDouyinLogisticsCsv(h.db, {
    rows: [{
      externalOrderId: "6948000000000000099",
      parentExternalOrderId: "6948000000000000001",
      trackingNo: "YT888000111222",
      carrierCode: "yuantong",
      pickedUpAtMs: T0 + 3600_000,
      signedAtMs: T0 + 2 * DAY_MS,
    }],
    nowUtcMs: T0 + 2 * DAY_MS,
  });
  assert.equal(logRes.notFoundIds.length, 0);
  assert.equal(logRes.shippedUpdated, 1);
  assert.equal(logRes.signedUpdated, 1);
  assert.equal((await buildDoudianDispatchQueue(h.db, { shopId: "D1", nowUtcMs: T0 + 2 * DAY_MS })).length, 0);

  const reconcileSample: ParcelsReconcileResult = {
    driver: "ego_cdp", newlyPickedUp: 1, newlySigned: 1, pickupScheduledOnly: 0,
    anomaliesReported: 1, billsReconciled: 0, billsNotFound: 0, billCasConflictCount: 0,
  };
  assert.equal(reconcileSample.billCasConflictCount, 0);
});

test("W1A-10 (S3-6 / S6-11): buildDoudianDispatchQueue exposes aligned parentExternalOrderIds and evaluateFourDispatchGates blocks parent-matched refund", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s611", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", weaverNo: "ZJ26108" });
  const parentId = "6948000000000008000";
  const childId = "6948000000000008001";
  const soloId = "6948000000000008002";
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDERS, mkOrder("ord_s611_1", { channel: "douyin_online", externalOrderId: childId })],
    [COLLECTIONS.ORDERS, mkOrder("ord_s611_2", { channel: "douyin_online", externalOrderId: soloId })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", childId), orderId: "ord_s611_1", packageId: "pkg_s611", parentExternalOrderId: parentId, createdAt: T0 }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", soloId), orderId: "ord_s611_2", packageId: "pkg_s611", createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s611", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w1._id,
      orderIds: ["ord_s611_1", "ord_s611_2"], externalOrderIds: [childId, soloId],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s611", { fulfillMode: "douyin_online", status: "ready_to_ship" })],
  ]);

  const groups = await buildDoudianDispatchQueue(db, { shopId: "D1", nowUtcMs: T0 });
  assert.deepEqual(groups[0]?.packages[0]?.externalOrderIds, [childId, soloId]);
  assert.deepEqual(groups[0]?.packages[0]?.parentExternalOrderIds, [parentId, soloId]);

  const report = evaluateFourDispatchGates({
    targetOrderIds: [childId],
    selectedOrderIds: [childId],
    weaverNo: "ZJ26108",
    matchedAddressOptions: ["D1-ZJ26108-林姨 浙江省杭州市"],
    verifiedUniqueCount: 1,
    selectedAddressText: "D1-ZJ26108-林姨 浙江省杭州市",
    selectedCarrierText: "韵达快递",
    primaryCarrier: "韵达快递",
    fallbackCarrier: "中通快递",
    estimatedFreightFen: 420,
    perPackageFreightFen: [420],
    maxFreightFen: 600,
    blockingAlerts: [],
    knownRefundedOrderIds: [parentId],
    rowRefundedOrderIds: [],
    parentOrderIdByTarget: { [childId]: parentId },
  });
  assert.equal(report.allGreen, false);
  assert.deepEqual(report.refundedOrderIds, [childId]);
});

test("W1A-11 (S6-15): unified isRestockableStyle restocks non-trial styles in douyinCsv and blocks trial styles in resolveInTransitReturn", async () => {
  assert.equal(isRestockableStyle({ riskClass: "core" }), true);
  assert.equal(isRestockableStyle({ riskClass: "trial" }), false);
  assert.equal(isRestockableStyle(null), false);
  assert.equal(isRestockableStyle(undefined), false);

  const db1 = new InMemoryDb();
  await seedCatalog(db1, { now: T0, styleOverrides: { riskClass: "seasonal" as unknown as StyleDoc["riskClass"] } });
  const w1 = mkWeaver("usr_w_s615_1", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const ext1 = "6948000000000009401";
  await putMany(db1, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDERS, mkOrder("ord_s615_1", { channel: "douyin_online", externalOrderId: ext1 })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", ext1), orderId: "ord_s615_1", packageId: "pkg_s615_1", createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s615_1", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w1._id,
      orderIds: ["ord_s615_1"], externalOrderIds: [ext1],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s615_1", { fulfillMode: "douyin_online", status: "ready_to_ship" })],
  ]);
  await commitDouyinImport(db1, {
    orderRows: [],
    refundRows: [{ externalOrderId: ext1, refundStatus: "refunded", stage: "confirmed" }],
    dispatchableAtMs: T0,
    nowUtcMs: T0,
  });
  const after1 = (await db1.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w1._id, "TZ-SASA-01")))?.availableQty ?? 0;

  const db2 = new InMemoryDb();
  await seedCatalog(db2, { now: T0, styleOverrides: { riskClass: "trial" } });
  const w2 = mkWeaver("usr_w_s615_2", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const ext2 = "6948000000000009402";
  await putMany(db2, [
    [COLLECTIONS.USERS, w2],
    [COLLECTIONS.ORDERS, mkOrder("ord_s615_2", { channel: "douyin_online", externalOrderId: ext2 })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", ext2), orderId: "ord_s615_2", packageId: "pkg_s615_2", createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s615_2", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "shipped", assignedWeaverId: w2._id,
      orderIds: ["ord_s615_2"], externalOrderIds: [ext2],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s615_2", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YD9402" })],
  ]);
  await resolveInTransitReturn(db2, { packageId: "pkg_s615_2", outcome: "return_to_weaver_stock", adminUserId: "usr_admin", nowUtcMs: T0 });
  const after2 = (await db2.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w2._id, "TZ-SASA-01")))?.availableQty ?? 0;

  assert.deepEqual({ seasonalDeltaInDouyinCsv: after1, trialDeltaInResolveInTransit: after2 }, { seasonalDeltaInDouyinCsv: 1, trialDeltaInResolveInTransit: 0 });
});

test("W1A-12 (S1-11): csvParsers skips closed/cancelled/refunded order rows and attaches 已改地址 when 是否修改过地址=是", () => {
  const csv = [
    "主订单编号,子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,是否修改过地址,订单状态,售后状态",
    "6950000000000011000,6950000000000011001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1101,是,待发货,-",
    "6950000000000011000,6950000000000011002,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1101,否,已关闭,退款成功",
    "6950000000000011000,6950000000000011003,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1101,否,待发货,售后已关闭",
    "6950000000000011000,6950000000000011004,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1101,已修改,待发货,-",
  ].join("\r\n");
  const parsed = parseDouyinCsvText(csv, "orders_44col.csv");
  assert.equal(parsed.kind, "orders");
  assert.equal(parsed.orderRows?.length, 3);
  assert.deepEqual(parsed.orderRows?.map((r) => r.externalOrderId), ["6950000000000011001", "6950000000000011003", "6950000000000011004"]);
  assert.equal(classifyDoudianPreDispatchAction({ doudianRiskTags: parsed.orderRows?.[0]?.doudianRiskTags }), "hold_for_review");
  assert.equal(classifyDoudianPreDispatchAction({ doudianRiskTags: parsed.orderRows?.[2]?.doudianRiskTags }), "hold_for_review");
});
