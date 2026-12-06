import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  MINUTE_MS,
  ZERO_FEN,
  asFen,
  formatCstWeekKey,
  type AddressDoc,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PackageItemSnapshot,
  type PaymentDoc,
  type PhotoReviewDoc,
  type RecruitFunnelDoc,
  type ReviewerAccountDoc,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc,
  type YarnCatalogDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  accrueSettledPackage,
  adminArbitratePhotoReview,
  bagStickerId,
  bindWeaverBankCard,
  cancelWeeklyYarnClaim,
  commitDouyinImport,
  computeCurrentMonthSalesFen,
  createMockExternalPorts,
  createSettlementBatchAndExportBankCsv,
  dispatchOfferId,
  dispatchPoolTick,
  exportSupplierCsvAndMarkDispatched,
  handleKuaidi100Webhook,
  listTickets,
  loginOrMergeUser,
  paymentId,
  previewDouyinImport,
  reassignManualHoldPackage,
  recordCourierClaimRecovery,
  recordPackageLogisticsLoss,
  recordPhysicalSampleInspection,
  recruitFunnelId,
  releaseMakingOrderVoluntarily,
  requestMpBuyerRefund,
  resolvePendingRefundByAdmin,
  respondDispatchOffer,
  runWeeklyGovernance,
  sealAndSubmitShipment,
  setWeaverOrderAcceptance,
  shipmentId,
  signContractAndApproveWeaver,
  submitFinishedWork,
  submitFunnelEntryStep1,
  submitReviewerDecision,
  submitWeeklyYarnClaim,
  sweepOfferPreExpirySmsReminders,
  sweepOffersAndStalledPackages,
  sweepPendingWeChatShippingUploads,
  upsertProduct,
  upsertReviewerAccount,
  upsertStyleWithBom,
  upsertSystemConfig,
  upsertYarnCatalogItem,
  weaverAccountId,
} from "../index.ts";

function makeSnap(skuCode = "TZ-OPT-01", qty = 1): PackageItemSnapshot {
  return {
    skuCode,
    skuName: "测试小兔",
    qty,
    standardMin: 90,
    yarnBomSnapshot: [{ yarnCode: "YARN-W01", consumedG: 28 }],
    materialCostFen: asFen(200),
    craftFeeFen: asFen(2800),
    yarnPoolAccrualFen: asFen(400),
    weaverShipShareFen: asFen(300),
    saleType: "made_to_order",
  };
}

function makePkg(
  id: string,
  t0: number,
  overrides: Partial<OrderPackageDoc> = {},
): OrderPackageDoc {
  return {
    _id: id,
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: [`ord_${id}`],
    externalOrderIds: [],
    buyerUserId: "usr_buyer_opt_1",
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [makeSnap()],
    totalMin: 90,
    status: "making",
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: t0,
    version: 1,
    updatedAt: t0,
    ...overrides,
  };
}

async function seedBasicStyle(db: InMemoryDb, t0: number, skuCode = "TZ-OPT-01"): Promise<void> {
  await db.insert<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, {
    _id: "YARN-W01",
    name: "奶白4股棉",
    brand: "天真精选",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(300),
    supplierId: "sup_jzh",
    supplierSkuCode: "JZH-W01",
    status: "active",
  });
  await db.insert<StyleDoc>(COLLECTIONS.STYLES, {
    _id: skuCode,
    name: "测试小兔",
    riskClass: "core",
    standardMin: 90,
    patternId: "pat_opt_1",
    yarnBom: [{ yarnCode: "YARN-W01", netWeightG: 25 }],
    wasteRateBp: 1000,
    materialCostFen: asFen(200),
    extraAccessoryCostFen: ZERO_FEN,
    yarnPoolAccrualFen: asFen(400),
    craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300),
    ownerType: "platform",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    qcOwner: "reviewer_or_admin",
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  });
  await db.insert(COLLECTIONS.PRODUCTS, {
    _id: `prod_${skuCode}`,
    skuCode,
    saleType: "made_to_order",
    title: "测试小兔",
    coverFileIds: ["c1"],
    detailFileIds: ["d1"],
    priceFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    etaText: "3-5天",
    sortOrder: 1,
    isOnSale: true,
    updatedAt: t0,
  });
}

async function seedApprovedWeaver(
  db: InMemoryDb,
  t0: number,
  suffix: string,
  overrides: Partial<UserDoc> = {},
): Promise<{ user: UserDoc; addrId: string }> {
  const phone = `138${suffix.padStart(8, "0").slice(-8)}`;
  const { user } = await loginOrMergeUser(db, {
    app: "mp-weaver",
    openid: `oid_w_${suffix}`,
    phone,
    nowUtcMs: t0,
  });
  const upd = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    user._id,
    () => true,
    (u) => ({
      ...u,
      pool: "mp",
      funnelStage: "approved",
      acceptingOrders: true,
      dailyCapacityMin: 300,
      creditScore: 100,
      province: "浙江省",
      city: "杭州市",
      shippingMode: "auto_pickup",
      weaverNo: `WV-JZH-${suffix.slice(-4).padStart(4, "0")}`,
      ...overrides,
    }),
  );
  const addrId = `addr_w_${suffix}`;
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
    _id: addrId,
    ownerUserId: user._id,
    type: "weaver_send",
    contactName: `织女${suffix}`,
    contactPhone: phone,
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路100号",
    isDefault: true,
    createdAt: t0,
    updatedAt: t0,
  });
  return { user: upd.doc!, addrId };
}

test("Fulfillment P0: self_ship guard + wxShippingSync, atomic reviewer counters/decisions, and trajectory version bump", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);
  await seedBasicStyle(db, t0);
  const { user: weaver } = await seedApprovedWeaver(db, t0, "1001", { shippingMode: "auto_pickup" });
  const { user: selfWeaver } = await seedApprovedWeaver(db, t0, "1002", { shippingMode: "self_dropoff" });

  // Buyer user + address for MP WeChat shipping sync
  const { user: buyer } = await loginOrMergeUser(db, {
    app: "mp-buyer",
    openid: "oid_buyer_selfship_1",
    phone: "13911112222",
    nowUtcMs: t0,
  });
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
    _id: "addr_buyer_opt_1",
    ownerUserId: buyer._id,
    type: "buyer_recv",
    contactName: "买家甲",
    contactPhone: "13911112222",
    province: "浙江省",
    city: "杭州市",
    district: "拱墅区",
    detail: "湖墅南路1号",
    isDefault: true,
    createdAt: t0,
    updatedAt: t0,
  });

  // 1. Passing selfDropoffTrackingNo on auto_pickup MUST NOT deadlock shipment into in_transit
  const stickerCode1 = "BAG-OPT-0001";
  await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId(stickerCode1),
    code: stickerCode1,
    weaverId: weaver._id,
    batchId: "batch_opt_1",
    status: "unused",
    version: 1,
  });
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_opt_seal_1",
    channel: "mp_wechat",
    buyerUserId: buyer._id,
    receiverAddrId: "addr_buyer_opt_1",
    skuCode: "TZ-OPT-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    status: "paid",
    createdAt: t0,
    updatedAt: t0,
  });
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makePkg("pkg_opt_seal_1", t0, {
      orderIds: ["ord_opt_seal_1"],
      buyerUserId: buyer._id,
      assignedWeaverId: weaver._id,
      status: "awaiting_seal",
    }),
  );

  const sealRes = await sealAndSubmitShipment(db, {
    packageId: "pkg_opt_seal_1",
    weaverId: weaver._id,
    bagStickerCode: stickerCode1,
    sealedPhotoFileId: "file_sealed_1",
    selfDropoffTrackingNo: "SF_IGNORED_ON_AUTO_PICKUP",
    logisticsPort: ports.logistics,
    nowUtcMs: t0 + 1000,
  });
  assert.equal(sealRes.status, "ready_to_ship");
  const ship1 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_opt_seal_1"));
  assert.ok(ship1);
  assert.notEqual(ship1.status, "in_transit");
  assert.notEqual(ship1.trackingNo, "SF_IGNORED_ON_AUTO_PICKUP");

  // 2. MP weaver_self_ship sets wxShippingSyncStatus = "pending" so sweepPendingWeChatShippingUploads uploads it
  const stickerCode2 = "BAG-OPT-0002";
  await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId(stickerCode2),
    code: stickerCode2,
    weaverId: selfWeaver._id,
    batchId: "batch_opt_1",
    status: "unused",
    version: 1,
  });
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_self_ship_1",
    channel: "mp_wechat",
    buyerUserId: buyer._id,
    receiverAddrId: "addr_buyer_opt_1",
    skuCode: "TZ-OPT-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    status: "paid",
    createdAt: t0,
    updatedAt: t0,
  });
  await db.insert<PaymentDoc>(COLLECTIONS.PAYMENTS, {
    _id: paymentId("ord_self_ship_1"),
    orderId: "ord_self_ship_1",
    buyerUserId: buyer._id,
    mchId: "mch_test_1",
    outTradeNo: "out_selfship_1",
    wxTransactionId: "wx_txn_selfship_1",
    amountFen: asFen(5800),
    status: "paid",
    paidAt: t0,
  });
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makePkg("pkg_opt_selfship_1", t0, {
      orderIds: ["ord_self_ship_1"],
      buyerUserId: buyer._id,
      assignedWeaverId: selfWeaver._id,
      reviewMode: "skip",
      status: "making",
      queueSeq: 1,
    }),
  );
  const skipSelfRes = await submitFinishedWork(db, {
    packageId: "pkg_opt_selfship_1",
    weaverId: selfWeaver._id,
    photoSlots: { frontOnScaleCard: "file_front_self", sidePlumpness: "file_side_self" },
    imageHashes: ["sha_front_self_1", "sha_side_self_1"],
    bagStickerCode: stickerCode2,
    sealedPhotoFileId: "file_sealed_self_2",
    selfDropoffTrackingNo: "SF12345678901",
    logisticsPort: ports.logistics,
    nowUtcMs: t0 + 2000,
  });
  assert.equal(skipSelfRes.nextStatus, "shipped");
  const shipSelf = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_opt_selfship_1"));
  assert.equal(shipSelf?.status, "in_transit");
  assert.equal(shipSelf?.wxShippingSyncStatus, "pending");

  const uploadRes = await sweepPendingWeChatShippingUploads(db, ports.shipping, t0 + 3000);
  assert.equal(uploadRes.uploadedCount, 1);

  // 3. upsertReviewerAccount preserves concurrent todayCount/totalCount increments
  const rev = await upsertReviewerAccount(db, {
    username: "rev_opt_1",
    password: "Password123!",
    displayName: "审核员一",
    nowUtcMs: t0,
  });
  await db.atomicUpdate<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, rev._id, () => true, (r) => ({
    ...r,
    todayCount: 17,
    totalCount: 120,
  }));
  const revUpdated = await upsertReviewerAccount(db, {
    username: "rev_opt_1",
    displayName: "审核员一改名",
    nowUtcMs: t0 + 500,
  });
  assert.equal(revUpdated.displayName, "审核员一改名");
  assert.equal(revUpdated.todayCount, 17);
  assert.equal(revUpdated.totalCount, 120);

  // 4. submitReviewerDecision & adminArbitratePhotoReview enforce atomic CAS
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makePkg("pkg_rev_cas_1", t0, {
      assignedWeaverId: weaver._id,
      status: "photo_review",
    }),
  );
  await db.insert<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "pr_opt_cas_1",
    scene: "shipment_qc",
    targetId: "pkg_rev_cas_1",
    weaverId: weaver._id,
    skuCode: "TZ-OPT-01",
    photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" },
    photoFileIds: ["f1", "f2"],
    imageHashes: ["h1", "h2"],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 1,
    voteCount: 0,
    status: "pending",
    slaDeadlineAt: t0 + 2 * HOUR_MS,
    version: 1,
    createdAt: t0,
  });
  const dec1 = await submitReviewerDecision(db, {
    reviewId: "pr_opt_cas_1",
    reviewerId: rev._id,
    verdict: "pass",
    dwellMs: 2500,
    nowUtcMs: t0 + 5000,
  });
  assert.equal(dec1.reviewStatus, "approved");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_rev_cas_1"))?.status, "awaiting_seal");
  await assert.rejects(
    () =>
      adminArbitratePhotoReview(db, {
        reviewId: "pr_opt_cas_1",
        adminUserId: "usr_admin_1",
        approve: false,
        nowUtcMs: t0 + 6000,
      }),
    (err: any) => err.code === ERROR_CODES.CAS_CONFLICT,
  );

  // 5. handleKuaidi100Webhook trajectory push bumps ShipmentDoc.version
  const shipBefore = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_opt_seal_1"));
  assert.ok(shipBefore);
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_opt_seal_1",
    state: "in_transit_scan",
    trackingNo: shipBefore.trackingNo ?? "KD_TRAJ_01",
    logisticsPort: ports.logistics,
    shippingPort: ports.shipping,
    nowUtcMs: t0 + 7000,
  });
  const shipAfter = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_opt_seal_1"));
  assert.equal(shipAfter!.version, shipBefore.version + 1);
  assert.equal(shipAfter!.trackingNo, shipBefore.trackingNo ?? "KD_TRAJ_01");
});

test("CatalogAdmin P0: reassignManualHoldPackage validates targetWeaver before voiding sticker; strict Fen/enum/config lock guards", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);
  await seedBasicStyle(db, t0);
  const { user: weaver } = await seedApprovedWeaver(db, t0, "2001");

  const holdStickerCode = "BAG-HOLD-0001";
  await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId(holdStickerCode),
    code: holdStickerCode,
    weaverId: weaver._id,
    batchId: "batch_hold_1",
    status: "bound",
    boundPackageId: "pkg_hold_opt_1",
    boundAt: t0,
    version: 1,
  });
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makePkg("pkg_hold_opt_1", t0, {
      buyerUserId: weaver._id, // Same as weaver -> self-order!
      bagQrCode: holdStickerCode,
      status: "manual_hold",
    }),
  );

  // Attempting to reassign to buyer themselves fails BEFORE voiding sticker or touching package
  await assert.rejects(
    () =>
      reassignManualHoldPackage(db, {
        packageId: "pkg_hold_opt_1",
        targetWeaverId: weaver._id,
        nowUtcMs: t0 + 1000,
      }),
    (err: any) => err.code === ERROR_CODES.SELF_ORDER_FORBIDDEN,
  );
  assert.equal((await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(holdStickerCode)))?.status, "bound");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_hold_opt_1"))?.status, "manual_hold");

  // Reassigning to an unrelated approved weaver succeeds atomically, voids sticker, inserts offer
  const { user: weaver2 } = await seedApprovedWeaver(db, t0, "2002");
  const okReassign = await reassignManualHoldPackage(db, {
    packageId: "pkg_hold_opt_1",
    targetWeaverId: weaver2._id,
    nowUtcMs: t0 + 2000,
  });
  assert.equal(okReassign.package.status, "offered");
  assert.ok(okReassign.offer);
  assert.equal((await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(holdStickerCode)))?.status, "void");

  // Strict Fen coercion guards (reject "" / true / invalid enums) and config lock protection
  await assert.rejects(
    () =>
      upsertYarnCatalogItem(db, {
        _id: "YARN-BAD",
        name: "坏线",
        brand: "品牌",
        itemType: "yarn",
        isBase12: true,
        isMaterialPack: false,
        unitWeightG: 50,
        unitCostFen: "" as any,
        supplierId: "sup_1",
        supplierSkuCode: "SUP-B1",
        status: "active",
      }),
    (err: any) => err.code === ERROR_CODES.VALIDATION_ERROR || err.code === ERROR_CODES.INVALID_AMOUNT,
  );
  await assert.rejects(
    () =>
      upsertStyleWithBom(db, {
        _id: "TZ-BAD-ENUM",
        name: "坏款",
        riskClass: "invalid_risk" as any,
        standardMin: 60,
        patternId: "pat_1",
        yarnBom: [{ yarnCode: "YARN-W01", netWeightG: 20 }],
        yarnPoolAccrualFen: asFen(500),
        craftFeeFen: asFen(1000),
        weaverShipShareFen: ZERO_FEN,
        ownerType: "platform",
        qcOwner: "reviewer_or_admin",
        requiresEnrollment: false,
        status: "active",
      }),
    (err: any) => err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  await assert.rejects(
    () =>
      upsertProduct(db, {
        _id: "prod_bad",
        skuCode: "TZ-OPT-01",
        saleType: "illegal_type" as any,
        title: "坏品",
        coverFileIds: [],
        detailFileIds: [],
        priceFen: asFen(1000),
        buyerShipFeeFen: ZERO_FEN,
        etaText: "3天",
        sortOrder: 1,
        isOnSale: true,
      }),
    (err: any) => err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  await assert.rejects(
    () => upsertSystemConfig(db, "settlementBatchLock", { activeBatchId: null }, "usr_admin_1"),
    (err: any) => err.code === ERROR_CODES.FORBIDDEN,
  );
});

test("Dispatch P0: ready-stock accept race cancels offer via valid transitionStatus; double release throws CAS_CONFLICT; timeout sweep is atomic", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);
  await seedBasicStyle(db, t0);
  const { user: weaver } = await seedApprovedWeaver(db, t0, "3001");

  // 1. Ready-stock offer where stock disappeared before accept -> offer cancelled + pkg waiting_dispatch
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makePkg("pkg_disp_stock_race", t0, {
      isReadyStockReuse: true,
      assignedWeaverId: weaver._id,
      attemptCount: 1,
      status: "offered",
    }),
  );
  const raceOfferId = dispatchOfferId("pkg_disp_stock_race", 1);
  await db.insert<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, {
    _id: raceOfferId,
    packageId: "pkg_disp_stock_race",
    attemptNo: 1,
    weaverId: weaver._id,
    matchTier: "stock",
    status: "pending",
    offeredAt: t0,
    expireAt: t0 + HOUR_MS,
    yarnAvailabilityConfirmed: true,
    version: 1,
  });

  const raceRes = await respondDispatchOffer(db, {
    packageId: "pkg_disp_stock_race",
    weaverId: weaver._id,
    action: "accept",
    nowUtcMs: t0 + 10_000,
  });
  assert.equal(raceRes.status, "waiting_dispatch");
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, raceOfferId))?.status, "cancelled");

  // 2. releaseMakingOrderVoluntarily applies credit penalty once (after 12h grace window) and rejects second release
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makePkg("pkg_disp_rel_1", t0 - 13 * HOUR_MS, {
      assignedWeaverId: weaver._id,
      status: "making",
      queueSeq: 1,
      acceptedAt: t0 - 13 * HOUR_MS,
    }),
  );
  const rel1 = await releaseMakingOrderVoluntarily(db, {
    packageId: "pkg_disp_rel_1",
    weaverId: weaver._id,
    nowUtcMs: t0 + 20_000,
  });
  assert.equal(rel1.penaltyApplied, 5);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, weaver._id))?.creditScore, 95);
  await assert.rejects(
    () =>
      releaseMakingOrderVoluntarily(db, {
        packageId: "pkg_disp_rel_1",
        weaverId: weaver._id,
        nowUtcMs: t0 + 21_000,
      }),
    (err: any) => err.code === ERROR_CODES.FORBIDDEN || err.code === ERROR_CODES.CAS_CONFLICT,
  );
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, weaver._id))?.creditScore, 95);

  // 3. dispatchPoolTick + sweepOffersAndStalledPackages atomic timeout
  const tickRes = await dispatchPoolTick(db, { nowUtcMs: t0 + 30_000 });
  assert.ok(tickRes.dispatchedCount >= 1);
  const sweepRes = await sweepOffersAndStalledPackages(db, t0 + 2 * HOUR_MS);
  assert.ok(sweepRes.timedOutOffers >= 1);
});

test("DouyinCsv P0: malformed rows & invalid signedAtMs blocked cleanly; multi-entry SKU partial refund accumulates qty", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);
  await seedBasicStyle(db, t0, "TZ-DY-01");

  // Malformed row and invalid signedAtMs rejected cleanly (no TypeError / NaN corruption)
  const badPrev = await previewDouyinImport(db, {
    orderRows: [
      null as any,
      {
        externalOrderId: "DY_BAD_TS",
        skuCode: "TZ-DY-01",
        qty: 1,
        paidFen: asFen(5800),
        receiverName: "张三",
        receiverPhone: "13955556666",
        province: "浙江省",
        city: "杭州市",
        district: "西湖区",
        detail: "文一西路1号",
        signedAtMs: "2026-11-29" as any,
      },
    ],
    refundRows: [],
  });
  assert.equal(badPrev.valid, false);
  assert.ok(badPrev.blockingErrors.length >= 2);

  // Import three rows with same mergeKey and same SKU within confirming window, then partial-refund one
  const baseRow = {
    skuCode: "TZ-DY-01",
    qty: 1,
    paidFen: asFen(5800),
    maskedName: "张*",
    maskedPhone: "139****6666",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
  };
  const c1 = await commitDouyinImport(db, {
    orderRows: [
      { ...baseRow, externalOrderId: "DY_M_1" },
      { ...baseRow, externalOrderId: "DY_M_2" },
      { ...baseRow, externalOrderId: "DY_M_3" },
    ],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: t0 + 2 * HOUR_MS,
    nowUtcMs: t0,
  });
  assert.equal(c1.createdPackages, 1);
  assert.equal(c1.mergedOrders, 2);

  const c2 = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "DY_M_1", refundStatus: "refunded" }],
    dispatchableAtMs: t0 + 2 * HOUR_MS,
    nowUtcMs: t0 + 1000,
  });
  assert.equal(c2.cancelledPreMake, 1);

  const pkgs = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    channel: "douyin_online",
    status: "confirming",
  });
  assert.equal(pkgs.length, 1);
  assert.equal(pkgs[0]!.orderIds.length, 2);
  const totalQty = pkgs[0]!.itemsSnapshot.reduce((s, i) => s + i.qty, 0);
  assert.equal(totalQty, 2);
});

test("BuyerMall P0: duplicate post-making refund blocked; merged-package loss sums all orders, avoids refundId collision, propagates legalEntityId", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);
  await seedBasicStyle(db, t0);
  const { user: weaver } = await seedApprovedWeaver(db, t0, "4001");

  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_dup_ref_1",
    channel: "mp_wechat",
    legalEntityId: "ltd_2027",
    buyerUserId: "usr_buyer_4",
    skuCode: "TZ-OPT-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    status: "paid",
    createdAt: t0,
    updatedAt: t0,
  });
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makePkg("pkg_dup_ref_1", t0, {
      legalEntityId: "ltd_2027",
      orderIds: ["ord_dup_ref_1"],
      buyerUserId: "usr_buyer_4",
      assignedWeaverId: weaver._id,
      status: "making",
      queueSeq: 1,
    }),
  );

  const r1 = await requestMpBuyerRefund(db, {
    orderId: "ord_dup_ref_1",
    buyerUserId: "usr_buyer_4",
    reason: "不想要了",
    paymentPort: ports.payment,
    nowUtcMs: t0 + 1000,
  });
  assert.equal(r1.status, "pending_review");
  await assert.rejects(
    () =>
      requestMpBuyerRefund(db, {
        orderId: "ord_dup_ref_1",
        buyerUserId: "usr_buyer_4",
        reason: "重复申请",
        paymentPort: ports.payment,
        nowUtcMs: t0 + 1500,
      }),
    (err: any) => err.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );

  // Reject that refund so seq=1 is occupied, then test merged-package loss refundId seq=2 + sum + legalEntityId
  await resolvePendingRefundByAdmin(db, {
    refundId: r1._id,
    adminUserId: "usr_admin_1",
    approve: false,
    paymentPort: ports.payment,
    nowUtcMs: t0 + 2000,
  });

  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_loss_2",
    channel: "mp_wechat",
    legalEntityId: "ltd_2027",
    buyerUserId: "usr_buyer_4",
    skuCode: "TZ-OPT-01",
    qty: 1,
    totalPaidFen: asFen(4200),
    buyerShipFeeFen: ZERO_FEN,
    status: "paid",
    createdAt: t0,
    updatedAt: t0,
  });
  await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_dup_ref_1", () => true, (p) => ({
    ...p,
    orderIds: ["ord_dup_ref_1", "ord_loss_2"],
    status: "shipped",
    version: p.version + 1,
  }));

  const lossRef = await recordPackageLogisticsLoss(db, {
    packageId: "pkg_dup_ref_1",
    adminUserId: "usr_admin_1",
    nowUtcMs: t0 + 3000,
  });
  assert.equal(lossRef.amountFen, 10000); // 5800 + 4200 merged total!
  assert.notEqual(lossRef._id, r1._id); // dynamic seq avoids collision with rejected seq=1!

  const accrueEntry = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, "accrue:pkg_dup_ref_1");
  assert.equal(accrueEntry?.legalEntityId, "ltd_2027");

  await recordCourierClaimRecovery(db, {
    refundId: lossRef._id,
    adminUserId: "usr_admin_1",
    claimedFen: 5000,
    claimRefNo: "CLM-001",
    nowUtcMs: t0 + 4000,
  });
  const claimEntry = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, `courier_claim:${lossRef._id}`);
  assert.equal(claimEntry?.legalEntityId, "ltd_2027");
});

test("Funnel P0: blocks resetting approved weaver, validates shippingModeConfirmed before writes, disambiguates weaverNo collision", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);
  const { user: approved } = await seedApprovedWeaver(db, t0, "5001", { weaverNo: "WV-JZH-9999" });

  // 1. Approved weaver cannot be reset by submitFunnelEntryStep1 (even without a recruitFunnel doc)
  await assert.rejects(
    () =>
      submitFunnelEntryStep1(db, {
        userId: approved._id,
        province: "浙江省",
        city: "杭州市",
        activeRecruitRegions: ["jzh"],
        quizCorrectCount: 8,
        portfolioPhotoFileIds: ["p1", "p2", "p3"],
        nowUtcMs: t0 + 1000,
      }),
    (err: any) => err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // 2. Quiz failure > maxAttempts syncs USERS.funnelStage = "rejected"
  const { user: applicant } = await loginOrMergeUser(db, {
    app: "mp-weaver",
    openid: "oid_app_5002",
    phone: "13800005002",
    nowUtcMs: t0,
  });
  await submitFunnelEntryStep1(db, {
    userId: applicant._id,
    province: "浙江省",
    city: "杭州市",
    activeRecruitRegions: ["jzh"],
    quizCorrectCount: 3,
    portfolioPhotoFileIds: ["p1", "p2", "p3"],
    nowUtcMs: t0 + 100,
  });
  await submitFunnelEntryStep1(db, {
    userId: applicant._id,
    province: "浙江省",
    city: "杭州市",
    activeRecruitRegions: ["jzh"],
    quizCorrectCount: 3,
    portfolioPhotoFileIds: ["p1", "p2", "p3"],
    nowUtcMs: t0 + 200,
  });
  const fail3 = await submitFunnelEntryStep1(db, {
    userId: applicant._id,
    province: "浙江省",
    city: "杭州市",
    activeRecruitRegions: ["jzh"],
    quizCorrectCount: 3,
    portfolioPhotoFileIds: ["p1", "p2", "p3"],
    nowUtcMs: t0 + 300,
  });
  assert.equal(fail3.stage, "rejected");
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, applicant._id))?.funnelStage, "rejected");

  // 3. recordPhysicalSampleInspection validates shippingModeConfirmed BEFORE mutating DB
  const { user: inspUser } = await loginOrMergeUser(db, {
    app: "mp-weaver",
    openid: "oid_insp_9999",
    phone: "13899999999",
    nowUtcMs: t0,
  });
  const inspFunnelId = recruitFunnelId(inspUser._id);
  await db.insert<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: inspFunnelId,
    userId: inspUser._id,
    stage: "sample_inspect",
    regionCheckPassed: true,
    quizAttempts: 1,
    portfolioAttempts: 1,
    trialAttempts: 1,
    sampleAttempts: 0,
    version: 3,
    updatedAt: t0,
  });
  await assert.rejects(
    () =>
      recordPhysicalSampleInspection(db, {
        userId: inspUser._id,
        trackingNo: "SF-SAMPLE-1",
        passed: true,
        shippingModeConfirmed: "bogus_mode" as any,
        nowUtcMs: t0 + 1000,
      }),
    (err: any) => err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const stillInspect = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, inspFunnelId);
  assert.equal(stillInspect?.stage, "sample_inspect");
  assert.equal(stillInspect?.version, 3);

  // 4. signContractAndApproveWeaver disambiguates collision with existing "WV-JZH-9999"
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, inspUser._id, () => true, (u) => ({
    ...u,
    province: "浙江省",
    city: "杭州市",
  }));
  await recordPhysicalSampleInspection(db, {
    userId: inspUser._id,
    trackingNo: "SF-SAMPLE-1",
    passed: true,
    shippingModeConfirmed: "auto_pickup",
    nowUtcMs: t0 + 2000,
  });
  const signedUser = await signContractAndApproveWeaver(db, {
    userId: inspUser._id,
    dailyCapacityMin: 240,
    nowUtcMs: t0 + 3000,
  });
  assert.equal(signedUser.funnelStage, "approved");
  assert.ok(signedUser.weaverNo);
  assert.notEqual(signedUser.weaverNo, "WV-JZH-9999");
  assert.match(signedUser.weaverNo!, /^[A-Z]{2}\d{2}[1-35-9][0-35-9]{2}$/);
});

test("Governance P0/P1: listTickets blocks filter injection, restDays validated, SMS sweep isolates failure & skips cancelled pkg, monthly sales & weekly governance accurate", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 15, 4, 0, 0);
  await seedBasicStyle(db, t0);
  const { user: weaver1 } = await seedApprovedWeaver(db, t0, "6001");
  const { user: weaver2 } = await seedApprovedWeaver(db, t0, "6002");

  // 1. listTickets rejects NoSQL filter-object injection
  await assert.rejects(
    () => listTickets(db, { status: { $ne: "closed" } as any }),
    (err: any) => err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // 2. setWeaverOrderAcceptance validates & deduplicates restDays
  await assert.rejects(
    () =>
      setWeaverOrderAcceptance(db, {
        weaverId: weaver1._id,
        acceptingOrders: true,
        restDays: ["not-a-date"],
        nowUtcMs: t0,
      }),
    (err: any) => err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const accRes = await setWeaverOrderAcceptance(db, {
    weaverId: weaver1._id,
    acceptingOrders: true,
    restDays: ["2026-11-20", "2026-11-20", "2026-11-21"],
    nowUtcMs: t0,
  });
  assert.deepEqual(accRes.restDays, ["2026-11-20", "2026-11-21"]);

  // 3. sweepOfferPreExpirySmsReminders skips cancelled pkg, isolates SMS failure, reverts smsReminderSentAt
  await db.insert<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    makePkg("pkg_sms_cancelled", t0, {
      assignedWeaverId: weaver1._id,
      status: "cancelled_full",
      version: 2,
    }),
  );
  await db.insert<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, {
    _id: "off_sms_skip",
    packageId: "pkg_sms_cancelled",
    attemptNo: 1,
    weaverId: weaver1._id,
    matchTier: "same_province",
    status: "pending",
    offeredAt: t0,
    expireAt: t0 + 5 * MINUTE_MS,
    yarnAvailabilityConfirmed: true,
    version: 1,
  });
  await db.insert<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, {
    _id: "off_sms_fail",
    packageId: "pkg_sms_fail_real",
    attemptNo: 1,
    weaverId: weaver1._id,
    matchTier: "same_province",
    status: "pending",
    offeredAt: t0,
    expireAt: t0 + 5 * MINUTE_MS,
    yarnAvailabilityConfirmed: true,
    version: 1,
  });
  await db.insert<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, {
    _id: "off_sms_ok",
    packageId: "pkg_sms_ok_real",
    attemptNo: 1,
    weaverId: weaver2._id,
    matchTier: "same_province",
    status: "pending",
    offeredAt: t0,
    expireAt: t0 + 5 * MINUTE_MS,
    yarnAvailabilityConfirmed: true,
    version: 1,
  });

  const sentPhones: string[] = [];
  const flakyNotify = {
    async sendUrgentSms(req: { phone: string; templateCode: string; params: Record<string, string> }) {
      if (req.phone === weaver1.phone) {
        throw new Error("Transient SMS 503");
      }
      sentPhones.push(req.phone);
      return { messageId: `sms_${req.phone}` };
    },
    async sendMiniProgramSubscribe() {
      return { delivered: true };
    },
  };
  const smsRes = await sweepOfferPreExpirySmsReminders(db, flakyNotify, t0);
  assert.equal(smsRes.smsSentCount, 1);
  assert.deepEqual(sentPhones, [weaver2.phone]);
  // Failed offer had smsReminderSentAt reverted for next tick retry
  const failedOff = await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, "off_sms_fail");
  assert.equal(failedOff?.smsReminderSentAt, undefined);

  // 4. computeCurrentMonthSalesFen & runWeeklyGovernance use bounded indexed queries accurately
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_sales_this_month",
    channel: "mp_wechat",
    buyerUserId: "usr_b",
    skuCode: "TZ-OPT-01",
    qty: 1,
    totalPaidFen: asFen(6600),
    buyerShipFeeFen: ZERO_FEN,
    status: "paid",
    paidAt: t0,
    createdAt: t0 - DAY_MS,
    updatedAt: t0,
  });
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_sales_last_month",
    channel: "mp_wechat",
    buyerUserId: "usr_b",
    skuCode: "TZ-OPT-01",
    qty: 1,
    totalPaidFen: asFen(9900),
    buyerShipFeeFen: ZERO_FEN,
    status: "paid",
    paidAt: t0 - 35 * DAY_MS,
    createdAt: t0 - 35 * DAY_MS,
    updatedAt: t0 - 35 * DAY_MS,
  });
  const salesFen = await computeCurrentMonthSalesFen(db, t0);
  assert.equal(salesFen, 6600);

  const gov = await runWeeklyGovernance(db, t0);
  assert.equal(gov.activeWeaverCount, 2);
});

test("SupplyAndPayout P0/P1: atomic cancelWeeklyYarnClaim, O(1) mulFen huge qty rejection, CSV formula injection defense & integer Yuan formatting", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);
  await seedBasicStyle(db, t0);
  const { user: weaver, addrId } = await seedApprovedWeaver(db, t0, "7001");

  // Accrue balance into yarnPool & payableBalance
  await accrueSettledPackage(db, {
    packageId: "pkg_sup_1",
    weaverId: weaver._id,
    craftFeeFen: asFen(12345),
    yarnPoolAccrualFen: asFen(2000),
    nowUtcMs: t0,
  });

  // 1. Huge qty = 10_000_000 rejects instantly in O(1) via mulFen instead of looping 10M times
  const tStart = performance.now();
  await assert.rejects(
    () =>
      submitWeeklyYarnClaim(db, {
        weaverId: weaver._id,
        sendAddrId: addrId,
        items: [{ yarnCode: "YARN-W01", qty: 10_000_000 }],
        shippingFeeFen: asFen(200),
        nowUtcMs: t0 + 100,
      }),
    (err: any) => err.code === ERROR_CODES.INSUFFICIENT_YARN_POOL,
  );
  assert.ok(performance.now() - tStart < 200, "Large qty calculation must be O(1)");

  // 2. Normal claim -> cancel atomically restores yarnPool
  const claim = await submitWeeklyYarnClaim(db, {
    weaverId: weaver._id,
    sendAddrId: addrId,
    items: [{ yarnCode: "YARN-W01", qty: 3 }],
    shippingFeeFen: asFen(200),
    nowUtcMs: t0 + 200,
  });
  assert.equal(claim.status, "confirmed");
  const cancelled = await cancelWeeklyYarnClaim(db, {
    claimId: claim._id,
    weaverId: weaver._id,
    nowUtcMs: t0 + 300,
  });
  assert.equal(cancelled.status, "cancelled");
  const accAfterCancel = await db.get<any>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaver._id));
  assert.equal(accAfterCancel.yarnPoolBalanceFen, 2000);

  // 3. CSV formula injection neutralization in supplier CSV & integer Yuan formatting in bank CSV
  await db.atomicUpdate<AddressDoc>(COLLECTIONS.ADDRESSES, addrId, () => true, (a) => ({
    ...a,
    detail: "=CMD|' /C calc'!A0",
  }));
  const claim2 = await submitWeeklyYarnClaim(db, {
    weaverId: weaver._id,
    sendAddrId: addrId,
    items: [{ yarnCode: "YARN-W01", qty: 3 }],
    shippingFeeFen: asFen(200),
    nowUtcMs: t0 + 400,
  });
  const supCsv = await exportSupplierCsvAndMarkDispatched(db, {
    weekKey: formatCstWeekKey(t0 + 400),
    nowUtcMs: t0 + 500,
  });
  assert.equal(supCsv.exportedClaimCount, 1);
  assert.ok(supCsv.csvContent.includes("'=CMD|' /C calc'!A0"), "Formula payload must be prefixed with apostrophe");
  assert.ok(!supCsv.csvContent.includes(",=CMD"), "Raw unescaped formula cell must never appear");

  await bindWeaverBankCard(db, {
    weaverId: weaver._id,
    realName: "赵钱孙",
    bankName: "招商银行",
    bankCardNo: "6222021234567890",
    bankCryptoSecret: "test_secret_32_bytes_minimum_key!!",
    nowUtcMs: t0 + 600,
  });
  const bankBatch = await createSettlementBatchAndExportBankCsv(
    db,
    t0 + 700,
    "test_secret_32_bytes_minimum_key!!",
  );
  assert.equal(bankBatch.payeeCount, 1);
  assert.equal(bankBatch.totalAmountFen, 12345);
  assert.match(bankBatch.csvContent, /赵钱孙,6222021234567890,123\.45,/);
  assert.ok(claim2._id.length > 0);
});
