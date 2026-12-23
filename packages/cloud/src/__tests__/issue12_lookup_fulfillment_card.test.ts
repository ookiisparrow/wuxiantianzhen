import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS,
  DAY_MS,
  REGION_LABELS,
  ZERO_FEN,
  asAddressId,
  asFen,
  asOrderId,
  asPackageId,
  asSkuCode,
  asTrackingNo,
  asUserId,
  asYarnCode,
  type AddressDoc,
  type ExternalOrderIndexDoc,
  type OrderDoc,
  type OrderFulfillmentCard,
  type OrderPackageDoc,
  type ShipmentDoc,
  type UserDoc,
} from "@wxtz/shared";
import { externalOrderIndexId, shipmentId } from "../index.ts";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import { createHarness } from "./_helpers.ts";

const NOW = Date.UTC(2026, 11, 20, 4, 0, 0);

async function seedCustomLookupCase(
  h: ReturnType<typeof createHarness>,
  spec: {
    externalOrderId: string;
    orderId: string;
    packageId: string;
    packageStatus: OrderPackageDoc["status"];
    weaver?: UserDoc;
    sendAddress?: AddressDoc;
    trackingNo?: string;
  },
): Promise<void> {
  if (spec.weaver) await h.db.put<UserDoc>(COLLECTIONS.USERS, spec.weaver);
  if (spec.sendAddress) await h.db.put<AddressDoc>(COLLECTIONS.ADDRESSES, spec.sendAddress);
  await h.db.transaction(async (tx) => {
    await tx.insert<OrderDoc>(COLLECTIONS.ORDERS, {
      _id: asOrderId(spec.orderId),
      channel: "douyin_online",
      externalOrderId: spec.externalOrderId,
      skuCode: asSkuCode("TZ-SASA-01"),
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: ZERO_FEN,
      status: "paid",
      createdAt: NOW - DAY_MS,
      updatedAt: NOW,
    });
    await tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      _id: asPackageId(spec.packageId),
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: [asOrderId(spec.orderId)],
      externalOrderIds: [spec.externalOrderId],
      buyerProvince: "北京市",
      buyerCity: "北京市",
      itemsSnapshot: [
        {
          skuCode: asSkuCode("TZ-SASA-01"),
          skuName: "天真宝宝·sasa 挂件",
          qty: 1,
          standardMin: 90,
          yarnBomSnapshot: [{ yarnCode: asYarnCode("YARN-WHITE-01"), consumedG: 20 }],
          materialCostFen: asFen(269),
          craftFeeFen: asFen(2800),
          yarnPoolAccrualFen: asFen(400),
          weaverShipShareFen: asFen(300),
          saleType: "made_to_order",
        },
      ],
      totalMin: 90,
      status: spec.packageStatus,
      ...(spec.weaver ? { assignedWeaverId: spec.weaver._id } : {}),
      ...(spec.packageStatus === "shipped" ? { shippedAt: NOW - 60_000 } : {}),
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "required",
      dispatchableAt: NOW - DAY_MS,
      version: 1,
      updatedAt: NOW,
    });
    await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", spec.externalOrderId),
      orderId: asOrderId(spec.orderId),
      packageId: asPackageId(spec.packageId),
      createdAt: NOW - DAY_MS,
    });
    if (spec.trackingNo) {
      await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
        _id: shipmentId(asPackageId(spec.packageId)),
        packageId: asPackageId(spec.packageId),
        fulfillMode: "douyin_online",
        trackingNo: asTrackingNo(spec.trackingNo),
        carrierCode: "zhongtong",
        ...(spec.packageStatus === "shipped" ? { pickedUpAt: NOW - 60_000 } : {}),
        pickupRetryCount: 0,
        status: spec.packageStatus === "shipped" ? "in_transit" : "pickup_scheduled",
        version: 1,
        updatedAt: NOW,
      });
    }
  });
}

test("issue #12: lookupOrderFulfillmentCard returns real weaverRegion and double-blind safeProofText on DY_SEED_READY_01 and DY_SEED_HOLD_01", async () => {
  const h = createHarness({ now: NOW });
  await seedDevBaseline(h.db, { nowUtcMs: NOW, bankCryptoSecret: h.bankKey });

  const readyCard = await h.admin<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", {
    externalOrderId: "DY_SEED_READY_01",
  });
  assert.equal(readyCard.found, true);
  assert.equal(readyCard.weaverRegion, "浙江");
  assert.equal(readyCard.weaverNo, "WV-JZH-001");
  assert.equal(typeof readyCard.safeProofText, "string");
  assert.ok((readyCard.safeProofText ?? "").length > 0, "safeProofText must be non-empty");
  assert.ok(readyCard.safeProofText!.includes("DY_SEED_READY_01"));
  assert.ok(readyCard.safeProofText!.includes("浙江 · WV-JZH-001"));
  for (const forbidden of ["ready_to_ship", "林织巧", "嘉兴", "13800001111", "pkg_ready_seed_01", "usr_w_live_01"]) {
    assert.equal(
      readyCard.safeProofText!.includes(forbidden),
      false,
      `safeProofText must not leak ${forbidden}`,
    );
  }

  const holdCard = await h.admin<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", {
    externalOrderId: "DY_SEED_HOLD_01",
  });
  assert.equal(holdCard.found, true);
  assert.equal(holdCard.weaverRegion, undefined);
  assert.equal(holdCard.weaverNo, undefined);
  assert.equal(typeof holdCard.safeProofText, "string");
  assert.ok((holdCard.safeProofText ?? "").length > 0, "unassigned safeProofText must be non-empty");
  assert.ok(holdCard.safeProofText!.includes("DY_SEED_HOLD_01"));
  assert.equal(holdCard.safeProofText!.includes("江浙沪"), false);
  assert.equal(holdCard.safeProofText!.includes("manual_hold"), false);

  const batch = await h.admin<{ cards: Record<string, OrderFulfillmentCard> }>(
    "admin.batchLookupOrderFulfillmentCards",
    { externalOrderIds: ["DY_SEED_READY_01", "DY_SEED_HOLD_01", "DY_NON_EXISTENT_99"] },
  );
  assert.equal(batch.cards["DY_SEED_READY_01"]?.weaverRegion, "浙江");
  assert.equal(batch.cards["DY_SEED_READY_01"]?.safeProofText, readyCard.safeProofText);
  assert.equal(batch.cards["DY_SEED_HOLD_01"]?.weaverRegion, undefined);
  assert.equal(batch.cards["DY_SEED_HOLD_01"]?.safeProofText, holdCard.safeProofText);
  assert.equal(batch.cards["DY_NON_EXISTENT_99"]?.found, false);
});

test("issue #12: lookupOrderFulfillmentCard resolves non-JZH province, sendAddr fallback, and regionCode fallback without PII", async () => {
  const h = createHarness({ now: NOW });

  await seedCustomLookupCase(h, {
    externalOrderId: "DY_ISSUE12_GD_01",
    orderId: "ord_issue12_gd_01",
    packageId: "pkg_issue12_gd_01",
    packageStatus: "shipped",
    trackingNo: "ZT7580123456",
    weaver: {
      _id: asUserId("usr_w_gd_01"),
      phone: "13988887777",
      realName: "陈粤巧",
      roles: ["weaver"],
      tags: [],
      verifyLevel: "payee",
      weaverNo: "GD26101",
      regionCode: "south_central",
      cityQuotaKey: "广东省-广州市",
      funnelStage: "approved",
      acceptingOrders: true,
      acceptsTrial: false,
      restDays: [],
      dailyCapacityMin: 300,
      speedFactor: 1,
      stockQuota: {},
      creditScore: 105,
      consecutiveTimeouts: 0,
      createdAt: NOW - 10 * DAY_MS,
      updatedAt: NOW,
    },
  });

  await seedCustomLookupCase(h, {
    externalOrderId: "DY_ISSUE12_NORTH_ADDR",
    orderId: "ord_issue12_north_addr",
    packageId: "pkg_issue12_north_addr",
    packageStatus: "making",
    weaver: {
      _id: asUserId("usr_w_north_addr"),
      phone: "13966665555",
      realName: "赵齐鲁",
      roles: ["weaver"],
      tags: [],
      verifyLevel: "payee",
      weaverNo: "WV-NORTH-01",
      regionCode: "north",
      defaultSendAddrId: asAddressId("addr_w_north_sd"),
      funnelStage: "approved",
      acceptingOrders: true,
      acceptsTrial: false,
      restDays: [],
      dailyCapacityMin: 300,
      speedFactor: 1,
      stockQuota: {},
      creditScore: 100,
      consecutiveTimeouts: 0,
      createdAt: NOW - 10 * DAY_MS,
      updatedAt: NOW,
    },
    sendAddress: {
      _id: asAddressId("addr_w_north_sd"),
      ownerUserId: asUserId("usr_w_north_addr"),
      type: "weaver_send",
      contactName: "赵齐鲁",
      contactPhone: "13966665555",
      province: "山东省",
      city: "济南市",
      district: "历下区",
      detail: "泉城路 66 号",
      isDefault: true,
      createdAt: NOW - 10 * DAY_MS,
      updatedAt: NOW,
    },
  });

  await seedCustomLookupCase(h, {
    externalOrderId: "DY_ISSUE12_NORTH_FALLBACK",
    orderId: "ord_issue12_north_fb",
    packageId: "pkg_issue12_north_fb",
    packageStatus: "photo_review",
    weaver: {
      _id: asUserId("usr_w_north_fb"),
      phone: "13944443333",
      realName: "孙北巧",
      roles: ["weaver"],
      tags: [],
      verifyLevel: "payee",
      weaverNo: "WV-NORTH-02",
      regionCode: "north",
      funnelStage: "approved",
      acceptingOrders: true,
      acceptsTrial: false,
      restDays: [],
      dailyCapacityMin: 300,
      speedFactor: 1,
      stockQuota: {},
      creditScore: 100,
      consecutiveTimeouts: 0,
      createdAt: NOW - 10 * DAY_MS,
      updatedAt: NOW,
    },
  });

  const gdCard = await h.admin<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", {
    externalOrderId: "DY_ISSUE12_GD_01",
  });
  assert.equal(gdCard.weaverRegion, "广东");
  assert.equal(gdCard.weaverNo, "GD26101");
  assert.ok(gdCard.safeProofText?.includes("广东 · GD26101"));
  assert.ok(gdCard.safeProofText?.includes("ZT7580123456"));
  for (const forbidden of ["江浙沪", "陈粤巧", "广州", "13988887777", "pkg_issue12_gd_01", "shipped"]) {
    assert.equal(gdCard.safeProofText?.includes(forbidden), false, `GD safeProofText must not leak ${forbidden}`);
  }

  const northAddrCard = await h.admin<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", {
    externalOrderId: "DY_ISSUE12_NORTH_ADDR",
  });
  assert.equal(northAddrCard.weaverRegion, "山东");
  assert.ok(northAddrCard.safeProofText?.includes("山东 · WV-NORTH-01"));
  for (const forbidden of ["江浙沪", "赵齐鲁", "济南", "泉城路", "13966665555", "making"]) {
    assert.equal(northAddrCard.safeProofText?.includes(forbidden), false, `North addr safeProofText must not leak ${forbidden}`);
  }

  const northFallbackCard = await h.admin<OrderFulfillmentCard>("admin.lookupOrderFulfillmentCard", {
    externalOrderId: "DY_ISSUE12_NORTH_FALLBACK",
  });
  assert.equal(northFallbackCard.weaverRegion, REGION_LABELS.north);
  assert.ok(northFallbackCard.safeProofText?.includes(`${REGION_LABELS.north} · WV-NORTH-02`));
  for (const forbidden of ["江浙沪", "孙北巧", "13944443333", "photo_review"]) {
    assert.equal(northFallbackCard.safeProofText?.includes(forbidden), false, `North fallback safeProofText must not leak ${forbidden}`);
  }
});
