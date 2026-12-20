import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, asPatternId, asSkuCode, type ShipmentDoc, type StyleDoc, asTrackingNo } from "@wxtz/shared";
import {
  bindStyleDoudianProduct, buildDoudianDispatchQueue, publishUnifiedCatalogItem, shipmentId, upsertStyleWithBom,
} from "../index.ts";
import { createHarness, mkPkg, mkWeaver, putMany, seedCatalog, T0 } from "./_helpers.ts";

test("Wave 5 [M4-01 D8a]: buildDoudianDispatchQueue excludes already pickup_scheduled packages from collision_high_risk", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-SASA-01" });
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-PAPA-01" });
  const weaver = mkWeaver("usr_w_w5_col", { weaverNo: "ZJ26501", pool: "live", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26501", defaultSendAddrId: "addr_w5_col" });
  // Package 1: ALREADY pickup_scheduled to Hangzhou with SKU-A
  const pkg1 = mkPkg("pkg_w5_sched", {
    channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", assignedWeaverId: weaver._id,
    status: "ready_to_ship", buyerProvince: "浙江省", buyerCity: "杭州市",
    externalOrderIds: ["6965000000000000001"], itemsSnapshot: [{ skuCode: asSkuCode("TZ-SASA-01"), skuName: "SASA", qty: 1, standardMin: 30, craftFeeFen: 1200 as any, yarnPoolAccrualFen: 300 as any, yarnBomSnapshot: [], materialCostFen: 200 as any, weaverShipShareFen: 300 as any, saleType: "made_to_order" }],
  });
  const ship1: ShipmentDoc = { _id: shipmentId(pkg1._id), packageId: pkg1._id, fulfillMode: "douyin_online", trackingNo: asTrackingNo("YD500001"), pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: T0 };
  // Package 2: UNSCHEDULED to Hangzhou with SKU-B (different SKU, same city, but pkg1 is ALREADY scheduled!)
  const pkg2 = mkPkg("pkg_w5_unsched", {
    channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", assignedWeaverId: weaver._id,
    status: "ready_to_ship", buyerProvince: "浙江省", buyerCity: "杭州市",
    externalOrderIds: ["6965000000000000002"], itemsSnapshot: [{ skuCode: asSkuCode("TZ-PAPA-01"), skuName: "PAPA", qty: 1, standardMin: 30, craftFeeFen: 1200 as any, yarnPoolAccrualFen: 300 as any, yarnBomSnapshot: [], materialCostFen: 200 as any, weaverShipShareFen: 300 as any, saleType: "made_to_order" }],
  });
  const ship2: ShipmentDoc = { _id: shipmentId(pkg2._id), packageId: pkg2._id, fulfillMode: "douyin_online", pickupRetryCount: 0, status: "ready_to_ship", version: 1, updatedAt: T0 };
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ADDRESSES, { _id: "addr_w5_col", ownerUserId: weaver._id, type: "weaver_send", contactName: "张", contactPhone: "13800050001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号", isDefault: true, createdAt: T0, updatedAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, pkg1], [COLLECTIONS.SHIPMENTS, ship1],
    [COLLECTIONS.ORDER_PACKAGES, pkg2], [COLLECTIONS.SHIPMENTS, ship2],
  ]);

  const queue = await buildDoudianDispatchQueue(h.db, { nowUtcMs: T0 + 1000 });
  assert.equal(queue.length, 1);
  assert.equal(queue[0]!.riskLevel, "single", "already pickup_scheduled pkg1 must NOT cause collision_high_risk with single unscheduled pkg2");
});

test("Wave 5 [M8-06 D6]: newly published/bound styles default autoSyncDoudianStock=true while unbound legacy styles stay protected", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, skuCode: "TZ-SASA-01" });

  // 1) Unbound legacy style via upsertStyleWithBom stays undefined (protected)
  await h.db.put(COLLECTIONS.PATTERNS, { _id: asPatternId("pat_leg_w5"), skuCode: asSkuCode("SKU-LEG-W5"), version: 1, status: "approved", authorUserId: "usr_admin", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "6X", stitchCount: 6 }] }], updatedAt: T0 });
  await upsertStyleWithBom(h.db, {
    _id: asSkuCode("SKU-LEG-W5"), name: "旧款测试", riskClass: "core", standardMin: 40, patternId: asPatternId("pat_leg_w5"),
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], wasteRateBp: 1000, extraAccessoryCostFen: 0,
    yarnPoolAccrualFen: 300, craftFeeFen: 1200, weaverShipShareFen: 300, status: "active",
  });
  const leg = await h.db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("SKU-LEG-W5"));
  assert.equal(leg?.autoSyncDoudianStock, undefined, "unbound legacy style must NOT silently auto-enable stock increase");

  // 2) Binding a doudianProductId on a style with undefined autoSyncDoudianStock defaults to true
  const bound = await bindStyleDoudianProduct(h.db, { skuCode: asSkuCode("SKU-LEG-W5"), doudianProductId: "385899990099" });
  assert.equal(bound.autoSyncDoudianStock, true, "newly bound Doudian product must default autoSyncDoudianStock=true");

  // 3) Explicitly turning it off stays false even on subsequent productId rebind
  await bindStyleDoudianProduct(h.db, { skuCode: asSkuCode("SKU-LEG-W5"), autoSyncDoudianStock: false });
  const rebound = await bindStyleDoudianProduct(h.db, { skuCode: asSkuCode("SKU-LEG-W5"), doudianProductId: "385899990100" });
  assert.equal(rebound.autoSyncDoudianStock, false, "explicit autoSyncDoudianStock=false must stay protected");

  // 4) publishUnifiedProduct defaults autoSyncDoudianStock=true for new products
  const pub = await publishUnifiedCatalogItem(h.db, {
    skuCode: asSkuCode("TZ-NEW-W5"), title: "原创手工毛线钩织可爱小挂件新款", priceFen: 6800, craftFeeFen: 1500, yarnPoolAccrualFen: 300, standardMin: 45,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }], patternId: asPatternId("pat_sasa_01"),
  }, T0);
  assert.equal(pub.style.autoSyncDoudianStock, true, "newly published unified style must default autoSyncDoudianStock=true");
});
