import test from "node:test";
import assert from "node:assert/strict";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, PROVINCE_SHORT_CODES, WEAVER_SHORT_CODE_RE, ZERO_FEN, asFen, asPackageId, asRefundId, asSkuCode, asTicketId, asUserId, asYarnCode, detectDouyinCsvKind, formatCstWeekKey, formatDoudianAddressAlias, formatWeaverShortCode, inferProvinceShortCode, nextNonFourShortSeq, parseDouyinCsvText, type BagStickerDoc, type ExternalOrderIndexDoc, type LedgerEntryDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type RecruitFunnelDoc, type RefundDoc, type ShipmentDoc, type SystemConfigDoc, type TicketDoc, type UserDoc, type WeaverAccountDoc, type WeaverStockDoc, type YarnCatalogDoc, asOrderId, asPatternId } from "@wxtz/shared";
import { InMemoryDb, accrueSettledPackage, adminArbitratePhotoReview, atomicSpecValidatedTransition, bagStickerId, checkProductSellability, commitDouyinImport, completeReturnStationResale, computeCurrentMonthSalesFen, confirmSettlementBatchPaid, confirmYarnClaimReceived, createCloudMainHandler, createMpBuyerOrder, createSettlementBatchAndExportBankCsv, decryptBankCard, dispatchPoolTick, exportSupplierCsvAndMarkDispatched, externalOrderIndexId, getBlindReviewCardForReviewer, getHeadPatternForWeaver, handleWxPaySuccessWebhook, importDouyinLogisticsCsv, ledgerKeyCourierClaim, ledgerKeyReturnAdvance, ledgerKeyReturnResaleBalance, ledgerKeyShipFee, listOpenDeadLetters, listReviewerHistory, loginOrMergeUser, passPortfolioAndUnlockExamSample, passTrialPhotosToSampleInspect, previewDouyinImport, reconcileDouyinShippingBills, reconcileWeaverAccount, recordPackageLogisticsLoss, recordPhysicalSampleInspection, recruitFunnelId, releaseMakingOrderVoluntarily, releaseWaitCapacityToContract, requestMpBuyerRefund, reserveReadyStock, resolvePendingRefundByAdmin, respondDispatchOffer, restockReminderId, sealAndSubmitShipment, shipmentId, signContractAndApproveWeaver, submitFinishedWork, submitFunnelEntryStep1, submitReviewerDecision, submitWeeklyYarnClaim, sweepOffersAndStalledPackages, sweepPhotoReviewSla, sweepSettleEligiblePackages, upsertReviewerAccount, weaverAccountId, weaverStockId, type AuditLogDoc, type SettlementBatchDoc } from "../index.ts";
import { createHarness, makeMockWxCloud, mkAddr, mkDyRow, mkFunnel, mkOffer, mkOrder, mkPattern, mkPkg, mkShipment, mkSnap, mkSticker, mkStock, mkStyle, onboardWeaver, patchDoc, putMany, seedBuyerWithAddr, seedCatalog, type TestHarness, seedDoc } from "./_helpers.ts";

async function seedAdminModularCatalog(h: TestHarness): Promise<{ productId: string }> {
  await h.admin("admin.upsertYarn", { _id: "YARN-WHITE-01", name: "奶白4股棉", brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false, unitWeightG: 50, unitCostFen: 500, supplierId: "SUP_JZH_01", supplierSkuCode: "JZH-4P-001", status: "active" });
  await h.admin("admin.upsertYarn", { _id: "YARN-MINT-03", name: "薄荷绿4股棉", brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false, unitWeightG: 50, unitCostFen: 600, supplierId: "SUP_JZH_01", supplierSkuCode: "JZH-4P-003", status: "active" });
  await h.admin("admin.upsertPatternModule", { _id: "mod_body_01", name: "通用主体", category: "body", standardMin: 90, yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20, slotKey: "MAIN_COLOR" }], extraAccessoryCostFen: 100, steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6, imageFileId: "cloud://pat/step1.png" }], authorUserId: "usr_admin", status: "approved" });
  await h.admin("admin.upsertPattern", { _id: "pat_sasa_mod", skuCode: "TZ-SASA-01", sourceModuleIds: ["mod_body_01"], colorSlotOverridesByModule: { mod_body_01: { MAIN_COLOR: "YARN-MINT-03" } }, authorUserId: "usr_admin", status: "approved" });
  const st = await h.admin("admin.upsertStyle", { _id: "TZ-SASA-01", name: "天真宝宝·薄荷sasa", standardMin: 90, patternId: "pat_sasa_mod", yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], wasteRateBp: 1000, extraAccessoryCostFen: 100, yarnPoolAccrualFen: 400, craftFeeFen: 2800, weaverShipShareFen: 300 });
  assert.equal(st.materialCostFen, 320);
  await h.admin("admin.upsertProduct", { _id: "prod_sasa_01", skuCode: "TZ-SASA-01", saleType: "made_to_order", title: "无限天真·手作挂件", priceFen: 5800, buyerShipFeeFen: 0, isOnSale: true });
  return { productId: "prod_sasa_01" };
}

test("End-to-end closed loop: silent-pool funnel -> Douyin dual-CSV -> dispatch -> head pattern -> blind review -> seal -> 7d accrue -> JZH yarn CSV -> 14d bank CSV", async () => {
  const db = new InMemoryDb(), t0 = Date.UTC(2026, 10, 24, 0, 30, 0);
  await seedCatalog(db, { now: t0, withAccKit: true, styleOverrides: { name: "天真宝宝·sasa挂件", yarnPoolAccrualFen: asFen(400), extraAccessoryCostFen: asFen(150), materialCostFen: asFen(326) } });
  const scU = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_sc", phone: "13500001111", nowUtcMs: t0 })).user;
  const scEntry = await submitFunnelEntryStep1(db, { userId: scU._id, province: "四川省", city: "成都市", activeRecruitRegions: ["jzh"], quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: t0 });
  assert.equal(scEntry.passedQuizAndRegion, true); assert.equal(scEntry.stage, "apply_entry"); assert.equal(scEntry.silentPool, "reserve");
  const wU = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_hz", phone: "13600002222", nowUtcMs: t0 })).user;
  assert.equal((await submitFunnelEntryStep1(db, { userId: wU._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"], quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: t0 })).passedQuizAndRegion, true);
  const s2 = await passPortfolioAndUnlockExamSample(db, { userId: wU._id, nowUtcMs: t0 + 1000 });
  assert.equal(s2.stage, "trial_make"); assert.equal(s2.examSampleCode, "EXAM-SAMPLE-NON-SALE-01");
  await passTrialPhotosToSampleInspect(db, wU._id, t0 + 2000);
  assert.equal((await recordPhysicalSampleInspection(db, { userId: wU._id, trackingNo: "SF1001", passed: true, nowUtcMs: t0 + 3000 })).stage, "wait_capacity");
  assert.equal((await releaseWaitCapacityToContract(db, { userId: wU._id, nowUtcMs: t0 + 3500 })).stage, "pending_contract");
  const weaver = await signContractAndApproveWeaver(db, { userId: wU._id, weaverNo: "ZJ26101", contractVersion: "v2026.11", dailyCapacityMin: 300, nowUtcMs: t0 + 4000 });
  assert.equal(weaver.funnelStage, "approved");
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaver._id, () => true, (u) => ({ ...u, pool: "live", doudianAddrSyncState: "synced", realName: "林织女", bankCardEncrypted: "6222021234567890", doudianAddressAlias: "D1-ZJ26101-林织女" }));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_w0001", weaver._id, "weaver_send"));
  for (const code of ["BAG001", "BAG002", "BAG003"]) await db.insert(COLLECTIONS.BAG_STICKERS, mkSticker(code, weaver._id));
  const badPrev = await previewDouyinImport(db, { orderRows: [mkDyRow("6.9123E+18", { city: "宁波市", maskedName: "张*", maskedPhone: "138****1234" })] });
  assert.equal(badPrev.valid, false); assert.equal(badPrev.blockingErrors.length, 2);
  const dispatchAt = t0 + 30 * MINUTE_MS;
  const imp = await commitDouyinImport(db, {
    orderRows: [mkDyRow("DY202611240001", { parentExternalOrderId: "DY202611240000", city: "宁波市", maskedName: "张*", maskedPhone: "138****1234" }), mkDyRow("DY202611240002", { parentExternalOrderId: "DY202611240000", city: "宁波市", maskedName: "张*", maskedPhone: "138****1234" }), mkDyRow("DY202611240003", { province: "江苏省", city: "苏州市", maskedName: "王*", maskedPhone: "139****9999" }), mkDyRow("DY202611240004", { city: "温州市", maskedName: "李*", maskedPhone: "137****5678" })],
    refundRows: [{ externalOrderId: "DY202611240003", refundStatus: "refunded" }], dispatchableAtMs: dispatchAt, nowUtcMs: t0,
  });
  assert.equal(imp.createdPackages, 2); assert.equal(imp.mergedOrders, 1); assert.equal(imp.cancelledPreMake, 1);
  const tick = await dispatchPoolTick(db, { nowUtcMs: dispatchAt });
  assert.equal(tick.promotedConfirming, 2); assert.equal(tick.dispatchedCount, 2);
  const offered = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.status === "offered");
  const pkg1 = offered.find((p) => p.externalOrderIds.length === 2)!, pkg2 = offered.find((p) => p.externalOrderIds.length === 1)!;
  assert.equal((await respondDispatchOffer(db, { packageId: pkg1._id, weaverId: weaver._id, action: "accept", nowUtcMs: dispatchAt + 1000 })).queueSeq, 1);
  assert.equal((await respondDispatchOffer(db, { packageId: pkg2._id, weaverId: weaver._id, action: "accept", nowUtcMs: dispatchAt + 2000 })).queueSeq, 2);
  assert.match((await getHeadPatternForWeaver(db, { packageId: pkg1._id, weaverId: weaver._id, nowUtcMs: dispatchAt + 3000 })).watermarkText, /ZJ26101/);
  await assert.rejects(() => getHeadPatternForWeaver(db, { packageId: pkg2._id, weaverId: weaver._id, nowUtcMs: dispatchAt + 3000 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  const sub = await submitFinishedWork(db, { packageId: pkg1._id, weaverId: weaver._id, photoSlots: { frontOnScaleCard: "f_front", sidePlumpness: "f_side" }, imageHashes: ["h_a", "h_c"], nowUtcMs: dispatchAt + HOUR_MS });
  assert.equal(sub.nextStatus, "photo_review");
  await assert.rejects(() => getHeadPatternForWeaver(db, { packageId: pkg2._id, weaverId: weaver._id, nowUtcMs: dispatchAt + HOUR_MS + 1000 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  const rev = await upsertReviewerAccount(db, { username: "rev_wf_01", displayName: "流程审照员", password: "password123", nowUtcMs: dispatchAt });
  const card = await getBlindReviewCardForReviewer(db, { reviewId: sub.reviewId!, reviewerId: rev._id });
  assert.equal("weaverId" in card, false); assert.equal(card.skuName, "天真宝宝·sasa挂件");
  await assert.rejects(() => submitReviewerDecision(db, { reviewId: sub.reviewId!, reviewerId: rev._id, verdict: "exquisite", dwellMs: 1200 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await submitReviewerDecision(db, { reviewId: sub.reviewId!, reviewerId: rev._id, verdict: "exquisite", dwellMs: 2500, nowUtcMs: dispatchAt + HOUR_MS + 10_000 })).reviewStatus, "approved");
  const hist = await listReviewerHistory(db, { reviewerId: rev._id, nowUtcMs: dispatchAt + HOUR_MS + 11_000 });
  assert.equal(hist.decisions.length, 1); assert.equal(hist.stats.exquisiteCount, 1);
  assert.equal((await sealAndSubmitShipment(db, { packageId: pkg1._id, weaverId: weaver._id, bagStickerCode: "BAG001", sealedPhotoFileId: "f_sealed_1", nowUtcMs: dispatchAt + 3 * HOUR_MS })).status, "ready_to_ship");
  assert.equal((await getHeadPatternForWeaver(db, { packageId: pkg2._id, weaverId: weaver._id, nowUtcMs: dispatchAt + 3 * HOUR_MS + 1000 })).pattern._id, "pat_sasa_01");
  const signTime = dispatchAt + 2 * DAY_MS;
  await commitDouyinImport(db, { orderRows: [mkDyRow("DY202611240001", { city: "宁波市", maskedName: "张*", maskedPhone: "138****1234", trackingNo: "ZT99887766", signedAtMs: signTime })], confirmZeroRefundsToday: true, dispatchableAtMs: signTime, nowUtcMs: signTime });
  const settleTime = signTime + 7 * DAY_MS + 1000;
  assert.equal((await sweepSettleEligiblePackages(db, settleTime)).settledReadyCount, 1);
  const rec1 = await reconcileWeaverAccount(db, weaver._id);
  assert.equal(rec1.computed.payableBalanceFen, 5600); assert.equal(rec1.computed.yarnPoolBalanceFen, 800);
  await db.atomicUpdate<YarnCatalogDoc>(COLLECTIONS.YARN_CATALOG, asYarnCode("YARN-WHITE-01"), () => true, (y) => ({ ...y, unitCostFen: asFen(200) }));
  const claim = await submitWeeklyYarnClaim(db, { weaverId: weaver._id, sendAddrId: "addr_w0001", items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }], shippingFeeFen: asFen(200), nowUtcMs: settleTime + 1000 });
  const exp = await exportSupplierCsvAndMarkDispatched(db, { weekKey: formatCstWeekKey(settleTime + 1000), nowUtcMs: settleTime + 2000 });
  assert.match(exp.csvContent, /JZH-4P-001/); assert.doesNotMatch(exp.csvContent, /奶白4股棉/);
  assert.equal((await confirmYarnClaimReceived(db, { claimId: claim._id, weaverId: weaver._id, nowUtcMs: settleTime + 3000 })).status, "received");
  const bank = await createSettlementBatchAndExportBankCsv(db, settleTime + 4000);
  assert.equal(bank.totalAmountFen, 5600); assert.match(bank.csvContent, /林织女,6222021234567890,56\.00/);
  const paid = await confirmSettlementBatchPaid(db, bank.batchId, settleTime + 5000);
  assert.equal(paid.paidPayees, 1); assert.equal(paid.settledPackages, 1);
  const finalRec = await reconcileWeaverAccount(db, weaver._id);
  assert.equal(finalRec.ok, true); assert.equal(finalRec.computed.payableBalanceFen, 0); assert.equal(finalRec.computed.yarnPoolBalanceFen, 0);
});

test("Ready-stock reuse -> awaiting_seal, <=12h voluntary release, 24h+6h stall guard, MP sellability/refunds, and QC rework priority", async () => {
  const db = new InMemoryDb(), t0 = Date.UTC(2026, 10, 25, 1, 0, 0);
  await seedCatalog(db, { now: t0, products: true, styleOverrides: { yarnPoolAccrualFen: asFen(400) } });
  const w = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_stock", phone: "13700008888", nowUtcMs: t0 })).user;
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w._id, () => true, (u) => ({ ...u, pool: "live", doudianAddrSyncState: "synced", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300 }));
  await commitDouyinImport(db, { orderRows: [mkDyRow("DY_STOCK_A", { city: "嘉兴市", maskedName: "陈*", maskedPhone: "131****0001" })], confirmZeroRefundsToday: true, dispatchableAtMs: t0, nowUtcMs: t0 });
  await dispatchPoolTick(db, { nowUtcMs: t0 });
  const [pkgA] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  await respondDispatchOffer(db, { packageId: pkgA!._id, weaverId: w._id, action: "accept", nowUtcMs: t0 + 1000 });
  const subA = await submitFinishedWork(db, { packageId: pkgA!._id, weaverId: w._id, photoSlots: { frontOnScaleCard: "f_a_1", sidePlumpness: "f_a_2" }, imageHashes: ["h_a_1", "h_a_2"], nowUtcMs: t0 + 1200 });
  const revStock = await upsertReviewerAccount(db, { username: "rev_stock_qc", displayName: "质检员", password: "pass_stock_qc", nowUtcMs: t0 + 1200 });
  await submitReviewerDecision(db, { reviewId: subA.reviewId!, reviewerId: revStock._id, verdict: "pass", dwellMs: 2500, nowUtcMs: t0 + 1500 });
  await commitDouyinImport(db, { orderRows: [], refundRows: [{ externalOrderId: "DY_STOCK_A", refundStatus: "refunded" }], dispatchableAtMs: t0 + 2000, nowUtcMs: t0 + 2000 });
  await commitDouyinImport(db, { orderRows: [mkDyRow("DY_STOCK_B", { province: "上海市", city: "上海市", maskedName: "周*", maskedPhone: "132****0002" })], confirmZeroRefundsToday: true, dispatchableAtMs: t0 + 3000, nowUtcMs: t0 + 3000 });
  await dispatchPoolTick(db, { nowUtcMs: t0 + 3000 });
  const pkgB = (await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("DY_STOCK_B")))[0]!;
  assert.equal(pkgB.isReadyStockReuse, true);
  assert.equal((await respondDispatchOffer(db, { packageId: pkgB._id, weaverId: w._id, action: "accept", nowUtcMs: t0 + 4000 })).status, "awaiting_seal");
  await commitDouyinImport(db, { orderRows: [mkDyRow("DY_STALL_C", { city: "绍兴市", maskedName: "吴*", maskedPhone: "133****0003" })], confirmZeroRefundsToday: true, dispatchableAtMs: t0 + 5000, nowUtcMs: t0 + 5000 });
  await dispatchPoolTick(db, { nowUtcMs: t0 + 5000 });
  const pkgC = (await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("DY_STALL_C")))[0]!;
  await respondDispatchOffer(db, { packageId: pkgC._id, weaverId: w._id, action: "accept", nowUtcMs: t0 + 6000 });
  assert.equal((await releaseMakingOrderVoluntarily(db, { packageId: pkgC._id, weaverId: w._id, nowUtcMs: t0 + 2 * HOUR_MS })).penaltyApplied, 0);
  await dispatchPoolTick(db, { nowUtcMs: t0 + 3 * HOUR_MS });
  await respondDispatchOffer(db, { packageId: pkgC._id, weaverId: w._id, action: "accept", nowUtcMs: t0 + 3 * HOUR_MS + 1000 });
  await db.insert(COLLECTIONS.BAG_STICKERS, mkSticker("BAG_B", w._id));
  await sealAndSubmitShipment(db, { packageId: pkgB._id, weaverId: w._id, bagStickerCode: "BAG_B", sealedPhotoFileId: "f_seal_b", nowUtcMs: t0 + 3 * HOUR_MS + 2000 });
  assert.equal((await sweepOffersAndStalledPackages(db, t0 + 28 * HOUR_MS)).promptedStalls, 1);
  assert.equal((await sweepOffersAndStalledPackages(db, t0 + 35 * HOUR_MS)).reclaimedStalls, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgC._id))?.status, "waiting_dispatch");
  const db2 = new InMemoryDb();
  const { mtoProductId } = await seedCatalog(db2, { now: t0, products: true, styleOverrides: { yarnPoolAccrualFen: asFen(400) } });
  const wMp = (await loginOrMergeUser(db2, { app: "mp-weaver", openid: "oid_mp_w", phone: "13911112222", nowUtcMs: t0 })).user;
  await db2.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wMp._id, () => true, (u) => ({ ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300, weaverNo: "WV-QPROMO" }));
  const selfCheck = await checkProductSellability(db2, { productId: mtoProductId, buyerUserId: wMp._id, nowUtcMs: t0 });
  assert.equal(selfCheck.sellable, false); assert.equal(selfCheck.reason, "temporarily_sold_out");
  const buyer = (await loginOrMergeUser(db2, { app: "mp-buyer", openid: "oid_mp_b", phone: "13933334444", nowUtcMs: t0 })).user;
  await db2.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_b_mp", buyer._id, "buyer_recv"));
  const createAcceptMp = async (tx: string, ts: number) => {
    const o = await createMpBuyerOrder(db2, { buyerUserId: buyer._id, productId: mtoProductId, receiverAddrId: "addr_b_mp", mchId: "M1", nowUtcMs: ts });
    const wh = await handleWxPaySuccessWebhook(db2, { orderId: o.order._id, wxTransactionId: tx, nowUtcMs: ts + 100 });
    await dispatchPoolTick(db2, { nowUtcMs: ts + 200 });
    await respondDispatchOffer(db2, { packageId: wh.packageId, weaverId: wMp._id, action: "accept", nowUtcMs: ts + 300 });
    return { orderId: o.order._id, pkgId: wh.packageId };
  };
  const o1 = await createMpBuyerOrder(db2, { buyerUserId: buyer._id, productId: mtoProductId, receiverAddrId: "addr_b_mp", mchId: "M1", nowUtcMs: t0 });
  await handleWxPaySuccessWebhook(db2, { orderId: o1.order._id, wxTransactionId: "WX_1", nowUtcMs: t0 + 100 });
  const ref1 = await requestMpBuyerRefund(db2, { orderId: o1.order._id, buyerUserId: buyer._id, reason: "拍错", nowUtcMs: t0 + 200 });
  assert.equal(ref1.autoApproved, true); assert.equal(ref1.status, "succeeded");
  const advancePkgPostPickup = async (pkgId: string, toStatus: "shipped" | "signed", shipStatus: "in_transit" | "signed", ts: number) => {
    const bid = asPackageId(pkgId);
    await db2.transaction(async (tx) => {
      const steps: OrderPackageDoc["status"][] = toStatus === "shipped"
        ? ["awaiting_seal", "ready_to_ship", "shipped"]
        : ["awaiting_seal", "ready_to_ship", "shipped", "signed"];
      for (const nextSt of steps) {
        await atomicSpecValidatedTransition(tx, COLLECTIONS.ORDER_PACKAGES, bid, () => true, (cur) => ({
          ...cur,
          status: nextSt,
          ...(nextSt === "shipped" ? { shippedAt: ts } : {}),
          ...(nextSt === "signed" ? { signedAt: ts } : {}),
          version: cur.version + 1,
          updatedAt: ts,
        }));
      }
      await tx.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { status: shipStatus, pickedUpAt: ts - 500, updatedAt: ts }));
    });
  };
  const o2 = await createAcceptMp("WX_2", t0 + 1000);
  await advancePkgPostPickup(o2.pkgId, "shipped", "in_transit", t0 + 1500);
  await assert.rejects(
    () => requestMpBuyerRefund(db2, {
      orderId: o2.orderId, buyerUserId: buyer._id, reason: "丢件",
      // @ts-expect-error PR-16a: logistics_loss is rejected at compile time
      trigger: "logistics_loss", nowUtcMs: t0 + 1900,
    }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await recordPackageLogisticsLoss(db2, { packageId: o2.pkgId, adminUserId: "usr_admin", reason: "丢件", nowUtcMs: t0 + 2000 });
  assert.equal((await reconcileWeaverAccount(db2, wMp._id)).computed.payableBalanceFen, 2800);
  assert.equal((await reconcileWeaverAccount(db2, wMp._id)).computed.yarnPoolBalanceFen, 400);
  const o3 = await createAcceptMp("WX_3", t0 + 3000);
  await advancePkgPostPickup(o3.pkgId, "signed", "signed", t0 + 4000);
  const ref3 = await requestMpBuyerRefund(db2, { orderId: o3.orderId, buyerUserId: buyer._id, reason: "眼睛歪", trigger: "quality_defect", nowUtcMs: t0 + 4100 });
  await resolvePendingRefundByAdmin(db2, { refundId: ref3._id, adminUserId: "usr_admin", approve: true, nowUtcMs: t0 + 4200 });
  assert.equal((await reconcileWeaverAccount(db2, wMp._id)).computed.payableBalanceFen, 2800);
  const qp1 = (await createAcceptMp("WX_QP_0", t0 + 5000)).pkgId, qp2 = (await createAcceptMp("WX_QP_1", t0 + 6000)).pkgId;
  await assert.rejects(() => getHeadPatternForWeaver(db2, { packageId: qp2, weaverId: wMp._id, nowUtcMs: t0 + 8000 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  const subQ = await submitFinishedWork(db2, { packageId: qp1, weaverId: wMp._id, photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" }, imageHashes: ["hq1", "hq2"], nowUtcMs: t0 + 9000 });
  await assert.rejects(() => getHeadPatternForWeaver(db2, { packageId: qp2, weaverId: wMp._id, nowUtcMs: t0 + 9500 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  await sweepPhotoReviewSla(db2, t0 + 3 * HOUR_MS);
  await adminArbitratePhotoReview(db2, { reviewId: subQ.reviewId!, adminUserId: "usr_admin", approve: false, rejectReason: "超时仲裁退回重拍", nowUtcMs: t0 + 3 * HOUR_MS + 1000 });
  assert.equal((await db2.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(qp1)))?.queueSeq, 1);
  assert.equal((await db2.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(qp2)))?.queueSeq, 2);
});

test("Complete backend: MP Kuaidi100 pickup/3x fail/reassign, Douyin logistics speed clamp, Master CRUD, Tickets/Exit, and Crons/Timers", async () => {
  const h = createHarness({ now: Date.UTC(2026, 10, 24, 1, 0, 0) });
  const { productId } = await seedAdminModularCatalog(h);
  const { userId: w1 } = await onboardWeaver(h, { openid: "oid_w_kd1", phone: "13800010001", weaverNo: "ZJ26101", creditScore: 130, setBankCard: true });
  await patchDoc<UserDoc>(h.db, COLLECTIONS.USERS, w1, { completedOrderCount: 20, qcTier: "skip" });
  const { userId: w2 } = await onboardWeaver(h, { openid: "oid_w_kd2", phone: "13800010002", weaverNo: "ZJ26102", setBankCard: true });
  await h.admin("admin.generateBagStickers", { weaverId: w1, batchId: "B1", codes: ["BAG-W1-01", "BAG-W1-02"] });
  await h.admin("admin.generateBagStickers", { weaverId: w2, batchId: "B2", codes: ["BAG-W2-01"] });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_kd1", "13900020001");
  const ord1 = await h.buyer("oid_b_kd1", "buyer.createOrder", { productId, receiverAddrId: addrId, qty: 1 }, h.now + 100);
  const pay1 = await h.internal("webhook.wxpay", { orderId: ord1.order._id, wxTransactionId: "WX_KD_001" }, h.now + 200);
  await h.cron("cron.dispatchTick", {}, h.now + 300);
  const tAccept = h.now + 1000;
  await h.weaver("oid_w_kd1", "weaver.respondOffer", { packageId: pay1.packageId, decision: "accept" }, tAccept);
  const patUrl = await h.weaver("oid_w_kd1", "weaver.getPatternSignedUrl", { packageId: pay1.packageId }, tAccept + 500);
  assert.equal(patUrl.urlExpiresAt, tAccept + 500 + 5 * MINUTE_MS); assert.match(patUrl.watermarkText, /ZJ26101/); assert.match(patUrl.signedUrls["cloud://pat/step1.png"], /exp=/);
  const tShip = tAccept + 60 * MINUTE_MS;
  await h.weaver("oid_w_kd1", "weaver.submitFinishedWork", { packageId: pay1.packageId, photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "s1" }, imageHashes: ["h1_a", "h1_b"], bagStickerCode: "BAG-W1-01", sealedPhotoFileId: "seal_1", pickupWindow: "14:00-16:00" }, tShip);
  assert.equal((h.ports.logs.pickups[0] as any).privacyWaybill, true);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pay1.packageId)))?.kuaidi100TaskId, `kd100_${pay1.packageId}`);
  assert.equal((await h.weaverErr("oid_w_kd1", "webhook.kuaidi100", { taskId: `kd100_${pay1.packageId}`, state: "picked_up" }, { invocationSource: "mp_client", nowUtcMs: tShip + 1000 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.internal("webhook.kuaidi100", { taskId: `kd100_${pay1.packageId}`, state: "picked_up", trackingNo: "ZT9000111", carrierCode: "zhongtong", shippingCostFen: 650 }, tShip + 60_000)).packageStatus, "shipped");
  await h.internal("webhook.kuaidi100", { taskId: `kd100_${pay1.packageId}`, state: "picked_up", trackingNo: "ZT9000111", carrierCode: "zhongtong", shippingCostFen: 650 }, tShip + 65_000);
  assert.equal((await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee(pay1.packageId)))?.lines[0]?.debitFen, 650);
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, w1))?.speedFactor, 1.03);
  const tSign = tShip + DAY_MS;
  await h.internal("webhook.kuaidi100", { taskId: `kd100_${pay1.packageId}`, state: "signed" }, tSign);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ord1.order._id))?.status, "fulfilled");
  const ord2 = await h.buyer("oid_b_kd1", "buyer.createOrder", { productId, receiverAddrId: addrId, qty: 1 }, tSign + 100);
  const pay2 = await h.internal("webhook.wxpay", { orderId: ord2.order._id, wxTransactionId: "WX_KD_002" }, tSign + 200);
  await h.cron("cron.dispatchTick", {}, tSign + 300);
  await h.weaver("oid_w_kd1", "weaver.respondOffer", { packageId: pay2.packageId, decision: "accept" }, tSign + 400);
  await h.weaver("oid_w_kd1", "weaver.submitFinishedWork", { packageId: pay2.packageId, photoSlots: { frontOnScaleCard: "f2", sidePlumpness: "s2" }, imageHashes: ["h2_a", "h2_b"], bagStickerCode: "BAG-W1-02", sealedPhotoFileId: "seal_2" }, tSign + HOUR_MS);
  assert.equal((await h.internal("webhook.kuaidi100", { packageId: pay2.packageId, state: "pickup_failed" }, tSign + HOUR_MS + 100_000)).movedToManualHold, false);
  assert.equal((await h.internal("webhook.kuaidi100", { packageId: pay2.packageId, state: "pickup_failed" }, tSign + HOUR_MS + 200_000)).retries, 2);
  const f3 = await h.internal("webhook.kuaidi100", { packageId: pay2.packageId, state: "pickup_failed" }, tSign + HOUR_MS + 300_000);
  assert.equal(f3.movedToManualHold, true); assert.equal(f3.packageStatus, "manual_hold");
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, buyerId, () => true, (u) => ({ ...u, roles: ["buyer", "weaver"], funnelStage: "approved" }));
  assert.equal((await h.adminErr("admin.reassignManualHold", { packageId: pay2.packageId, targetWeaverId: buyerId }, tSign + 4_000_000)).code, "SELF_ORDER_FORBIDDEN");
  assert.equal((await h.admin("admin.reassignManualHold", { packageId: pay2.packageId, targetWeaverId: w2 }, tSign + 4_100_000)).package.assignedWeaverId, w2);
  assert.equal((await h.db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId("BAG-W1-02")))?.status, "void");
  assert.equal((await h.weaver("oid_w_kd2", "weaver.respondOffer", { packageId: pay2.packageId, decision: "accept" }, tSign + 4_200_000)).status, "making");
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_hold_pool", { orderIds: ["ord_hold_pool"], status: "manual_hold", attemptCount: 5, version: 3 }));
  const poolReset = await h.admin("admin.reassignManualHold", { packageId: "pkg_hold_pool" }, tSign + 4_300_000);
  assert.equal(poolReset.package.status, "waiting_dispatch"); assert.equal(poolReset.package.attemptCount, 5); assert.equal(poolReset.package.lastManualResetAttempt, 5);
  const hDy = createHarness();
  await seedAdminModularCatalog(hDy);
  const { userId: wDy } = await onboardWeaver(hDy, { openid: "oid_w_dy", phone: "13800030001", pool: "live", markSynced: true, creditScore: 130, setBankCard: true });
  await patchDoc<UserDoc>(hDy.db, COLLECTIONS.USERS, wDy, { completedOrderCount: 20, qcTier: "skip" });
  await hDy.admin("admin.generateBagStickers", { weaverId: wDy, batchId: "BDY", codes: ["BAG-DY-01"] });
  await hDy.admin("admin.commitDouyinCsv", { confirmZeroRefundsToday: true, dispatchableAtMs: hDy.now + 100, orderRows: [mkDyRow("6912345678901234567", { city: "宁波市", maskedName: "王*", maskedPhone: "135****1234" })] }, hDy.now + 100);
  await hDy.cron("cron.dispatchTick", {}, hDy.now + 200);
  const dyPkgId = (await hDy.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true))[0]!._id;
  await hDy.weaver("oid_w_dy", "weaver.respondOffer", { packageId: dyPkgId, decision: "accept" }, hDy.now + 1000);
  const tSeal = hDy.now + 1000 + 24 * HOUR_MS;
  await hDy.weaver("oid_w_dy", "weaver.submitFinishedWork", { packageId: dyPkgId, photoSlots: { frontOnScaleCard: "f", sidePlumpness: "s" }, imageHashes: ["hd1", "hd2"], bagStickerCode: "BAG-DY-01", sealedPhotoFileId: "seal_dy" }, tSeal);
  assert.equal((await hDy.adminErr("admin.importDouyinLogistics", { rows: [{ externalOrderId: "6.91235E+18", trackingNo: "ZT1" }] }, tSeal + 1000)).code, ERROR_CODES.VALIDATION_ERROR);
  const tShipDy = tSeal + 30 * MINUTE_MS;
  const logSched = await hDy.admin("admin.importDouyinLogistics", { rows: [{ externalOrderId: "6912345678901234567", trackingNo: "ZT777888999", carrierCode: "zhongtong" }, { externalOrderId: "6999999999999999999", trackingNo: "ZT000" }] }, tShipDy - 5 * MINUTE_MS);
  assert.equal(logSched.pickupScheduledUpdated, 1); assert.equal(logSched.shippedUpdated, 0); assert.deepEqual(logSched.notFoundIds, ["6999999999999999999"]);
  assert.equal((await hDy.admin("admin.importDouyinLogistics", { rows: [{ externalOrderId: "6912345678901234567", trackingNo: "ZT777888999", carrierCode: "zhongtong", pickedUpAtMs: tShipDy }] }, tShipDy)).shippedUpdated, 1);
  assert.equal((await hDy.db.get<UserDoc>(COLLECTIONS.USERS, wDy))?.speedFactor, 0.96);
  const tSignDy = tShipDy + 2 * DAY_MS;
  assert.equal((await hDy.admin("admin.importDouyinLogistics", { rows: [{ externalOrderId: "6912345678901234567", signedAtMs: tSignDy }] }, tSignDy)).signedUpdated, 1);
  assert.equal((await hDy.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dyPkgId))?.settleEligibleAt, tSignDy + 7 * DAY_MS);
  assert.equal((await hDy.adminErr("admin.upsertStyle", { _id: "TZ-DEFICIT", name: "亏空", standardMin: 60, patternId: "pat_sasa_mod", yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], wasteRateBp: 1000, extraAccessoryCostFen: 100, yarnPoolAccrualFen: 200, craftFeeFen: 2000 })).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await hDy.adminErr("admin.upsertProduct", { skuCode: "NO-SUCH-SKU", saleType: "made_to_order", title: "孤儿", priceFen: 3900 })).code, ERROR_CODES.NOT_FOUND);
  const bagBatch = await hDy.admin("admin.generateBagStickers", { weaverId: wDy, batchId: "BATCH_A", codes: ["S1", "S2", "S2"] });
  assert.equal(bagBatch.createdCount, 2); assert.equal(bagBatch.skippedCount, 1); assert.equal(bagBatch.batchId, "BATCH_A"); assert.deepEqual(bagBatch.codes, ["S1", "S2"]); assert.match(bagBatch.csvContent, /^code,weaverNo,weaverId,batchId\nS1,/);
  await hDy.admin("admin.setConfig", { key: "recruit", value: { activeRecruitRegions: ["jzh", "sw_ygc"] } });
  assert.deepEqual((await hDy.admin("admin.getConfig", { key: "recruit" })).value.activeRecruitRegions, ["jzh", "sw_ygc"]);
  await hDy.weaver("oid_w_sc", "auth.login", { phone: "13800040099", nickname: "成都巧手" });
  assert.equal((await hDy.weaver("oid_w_sc", "weaver.funnelStep1", { province: "四川省", city: "成都市", quizCorrectCount: 8, portfolioPhotoFileIds: ["a", "b", "c"] })).passedQuizAndRegion, true);
  const hEx = createHarness();
  const { productId: pEx } = await seedAdminModularCatalog(hEx);
  const { userId: wEx } = await onboardWeaver(hEx, { openid: "oid_w_exit", phone: "13800050001", creditScore: 130, setBankCard: true });
  await patchDoc<UserDoc>(hEx.db, COLLECTIONS.USERS, wEx, { completedOrderCount: 20, qcTier: "skip" });
  await hEx.admin("admin.generateBagStickers", { weaverId: wEx, batchId: "BEXIT", codes: ["BAG-EXIT-01"] });
  const { buyerId: bEx, addrId: bExAddr } = await seedBuyerWithAddr(hEx, "oid_b_exit", "13900050002");
  const sub1 = await hEx.buyer("oid_b_exit", "buyer.subscribeRestock", { productId: pEx });
  const sub2 = await hEx.buyer("oid_b_exit", "buyer.subscribeRestock", { productId: pEx }, hEx.now + 50);
  assert.equal(sub1._id, restockReminderId(bEx, "TZ-SASA-01")); assert.equal(sub2._id, sub1._id);
  const bTkt = await hEx.buyer("oid_b_exit", "buyer.submitTicket", { type: "after_sale", content: "贺卡代写", photoFileIds: ["tkt_img_1"] }, hEx.now + 100);
  const wTkt = await hEx.weaver("oid_w_exit", "weaver.submitTicket", { type: "pattern_bug", content: "建议加注记号扣" }, hEx.now + 200);
  assert.equal((await hEx.buyer("oid_b_exit", "buyer.myTickets", {}, hEx.now + 300)).length, 1);
  assert.equal((await hEx.admin("admin.overview", {}, hEx.now + 300)).openTicketsCount, 2);
  assert.equal((await hEx.admin("admin.listTickets", { status: "open" }, hEx.now + 350)).length, 2);
  await hEx.admin("admin.resolveTicket", { ticketId: bTkt._id, reply: "可以", nextStatus: "resolved" }, hEx.now + 400);
  await hEx.admin("admin.resolveTicket", { ticketId: wTkt._id, reply: "已更新", nextStatus: "resolved" }, hEx.now + 450);
  assert.equal((await hEx.admin("admin.overview", {}, hEx.now + 500)).openTicketsCount, 0);
  const oEx = await hEx.buyer("oid_b_exit", "buyer.createOrder", { productId: pEx, receiverAddrId: bExAddr, qty: 1 }, hEx.now + 700);
  const payEx = await hEx.internal("webhook.wxpay", { orderId: oEx.order._id, wxTransactionId: "WX_EXIT_1" }, hEx.now + 800);
  await hEx.cron("cron.dispatchTick", {}, hEx.now + 900);
  await hEx.weaver("oid_w_exit", "weaver.respondOffer", { packageId: payEx.packageId, decision: "accept" }, hEx.now + 1000);
  await hEx.weaver("oid_w_exit", "weaver.submitFinishedWork", { packageId: payEx.packageId, photoSlots: { frontOnScaleCard: "f", sidePlumpness: "s" }, imageHashes: ["he1", "he2"], bagStickerCode: "BAG-EXIT-01", sealedPhotoFileId: "seal_exit" }, hEx.now + HOUR_MS);
  const tSignedEx = hEx.now + DAY_MS;
  await hEx.internal("webhook.kuaidi100", { packageId: payEx.packageId, state: "signed", trackingNo: "ZT_EXIT_1" }, tSignedEx);
  assert.equal((await hEx.weaver("oid_w_exit", "weaver.setAcceptingOrders", { acceptingOrders: false, restDays: ["2026-11-30"] }, tSignedEx + 100)).acceptingOrders, false);
  assert.equal((await hEx.weaverErr("oid_w_exit", "weaver.requestExit", {}, tSignedEx + 2 * DAY_MS)).code, ERROR_CODES.VALIDATION_ERROR);
  const tSettleEx = tSignedEx + 8 * DAY_MS;
  await hEx.cron("cron.dailySettleAndReconcile", {}, tSettleEx);
  const expBatch = await hEx.admin("admin.exportBankPayoutCsv", {}, tSettleEx + 100);
  await hEx.admin("admin.confirmBankPayoutPaid", { batchId: expBatch.batchId }, tSettleEx + 200);
  assert.equal((await hEx.weaver("oid_w_exit", "weaver.requestExit", {}, tSettleEx + 300)).refundedFen, 0);
  const funnelEx = await hEx.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(wEx));
  assert.equal(funnelEx?.depositStatus, "abolished"); assert.ok(funnelEx?.exitedAt);
  const reconEx = await reconcileWeaverAccount(hEx.db, wEx);
  assert.equal(reconEx.ok, true); assert.equal(reconEx.snapshot.payableBalanceFen, ZERO_FEN);
  const hCr = createHarness({ now: Date.UTC(2026, 10, 23, 1, 0, 0) });
  await seedAdminModularCatalog(hCr);
  const { userId: wCr } = await onboardWeaver(hCr, { openid: "oid_w_cron", phone: "13800060001", pool: "live", markSynced: true, setBankCard: true });
  await putMany(hCr.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sms", { assignedWeaverId: wCr, status: "offered", dispatchableAt: hCr.now - DAY_MS, updatedAt: hCr.now })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer("offer_pkg_sms_1", "pkg_sms", wCr, { matchTier: "same_region", offeredAt: hCr.now - 52 * MINUTE_MS, expireAt: hCr.now + 8 * MINUTE_MS, yarnAvailabilityConfirmed: false })],
  ]);
  assert.equal((await hCr.cron("cron.fiveMinuteWatchdog")).smsReminders.smsSentCount, 1);
  assert.equal((await hCr.cron("cron.fiveMinuteWatchdog", {}, hCr.now + MINUTE_MS)).smsReminders.smsSentCount, 0);
  assert.equal((await hCr.db.find<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, (n) => n.scene === "offer_10m_reminder")).length, 1);
  await seedDoc(hCr.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_near_due_1", { assignedWeaverId: wCr, queueSeq: 1, dispatchableAt: hCr.now - DAY_MS, dueAt: hCr.now + 20 * HOUR_MS, updatedAt: hCr.now, totalMin: 180, itemsSnapshot: [mkSnap({ qty: 2, materialCostFen: asFen(320), yarnPoolAccrualFen: asFen(400) })] }));
  const doneItems = [];
  for (let i = 0; i < 20; i++) {
    const pid = `pkg_done_${i}`;
    doneItems.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { assignedWeaverId: wCr, status: "settled", reviewMode: "skip", itemsSnapshot: [], dispatchableAt: hCr.now - 10 * DAY_MS, shippedAt: hCr.now - 5 * DAY_MS, updatedAt: hCr.now - 5 * DAY_MS })] as const,
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", pickedUpAt: hCr.now - 5 * DAY_MS, updatedAt: hCr.now - 5 * DAY_MS })] as const,
    );
  }
  await putMany(hCr.db, doneItems);
  await hCr.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(wCr, "TZ-SASA-01", { items: [{ sourceType: "cancelled_order", createdAt: hCr.now - 8 * DAY_MS }], oldestCreatedAt: hCr.now - 8 * DAY_MS }));
  await hCr.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_big_1", { channel: "douyin_online", qty: 100, totalPaidFen: asFen(8_200_000), paidAt: hCr.now - DAY_MS, createdAt: hCr.now - DAY_MS, updatedAt: hCr.now - DAY_MS }));
  await hCr.buyerErr("oid_x", "cron.dailyDueAndStockAlert", {}, { invocationSource: "mp_client" });
  const alert = await hCr.cron("cron.dailyDueAndStockAlert");
  assert.deepEqual(alert.nearDuePackageIds, ["pkg_near_due_1"]); assert.deepEqual(alert.staleStockDocIds, [weaverStockId(wCr, "TZ-SASA-01")]);
  assert.equal(alert.currentMonthSalesFen, 8_200_000); assert.equal(alert.taxAlertTriggered, true);
  const gov = await hCr.cron("cron.weeklyGovernance");
  assert.equal(gov.activeWeaverCount, 1); assert.equal(gov.recent4WeekPackages, 20); assert.equal(gov.avgWeeklyOrdersPerWeaver, 5);
  assert.equal(gov.recommendOpenRecruitment, true); assert.equal(gov.unaccruedInFlightCraftFen, 5600);
  assert.equal((await hCr.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitGate"))?.recommendOpenRecruitment, true);
  const timerMain = createCloudMainHandler({ wxCloud: makeMockWxCloud(new InMemoryDb()), ports: hCr.ports, adminJwtSecret: hCr.secret });
  const tDaily = await timerMain({ Type: "Timer", TriggerName: "dueAndStockAlertDaily9am" });
  assert.equal(tDaily.ok, true); assert.equal((tDaily as any).data.taxAlertThresholdFen, 8_000_000);
  const tWeekly = await timerMain({ Type: "Timer", TriggerName: "weeklyGovernanceMonday9am" });
  assert.equal(tWeekly.ok, true); assert.equal((tWeekly as any).data.activeWeaverCount, 0);
});

test("Phase 1A closers: bank card AES-GCM bind/CSV, 2-stage return station payout, courier loss claim/write-off, and starter kit", async () => {
  const h = createHarness({ now: Date.UTC(2026, 10, 30, 5, 0, 0) });
  const w1 = (await h.weaver("oid_w_bank", "auth.login", { phoneCode: "wx_phone_13688881111" }, { invocationSource: "mp_client" })).user._id as string;
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(w1), () => true, (u) => ({ ...u, weaverNo: "WV-BANK-01", pool: "live", funnelStage: "approved", idCardHash: "sha256_secret" }));
  assert.equal((await h.weaverErr("oid_w_bank", "weaver.saveBankCard", { realName: "林桂兰", bankName: "招行", bankCardNo: "12345" })).code, ERROR_CODES.VALIDATION_ERROR);
  await h.weaverErr("oid_w_bank", "weaver.saveBankCard", { realName: "默认收款人", bankName: "招行", bankCardNo: "6214830012348821" });
  const bound = await h.weaver("oid_w_bank", "weaver.saveBankCard", { realName: "林桂兰", bankName: "招商银行杭州支行", bankCardNo: "6214 8300 1234 8821" });
  assert.equal(bound.bankCardLast4, "8821"); assert.equal(bound.bankCardMasked, "**** **** **** 8821"); assert.equal(bound.verifyLevel, "payee");
  const stored = await h.db.get<UserDoc>(COLLECTIONS.USERS, asUserId(w1));
  assert.ok(stored?.bankCardEncrypted?.startsWith("enc:v1:"));
  assert.equal(decryptBankCard(stored!.bankCardEncrypted!, h.bankKey), "6214830012348821");
  assert.throws(() => decryptBankCard(stored!.bankCardEncrypted!, "wrong-secret-key-at-least-16-chars"), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  const dash = await h.weaver("oid_w_bank", "weaver.dashboard");
  assert.equal(dash.user.bankCardEncrypted, undefined); assert.equal(dash.user.idCardHash, undefined); assert.equal(dash.user.hasBankCard, true);
  await accrueSettledPackage(h.db, { packageId: "pkg_bank_1", weaverId: w1, craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(600), nowUtcMs: h.now });
  const csv = await h.admin("admin.exportBankPayoutCsv");
  assert.ok(csv.csvContent.includes("6214830012348821") && csv.csvContent.includes("林桂兰"));
  assert.equal((await h.db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, csv.batchId))?.items[0]?.bankCard, "**** **** **** 8821");
  const w2 = (await h.weaver("oid_w_ret", "auth.login", { phoneCode: "wx_phone_13688882222" }, { invocationSource: "mp_client" })).user._id as string;
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(w2), () => true, (u) => ({ ...u, weaverNo: "WV-RET-01", pool: "live", funnelStage: "approved" }));
  await h.admin("admin.setConfig", { key: "settlementPolicy", value: { douyinReturnAdvanceBp: 4000 } });
  const snap600 = [mkSnap({ materialCostFen: asFen(500), yarnPoolAccrualFen: asFen(600) })];
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dy_ret_01", { channel: "douyin_online", poolTarget: "live", externalOrderIds: ["DY_RET_01"], assignedWeaverId: w2, status: "signed", reviewMode: "skip", itemsSnapshot: snap600, shippedAt: h.now - 2 * DAY_MS, signedAt: h.now - DAY_MS, settleEligibleAt: h.now + 6 * DAY_MS, version: 5 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_dy_ret_01", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: h.now - 2 * DAY_MS, updatedAt: h.now - DAY_MS })],
  ]);
  const stg1 = await h.admin("admin.recordDouyinReturnAtStation", { packageId: "pkg_dy_ret_01", reason: "退回杭州退货站" });
  assert.equal(stg1.advanceFen, 1120); assert.equal(stg1.remainingBalanceFen, 1680); assert.equal(stg1.yarnAccrualFen, 600);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_dy_ret_01")))?.status, "returned");
  assert.equal((await h.db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, () => true)).length, 0);
  assert.equal((await h.admin("admin.overview", {}, h.now + 100)).returnStationItems.length, 1);
  const stg2 = await h.admin("admin.completeReturnStationResale", { refundId: stg1.refund._id, resaleOrderId: "DY_RESALE_999", resalePriceFen: 5800 }, h.now + 2 * DAY_MS);
  assert.equal(stg2.paidBalanceFen, 1680); assert.equal(stg2.refund.returnStationStatus, "resold");
  assert.equal((await h.adminErr("admin.completeReturnStationResale", { refundId: stg1.refund._id, resaleOrderId: "DUP" }, h.now + 2 * DAY_MS + 1000)).code, ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(w2)))?.payableBalanceFen, 2800);
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyReturnAdvance("pkg_dy_ret_01")));
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyReturnResaleBalance("pkg_dy_ret_01")));
  assert.equal((await reconcileWeaverAccount(h.db, w2)).ok, true);
  const w3 = (await h.weaver("oid_w_loss", "auth.login", { phoneCode: "wx_phone_13688883333" }, { invocationSource: "mp_client" })).user._id as string;
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(w3), () => true, (u) => ({ ...u, weaverNo: "WV-LOSS-01", pool: "live", funnelStage: "approved" }));
  const lossItems = [];
  for (const idx of [1, 2]) {
    const pid = `pkg_dy_loss_0${idx}`;
    lossItems.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "douyin_online", poolTarget: "live", externalOrderIds: [`DY_LOSS_0${idx}`], assignedWeaverId: w3, status: "shipped", reviewMode: "skip", itemsSnapshot: snap600, shippedAt: h.now - DAY_MS })] as const,
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "in_transit", pickedUpAt: h.now - DAY_MS, updatedAt: h.now - DAY_MS })] as const,
    );
  }
  await putMany(h.db, lossItems);
  const ref1 = await h.admin<RefundDoc>("admin.recordPackageLogisticsLoss", { packageId: "pkg_dy_loss_01", buyerRefundFen: 5800 });
  assert.equal(ref1.courierClaimStatus, "pending");
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(w3)))?.payableBalanceFen, 2800);
  assert.equal((await h.admin("admin.recordCourierClaimRecovery", { refundId: ref1._id, claimedFen: 4500, claimRefNo: "ZT_CLAIM_1" }, h.now + DAY_MS)).courierClaimStatus, "claimed");
  const clmLedger = await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyCourierClaim(ref1._id));
  assert.equal(clmLedger?.lines[0]?.accountCode, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH); assert.equal(clmLedger?.lines[1]?.accountCode, LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP);
  assert.equal((await h.adminErr("admin.recordCourierClaimRecovery", { refundId: ref1._id, claimedFen: 4500, claimRefNo: "DUP" }, h.now + DAY_MS + 1000)).code, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);
  const ref2 = await h.admin<RefundDoc>("admin.recordPackageLogisticsLoss", { packageId: "pkg_dy_loss_02", buyerRefundFen: 5800 }, h.now + 100);
  assert.equal((await h.admin("admin.recordCourierClaimRecovery", { refundId: ref2._id, writeOff: true }, h.now + 2 * DAY_MS)).courierClaimStatus, "written_off");
  assert.equal((await reconcileWeaverAccount(h.db, w3)).ok, true);
  const w4 = (await h.weaver("oid_w_kit", "auth.login", { phoneCode: "wx_phone_13688884444" }, { invocationSource: "mp_client" })).user._id as string;
  await h.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(w4, { stage: "pending_contract", sampleInspectResult: "pass", depositStatus: "abolished" }));
  await h.weaver("oid_w_kit", "weaver.signContract", { contractVersion: "v2026.11" }, h.now + 100);
  assert.equal((await h.admin("admin.overview", {}, h.now + 200)).pendingStarterKits[0].userId, w4);
  const shipKit = await h.admin("admin.shipStarterKit", { userId: w4, trackingNo: "ZT_KIT_888999", carrier: "zhongtong", costFen: 2650 }, h.now + 300);
  assert.equal(shipKit.starterKitStatus, "shipped"); assert.equal(shipKit.starterKitCostFen, 2650);
  assert.equal((await h.weaver("oid_w_kit", "weaver.dashboard", {}, h.now + 400)).starterKit.trackingNo, "ZT_KIT_888999");
  assert.equal((await h.weaver("oid_w_kit", "weaver.confirmStarterKitReceived", {}, h.now + 500)).starterKitStatus, "received");
  assert.equal((await h.weaverErr("oid_w_kit", "weaver.confirmStarterKitReceived", {}, h.now + 600)).code, ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.equal((await h.db.find<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, (a) => a.action === "shipStarterKit")).length, 1);
});

test("Doudian plugin: 31-province avoid-4 short codes, sync gate, Lock 1, collision_high_risk, pickup_scheduled vs shipped, reverse scan, multi-anomaly, bills & X-ray card", async () => {
  const vals = Object.values(PROVINCE_SHORT_CODES);
  assert.equal(vals.length, 31); assert.equal(new Set(vals).size, 31);
  for (const [p, c] of [["浙江省", "ZJ"], ["河南省", "HA"], ["陕西省", "SN"]] as const) assert.equal(inferProvinceShortCode(p), c);
  for (const [a, b] of [[103, 103], [104, 105], [139, 139], [140, 150], [399, 399], [400, 500]] as const) assert.equal(nextNonFourShortSeq(a), b);
  assert.equal(formatWeaverShortCode("ZJ", 2026, 104), "ZJ26105"); assert.match(formatWeaverShortCode("ZJ", 2026, 108), WEAVER_SHORT_CODE_RE);
  assert.equal(formatDoudianAddressAlias({ shopId: "D1", weaverNo: "ZJ26108", realName: "王秀英", fallbackCarrierTag: "邮" }), "D1-ZJ26108-王秀英-邮");
  const h = createHarness({ now: Date.UTC(2026, 11, 6, 4, 0, 0) });
  const { user: w1 } = await onboardWeaver(h, { openid: "oid_zj_1", phone: "13811110001", province: "浙江省", city: "杭州市", realName: "王秀英", shippingMode: "auto_pickup" });
  const { user: w2 } = await onboardWeaver(h, { openid: "oid_zj_2", phone: "13811110002", province: "浙江省", city: "宁波市", realName: "李巧云", shippingMode: "auto_pickup", now: h.now + 1000 });
  const { user: wV } = await onboardWeaver(h, { openid: "oid_js_v", phone: "13811110003", province: "江苏省", city: "宿迁市", realName: "陈阿婆", shippingMode: "self_dropoff", now: h.now + 2000 });
  assert.equal(w1.weaverNo, "ZJ26101"); assert.equal(w1.pool, "live"); assert.equal(w1.doudianShopId, "D1"); assert.equal(w1.doudianAddrSyncState, "pending_sync"); assert.equal(w1.doudianAddressAlias, "D1-ZJ26101-王秀英");
  assert.equal(w2.weaverNo, "ZJ26102"); assert.equal(wV.weaverNo, "JS26101"); assert.equal(wV.pool, "mp");
  const h2 = createHarness({ now: Date.UTC(2026, 11, 6, 4, 0, 0) });
  await seedCatalog(h2.db, { now: h2.now });
  await h2.db.put(COLLECTIONS.PATTERNS, mkPattern("pat_papa", "TZ-PAPA-01"));
  await h2.db.put(COLLECTIONS.STYLES, mkStyle("TZ-PAPA-01", { name: "papa挂件", patternId: asPatternId("pat_papa"), standardMin: 120 }));
  const { userId: wg } = await onboardWeaver(h2, { openid: "oid_w_gate", phone: "13922220001", province: "浙江省", city: "嘉兴市", realName: "林织巧", shippingMode: "auto_pickup", creditScore: 130 });
  await patchDoc<UserDoc>(h2.db, COLLECTIONS.USERS, wg, { completedOrderCount: 20, qcTier: "skip" });
  await h2.admin("admin.generateBagStickers", { weaverId: wg, batchId: "B1", codes: ["BAG-G-01", "BAG-G-02"] }, h2.now + 100);
  assert.equal((await h2.admin("admin.liveSafeStockPlan", { horizonDays: 5 }, h2.now + 200))["TZ-SASA-01"].craftCapacity, 0);
  await h2.admin("admin.commitDouyinCsv", { confirmZeroRefundsToday: true, dispatchableAtMs: h2.now + 300, orderRows: [mkDyRow("6931000000000000101", { province: "广东省", city: "深圳市", maskedName: "白*", maskedPhone: "138****1001" }), mkDyRow("6931000000000000102", { skuCode: "TZ-PAPA-01", province: "广东省", city: "深圳市", maskedName: "白*", maskedPhone: "138****1002" })] }, h2.now + 300);
  await h2.cron("cron.dispatchTick", {}, h2.now + 400);
  assert.ok((await h2.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true)).every((p) => p.status === "waiting_dispatch"));
  assert.equal((await h2.admin("admin.syncWeaverDoudianAddress", { userId: wg, state: "synced" }, h2.now + 500)).doudianAddrSyncState, "synced");
  assert.ok((await h2.admin("admin.liveSafeStockPlan", { horizonDays: 5 }, h2.now + 550))["TZ-SASA-01"].craftCapacity > 0);
  await h2.cron("cron.dispatchTick", {}, h2.now + 600);
  const pkgs = await h2.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  assert.equal(pkgs.length, 2);
  assert.equal((await h2.adminErr("admin.syncWeaverDoudianAddress", { userId: wg, state: "cold_evicted" }, h2.now + 650)).code, ERROR_CODES.INVALID_STATE_TRANSITION);
  for (let i = 0; i < pkgs.length; i++) {
    await h2.weaver("oid_w_gate", "weaver.respondOffer", { packageId: pkgs[i]!._id, decision: "accept" }, h2.now + 700 + i * 10);
    assert.equal((await h2.weaver("oid_w_gate", "weaver.submitFinishedWork", { packageId: pkgs[i]!._id, photoSlots: { frontOnScaleCard: `f_${i}`, sidePlumpness: `s_${i}` }, imageHashes: [`hf_${i}`, `hs_${i}`], bagStickerCode: `BAG-G-0${i + 1}`, sealedPhotoFileId: `seal_${i}` }, h2.now + 800 + i * 10)).nextStatus, "ready_to_ship");
  }
  const group = (await h2.admin("admin.listDoudianDispatchQueue", {}, h2.now + 900)).groups[0];
  assert.equal(group.weaverNo, "ZJ26101"); assert.equal(group.packageCount, 2); assert.equal(group.riskLevel, "collision_high_risk");
  assert.ok(group.commaOrderIds.includes("6931000000000000101") && group.commaOrderIds.includes("6931000000000000102"));
  const pkg101 = pkgs.find((p) => p.externalOrderIds.includes("6931000000000000101"))!, pkg102 = pkgs.find((p) => p.externalOrderIds.includes("6931000000000000102"))!;
  const sched = await h2.admin("admin.importDouyinLogistics", { rows: [{ externalOrderId: "6931000000000000101", trackingNo: "JT2221925614293", carrierCode: "jtexpress" }] }, h2.now + 1000);
  assert.equal(sched.pickupScheduledUpdated, 1); assert.equal(sched.shippedUpdated, 0);
  assert.equal((await h2.weaverErr("oid_w_gate", "weaver.reportTrackingNo", { packageId: pkg101._id, trackingNo: "JT_WRONG_999" }, h2.now + 1050)).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h2.weaverErr("oid_w_gate", "weaver.reportTrackingNo", { packageId: pkg102._id, trackingNo: "770359917742954", carrierCode: "shentong" }, h2.now + 1055)).code, ERROR_CODES.INVALID_STATE_TRANSITION);
  const sched2 = await h2.admin("admin.importDouyinLogistics", { rows: [{ externalOrderId: "6931000000000000102", trackingNo: "770359917742954", carrierCode: "shentong" }] }, h2.now + 1058);
  assert.equal(sched2.pickupScheduledUpdated, 1);
  assert.equal((await h2.weaver("oid_w_gate", "weaver.reportTrackingNo", { packageId: pkg102._id, trackingNo: "770359917742954", carrierCode: "shentong" }, h2.now + 1060)).shipment.status, "pickup_scheduled");
  const tPick = h2.now + 2 * HOUR_MS;
  const pick = await h2.admin("admin.importDouyinLogistics", { rows: [{ externalOrderId: "6931000000000000101", trackingNo: "JT2221925614293", carrierCode: "jtexpress", pickedUpAtMs: tPick, anomalyTypes: ["即将发运超时"] }, { externalOrderId: "6931000000000000101", trackingNo: "JT2221925614293", carrierCode: "jtexpress", pickedUpAtMs: tPick, anomalyTypes: ["即将揽收超时"] }, { externalOrderId: "6931000000000000102", trackingNo: "770359917742954", carrierCode: "shentong", pickedUpAtMs: tPick }] }, tPick);
  assert.equal(pick.shippedUpdated, 2); assert.equal(pick.mergedDuplicatesCount, 1);
  assert.deepEqual((await h2.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg101._id)))?.anomalyTypes, ["即将发运超时", "即将揽收超时"]);
  assert.equal((await h2.admin("admin.reconcileDouyinShippingBills", { bills: [{ trackingNo: "JT2221925614293", totalCostFen: 350, billKey: "JT2221925614293|id:b1" }, { trackingNo: "JT2221925614293", totalCostFen: 43, billKey: "JT2221925614293|id:b2" }] }, tPick + DAY_MS)).updatedCount, 1);
  assert.equal((await h2.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg101._id)))?.shippingCostFen, 393);
  const card = await h2.admin("admin.lookupOrderFulfillmentCard", { externalOrderId: "6931000000000000101" }, tPick + DAY_MS);
  assert.equal(card.found, true); assert.equal(card.weaverNo, "ZJ26101"); assert.equal(card.isMakingOrPast, true); assert.equal(card.trackingNo, "JT2221925614293"); assert.deepEqual(card.anomalyTypes, ["即将发运超时", "即将揽收超时"]);
  const batchCards = await h2.admin<{ cards: Record<string, { found: boolean; weaverNo?: string; isMakingOrPast?: boolean }> }>("admin.batchLookupOrderFulfillmentCards", { externalOrderIds: ["6931000000000000101", "6931000000000000101", "6999999999999999999"] }, tPick + DAY_MS);
  assert.equal(batchCards.cards["6931000000000000101"]?.found, true); assert.equal(batchCards.cards["6931000000000000101"]?.weaverNo, "ZJ26101"); assert.equal(batchCards.cards["6931000000000000101"]?.isMakingOrPast, true); assert.equal(batchCards.cards["6999999999999999999"]?.found, false);
  await h2.weaver("oid_w_gate", "weaver.saveAddress", { contactName: "林织巧", contactPhone: "13922220001", province: "浙江省", city: "嘉兴市", district: "南湖区", detail: "搬家新址 99 号", isDefault: true }, tPick + DAY_MS + 100);
  assert.equal((await h2.db.get<UserDoc>(COLLECTIONS.USERS, wg))?.doudianAddrSyncState, "dirty_addr_changed");
  assert.equal((await h2.admin("admin.syncWeaverDoudianAddress", { userId: wg, state: "cold_evicted" }, tPick + DAY_MS + 200)).doudianAddrSyncState, "cold_evicted");
});

test("Bulk-preload logistics no-op skips redundant db.transaction on unchanged signed shipments while still recording newly arriving anomalies", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 9, 2, 0, 0) });
  await seedAdminModularCatalog(h);
  const { userId: wId } = await onboardWeaver(h, { openid: "oid_w_log_noop", phone: "13800990001", pool: "live", markSynced: true, creditScore: 130, setBankCard: true });
  await patchDoc<UserDoc>(h.db, COLLECTIONS.USERS, wId, { completedOrderCount: 20, qcTier: "skip" });
  await h.admin("admin.generateBagStickers", { weaverId: wId, batchId: "BNOOP", codes: ["BAG-NOOP-01"] });
  const extId = "6945000000000000881";
  await h.admin("admin.commitDouyinCsv", { confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 100, orderRows: [mkDyRow(extId, { maskedName: "沈*", maskedPhone: "138****8881" })] }, h.now + 100);
  await h.cron("cron.dispatchTick", {}, h.now + 200);
  const pkg = (await h.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true))[0]!;
  await h.weaver("oid_w_log_noop", "weaver.respondOffer", { packageId: pkg._id, decision: "accept" }, h.now + 500);
  const tSeal = h.now + HOUR_MS;
  await h.weaver("oid_w_log_noop", "weaver.submitFinishedWork", { packageId: pkg._id, photoSlots: { frontOnScaleCard: "f_noop", sidePlumpness: "s_noop" }, imageHashes: ["h_noop_1", "h_noop_2"], bagStickerCode: "BAG-NOOP-01", sealedPhotoFileId: "seal_noop" }, tSeal);
  const tPick = tSeal + 30 * MINUTE_MS, tSign = tPick + 2 * DAY_MS, baseRow = { externalOrderId: extId, trackingNo: "YT998800112233", carrierCode: "yuantong", pickedUpAtMs: tPick, signedAtMs: tSign };
  const firstRes = await importDouyinLogisticsCsv(h.db, { rows: [baseRow], nowUtcMs: tSign });
  assert.equal(firstRes.shippedUpdated, 1); assert.equal(firstRes.signedUpdated, 1);
  const shipBefore = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  assert.equal(shipBefore?.status, "signed");
  const ver0 = shipBefore!.version;
  let txCount = 0;
  const origTx = h.db.transaction.bind(h.db);
  h.db.transaction = (async <T>(fn: Parameters<typeof origTx>[0]): Promise<T> => { txCount++; return origTx(fn) as Promise<T>; }) as typeof h.db.transaction;
  try {
    const noopRes = await importDouyinLogisticsCsv(h.db, { rows: [baseRow], nowUtcMs: tSign + HOUR_MS });
    assert.equal(txCount, 0); assert.equal(noopRes.pickupScheduledUpdated, 0); assert.equal(noopRes.shippedUpdated, 0); assert.equal(noopRes.signedUpdated, 0); assert.deepEqual(noopRes.notFoundIds, []);
    assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)))?.version, ver0);
    const anomalyRes = await importDouyinLogisticsCsv(h.db, { rows: [{ ...baseRow, anomalyTypes: ["疑难件"] }], nowUtcMs: tSign + 2 * HOUR_MS });
    assert.equal(txCount, 1); assert.deepEqual(anomalyRes.notFoundIds, []);
    const shipAfter = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
    assert.deepEqual(shipAfter?.anomalyTypes, ["疑难件"]); assert.equal(shipAfter?.version, ver0 + 1);
    txCount = 0;
    await importDouyinLogisticsCsv(h.db, { rows: [{ ...baseRow, anomalyTypes: ["疑难件"] }], nowUtcMs: tSign + 3 * HOUR_MS });
    assert.equal(txCount, 0);
  } finally { h.db.transaction = origTx; }
});

test("buyer.createOrder deduplicates server-side retries by idempotencyKey without double-locking stock", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });
  await h.admin("admin.upsertWeaverProfile", { userId: "usr_w_idem_01", phone: "13800009911", realName: "幂等织女", weaverNo: "ZJ26991", pool: "mp", acceptingOrders: true, sendAddress: { province: "浙江省", city: "嘉兴市", district: "南湖区", detail: "测试路 1 号" }, stockBySku: { "TZ-SASA-01": 1 } });
  await h.admin("admin.upsertProduct", { _id: "prod_sasa_idem", skuCode: "TZ-SASA-01", saleType: "ready_stock", title: "现货幂等款", priceFen: 5800, buyerShipFeeFen: 0, isOnSale: true });
  const { addrId } = await seedBuyerWithAddr(h, "oid_b_idem", "13900009922");
  const ord1 = await h.buyer("oid_b_idem", "buyer.createOrder", { productId: "prod_sasa_idem", receiverAddrId: addrId, qty: 1, idempotencyKey: "idem_key_double_tap_01" }, h.now + 100);
  const ord2 = await h.buyer("oid_b_idem", "buyer.createOrder", { productId: "prod_sasa_idem", receiverAddrId: addrId, qty: 1, idempotencyKey: "idem_key_double_tap_01" }, h.now + 200);
  assert.equal(ord2.order._id, ord1.order._id); assert.equal(ord2.payment._id, ord1.payment._id); assert.equal(ord2.payment.outTradeNo, ord1.payment.outTradeNo);
});

test("buyer.createOrder converts exhausted DATABASE_TRANSACTION_CONFLICT into friendly INSUFFICIENT_STOCK when stock hits 0", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });
  await h.admin("admin.upsertWeaverProfile", { userId: "usr_w_flash_01", phone: "13800009933", realName: "秒杀织女", weaverNo: "ZJ26992", pool: "mp", acceptingOrders: true, sendAddress: { province: "浙江省", city: "嘉兴市", district: "南湖区", detail: "测试路 2 号" }, stockBySku: { "TZ-SASA-01": 1 } });
  await h.admin("admin.upsertProduct", { _id: "prod_sasa_flash", skuCode: "TZ-SASA-01", saleType: "ready_stock", title: "现货秒杀款", priceFen: 5800, buyerShipFeeFen: 0, isOnSale: true });
  const { addrId } = await seedBuyerWithAddr(h, "oid_b_flash", "13900009944");
  const stockId = weaverStockId("usr_w_flash_01", "TZ-SASA-01"), origTx = h.db.transaction.bind(h.db);
  h.db.transaction = (async () => {
    await h.db.seedBatch(async () => {
      await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_flash_winner", { skuCode: "TZ-SASA-01", qty: 1, status: "unpaid", reservedStockDocId: stockId, createdAt: h.now, updatedAt: h.now }));
      await origTx((tx) => reserveReadyStock(tx, { weaverId: asUserId("usr_w_flash_01"), skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_flash_winner"), qty: 1, nowUtcMs: h.now }));
    });
    throw Object.assign(new Error("DATABASE_TRANSACTION_CONFLICT"), { code: "DATABASE_TRANSACTION_CONFLICT" });
  }) as typeof h.db.transaction;
  try { assert.equal((await h.buyerErr("oid_b_flash", "buyer.createOrder", { productId: "prod_sasa_flash", receiverAddrId: addrId, qty: 1, idempotencyKey: "flash_conflict_01" }, h.now + 100)).code, ERROR_CODES.INSUFFICIENT_STOCK); }
  finally { h.db.transaction = origTx; }
});

test("A-P0-5: 40-col Order CSV with 售后状态+售后原因 classifies as orders, banner/summary rows skip with 0 warnings, and bare 商家已拒绝 stays active", () => {
  assert.equal(detectDouyinCsvKind(["主订单编号", "子订单编号", "选购商品", "商品规格", "商品数量", "商品ID", "商家编码", "商品单价", "订单应付金额", "运费", "优惠总金额", "平台优惠", "商家优惠", "主播优惠", "商家改价", "支付优惠", "红包抵扣", "支付方式", "手续费", "收件人", "收件人手机号", "省", "市", "区", "街道", "详细地址", "是否修改过地址", "买家留言", "订单提交时间", "旗帜颜色", "商家备注", "订单完成时间", "支付完成时间", "APP渠道", "流量来源", "订单状态", "承诺发货时间", "订单类型", "鲁班落地页ID", "达人ID", "售后状态", "售后原因", "售后类型", "商品实付金额"]), "orders");
  assert.equal(detectDouyinCsvKind(["售后单号", "子订单编号", "商家编码", "商品数量", "商品实付金额", "售后状态", "售后原因"]), "refunds");
  assert.equal(detectDouyinCsvKind(["子订单编号", "售后状态", "售后原因"]), "refunds");
  const parsedOrders = parseDouyinCsvText(["抖音电商订单导出报表（2026-12-10）", "导出时间：2026-12-10 10:00:00,店铺：无限天真", "主订单编号,子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,售后状态,售后原因,售后类型", "6951000000000000100,6951000000000000101,TZ-SASA-01,2,116.00,浙江省,杭州市,林*,138****1234,,,", "合计,,,2,116.00,,,,,,,"].join("\r\n"), "orders_40col.csv");
  assert.equal(parsedOrders.kind, "orders"); assert.equal(parsedOrders.rowCount, 1); assert.deepEqual(parsedOrders.warnings, []);
  assert.equal(parsedOrders.orderRows?.[0]?.externalOrderId, "6951000000000000101"); assert.equal(parsedOrders.orderRows?.[0]?.paidFen, 11600);
  const parsedRefunds = parseDouyinCsvText(["抖店售后单明细表", "售后单号,子订单编号,售后状态,售后原因", "AS001,6951000000000000201,商家已拒绝,买错了", "AS002,6951000000000000202,已拒绝,不想要了", "AS003,6951000000000000203,售后关闭,拍错", "AS004,6951000000000000204,已撤销,买家取消", "AS005,6951000000000000205,商家已拒绝，售后关闭,超时关闭", "总计：,,,"].join("\r\n"), "refunds.csv");
  assert.equal(parsedRefunds.kind, "refunds"); assert.deepEqual(parsedRefunds.warnings, []); assert.equal(parsedRefunds.rowCount, 2);
  assert.deepEqual(parsedRefunds.refundRows?.map((r) => ({ id: r.externalOrderId, status: r.refundStatus, stage: r.stage })), [{ id: "6951000000000000201", status: "refunding", stage: "pending_review" }, { id: "6951000000000000202", status: "refunding", stage: "pending_review" }]);
  assert.deepEqual(parsedRefunds.closedRefundExternalIds, ["6951000000000000203", "6951000000000000204", "6951000000000000205"]);
  const parsedLog = parseDouyinCsvText(["包裹中心导出明细", "运单号,子订单编号,物流商,揽件时间,签收时间", "YT8811223344,6951000000000000301,圆通速递,2026-12-09 10:00:00,2026-12-10 15:00:00", "小计:,1,,,"].join("\r\n"), "parcels.csv");
  assert.equal(parsedLog.kind, "logistics"); assert.equal(parsedLog.rowCount, 1); assert.deepEqual(parsedLog.warnings, []);
  const parsedBills = parseDouyinCsvText(["抖店在线寄件账单导出", "运单号,结算金额(元),账单编号,费用项,计费时间", "JT2221925614293,-3.50,BILL_REV_1,取消退费,2026-12-09 10:05:00", "JT2221925614293,3.50,BILL_PRE_1,配送费（预扣）,2026-12-09 10:00:00", ",汇总,0.00,,"].join("\r\n"), "bills.csv");
  assert.equal(parsedBills.kind, "shipping_bills"); assert.equal(parsedBills.rowCount, 2); assert.deepEqual(parsedBills.warnings, []); assert.deepEqual(parsedBills.shippingBillRows?.map((r) => r.totalCostFen), [-350, 350]);
});

test("A-P1-3: reconcileDouyinShippingBills handles newest-first [-350, +350] net 0 and skips orphan -350 reversal without aborting valid rows", async () => {
  const db = new InMemoryDb(), now = Date.UTC(2026, 11, 10, 2, 0, 0);
  for (const [id, trk] of [["pkg_nf_pair", "TRK_NF_PAIR"], ["pkg_orphan", "TRK_ORPHAN_REV"], ["pkg_valid", "TRK_VALID_350"], ["pkg_corrupt", "TRK_CORRUPT"]] as const) {
    await putMany(db, [
      [COLLECTIONS.ORDERS, mkOrder(`ord_${id}`)],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(id, { orderIds: [`ord_${id}`], status: "shipped", assignedWeaverId: "usr_w1" })],
      [COLLECTIONS.SHIPMENTS, mkShipment(id, { fulfillMode: "douyin_online", status: "in_transit", trackingNo: trk })],
    ]);
  }
  const res = await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_NF_PAIR", totalCostFen: -350, billKey: "TRK_NF_PAIR|id:rev1" }, { trackingNo: "TRK_NF_PAIR", totalCostFen: 350, billKey: "TRK_NF_PAIR|id:pre1" }, { trackingNo: "TRK_ORPHAN_REV", totalCostFen: -350, billKey: "TRK_ORPHAN_REV|id:rev_only" }, { trackingNo: "TRK_VALID_350", totalCostFen: 350, billKey: "TRK_VALID_350|id:pre_valid" }], nowUtcMs: now });
  assert.equal(res.updatedCount, 2); assert.equal(res.skippedReversalCount, 1); assert.deepEqual(res.skippedOrphanReversalTrackingNos, ["TRK_ORPHAN_REV"]); assert.deepEqual(res.notFoundTrackingNos, []);
  const shipPair = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_nf_pair"));
  assert.equal(shipPair?.shippingCostFen, 0); assert.deepEqual(shipPair?.reconciledBillKeys, ["TRK_NF_PAIR|id:rev1", "TRK_NF_PAIR|id:pre1"]);
  const shipOrphan = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_orphan"));
  assert.equal(shipOrphan?.shippingCostFen, undefined); assert.equal(shipOrphan?.reconciledBillKeys, undefined);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_valid")))?.shippingCostFen, 350);
  await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_CORRUPT", totalCostFen: 350, billKey: "TRK_CORRUPT|id:pre" }], nowUtcMs: now + 1000 });
  await assert.rejects(() => reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_CORRUPT", totalCostFen: -500, billKey: "TRK_CORRUPT|id:bad_neg" }], nowUtcMs: now + 2000 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
});

test("BP16-01 (#374): reverse-order resale conflict classification, manual atomic rebind (zero ledger reversal), release recovery, legacy fallback, and TOCTOU guard", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 15, 2, 0, 0) });
  await seedCatalog(h.db, { now: h.now, products: true });
  await h.db.insert(COLLECTIONS.STYLES, mkStyle("TZ-PAPA-01", { name: "天真宝宝·小帕帕" }));
  const { userId: wId } = await onboardWeaver(h, { openid: "oid_w_374", phone: "13800037401", weaverNo: "ZJ26375", pool: "live", markSynced: true, setBankCard: true });

  const seedReturnedPkg = async (pkgId: string, origExtId: string, ts: number) => {
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, mkOrder(`ord_${pkgId}`, { channel: "douyin_online", externalOrderId: origExtId, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: asFen(5800), status: "fulfilled", paidAt: ts, createdAt: ts, updatedAt: ts })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, { channel: "douyin_online", poolTarget: "live", orderIds: [`ord_${pkgId}`], externalOrderIds: [origExtId], assignedWeaverId: wId, status: "signed", shippedAt: ts - DAY_MS, signedAt: ts, settleEligibleAt: ts + 7 * DAY_MS })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "douyin_online", status: "signed", trackingNo: `ZT_${pkgId}`, pickedUpAt: ts - DAY_MS, updatedAt: ts })],
    ]);
    return h.admin("admin.recordDouyinReturnAtStation", { packageId: pkgId, reason: "7天退货到站" }, ts + HOUR_MS);
  };

  const retSku = await seedReturnedPkg("pkg_374_sku", "DY_ORIG_374_SKU", h.now);
  const retQty = await seedReturnedPkg("pkg_374_qty", "DY_ORIG_374_QTY", h.now + 100);
  const retOk = await seedReturnedPkg("pkg_374_ok", "DY_ORIG_374_OK", h.now + 200);
  const retLeg = await seedReturnedPkg("pkg_374_leg", "DY_ORIG_374_LEG", h.now + 300);

  const resoldSku = await h.admin("admin.completeReturnStationResale", { refundId: retSku.refund._id, resaleOrderId: "DY_374_WRONG_SKU", resalePriceFen: 5800 }, h.now + DAY_MS);
  await h.admin("admin.completeReturnStationResale", { refundId: retQty.refund._id, resaleOrderId: "DY_374_WRONG_QTY", resalePriceFen: 5800 }, h.now + DAY_MS + 100);
  await h.admin("admin.completeReturnStationResale", { refundId: retOk.refund._id, resaleOrderId: "DY_374_MATCH_OK", resalePriceFen: 5800 }, h.now + DAY_MS + 200);

  const idxWrongSku = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_374_WRONG_SKU"));
  assert.equal(idxWrongSku?.resaleExpectedSkuCode, "TZ-SASA-01");
  assert.equal(idxWrongSku?.resaleExpectedQty, 1);

  await putMany(h.db, [
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_374_LEGACY_MISMATCH"), orderId: retLeg.refund.orderId, packageId: retLeg.refund.packageId, returnStationResale: true, resaleRefundId: retLeg.refund._id, createdAt: h.now + DAY_MS }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_374_ambig", { channel: "douyin_online", poolTarget: "live", orderIds: ["ord_374_ambig"], externalOrderIds: ["DY_374_AMBIG"], status: "confirming" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_374_AMBIG"), orderId: asOrderId("ord_374_ambig"), packageId: asPackageId("pkg_374_ambig"), returnStationResale: true, createdAt: h.now + DAY_MS }],
  ]);

  const batchRows = [
    mkDyRow("DY_374_HEALTHY", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3740" }),
    mkDyRow("DY_374_MATCH_OK", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3741" }),
    mkDyRow("DY_374_WRONG_SKU", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3742" }),
    mkDyRow("DY_374_WRONG_QTY", { skuCode: "TZ-SASA-01", qty: 2, paidFen: 11600, maskedPhone: "138****3743" }),
    mkDyRow("DY_374_LEGACY_MISMATCH", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3744" }),
    mkDyRow("DY_374_AMBIG", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3745" }),
  ];

  const prev = await h.admin("admin.previewDouyinCsv", { orderRows: batchRows, confirmZeroRefundsToday: true }, h.now + 2 * DAY_MS);
  assert.equal(prev.valid, true);
  assert.equal(prev.newOrderCount, 1);
  assert.deepEqual((prev.skippedOrderErrors ?? []).map((e: { externalOrderId: string }) => e.externalOrderId), ["DY_374_AMBIG"]);
  assert.deepEqual((prev.resaleConflictErrors ?? []).map((e: { externalOrderId: string }) => e.externalOrderId).sort(), ["DY_374_LEGACY_MISMATCH", "DY_374_WRONG_QTY", "DY_374_WRONG_SKU"]);
  assert.equal((await listOpenDeadLetters(h.db)).length, 0, "preview must be read-only and never write DLQ");
  assert.equal(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_DY_374_WRONG_SKU")), null, "preview must not create tickets");

  const comm = await h.admin("admin.commitDouyinCsv", { orderRows: batchRows, confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + 2 * DAY_MS + 1000);
  assert.equal(comm.createdPackages, 1, "healthy order must commit without being blocked by resale conflicts");
  assert.deepEqual((comm.skippedOrderErrors ?? []).map((e: { externalOrderId: string }) => e.externalOrderId), ["DY_374_AMBIG"]);
  assert.deepEqual((comm.resaleConflictErrors ?? []).map((e: { externalOrderId: string }) => e.externalOrderId).sort(), ["DY_374_LEGACY_MISMATCH", "DY_374_WRONG_QTY", "DY_374_WRONG_SKU"]);

  const openDlqs = await listOpenDeadLetters(h.db);
  const mismatchDlqTargets = openDlqs.filter((d) => d.operation === "douyin_resale_mismatch").map((d) => d.targetId).sort();
  assert.deepEqual(mismatchDlqTargets, ["DY_374_LEGACY_MISMATCH", "DY_374_WRONG_QTY", "DY_374_WRONG_SKU"]);
  for (const cid of ["DY_374_WRONG_SKU", "DY_374_WRONG_QTY", "DY_374_LEGACY_MISMATCH"] as const) {
    const tkt = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_dy_resale_mismatch_${cid}`));
    assert.equal(tkt?.status, "open", `mismatch ticket must be opened for ${cid}`);
    assert.equal(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_dy_poison_sku_${cid}`)), null, `mismatch ${cid} must not emit poison SKU ticket`);
  }
  assert.equal((await h.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("DY_374_WRONG_SKU"))).length, 0);

  const ledgerCountBefore = (await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length;
  const accBefore = (await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))!;

  assert.equal((await h.adminErr("admin.completeReturnStationResale", { refundId: retSku.refund._id, resaleOrderId: "DY_374_REAL_RESALE" }, h.now + 2 * DAY_MS + 2000)).code, ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.equal((await h.adminErr("admin.completeReturnStationResale", { refundId: retSku.refund._id, resaleOrderId: "DY_374_REAL_RESALE", correctFromResaleOrderId: "DY_374_NOT_BOUND" }, h.now + 2 * DAY_MS + 2100)).code, ERROR_CODES.CAS_CONFLICT);
  assert.equal((await h.adminErr("admin.completeReturnStationResale", { refundId: retSku.refund._id, resaleOrderId: "DY_374_WRONG_QTY", correctFromResaleOrderId: "DY_374_WRONG_SKU" }, h.now + 2 * DAY_MS + 2200)).code, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);

  await h.admin("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_374_PRE_BAD_SKU", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3746" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 4 * DAY_MS }, h.now + 2 * DAY_MS + 2300);
  assert.equal((await h.adminErr("admin.completeReturnStationResale", { refundId: retSku.refund._id, resaleOrderId: "DY_374_PRE_BAD_SKU", correctFromResaleOrderId: "DY_374_WRONG_SKU" }, h.now + 2 * DAY_MS + 2400)).code, ERROR_CODES.VALIDATION_ERROR);
  assert.ok(await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_374_WRONG_SKU")), "failed rebind must roll back and keep old index");

  const fixed1 = await h.admin("admin.completeReturnStationResale", {
    refundId: retSku.refund._id,
    resaleOrderId: "DY_374_REAL_RESALE",
    correctFromResaleOrderId: "DY_374_WRONG_SKU",
    reason: "人工核对录错单号，改绑真实重售单",
  }, h.now + 2 * DAY_MS + 3000);
  assert.equal(fixed1.paidBalanceFen, 0);
  assert.equal(fixed1.correctedFromResaleOrderId, "DY_374_WRONG_SKU");
  assert.equal(fixed1.idempotent, false);
  assert.equal(fixed1.refund.resaleOrderId, "DY_374_REAL_RESALE");
  assert.equal(fixed1.refund.resoldAt, resoldSku.refund.resoldAt, "correction must preserve original resoldAt");
  assert.equal(await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_374_WRONG_SKU")), null, "wrong resale order index must be removed");
  const newIdx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_374_REAL_RESALE"));
  assert.equal(newIdx?.indexPurpose, "resale_dedup");
  assert.equal(newIdx?.resaleRefundId, retSku.refund._id);
  assert.equal(newIdx?.resaleExpectedSkuCode, "TZ-SASA-01");
  assert.equal(newIdx?.resaleExpectedQty, 1);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_DY_374_WRONG_SKU")))?.status, "resolved");
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, ledgerCountBefore, "correction must not write any ledger entry");
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wId)))?.payableBalanceFen, accBefore.payableBalanceFen);
  assert.equal((await reconcileWeaverAccount(h.db, wId)).ok, true);

  const fixedReplay = await h.admin("admin.completeReturnStationResale", {
    refundId: retSku.refund._id,
    resaleOrderId: "DY_374_REAL_RESALE",
    correctFromResaleOrderId: "DY_374_WRONG_SKU",
    reason: "幂等重试",
  }, h.now + 2 * DAY_MS + 3500);
  assert.equal(fixedReplay.paidBalanceFen, 0);
  assert.equal(fixedReplay.correctedFromResaleOrderId, "DY_374_WRONG_SKU");
  assert.equal(fixedReplay.idempotent, true);
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, ledgerCountBefore);

  const recoveryRows = [
    mkDyRow("DY_374_WRONG_SKU", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3742" }),
    mkDyRow("DY_374_REAL_RESALE", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3747" }),
  ];
  const prevRec = await h.admin("admin.previewDouyinCsv", { orderRows: recoveryRows, confirmZeroRefundsToday: true }, h.now + 2 * DAY_MS + 4000);
  assert.equal(prevRec.newOrderCount, 1);
  assert.deepEqual(prevRec.resaleConflictErrors, []);
  assert.deepEqual(prevRec.skippedOrderErrors, []);

  const commRec1 = await h.admin("admin.commitDouyinCsv", { orderRows: recoveryRows, confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 4 * DAY_MS }, h.now + 2 * DAY_MS + 4100);
  assert.equal(commRec1.createdPackages, 1, "released wrong order must create a normal fulfillment package");
  assert.deepEqual(commRec1.resaleConflictErrors, []);
  assert.deepEqual(commRec1.skippedOrderErrors, []);
  const recoveredIdx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_374_WRONG_SKU"));
  assert.equal(recoveredIdx?.indexPurpose, "fulfillment");
  assert.equal((await h.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("DY_374_REAL_RESALE"))).length, 0);

  const commRec2 = await h.admin("admin.commitDouyinCsv", { orderRows: recoveryRows, confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 4 * DAY_MS }, h.now + 2 * DAY_MS + 4200);
  assert.equal(commRec2.createdPackages, 0);
  assert.deepEqual(commRec2.resaleConflictErrors, []);
  assert.deepEqual(commRec2.skippedOrderErrors, []);

  await h.admin("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_374_PRE_GOOD", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3748" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 4 * DAY_MS }, h.now + 2 * DAY_MS + 4500);
  const preGoodIdx = (await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_374_PRE_GOOD")))!;
  const fixedQty = await h.admin("admin.completeReturnStationResale", {
    refundId: retQty.refund._id,
    resaleOrderId: "DY_374_PRE_GOOD",
    correctFromResaleOrderId: "DY_374_WRONG_QTY",
  }, h.now + 2 * DAY_MS + 5000);
  assert.equal(fixedQty.paidBalanceFen, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, preGoodIdx.packageId))?.status, "cancelled_full");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, preGoodIdx.orderId))?.status, "fulfilled");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_DY_374_WRONG_QTY")))?.status, "resolved");

  await h.db.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", "DY_374_MATCH_OK"),
    orderId: retOk.refund.orderId,
    packageId: retOk.refund.packageId,
    indexPurpose: "fulfillment",
    createdAt: h.now + DAY_MS,
  });
  assert.equal((await h.adminErr("admin.completeReturnStationResale", {
    refundId: retOk.refund._id,
    resaleOrderId: "DY_374_NEW_OK",
    correctFromResaleOrderId: "DY_374_MATCH_OK",
  }, h.now + 2 * DAY_MS + 5500)).code, ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.equal((await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_374_MATCH_OK")))?.indexPurpose, "fulfillment");

  const retRace = await seedReturnedPkg("pkg_374_race", "DY_ORIG_374_RACE", h.now + 400);
  let injected = false;
  const racyDb = Object.create(h.db) as typeof h.db;
  racyDb.transaction = (async <T>(fn: Parameters<typeof h.db.transaction<T>>[0]) => {
    if (!injected) {
      injected = true;
      await completeReturnStationResale(h.db, { refundId: retRace.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_374_RACE_MISMATCH", resalePriceFen: 5800, nowUtcMs: h.now + 2 * DAY_MS + 6000 });
    }
    return h.db.transaction(fn) as Promise<T>;
  }) as typeof h.db.transaction;
  const raceComm = await commitDouyinImport(racyDb, {
    orderRows: [mkDyRow("DY_374_RACE_MISMATCH", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3749" })],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: h.now + 4 * DAY_MS,
    nowUtcMs: h.now + 2 * DAY_MS + 6100,
  });
  assert.equal(injected, true);
  assert.equal(raceComm.createdPackages, 0);
  assert.deepEqual((raceComm.resaleConflictErrors ?? []).map((e) => e.externalOrderId), ["DY_374_RACE_MISMATCH"]);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_DY_374_RACE_MISMATCH")))?.status, "open");
});

test("BP16-01 (#374) adversarial regressions: blank correctFrom, replay guard, ticket reopen, sales conservation, parent resale conflict, DLQ hash, and mid-commit release", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 16, 2, 0, 0) });
  await seedCatalog(h.db, { now: h.now, products: true });
  await h.db.insert(COLLECTIONS.STYLES, mkStyle("TZ-PAPA-01", { name: "天真宝宝·小帕帕" }));
  const { userId: wId } = await onboardWeaver(h, { openid: "oid_w_374_adv", phone: "13800037501", weaverNo: "ZJ26376", pool: "live", markSynced: true, setBankCard: true });

  const seedRet = async (pkgId: string, origExt: string, ts: number) => {
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, mkOrder(`ord_${pkgId}`, { channel: "douyin_online", externalOrderId: origExt, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: asFen(5800), status: "fulfilled", paidAt: ts - 2 * DAY_MS, createdAt: ts - 2 * DAY_MS, updatedAt: ts - 2 * DAY_MS })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, { channel: "douyin_online", poolTarget: "live", orderIds: [`ord_${pkgId}`], externalOrderIds: [origExt], assignedWeaverId: wId, status: "signed", shippedAt: ts - DAY_MS, signedAt: ts, settleEligibleAt: ts + 7 * DAY_MS })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "douyin_online", status: "signed", trackingNo: `ZT_${pkgId}`, pickedUpAt: ts - DAY_MS, updatedAt: ts })],
    ]);
    return h.admin("admin.recordDouyinReturnAtStation", { packageId: pkgId, reason: "退回站点" }, ts + HOUR_MS);
  };

  const r1 = await seedRet("pkg_adv_1", "DY_ADV_ORIG_1", h.now);
  assert.equal((await h.adminErr("admin.completeReturnStationResale", { refundId: r1.refund._id, resaleOrderId: "DY_ADV_BLANK", correctFromResaleOrderId: "   " }, h.now + DAY_MS)).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, r1.refund._id))?.returnStationStatus, "received_at_station");

  await h.admin("admin.completeReturnStationResale", { refundId: r1.refund._id, resaleOrderId: "DY_ADV_GOOD_1", resalePriceFen: 5800 }, h.now + DAY_MS + 100);
  assert.equal((await h.adminErr("admin.completeReturnStationResale", { refundId: r1.refund._id, resaleOrderId: "DY_ADV_GOOD_1", correctFromResaleOrderId: "DY_ADV_BOGUS" }, h.now + DAY_MS + 200)).code, ERROR_CODES.CAS_CONFLICT);

  const rA = await seedRet("pkg_adv_a", "DY_ADV_ORIG_A", h.now + 100);
  const rB = await seedRet("pkg_adv_b", "DY_ADV_ORIG_B", h.now + 200);
  const rC = await seedRet("pkg_adv_c", "DY_ADV_ORIG_C", h.now + 300);
  await h.admin("admin.completeReturnStationResale", { refundId: rA.refund._id, resaleOrderId: "DY_ADV_SHARED", resalePriceFen: 5800 }, h.now + DAY_MS + 300);
  await h.admin("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_ADV_SHARED", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3751" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + DAY_MS + 400);
  await h.admin("admin.completeReturnStationResale", { refundId: rA.refund._id, resaleOrderId: "DY_ADV_REAL_A", correctFromResaleOrderId: "DY_ADV_SHARED" }, h.now + DAY_MS + 500);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_DY_ADV_SHARED")))?.status, "resolved");

  await h.admin("admin.completeReturnStationResale", { refundId: rB.refund._id, resaleOrderId: "DY_ADV_SHARED", resalePriceFen: 5800 }, h.now + DAY_MS + 600);
  await h.admin("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_ADV_SHARED", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3751" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + DAY_MS + 700);
  await h.admin("admin.completeReturnStationResale", { refundId: rB.refund._id, resaleOrderId: "DY_ADV_REAL_B", correctFromResaleOrderId: "DY_ADV_SHARED" }, h.now + DAY_MS + 800);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_DY_ADV_SHARED")))?.status, "resolved");

  await h.admin("admin.completeReturnStationResale", { refundId: rC.refund._id, resaleOrderId: "DY_ADV_SHARED", resalePriceFen: 5800 }, h.now + DAY_MS + 900);
  await h.admin("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_ADV_SHARED", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3751" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + DAY_MS + 1000);
  await h.admin("admin.completeReturnStationResale", { refundId: rA.refund._id, resaleOrderId: "DY_ADV_REAL_A", correctFromResaleOrderId: "DY_ADV_SHARED" }, h.now + DAY_MS + 1100);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_DY_ADV_SHARED")))?.status, "open");

  const rSales = await seedRet("pkg_adv_sales", "DY_ADV_ORIG_SALES", h.now + 400);
  const salesBase = await computeCurrentMonthSalesFen(h.db, h.now + 2 * DAY_MS);
  await h.admin("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_ADV_PRE_SALES", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3752" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + 2 * DAY_MS);
  assert.equal((await computeCurrentMonthSalesFen(h.db, h.now + 2 * DAY_MS + 100)) - salesBase, 5800);
  await h.admin("admin.completeReturnStationResale", { refundId: rSales.refund._id, resaleOrderId: "DY_ADV_PRE_SALES", resalePriceFen: 5800 }, h.now + 2 * DAY_MS + 200);
  await h.admin("admin.completeReturnStationResale", { refundId: rSales.refund._id, resaleOrderId: "DY_ADV_REAL_SALES", correctFromResaleOrderId: "DY_ADV_PRE_SALES" }, h.now + 2 * DAY_MS + 300);
  await h.admin("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_ADV_PRE_SALES", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3752" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + 2 * DAY_MS + 400);
  assert.equal((await computeCurrentMonthSalesFen(h.db, h.now + 2 * DAY_MS + 500)) - salesBase, 5800);

  const rParent = await seedRet("pkg_adv_parent", "DY_ADV_ORIG_PARENT", h.now + 500);
  await h.admin("admin.completeReturnStationResale", { refundId: rParent.refund._id, resaleOrderId: "6912345678901234567", resalePriceFen: 5800 }, h.now + 2 * DAY_MS + 600);
  const childRows = [
    mkDyRow("6912345678901234567_1", { parentExternalOrderId: "6912345678901234567", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3753" }),
    mkDyRow("6912345678901234567_2", { parentExternalOrderId: "6912345678901234567", skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3753" }),
  ];
  const prevParent = await h.admin("admin.previewDouyinCsv", { orderRows: childRows, confirmZeroRefundsToday: true }, h.now + 2 * DAY_MS + 700);
  assert.equal(prevParent.newOrderCount, 0);
  assert.deepEqual((prevParent.resaleConflictErrors ?? []).map((e: { externalOrderId: string }) => e.externalOrderId).sort(), ["6912345678901234567_1", "6912345678901234567_2"]);
  const commParent = await h.admin("admin.commitDouyinCsv", { orderRows: childRows, confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + 2 * DAY_MS + 800);
  assert.equal(commParent.createdPackages, 0);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_6912345678901234567")))?.status, "open");
  await h.admin("admin.completeReturnStationResale", { refundId: rParent.refund._id, resaleOrderId: "6912345678901234567_1", correctFromResaleOrderId: "6912345678901234567" }, h.now + 2 * DAY_MS + 900);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_6912345678901234567")))?.status, "resolved");
  const commParentAfter = await h.admin("admin.commitDouyinCsv", { orderRows: childRows, confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + 2 * DAY_MS + 1000);
  assert.equal(commParentAfter.createdPackages, 1);
  assert.deepEqual(commParentAfter.resaleConflictErrors, []);

  const rD1 = await seedRet("pkg_adv_d1", "DY_ADV_ORIG_D1", h.now + 600);
  const rD2 = await seedRet("pkg_adv_d2", "DY_ADV_ORIG_D2", h.now + 700);
  await h.admin("admin.completeReturnStationResale", { refundId: rD1.refund._id, resaleOrderId: "DY.4001", resalePriceFen: 5800 }, h.now + 2 * DAY_MS + 1100);
  await h.admin("admin.completeReturnStationResale", { refundId: rD2.refund._id, resaleOrderId: "DY@4001", resalePriceFen: 5800 }, h.now + 2 * DAY_MS + 1200);
  await h.admin("admin.commitDouyinCsv", {
    orderRows: [
      mkDyRow("DY.4001", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3754" }),
      mkDyRow("DY@4001", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3755" }),
    ],
    confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS,
  }, h.now + 2 * DAY_MS + 1300);
  const specialDlqs = (await listOpenDeadLetters(h.db, 50)).filter((d) => d.targetId === "DY.4001" || d.targetId === "DY@4001");
  assert.equal(specialDlqs.length, 2);

  const rConc1 = await seedRet("pkg_adv_c1", "DY_ADV_ORIG_C1", h.now + 800);
  await h.admin("admin.completeReturnStationResale", { refundId: rConc1.refund._id, resaleOrderId: "DY_ADV_CONC_WRONG", resalePriceFen: 5800 }, h.now + 2 * DAY_MS + 1400);
  await h.admin("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_ADV_CONC_WRONG", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3756" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS }, h.now + 2 * DAY_MS + 1500);
  let concCorrected = false;
  const concDb1 = Object.create(h.db) as typeof h.db;
  concDb1.transaction = (async <T>(fn: Parameters<typeof h.db.transaction<T>>[0]) => {
    if (!concCorrected) {
      concCorrected = true;
      await completeReturnStationResale(h.db, { refundId: rConc1.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_ADV_CONC_REAL", correctFromResaleOrderId: "DY_ADV_CONC_WRONG", nowUtcMs: h.now + 2 * DAY_MS + 1600 });
    }
    return h.db.transaction(fn) as Promise<T>;
  }) as typeof h.db.transaction;
  const concComm = await commitDouyinImport(concDb1, {
    orderRows: [
      mkDyRow("DY_ADV_CONC_HEALTHY", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3757" }),
      mkDyRow("DY_ADV_CONC_WRONG", { skuCode: "TZ-PAPA-01", qty: 1, paidFen: 6800, maskedPhone: "138****3756" }),
    ],
    confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS, nowUtcMs: h.now + 2 * DAY_MS + 1700,
  });
  assert.equal(concCorrected, true);
  assert.deepEqual(concComm.resaleConflictErrors, []);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_resale_mismatch_DY_ADV_CONC_WRONG")))?.status, "resolved");

  const rConc2 = await seedRet("pkg_adv_c2", "DY_ADV_ORIG_C2", h.now + 900);
  await h.admin("admin.completeReturnStationResale", { refundId: rConc2.refund._id, resaleOrderId: "DY_ADV_RELEASE_MID", resalePriceFen: 5800 }, h.now + 2 * DAY_MS + 1800);
  let midReleased = false;
  const concDb2 = Object.create(h.db) as typeof h.db;
  const origGet = h.db.get.bind(h.db);
  concDb2.get = (async <T extends { _id: string }>(col: Parameters<typeof h.db.get>[0], id: Parameters<typeof h.db.get>[1]) => {
    if (!midReleased && col === COLLECTIONS.EXTERNAL_ORDER_INDEX && String(id) === externalOrderIndexId("douyin_online", "DY_ADV_RELEASE_MID")) {
      midReleased = true;
      await completeReturnStationResale(h.db, { refundId: rConc2.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_ADV_RELEASE_REAL", correctFromResaleOrderId: "DY_ADV_RELEASE_MID", nowUtcMs: h.now + 2 * DAY_MS + 1900 });
    }
    return origGet(col as never, id as never) as Promise<T | null>;
  }) as typeof h.db.get;
  const midComm = await commitDouyinImport(concDb2, {
    orderRows: [mkDyRow("DY_ADV_RELEASE_MID", { skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, maskedPhone: "138****3758" })],
    confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 3 * DAY_MS, nowUtcMs: h.now + 2 * DAY_MS + 2000,
  });
  assert.equal(midReleased, true);
  assert.equal(midComm.createdPackages, 1);
});