/**
 * Single source of truth for local dev and verify-wxtz seed data.
 * Every document is typed against @wxtz/shared schemas so schema drift fails `npm run typecheck`.
 */
import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  ZERO_FEN,
  asFen,
  formatCstYmd,
  type AddressDoc,
  type BagStickerDoc,
  type CollectionName,
  type DispatchOfferDoc,
  type ExternalOrderIndexDoc,
  type OrderPackageDoc,
  type PackageItemSnapshot,
  type PatternDoc,
  type PhotoReviewDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type ReviewDecisionDoc,
  type ReviewerAccountDoc,
  type StyleDoc,
  type SystemConfigDoc,
  type TicketDoc,
  type UserDoc,
  type WeaverStockDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  accrueSettledPackage,
  bagStickerId,
  dispatchOfferId,
  encryptBankCard,
  externalOrderIndexId,
  hashReviewerPassword,
  recruitFunnelId,
  reviewDecisionId,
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
  candidate: { userId: "usr_hz_candidate_01", openid: "oid_w_cand_01", weaverNo: "ZJ26108" },
  buyer: { userId: "usr_b_demo_01", openid: "oid_b_demo_01", phone: "13955556666" },
  reviewer: { _id: "revacc_rev_01", username: "rev_01", password: "123456", displayName: "审照员 01" },
  packages: {
    making: "pkg_making_demo_01",
    readyToShip: "pkg_ready_seed_01",
    manualHold: "pkg_hold_seed_01",
    photoReview: "pkg_review_seed_01",
    reviewerPending: "pkg_rev_demo_01",
    settledReady: "pkg_settled_seed_01",
  },
  reviews: { escalated: "rev_sla_seed_01", reviewerPending: "rev_demo_01" },
  yarnWeekKey: "2026W48",
} as const;

const MIN_MS = 60_000;
/** 2026-11-24 10:00 CST, inside ISO week 2026W48 (the admin console default week). */
const WEEK48_MS = Date.UTC(2026, 10, 24, 2, 0, 0);

const BASE_YARNS: ReadonlyArray<readonly [id: string, name: string, sku: string, costFen: number]> = [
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

const STYLE_DEFAULTS = {
  riskClass: "core",
  wasteRateBp: 1000,
  extraAccessoryCostFen: ZERO_FEN,
  weaverShipShareFen: asFen(300),
  ownerType: "platform",
  qcOwner: "reviewer_or_admin",
  royaltyFen: ZERO_FEN,
  creatorQcFeeFen: ZERO_FEN,
  trafficCommissionBp: 0,
  requiresEnrollment: false,
  status: "active",
} as const;

const SASA_SNAP: PackageItemSnapshot[] = [{
  skuCode: "TZ-SASA-01",
  skuName: "天真宝宝·sasa 挂件",
  qty: 1,
  standardMin: 90,
  yarnBomSnapshot: [{ yarnCode: "YARN-WHITE-01", consumedG: 22 }, { yarnCode: "YARN-PINK-02", consumedG: 11 }],
  materialCostFen: asFen(269),
  craftFeeFen: asFen(2800),
  yarnPoolAccrualFen: asFen(400),
  weaverShipShareFen: asFen(300),
  saleType: "made_to_order",
}];

const PAPA_SNAP: PackageItemSnapshot[] = [{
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
}];

type UserRequired = Pick<
  UserDoc,
  "_id" | "phone" | "roles" | "verifyLevel" | "funnelStage" | "acceptingOrders" | "dailyCapacityMin" | "creditScore" | "createdAt"
>;

export async function seedDevBaseline(db: DbAdapter, opts: SeedOptions): Promise<void> {
  const now = opts.nowUtcMs;
  const putAll = async <T extends { _id: string }>(col: CollectionName, docs: readonly T[]) => {
    for (const d of docs) await db.put(col, d);
  };

  // 1) System config & catalog (yarns, patterns, styles, products)
  await db.put<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, {
    _id: "recruit",
    value: { activeRecruitRegions: ["jzh"] },
    activeRecruitRegions: ["jzh"],
    updatedAt: now,
  });

  await putAll<YarnCatalogDoc>(
    COLLECTIONS.YARN_CATALOG,
    BASE_YARNS.map(([_id, name, supplierSkuCode, cost]): YarnCatalogDoc => ({
      _id, name, brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false,
      unitWeightG: 50, unitCostFen: asFen(cost), supplierId: "SUP_JZH_01", supplierSkuCode, status: "active",
    })),
  );

  const mkSteps = (rows: ReadonlyArray<readonly [number, string, number]>) =>
    rows.map(([rowNo, text, stitchCount]) => ({ rowNo, text, stitchCount }));

  await putAll<PatternDoc>(COLLECTIONS.PATTERNS, [
    {
      _id: "pat_sasa_01", skuCode: "TZ-SASA-01", version: 1, authorUserId: "usr_admin_local", status: "approved", updatedAt: now,
      parts: [
        {
          partName: "主体",
          steps: mkSteps([
            [1, "奶白 环起 6X", 6],
            [2, "6V（共 12 针）", 12],
            [3, "隔一加一（X, V）×6（共 18 针）", 18],
            [4, "不加不减 18X，塞棉收口留长线", 18],
          ]),
        },
        {
          partName: "腮红与挂绳",
          steps: mkSteps([[1, "樱花粉 锁针 18CH 做顶部挂绳", 18], [2, "缝合双耳并绣出眼睛", 4]]),
        },
      ],
    },
    {
      _id: "pat_papa_01", skuCode: "TZ-PAPA-01", version: 1, authorUserId: "usr_admin_local", status: "approved", updatedAt: now,
      parts: [{ partName: "主体", steps: mkSteps([[1, "樱花粉 环起 6X", 6], [2, "6V（共 12 针）", 12]]) }],
    },
  ]);

  await putAll<StyleDoc>(COLLECTIONS.STYLES, [
    {
      ...STYLE_DEFAULTS, _id: "TZ-SASA-01", name: "天真宝宝·sasa 挂件", standardMin: 90, patternId: "pat_sasa_01",
      yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }, { yarnCode: "YARN-PINK-02", netWeightG: 10 }],
      materialCostFen: asFen(269), yarnPoolAccrualFen: asFen(400), craftFeeFen: asFen(2800),
    },
    {
      ...STYLE_DEFAULTS, _id: "TZ-PAPA-01", name: "天真宝宝·papa 桌面摆件", standardMin: 110, patternId: "pat_papa_01",
      yarnBom: [{ yarnCode: "YARN-PINK-02", netWeightG: 25 }],
      materialCostFen: asFen(231), yarnPoolAccrualFen: asFen(350), craftFeeFen: asFen(3200),
    },
  ]);

  const productSpecs: ReadonlyArray<readonly [string, string, ProductDoc["saleType"], string, string, number, number]> = [
    ["prod_sasa_ready", "TZ-SASA-01", "ready_stock", "天真宝宝·sasa（48小时内发出）", "sasa", 5800, 1],
    ["prod_sasa_mto", "TZ-SASA-01", "made_to_order", "天真宝宝·sasa（手艺人现钩）", "sasa", 5800, 2],
    ["prod_papa_mto", "TZ-PAPA-01", "made_to_order", "天真宝宝·papa（手艺人现钩）", "papa", 6800, 3],
    ["prod_papa_ready", "TZ-PAPA-01", "ready_stock", "天真宝宝·papa（48小时内发出）", "papa", 6800, 4],
  ];
  await putAll<ProductDoc>(
    COLLECTIONS.PRODUCTS,
    productSpecs.map(([_id, skuCode, saleType, title, asset, price, sortOrder]): ProductDoc => ({
      _id, skuCode, saleType, title,
      coverFileIds: [`cloud://local/${asset}_cover.jpg`],
      detailFileIds: [`cloud://local/${asset}_detail.jpg`],
      priceFen: asFen(price), buyerShipFeeFen: ZERO_FEN,
      etaText: saleType === "ready_stock" ? "48小时内发出" : "3-5天发出",
      sortOrder, isOnSale: true, updatedAt: now,
    })),
  );

  // 2) Users, reviewer, decisions, addresses, funnel, stock, bag stickers
  const liveCard = encryptBankCard("6214830012348821", opts.bankCryptoSecret);
  const mpCard = encryptBankCard("6214830099990002", opts.bankCryptoSecret);
  const mkUser = (spec: Partial<UserDoc> & UserRequired): UserDoc => ({
    tags: [], acceptsTrial: false, restDays: [], stockQuota: {}, speedFactor: 1.0, consecutiveTimeouts: 0, updatedAt: now,
    ...spec,
  });

  await putAll<UserDoc>(COLLECTIONS.USERS, [
    mkUser({
      _id: SEED.weaverLive.userId, phone: "13800001111", weaverOpenid: SEED.weaverLive.openid, nickname: "林织巧（演示织女1）",
      roles: ["weaver"], verifyLevel: "payee", realName: "林织巧", bankName: "招商银行嘉兴分行",
      bankCardLast4: liveCard.last4, bankCardEncrypted: liveCard.encrypted,
      pool: "live", weaverNo: SEED.weaverLive.weaverNo, funnelStage: "approved", regionCode: "jzh", cityQuotaKey: "浙江省-嘉兴市",
      acceptingOrders: true, dailyCapacityMin: 360, creditScore: 120, shippingMode: "auto_pickup",
      doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-WV-JZH-001-林织巧",
      defaultSendAddrId: "addr_w_live_01", savedYarnDraft: { "YARN-WHITE-01": 1 }, createdAt: now - 30 * DAY_MS,
    }),
    mkUser({
      _id: SEED.weaverMp.userId, phone: "13800002222", weaverOpenid: SEED.weaverMp.openid, nickname: "沈巧手（演示织女2）",
      roles: ["weaver"], verifyLevel: "payee", realName: "沈巧手", bankName: "工商银行苏州分行",
      bankCardLast4: mpCard.last4, bankCardEncrypted: mpCard.encrypted,
      pool: "mp", weaverNo: SEED.weaverMp.weaverNo, funnelStage: "approved", regionCode: "jzh", cityQuotaKey: "江苏省-苏州市",
      acceptingOrders: true, dailyCapacityMin: 300, creditScore: 105, shippingMode: "auto_pickup",
      doudianAddressAlias: "织女002-苏州吴中", defaultSendAddrId: "addr_w_mp_02", createdAt: now - 20 * DAY_MS,
    }),
    mkUser({
      _id: SEED.buyer.userId, phone: SEED.buyer.phone, buyerOpenid: SEED.buyer.openid, nickname: "陈买家（演示买家）",
      roles: ["buyer"], verifyLevel: "phone", funnelStage: "none", acceptingOrders: false, dailyCapacityMin: 0, creditScore: 100,
      createdAt: now - 10 * DAY_MS,
    }),
    mkUser({
      _id: SEED.candidate.userId, phone: "13900008888", weaverOpenid: SEED.candidate.openid, nickname: "周新织女（待签约）",
      roles: [], verifyLevel: "phone", funnelStage: "pending_contract", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市",
      acceptingOrders: false, dailyCapacityMin: 240, creditScore: 100, shippingMode: "auto_pickup", createdAt: now - 3 * DAY_MS,
    }),
  ]);

  await db.put<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, {
    _id: SEED.reviewer._id, username: SEED.reviewer.username, displayName: SEED.reviewer.displayName,
    passwordHash: hashReviewerPassword(SEED.reviewer.password), status: "active",
    todayCount: 2, todayDate: formatCstYmd(now), totalCount: 18, exquisiteCount: 10, passCount: 6, rejectCount: 2,
    createdAt: now - 14 * DAY_MS, updatedAt: now - 20 * MIN_MS,
  });

  const decisionSpecs: ReadonlyArray<readonly [string, string, ReviewDecisionDoc["verdict"], string[], number, number]> = [
    ["rev_hist_seed_01", "TZ-SASA-01", "exquisite", [], 3400, 55],
    ["rev_hist_seed_02", "TZ-PAPA-01", "reject", ["五官歪斜", "收口线头"], 4100, 25],
  ];
  await putAll<ReviewDecisionDoc>(
    COLLECTIONS.REVIEW_DECISIONS,
    decisionSpecs.map(([reviewId, skuCode, verdict, partTags, dwellMs, agoMin]): ReviewDecisionDoc => ({
      _id: reviewDecisionId(reviewId, SEED.reviewer._id), reviewId,
      reviewerId: SEED.reviewer._id, reviewerName: SEED.reviewer.displayName,
      skuCode, verdict, partTags, dwellMs, createdAt: now - agoMin * MIN_MS,
    })),
  );

  const addrSpecs: ReadonlyArray<readonly [string, string, AddressDoc["type"], string, string, string, string, string, string]> = [
    ["addr_w_live_01", SEED.weaverLive.userId, "weaver_send", "林织巧", "13800001111", "浙江省", "嘉兴市", "南湖区", "凌公塘路 88 号"],
    ["addr_w_mp_02", SEED.weaverMp.userId, "weaver_send", "沈巧手", "13800002222", "江苏省", "苏州市", "吴中区", "东吴北路 66 号"],
    ["addr_w_cand_01", SEED.candidate.userId, "weaver_send", "周新织女", "13900008888", "浙江省", "杭州市", "拱墅区", "湖墅南路 120 号"],
    ["addr_b_demo_01", SEED.buyer.userId, "buyer_recv", "陈买家", SEED.buyer.phone, "浙江省", "杭州市", "西湖区", "文三路 99 号"],
  ];
  await putAll<AddressDoc>(
    COLLECTIONS.ADDRESSES,
    addrSpecs.map(([_id, ownerUserId, type, contactName, contactPhone, province, city, district, detail]): AddressDoc => ({
      _id, ownerUserId, type, contactName, contactPhone, province, city, district, detail,
      isDefault: true, createdAt: now, updatedAt: now,
    })),
  );

  await db.put<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: recruitFunnelId(SEED.candidate.userId), userId: SEED.candidate.userId, stage: "pending_contract",
    silentPool: "priority", regionCheckPassed: true, ageConfirmed: true,
    quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1,
    sampleTrackingNo: "SF_SAMPLE_018", sampleInspectResult: "pass", sampleReceivedAt: now - DAY_MS,
    depositStatus: "abolished", version: 4, updatedAt: now,
  });

  const stockSpecs: ReadonlyArray<readonly [string, string, readonly number[]]> = [
    [SEED.weaverLive.userId, "TZ-SASA-01", [2, 1]],
    [SEED.weaverMp.userId, "TZ-SASA-01", [1]],
    [SEED.weaverLive.userId, "TZ-PAPA-01", [1]],
  ];
  await putAll<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    stockSpecs.map(([weaverId, skuCode, ages]): WeaverStockDoc => ({
      _id: weaverStockId(weaverId, skuCode), weaverId, skuCode,
      availableQty: ages.length, reservedQty: 0, reservations: [],
      items: ages.map((d) => ({ sourceType: "cancelled_order", createdAt: now - d * DAY_MS })),
      oldestCreatedAt: now - Math.max(...ages) * DAY_MS, version: 1, updatedAt: now,
    })),
  );

  await putAll<BagStickerDoc>(
    COLLECTIONS.BAG_STICKERS,
    [
      ...SEED.weaverLive.bags.map((code) => ({ code, weaverId: SEED.weaverLive.userId })),
      ...SEED.weaverMp.bags.map((code) => ({ code, weaverId: SEED.weaverMp.userId })),
    ].map(({ code, weaverId }): BagStickerDoc => ({
      _id: bagStickerId(code), code, weaverId, batchId: "BATCH_DEV_01", status: "unused", version: 1,
    })),
  );

  // 3) Operational packages, external order index, dispatch offers, photo reviews, tickets
  const mkPkg = (
    _id: string,
    spec: Partial<OrderPackageDoc> & {
      orderId: string;
      buyerProvince: string;
      buyerCity: string;
      status: OrderPackageDoc["status"];
      dispatchableAt: number;
      version: number;
      snap?: "sasa" | "papa";
    },
  ): OrderPackageDoc => {
    const { orderId, snap = "sasa", ...rest } = spec;
    return {
      _id, channel: "mp_wechat", poolTarget: "mp", orderIds: [orderId], externalOrderIds: [],
      itemsSnapshot: snap === "papa" ? PAPA_SNAP : SASA_SNAP, totalMin: snap === "papa" ? 110 : 90,
      isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", updatedAt: now,
      ...rest,
    };
  };

  const packages: OrderPackageDoc[] = [
    mkPkg("pkg_offer_demo_01", { orderId: "ord_offer_demo_01", buyerUserId: SEED.buyer.userId, buyerProvince: "浙江省", buyerCity: "杭州市", snap: "papa", status: "offered", assignedWeaverId: SEED.weaverLive.userId, dispatchableAt: now - 20 * MIN_MS, dueAt: now + 4 * DAY_MS, version: 2 }),
    mkPkg("pkg_offer_demo_02", { orderId: "ord_offer_demo_02", buyerUserId: SEED.buyer.userId, buyerProvince: "上海市", buyerCity: "上海市", isReadyStockReuse: true, status: "offered", assignedWeaverId: SEED.weaverLive.userId, dispatchableAt: now - 10 * MIN_MS, dueAt: now + DAY_MS, version: 2 }),
    mkPkg(SEED.packages.making, { orderId: "ord_making_demo_01", buyerUserId: SEED.buyer.userId, buyerProvince: "浙江省", buyerCity: "杭州市", status: "making", assignedWeaverId: SEED.weaverLive.userId, queueSeq: 1, dispatchableAt: now - 3 * HOUR_MS, acceptedAt: now - 2 * HOUR_MS, lastProgressAt: now - HOUR_MS, dueAt: now + 3 * DAY_MS, version: 2 }),
    mkPkg("pkg_queue_demo_02", { channel: "douyin_online", poolTarget: "live", orderId: "ord_queue_demo_02", externalOrderIds: ["DY_QUEUE_DEMO_02"], buyerProvince: "江苏省", buyerCity: "苏州市", snap: "papa", status: "making", assignedWeaverId: SEED.weaverLive.userId, queueSeq: 2, dispatchableAt: now - 2 * HOUR_MS, acceptedAt: now - HOUR_MS, lastProgressAt: now - HOUR_MS, dueAt: now + 5 * DAY_MS, version: 2 }),
    mkPkg(SEED.packages.readyToShip, { channel: "douyin_online", poolTarget: "live", orderId: "ord_seed_ready_01", externalOrderIds: ["DY_SEED_READY_01"], buyerProvince: "浙江省", buyerCity: "杭州市", status: "ready_to_ship", assignedWeaverId: SEED.weaverLive.userId, bagQrCode: "BAG-SEED-READY-01", dispatchableAt: now - 6 * HOUR_MS, version: 3 }),
    mkPkg(SEED.packages.manualHold, { channel: "douyin_online", poolTarget: "live", orderId: "ord_seed_hold_01", externalOrderIds: ["DY_SEED_HOLD_01"], buyerProvince: "上海市", buyerCity: "上海市", status: "manual_hold", attemptCount: 3, dispatchableAt: now - 2 * DAY_MS, version: 4 }),
    mkPkg(SEED.packages.photoReview, { orderId: "ord_seed_rev_01", buyerProvince: "江苏省", buyerCity: "南京市", status: "photo_review", assignedWeaverId: SEED.weaverMp.userId, dispatchableAt: now - DAY_MS, version: 2 }),
    mkPkg(SEED.packages.reviewerPending, { orderId: "ord_rev_demo_01", buyerProvince: "广东省", buyerCity: "广州市", status: "photo_review", assignedWeaverId: SEED.weaverMp.userId, dispatchableAt: now - DAY_MS, version: 2 }),
    mkPkg(SEED.packages.settledReady, { poolTarget: "live", orderId: "ord_seed_settled_01", buyerProvince: "浙江省", buyerCity: "宁波市", status: "settled_ready", assignedWeaverId: SEED.weaverLive.userId, dispatchableAt: now - 10 * DAY_MS, signedAt: now - 8 * DAY_MS, settleEligibleAt: now - DAY_MS, version: 5, updatedAt: now - DAY_MS }),
    mkPkg("pkg_signed_seed_01", { poolTarget: "live", orderId: "ord_seed_signed_01", buyerProvince: "江苏省", buyerCity: "无锡市", snap: "papa", status: "signed", assignedWeaverId: SEED.weaverLive.userId, dispatchableAt: now - 5 * DAY_MS, signedAt: now - 2 * DAY_MS, settleEligibleAt: now + 5 * DAY_MS, version: 4, updatedAt: now - 2 * DAY_MS }),
    mkPkg("pkg_paid_seed_01", { channel: "douyin_online", poolTarget: "live", orderId: "ord_seed_paid_01", externalOrderIds: ["DY_SEED_PAID_01"], buyerProvince: "浙江省", buyerCity: "温州市", status: "settled", assignedWeaverId: SEED.weaverLive.userId, dispatchableAt: now - 22 * DAY_MS, signedAt: now - 19 * DAY_MS, settleEligibleAt: now - 12 * DAY_MS, settledBatchId: "BATCH_PAYOUT_SEED_01", version: 6, updatedAt: now - 10 * DAY_MS }),
    mkPkg("pkg_rev_demo_02", { orderId: "ord_rev_demo_02", buyerProvince: "浙江省", buyerCity: "杭州市", snap: "papa", status: "photo_review", assignedWeaverId: SEED.weaverMp.userId, dispatchableAt: now - DAY_MS, version: 2 }),
    mkPkg("pkg_rev_demo_03", { orderId: "ord_rev_demo_03", buyerProvince: "北京市", buyerCity: "北京市", status: "photo_review", assignedWeaverId: SEED.weaverMp.userId, dispatchableAt: now - DAY_MS, version: 2 }),
  ];
  await putAll(COLLECTIONS.ORDER_PACKAGES, packages);
  for (const p of packages) {
    for (let i = 0; i < p.externalOrderIds.length; i++) {
      const extId = p.externalOrderIds[i];
      if (!extId) continue;
      await db.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
        _id: externalOrderIndexId(p.channel, extId),
        orderId: p.orderIds[i] ?? p.orderIds[0] ?? `ord_${p._id}`,
        packageId: p._id,
        createdAt: p.dispatchableAt,
      });
    }
  }

  const offerSpecs: ReadonlyArray<readonly [string, DispatchOfferDoc["matchTier"], number, number]> = [
    ["pkg_offer_demo_01", "same_province", 18, 42],
    ["pkg_offer_demo_02", "stock", 5, 55],
  ];
  await putAll<DispatchOfferDoc>(
    COLLECTIONS.DISPATCH_OFFERS,
    offerSpecs.map(([packageId, matchTier, offeredAgo, expireIn]): DispatchOfferDoc => ({
      _id: dispatchOfferId(packageId, 1), packageId, attemptNo: 1, weaverId: SEED.weaverLive.userId,
      matchTier, status: "pending", offeredAt: now - offeredAgo * MIN_MS, expireAt: now + expireIn * MIN_MS,
      yarnAvailabilityConfirmed: false, version: 1,
    })),
  );

  const mkReview = (
    _id: string,
    targetId: string,
    skuCode: string,
    photos: readonly [string, string],
    hashes: readonly [string, string],
    extra: Partial<PhotoReviewDoc> & Pick<PhotoReviewDoc, "createdAt">,
  ): PhotoReviewDoc => ({
    _id, scene: "shipment_qc", targetId, weaverId: SEED.weaverMp.userId, skuCode,
    photoSlots: { frontOnScaleCard: photos[0], sidePlumpness: photos[1] },
    photoFileIds: [photos[0], photos[1]], imageHashes: [hashes[0], hashes[1]],
    duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1,
    slaDeadlineAt: now + 2 * HOUR_MS, voteCount: 0, status: "pending", version: 1,
    ...extra,
  });

  await putAll(COLLECTIONS.PHOTO_REVIEWS, [
    mkReview(SEED.reviews.escalated, SEED.packages.photoReview, "TZ-SASA-01", ["cloud://local/front.jpg", "cloud://local/side.jpg"], ["hash_dev_sla_front", "hash_dev_sla_side"], { slaDeadlineAt: now - HOUR_MS, status: "needs_admin", version: 2, createdAt: now - 3 * HOUR_MS }),
    mkReview(SEED.reviews.reviewerPending, SEED.packages.reviewerPending, "TZ-SASA-01", ["cloud://local/front-ok.png", "cloud://local/side-ok.png"], ["hash_dev_rev_front", "hash_dev_rev_side"], { customEmbroideryText: "L.M", createdAt: now - 18 * MIN_MS }),
    mkReview("rev_demo_02", "pkg_rev_demo_02", "TZ-PAPA-01", ["cloud://local/front-ok.png", "cloud://local/side-ok.png"], ["hash_dev_rev2_front", "hash_dev_rev2_side"], { createdAt: now - 11 * MIN_MS }),
    mkReview("rev_demo_03", "pkg_rev_demo_03", "TZ-SASA-01", ["cloud://local/front-bad.png", "cloud://local/side-bad.png"], ["hash_dev_rev3_front", "hash_dev_rev3_side"], { customEmbroideryText: "X.Y", createdAt: now - 4 * MIN_MS }),
  ]);

  await putAll<TicketDoc>(COLLECTIONS.TICKETS, [
    {
      _id: "tkt_seed_01", userId: SEED.weaverLive.userId, role: "weaver", type: "pattern_bug",
      relatedId: SEED.packages.making, content: "主体第 3 圈隔一加一后，针数需要保持 18 针吗？",
      photoFileIds: [], status: "resolved", reply: "是的，第 3 圈完成后共 18 针，第 4 圈不加不减钩 18 短针即可。",
      handlerId: "usr_admin_local", version: 2, createdAt: now - 2 * DAY_MS, updatedAt: now - DAY_MS,
    },
    {
      _id: "tkt_seed_02", userId: SEED.weaverLive.userId, role: "weaver", type: "yarn_issue",
      content: "本周领的奶白色毛线希望能早点发出，手头只剩半团了。",
      photoFileIds: [], status: "open", version: 1, createdAt: now - 3 * HOUR_MS, updatedAt: now - 3 * HOUR_MS,
    },
  ]);

  // 4) Accrue settled package & weekly yarn claim through real services so ledger reconciles
  await accrueSettledPackage(db, {
    packageId: SEED.packages.settledReady, weaverId: SEED.weaverLive.userId,
    craftFeeFen: asFen(2800), weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: asFen(2000),
    nowUtcMs: now - DAY_MS,
  });

  const claim = await submitWeeklyYarnClaim(db, {
    weaverId: SEED.weaverLive.userId, sendAddrId: "addr_w_live_01",
    items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }], shippingFeeFen: asFen(250), nowUtcMs: WEEK48_MS,
  });
  if (claim.weekKey !== SEED.yarnWeekKey) {
    throw new Error(`Seed yarn claim landed in ${claim.weekKey}, expected ${SEED.yarnWeekKey}`);
  }
}
