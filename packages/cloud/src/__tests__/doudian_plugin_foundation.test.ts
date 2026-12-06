import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  PROVINCE_SHORT_CODES,
  WEAVER_SHORT_CODE_RE,
  asFen,
  formatDoudianAddressAlias,
  formatWeaverShortCode,
  inferProvinceShortCode,
  nextNonFourShortSeq,
  type AddressDoc,
  type OrderPackageDoc,
  type PatternDoc,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  createMockExternalPorts,
  dispatchCloudAction,
  shipmentId,
  signAdminJwt,
} from "../index.ts";

const SECRET = "test-doudian-plugin-foundation-secret";

async function seedMinimalCatalog(db: InMemoryDb, t0: number): Promise<void> {
  await db.put<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, {
    _id: "YARN-W1",
    name: "奶白",
    brand: "江南线厂",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(400),
    supplierId: "SUP1",
    supplierSkuCode: "JZH-01",
    status: "active",
  });
  for (const [sku, patId, name] of [
    ["TZ-SASA-01", "pat_sasa", "sasa挂件"],
    ["TZ-PAPA-01", "pat_papa", "papa挂件"],
  ] as const) {
    await db.put<PatternDoc>(COLLECTIONS.PATTERNS, {
      _id: patId,
      skuCode: sku,
      version: 1,
      parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "6X", stitchCount: 6 }] }],
      authorUserId: "usr_admin",
      status: "approved",
      updatedAt: t0,
    });
    await db.put<StyleDoc>(COLLECTIONS.STYLES, {
      _id: sku,
      name,
      riskClass: "core",
      standardMin: 120,
      patternId: patId,
      yarnBom: [{ yarnCode: "YARN-W1", netWeightG: 20 }],
      wasteRateBp: 1000,
      extraAccessoryCostFen: asFen(0),
      materialCostFen: asFen(200),
      yarnPoolAccrualFen: asFen(400),
      craftFeeFen: asFen(2500),
      royaltyFen: asFen(0),
      creatorQcFeeFen: asFen(0),
      trafficCommissionBp: 0,
      qcOwner: "reviewer_or_admin",
      requiresEnrollment: false,
      weaverShipShareFen: asFen(300),
      ownerType: "platform",
      status: "active",
    });
  }
}

async function onboardWeaverToContract(params: {
  db: InMemoryDb;
  ports: ReturnType<typeof createMockExternalPorts>;
  adminToken: string;
  openid: string;
  phone: string;
  province: string;
  city: string;
  realName: string;
  shippingMode: "auto_pickup" | "self_dropoff";
  t0: number;
}): Promise<UserDoc> {
  const { db, ports, adminToken, openid, phone, province, city, realName, shippingMode, t0 } = params;
  const login = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid, adminJwtSecret: SECRET, nowUtcMs: t0 },
    "auth.login",
    { phone },
  );
  assert.equal(login.ok, true);
  const userId = (login as any).data.user._id as string;

  await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid, adminJwtSecret: SECRET, nowUtcMs: t0 + 10 },
    "weaver.saveAddress",
    {
      contactName: realName,
      contactPhone: phone,
      province,
      city,
      district: "西湖区",
      detail: "文三路 88 号",
      isDefault: true,
    },
  );
  const step1 = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid, adminJwtSecret: SECRET, nowUtcMs: t0 + 20 },
    "weaver.funnelStep1",
    { province, city, quizCorrectCount: 8, portfolioPhotoFileIds: ["f1", "f2", "f3"], ageConfirmed: true },
  );
  assert.equal(step1.ok, true, JSON.stringify(step1));
  const passPort = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 30 },
    "admin.funnelPassPortfolio",
    { userId },
  );
  assert.equal(passPort.ok, true, JSON.stringify(passPort));
  const unlock = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid, adminJwtSecret: SECRET, nowUtcMs: t0 + 35 },
    "weaver.unlockExamSample",
    {},
  );
  assert.equal(unlock.ok, true, JSON.stringify(unlock));
  const passTrial = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 40 },
    "admin.funnelPassTrialPhotos",
    { userId },
  );
  assert.equal(passTrial.ok, true, JSON.stringify(passTrial));
  const sampleRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 50 },
    "admin.funnelSampleInspect",
    { userId, trackingNo: `SMP_${phone}`, passed: true, shippingModeConfirmed: shippingMode },
  );
  assert.equal(sampleRes.ok, true, JSON.stringify(sampleRes));
  const signed = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 60 },
    "admin.funnelApproveContract",
    { userId, contractVersion: "v2026.12" },
  );
  assert.equal(signed.ok, true, JSON.stringify(signed));
  return (signed as any).data as UserDoc;
}

test("1. 31-province 2-letter GB short codes are unique, skip digit 4, and auto-assign auto_pickup weavers to live(pending_sync)", async () => {
  const values = Object.values(PROVINCE_SHORT_CODES);
  assert.equal(values.length, 31);
  assert.equal(new Set(values).size, 31);
  assert.equal(inferProvinceShortCode("浙江省"), "ZJ");
  assert.equal(inferProvinceShortCode("河南省"), "HA");
  assert.equal(inferProvinceShortCode("陕西省"), "SN");
  assert.equal(nextNonFourShortSeq(103), 103);
  assert.equal(nextNonFourShortSeq(104), 105);
  assert.equal(nextNonFourShortSeq(139), 139);
  assert.equal(nextNonFourShortSeq(140), 150);
  assert.equal(nextNonFourShortSeq(399), 399);
  assert.equal(nextNonFourShortSeq(400), 500);
  assert.equal(formatWeaverShortCode("ZJ", 2026, 104), "ZJ26105");
  assert.match(formatWeaverShortCode("ZJ", 2026, 108), WEAVER_SHORT_CODE_RE);
  assert.equal(
    formatDoudianAddressAlias({ shopId: "D1", weaverNo: "ZJ26108", realName: "王秀英", fallbackCarrierTag: "邮" }),
    "D1-ZJ26108-王秀英-邮",
  );

  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 11, 6, 4, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: t0 + DAY_MS }, SECRET);

  const w1 = await onboardWeaverToContract({
    db,
    ports,
    adminToken,
    openid: "oid_zj_1",
    phone: "13811110001",
    province: "浙江省",
    city: "杭州市",
    realName: "王秀英",
    shippingMode: "auto_pickup",
    t0,
  });
  const w2 = await onboardWeaverToContract({
    db,
    ports,
    adminToken,
    openid: "oid_zj_2",
    phone: "13811110002",
    province: "浙江省",
    city: "宁波市",
    realName: "李巧云",
    shippingMode: "auto_pickup",
    t0: t0 + 1000,
  });
  const wVillage = await onboardWeaverToContract({
    db,
    ports,
    adminToken,
    openid: "oid_js_v",
    phone: "13811110003",
    province: "江苏省",
    city: "宿迁市",
    realName: "陈阿婆",
    shippingMode: "self_dropoff",
    t0: t0 + 2000,
  });

  assert.equal(w1.weaverNo, "ZJ26101");
  assert.equal(w1.pool, "live");
  assert.equal(w1.doudianShopId, "D1");
  assert.equal(w1.doudianAddrSyncState, "pending_sync");
  assert.equal(w1.doudianAddressAlias, "D1-ZJ26101-王秀英");

  assert.equal(w2.weaverNo, "ZJ26102");
  assert.equal(w2.pool, "live");

  assert.equal(wVillage.weaverNo, "JS26101");
  assert.equal(wVillage.pool, "mp");
});

test("2. Doudian address sync gate, dirty_addr_changed circuit breaker, Lock 1 cold_evicted guard, pickup_scheduled vs shipped split, bills, queue & fulfillment card", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 11, 6, 4, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: t0 + 7 * DAY_MS }, SECRET);
  await seedMinimalCatalog(db, t0);

  const w1 = await onboardWeaverToContract({
    db,
    ports,
    adminToken,
    openid: "oid_w_gate",
    phone: "13922220001",
    province: "浙江省",
    city: "嘉兴市",
    realName: "林织巧",
    shippingMode: "auto_pickup",
    t0,
  });
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w1._id, () => true, (u) => ({ ...u, creditScore: 130 }));
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 100 },
    "admin.generateBagStickers",
    { weaverId: w1._id, batchId: "B1", codes: ["BAG-G-01", "BAG-G-02"] },
  );

  // Unsynced (`pending_sync`) weaver MUST yield 0 commodity-card craft capacity and block Doudian dispatch
  const stockBeforeSync = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 200 },
    "admin.liveSafeStockPlan",
    { horizonDays: 5 },
  );
  assert.equal(stockBeforeSync.ok, true);
  assert.equal((stockBeforeSync as any).data["TZ-SASA-01"].craftCapacity, 0);

  // Import 2 different-SKU orders to the SAME buyer city (triggers collision_high_risk in dispatch queue!)
  const imp = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 300 },
    "admin.commitDouyinCsv",
    {
      confirmZeroRefundsToday: true,
      dispatchableAtMs: t0 + 300,
      orderRows: [
        {
          externalOrderId: "6931000000000000101",
          skuCode: "TZ-SASA-01",
          qty: 1,
          paidFen: 5800,
          province: "广东省",
          city: "深圳市",
          maskedName: "白*",
          maskedPhone: "138****1001",
        },
        {
          externalOrderId: "6931000000000000102",
          skuCode: "TZ-PAPA-01",
          qty: 1,
          paidFen: 5800,
          province: "广东省",
          city: "深圳市",
          maskedName: "白*",
          maskedPhone: "138****1002",
        },
      ],
    },
  );
  assert.equal(imp.ok, true);

  await dispatchCloudAction({ db, ports, adminJwtSecret: SECRET, nowUtcMs: t0 + 400 }, "cron.dispatchTick", {});
  const pkgsBeforeSync = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  assert.ok(pkgsBeforeSync.every((p) => p.status === "waiting_dispatch"));

  // Sync address in Doudian address book -> unlocks liveSafeStockPlan & dispatch
  const syncRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 500 },
    "admin.syncWeaverDoudianAddress",
    { userId: w1._id, state: "synced" },
  );
  assert.equal(syncRes.ok, true);
  assert.equal((syncRes as any).data.doudianAddrSyncState, "synced");

  const stockWithBacklog = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 550 },
    "admin.liveSafeStockPlan",
    { horizonDays: 5 },
  );
  assert.equal(stockWithBacklog.ok, true);
  assert.ok((stockWithBacklog as any).data["TZ-SASA-01"].craftCapacity > 0);

  await dispatchCloudAction({ db, ports, adminJwtSecret: SECRET, nowUtcMs: t0 + 600 }, "cron.dispatchTick", {});
  const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  assert.equal(pkgs.length, 2);
  assert.ok(pkgs.every((p) => p.status === "offered" && p.assignedWeaverId === w1._id));

  // Lock 1: MUST reject `cold_evicted` while weaver holds in-flight Douyin packages
  const blockedEvict = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 650 },
    "admin.syncWeaverDoudianAddress",
    { userId: w1._id, state: "cold_evicted" },
  );
  assert.equal(blockedEvict.ok, false);
  if (!blockedEvict.ok) assert.equal(blockedEvict.code, ERROR_CODES.INVALID_STATE_TRANSITION);

  // Weaver accepts & finishes both packages (skip review) -> ready_to_ship
  for (let i = 0; i < pkgs.length; i++) {
    const p = pkgs[i]!;
    await dispatchCloudAction(
      { db, ports, app: "mp-weaver", openid: "oid_w_gate", adminJwtSecret: SECRET, nowUtcMs: t0 + 700 + i * 10 },
      "weaver.respondOffer",
      { packageId: p._id, decision: "accept" },
    );
    const sub = await dispatchCloudAction(
      { db, ports, app: "mp-weaver", openid: "oid_w_gate", adminJwtSecret: SECRET, nowUtcMs: t0 + 800 + i * 10 },
      "weaver.submitFinishedWork",
      {
        packageId: p._id,
        photoSlots: { frontOnScaleCard: `f_${i}`, sidePlumpness: `s_${i}` },
        imageHashes: [`h_f_${i}`, `h_s_${i}`],
        bagStickerCode: `BAG-G-0${i + 1}`,
        sealedPhotoFileId: `seal_${i}`,
      },
    );
    assert.equal(sub.ok, true);
    assert.equal((sub as any).data.nextStatus, "ready_to_ship");
  }

  // Dispatch queue groups both packages under w1 with `collision_high_risk`
  const qRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 900 },
    "admin.listDoudianDispatchQueue",
    {},
  );
  assert.equal(qRes.ok, true);
  const group = (qRes as any).data.groups[0];
  assert.equal(group.weaverNo, "ZJ26101");
  assert.equal(group.packageCount, 2);
  assert.equal(group.riskLevel, "collision_high_risk");
  assert.ok(group.commaOrderIds.includes("6931000000000000101") && group.commaOrderIds.includes("6931000000000000102"));

  // P0-2 / 包裹中心 waybill-only import (empty 揽件时间) -> `pickup_scheduled`, package STAYS `ready_to_ship`!
  const schedRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 1000 },
    "admin.importDouyinLogistics",
    {
      rows: [{ externalOrderId: "6931000000000000101", trackingNo: "JT2221925614293", carrierCode: "jtexpress" }],
    },
  );
  assert.equal(schedRes.ok, true);
  assert.equal((schedRes as any).data.pickupScheduledUpdated, 1);
  assert.equal((schedRes as any).data.shippedUpdated, 0);
  const p1AfterSched = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgs[0]!._id);
  const s1AfterSched = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgs[0]!._id));
  assert.equal(p1AfterSched?.status, "ready_to_ship");
  assert.equal(s1AfterSched?.status, "pickup_scheduled");

  // Plan 1: Weaver reverse-scan reports trackingNo on pkg2, and catches mismatch on pkg1!
  const mismatch = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_gate", adminJwtSecret: SECRET, nowUtcMs: t0 + 1050 },
    "weaver.reportTrackingNo",
    { packageId: pkgs[0]!._id, trackingNo: "JT_WRONG_LABEL_999" },
  );
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, ERROR_CODES.VALIDATION_ERROR);

  const reverseBind = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_gate", adminJwtSecret: SECRET, nowUtcMs: t0 + 1060 },
    "weaver.reportTrackingNo",
    { packageId: pkgs[1]!._id, trackingNo: "770359917742954", carrierCode: "shentong" },
  );
  assert.equal(reverseBind.ok, true);
  assert.equal((reverseBind as any).data.shipment.status, "pickup_scheduled");

  // Multi-anomaly duplicate rows from 包裹中心 with real `pickedUpAtMs` deduplicate cleanly & transition to `shipped`
  const tPickup = t0 + 2 * HOUR_MS;
  const pickRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: tPickup },
    "admin.importDouyinLogistics",
    {
      rows: [
        {
          externalOrderId: "6931000000000000101",
          trackingNo: "JT2221925614293",
          carrierCode: "jtexpress",
          pickedUpAtMs: tPickup,
          anomalyTypes: ["即将发运超时"],
        },
        {
          externalOrderId: "6931000000000000101",
          trackingNo: "JT2221925614293",
          carrierCode: "jtexpress",
          pickedUpAtMs: tPickup,
          anomalyTypes: ["即将揽收超时"],
        },
        {
          externalOrderId: "6931000000000000102",
          trackingNo: "770359917742954",
          carrierCode: "shentong",
          pickedUpAtMs: tPickup,
        },
      ],
    },
  );
  assert.equal(pickRes.ok, true);
  assert.equal((pickRes as any).data.shippedUpdated, 2);
  assert.equal((pickRes as any).data.mergedDuplicatesCount, 1);

  const s1Picked = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgs[0]!._id));
  assert.equal(s1Picked?.status, "in_transit");
  assert.equal(s1Picked?.pickedUpAt, tPickup);
  assert.deepEqual(s1Picked?.anomalyTypes, ["即将发运超时", "即将揽收超时"]);

  // Reconcile dual-row freight bill onto ShipmentDoc
  const billRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: tPickup + DAY_MS },
    "admin.reconcileDouyinShippingBills",
    {
      bills: [
        { trackingNo: "JT2221925614293", totalCostFen: 350 },
        { trackingNo: "JT2221925614293", totalCostFen: 43 },
      ],
    },
  );
  assert.equal(billRes.ok, true);
  assert.equal((billRes as any).data.updatedCount, 1);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgs[0]!._id)))?.shippingCostFen, 393);

  // P1-1 / P1-2 FeiGe & After-Sales fulfillment X-ray card
  const cardRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: tPickup + DAY_MS },
    "admin.lookupOrderFulfillmentCard",
    { externalOrderId: "6931000000000000101" },
  );
  assert.equal(cardRes.ok, true);
  assert.equal((cardRes as any).data.found, true);
  assert.equal((cardRes as any).data.weaverNo, "ZJ26101");
  assert.equal((cardRes as any).data.isMakingOrPast, true);
  assert.equal((cardRes as any).data.trackingNo, "JT2221925614293");
  assert.deepEqual((cardRes as any).data.anomalyTypes, ["即将发运超时", "即将揽收超时"]);

  // Weaver updates send address -> trips `dirty_addr_changed` circuit breaker!
  await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_gate", adminJwtSecret: SECRET, nowUtcMs: tPickup + DAY_MS + 100 },
    "weaver.saveAddress",
    {
      contactName: "林织巧",
      contactPhone: "13922220001",
      province: "浙江省",
      city: "嘉兴市",
      district: "南湖区",
      detail: "搬家新址 99 号",
      isDefault: true,
    },
  );
  const wAfterMove = await db.get<UserDoc>(COLLECTIONS.USERS, w1._id);
  assert.equal(wAfterMove?.doudianAddrSyncState, "dirty_addr_changed");

  // Once both packages are shipped (zero in-flight pre-ship Douyin orders), Lock 1 allows `cold_evicted`
  const okEvict = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: tPickup + DAY_MS + 200 },
    "admin.syncWeaverDoudianAddress",
    { userId: w1._id, state: "cold_evicted" },
  );
  assert.equal(okEvict.ok, true);
  assert.equal((okEvict as any).data.doudianAddrSyncState, "cold_evicted");
});
