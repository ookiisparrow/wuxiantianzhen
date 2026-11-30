/**
 * Single source of truth for local dev and verify-wxtz seed data.
 * Every document is typed against @wxtz/shared schemas and this file is
 * included in `tsconfig.json`, so a schema change breaks `npm run typecheck`
 * instead of silently breaking the seeded flows.
 */
import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  ZERO_FEN,
  asFen,
  type AddressDoc,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type OrderPackageDoc,
  type PackageItemSnapshot,
  type PatternDoc,
  type PhotoReviewDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type StyleDoc,
  type SystemConfigDoc,
  type UserDoc,
  type WeaverStockDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  accrueSettledPackage,
  bagStickerId,
  dispatchOfferId,
  encryptBankCard,
  recruitFunnelId,
  submitWeeklyYarnClaim,
  weaverStockId,
  type DbAdapter,
} from "@wxtz/cloud";

export interface SeedOptions {
  nowUtcMs: number;
  bankCryptoSecret: string;
}

/** Stable IDs that docs, verify-wxtz features, and mini-program dev switches rely on. */
export const SEED = {
  weaverLive: { userId: "usr_w_live_01", openid: "oid_w_live_01", weaverNo: "WV-JZH-001", bags: ["BAG-DEV-001", "BAG-DEV-002", "BAG-DEV-003"] },
  weaverMp: { userId: "usr_w_mp_02", openid: "oid_w_mp_02", weaverNo: "WV-JZH-002", bags: ["BAG-DEV-004"] },
  candidate: { userId: "usr_hz_candidate_01", openid: "oid_w_cand_01", weaverNo: "WV-JZH-018" },
  buyer: { userId: "usr_b_demo_01", openid: "oid_b_demo_01", phone: "13955556666" },
  packages: {
    making: "pkg_making_demo_01",
    readyToShip: "pkg_ready_seed_01",
    manualHold: "pkg_hold_seed_01",
    photoReview: "pkg_review_seed_01",
    volunteerReview: "pkg_vol_demo_01",
    settledReady: "pkg_settled_seed_01",
  },
  reviews: { escalated: "rev_sla_seed_01", volunteerPending: "rev_vol_demo_01" },
  yarnWeekKey: "2026W48",
} as const;

function weaverBase(nowUtcMs: number): Pick<
  UserDoc,
  | "tags"
  | "acceptsTrial"
  | "restDays"
  | "stockQuota"
  | "speedFactor"
  | "consecutiveTimeouts"
  | "updatedAt"
> {
  return {
    tags: [],
    acceptsTrial: false,
    restDays: [],
    stockQuota: {},
    speedFactor: 1.0,
    consecutiveTimeouts: 0,
    updatedAt: nowUtcMs,
  };
}

export async function seedDevBaseline(db: DbAdapter, opts: SeedOptions): Promise<void> {
  const now = opts.nowUtcMs;

  await db.put<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, {
    _id: "recruit",
    value: { activeRecruitRegions: ["jzh"] },
    activeRecruitRegions: ["jzh"],
    updatedAt: now,
  });

  const baseColorSpecs: Array<[string, string, string, number]> = [
    ["YARN-WHITE-01", "奶白", "JZH-4P-001", 400],
    ["YARN-PINK-02", "粉色", "JZH-4P-002", 420],
    ["YARN-CREAM-03", "米黄", "JZH-4P-003", 400],
    ["YARN-TAN-04", "浅棕", "JZH-4P-004", 400],
    ["YARN-RED-05", "大红", "JZH-4P-005", 420],
    ["YARN-YELLOW-06", "鹅黄", "JZH-4P-006", 400],
    ["YARN-GREEN-07", "浅绿", "JZH-4P-007", 400],
    ["YARN-BLUE-08", "浅蓝", "JZH-4P-008", 400],
    ["YARN-PURPLE-09", "浅紫", "JZH-4P-009", 400],
    ["YARN-GRAY-10", "浅灰", "JZH-4P-010", 400],
    ["YARN-BROWN-11", "深棕", "JZH-4P-011", 400],
    ["YARN-BLACK-12", "黑色", "JZH-4P-012", 400],
  ];
  const yarns: YarnCatalogDoc[] = baseColorSpecs.map(([id, name, sku, cost]) => ({
    _id: id,
    name,
    brand: "江南线厂",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(cost),
    supplierId: "SUP_JZH_01",
    supplierSkuCode: sku,
    status: "active",
  }));
  for (const y of yarns) await db.put(COLLECTIONS.YARN_CATALOG, y);

  const patterns: PatternDoc[] = [
    {
      _id: "pat_sasa_01",
      skuCode: "TZ-SASA-01",
      version: 1,
      parts: [
        {
          partName: "主体",
          steps: [
            { rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 },
            { rowNo: 2, text: "6V（共 12 针）", stitchCount: 12 },
            { rowNo: 3, text: "隔一加一（X, V）×6（共 18 针）", stitchCount: 18 },
            { rowNo: 4, text: "不加不减 18X，塞棉收口留长线", stitchCount: 18 },
          ],
        },
        {
          partName: "腮红与挂绳",
          steps: [
            { rowNo: 1, text: "樱花粉 锁针 18CH 做顶部挂绳", stitchCount: 18 },
            { rowNo: 2, text: "缝合双耳并绣出眼睛", stitchCount: 4 },
          ],
        },
      ],
      authorUserId: "usr_admin_local",
      status: "approved",
      updatedAt: now,
    },
    {
      _id: "pat_papa_01",
      skuCode: "TZ-PAPA-01",
      version: 1,
      parts: [
        {
          partName: "主体",
          steps: [
            { rowNo: 1, text: "樱花粉 环起 6X", stitchCount: 6 },
            { rowNo: 2, text: "6V（共 12 针）", stitchCount: 12 },
          ],
        },
      ],
      authorUserId: "usr_admin_local",
      status: "approved",
      updatedAt: now,
    },
  ];
  for (const p of patterns) await db.put(COLLECTIONS.PATTERNS, p);

  const styles: StyleDoc[] = [
    {
      _id: "TZ-SASA-01",
      name: "天真宝宝·sasa 挂件",
      riskClass: "core",
      standardMin: 90,
      patternId: "pat_sasa_01",
      yarnBom: [
        { yarnCode: "YARN-WHITE-01", netWeightG: 20 },
        { yarnCode: "YARN-PINK-02", netWeightG: 10 },
      ],
      wasteRateBp: 1000,
      extraAccessoryCostFen: ZERO_FEN,
      materialCostFen: asFen(269),
      yarnPoolAccrualFen: asFen(400),
      craftFeeFen: asFen(2800),
      weaverShipShareFen: asFen(300),
      ownerType: "platform",
      qcOwner: "volunteer_or_admin",
      royaltyFen: ZERO_FEN,
      creatorQcFeeFen: ZERO_FEN,
      trafficCommissionBp: 0,
      requiresEnrollment: false,
      status: "active",
    },
    {
      _id: "TZ-PAPA-01",
      name: "天真宝宝·papa 桌面摆件",
      riskClass: "core",
      standardMin: 110,
      patternId: "pat_papa_01",
      yarnBom: [{ yarnCode: "YARN-PINK-02", netWeightG: 25 }],
      wasteRateBp: 1000,
      extraAccessoryCostFen: ZERO_FEN,
      materialCostFen: asFen(231),
      yarnPoolAccrualFen: asFen(350),
      craftFeeFen: asFen(3200),
      weaverShipShareFen: asFen(300),
      ownerType: "platform",
      qcOwner: "volunteer_or_admin",
      royaltyFen: ZERO_FEN,
      creatorQcFeeFen: ZERO_FEN,
      trafficCommissionBp: 0,
      requiresEnrollment: false,
      status: "active",
    },
  ];
  for (const s of styles) await db.put(COLLECTIONS.STYLES, s);

  const products: ProductDoc[] = [
    {
      _id: "prod_sasa_ready",
      skuCode: "TZ-SASA-01",
      saleType: "ready_stock",
      title: "天真宝宝·sasa（48小时内发出）",
      coverFileIds: ["cloud://local/sasa_cover.jpg"],
      detailFileIds: ["cloud://local/sasa_detail.jpg"],
      priceFen: asFen(5800),
      buyerShipFeeFen: ZERO_FEN,
      etaText: "48小时内发出",
      sortOrder: 1,
      isOnSale: true,
      updatedAt: now,
    },
    {
      _id: "prod_sasa_mto",
      skuCode: "TZ-SASA-01",
      saleType: "made_to_order",
      title: "天真宝宝·sasa（手艺人现钩）",
      coverFileIds: ["cloud://local/sasa_cover.jpg"],
      detailFileIds: ["cloud://local/sasa_detail.jpg"],
      priceFen: asFen(5800),
      buyerShipFeeFen: ZERO_FEN,
      etaText: "3-5天发出",
      sortOrder: 2,
      isOnSale: true,
      updatedAt: now,
    },
    {
      _id: "prod_papa_mto",
      skuCode: "TZ-PAPA-01",
      saleType: "made_to_order",
      title: "天真宝宝·papa（桌面摆件）",
      coverFileIds: ["cloud://local/papa_cover.jpg"],
      detailFileIds: ["cloud://local/papa_detail.jpg"],
      priceFen: asFen(6800),
      buyerShipFeeFen: ZERO_FEN,
      etaText: "3-5天发出",
      sortOrder: 3,
      isOnSale: true,
      updatedAt: now,
    },
  ];
  for (const p of products) await db.put(COLLECTIONS.PRODUCTS, p);

  const liveCard = encryptBankCard("6214830012348821", opts.bankCryptoSecret);
  const mpCard = encryptBankCard("6214830099990002", opts.bankCryptoSecret);

  const users: UserDoc[] = [
    {
      ...weaverBase(now),
      _id: SEED.weaverLive.userId,
      phone: "13800001111",
      weaverOpenid: SEED.weaverLive.openid,
      nickname: "林织巧（演示织女1）",
      roles: ["weaver"],
      verifyLevel: "payee",
      realName: "林织巧",
      bankName: "招商银行嘉兴分行",
      bankCardLast4: liveCard.last4,
      bankCardEncrypted: liveCard.encrypted,
      pool: "live",
      weaverNo: SEED.weaverLive.weaverNo,
      funnelStage: "approved",
      regionCode: "jzh",
      cityQuotaKey: "浙江省-嘉兴市",
      acceptingOrders: true,
      dailyCapacityMin: 360,
      creditScore: 120,
      shippingMode: "auto_pickup",
      doudianAddressAlias: "织女001-嘉兴南湖",
      defaultSendAddrId: "addr_w_live_01",
      savedYarnDraft: { "YARN-WHITE-01": 1 },
      createdAt: now - 30 * DAY_MS,
    },
    {
      ...weaverBase(now),
      _id: SEED.weaverMp.userId,
      phone: "13800002222",
      weaverOpenid: SEED.weaverMp.openid,
      nickname: "沈巧手（演示织女2）",
      roles: ["weaver"],
      verifyLevel: "payee",
      realName: "沈巧手",
      bankName: "工商银行苏州分行",
      bankCardLast4: mpCard.last4,
      bankCardEncrypted: mpCard.encrypted,
      pool: "mp",
      weaverNo: SEED.weaverMp.weaverNo,
      funnelStage: "approved",
      regionCode: "jzh",
      cityQuotaKey: "江苏省-苏州市",
      acceptingOrders: true,
      dailyCapacityMin: 300,
      creditScore: 105,
      shippingMode: "auto_pickup",
      doudianAddressAlias: "织女002-苏州吴中",
      defaultSendAddrId: "addr_w_mp_02",
      createdAt: now - 20 * DAY_MS,
    },
    {
      ...weaverBase(now),
      _id: SEED.buyer.userId,
      phone: SEED.buyer.phone,
      buyerOpenid: SEED.buyer.openid,
      nickname: "陈买家（演示买家与志愿者）",
      roles: ["buyer"],
      verifyLevel: "phone",
      funnelStage: "none",
      acceptingOrders: false,
      dailyCapacityMin: 0,
      creditScore: 100,
      createdAt: now - 10 * DAY_MS,
    },
    {
      ...weaverBase(now),
      _id: SEED.candidate.userId,
      phone: "13900008888",
      weaverOpenid: SEED.candidate.openid,
      nickname: "周新织女（待签约）",
      roles: [],
      verifyLevel: "phone",
      funnelStage: "pending_contract",
      regionCode: "jzh",
      cityQuotaKey: "浙江省-杭州市",
      acceptingOrders: false,
      dailyCapacityMin: 240,
      creditScore: 100,
      shippingMode: "auto_pickup",
      createdAt: now - 3 * DAY_MS,
    },
  ];
  for (const u of users) await db.put(COLLECTIONS.USERS, u);

  const addresses: AddressDoc[] = [
    {
      _id: "addr_w_live_01",
      ownerUserId: SEED.weaverLive.userId,
      type: "weaver_send",
      contactName: "林织巧",
      contactPhone: "13800001111",
      province: "浙江省",
      city: "嘉兴市",
      district: "南湖区",
      detail: "凌公塘路 88 号",
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: "addr_w_mp_02",
      ownerUserId: SEED.weaverMp.userId,
      type: "weaver_send",
      contactName: "沈巧手",
      contactPhone: "13800002222",
      province: "江苏省",
      city: "苏州市",
      district: "吴中区",
      detail: "东吴北路 66 号",
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: "addr_b_demo_01",
      ownerUserId: SEED.buyer.userId,
      type: "buyer_recv",
      contactName: "陈买家",
      contactPhone: SEED.buyer.phone,
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路 99 号",
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
  ];
  for (const a of addresses) await db.put(COLLECTIONS.ADDRESSES, a);

  await db.put<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: recruitFunnelId(SEED.candidate.userId),
    userId: SEED.candidate.userId,
    stage: "pending_contract",
    silentPool: "priority",
    regionCheckPassed: true,
    ageConfirmed: true,
    quizAttempts: 1,
    portfolioAttempts: 1,
    trialAttempts: 1,
    sampleAttempts: 1,
    sampleTrackingNo: "SF_SAMPLE_018",
    sampleInspectResult: "pass",
    sampleReceivedAt: now - DAY_MS,
    depositStatus: "abolished",
    version: 4,
    updatedAt: now,
  });

  const stocks: WeaverStockDoc[] = [
    {
      _id: weaverStockId(SEED.weaverLive.userId, "TZ-SASA-01"),
      weaverId: SEED.weaverLive.userId,
      skuCode: "TZ-SASA-01",
      availableQty: 2,
      reservedQty: 0,
      reservations: [],
      items: [
        { sourceType: "cancelled_order", createdAt: now - 2 * DAY_MS },
        { sourceType: "cancelled_order", createdAt: now - DAY_MS },
      ],
      oldestCreatedAt: now - 2 * DAY_MS,
      version: 1,
      updatedAt: now,
    },
    {
      _id: weaverStockId(SEED.weaverMp.userId, "TZ-SASA-01"),
      weaverId: SEED.weaverMp.userId,
      skuCode: "TZ-SASA-01",
      availableQty: 1,
      reservedQty: 0,
      reservations: [],
      items: [{ sourceType: "cancelled_order", createdAt: now - DAY_MS }],
      oldestCreatedAt: now - DAY_MS,
      version: 1,
      updatedAt: now,
    },
  ];
  for (const s of stocks) await db.put(COLLECTIONS.WEAVER_STOCK, s);

  const stickers: BagStickerDoc[] = [
    ...SEED.weaverLive.bags.map((code) => ({ code, weaverId: SEED.weaverLive.userId })),
    ...SEED.weaverMp.bags.map((code) => ({ code, weaverId: SEED.weaverMp.userId })),
  ].map(({ code, weaverId }) => ({
    _id: bagStickerId(code),
    code,
    weaverId,
    batchId: "BATCH_DEV_01",
    status: "unused",
    version: 1,
  }));
  for (const stk of stickers) await db.put(COLLECTIONS.BAG_STICKERS, stk);

  const sasaSnap: PackageItemSnapshot[] = [
    {
      skuCode: "TZ-SASA-01",
      skuName: "天真宝宝·sasa 挂件",
      qty: 1,
      standardMin: 90,
      yarnBomSnapshot: [
        { yarnCode: "YARN-WHITE-01", consumedG: 22 },
        { yarnCode: "YARN-PINK-02", consumedG: 11 },
      ],
      materialCostFen: asFen(269),
      craftFeeFen: asFen(2800),
      yarnPoolAccrualFen: asFen(400),
      weaverShipShareFen: asFen(300),
      saleType: "made_to_order",
    },
  ];

  const papaSnap: PackageItemSnapshot[] = [
    {
      skuCode: "TZ-PAPA-01",
      skuName: "天真宝宝·papa 桌面摆件",
      qty: 1,
      standardMin: 110,
      yarnBomSnapshot: [
        { yarnCode: "YARN-WHITE-01", consumedG: 16 },
        { yarnCode: "YARN-TAN-04", consumedG: 14 },
        { yarnCode: "YARN-PINK-02", consumedG: 12 },
      ],
      materialCostFen: asFen(231),
      craftFeeFen: asFen(3200),
      yarnPoolAccrualFen: asFen(350),
      weaverShipShareFen: asFen(300),
      saleType: "made_to_order",
    },
  ];

  const pkgBase = {
    itemsSnapshot: sasaSnap,
    totalMin: 90,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    updatedAt: now,
  } satisfies Partial<OrderPackageDoc>;

  const packages: OrderPackageDoc[] = [
    {
      ...pkgBase,
      _id: "pkg_offer_demo_01",
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: ["ord_offer_demo_01"],
      externalOrderIds: [],
      buyerUserId: SEED.buyer.userId,
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      itemsSnapshot: papaSnap,
      totalMin: 110,
      status: "offered",
      assignedWeaverId: SEED.weaverLive.userId,
      dispatchableAt: now - 20 * 60_000,
      dueAt: now + 4 * DAY_MS,
      version: 2,
    },
    {
      ...pkgBase,
      _id: "pkg_offer_demo_02",
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: ["ord_offer_demo_02"],
      externalOrderIds: [],
      buyerUserId: SEED.buyer.userId,
      buyerProvince: "上海市",
      buyerCity: "上海市",
      isReadyStockReuse: true,
      status: "offered",
      assignedWeaverId: SEED.weaverLive.userId,
      dispatchableAt: now - 10 * 60_000,
      dueAt: now + DAY_MS,
      version: 2,
    },
    {
      ...pkgBase,
      _id: SEED.packages.making,
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: ["ord_making_demo_01"],
      externalOrderIds: [],
      buyerUserId: SEED.buyer.userId,
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      status: "making",
      assignedWeaverId: SEED.weaverLive.userId,
      queueSeq: 1,
      dispatchableAt: now - 3 * HOUR_MS,
      acceptedAt: now - 2 * HOUR_MS,
      lastProgressAt: now - HOUR_MS,
      dueAt: now + 3 * DAY_MS,
      version: 2,
    },
    {
      ...pkgBase,
      _id: "pkg_queue_demo_02",
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: ["ord_queue_demo_02"],
      externalOrderIds: ["DY_QUEUE_DEMO_02"],
      buyerProvince: "江苏省",
      buyerCity: "苏州市",
      itemsSnapshot: papaSnap,
      totalMin: 110,
      status: "making",
      assignedWeaverId: SEED.weaverLive.userId,
      queueSeq: 2,
      dispatchableAt: now - 2 * HOUR_MS,
      acceptedAt: now - HOUR_MS,
      lastProgressAt: now - HOUR_MS,
      dueAt: now + 5 * DAY_MS,
      version: 2,
    },
    {
      ...pkgBase,
      _id: SEED.packages.readyToShip,
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: ["ord_seed_ready_01"],
      externalOrderIds: ["DY_SEED_READY_01"],
      buyerProvince: "浙江省",
      buyerCity: "杭州市",
      status: "ready_to_ship",
      assignedWeaverId: SEED.weaverLive.userId,
      bagQrCode: "BAG-SEED-READY-01",
      dispatchableAt: now - 6 * HOUR_MS,
      version: 3,
    },
    {
      ...pkgBase,
      _id: SEED.packages.manualHold,
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: ["ord_seed_hold_01"],
      externalOrderIds: ["DY_SEED_HOLD_01"],
      buyerProvince: "上海市",
      buyerCity: "上海市",
      status: "manual_hold",
      attemptCount: 3,
      dispatchableAt: now - 2 * DAY_MS,
      version: 4,
    },
    {
      ...pkgBase,
      _id: SEED.packages.photoReview,
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: ["ord_seed_rev_01"],
      externalOrderIds: [],
      buyerProvince: "江苏省",
      buyerCity: "南京市",
      status: "photo_review",
      assignedWeaverId: SEED.weaverMp.userId,
      dispatchableAt: now - DAY_MS,
      version: 2,
    },
    {
      ...pkgBase,
      _id: SEED.packages.volunteerReview,
      channel: "mp_wechat",
      poolTarget: "mp",
      orderIds: ["ord_vol_demo_01"],
      externalOrderIds: [],
      buyerProvince: "广东省",
      buyerCity: "广州市",
      status: "photo_review",
      assignedWeaverId: SEED.weaverMp.userId,
      dispatchableAt: now - DAY_MS,
      version: 2,
    },
    {
      ...pkgBase,
      _id: SEED.packages.settledReady,
      channel: "mp_wechat",
      poolTarget: "live",
      orderIds: ["ord_seed_settled_01"],
      externalOrderIds: [],
      buyerProvince: "浙江省",
      buyerCity: "宁波市",
      status: "settled_ready",
      assignedWeaverId: SEED.weaverLive.userId,
      dispatchableAt: now - 10 * DAY_MS,
      signedAt: now - 8 * DAY_MS,
      settleEligibleAt: now - DAY_MS,
      version: 5,
      updatedAt: now - DAY_MS,
    },
  ];
  for (const p of packages) await db.put(COLLECTIONS.ORDER_PACKAGES, p);

  const seedOffers: DispatchOfferDoc[] = [
    {
      _id: dispatchOfferId("pkg_offer_demo_01", 1),
      packageId: "pkg_offer_demo_01",
      attemptNo: 1,
      weaverId: SEED.weaverLive.userId,
      matchTier: "same_province",
      status: "pending",
      offeredAt: now - 18 * 60_000,
      expireAt: now + 42 * 60_000,
      yarnAvailabilityConfirmed: false,
      version: 1,
    },
    {
      _id: dispatchOfferId("pkg_offer_demo_02", 1),
      packageId: "pkg_offer_demo_02",
      attemptNo: 1,
      weaverId: SEED.weaverLive.userId,
      matchTier: "stock",
      status: "pending",
      offeredAt: now - 5 * 60_000,
      expireAt: now + 55 * 60_000,
      yarnAvailabilityConfirmed: false,
      version: 1,
    },
  ];
  for (const off of seedOffers) await db.put(COLLECTIONS.DISPATCH_OFFERS, off);

  const reviews: PhotoReviewDoc[] = [
    {
      _id: SEED.reviews.escalated,
      scene: "shipment_qc",
      targetId: SEED.packages.photoReview,
      weaverId: SEED.weaverMp.userId,
      skuCode: "TZ-SASA-01",
      photoSlots: { frontOnScaleCard: "cloud://local/front.jpg", sidePlumpness: "cloud://local/side.jpg" },
      photoFileIds: ["cloud://local/front.jpg", "cloud://local/side.jpg"],
      imageHashes: ["hash_dev_sla_front", "hash_dev_sla_side"],
      duplicateFlag: false,
      isCalibrationSample: false,
      requiredVotes: 3,
      slaDeadlineAt: now - HOUR_MS,
      voteCount: 1,
      status: "needs_admin",
      version: 2,
      createdAt: now - 3 * HOUR_MS,
    },
    {
      _id: SEED.reviews.volunteerPending,
      scene: "shipment_qc",
      targetId: SEED.packages.volunteerReview,
      weaverId: SEED.weaverMp.userId,
      skuCode: "TZ-SASA-01",
      photoSlots: { frontOnScaleCard: "cloud://local/vol_front.jpg", sidePlumpness: "cloud://local/vol_side.jpg" },
      photoFileIds: ["cloud://local/vol_front.jpg", "cloud://local/vol_side.jpg"],
      imageHashes: ["hash_dev_vol_front", "hash_dev_vol_side"],
      duplicateFlag: false,
      isCalibrationSample: false,
      requiredVotes: 3,
      slaDeadlineAt: now + 2 * HOUR_MS,
      voteCount: 0,
      status: "pending",
      version: 1,
      createdAt: now - 5 * 60_000,
    },
  ];
  for (const r of reviews) await db.put(COLLECTIONS.PHOTO_REVIEWS, r);

  await accrueSettledPackage(db, {
    packageId: SEED.packages.settledReady,
    weaverId: SEED.weaverLive.userId,
    craftFeeFen: asFen(2800),
    weaverShipShareFen: ZERO_FEN,
    yarnPoolAccrualFen: asFen(2000),
    nowUtcMs: now - DAY_MS,
  });

  // Go through the real service so the claim debits the yarn pool and posts its ledger entry.
  const claim = await submitWeeklyYarnClaim(db, {
    weaverId: SEED.weaverLive.userId,
    sendAddrId: "addr_w_live_01",
    items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }],
    shippingFeeFen: asFen(250),
    nowUtcMs: WEEK48_MS,
  });
  if (claim.weekKey !== SEED.yarnWeekKey) {
    throw new Error(`Seed yarn claim landed in ${claim.weekKey}, expected ${SEED.yarnWeekKey}`);
  }
}

/** 2026-11-24 10:00 CST, inside ISO week 2026W48 (the admin console default week). */
const WEEK48_MS = Date.UTC(2026, 10, 24, 2, 0, 0);
