import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS, ERROR_CODES, HOUR_MS, AppError, asFen, asOrderId, asPackageId, asRefundId, asTicketId,
  hasSyntheticChildSuffix, type ExternalOrderIndexDoc, type OrderPackageDoc, type ShipmentDoc, type TicketDoc,
} from "@wxtz/shared";
import {
  DOUDIAN_SHOP_SLOT_HARD_LIMIT, DOUDIAN_SHOP_SLOT_SAFE_LIMIT,
  buildDoudianDispatchQueue, commitDouyinImport, countOccupiedDoudianShopSlots, countOccupiedSlotsFromWeavers,
  externalOrderIndexId, getDoudianCopilotStateSnapshot, importDouyinLogisticsCsv, previewDouyinImport,
  reconcileDouyinShippingBills, recordAutoReshipCancelOnly, recordAutoReshipOutcome, resetCancelledDouyinPickup,
  revertPendingOffersAndAlertDirtyAddress, shipmentId,
} from "../index.ts";
import { createHarness, mkDyRow, mkOrder, mkPkg, mkShipment, mkWeaver, putMany, seedCatalog, T0 } from "./_helpers.ts";

test("Wave 3 [M1-01 & anti-P0-2#1]: bad/inactive/missing SKU isolates the ENTIRE parentExternalOrderId while healthy orders admit cleanly", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-SASA-01" });
  const parentBad = "6961000000000000100";
  const rows = [
    // Parent with 1 healthy SKU + 1 unknown SKU: BOTH must be isolated together (anti-P0-2 #1)
    mkDyRow("6961000000000000101", { parentExternalOrderId: parentBad, skuCode: "TZ-SASA-01", maskedName: "林*", maskedPhone: "138****1001" }),
    mkDyRow("6961000000000000102", { parentExternalOrderId: parentBad, skuCode: "UNKNOWN-GIFT-99", maskedName: "林*", maskedPhone: "138****1001" }),
    // Standalone missing SKU row: isolated
    mkDyRow("6961000000000000201", { skuCode: "", maskedName: "王*", maskedPhone: "138****2001" }),
    // Completely healthy standalone order: MUST be admitted!
    mkDyRow("6961000000000000301", { skuCode: "TZ-SASA-01", maskedName: "赵*", maskedPhone: "138****3001" }),
  ];

  const prev = await previewDouyinImport(h.db, { orderRows: rows, confirmZeroRefundsToday: true });
  assert.equal(prev.valid, true, `bad SKU must isolate rather than block entire batch, got: ${prev.blockingErrors.join("; ")}`);
  assert.equal(prev.newOrderCount, 1, "only healthy standalone order should count as newOrderCount");
  const prevSkipped = (prev as { skippedOrderErrors?: Array<{ externalOrderId: string; parentExternalOrderId?: string }> }).skippedOrderErrors ?? [];
  assert.ok(prevSkipped.some((e) => e.externalOrderId === "6961000000000000101"), "healthy sibling of bad parent must be isolated too");
  assert.ok(prevSkipped.some((e) => e.externalOrderId === "6961000000000000102"), "bad SKU child must be isolated");
  assert.ok(prevSkipped.some((e) => e.externalOrderId === "6961000000000000201"), "empty SKU row must be isolated");

  const res = await commitDouyinImport(h.db, {
    orderRows: rows,
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 3600_000,
    nowUtcMs: T0,
  });
  assert.equal(res.createdPackages, 1, "healthy order must be committed");
  assert.equal(await h.db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6961000000000000301")) !== null, true);
  assert.equal(await h.db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6961000000000000101")), null, "sibling of bad-SKU parent MUST NOT split-admit");
  assert.equal(await h.db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6961000000000000102")), null);
  assert.equal(await h.db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6961000000000000201")), null);

  const tickets = await h.db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, {});
  assert.ok(tickets.some((t) => t.content.includes("6961000000000000102") || t.content.includes(parentBad)), "isolated bad-SKU orders must open an operator alert ticket");
});

test("Wave 3 [M1-04 / M2-06]: autoDispatchNow triggers dispatchPoolTick WITHOUT bypassing cooling-off; skipCoolingOff bypasses cooling-off explicitly", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-SASA-01" });
  const weaver = mkWeaver("usr_w_w3_cool", { weaverNo: "ZJ26301", doudianAddrSyncState: "synced", pool: "live" });
  await putMany(h.db, [[COLLECTIONS.USERS, weaver]]);

  // 1) Automated pull: autoDispatchNow=true WITHOUT skipCoolingOff MUST preserve spotCoolMin / presaleCoolMin
  const rAuto = await h.admin<{ createdPackages: number; autoDispatchedCount?: number }>("admin.commitDouyinCsv", {
    orderRows: [
      mkDyRow("6961000000000000401", { saleMode: "spot", maskedName: "陈*", maskedPhone: "138****4001" }),
      mkDyRow("6961000000000000402", { saleMode: "presale", maskedName: "周*", maskedPhone: "138****4002" }),
    ],
    refundRows: [],
    confirmZeroRefundsToday: true,
    autoDispatchNow: true,
  }, T0);
  assert.equal(rAuto.createdPackages, 2);
  assert.equal(rAuto.autoDispatchedCount ?? 0, 0, "newly imported orders must remain in cooling-off window");

  const pkgs1 = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {});
  const spotPkg = pkgs1.find((p) => p.externalOrderIds?.includes("6961000000000000401"));
  const presalePkg = pkgs1.find((p) => p.externalOrderIds?.includes("6961000000000000402"));
  assert.ok(spotPkg && (spotPkg.dispatchableAt ?? 0) > T0, `spot order must keep cooling-off window, got dispatchableAt=${spotPkg?.dispatchableAt} vs T0=${T0}`);
  assert.ok(presalePkg && (presalePkg.dispatchableAt ?? 0) > (spotPkg.dispatchableAt ?? 0), "presale order must keep longer cooling-off window than spot");

  // 2) Manual Admin CSV "立即派单": skipCoolingOff=true explicitly sets dispatchableAt <= now
  const rSkip = await h.admin<{ createdPackages: number }>("admin.commitDouyinCsv", {
    orderRows: [
      mkDyRow("6961000000000000403", { saleMode: "presale", maskedName: "吴*", maskedPhone: "138****4003" }),
    ],
    refundRows: [],
    confirmZeroRefundsToday: true,
    autoDispatchNow: true,
    skipCoolingOff: true,
  }, T0 + 1000);
  assert.equal(rSkip.createdPackages, 1);
  const pkgs2 = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {});
  const skippedPkg = pkgs2.find((p) => p.externalOrderIds?.includes("6961000000000000403"));
  assert.ok(skippedPkg && (skippedPkg.dispatchableAt ?? 0) <= T0 + 1000, "skipCoolingOff=true must bypass cooling-off window");
});

test("PR-12b Wave 3: CSV ingest stamps indexPurpose=fulfillment, keeps legacy fulfillment/resale dedup compatible, and isolates ambiguous legacy indices", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-SASA-01" });
  const legacyFulfillmentIndex: ExternalOrderIndexDoc = {
    _id: externalOrderIndexId("douyin_online", "6961000000000000501"),
    orderId: asOrderId("ord_w3_leg_ful"),
    packageId: asPackageId("pkg_w3_leg_ful"),
    createdAt: T0,
  };
  const legacyResaleIndex: ExternalOrderIndexDoc = {
    _id: externalOrderIndexId("douyin_online", "6961000000000000502"),
    orderId: asOrderId("ord_w3_leg_res"),
    packageId: asPackageId("pkg_w3_leg_res"),
    returnStationResale: true,
    resaleRefundId: asRefundId("ref_w3_res_1"),
    createdAt: T0,
  };
  const ambiguousLegacyIndex: ExternalOrderIndexDoc = {
    _id: externalOrderIndexId("douyin_online", "6961000000000000503"),
    orderId: asOrderId("ord_w3_leg_amb"),
    packageId: asPackageId("pkg_w3_leg_amb"),
    resaleRefundId: asRefundId("ref_w3_amb_1"),
    createdAt: T0,
  };
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w3_leg_ful", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_w3_leg_ful"], externalOrderIds: ["6961000000000000501"], status: "confirming" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w3_leg_res", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_w3_leg_res"], externalOrderIds: ["6961000000000000500"], status: "returned" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w3_leg_amb", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_w3_leg_amb"], externalOrderIds: ["6961000000000000503"], status: "confirming" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, legacyFulfillmentIndex],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, legacyResaleIndex],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, ambiguousLegacyIndex],
  ]);

  const rows = [
    mkDyRow("6961000000000000501", { buyerNote: "加急核对" }),
    mkDyRow("6961000000000000502", { trackingNo: "SF_RESALE_IGNORE", buyerNote: "重售单不应改旧包" }),
    mkDyRow("6961000000000000503", { buyerNote: "歧义单不应改旧包" }),
    mkDyRow("6961000000000000504", { maskedName: "钱*", maskedPhone: "138****5004" }),
  ];
  const prev = await previewDouyinImport(h.db, { orderRows: rows, confirmZeroRefundsToday: true });
  assert.equal(prev.newOrderCount, 1, "only brand-new 504 should count as newOrderCount");
  assert.equal(prev.logisticsUpdatesCount, 0, "resale 502 must not count as logistics update");
  assert.ok(prev.skippedOrderErrors?.some((e) => e.externalOrderId === "6961000000000000503"));

  const res = await commitDouyinImport(h.db, { orderRows: rows, confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 3600_000, nowUtcMs: T0 + 2000 });
  assert.equal(res.createdPackages, 1);
  const idx504 = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6961000000000000504"));
  assert.equal(idx504?.indexPurpose, "fulfillment");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_w3_leg_ful")))?.buyerNote, "加急核对", "legacy fulfillment record must still receive updates");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_w3_leg_res")))?.buyerNote, undefined, "legacy resale record must not mutate old returned package");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_w3_leg_amb")))?.buyerNote, undefined, "ambiguous legacy record must not mutate package");
  assert.ok(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_ambig_ext_idx_6961000000000000503")), "ambiguous legacy record must open inspectable alert ticket");
  assert.equal(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_poison_sku_6961000000000000503")), null, "ambiguous index must not be mislabeled as poison SKU");
});

test("PR-15.1: dual-CSV requirement, idempotent repeat import, and same-batch duplicate externalOrderId rejection", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-SASA-01" });
  const row1 = mkDyRow("6961500000000000101", { maskedName: "钱*", maskedPhone: "138****1501" });

  const missingRefundPrev = await previewDouyinImport(h.db, { orderRows: [row1] });
  assert.equal(missingRefundPrev.valid, false);
  assert.ok(missingRefundPrev.blockingErrors.some((e) => e.includes("售后退款表")));

  const dupBatchPrev = await previewDouyinImport(h.db, { orderRows: [row1, row1], refundRows: [] });
  assert.equal(dupBatchPrev.valid, false);
  assert.ok(dupBatchPrev.blockingErrors.some((e) => e.includes("重复")));

  const first = await commitDouyinImport(h.db, {
    orderRows: [row1], refundRows: [], dispatchableAtMs: T0 + HOUR_MS, nowUtcMs: T0,
  });
  assert.equal(first.createdPackages, 1);

  const secondPrev = await previewDouyinImport(h.db, { orderRows: [row1], refundRows: [] });
  assert.equal(secondPrev.valid, true);
  assert.equal(secondPrev.newOrderCount, 0);
  const second = await commitDouyinImport(h.db, {
    orderRows: [row1], refundRows: [], dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 + 1000,
  });
  assert.equal(second.createdPackages, 0);
  assert.equal(second.mergedOrders, 0);
  assert.equal((await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {})).length, 1);
});

test("PR-15.2: 500-slot boundary constants, deduplicated slot counting, shop isolation, and dirty-address manual_hold+pickup_scheduled alert", async () => {
  assert.equal(DOUDIAN_SHOP_SLOT_HARD_LIMIT, 500);
  assert.equal(DOUDIAN_SHOP_SLOT_SAFE_LIMIT, 495);

  const h = createHarness();
  const wLive = mkWeaver("usr_pr15_live", { weaverNo: "ZJ26901", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wEvictedPending = mkWeaver("usr_pr15_evict", { weaverNo: "ZJ26902", pool: "mp", doudianShopId: "D1", doudianAddrSyncState: "cold_evicted" });
  const wEvictedDeleted = mkWeaver("usr_pr15_del", { weaverNo: "ZJ26903", pool: "mp", doudianShopId: "D1", doudianAddrSyncState: "cold_evicted", doudianAddressDeletedAt: T0 });
  const wOtherShop = mkWeaver("usr_pr15_d2", { weaverNo: "ZJ26904", pool: "live", doudianShopId: "D2", doudianAddrSyncState: "synced" });
  const wMpOnly = mkWeaver("usr_pr15_mp", { weaverNo: "ZJ26905", pool: "mp" });

  assert.equal(countOccupiedSlotsFromWeavers([wLive, wLive, wEvictedPending, wEvictedDeleted, wOtherShop, wMpOnly], "D1"), 2);
  assert.equal(countOccupiedSlotsFromWeavers([wLive, wEvictedPending], "D1", wLive._id), 1);
  assert.equal(countOccupiedSlotsFromWeavers([wLive, wOtherShop], "D2"), 1);

  await putMany(h.db, [
    [COLLECTIONS.USERS, wLive], [COLLECTIONS.USERS, wEvictedPending],
    [COLLECTIONS.USERS, wEvictedDeleted], [COLLECTIONS.USERS, wOtherShop], [COLLECTIONS.USERS, wMpOnly],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_mh_pu", { channel: "douyin_online", status: "manual_hold", assignedWeaverId: wLive._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr15_mh_pu", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_MH_PU_1" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_mh_idle", { channel: "douyin_online", status: "manual_hold", assignedWeaverId: wLive._id })],
  ]);
  assert.equal(await countOccupiedDoudianShopSlots(h.db, "D1"), 2);

  const dirty = await revertPendingOffersAndAlertDirtyAddress(h.db, wLive._id, "修改发件地址", T0 + 1000);
  assert.equal(dirty.inFlightDouyinCount, 1);
  const tkt = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_weaver_addr_dirty_${wLive._id}`));
  assert.ok(tkt && tkt.content.includes("pkg_pr15_mh_pu") && !tkt.content.includes("pkg_pr15_mh_idle"));
});

test("PR-15.3: synthetic child IDs never leak into parentExternalOrderIds (dispatchQueue + autoReshipTasks) even when index lacks parentExternalOrderId", async () => {
  const h = createHarness();
  const w = mkWeaver("usr_pr15_syn", { weaverNo: "ZJ26910", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const parentId = "6961500000000000800";
  const syn1 = `${parentId}_1`;
  const syn2 = `${parentId}_2`;
  const realChild = "6961500000000000801";
  const realParent = "6961500000000000809";
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_syn_q", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship",
      assignedWeaverId: w._id, externalOrderIds: [syn1, realChild],
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", realChild), orderId: asOrderId("ord_pr15_rc"),
      packageId: asPackageId("pkg_pr15_syn_q"), parentExternalOrderId: realParent, createdAt: T0,
    }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_syn_r", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship",
      assignedWeaverId: w._id, externalOrderIds: [syn2],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr15_syn_r", {
      fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_SYN_R_1",
      carrierCode: "yunda", pickupScheduledAt: T0 - 4 * HOUR_MS, reshipRequestedAt: T0 - HOUR_MS,
    })],
  ]);

  const groups = await buildDoudianDispatchQueue(h.db, { shopId: "D1", nowUtcMs: T0 });
  const qPkg = groups[0]?.packages.find((p) => p.packageId === "pkg_pr15_syn_q");
  assert.deepEqual(qPkg?.parentExternalOrderIds, [parentId, realParent]);
  assert.equal(qPkg?.parentExternalOrderIds?.some((id) => hasSyntheticChildSuffix(id)), false);

  const snap = await getDoudianCopilotStateSnapshot(h.db, { shopId: "D1", nowUtcMs: T0 });
  const rTask = snap.autoReshipTasks.find((t) => t.packageId === "pkg_pr15_syn_r");
  assert.deepEqual(rTask?.parentExternalOrderIds, [parentId]);
  assert.equal(rTask?.parentExternalOrderIds?.some((id) => hasSyntheticChildSuffix(id)), false);
});

test("PR-15.4: manual_hold + pickup_scheduled protection on closed-refund unfreeze, post-settlement/lost ambiguous synthetic refund, and channel/legacy-fulfillMode reship/logistics/bills", async () => {
  const h = createHarness();
  const w = mkWeaver("usr_pr15_prot", { weaverNo: "ZJ26920", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const extHold = "6961500000000000901";
  const settledParent = "6961500000000000950";
  const lostParent = "6961500000000000960";
  const legacyNoFmShip: ShipmentDoc = {
    ...mkShipment("pkg_pr15_leg_fm", {
      fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_LEG_FM_1", carrierCode: "yunda",
    }),
  };
  Reflect.deleteProperty(legacyNoFmShip, "fulfillMode");
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_hold_pu", {
      channel: "douyin_online", status: "manual_hold", preHoldStatus: "awaiting_seal", assignedWeaverId: w._id,
      orderIds: ["ord_pr15_hold_pu"], externalOrderIds: [extHold],
      aftersaleState: "pending_review", aftersaleOrderIds: [extHold], pendingAftersaleOrderIds: [extHold],
      orderAftersaleMap: { [extHold]: "pending_review" },
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr15_hold_pu", {
      fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_HOLD_PU_1",
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", extHold), orderId: asOrderId("ord_pr15_hold_pu"),
      packageId: asPackageId("pkg_pr15_hold_pu"), createdAt: T0,
    }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_settled", {
      channel: "douyin_online", status: "settled", assignedWeaverId: w._id,
      orderIds: ["ord_pr15_s1", "ord_pr15_s2"], externalOrderIds: [`${settledParent}_1`, `${settledParent}_2`],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr15_settled", {
      fulfillMode: "douyin_online", status: "signed", trackingNo: "YD_SETTLED_1", pickedUpAt: T0 - 10 * HOUR_MS,
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", `${settledParent}_1`), orderId: asOrderId("ord_pr15_s1"),
      packageId: asPackageId("pkg_pr15_settled"), parentExternalOrderId: settledParent, createdAt: T0,
    }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", `${settledParent}_2`), orderId: asOrderId("ord_pr15_s2"),
      packageId: asPackageId("pkg_pr15_settled"), parentExternalOrderId: settledParent, createdAt: T0,
    }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_lost", {
      channel: "douyin_online", status: "lost_compensated", assignedWeaverId: w._id,
      orderIds: ["ord_pr15_l1", "ord_pr15_l2"], externalOrderIds: [`${lostParent}_1`, `${lostParent}_2`],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr15_lost", {
      fulfillMode: "douyin_online", status: "lost_or_damaged", trackingNo: "YD_LOST_1", pickedUpAt: T0 - 10 * HOUR_MS,
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", `${lostParent}_1`), orderId: asOrderId("ord_pr15_l1"),
      packageId: asPackageId("pkg_pr15_lost"), parentExternalOrderId: lostParent, createdAt: T0,
    }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", `${lostParent}_2`), orderId: asOrderId("ord_pr15_l2"),
      packageId: asPackageId("pkg_pr15_lost"), parentExternalOrderId: lostParent, createdAt: T0,
    }],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr15_mp", { channel: "mp_wechat", status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_mp", {
      channel: "mp_wechat", status: "ready_to_ship", assignedWeaverId: w._id, orderIds: ["ord_pr15_mp"], externalOrderIds: [],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr15_mp", {
      fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", trackingNo: "KD_MP_001",
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_mismatch_fm", {
      channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: w._id, externalOrderIds: ["6961500000000000971"],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr15_mismatch_fm", {
      fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", trackingNo: "KD_MIS_001",
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_leg_fm", {
      channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: w._id, externalOrderIds: ["6961500000000000972"],
    })],
    [COLLECTIONS.SHIPMENTS, legacyNoFmShip],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr15_leg_bill", { channel: "douyin_online", status: "shipped", assignedWeaverId: w._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr15_leg_bill", {
      fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YD_LEG_BILL_1",
      shippingCostFen: asFen(300), reconciledWaybillNetFen: asFen(300), shipFeeLedgerNetFen: asFen(300), shipFeeLedgerSeq: 1,
      reconciledBillKeys: ["csv:YD_LEG_BILL_1|基础运费||300#1"],
      reconciledBillAmountsByKey: { "YD_LEG_BILL_1|基础运费|300|": 300 },
    })],
  ]);

  const unfreeze = await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [
      { externalOrderId: "6961500000000000951", parentExternalOrderId: settledParent, refundStatus: "refunded", stage: "confirmed", reason: "售后部分退款" },
      { externalOrderId: "6961500000000000961", parentExternalOrderId: lostParent, refundStatus: "refunded", stage: "confirmed", reason: "丢件后部分退" },
    ],
    closedRefundExternalIds: [extHold],
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0 + 1000,
  });
  assert.equal(unfreeze.autoUnfrozenCount, 1);
  assert.equal(unfreeze.pendingReviewHeld, 0);
  const holdAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr15_hold_pu"));
  assert.equal(holdAfter?.status, "manual_hold", "pickup_scheduled manual_hold must never auto-restore to awaiting_seal");
  assert.equal(holdAfter?.aftersaleState, undefined);

  assert.ok(unfreeze.needsAdminRefundExternalIds.includes("6961500000000000951"), "settled ambiguous synthetic refund must route to needsAdmin");
  assert.ok(unfreeze.needsAdminRefundExternalIds.includes("6961500000000000961"), "lost_compensated ambiguous synthetic refund must route to needsAdmin");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr15_settled")))?.aftersaleState, undefined);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr15_lost")))?.aftersaleState, undefined);

  for (const badPkgId of ["pkg_pr15_mp", "pkg_pr15_mismatch_fm"] as const) {
    await assert.rejects(
      () => recordAutoReshipOutcome(h.db, { packageId: badPkgId, newTrackingNo: "ZT999000111", nowUtcMs: T0 + 2000 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
    await assert.rejects(
      () => recordAutoReshipCancelOnly(h.db, { packageId: badPkgId, nowUtcMs: T0 + 2000 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
    await assert.rejects(
      () => resetCancelledDouyinPickup(h.db, { packageId: badPkgId, nowUtcMs: T0 + 2000 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
  }

  const legReship = await recordAutoReshipOutcome(h.db, {
    packageId: "pkg_pr15_leg_fm", failedCarrierCode: "yunda", newTrackingNo: "ZT_LEG_FM_2", newCarrierCode: "zto", nowUtcMs: T0 + 2500,
  });
  assert.equal(legReship.shipment.trackingNo, "ZT_LEG_FM_2");

  const reshipCancel = await recordAutoReshipCancelOnly(h.db, {
    packageId: "pkg_pr15_hold_pu", failedCarrierCode: "yunda", expectedTrackingNo: "YD_HOLD_PU_1", nowUtcMs: T0 + 3000,
  });
  assert.equal(reshipCancel.shipment.status, "ready_to_ship");
  assert.deepEqual(reshipCancel.shipment.voidedTrackingNos, ["YD_HOLD_PU_1"]);
  const billRes = await reconcileDouyinShippingBills(h.db, {
    bills: [
      { trackingNo: "YD_HOLD_PU_1", totalCostFen: asFen(350), billKey: "csv:YD_HOLD_PU_1|基础运费|350|2026-12-14 11:00:00" },
      { trackingNo: "YD_LEG_BILL_1", totalCostFen: asFen(50), billKey: "csv:YD_LEG_BILL_1|续重费|50|2026-12-14 12:00:00" },
    ],
    nowUtcMs: T0 + 4000,
  });
  assert.equal(billRes.updatedCount, 2);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr15_hold_pu")))?.shippingCostFen, 350);
  const legBillShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr15_leg_bill"));
  assert.equal(legBillShip?.reconciledBillAmountsByKey?.["wbp:YD_LEG_BILL_1|YD_LEG_BILL_1|基础运费|300|"], 300);
  const logNoop = await importDouyinLogisticsCsv(h.db, {
    rows: [{ externalOrderId: extHold, trackingNo: "YD_HOLD_PU_1", pickedUpAtMs: T0 + 5000 }],
    nowUtcMs: T0 + 5000,
  });
  assert.equal(logNoop.shippedUpdated, 0, "manual_hold without pickup_scheduled must not advance on voided trackingNo");
});
