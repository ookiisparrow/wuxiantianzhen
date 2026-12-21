import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  ERROR_CODES,
  REQUIRED_APPLICABLE_AGE,
  asFen,
  asPatternId,
  asProductId,
  asSkuCode,
  asUserId,
  computeMinBreakEvenPriceFen,
  validateDoudianListingDraft,
  type DoudianListingDraftSpec,
  type ProductDoc,
  type StyleDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  createMockExternalPorts,
  dispatchCloudAction,
  signAdminJwt,
} from "../index.ts";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";

const SECRET = "wxtz-pr06-test-secret-2026-min32-chars";
const BANK_KEY = "wxtz-pr06-bank-key-2026-min32-chars";
const NOW = 1_764_200_000_000;

async function setupHarness() {
  const db = new InMemoryDb();
  await seedDevBaseline(db, { nowUtcMs: NOW, bankCryptoSecret: BANK_KEY });
  const ctx = {
    db,
    ports: createMockExternalPorts(),
    adminJwtSecret: SECRET,
    adminToken: signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: NOW + 3_600_000 }, SECRET),
    bankCryptoSecret: BANK_KEY,
    nowUtcMs: NOW,
  };
  return { db, ctx };
}

function makeDraftSpec(overrides: Partial<DoudianListingDraftSpec> = {}): DoudianListingDraftSpec {
  return {
    skuCode: "TZ-PR06-01",
    templateProductId: "3858030749064233873",
    leafCategoryId: "1000005698",
    title: "原创手工钩织毛线挂件成人收藏摆件",
    mainImagePaths: [],
    detailImagePaths: [],
    shipMode: { kind: "presale", days: 14 },
    skus: [{ skuCode: "TZ-PR06-01", priceFen: 5800, initialSafeStock: 5 }],
    publishAction: "save_draft",
    applicableAge: REQUIRED_APPLICABLE_AGE,
    ...overrides,
  };
}

test("[PR06 #4] blocks doudian_openapi under sole_prop via updateSettings and setConfig; allows only under ltd", async () => {
  const { ctx } = await setupHarness();

  // Default legalEntityId is sole_prop -> updateSettings must reject doudian_openapi
  const updBlocked = await dispatchCloudAction(ctx, "admin.updateSettings", {
    doudian: { driver: "doudian_openapi" },
  });
  assert.equal(updBlocked.ok, false);
  assert.equal(updBlocked.code, ERROR_CODES.VALIDATION_ERROR);
  assert.match(updBlocked.message ?? "", /sole_prop|个体|ltd|有限公司/);

  // Direct setConfig must also reject doudian_openapi under sole_prop
  const cfgBlocked = await dispatchCloudAction(ctx, "admin.setConfig", {
    key: "doudian",
    value: { driver: "doudian_openapi" },
  });
  assert.equal(cfgBlocked.ok, false);
  assert.equal(cfgBlocked.code, ERROR_CODES.VALIDATION_ERROR);

  // Switching finance.legalEntityId to ltd + doudian_openapi in one call succeeds
  const ltdOk = await dispatchCloudAction(ctx, "admin.updateSettings", {
    finance: { legalEntityId: "ltd" },
    doudian: { driver: "doudian_openapi" },
  });
  assert.equal(ltdOk.ok, true, ltdOk.ok ? undefined : ltdOk.message);

  // Switching back to sole_prop while doudian.driver is still doudian_openapi must fail closed
  const backBlocked = await dispatchCloudAction(ctx, "admin.updateSettings", {
    finance: { legalEntityId: "sole_prop" },
  });
  assert.equal(backBlocked.ok, false);
  assert.equal(backBlocked.code, ERROR_CODES.VALIDATION_ERROR);

  // Switching back to sole_prop together with ego_cdp succeeds
  const backOk = await dispatchCloudAction(ctx, "admin.updateSettings", {
    finance: { legalEntityId: "sole_prop" },
    doudian: { driver: "ego_cdp" },
  });
  assert.equal(backOk.ok, true, backOk.ok ? undefined : backOk.message);
});

test("[PR06 #5] enforces presale days <= 14 and horizonDays <= 14 across shared, config, catalog, and safe-stock", async () => {
  const { ctx } = await setupHarness();

  // Shared draft validation: 14 ok, 15 rejected
  assert.equal(validateDoudianListingDraft(makeDraftSpec({ shipMode: { kind: "presale", days: 14 } })).valid, true);
  const bad15 = validateDoudianListingDraft(makeDraftSpec({ shipMode: { kind: "presale", days: 15 } }));
  assert.equal(bad15.valid, false);
  assert.ok(bad15.errors.some((e) => /14/.test(e)));

  // Config dispatch.douyinHorizonDays capped at 14
  const cfg15 = await dispatchCloudAction(ctx, "admin.updateSettings", {
    dispatch: { douyinHorizonDays: 15 },
  });
  assert.equal(cfg15.ok, false);
  assert.equal(cfg15.code, ERROR_CODES.VALIDATION_ERROR);
  const cfg14 = await dispatchCloudAction(ctx, "admin.updateSettings", {
    dispatch: { douyinHorizonDays: 14 },
  });
  assert.equal(cfg14.ok, true, cfg14.ok ? undefined : cfg14.message);

  // admin.liveSafeStockPlan rejects horizonDays > 14, accepts 14
  const plan15 = await dispatchCloudAction(ctx, "admin.liveSafeStockPlan", { horizonDays: 15 });
  assert.equal(plan15.ok, false);
  assert.equal(plan15.code, ERROR_CODES.VALIDATION_ERROR);
  const plan14 = await dispatchCloudAction(ctx, "admin.liveSafeStockPlan", { horizonDays: 14 });
  assert.equal(plan14.ok, true, plan14.ok ? undefined : plan14.message);

  // admin.publishUnifiedCatalogItem rejects presale 15d and horizonDays 15, accepts 14
  const basePub = {
    skuCode: "TZ-PR06-14D",
    title: "原创手工钩织毛线挂件成人收藏摆件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5800,
  };
  const pub15Days = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    ...basePub,
    shipMode: { kind: "presale", days: 15 },
  });
  assert.equal(pub15Days.ok, false);
  assert.equal(pub15Days.code, ERROR_CODES.VALIDATION_ERROR);

  const pub15Horizon = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    ...basePub,
    shipMode: { kind: "presale", days: 14 },
    horizonDays: 15,
  });
  assert.equal(pub15Horizon.ok, false);
  assert.equal(pub15Horizon.code, ERROR_CODES.VALIDATION_ERROR);

  const pub14Ok = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    ...basePub,
    shipMode: { kind: "presale", days: 14 },
    horizonDays: 14,
  });
  assert.equal(pub14Ok.ok, true, pub14Ok.ok ? undefined : pub14Ok.message);
});

test("[PR06 #9] true break-even minPriceFen, isZeroProfitSku validation, price parity, 14+ forbidden words & applicableAge", async () => {
  const { ctx } = await setupHarness();

  // Break-even math: F = 2800 + 400 + 300 + 500 (royalty) + 200 (creatorQc) = 4200
  // totalFeeBp = 500 (5% platform tech fee) + 1000 (10% traffic commission) = 1500
  // minPriceFen = ceil(4200 * 10000 / 8500) = 4942
  const expectedMin = computeMinBreakEvenPriceFen({
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    weaverShipShareFen: 300,
    royaltyFen: 500,
    creatorQcFeeFen: 200,
    trafficCommissionBp: 1000,
  });
  assert.equal(expectedMin, 4942);

  // Price below true break-even (4900 < 4942) must be rejected even though 4900 > 4200 fixed cost
  const belowMin = validateDoudianListingDraft(
    makeDraftSpec({ skus: [{ skuCode: "TZ-PR06-01", priceFen: 4900, initialSafeStock: 2 }] }),
    {
      craftFeeFen: 2800,
      materialCostFen: 200,
      yarnPoolAccrualFen: 400,
      weaverShipShareFen: 300,
      royaltyFen: 500,
      creatorQcFeeFen: 200,
      trafficCommissionBp: 1000,
    },
  );
  assert.equal(belowMin.valid, false);

  // isZeroProfitSku: true rejects high-margin pricing (5800 vs break-even 3685)
  const zeroProfitHigh = validateDoudianListingDraft(
    makeDraftSpec({ skus: [{ skuCode: "TZ-PR06-01", priceFen: 5800, initialSafeStock: 2 }] }),
    {
      craftFeeFen: 2800,
      materialCostFen: 200,
      yarnPoolAccrualFen: 400,
      weaverShipShareFen: 300,
      isZeroProfitSku: true,
    },
  );
  assert.equal(zeroProfitHigh.valid, false);
  assert.ok(zeroProfitHigh.errors.some((e) => /无利润|零利润/.test(e)));

  // isZeroProfitSku: true accepts break-even price (3700 within tolerance of 3685)
  const zeroProfitOk = validateDoudianListingDraft(
    makeDraftSpec({ skus: [{ skuCode: "TZ-PR06-01", priceFen: 3700, initialSafeStock: 2 }] }),
    {
      craftFeeFen: 2800,
      materialCostFen: 200,
      yarnPoolAccrualFen: 400,
      weaverShipShareFen: 300,
      isZeroProfitSku: true,
    },
  );
  assert.equal(zeroProfitOk.valid, true, zeroProfitOk.errors.join("; "));

  // Dual-end (MP vs Douyin) price parity
  const parityFail = validateDoudianListingDraft(
    makeDraftSpec({ skus: [{ skuCode: "TZ-PR06-01", priceFen: 5800, initialSafeStock: 2 }] }),
    {
      craftFeeFen: 2800,
      materialCostFen: 200,
      yarnPoolAccrualFen: 400,
      weaverShipShareFen: 300,
      mpPriceFen: 5200,
    },
  );
  assert.equal(parityFail.valid, false);
  assert.ok(parityFail.errors.some((e) => /同价|一致/.test(e)));

  // 14+ collectible forbidden words
  for (const word of ["宝宝", "婴儿", "婴童", "幼童", "儿童", "少儿", "玩具", "安抚偶"]) {
    const bad = validateDoudianListingDraft(
      makeDraftSpec({ title: `原创手工钩织${word}毛线挂件摆件` }),
    );
    assert.equal(bad.valid, false, `Expected forbidden word ${word} to be rejected`);
    assert.ok(bad.forbiddenWords.includes(word));
  }

  // applicableAge enforcement
  const badAge = validateDoudianListingDraft(makeDraftSpec({ applicableAge: "3岁以上" }));
  assert.equal(badAge.valid, false);
  assert.ok(badAge.errors.some((e) => /14岁及以上/.test(e)));

  // End-to-end via admin.publishUnifiedCatalogItem: rejects zero-profit markup, rejects forbidden word, populates applicableAge
  const pubZeroMarkup = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-PR06-ZP",
    title: "原创手工钩织毛线挂件成人收藏摆件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    weaverShipShareFen: 300,
    priceFen: 5800,
    isZeroProfitSku: true,
  });
  assert.equal(pubZeroMarkup.ok, false);
  assert.equal(pubZeroMarkup.code, ERROR_CODES.VALIDATION_ERROR);

  const pubOk = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-PR06-ZP",
    title: "原创手工钩织毛线挂件成人收藏摆件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    weaverShipShareFen: 300,
    priceFen: 3700,
    isZeroProfitSku: true,
  });
  assert.equal(pubOk.ok, true, pubOk.ok ? undefined : pubOk.message);
  const pubData = pubOk.data as { doudianDraftSpec: DoudianListingDraftSpec; product: ProductDoc };
  assert.equal(pubData.doudianDraftSpec.applicableAge, REQUIRED_APPLICABLE_AGE);
  assert.equal(pubData.doudianDraftSpec.skus[0]!.priceFen, Number(pubData.product.priceFen));
});

test("[PR06 #9 & #10] fixes double-halving in computePublishedCatalogStockAllocation and uses largest-remainder float weights", async () => {
  const { db, ctx } = await setupHarness();

  // Remove other active styles and create a clean single live weaver with deterministic capacity
  const existingStyles = await db.findWhere<StyleDoc>(COLLECTIONS.STYLES, {});
  for (const st of existingStyles) {
    await db.put<StyleDoc>(COLLECTIONS.STYLES, { ...st, status: "archived" });
  }
  const existingUsers = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live" });
  for (const u of existingUsers) {
    await db.put<UserDoc>(COLLECTIONS.USERS, { ...u, acceptingOrders: false });
  }
  const weaverId = asUserId("usr_pr06_live_01");
  await db.put<UserDoc>(COLLECTIONS.USERS, {
    _id: weaverId,
    phone: "13800009601",
    nickname: "PR06织女",
    realName: "PR06织女",
    roles: ["weaver"],
    tags: [],
    verifyLevel: "payee",
    pool: "live",
    weaverNo: "ZJ26901",
    funnelStage: "approved",
    regionCode: "jzh",
    cityQuotaKey: "浙江省-杭州市",
    acceptingOrders: true,
    dailyCapacityMin: 400,
    creditScore: 120,
    shippingMode: "auto_pickup",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ26901-PR06织女",
    acceptsTrial: false,
    restDays: [],
    stockQuota: {},
    speedFactor: 1.0,
    consecutiveTimeouts: 0,
    completedOrderCount: 10,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW,
  });

  // Publish with enableCustomEmbroiderySku: true (creates TZ-DBL-01 + TZ-DBL-01-CUST)
  const pubRes = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-DBL-01",
    title: "原创手工钩织毛线挂件双规格成人摆件",
    patternId: "pat_sasa_01",
    standardMin: 100,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    priceFen: 5800,
    enableCustomEmbroiderySku: true,
    customEmbroideryExtraFen: 1000,
    customCraftBonusFen: 500,
    horizonDays: 5,
  });
  assert.equal(pubRes.ok, true, pubRes.ok ? undefined : pubRes.message);
  const data = pubRes.data as {
    initialSafeStock: number;
    doudianDraftSpec: { skus: Array<{ skuCode: string; initialSafeStock: number }> };
  };
  // Compare with admin.liveSafeStockPlan directly:
  const planRes = await dispatchCloudAction(ctx, "admin.liveSafeStockPlan", { horizonDays: 5 });
  assert.equal(planRes.ok, true);
  const plan = planRes.data as Record<string, { totalSafeQty: number }>;
  const expectedBase = plan["TZ-DBL-01"]!.totalSafeQty;
  const expectedCust = plan["TZ-DBL-01-CUST"]!.totalSafeQty;
  assert.ok(expectedBase > 0 && expectedCust > 0);
  // Before PR-06 fix, allocatedSkus were double-halved to sum === expectedBase instead of expectedBase + expectedCust!
  assert.equal(data.doudianDraftSpec.skus[0]!.initialSafeStock, expectedBase);
  assert.equal(data.doudianDraftSpec.skus[1]!.initialSafeStock, expectedCust);
  assert.equal(data.initialSafeStock, expectedBase + expectedCust);

  // Test float weights in multi-style liveSafeStockPlan (10 smaller styles sharing 5% remaining weight)
  for (let i = 1; i <= 10; i++) {
    const code = asSkuCode(`TZ-SM-${String(i).padStart(2, "0")}`);
    await db.put<StyleDoc>(COLLECTIONS.STYLES, {
      _id: code,
      name: `小款${i}`,
      riskClass: "core",
      standardMin: 60,
      patternId: asPatternId("pat_sasa_01"),
      yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 10 }],
      wasteRateBp: 1000,
      extraAccessoryCostFen: asFen(0),
      materialCostFen: asFen(100),
      yarnPoolAccrualFen: asFen(200),
      craftFeeFen: asFen(2000),
      weaverShipShareFen: asFen(300),
      ownerType: "platform",
      qcOwner: "reviewer_or_admin",
      royaltyFen: asFen(0),
      creatorQcFeeFen: asFen(0),
      trafficCommissionBp: 0,
      requiresEnrollment: false,
      status: "active",
    });
  }
  const floatWeights: Record<string, number> = { "TZ-DBL-01": 95 };
  for (let i = 1; i <= 10; i++) floatWeights[`TZ-SM-${String(i).padStart(2, "0")}`] = 0.5;
  // Give weaver enough capacity so 0.5% weight still produces >= 1 unit
  await db.put<UserDoc>(COLLECTIONS.USERS, {
    ...(await db.get<UserDoc>(COLLECTIONS.USERS, weaverId))!,
    dailyCapacityMin: 4000,
  });
  const floatPlanRes = await dispatchCloudAction(ctx, "admin.liveSafeStockPlan", {
    horizonDays: 14,
    shareWeights: floatWeights,
  });
  assert.equal(floatPlanRes.ok, true, floatPlanRes.ok ? undefined : floatPlanRes.message);
  const floatPlan = floatPlanRes.data as Record<string, { craftCapacity: number }>;
  for (let i = 1; i <= 10; i++) {
    const key = `TZ-SM-${String(i).padStart(2, "0")}`;
    assert.ok(
      (floatPlan[key]?.craftCapacity ?? 0) > 0,
      `Expected small style ${key} with float weight 0.5 to keep non-zero craftCapacity`,
    );
  }
});

test("[PR06 review regression] admin.publishUnifiedCatalogItem preserves creatorQcFeeFen, doudianPriceFen, applicableAge & fallbackLegalEntityId works in updateSettings", async () => {
  const { db, ctx } = await setupHarness();
  const baseReq = {
    skuCode: "TZ-QC-01",
    title: "原创手工钩织毛线挂件成人收藏摆件",
    patternId: "pat_sasa_01",
    standardMin: 90,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2800,
    yarnPoolAccrualFen: 400,
    weaverShipShareFen: 300,
    royaltyFen: 500,
    creatorQcFeeFen: 200,
    trafficCommissionBp: 1000,
    shipMode: { kind: "presale" as const, days: 14 },
  };

  // 1. creatorQcFeeFen=200 lifts break-even from 4706 to 4942 -> priceFen=4900 MUST fail at action boundary
  const lowPrice = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", { ...baseReq, priceFen: 4900 });
  assert.equal(lowPrice.ok, false);
  assert.equal(lowPrice.code, ERROR_CODES.VALIDATION_ERROR);

  // 2. doudianPriceFen mismatch against priceFen MUST fail at action boundary
  const parityErr = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", { ...baseReq, priceFen: 5800, doudianPriceFen: 6800 });
  assert.equal(parityErr.ok, false);
  assert.equal(parityErr.code, ERROR_CODES.VALIDATION_ERROR);
  assert.match(parityErr.message, /双端同价|一致/);

  // 3. applicableAge !== "14岁及以上" MUST fail at action boundary
  const ageErr = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", { ...baseReq, priceFen: 5800, applicableAge: "3岁以上" });
  assert.equal(ageErr.ok, false);
  assert.equal(ageErr.code, ERROR_CODES.VALIDATION_ERROR);
  assert.match(ageErr.message, /14岁及以上/);

  // 4. Valid call persists creatorQcFeeFen=200 on StyleDoc
  const okPub = await dispatchCloudAction(ctx, "admin.publishUnifiedCatalogItem", {
    ...baseReq,
    priceFen: 5800,
    doudianPriceFen: 5800,
    applicableAge: "14岁及以上",
  });
  assert.equal(okPub.ok, true, okPub.ok ? undefined : okPub.message);
  const savedStyle = await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-QC-01"));
  assert.equal(savedStyle?.creatorQcFeeFen, 200);

  // 5. fallbackLegalEntityId="ltd" allows saving doudian_openapi when finance config is unset
  const ltdCtx = { ...ctx, legalEntityId: "ltd" };
  const okFallbackLtd = await dispatchCloudAction(ltdCtx, "admin.updateSettings", {
    doudian: { driver: "doudian_openapi" },
  });
  assert.equal(okFallbackLtd.ok, true, okFallbackLtd.ok ? undefined : okFallbackLtd.message);

  // 6. Dual-saleType SKU parity: creating mismatched ready_stock sibling fails, repricing existing syncs sibling atomically
  const mismatchReady = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_qc_ready_mismatch",
    skuCode: "TZ-QC-01",
    saleType: "ready_stock",
    title: "原创手工钩织毛线挂件现货版",
    priceFen: 6400,
    isOnSale: true,
  });
  assert.equal(mismatchReady.ok, false);
  assert.equal(mismatchReady.code, ERROR_CODES.VALIDATION_ERROR);

  const okReady = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: "prod_qc_ready_ok",
    skuCode: "TZ-QC-01",
    saleType: "ready_stock",
    title: "原创手工钩织毛线挂件现货版",
    priceFen: 5800,
    isOnSale: true,
  });
  assert.equal(okReady.ok, true, okReady.ok ? undefined : okReady.message);

  const okMtoProdId = (okPub.data as { product: { _id: string } }).product._id;
  const repriceMto = await dispatchCloudAction(ctx, "admin.upsertProduct", {
    _id: okMtoProdId,
    skuCode: "TZ-QC-01",
    saleType: "made_to_order",
    title: "原创手工钩织毛线挂件成人收藏摆件",
    priceFen: 6200,
    isOnSale: true,
  });
  assert.equal(repriceMto.ok, true, repriceMto.ok ? undefined : repriceMto.message);
  const syncedReady = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId("prod_qc_ready_ok"));
  assert.equal(syncedReady?.priceFen, 6200, "Repricing made_to_order must atomically sync ready_stock sibling price");
});
