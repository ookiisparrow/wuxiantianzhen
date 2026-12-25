import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, asOrderId, asPackageId, asRefundId, asTicketId, type ExternalOrderIndexDoc, type OrderPackageDoc, type TicketDoc } from "@wxtz/shared";
import { commitDouyinImport, previewDouyinImport, externalOrderIndexId } from "../index.ts";
import { createHarness, mkDyRow, mkPkg, mkWeaver, putMany, seedCatalog, T0 } from "./_helpers.ts";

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
