import test from "node:test";
import assert from "node:assert/strict";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, ZERO_FEN, asAddressId, asDispatchOfferId, asFen, asLedgerEntryId, asNotificationId, asOrderId, asPackageId, asPatternId, asProductId, asSkuCode, asTicketId, asUserId, formatCstWeekKey, type AddressDoc, type BagStickerDoc, type DispatchOfferDoc, type LedgerEntryDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type RecruitFunnelDoc, type ReviewerAccountDoc, type SettlementBatchDoc, type ShipmentDoc, type SystemConfigDoc, type TicketDoc, type UserDoc, type WeaverAccountDoc, type WeaverStockDoc } from "@wxtz/shared";
import { InMemoryDb, WxCloudDbAdapter, accrueSettledPackage, adminArbitratePhotoReview, bagStickerId, bindWeaverBankCard, buildDoudianDispatchQueue, cancelWeeklyYarnClaim, commitDouyinImport, compactWeaverQueue, computeCurrentMonthSalesFen, createMockExternalPorts, createSettlementBatchAndExportBankCsv, dispatchOfferId, dispatchPoolTick, encryptBankCardV2, exportSupplierCsvAndMarkDispatched, getHeadPatternForWeaver, handleKuaidi100Webhook, handleWxPaySuccessWebhook, importDouyinLogisticsCsv, ledgerKeyShipFee, listTickets, loginOrMergeUser, paymentId, postLedgerEntry, previewDouyinImport, reassignManualHoldPackage, reconcileStuckRefundingDocs, recordCourierClaimRecovery, recordPackageLogisticsLoss, recordPhysicalSampleInspection, recruitFunnelId, releaseExpiredReservations, releaseMakingOrderVoluntarily, releaseWaitCapacityToContract, requestMpBuyerRefund, requestWeaverExit, resolvePendingRefundByAdmin, respondDispatchOffer, runWeeklyGovernance, sealAndSubmitShipment, setWeaverOrderAcceptance, shipmentId, signContractAndApproveWeaver, submitFinishedWork, submitFunnelEntryStep1, submitReviewerDecision, submitWeeklyYarnClaim, sweepOfferPreExpirySmsReminders, sweepOffersAndStalledPackages, sweepPendingWeChatShippingUploads, sweepSettleEligiblePackages, upsertProduct, upsertReviewerAccount, upsertStyleWithBom, upsertSystemConfig, upsertYarnCatalogItem, weaverAccountId, weaverStockId, type DbAdapter, type WxCloudCollection, type WxCloudDatabase } from "../index.ts";
import { T0, createHarness, mkAddr, mkDyRow, mkFunnel, mkOffer, mkOrder, mkPayment, mkPkg, mkRefund, mkReview, mkShipment, mkSticker, mkStock, mkWeaver, mkYarn, patchDoc, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

async function seedOptWeaver(db: InMemoryDb, suffix: string, overrides: Partial<UserDoc> = {}, now = T0): Promise<{ user: UserDoc; addrId: string }> {
  const phone = `138${suffix.padStart(8, "0").slice(-8)}`;
  const { user } = await loginOrMergeUser(db, { app: "mp-weaver", openid: `oid_w_${suffix}`, phone, nowUtcMs: now });
  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, user._id, () => true, (u) => ({
    ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300, creditScore: 100,
    cityQuotaKey: "浙江省-杭州市", shippingMode: "auto_pickup", weaverNo: `WV-JZH-${suffix.slice(-4).padStart(4, "0")}`, ...overrides,
  }));
  const addrId = `addr_w_${suffix}`;
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr(addrId, user._id, "weaver_send", { contactPhone: phone, createdAt: now, updatedAt: now }));
  return { user: upd.doc!, addrId };
}
const wrapDb = (base: InMemoryDb, findWhere: DbAdapter["findWhere"]): DbAdapter => ({
  get: (c, id) => base.get(c, id), find: (c, p) => base.find(c, p), findWhere,
  insert: (c, d) => base.insert(c, d), put: (c, d) => base.put(c, d),
  atomicUpdate: (c, id, g, m) => base.atomicUpdate(c, id, g, m), remove: (c, id) => base.remove(c, id), transaction: (fn) => base.transaction(fn),
});

test("Fulfillment & CatalogAdmin P0: self_ship guard + wxShippingSync, reviewer CAS/counters, trajectory version, reassign validation & strict Fen/enum/config guards", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  await seedCatalog(db, { now: T0, products: true });
  const { user: weaver } = await seedOptWeaver(db, "1001", { shippingMode: "auto_pickup" });
  const { user: selfW } = await seedOptWeaver(db, "1002", { shippingMode: "self_dropoff" });
  const { user: buyer } = await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_opt1", phone: "13911112222", nowUtcMs: T0 });
  await putMany(db, [[COLLECTIONS.ADDRESSES, mkAddr("addr_b_opt1", buyer._id, "buyer_recv")], [COLLECTIONS.BAG_STICKERS, mkSticker("BAG-OPT-1", weaver._id)], [COLLECTIONS.ORDERS, mkOrder("ord_opt_seal_1", { buyerUserId: buyer._id, receiverAddrId: "addr_b_opt1" })], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_opt_seal_1", { orderIds: ["ord_opt_seal_1"], buyerUserId: buyer._id, assignedWeaverId: weaver._id, status: "awaiting_seal" })]]);
  assert.equal((await sealAndSubmitShipment(db, { packageId: "pkg_opt_seal_1", weaverId: weaver._id, bagStickerCode: "BAG-OPT-1", sealedPhotoFileId: "f1", selfDropoffTrackingNo: "SF_IGNORED", logisticsPort: ports.logistics, nowUtcMs: T0 + 1000 })).status, "ready_to_ship");
  const ship1 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_opt_seal_1"));
  assert.ok(ship1?.status !== "in_transit" && ship1?.trackingNo !== "SF_IGNORED");
  await putMany(db, [[COLLECTIONS.BAG_STICKERS, mkSticker("BAG-OPT-2", selfW._id)], [COLLECTIONS.ORDERS, mkOrder("ord_self_ship_1", { buyerUserId: buyer._id, receiverAddrId: "addr_b_opt1" })], [COLLECTIONS.PAYMENTS, mkPayment("ord_self_ship_1", { buyerUserId: buyer._id, wxTransactionId: "wx_txn_ss1", status: "paid", paidAt: T0 })], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_opt_ss1", { orderIds: ["ord_self_ship_1"], buyerUserId: buyer._id, assignedWeaverId: selfW._id, reviewMode: "skip", queueSeq: 1 })]]);
  assert.equal((await submitFinishedWork(db, { packageId: "pkg_opt_ss1", weaverId: selfW._id, photoSlots: { frontOnScaleCard: "f", sidePlumpness: "s" }, imageHashes: ["ha", "hb"], bagStickerCode: "BAG-OPT-2", sealedPhotoFileId: "fs", selfDropoffTrackingNo: "SF12345678901", logisticsPort: ports.logistics, nowUtcMs: T0 + 2000 })).nextStatus, "shipped");
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_opt_ss1")))?.wxShippingSyncStatus, "pending");
  assert.equal((await sweepPendingWeChatShippingUploads(db, ports.shipping, T0 + 3000)).uploadedCount, 1);
  const rev = await upsertReviewerAccount(db, { username: "rev_opt_1", password: "Password123!", displayName: "审一", nowUtcMs: T0 });
  await db.atomicUpdate<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, rev._id, () => true, (r) => ({ ...r, todayCount: 17, totalCount: 120 }));
  const revUpd = await upsertReviewerAccount(db, { username: "rev_opt_1", displayName: "审一改名", nowUtcMs: T0 + 500 });
  assert.deepEqual([revUpd.todayCount, revUpd.totalCount], [17, 120]);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rev_cas_1", { assignedWeaverId: weaver._id, status: "photo_review" }));
  await db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("pr_opt_cas_1", { targetId: "pkg_rev_cas_1", weaverId: weaver._id }));
  assert.equal((await submitReviewerDecision(db, { reviewId: "pr_opt_cas_1", reviewerId: rev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 5000 })).reviewStatus, "approved");
  await assert.rejects(() => adminArbitratePhotoReview(db, { reviewId: "pr_opt_cas_1", adminUserId: "usr_admin", approve: false, nowUtcMs: T0 + 6000 }), (e: any) => e.code === ERROR_CODES.CAS_CONFLICT);
  const shipBefore = (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_opt_seal_1")))!;
  await handleKuaidi100Webhook(db, { packageId: "pkg_opt_seal_1", state: "in_transit_scan", trackingNo: shipBefore.trackingNo ?? "KD_TRAJ_01", logisticsPort: ports.logistics, shippingPort: ports.shipping, nowUtcMs: T0 + 7000 });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_opt_seal_1")))?.version, shipBefore.version + 1);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_hold_1", { buyerUserId: weaver._id, bagQrCode: "BAG-HOLD-1", status: "manual_hold" }));
  await db.insert(COLLECTIONS.BAG_STICKERS, mkSticker("BAG-HOLD-1", weaver._id, { status: "bound", boundPackageId: "pkg_hold_1", boundAt: T0 }));
  await assert.rejects(() => reassignManualHoldPackage(db, { packageId: asPackageId("pkg_hold_1"), targetWeaverId: weaver._id, nowUtcMs: T0 + 1000 }), (e: any) => e.code === ERROR_CODES.SELF_ORDER_FORBIDDEN);
  assert.equal((await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId("BAG-HOLD-1")))?.status, "bound");
  assert.equal((await reassignManualHoldPackage(db, { packageId: asPackageId("pkg_hold_1"), targetWeaverId: selfW._id, nowUtcMs: T0 + 2000 })).package.status, "offered");
  assert.equal((await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId("BAG-HOLD-1")))?.status, "void");
  await assert.rejects(() => upsertYarnCatalogItem(db, mkYarn("YARN-BAD", { unitCostFen: "" as any })), (e: any) => e.code === ERROR_CODES.VALIDATION_ERROR || e.code === ERROR_CODES.INVALID_AMOUNT);
  await assert.rejects(() => upsertStyleWithBom(db, { _id: asSkuCode("TZ-BAD"), name: "坏", riskClass: "invalid_risk" as any, standardMin: 60, patternId: asPatternId("pat_sasa_01"), yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], yarnPoolAccrualFen: asFen(500), craftFeeFen: asFen(1000), weaverShipShareFen: ZERO_FEN, ownerType: "platform", qcOwner: "reviewer_or_admin", requiresEnrollment: false, status: "active" }), (e: any) => e.code === ERROR_CODES.VALIDATION_ERROR);
  await assert.rejects(() => upsertProduct(db, { _id: asProductId("prod_bad"), skuCode: asSkuCode("TZ-SASA-01"), saleType: "illegal" as any, title: "坏", coverFileIds: [], detailFileIds: [], priceFen: asFen(1000), buyerShipFeeFen: ZERO_FEN, etaText: "3天", sortOrder: 1, isOnSale: true }), (e: any) => e.code === ERROR_CODES.VALIDATION_ERROR);
  await assert.rejects(() => upsertSystemConfig(db, "settlementBatchLock", { activeBatchId: null }, "usr_admin_1"), (e: any) => e.code === ERROR_CODES.FORBIDDEN);
});

test("Dispatch, DouyinCsv & BuyerMall P0: ready-stock accept race, double release CAS, malformed CSV, multi-entry refund, merged-pkg loss + legalEntityId", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  await seedCatalog(db, { now: T0 });
  const { user: weaver } = await seedOptWeaver(db, "3001");
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_disp_race", { isReadyStockReuse: true, assignedWeaverId: weaver._id, status: "offered" }));
  const offId = dispatchOfferId("pkg_disp_race", 1);
  await db.insert(COLLECTIONS.DISPATCH_OFFERS, mkOffer(offId, "pkg_disp_race", weaver._id, { matchTier: "stock" }));
  assert.equal((await respondDispatchOffer(db, { packageId: "pkg_disp_race", weaverId: weaver._id, action: "accept", nowUtcMs: T0 + 10_000 })).status, "waiting_dispatch");
  assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offId))?.status, "cancelled");
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_disp_rel", { assignedWeaverId: weaver._id, queueSeq: 1, acceptedAt: T0 - 13 * HOUR_MS, dispatchableAt: T0 - 13 * HOUR_MS }));
  assert.equal((await releaseMakingOrderVoluntarily(db, { packageId: "pkg_disp_rel", weaverId: weaver._id, nowUtcMs: T0 + 20_000 })).penaltyApplied, 0);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, weaver._id))?.creditScore, 100);
  await assert.rejects(() => releaseMakingOrderVoluntarily(db, { packageId: "pkg_disp_rel", weaverId: weaver._id, nowUtcMs: T0 + 21_000 }), (e: any) => e.code === ERROR_CODES.FORBIDDEN || e.code === ERROR_CODES.CAS_CONFLICT);
  assert.ok((await dispatchPoolTick(db, { nowUtcMs: T0 + 30_000 })).dispatchedCount >= 1);
  assert.ok((await sweepOffersAndStalledPackages(db, T0 + 2 * HOUR_MS)).timedOutOffers >= 1);
  const badPrev = await previewDouyinImport(db, { orderRows: [null as any, mkDyRow("DY_BAD_TS", { paidFen: asFen(5800), maskedPhone: "139****6666", signedAtMs: "2026-11-29" as any })], refundRows: [] });
  assert.ok(!badPrev.valid && badPrev.blockingErrors.length >= 2);
  const c1 = await commitDouyinImport(db, { orderRows: ["DY_M_1", "DY_M_2", "DY_M_3"].map((id) => mkDyRow(id, { parentExternalOrderId: "DY_M_PARENT", paidFen: asFen(5800), maskedPhone: "139****6666" })), confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 });
  assert.deepEqual([c1.createdPackages, c1.mergedOrders], [1, 2]);
  assert.equal((await commitDouyinImport(db, { orderRows: [], refundRows: [{ externalOrderId: "DY_M_1", refundStatus: "refunded" }], dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 + 1000 })).cancelledPreMake, 1);
  const dyPkg = (await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: "confirming" }))[0]!;
  assert.deepEqual([dyPkg.orderIds.length, dyPkg.itemsSnapshot.reduce((s, i) => s + i.qty, 0)], [2, 2]);
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_dup_ref_1", { legalEntityId: "ltd_2027", buyerUserId: "usr_buyer_4" }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dup_ref_1", { legalEntityId: "ltd_2027", orderIds: ["ord_dup_ref_1"], buyerUserId: "usr_buyer_4", assignedWeaverId: weaver._id, queueSeq: 1 }));
  const r1 = await requestMpBuyerRefund(db, { orderId: "ord_dup_ref_1", buyerUserId: "usr_buyer_4", reason: "不想要", paymentPort: ports.payment, nowUtcMs: T0 + 1000 });
  await assert.rejects(() => requestMpBuyerRefund(db, { orderId: "ord_dup_ref_1", buyerUserId: "usr_buyer_4", reason: "重复", paymentPort: ports.payment, nowUtcMs: T0 + 1500 }), (e: any) => e.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);
  await resolvePendingRefundByAdmin(db, { refundId: r1._id, adminUserId: "usr_admin", approve: false, paymentPort: ports.payment, nowUtcMs: T0 + 2000 });
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_loss_2", { legalEntityId: "ltd_2027", buyerUserId: "usr_buyer_4", totalPaidFen: asFen(4200) }));
  await db.seedBatch(async () => {
    await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, "pkg_dup_ref_1", (p) => ({ ...p, orderIds: ["ord_dup_ref_1", "ord_loss_2"], status: "shipped", shippedAt: T0 + 2500, version: p.version + 1 }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_dup_ref_1", { status: "in_transit", trackingNo: "ZT_DUP_REF_1", pickedUpAt: T0 + 2500, updatedAt: T0 + 2500 }));
  });
  const lossRef = await recordPackageLogisticsLoss(db, { packageId: "pkg_dup_ref_1", adminUserId: "usr_admin", nowUtcMs: T0 + 3000 });
  assert.ok(lossRef.amountFen === 10000 && lossRef._id !== r1._id);
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("accrue:pkg_dup_ref_1")))?.legalEntityId, "ltd_2027");
  await recordCourierClaimRecovery(db, { refundId: lossRef._id, adminUserId: "usr_admin", claimedFen: 5000, claimRefNo: "CLM-001", nowUtcMs: T0 + 4000 });
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId(`courier_claim:${lossRef._id}`)))?.legalEntityId, "ltd_2027");
});

test("Funnel, Governance & SupplyAndPayout P0/P1: reset block, quiz reject sync, shippingMode validation, weaverNo collision, filter injection, SMS isolation, O(1) mulFen & CSV formula escape", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 15, 4, 0, 0);
  await seedCatalog(db, { now: t0, yarnCostFen: 300 });
  const { user: w1, addrId } = await seedOptWeaver(db, "5001", { weaverNo: "ZJ26101" }, t0);
  const { user: w2 } = await seedOptWeaver(db, "5002", {}, t0);
  await assert.rejects(() => submitFunnelEntryStep1(db, { userId: w1._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"], quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: t0 + 1000 }), (e: any) => e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  const { user: app } = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_app_5", phone: "13800005099", nowUtcMs: t0 });
  for (let i = 1; i <= 2; i++) await submitFunnelEntryStep1(db, { userId: app._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"], quizCorrectCount: 3, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: t0 + i * 100 });
  const fail3 = await submitFunnelEntryStep1(db, { userId: app._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"], quizCorrectCount: 3, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: t0 + 300 });
  assert.deepEqual([fail3.stage, (await db.get<UserDoc>(COLLECTIONS.USERS, app._id))?.funnelStage], ["rejected", "rejected"]);
  const { user: insp } = await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_insp_9", phone: "13899999999", nowUtcMs: t0 });
  await db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(insp._id, { stage: "sample_inspect", sampleAttempts: 0 }));
  await assert.rejects(() => recordPhysicalSampleInspection(db, { userId: insp._id, trackingNo: "SF-1", passed: true, shippingModeConfirmed: "bogus" as any, nowUtcMs: t0 + 1000 }), (e: any) => e.code === ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(insp._id)))?.version, 3);
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, insp._id, () => true, (u) => ({ ...u, cityQuotaKey: "浙江省-杭州市" }));
  assert.equal((await recordPhysicalSampleInspection(db, { userId: insp._id, trackingNo: "SF-1", passed: true, shippingModeConfirmed: "auto_pickup", nowUtcMs: t0 + 2000 })).stage, "wait_capacity");
  await releaseWaitCapacityToContract(db, { userId: insp._id, nowUtcMs: t0 + 2500 });
  const signed = await signContractAndApproveWeaver(db, { userId: insp._id, dailyCapacityMin: 240, nowUtcMs: t0 + 3000 });
  assert.deepEqual([signed.funnelStage, signed.weaverNo], ["approved", "ZJ26102"]);
  assert.match(signed.weaverNo!, /^[A-Z]{2}\d{2}[1-35-9][0-35-9]{2}$/);
  await assert.rejects(() => listTickets(db, { status: { $ne: "closed" } as any }), (e: any) => e.code === ERROR_CODES.VALIDATION_ERROR);
  await assert.rejects(() => setWeaverOrderAcceptance(db, { weaverId: w1._id, acceptingOrders: true, restDays: ["not-a-date"], nowUtcMs: t0 }), (e: any) => e.code === ERROR_CODES.VALIDATION_ERROR);
  assert.deepEqual((await setWeaverOrderAcceptance(db, { weaverId: w1._id, acceptingOrders: true, restDays: ["2026-11-20", "2026-11-20", "2026-11-21"], nowUtcMs: t0 })).restDays, ["2026-11-20", "2026-11-21"]);
  const rawStore = new Map<string, Map<string, Record<string, unknown>>>();
  const rawCol = (name: string): Map<string, Record<string, unknown>> => {
    let m = rawStore.get(name);
    if (!m) { m = new Map(); rawStore.set(name, m); }
    return m;
  };
  const makeRawCol = (name: string): WxCloudCollection => ({
    doc: (id: string) => ({
      get: async () => { const f = rawCol(name).get(id); return f ? { data: structuredClone(f) } : {}; },
      set: async ({ data }) => { rawCol(name).set(id, structuredClone(data)); return {}; },
      remove: async () => ({ stats: { removed: rawCol(name).delete(id) ? 1 : 0 } }),
    }),
    add: async ({ data }) => {
      const id = String(data._id ?? "");
      const copy = structuredClone(data); delete copy._id;
      rawCol(name).set(id, copy);
      return {};
    },
    where: () => {
      const q = (off: number) => ({
        skip: (s: number) => q(s),
        limit: (n: number) => ({
          get: async () => ({ data: [...rawCol(name).entries()].slice(off, off + n).map(([id, d]) => ({ ...structuredClone(d), _id: id })) }),
        }),
      });
      return q(0);
    },
  });
  const rawWxDb: WxCloudDatabase = { collection: (n) => makeRawCol(n), runTransaction: async <T>(fn: (tx: WxCloudDatabase) => Promise<T>) => fn(rawWxDb) };
  for (const [col, doc] of [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sms_c", { assignedWeaverId: w1._id, status: "cancelled_full", dispatchableAt: t0, updatedAt: t0 })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer("off_sms_skip", "pkg_sms_c", w1._id, { offeredAt: t0, expireAt: t0 + 5 * MINUTE_MS })],
  ] as const) {
    const copy: Record<string, unknown> = Object.fromEntries(Object.entries(structuredClone(doc)));
    const id = String(copy._id); delete copy._id;
    rawCol(col).set(id, copy);
  }
  const skipRes = await sweepOfferPreExpirySmsReminders(new WxCloudDbAdapter(rawWxDb), { async sendUrgentSms() { throw new Error("must skip cancelled_full"); }, async sendMiniProgramSubscribe() { return { delivered: true }; } }, t0);
  assert.deepEqual([skipRes.smsSentCount, skipRes.skippedCount], [0, 1]);
  await putMany(db, [[COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sms_f", { assignedWeaverId: w1._id, status: "offered", dispatchableAt: t0, updatedAt: t0 })], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sms_ok", { assignedWeaverId: w2._id, status: "offered", dispatchableAt: t0, updatedAt: t0 })], [COLLECTIONS.DISPATCH_OFFERS, mkOffer("off_sms_fail", "pkg_sms_f", w1._id, { offeredAt: t0, expireAt: t0 + 5 * MINUTE_MS })], [COLLECTIONS.DISPATCH_OFFERS, mkOffer("off_sms_ok", "pkg_sms_ok", w2._id, { offeredAt: t0, expireAt: t0 + 5 * MINUTE_MS })]]);
  const sentPhones: string[] = [];
  const smsRes = await sweepOfferPreExpirySmsReminders(db, {
    async sendUrgentSms(req) { if (req.phone === w1.phone) throw new Error("503"); sentPhones.push(req.phone); return { messageId: "m1" }; },
    async sendMiniProgramSubscribe() { return { delivered: true }; },
  }, t0);
  assert.deepEqual([smsRes.smsSentCount, sentPhones, (await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, asDispatchOfferId("off_sms_fail")))?.smsReminderSentAt], [1, [w2.phone], undefined]);
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_m_cur", { totalPaidFen: asFen(6600), paidAt: t0, createdAt: t0 - DAY_MS, updatedAt: t0 }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_m_old", { totalPaidFen: asFen(9900), paidAt: t0 - 35 * DAY_MS, createdAt: t0 - 35 * DAY_MS, updatedAt: t0 - 35 * DAY_MS }));
  assert.deepEqual([await computeCurrentMonthSalesFen(db, t0), (await runWeeklyGovernance(db, t0)).activeWeaverCount], [6600, 3]);
  await accrueSettledPackage(db, { packageId: "pkg_sup_1", weaverId: w1._id, craftFeeFen: asFen(12345), yarnPoolAccrualFen: asFen(2000), nowUtcMs: t0 });
  const tStart = performance.now();
  await assert.rejects(() => submitWeeklyYarnClaim(db, { weaverId: w1._id, sendAddrId: addrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 10_000_000 }], shippingFeeFen: asFen(200), nowUtcMs: t0 + 100 }), (e: any) => e.code === ERROR_CODES.INSUFFICIENT_YARN_POOL);
  const maxRejectMs = process.env.CI ? 2_000 : 200;
  assert.ok(performance.now() - tStart < maxRejectMs);
  const clm = await submitWeeklyYarnClaim(db, { weaverId: w1._id, sendAddrId: addrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }], shippingFeeFen: asFen(200), nowUtcMs: t0 + 200 });
  assert.equal((await cancelWeeklyYarnClaim(db, { claimId: clm._id, weaverId: w1._id, nowUtcMs: t0 + 300 })).status, "cancelled");
  assert.equal((await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(w1._id)))?.yarnPoolBalanceFen, 2000);
  await db.atomicUpdate<AddressDoc>(COLLECTIONS.ADDRESSES, asAddressId(addrId), () => true, (a) => ({ ...a, detail: "=CMD|' /C calc'!A0" }));
  await submitWeeklyYarnClaim(db, { weaverId: w1._id, sendAddrId: addrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }], shippingFeeFen: asFen(200), nowUtcMs: t0 + 400 });
  const supCsv = await exportSupplierCsvAndMarkDispatched(db, { weekKey: formatCstWeekKey(t0 + 400), nowUtcMs: t0 + 500 });
  assert.ok(supCsv.csvContent.includes("'=CMD|' /C calc'!A0") && !supCsv.csvContent.includes(",=CMD"));
  await bindWeaverBankCard(db, { weaverId: w1._id, realName: "赵钱孙", bankName: "招商银行", bankCardNo: "6222021234567890", bankCryptoSecret: "test_secret_32_bytes_minimum_key!!", nowUtcMs: t0 + 600 });
  const bankBatch = await createSettlementBatchAndExportBankCsv(db, t0 + 700, "test_secret_32_bytes_minimum_key!!");
  assert.equal(bankBatch.totalAmountFen, 12345);
  assert.match(bankBatch.csvContent, /赵钱孙,6222021234567890,123\.45,/);
});

test("S2/S4/S5 Order lifecycle: prepay failure releases lock, late wxpay -> manual_hold, stuck refunding recovery, ready_to_ship cancel, logistics_loss guard, self_ship confirm & listOrders", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  await h.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_rs", "TZ-SASA-01"));
  const bA = (await loginOrMergeUser(h.db, { app: "mp-buyer", openid: "oid_b_a", phone: "13911110001", nowUtcMs: h.now })).user;
  const bB = (await loginOrMergeUser(h.db, { app: "mp-buyer", openid: "oid_b_b", phone: "13911110002", nowUtcMs: h.now })).user;
  await h.db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_b_a", bA._id, "buyer_recv"));
  await h.db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_b_b", bB._id, "buyer_recv"));
  const failPorts = createMockExternalPorts();
  failPorts.payment.createJsapiPrepay = async () => { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "PARAM_ERROR", { httpStatus: 400, wxCode: "PARAM_ERROR" }); };
  await h.buyerErr("oid_b_a", "buyer.createOrder", { productId: "prod_rs_01", receiverAddrId: "addr_b_a", qty: 1 }, { ports: failPorts, invocationSource: "mp_client" });
  const stkFail = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_rs", "TZ-SASA-01"));
  const closedOrd = (await h.db.find<OrderDoc>(COLLECTIONS.ORDERS, () => true))[0]!;
  assert.deepEqual([stkFail?.availableQty, stkFail?.reservedQty, closedOrd.status, (await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(closedOrd._id)))?.status], [1, 0, "closed", "closed"]);
  const ordA = await h.buyer("oid_b_a", "buyer.createOrder", { productId: "prod_rs_01", receiverAddrId: "addr_b_a", qty: 1 }, { invocationSource: "mp_client", nowUtcMs: h.now + 1000 });
  assert.equal((await releaseExpiredReservations(h.db, h.now + 16 * MINUTE_MS)).releasedUnits, 1);
  const ordB = await h.buyer("oid_b_b", "buyer.createOrder", { productId: "prod_rs_01", receiverAddrId: "addr_b_b", qty: 1 }, { invocationSource: "mp_client", nowUtcMs: h.now + 16 * MINUTE_MS });
  const payB = await handleWxPaySuccessWebhook(h.db, { orderId: ordB.order._id, wxTransactionId: "WX_B", nowUtcMs: h.now + 16 * MINUTE_MS + 2000 });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(payB.packageId)))?.isReadyStockReuse, true);
  const payA = await handleWxPaySuccessWebhook(h.db, { orderId: ordA.order._id, wxTransactionId: "WX_A_LATE", nowUtcMs: h.now + 17 * MINUTE_MS });
  assert.deepEqual([payA.manualHoldReason, (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(payA.packageId)))?.status, (await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`ntf_stock_expired_${payA.packageId}`)))?.scene], ["ready_stock_expired_after_pay", "manual_hold", "ready_stock_expired_after_pay"]);
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_stuck_ref", { buyerUserId: "usr_b_ref" }));
  await h.db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_stuck_ref", { buyerUserId: "usr_b_ref", status: "paid", paidAt: h.now - HOUR_MS }));
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_stuck_ref", { orderIds: ["ord_stuck_ref"], status: "cancelled_full" }));
  await h.db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_ord_stuck_ref_1", "ord_stuck_ref", "pkg_stuck_ref", { trigger: "buyer_pre_dispatch", autoApproved: true, weaverCraftPolicy: "none", status: "refunding", createdAt: h.now - 10 * MINUTE_MS }));
  assert.equal((await reconcileStuckRefundingDocs(h.db, { ...h.ports.payment, async queryRefund({ outRefundNo }) { return { status: "SUCCESS", wxRefundId: `wxref_${outRefundNo}` }; } }, h.now)).completed, 1);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_stuck_ref")))?.status, "refunded");
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_rts_cancel", { buyerUserId: "usr_b_rts" }));
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rts_cancel", { orderIds: ["ord_rts_cancel"], assignedWeaverId: "usr_w_rts", bagQrCode: "BAG_RTS_001", status: "ready_to_ship" }));
  await h.db.insert(COLLECTIONS.BAG_STICKERS, mkSticker("BAG_RTS_001", "usr_w_rts", { status: "bound", boundPackageId: "pkg_rts_cancel" }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_rts_cancel", { kuaidi100TaskId: "kd_task_rts_99", kuaidi100OrderId: "kd_ord_rts_99" }));
  await h.db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_ord_rts_cancel_1", "ord_rts_cancel", "pkg_rts_cancel"));
  await h.admin("admin.resolveRefund", { refundId: "ref_ord_rts_cancel_1", approve: true }, { invocationSource: "http_gateway" });
  assert.deepEqual([
    (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_rts_cancel")))?.status,
    (await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_rts_cancel")))?.status,
    (await h.db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId("BAG_RTS_001")))?.status,
    h.ports.logs.pickups.some((p) => "cancel" in p && p.cancel === "kd_task_rts_99"),
  ], ["cancelled_made", "cancelled", "void", true]);
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_loss_mp", { buyerUserId: "usr_b_loss" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_loss_mp", { orderIds: ["ord_loss_mp"], assignedWeaverId: "usr_w_loss", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_loss_mp", { trackingNo: "ZT_LOSS_01", status: "in_transit", pickedUpAt: T0 })],
  ]);
  await assert.rejects(() => recordPackageLogisticsLoss(h.db, { packageId: "pkg_loss_mp", adminUserId: "usr_admin", buyerRefundFen: 9999, paymentPort: h.ports.payment, nowUtcMs: h.now }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const lossRef = await recordPackageLogisticsLoss(h.db, { packageId: "pkg_loss_mp", adminUserId: "usr_admin", paymentPort: h.ports.payment, nowUtcMs: h.now });
  assert.deepEqual([lossRef.status, (await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_loss_mp")))?.status, (await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_loss_mp")))?.status], ["succeeded", "lost_or_damaged", "refunded"]);
  const hSelf = createHarness();
  const bSelf = (await loginOrMergeUser(hSelf.db, { app: "mp-buyer", openid: "oid_b_self", phone: "13922220001", nowUtcMs: hSelf.now })).user;
  await loginOrMergeUser(hSelf.db, { app: "mp-buyer", openid: "oid_b_stranger", phone: "13922220002", nowUtcMs: hSelf.now });
  await hSelf.db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_b_self_default", bSelf._id, "buyer_recv"));
  for (const [sfx, track] of [["1", "SELF_ZT_0001"], ["2", "SELF_ZT_0002"]] as const) {
    await putMany(hSelf.db, [
      [COLLECTIONS.ORDERS, mkOrder(`ord_ss_${sfx}`, { buyerUserId: bSelf._id, receiverAddrId: "addr_b_self_default", createdAt: hSelf.now - 2 * DAY_MS + Number(sfx) * 1000 })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_ss_${sfx}`, { orderIds: [`ord_ss_${sfx}`], buyerUserId: bSelf._id, assignedWeaverId: "usr_w_ss", status: "shipped", reviewMode: "skip" })],
      [COLLECTIONS.SHIPMENTS, mkShipment(`pkg_ss_${sfx}`, { fulfillMode: "weaver_self_ship", trackingNo: track, carrierCode: "zhongtong", selfShipReimbFen: asFen(800), status: "in_transit", pickedUpAt: hSelf.now - DAY_MS + Number(sfx) * 1000, updatedAt: hSelf.now })],
    ]);
  }
  const listData = await hSelf.buyer("oid_b_self", "buyer.listOrders", {}, { invocationSource: "mp_client" });
  assert.deepEqual([listData.orders.length, listData.defaultAddress?._id, listData.orders[0].trackingNo], [2, "addr_b_self_default", "SELF_ZT_0002"]);
  assert.equal((await hSelf.buyerErr("oid_b_stranger", "buyer.confirmReceipt", { packageId: "pkg_ss_1" }, { invocationSource: "mp_client" })).code, ERROR_CODES.FORBIDDEN);
  await hSelf.buyer("oid_b_self", "buyer.confirmReceipt", { packageId: "pkg_ss_1" }, { invocationSource: "mp_client" });
  assert.equal((await hSelf.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_ss_1")))?.status, "fulfilled");
  await hSelf.admin("admin.confirmPackageSigned", { packageId: "pkg_ss_2" }, { invocationSource: "http_gateway" });
  assert.equal((await hSelf.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_ss_2")))?.status, "fulfilled");
});

test("S2/S4 Kuaidi100 webhook hardening (stale taskId, cancelled revert, transit_alert dedup, settled_fee variance, funnel cOrder) & Queue concurrency CAS", async () => {
  const db = new InMemoryDb();
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_kd_wh_1", { status: "ready_to_ship", assignedWeaverId: "usr_w_kd", reviewMode: "skip" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_kd_wh_1", { kuaidi100TaskId: "task_live_1", kuaidi100OrderId: "ord_live_1" }));
  assert.equal((await handleKuaidi100Webhook(db, { packageId: "pkg_kd_wh_1", taskId: "task_stale_0", state: "pickup_failed", nowUtcMs: T0 })).retries, 0);
  assert.equal((await handleKuaidi100Webhook(db, { packageId: "pkg_kd_wh_1", taskId: "task_live_1", state: "pickup_failed", nowUtcMs: T0 + 1000 })).shipmentStatus, "ready_to_ship");
  const shipF1 = (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_kd_wh_1")))!;
  assert.deepEqual([shipF1.kuaidi100TaskId, shipF1.kuaidi100OrderId], [undefined, undefined]);
  await patchDoc(db, COLLECTIONS.SHIPMENTS, shipF1._id, { status: "pickup_scheduled", kuaidi100TaskId: "task_live_2", kuaidi100OrderId: "ord_live_2", version: shipF1.version + 1 });
  assert.equal((await handleKuaidi100Webhook(db, { packageId: "pkg_kd_wh_1", taskId: "task_live_2", state: "cancelled", nowUtcMs: T0 + 2000 })).retries, 2);
  assert.equal((await handleKuaidi100Webhook(db, { packageId: "pkg_kd_wh_1", state: "picked_up", trackingNo: "ZT_P1", carrierCode: "zhongtong", shippingCostFen: 600, nowUtcMs: T0 + 3000 })).packageStatus, "shipped");
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_kd_wh_1")))?.wxShippingSyncStatus, "pending");
  await handleKuaidi100Webhook(db, { packageId: "pkg_kd_wh_1", state: "transit_alert", nowUtcMs: T0 + 4000 });
  await handleKuaidi100Webhook(db, { packageId: "pkg_kd_wh_1", state: "transit_alert", nowUtcMs: T0 + 5000 });
  const tickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_kd_wh_1");
  assert.deepEqual([tickets.length, tickets[0]!._id], [1, "tkt_transit_alert_pkg_kd_wh_1"]);
  await handleKuaidi100Webhook(db, { packageId: "pkg_kd_wh_1", state: "settled_fee", shippingCostFen: 730, nowUtcMs: T0 + 6000 });
  await handleKuaidi100Webhook(db, { packageId: "pkg_kd_wh_1", state: "settled_fee", shippingCostFen: 680, nowUtcMs: T0 + 7000 });
  const entries = await Promise.all([ledgerKeyShipFee("pkg_kd_wh_1"), asLedgerEntryId("ship_fee_adj:pkg_kd_wh_1:730"), asLedgerEntryId("ship_fee_adj:pkg_kd_wh_1:680")].map((id) => db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, id)));
  assert.ok(entries.every(Boolean));
  assert.equal(entries.reduce((sum, e) => sum + e!.lines.reduce((s, l) => (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM ? s + l.debitFen - l.creditFen : s), 0), 0), 680);
  await db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel("usr_sample_c", { stage: "sample_inspect", sampleAttempts: 0, sampleShippingMode: "auto_pickup", samplePickupTaskId: "kd_sample_task_77" }));
  assert.equal((await handleKuaidi100Webhook(db, { taskId: "kd_sample_task_77", orderId: "kd_sample_ord_77", state: "picked_up", trackingNo: "SF_SAMPLE_777", nowUtcMs: T0 + 8000 })).scene, "funnel_sample");
  assert.equal((await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId("usr_sample_c")))?.sampleTrackingNo, "SF_SAMPLE_777");
  const qDb = new InMemoryDb();
  await seedCatalog(qDb, { now: T0 });
  await qDb.put(COLLECTIONS.USERS, mkWeaver("usr_w_qconc"));
  for (const [id, seq, dt] of [["pkg_q1", 1, -2000], ["pkg_q2", 2, -1000], ["pkg_q3", 3, 0]] as const) {
    await seedDoc(qDb, COLLECTIONS.ORDER_PACKAGES, mkPkg(id, { assignedWeaverId: "usr_w_qconc", queueSeq: seq, acceptedAt: T0 + dt, lastProgressAt: T0 + dt }));
  }
  let resumeStale!: () => void;
  const waitResume = new Promise<void>((r) => { resumeStale = r; });
  let notifySnap!: () => void;
  const waitSnap = new Promise<void>((r) => { notifySnap = r; });
  let firstFind = true;
  const racingDb = wrapDb(qDb, async (c, f, r, o) => {
    const res = await qDb.findWhere(c, f, r, o);
    if (firstFind && c === COLLECTIONS.ORDER_PACKAGES) { firstFind = false; notifySnap(); await waitResume; }
    return res;
  });
  const pStale = compactWeaverQueue(racingDb, "usr_w_qconc", T0 + 1000);
  await waitSnap;
  await patchDoc(qDb, COLLECTIONS.ORDER_PACKAGES, "pkg_q1", (c) => ({ ...c, status: "ready_to_ship", queueSeq: undefined, version: c.version + 1 }));
  await compactWeaverQueue(qDb, "usr_w_qconc", T0 + 2000);
  assert.equal((await qDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_q2")))?.version, 2);
  resumeStale();
  await pStale;
  assert.deepEqual([(await qDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_q2")))?.queueSeq, (await qDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_q3")))?.queueSeq], [1, 2]);
  const stallPromptAt = Date.UTC(2026, 10, 25, 2, 0, 0);
  const reclaimNow = Date.UTC(2026, 10, 25, 9, 0, 0);
  await seedDoc(qDb, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_stall_race", { assignedWeaverId: "usr_w_qconc", queueSeq: 1, acceptedAt: stallPromptAt - 25 * HOUR_MS, lastProgressAt: stallPromptAt - 25 * HOUR_MS, stallPromptedAt: stallPromptAt, version: 3 }));
  let fired = false;
  const stallDb = wrapDb(qDb, async (c, f, r, o) => {
    const res = await qDb.findWhere(c, f, r, o);
    const rawFilter = f as Record<string, unknown>;
    if (!fired && c === COLLECTIONS.ORDER_PACKAGES && rawFilter.status === "making" && rawFilter.queueSeq === 1) {
      fired = true;
      await getHeadPatternForWeaver(qDb, { packageId: "pkg_stall_race", weaverId: "usr_w_qconc", nowUtcMs: reclaimNow - 1000 });
    }
    return res;
  });
  assert.equal((await sweepOffersAndStalledPackages(stallDb, reclaimNow)).reclaimedStalls, 0);
  assert.equal((await qDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_stall_race")))?.version, 4);
});

test("S2/S3/S5/S6 Douyin isolation, concurrent signContract, reviewer funnel outcomes, yarn arbitrage, payout partial/void, settle/watchdog/preflight/live-exit", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const dupPrev = await previewDouyinImport(db, { orderRows: [mkDyRow("DY_DUP_1", { paidFen: 4900, maskedName: "周*", maskedPhone: "138****1111" }), mkDyRow("DY_DUP_1", { paidFen: 4900, maskedName: "周*", maskedPhone: "138****1111" })], confirmZeroRefundsToday: true });
  assert.ok(!dupPrev.valid && dupPrev.blockingErrors.some((e) => e.includes("重复")));
  assert.equal((await previewDouyinImport(db, { orderRows: [mkDyRow("DY_SEC_1", { paidFen: 4900, maskedName: "周*", maskedPhone: "138****1111", pickedUpAtMs: 1700000000 })], confirmZeroRefundsToday: true })).valid, false);
  await assert.rejects(() => importDouyinLogisticsCsv(db, { rows: [{ externalOrderId: "DY_SEC_1", signedAtMs: 1700000500 }], nowUtcMs: T0 }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  await commitDouyinImport(db, {
    orderRows: [mkDyRow("DY_POST_SHIP", { paidFen: 4900, maskedName: "王*", maskedPhone: "138****2222" }), mkDyRow("DY_POST_SIGN", { paidFen: 4900, province: "江苏省", city: "苏州市", maskedName: "李*", maskedPhone: "138****3333" })],
    confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: T0, nowUtcMs: T0,
  });
  for (const p of await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true)) {
    const nextStatus = p.externalOrderIds.includes("DY_POST_SHIP") ? "shipped" : "signed";
    await db.seedBatch(async () => {
      await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, p._id, { status: nextStatus, assignedWeaverId: "usr_w_dy", shippedAt: T0, ...(nextStatus === "signed" ? { signedAt: T0 + 500 } : {}) });
      await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(p._id, { fulfillMode: "douyin_online", status: nextStatus === "shipped" ? "in_transit" : "signed", trackingNo: `ZT_${p.externalOrderIds[0]}`, pickedUpAt: T0, updatedAt: T0 + (nextStatus === "signed" ? 500 : 0) }));
    });
  }
  const postRef = await commitDouyinImport(db, { orderRows: [], refundRows: [{ externalOrderId: "DY_POST_SHIP", refundStatus: "refunding" }, { externalOrderId: "DY_POST_SIGN", refundStatus: "refunded" }], dispatchableAtMs: T0, nowUtcMs: T0 + 1000 });
  assert.deepEqual(postRef.needsAdminRefundExternalIds.sort(), ["DY_POST_SHIP", "DY_POST_SIGN"]);
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_postship_ref_DY_POST_SHIP")) && await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_postship_ref_DY_POST_SIGN")));
  const dbShop = new InMemoryDb();
  await seedCatalog(dbShop, { now: T0 });
  await dbShop.put(COLLECTIONS.USERS, mkWeaver("usr_w_undef", { pool: "live", doudianShopId: undefined, doudianAddrSyncState: "synced" }));
  await dbShop.put(COLLECTIONS.USERS, mkWeaver("usr_w_d1", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" }));
  await commitDouyinImport(dbShop, { orderRows: [mkDyRow("DY_SHOP_D2", { paidFen: 4900, maskedName: "钱*", maskedPhone: "139****4444" })], confirmZeroRefundsToday: true, doudianShopId: "D2", dispatchableAtMs: T0, nowUtcMs: T0 });
  assert.equal((await dispatchPoolTick(dbShop, { nowUtcMs: T0 + 1000 })).dispatchedCount, 0);
  await dbShop.put(COLLECTIONS.USERS, mkWeaver("usr_w_d2", { pool: "live", doudianShopId: "D2", doudianAddrSyncState: "synced" }));
  assert.equal((await dispatchPoolTick(dbShop, { nowUtcMs: T0 + 2000 })).dispatchedCount, 1);
  const d2Pkg = (await dbShop.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true))[0]!;
  await respondDispatchOffer(dbShop, { packageId: d2Pkg._id, weaverId: "usr_w_d2", action: "accept", nowUtcMs: T0 + 2500 });
  await patchDoc(dbShop, COLLECTIONS.ORDER_PACKAGES, d2Pkg._id, { status: "ready_to_ship" });
  assert.deepEqual([(await buildDoudianDispatchQueue(dbShop, { shopId: "D1" })).length, (await buildDoudianDispatchQueue(dbShop, { shopId: "D2" }))[0]?.doudianShopId], [0, "D2"]);
  const h5b = createHarness();
  const ids = ["usr_sc_1", "usr_sc_2", "usr_sc_3", "usr_sc_4", "usr_sc_5"];
  for (const uid of ids) {
    await h5b.db.put(COLLECTIONS.USERS, mkWeaver(uid, { funnelStage: "pending_contract", acceptingOrders: false, weaverNo: undefined }));
    await h5b.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(uid, { stage: "pending_contract", sampleInspectResult: "pass" }));
  }
  assert.equal(new Set((await Promise.all(ids.map((uid) => h5b.weaver<UserDoc>(`oid_${uid}`, "weaver.signContract", { contractVersion: "v2026.12" }, { invocationSource: "mp_client" })))).map((u) => u.weaverNo)).size, 5);
  const revId = (await h5b.admin("admin.upsertReviewer", { username: "rev_funnel_1", displayName: "漏斗审照员", password: "password123" }))._id as string;
  for (const [uid, stg, revKey, scene, extra] of [
    ["usr_fp_1", "apply_entry", "rev_fp_1", "funnel_portfolio", { portfolioReviewId: "rev_fp_1", trialAttempts: 0, sampleAttempts: 0, version: 1 }],
    ["usr_ft_pass", "trial_make", "rev_ft_pass", "funnel_trial", { trialReviewId: "rev_ft_pass", sampleAttempts: 0, version: 2 }],
    ["usr_ft_fail", "trial_make", "rev_ft_fail2", "funnel_trial", { trialAttempts: 2, trialReviewId: "rev_ft_fail2", sampleAttempts: 0 }],
  ] as const) {
    await h5b.db.put(COLLECTIONS.USERS, mkWeaver(uid, { funnelStage: stg, acceptingOrders: false }));
    await h5b.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(uid, { stage: stg, ...extra }));
    await h5b.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview(revKey, { scene, targetId: recruitFunnelId(uid), weaverId: uid }));
  }
  await submitReviewerDecision(h5b.db, { reviewId: "rev_fp_1", reviewerId: revId, verdict: "reject", partTags: ["收口线头"], dwellMs: 2500, nowUtcMs: T0 + 1000 });
  assert.equal((await h5b.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId("usr_fp_1")))?.portfolioRejected, true);
  await submitReviewerDecision(h5b.db, { reviewId: "rev_ft_pass", reviewerId: revId, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 2000 });
  assert.equal((await h5b.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId("usr_ft_pass")))?.stage, "sample_inspect");
  await submitReviewerDecision(h5b.db, { reviewId: "rev_ft_fail2", reviewerId: revId, verdict: "reject", partTags: ["尺寸超差"], dwellMs: 2500, nowUtcMs: T0 + 3000 });
  const ftFail = await h5b.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId("usr_ft_fail"));
  assert.deepEqual([ftFail?.stage, ftFail?.cooldownUntil], ["rejected", T0 + 3000 + 30 * DAY_MS]);
  const h5c = createHarness();
  await seedCatalog(h5c.db, { now: h5c.now });
  await h5c.db.put(COLLECTIONS.YARN_CATALOG, mkYarn("PACK-MAT-01", { itemType: "material_pack", isBase12: false, isMaterialPack: true, unitCostFen: asFen(2500) }));
  await h5c.db.put(COLLECTIONS.YARN_CATALOG, mkYarn("ACC-KIT-01", { itemType: "accessory_kit", isBase12: false, unitCostFen: asFen(1200) }));
  await h5c.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_yarn"));
  await h5c.db.put(COLLECTIONS.ADDRESSES, mkAddr("addr_w_yarn", "usr_w_yarn", "weaver_send"));
  await postLedgerEntry(h5c.db, { _id: asLedgerEntryId("seed_yarn_2000"), eventType: "pkg_accrue", bizId: "seed", memo: "seed", createdAt: h5c.now, lines: [{ accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: asFen(2000), creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: "usr_w_yarn", debitFen: ZERO_FEN, creditFen: asFen(2000) }] });
  await assert.rejects(() => submitWeeklyYarnClaim(h5c.db, { weaverId: "usr_w_yarn", sendAddrId: "addr_w_yarn", items: [{ yarnCode: "PACK-MAT-01", qty: 1 }], shippingFeeFen: asFen(600), skeinRedeemUnitFen: asFen(510), nowUtcMs: h5c.now }), (e: any) => e?.code === ERROR_CODES.INSUFFICIENT_YARN_POOL);
  assert.equal((await submitWeeklyYarnClaim(h5c.db, { weaverId: "usr_w_yarn", sendAddrId: "addr_w_yarn", items: [{ yarnCode: "ACC-KIT-01", qty: 1 }], shippingFeeFen: asFen(600), skeinRedeemUnitFen: asFen(510), nowUtcMs: h5c.now })).poolDebitFen, asFen(1800));
  assert.equal((await h5c.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_yarn")))?.yarnPoolBalanceFen, asFen(200));
  const c1 = encryptBankCardV2("6222021111222233331", h5c.bankKey, "k1");
  const c2 = encryptBankCardV2("6222021111222233332", h5c.bankKey, "k1");
  await h5c.db.put(COLLECTIONS.USERS, mkWeaver("usr_pay_1", { realName: "赵一", bankCardEncrypted: c1.encrypted, bankCardLast4: c1.last4, weaverNo: "ZJ26101" }));
  await h5c.db.put(COLLECTIONS.USERS, mkWeaver("usr_pay_2", { realName: "钱二", bankCardEncrypted: c2.encrypted, bankCardLast4: c2.last4, weaverNo: "ZJ26102" }));
  await h5c.db.put(COLLECTIONS.USERS, mkWeaver("usr_pay_corrupt", { realName: "孙三", bankCardEncrypted: "enc:v1:corrupted:bad:cipher", bankCardLast4: "9999", weaverNo: "ZJ26103" }));
  for (const [wid, pid, amt] of [["usr_pay_1", "pkg_pay_1", 2800], ["usr_pay_2", "pkg_pay_2", 3200], ["usr_pay_corrupt", "pkg_pay_3", 2500]] as const) {
    await putMany(h5c.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { assignedWeaverId: wid, status: "settled_ready", reviewMode: "skip" })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", trackingNo: `ZT_${pid.toUpperCase()}`, pickedUpAt: h5c.now - 2 * DAY_MS, updatedAt: h5c.now - DAY_MS })],
    ]);
    await postLedgerEntry(h5c.db, { _id: asLedgerEntryId(`accrue:${pid}`), eventType: "pkg_accrue", bizId: pid, memo: "accrue", createdAt: h5c.now - DAY_MS, lines: [{ accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(amt), creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: wid, debitFen: ZERO_FEN, creditFen: asFen(amt) }] });
  }
  const corruptErr = await h5c.adminErr("admin.exportBankPayoutCsv");
  assert.equal(corruptErr.code, ERROR_CODES.FORBIDDEN);
  assert.equal((corruptErr.details as { decryptFailedWeavers?: Array<{ weaverId: string }> } | undefined)?.decryptFailedWeavers?.[0]?.weaverId, "usr_pay_corrupt");
  assert.equal((await h5c.db.find<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, () => true)).length, 0);
  await h5c.db.put(COLLECTIONS.USERS, mkWeaver("usr_pay_corrupt", { realName: "孙三", bankCardEncrypted: undefined, bankCardLast4: undefined, weaverNo: "ZJ26103" }));
  const exp1 = await h5c.admin("admin.exportBankPayoutCsv");
  assert.deepEqual([exp1.payeeCount, exp1.totalAmountFen, exp1.skippedUnboundWeavers[0]], [2, 6000, "usr_pay_corrupt"]);
  assert.ok((await h5c.admin("admin.overview")).openSettlementBatches.some((b: SettlementBatchDoc) => b._id === exp1.batchId && b.status === "exported"));
  assert.equal((await h5c.admin("admin.redownloadBankPayoutCsv", { batchId: exp1.batchId })).csvContent, exp1.csvContent);
  await h5c.admin("admin.voidSettlementBatch", { batchId: exp1.batchId, reason: "重导" });
  assert.equal((await h5c.db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, exp1.batchId))?.status, "voided");
  const exp2 = await h5c.admin("admin.exportBankPayoutCsv", {}, h5c.now + 1000);
  assert.deepEqual(await h5c.admin("admin.confirmBankPayoutPaid", { batchId: exp2.batchId, failedWeaverIds: ["usr_pay_2"], failReasons: { usr_pay_2: "退票" } }, h5c.now + 2000), { paidPayees: 1, failedPayees: 1, settledPackages: 1 });
  assert.deepEqual([
    (await h5c.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pay_1")))?.status,
    (await h5c.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pay_2")))?.status,
    (await h5c.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_pay_2")))?.payableBalanceFen,
  ], ["settled", "settled_ready", 3200]);
  const h5d = createHarness({ db: new InMemoryDb({ worldInvariantOptions: { skipLedgerReplay: true } }) });
  await h5d.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_settle"));
  for (const pid of ["pkg_settle_ok", "pkg_settle_dispute"]) {
    await putMany(h5d.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { assignedWeaverId: "usr_w_settle", status: "signed", reviewMode: "skip", signedAt: h5d.now - 8 * DAY_MS, settleEligibleAt: h5d.now - DAY_MS })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", trackingNo: `ZT_${pid.toUpperCase()}`, pickedUpAt: h5d.now - 9 * DAY_MS, updatedAt: h5d.now - 8 * DAY_MS })],
    ]);
  }
  await h5d.db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_dispute_1", "ord_pkg_settle_dispute", "pkg_settle_dispute", { trigger: "quality_defect", weaverCraftPolicy: "forfeit_craft_only" }));
  const sRes = await sweepSettleEligiblePackages(h5d.db, h5d.now);
  assert.deepEqual([sRes.settledReadyCount, sRes.skippedOpenRefundCount], [1, 1]);
  const acc = (await h5d.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w_settle")))!;
  await h5d.db.put(COLLECTIONS.WEAVER_ACCOUNTS, { ...acc, payableBalanceFen: asFen(99999) });
  await h5d.cron("cron.dailySettleAndReconcile");
  assert.equal(((await h5d.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dailyReconcile"))?.value as Record<string, unknown>)?.ok, false);
  assert.equal((await h5d.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("alert_reconcile_20261125")))?.scene, "daily_reconcile_mismatch");
  const wdDb = new InMemoryDb();
  await wdDb.insert(COLLECTIONS.ORDERS, mkOrder("ord_wd_exp", { status: "unpaid", createdAt: T0 - 30 * MINUTE_MS, updatedAt: T0 - 30 * MINUTE_MS }));
  const faultyDb = wrapDb(wdDb, async (c, f, r, o) => { if (c === COLLECTIONS.PHOTO_REVIEWS) throw new Error("PHOTO_REVIEWS outage"); return wdDb.findWhere(c, f, r, o); });
  const wdRes = await h5d.callOk("cron.fiveMinuteWatchdog", {}, { db: faultyDb, invocationSource: "timer" });
  assert.ok(String(wdRes.errors?.sla ?? "").includes("PHOTO_REVIEWS") && wdRes.unpaidOrders?.closedOrders === 1);
  const coldGov = await runWeeklyGovernance(new InMemoryDb(), T0);
  assert.deepEqual([coldGov.activeWeaverCount, coldGov.recommendOpenRecruitment], [0, false]);
  const hPf = createHarness();
  await hPf.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_pf", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" }));
  await seedDoc(hPf.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pf_d1", { channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", assignedWeaverId: "usr_w_pf", status: "making", itemsSnapshot: [] }));
  await seedDoc(hPf.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pf_d2", { channel: "douyin_online", doudianShopId: "D2", poolTarget: "live", assignedWeaverId: "usr_w_pf", status: "manual_hold", itemsSnapshot: [] }));
  const pf = await hPf.admin("admin.checkWeaverAddressDeletePreflight", { userId: "usr_w_pf" });
  assert.deepEqual([pf.canDelete, pf.inFlightByStatus, pf.blockingShopIds.sort()], [false, { making: 1, manual_hold: 1 }, ["D1", "D2"]]);
  const exitDb = new InMemoryDb();
  await exitDb.put(COLLECTIONS.USERS, mkWeaver("usr_w_live_exit", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" }));
  await requestWeaverExit(exitDb, { weaverId: "usr_w_live_exit", nowUtcMs: T0 });
  const exited = await exitDb.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w_live_exit"));
  assert.deepEqual([exited?.exitStatus, exited?.doudianAddrSyncState, exited?.acceptingOrders], ["exited", "retired", false]);
});

test("Defect #3 regression: explicit weaverNo validates 7-char avoid-4 province short code and rejects arbitrary or mismatched strings", async () => {
  const h = createHarness();
  for (const [id, prov, city] of [["usr_wno_sc1", "四川省", "成都市"], ["usr_wno_sc2", "四川省", "成都市"], ["usr_wno_zj1", "浙江省", "杭州市"]] as const) {
    await h.db.put(COLLECTIONS.USERS, mkWeaver(id, { roles: [], funnelStage: "pending_contract", weaverNo: undefined, pool: undefined, regionCode: prov === "四川省" ? "sw_ygc" : "jzh", cityQuotaKey: `${prov}-${city}`, defaultSendAddrId: `addr_${id}` }));
    await h.db.put(COLLECTIONS.ADDRESSES, mkAddr(`addr_${id}`, id, "weaver_send", { province: prov, city }));
    await h.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(id, { silentPool: prov === "四川省" ? "reserve" : "priority" }));
  }
  for (const bad of ["ZJ26108", "SC26104", "SC26100", "XX26101", "<b>任意串</b>", "WV-JZH-001"]) {
    assert.equal((await h.adminErr("admin.funnelApproveContract", { userId: "usr_wno_sc1", weaverNo: bad, contractVersion: "v2026.11" })).code, ERROR_CODES.VALIDATION_ERROR, `Expected VALIDATION_ERROR for ${bad}`);
  }
  assert.equal((await h.admin<UserDoc>("admin.funnelApproveContract", { userId: "usr_wno_sc1", weaverNo: "SC26108", contractVersion: "v2026.11" })).weaverNo, "SC26108");
  assert.equal((await h.admin<UserDoc>("admin.funnelApproveContract", { userId: "usr_wno_sc2", weaverNo: "", contractVersion: "v2026.11" })).weaverNo, "SC26101");
  assert.equal((await h.admin<UserDoc>("admin.funnelApproveContract", { userId: "usr_wno_zj1", contractVersion: "v2026.11" })).weaverNo, "ZJ26101");
});