import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  asAddressId,
  asFen,
  asOrderId,
  asPackageId,
  asPhotoReviewId,
  asSkuCode,
  asTicketId,
  asUserId,
  asYarnClaimId,
  asYarnCode,
  formatCstWeekKey,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type RecruitFunnelDoc,
  type ReviewDecisionDoc,
  type ReviewerAccountDoc,
  type StyleDoc,
  type SystemConfigDoc,
  type TicketDoc,
  type UserDoc,
  type WeaverStockDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import {
  adminArbitratePhotoReview,
  applyShippedWeaverStatsBatch,
  closeOpenQcReviewsTx,
  commitDouyinImport,
  confirmYarnClaimReceived,
  dispatchPoolTick,
  encryptBankCard,
  exportSupplierCsvAndMarkDispatched,
  getBlindReviewCardForReviewer,
  listPendingReviewsForReviewer,
  passPortfolioAndUnlockExamSample,
  passTrialPhotosToSampleInspect,
  recruitFunnelId,
  redownloadSupplierYarnCsv,
  reversePackageInTx,
  sealAndSubmitShipment,
  submitFinishedWork,
  submitFunnelEntryStep1,
  submitFunnelTrialPhotos,
  submitReviewerDecision,
  sweepPhotoReviewSla,
  upsertReviewerAccount,
  weaverResolveEarlyRefundChoice,
  weaverStockId,
  type DbAdapter,
} from "../index.ts";
import {
  T0,
  TEST_BANK_KEY,
  createHarness,
  mkAddr,
  mkDyRow,
  mkFunnel,
  mkPkg,
  mkRefundRow,
  mkShipment,
  mkSnap,
  mkSticker,
  mkStyle,
  mkWeaver,
  patchDoc,
  putMany,
  seedCatalog,
  seedDoc,
} from "./_helpers.ts";

test("#29 [P1]: completing 1 order increments completedOrderCount by 1 (no double increment) and unifies QC tier ladder (12 -> sampled, 20 + creditScore 100 -> skip, reject resets to required)", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const reviewer = await upsertReviewerAccount(h.db, {
    username: "rev_pr08_29",
    displayName: "盲审员29",
    password: "Password123!",
    nowUtcMs: T0,
  });

  // 1) Weaver completes 1 full order (submit -> reviewer pass -> seal -> shipped) -> completedOrderCount must be +1 (NOT +2!)
  const w1 = mkWeaver("usr_w_pr08_single", {
    pool: "live",
    weaverNo: "ZJ26801",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    creditScore: 100,
    completedOrderCount: 0,
    qcTier: "required",
  });
  const pkg1 = mkPkg("pkg_pr08_single", {
    channel: "douyin_online",
    poolTarget: "live",
    assignedWeaverId: w1._id,
    status: "making",
    queueSeq: 1,
    reviewMode: "required",
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDER_PACKAGES, pkg1],
    [COLLECTIONS.BAG_STICKERS, mkSticker("BAG-PR08-01", w1._id)],
  ]);

  const sub1 = await submitFinishedWork(h.db, {
    packageId: pkg1._id,
    weaverId: w1._id,
    photoSlots: { frontOnScaleCard: "cloud://front_1.jpg", sidePlumpness: "cloud://side_1.jpg" },
    imageHashes: ["h_pr08_1a", "h_pr08_1b"],
    nowUtcMs: T0 + 1000,
  });
  assert.equal(sub1.nextStatus, "photo_review");

  await submitReviewerDecision(h.db, {
    reviewId: sub1.reviewId!,
    reviewerId: reviewer._id,
    verdict: "pass",
    dwellMs: 2500,
    nowUtcMs: T0 + 5000,
  });
  const w1AfterQc = await h.db.get<UserDoc>(COLLECTIONS.USERS, w1._id);
  assert.equal(
    w1AfterQc?.completedOrderCount,
    0,
    "QC approval must NOT increment completedOrderCount (avoid double-counting with shipment)",
  );

  await sealAndSubmitShipment(h.db, {
    packageId: pkg1._id,
    weaverId: w1._id,
    bagStickerCode: "BAG-PR08-01",
    sealedPhotoFileId: "cloud://seal_1.jpg",
    nowUtcMs: T0 + 8000,
  });
  const pkg1Ready = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg1._id))!;
  await applyShippedWeaverStatsBatch(h.db, [{ pkg: pkg1Ready, shippedAtMs: T0 + 10_000 }]);
  const w1AfterShip = await h.db.get<UserDoc>(COLLECTIONS.USERS, w1._id);
  assert.equal(
    w1AfterShip?.completedOrderCount,
    1,
    "Completing 1 order end-to-end must increment completedOrderCount by exactly 1",
  );
  assert.equal(w1AfterShip?.qcTier, "required", "< 10 completed orders must remain required");

  // 2) Weaver at 12 completed orders -> sampled tier (both on dispatchPoolTick & after shipment)
  const w12 = mkWeaver("usr_w_pr08_12", {
    pool: "mp",
    weaverNo: "ZJ26812",
    creditScore: 100,
    completedOrderCount: 12,
    qcTier: undefined,
  });
  const pkg12 = mkPkg("pkg_pr08_12", {
    channel: "mp_wechat",
    poolTarget: "mp",
    status: "waiting_dispatch",
    attemptCount: 0,
    dispatchableAt: T0 - 1000,
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w12],
    [COLLECTIONS.ORDER_PACKAGES, pkg12],
  ]);
  const tick12 = await dispatchPoolTick(h.db, { nowUtcMs: T0 + 20_000 });
  assert.equal(tick12.dispatchedCount, 1);
  const pkg12After = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg12._id);
  assert.equal(pkg12After?.assignedWeaverId, w12._id);
  assert.equal(pkg12After?.reviewMode, "sampled", "12 completed orders must resolve to sampled QC tier");

  // 3) Weaver reaches 20 completed orders with creditScore 100 (<120) -> skip tier (NOT blocked by D+7 creditScore >= 120!)
  const w20 = mkWeaver("usr_w_pr08_20", {
    pool: "mp",
    weaverNo: "ZJ26820",
    creditScore: 100,
    completedOrderCount: 19,
    qcTier: "sampled",
  });
  const pkg20Ship = mkPkg("pkg_pr08_20_ship", {
    channel: "mp_wechat",
    poolTarget: "mp",
    assignedWeaverId: w20._id,
    status: "shipped",
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w20],
    [COLLECTIONS.ORDER_PACKAGES, pkg20Ship],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkg20Ship._id, { status: "in_transit", pickedUpAt: T0 + 30_000 })],
  ]);
  await applyShippedWeaverStatsBatch(h.db, [{ pkg: pkg20Ship, shippedAtMs: T0 + 30_000 }]);
  const w20AfterShip = await h.db.get<UserDoc>(COLLECTIONS.USERS, w20._id);
  assert.equal(w20AfterShip?.completedOrderCount, 20);
  assert.equal(w20AfterShip?.qcTier, "skip", "20 completed orders with creditScore=100 must upgrade to skip tier");

  // Dispatched package for 20-order weaver with creditScore=100 must get reviewMode="skip"
  const pkg20Next = mkPkg("pkg_pr08_20_next", {
    channel: "mp_wechat",
    poolTarget: "mp",
    status: "waiting_dispatch",
    attemptCount: 0,
    dispatchableAt: T0 - 1000,
  });
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w12._id, () => true, (u) => ({ ...u, acceptingOrders: false }));
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w1._id, () => true, (u) => ({ ...u, acceptingOrders: false }));
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkg20Next);
  const tick20 = await dispatchPoolTick(h.db, { nowUtcMs: T0 + 40_000 });
  assert.equal(tick20.dispatchedCount, 1);
  const pkg20NextAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg20Next._id);
  assert.equal(pkg20NextAfter?.assignedWeaverId, w20._id);
  assert.equal(pkg20NextAfter?.reviewMode, "skip", "20-order weaver with creditScore=100 must dispatch with reviewMode=skip");

  // 4) Rejection resets skip weaver back to required until clean orders recover it
  const pkgRej = mkPkg("pkg_pr08_rej", {
    channel: "mp_wechat",
    poolTarget: "mp",
    assignedWeaverId: w20._id,
    status: "making",
    queueSeq: 1,
    reviewMode: "required",
  });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkgRej);
  const subRej = await submitFinishedWork(h.db, {
    packageId: pkgRej._id,
    weaverId: w20._id,
    photoSlots: { frontOnScaleCard: "cloud://front_rej.jpg", sidePlumpness: "cloud://side_rej.jpg" },
    imageHashes: ["h_pr08_rej_a", "h_pr08_rej_b"],
    nowUtcMs: T0 + 50_000,
  });
  await submitReviewerDecision(h.db, {
    reviewId: subRej.reviewId!,
    reviewerId: reviewer._id,
    verdict: "reject",
    partTags: ["五官歪斜"],
    dwellMs: 2500,
    nowUtcMs: T0 + 55_000,
  });
  const w20AfterRej = await h.db.get<UserDoc>(COLLECTIONS.USERS, w20._id);
  assert.equal(w20AfterRej?.qcTier, "required", "Rejection must reset qcTier back to required");
  assert.equal(w20AfterRej?.completedOrderCount, 20, "Rejection must not change completedOrderCount");

  // Already-assigned skip package must also be forced to full QC while weaver is in rejection cooldown
  const pkgQueuedSkip = mkPkg("pkg_pr08_queued_skip", {
    channel: "mp_wechat",
    poolTarget: "mp",
    assignedWeaverId: w20._id,
    status: "making",
    queueSeq: 1,
    reviewMode: "skip",
  });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkgQueuedSkip);
  // Move pkgRej out of queueSeq=1 so pkgQueuedSkip can submit
  await patchDoc<OrderPackageDoc>(h.db, COLLECTIONS.ORDER_PACKAGES, pkgRej._id, { queueSeq: 2 });
  const subQueued = await submitFinishedWork(h.db, {
    packageId: pkgQueuedSkip._id,
    weaverId: w20._id,
    photoSlots: { frontOnScaleCard: "cloud://front_q.jpg", sidePlumpness: "cloud://side_q.jpg" },
    imageHashes: ["h_pr08_q_a", "h_pr08_q_b"],
    nowUtcMs: T0 + 60_000,
  });
  assert.equal(subQueued.nextStatus, "photo_review", "Weaver under recent rejection cooldown must not skip QC");

  // Completing 3 clean shipped orders recovers skip tier for >=20 order weaver
  for (let i = 1; i <= 3; i++) {
    const cleanPkg = mkPkg(`pkg_pr08_rec_${i}`, { channel: "mp_wechat", poolTarget: "mp", assignedWeaverId: w20._id, status: "ready_to_ship" });
    await applyShippedWeaverStatsBatch(h.db, [{ pkg: cleanPkg, shippedAtMs: T0 + 70_000 + i * 1000 }]);
  }
  const w20Recovered = await h.db.get<UserDoc>(COLLECTIONS.USERS, w20._id);
  assert.equal(w20Recovered?.completedOrderCount, 23);
  assert.equal(w20Recovered?.qcTier, "skip", "Clean orders after rejection cooldown must recover skip tier");
});

test("#32 [P1]: SLA-overdue pending photo review surfaces in admin.overview.escalatedReviews with resolved media URLs and admin.arbitratePhotoReview approves cleanly without auto-approve", async () => {
  const resolvedCalls: string[][] = [];
  const h = createHarness({
    now: T0,
    extra: {
      resolveMediaUrls: async (fileIds: readonly string[]) => {
        resolvedCalls.push([...fileIds]);
        return Object.fromEntries(fileIds.map((id) => [id, `https://cdn.example.test/tmp/${encodeURIComponent(id)}`]));
      },
    },
  });
  await seedCatalog(h.db, { now: T0 });
  const weaver = mkWeaver("usr_w_pr08_sla", { pool: "live", weaverNo: "ZJ26832", doudianAddrSyncState: "synced" });
  const pkg = mkPkg("pkg_pr08_sla", {
    channel: "douyin_online",
    poolTarget: "live",
    assignedWeaverId: weaver._id,
    status: "making",
    queueSeq: 1,
    reviewMode: "required",
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ORDER_PACKAGES, pkg],
  ]);

  const sub = await submitFinishedWork(h.db, {
    packageId: pkg._id,
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "cloud://sla_front.jpg", sidePlumpness: "cloud://sla_side.jpg" },
    imageHashes: ["h_sla_1", "h_sla_2"],
    nowUtcMs: T0,
  });
  assert.equal(sub.nextStatus, "photo_review");

  // Before SLA sweep: not yet in escalatedReviews
  const ovBefore = await h.admin<{ escalatedReviews: PhotoReviewDoc[] }>("admin.overview", {}, T0 + HOUR_MS);
  assert.equal(ovBefore.escalatedReviews.some((r) => r._id === sub.reviewId), false);

  // Trigger SLA sweep >2h later: alerts only, NEVER auto-approves, stays pending
  const slaRes = await sweepPhotoReviewSla(h.db, T0 + 3 * HOUR_MS);
  assert.equal(slaRes.autoApproved, 0);
  assert.equal(slaRes.escalatedToAdmin, 1);

  const revAfterSla = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(sub.reviewId!));
  assert.equal(revAfterSla?.status, "pending", "SLA sweep must keep review pending and never auto-approve");
  assert.ok((revAfterSla?.slaAlertedAt ?? 0) > 0, "SLA sweep must stamp slaAlertedAt");

  // admin.overview.escalatedReviews MUST include the SLA-overdue pending review with resolved temp media URLs
  const ovAfter = await h.admin<{ escalatedReviews: PhotoReviewDoc[] }>("admin.overview", {}, T0 + 3 * HOUR_MS + 1000);
  const esc = ovAfter.escalatedReviews.find((r) => r._id === sub.reviewId);
  assert.ok(esc, "admin.overview.escalatedReviews must surface SLA-overdue pending review");
  assert.equal(esc!.status, "pending");
  assert.ok((esc!.slaAlertedAt ?? 0) > 0);
  assert.ok(
    esc!.photoFileIds.every((u) => u.startsWith("https://cdn.example.test/tmp/")),
    "SLA-overdue pending review must have resolved temporary media URLs",
  );
  assert.ok(
    esc!.photoSlots?.frontOnScaleCard.startsWith("https://cdn.example.test/tmp/"),
    "photoSlots URLs must also be resolved",
  );

  // Admin arbitrates cleanly via admin.arbitratePhotoReview -> review approved, pkg -> awaiting_seal
  const arb = await h.admin<{ reviewStatus: string }>(
    "admin.arbitratePhotoReview",
    { reviewId: sub.reviewId!, approve: true },
    T0 + 3 * HOUR_MS + 2000,
  );
  assert.equal(arb.reviewStatus, "approved");
  const pkgAfterArb = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.equal(pkgAfterArb?.status, "awaiting_seal");
  const ovDone = await h.admin<{ escalatedReviews: PhotoReviewDoc[] }>("admin.overview", {}, T0 + 3 * HOUR_MS + 3000);
  assert.equal(ovDone.escalatedReviews.some((r) => r._id === sub.reviewId), false);
});

test("#33 [P1]: multi-SKU photo review exposes full itemsSummary, zero-candidate cold SKU moves to manual_hold on first tick, and multi-SKU partial refund splits only selected child order", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const style2: StyleDoc = mkStyle("TZ-PAPA-01", { name: "天真趴趴·小熊", standardMin: 60 });
  const coldStyle: StyleDoc = mkStyle("TZ-COLD-CERT-01", { name: "冷门限定款", requiresEnrollment: true, standardMin: 90 });
  const reviewer = await upsertReviewerAccount(h.db, {
    username: "rev_pr08_33",
    displayName: "盲审员33",
    password: "Password123!",
    nowUtcMs: T0,
  });
  const weaver = mkWeaver("usr_w_pr08_33", {
    pool: "live",
    weaverNo: "ZJ26833",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    dailyCapacityMin: 300,
  });

  // 1) 2-SKU package photo review includes full itemsSummary on PhotoReviewDoc, reviewer listPending, reviewer getCard, and admin escalatedReviews
  const multiPkg = mkPkg("pkg_pr08_multi_sku", {
    channel: "douyin_online",
    poolTarget: "live",
    assignedWeaverId: weaver._id,
    status: "making",
    queueSeq: 1,
    reviewMode: "required",
    itemsSnapshot: [
      mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), skuName: "天真宝宝·小萨萨", qty: 1 }),
      mkSnap({ skuCode: asSkuCode("TZ-PAPA-01"), skuName: "天真趴趴·小熊", qty: 2 }),
    ],
    totalMin: 210,
  });
  await putMany(h.db, [
    [COLLECTIONS.STYLES, style2],
    [COLLECTIONS.STYLES, coldStyle],
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ORDER_PACKAGES, multiPkg],
  ]);

  const sub = await submitFinishedWork(h.db, {
    packageId: multiPkg._id,
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "cloud://m_front.jpg", sidePlumpness: "cloud://m_side.jpg" },
    imageHashes: ["h_multi_1", "h_multi_2"],
    nowUtcMs: T0,
  });
  const revDoc = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(sub.reviewId!));
  assert.ok(revDoc?.itemsSummary, "PhotoReviewDoc must persist itemsSummary");
  assert.ok(revDoc!.itemsSummary!.includes("TZ-SASA-01") && revDoc!.itemsSummary!.includes("×1"));
  assert.ok(revDoc!.itemsSummary!.includes("TZ-PAPA-01") && revDoc!.itemsSummary!.includes("×2"));

  const pending = await listPendingReviewsForReviewer(h.db, { reviewerId: reviewer._id, nowUtcMs: T0 + 1000 });
  const pendingItem = pending.pendingReviews.find((r) => r._id === sub.reviewId);
  assert.ok(pendingItem?.itemsSummary?.includes("TZ-SASA-01"));
  assert.ok(pendingItem?.itemsSummary?.includes("TZ-PAPA-01"));
  assert.ok(pendingItem?.itemsSummary?.includes("×2"));

  const card = await getBlindReviewCardForReviewer(h.db, { reviewId: sub.reviewId!, reviewerId: reviewer._id });
  assert.ok(card.itemsSummary?.includes("TZ-SASA-01"));
  assert.ok(card.itemsSummary?.includes("TZ-PAPA-01"));

  await sweepPhotoReviewSla(h.db, T0 + 3 * HOUR_MS);
  const ov = await h.admin<{ escalatedReviews: PhotoReviewDoc[] }>("admin.overview", {}, T0 + 3 * HOUR_MS + 1000);
  const adminCard = ov.escalatedReviews.find((r) => r._id === sub.reviewId);
  assert.ok(adminCard?.itemsSummary?.includes("TZ-SASA-01"));
  assert.ok(adminCard?.itemsSummary?.includes("TZ-PAPA-01"));

  // 2) Cold SKU with 0 certified weavers moves directly to manual_hold + admin alert ticket on FIRST dispatchPoolTick
  const coldPkg = mkPkg("pkg_pr08_cold_sku", {
    channel: "douyin_online",
    poolTarget: "live",
    doudianShopId: "D1",
    orderIds: [asOrderId("ord_pr08_cold")],
    externalOrderIds: ["DY_COLD_001"],
    status: "waiting_dispatch",
    attemptCount: 0,
    itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-COLD-CERT-01"), skuName: "冷门限定款", qty: 1 })],
    totalMin: 90,
    dispatchableAt: T0 - 1000,
  });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, coldPkg);
  const coldTick = await dispatchPoolTick(h.db, { nowUtcMs: T0 + 3 * HOUR_MS + 2000 });
  assert.equal(coldTick.movedToManualHold, 1, "Zero-candidate cold SKU must move directly to manual_hold on first tick");
  const coldPkgAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, coldPkg._id);
  assert.equal(coldPkgAfter?.status, "manual_hold");
  const holdTkt = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_dispatch_hold_${coldPkg._id}`));
  assert.ok(holdTkt, "Zero-candidate manual_hold must emit an admin alert ticket");

  // 3) Multi-SKU synthetic partial refund with confirmedExternalOrderIds unpacks refunded child & unfreezes healthy sibling
  const parentId = "698800000000";
  const child1 = `${parentId}_1`;
  const child2 = `${parentId}_2`;
  await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow(child1, { parentExternalOrderId: parentId, skuCode: "TZ-SASA-01" }),
      mkDyRow(child2, { parentExternalOrderId: parentId, skuCode: "TZ-PAPA-01" }),
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 4 * HOUR_MS,
    nowUtcMs: T0 + 3 * HOUR_MS + 5000,
  });
  const mergedPkg = (await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online" }))
    .find((p) => p.externalOrderIds.includes(child1) && p.externalOrderIds.includes(child2));
  assert.ok(mergedPkg, "2-SKU synthetic children under same parent must merge into 1 package");

  const realRefundId = "698800000099";
  await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [mkRefundRow(realRefundId, { parentExternalOrderId: parentId, stage: "confirmed", refundStatus: "refunded" })],
    dispatchableAtMs: T0 + 4 * HOUR_MS,
    nowUtcMs: T0 + 3 * HOUR_MS + 10_000,
  });

  // Confirming with selected confirmedExternalOrderIds=[child1] unpacks child1 and unfreezes healthy sibling child2
  await h.admin(
    "admin.confirmPendingAftersaleRefund",
    { packageId: mergedPkg!._id, confirmedExternalOrderIds: [child1] },
    T0 + 3 * HOUR_MS + 12_000,
  );
  const survivedPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedPkg!._id);
  assert.deepEqual(survivedPkg?.externalOrderIds, [child2], "Only refunded child1 should be split out; healthy child2 must survive");
  assert.equal(survivedPkg?.aftersaleState, undefined, "Surviving healthy sibling package must be unfrozen");
  assert.equal(survivedPkg?.itemsSnapshot.length, 1);
  assert.equal(survivedPkg?.itemsSnapshot[0]?.skuCode, "TZ-PAPA-01");
});

function wrapDbWithFindWhereSpy(inner: DbAdapter) {
  const calls: Array<{ col: string; filter: Record<string, unknown>; options?: { limit?: number; orderBy?: { field: string; direction: string } } }> = [];
  const spyDb: DbAdapter = {
    get: (...args) => inner.get(...args),
    find: (...args) => inner.find(...args),
    findWhere: ((col: Parameters<DbAdapter["findWhere"]>[0], filter: Record<string, unknown>, refine?: unknown, options?: { limit?: number; orderBy?: { field: string; direction: string } }) => {
      calls.push({ col, filter: { ...filter }, ...(options ? { options: { ...options } } : {}) });
      return inner.findWhere(col as never, filter as never, refine as never, options as never);
    }) as DbAdapter["findWhere"],
    insert: (...args) => inner.insert(...args),
    put: (...args) => inner.put(...args),
    atomicUpdate: (...args) => inner.atomicUpdate(...args),
    remove: (...args) => inner.remove(...args),
    transaction: (...args) => inner.transaction(...args),
  };
  const emptyConfigScans = () => calls.filter((c) => c.col === COLLECTIONS.CONFIG && Object.keys(c.filter).length === 0);
  const reset = () => { calls.length = 0; };
  return { spyDb, calls, emptyConfigScans, reset };
}

function mkYarnClaimFixture(id: string, weaverId: string, sendAddrId: string, weekKey: string, o: Partial<YarnClaimDoc> = {}): YarnClaimDoc {
  return {
    _id: asYarnClaimId(id),
    weaverId: asUserId(weaverId),
    weekKey,
    sendAddrId: asAddressId(sendAddrId),
    items: [{ yarnCode: asYarnCode("YARN-WHITE-01"), supplierSkuCode: "JZH-4P-001", qty: 4, unitWeightG: 50, unitCostFen: asFen(400) }],
    totalQty: 4,
    materialsCostFen: asFen(1600),
    shippingFeeFen: asFen(0),
    poolDebitFen: asFen(2040),
    status: "confirmed",
    version: 1,
    createdAt: T0,
    ...o,
  };
}

test("PR-01c: redownloadSupplierYarnCsv covers direct batchId, dispatched/received weekKey variants, multi-batch latest updatedAt + claimIds order, missing manifest, legacy manifest-only, and NOT_FOUND without empty CONFIG scans on normal paths", async () => {
  const weekTime = Date.UTC(2026, 11, 15, 2, 0, 0); // 2026-12-15 CST -> 2026W51
  const weekKey = formatCstWeekKey(weekTime);
  assert.equal(weekKey, "2026W51");

  const h = createHarness({ now: weekTime });
  await seedCatalog(h.db, { now: weekTime });
  const { spyDb, calls, emptyConfigScans, reset } = wrapDbWithFindWhereSpy(h.db);

  const w1 = mkWeaver("usr_w_pr01c_1", { weaverNo: "ZJ26901" });
  const w2 = mkWeaver("usr_w_pr01c_2", { weaverNo: "ZJ26902" });
  const w3 = mkWeaver("usr_w_pr01c_3", { weaverNo: "ZJ26903" });
  const addr1 = mkAddr("addr_pr01c_1", w1._id, "weaver_send", { contactName: "林芳,一线", detail: '西湖区"88号"' });
  const addr2 = mkAddr("addr_pr01c_2", w2._id, "weaver_send", { contactName: "张梅", detail: "拱墅区12号" });
  const addr3 = mkAddr("addr_pr01c_3", w3._id, "weaver_send", { contactName: "王敏", detail: "滨江区66号" });
  const claim1 = mkYarnClaimFixture("yclaim_usr_w_pr01c_1_2026-W51", w1._id, addr1._id, weekKey, { createdAt: weekTime });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.USERS, w2],
    [COLLECTIONS.USERS, w3],
    [COLLECTIONS.ADDRESSES, addr1],
    [COLLECTIONS.ADDRESSES, addr2],
    [COLLECTIONS.ADDRESSES, addr3],
    [COLLECTIONS.YARN_CLAIMS, claim1],
  ]);

  // 1) Export Batch 1 -> manifest gets kind="yarn_export_manifest"; direct batchId redownload matches bytes with 0 CONFIG scans
  const exp1 = await exportSupplierCsvAndMarkDispatched(h.db, { weekKey: "2026W51", nowUtcMs: weekTime + 1000 });
  assert.equal(exp1.exportedClaimCount, 1);
  assert.ok(exp1.csvContent.startsWith("\uFEFF"));
  assert.ok(exp1.csvContent.includes("\r\n"));
  assert.ok(exp1.csvContent.includes('"林芳,一线"'));
  const manifest1 = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `yarnExport_${exp1.exportBatchId}`);
  assert.equal(manifest1?.kind, "yarn_export_manifest");

  reset();
  const byBatch1 = await redownloadSupplierYarnCsv(spyDb, exp1.exportBatchId);
  assert.equal(byBatch1.exportBatchId, exp1.exportBatchId);
  assert.equal(byBatch1.exportedClaimCount, 1);
  assert.equal(byBatch1.csvContent, exp1.csvContent);
  assert.equal(calls.filter((c) => c.col === COLLECTIONS.CONFIG).length, 0, "Direct batchId lookup must not scan CONFIG");

  // 2) WeekKey redownload while dispatched (all 4 format variants) uses YARN_CLAIMS idx_status_weekKey and 0 empty CONFIG scans
  for (const variant of ["2026W51", "2026-W51", "2026-w51", "2026w51"]) {
    reset();
    const res = await redownloadSupplierYarnCsv(spyDb, variant);
    assert.equal(res.exportBatchId, exp1.exportBatchId, `variant ${variant} must resolve Batch 1`);
    assert.equal(res.exportedClaimCount, 1);
    assert.equal(res.csvContent, exp1.csvContent, `variant ${variant} CSV bytes must match exactly`);
    assert.equal(emptyConfigScans().length, 0, `variant ${variant} must not run empty-filter CONFIG scan`);
    assert.ok(
      calls.some((c) => c.col === COLLECTIONS.YARN_CLAIMS && Boolean(c.filter.status) && Boolean(c.filter.weekKey)),
      `variant ${variant} must query YARN_CLAIMS via status + weekKey index`,
    );
  }

  // 3) Transition claim1 to received -> weekKey redownload still matches exact bytes with 0 empty CONFIG scans
  await confirmYarnClaimReceived(h.db, { claimId: claim1._id, weaverId: w1._id, nowUtcMs: weekTime + 2000 });
  reset();
  const afterReceived = await redownloadSupplierYarnCsv(spyDb, "2026-W51");
  assert.equal(afterReceived.exportBatchId, exp1.exportBatchId);
  assert.equal(afterReceived.csvContent, exp1.csvContent);
  assert.equal(emptyConfigScans().length, 0, "received weekKey lookup must not run empty-filter CONFIG scan");

  // Also verify via cloud router action admin.redownloadSupplierYarnCsv
  const viaAdminAction = await h.admin<{ exportBatchId: string; exportedClaimCount: number; csvContent: string }>(
    "admin.redownloadSupplierYarnCsv",
    { exportBatchId: "2026-W51" },
    weekTime + 2500,
  );
  assert.equal(viaAdminAction.exportBatchId, exp1.exportBatchId);
  assert.equal(viaAdminAction.csvContent, exp1.csvContent);

  // 4) Same week multi-batch: Batch 2 exported later with 2 claims; verify latest updatedAt + original claimIds order preserved
  const claim2 = mkYarnClaimFixture("yclaim_usr_w_pr01c_2_2026-W51", w2._id, addr2._id, "2026W51", { createdAt: weekTime + 3000 });
  const claim3 = mkYarnClaimFixture("yclaim_usr_w_pr01c_3_2026-W51", w3._id, addr3._id, "2026-w51", { createdAt: weekTime + 3100 });
  await putMany(h.db, [
    [COLLECTIONS.YARN_CLAIMS, claim2],
    [COLLECTIONS.YARN_CLAIMS, claim3],
  ]);
  const exp2 = await exportSupplierCsvAndMarkDispatched(h.db, { weekKey: "2026-W51", nowUtcMs: weekTime + 5000 });
  assert.equal(exp2.exportBatchId, `${exp1.exportBatchId}_2`);
  assert.equal(exp2.exportedClaimCount, 2);

  // Rewrite Batch 2 manifest with non-alphabetical claimIds order [claim3, claim2] to assert original order is preserved
  const manifest2 = (await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `yarnExport_${exp2.exportBatchId}`))!;
  const reversedPayload = { ...(manifest2.value as Record<string, unknown>), claimIds: [claim3._id, claim2._id] };
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    ...manifest2,
    claimIds: [claim3._id, claim2._id],
    value: reversedPayload,
    updatedAt: weekTime + 6000,
  });

  reset();
  const multiByWeek = await redownloadSupplierYarnCsv(spyDb, "2026W51");
  assert.equal(multiByWeek.exportBatchId, exp2.exportBatchId, "Multi-batch weekKey lookup must pick latest updatedAt batch");
  assert.equal(multiByWeek.exportedClaimCount, 2);
  const multiLines = multiByWeek.csvContent.replace(/^\uFEFF/, "").split("\r\n");
  assert.equal(multiLines.length, 3);
  assert.ok(multiLines[1]!.includes(claim3._id), "Row 1 must preserve manifest claimIds[0] (claim3)");
  assert.ok(multiLines[2]!.includes(claim2._id), "Row 2 must preserve manifest claimIds[1] (claim2)");
  assert.equal(emptyConfigScans().length, 0, "Multi-batch weekKey lookup must not run empty-filter CONFIG scan");

  // Direct batchId for Batch 1 still returns Batch 1 bytes exactly
  reset();
  const stillBatch1 = await redownloadSupplierYarnCsv(spyDb, exp1.exportBatchId);
  assert.equal(stillBatch1.exportBatchId, exp1.exportBatchId);
  assert.equal(stillBatch1.csvContent, exp1.csvContent);
  assert.equal(emptyConfigScans().length, 0);

  // 5) Missing manifest: delete both Batch 1 and Batch 2 manifests while claims still exist
  await h.db.remove(COLLECTIONS.CONFIG, `yarnExport_${exp1.exportBatchId}`);
  await h.db.remove(COLLECTIONS.CONFIG, `yarnExport_${exp2.exportBatchId}`);

  // 5a) Missing manifest queried by direct batchId
  reset();
  const missingByBatch1 = await redownloadSupplierYarnCsv(spyDb, exp1.exportBatchId);
  assert.equal(missingByBatch1.exportBatchId, exp1.exportBatchId);
  assert.equal(missingByBatch1.exportedClaimCount, 1);
  assert.equal(missingByBatch1.csvContent, exp1.csvContent);
  assert.equal(emptyConfigScans().length, 0, "Missing manifest by batchId must not run empty-filter CONFIG scan");

  // 5b) Missing manifest queried by weekKey (picks Batch 2 over Batch 1 even though Batch 1 was received, sorted by _id)
  reset();
  const missingByWeek = await redownloadSupplierYarnCsv(spyDb, "2026-W51");
  assert.equal(missingByWeek.exportBatchId, exp2.exportBatchId);
  assert.equal(missingByWeek.exportedClaimCount, 2);
  const missingLines = missingByWeek.csvContent.replace(/^\uFEFF/, "").split("\r\n");
  assert.ok(missingLines[1]!.includes(claim2._id), "Missing manifest fallback must sort claims by _id ascending");
  assert.ok(missingLines[2]!.includes(claim3._id));
  assert.equal(emptyConfigScans().length, 0, "Missing manifest by weekKey must not run empty-filter CONFIG scan");

  // 6) Legacy manifest-only compatibility (no dispatched/received claims in YARN_CLAIMS)
  // 6a) Legacy manifest WITHOUT `kind` (two batches for 2025W40 + unrelated config docs) -> bounded fallback picks latest updatedAt
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "yarnExport_YARN_2025W40_20251001",
    exportBatchId: "YARN_2025W40_20251001",
    weekKey: "2025W40",
    claimIds: [],
    value: { exportBatchId: "YARN_2025W40_20251001", weekKey: "2025W40", claimIds: [] },
    updatedAt: weekTime - 20 * DAY_MS,
  });
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "yarnExport_YARN_2025W40_20251002",
    exportBatchId: "YARN_2025W40_20251002",
    weekKey: "2025-W40",
    claimIds: [],
    value: { exportBatchId: "YARN_2025W40_20251002", weekKey: "2025-W40", claimIds: [] },
    updatedAt: weekTime - 10 * DAY_MS,
  });
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "unrelated_cfg_newer",
    value: { flag: true },
    updatedAt: weekTime + 100_000,
  });

  reset();
  const legacyOnly = await redownloadSupplierYarnCsv(spyDb, "2025-W40");
  assert.equal(legacyOnly.exportBatchId, "YARN_2025W40_20251002");
  assert.equal(legacyOnly.exportedClaimCount, 0);
  assert.equal(legacyOnly.csvContent, "\uFEFF批次号,申领单号,收件人,手机号,省份,城市,区县,详细地址,供应商标准编码,数量,备注");
  const legacyScans = emptyConfigScans();
  assert.equal(legacyScans.length, 1, "Legacy manifest without kind uses bounded compatibility fallback");
  assert.deepEqual(legacyScans[0]?.options, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 1 });

  // 6b) Manifest-only WITH `kind: "yarn_export_manifest"` -> resolves via idx_kind with 0 empty CONFIG scans
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "yarnExport_YARN_2025W41_20251008",
    kind: "yarn_export_manifest",
    exportBatchId: "YARN_2025W41_20251008",
    weekKey: "2025W41",
    claimIds: [],
    value: { exportBatchId: "YARN_2025W41_20251008", weekKey: "2025W41", claimIds: [] },
    updatedAt: weekTime - 5 * DAY_MS,
  });
  reset();
  const taggedOnly = await redownloadSupplierYarnCsv(spyDb, "2025-W41");
  assert.equal(taggedOnly.exportBatchId, "YARN_2025W41_20251008");
  assert.equal(taggedOnly.exportedClaimCount, 0);
  assert.equal(emptyConfigScans().length, 0, "kind-tagged manifest-only lookup must not run empty-filter CONFIG scan");

  // 7) NOT_FOUND & VALIDATION_ERROR semantics (confirmed/cancelled claims must not satisfy weekKey redownload)
  const confirmedOnlyClaim = mkYarnClaimFixture("yclaim_usr_w_pr01c_1_2026-W52", w1._id, addr1._id, "2026-W52", { status: "confirmed" });
  await seedDoc(h.db, COLLECTIONS.YARN_CLAIMS, confirmedOnlyClaim);
  await assert.rejects(
    () => redownloadSupplierYarnCsv(spyDb, "2026-W52"),
    (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code: string }).code === ERROR_CODES.NOT_FOUND),
  );
  await assert.rejects(
    () => redownloadSupplierYarnCsv(spyDb, "YARN_2099W01_20990101"),
    (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code: string }).code === ERROR_CODES.NOT_FOUND),
  );
  await assert.rejects(
    () => redownloadSupplierYarnCsv(spyDb, "   "),
    (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code: string }).code === ERROR_CODES.VALIDATION_ERROR),
  );
});

test("PR-11a: separates shipment/kept-stock/funnel-portfolio/funnel-trial QC responsibilities, protects kept-stock from SLA & cancel mis-close, enforces cancel-vs-vote tx mutex, and conserves concurrent reviewer stats without extra completedOrderCount", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const r1 = await upsertReviewerAccount(h.db, { username: "rev_pr11a_1", displayName: "审员1", password: "Password123!", nowUtcMs: T0 });
  const r2 = await upsertReviewerAccount(h.db, { username: "rev_pr11a_2", displayName: "审员2", password: "Password123!", nowUtcMs: T0 });
  const weaver = mkWeaver("usr_w_pr11a_qc", {
    pool: "live",
    weaverNo: "ZJ26912",
    doudianAddrSyncState: "synced",
    completedOrderCount: 15,
    qcTier: "required",
  });
  const applicant = mkWeaver("usr_f_pr11a_qc", {
    roles: ["buyer"],
    funnelStage: "apply_entry",
    acceptingOrders: false,
    completedOrderCount: 0,
    qcTier: "required",
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.USERS, applicant],
  ]);

  // 1) Kept-stock QC: SLA sweep alerts idempotently without auto-approve or mis-close; closeOpenQcReviewsTx refuses to mis-close kept-stock review; reject preserves pendingStockQcAt; approve restocks & keeps cancelled_made without touching completedOrderCount/qcTier
  const pkgKept = mkPkg("pkg_pr11a_kept_1", {
    assignedWeaverId: weaver._id,
    status: "making",
    queueSeq: 1,
    earlyRefundPendingAt: T0,
    aftersaleState: "pending_review",
    reviewMode: "required",
  });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkgKept);
  await weaverResolveEarlyRefundChoice(h.db, { packageId: pkgKept._id, weaverId: weaver._id, choice: "keep_as_stock", nowUtcMs: T0 + 100 });
  const keptSub1 = await submitFinishedWork(h.db, {
    packageId: pkgKept._id,
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "cloud://ks_f1.jpg", sidePlumpness: "cloud://ks_s1.jpg" },
    imageHashes: ["h_ks_1a", "h_ks_1b"],
    reviewSlaHours: 2,
    nowUtcMs: T0 + 200,
  });
  const sla1 = await sweepPhotoReviewSla(h.db, T0 + 3 * HOUR_MS);
  const sla2 = await sweepPhotoReviewSla(h.db, T0 + 4 * HOUR_MS);
  assert.deepEqual([sla1.autoApproved, sla1.escalatedToAdmin, sla1.autoClosedCancelled], [0, 1, 0]);
  assert.deepEqual([sla2.autoApproved, sla2.escalatedToAdmin, sla2.autoClosedCancelled], [0, 0, 0], "repeated SLA sweep must be idempotent");
  assert.equal((await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(keptSub1.reviewId!)))?.status, "pending");

  const misClosed = await h.db.transaction((tx) =>
    closeOpenQcReviewsTx(tx, [keptSub1.reviewId!], { decidedBy: "system_test", rejectReason: "误关测试", nowUtcMs: T0 + 4 * HOUR_MS + 100 }),
  );
  assert.equal(misClosed, 0, "closeOpenQcReviewsTx must never mis-close kept-stock QC review");

  // Reject kept-stock QC -> stays cancelled_made + keeps pendingStockQcAt, does NOT touch completedOrderCount/qcTier
  await submitReviewerDecision(h.db, { reviewId: keptSub1.reviewId!, reviewerId: r1._id, verdict: "reject", partTags: ["五官歪斜"], dwellMs: 2500, nowUtcMs: T0 + 4 * HOUR_MS + 200 });
  const pkgKeptAfterRej = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgKept._id))!;
  assert.equal(pkgKeptAfterRej.status, "cancelled_made");
  assert.ok(pkgKeptAfterRej.pendingStockQcAt, "rejected kept-stock QC must preserve pendingStockQcAt for resubmission");
  const wAfterKeptRej = (await h.db.get<UserDoc>(COLLECTIONS.USERS, weaver._id))!;
  assert.equal(wAfterKeptRej.completedOrderCount, 15);
  assert.equal(wAfterKeptRej.qcRejectCooldownOrders, undefined, "kept-stock QC reject must not mutate shipment qcRejectCooldownOrders");

  // Re-submit kept-stock QC and approve -> restocks WEAVER_STOCK, clears pendingStockQcAt, stays cancelled_made, no completedOrderCount increment
  const keptSub2 = await submitFinishedWork(h.db, {
    packageId: pkgKept._id,
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "cloud://ks_f2.jpg", sidePlumpness: "cloud://ks_s2.jpg" },
    imageHashes: ["h_ks_2a", "h_ks_2b"],
    nowUtcMs: T0 + 4 * HOUR_MS + 300,
  });
  await submitReviewerDecision(h.db, { reviewId: keptSub2.reviewId!, reviewerId: r1._id, verdict: "exquisite", dwellMs: 2500, nowUtcMs: T0 + 4 * HOUR_MS + 400 });
  const pkgKeptAfterPass = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgKept._id))!;
  assert.equal(pkgKeptAfterPass.status, "cancelled_made", "kept-stock approval must never push cancelled_made to awaiting_seal/ready_to_ship");
  assert.equal(pkgKeptAfterPass.pendingStockQcAt, undefined);
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(weaver._id, "TZ-SASA-01")))?.availableQty, 1);
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, weaver._id))?.completedOrderCount, 15);

  // 2) Cancel vs Vote strict tx mutex: cancelling a photo_review package blocks racing reviewer vote & admin approval with CAS_CONFLICT and zero stat mutation
  const pkgCancelRace = mkPkg("pkg_pr11a_cancel_race", { assignedWeaverId: weaver._id, status: "making", queueSeq: 1, reviewMode: "required" });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkgCancelRace);
  const raceSub = await submitFinishedWork(h.db, {
    packageId: pkgCancelRace._id,
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "cloud://cr_f.jpg", sidePlumpness: "cloud://cr_s.jpg" },
    imageHashes: ["h_cr_1", "h_cr_2"],
    nowUtcMs: T0 + 5 * HOUR_MS,
  });
  // Cancel package WITHOUT closing review (simulating unclosed race) -> reviewer vote and admin approve MUST throw CAS_CONFLICT & roll back
  await h.db.transaction(async (tx) => {
    const fresh = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgCancelRace._id))!;
    await reversePackageInTx(tx, fresh, { toStatus: "cancelled_made", nowUtcMs: T0 + 5 * HOUR_MS + 100 });
  });
  const r2BeforeCancel = (await h.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, r2._id))!;
  await assert.rejects(
    () => submitReviewerDecision(h.db, { reviewId: raceSub.reviewId!, reviewerId: r2._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 5 * HOUR_MS + 200 }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.CAS_CONFLICT,
  );
  await assert.rejects(
    () => adminArbitratePhotoReview(h.db, { reviewId: raceSub.reviewId!, adminUserId: "usr_admin", approve: true, nowUtcMs: T0 + 5 * HOUR_MS + 250 }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.CAS_CONFLICT,
  );
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgCancelRace._id))?.status, "cancelled_made");
  assert.equal((await h.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, r2._id))?.totalCount, r2BeforeCancel.totalCount);
  assert.equal((await h.db.findWhere<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, { reviewId: asPhotoReviewId(raceSub.reviewId!) })).length, 0);
  // SLA sweep closes the orphaned cancelled review cleanly inside tx
  const slaClose = await sweepPhotoReviewSla(h.db, T0 + 8 * HOUR_MS);
  assert.equal(slaClose.autoClosedCancelled, 1);
  assert.equal((await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(raceSub.reviewId!)))?.status, "rejected");

  // 3) Concurrent reviewer race on same shipment review: exactly 1 succeeds, stats & decisions strictly conserved, qcTier synced to sampled, completedOrderCount unchanged
  const pkgShipRace = mkPkg("pkg_pr11a_ship_race", { assignedWeaverId: weaver._id, status: "making", queueSeq: 1, reviewMode: "required" });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkgShipRace);
  const shipSub = await submitFinishedWork(h.db, {
    packageId: pkgShipRace._id,
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "cloud://sr_f.jpg", sidePlumpness: "cloud://sr_s.jpg" },
    imageHashes: ["h_sr_1", "h_sr_2"],
    nowUtcMs: T0 + 8 * HOUR_MS + 100,
  });
  const [res1, res2] = await Promise.allSettled([
    submitReviewerDecision(h.db, { reviewId: shipSub.reviewId!, reviewerId: r1._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 8 * HOUR_MS + 200 }),
    submitReviewerDecision(h.db, { reviewId: shipSub.reviewId!, reviewerId: r2._id, verdict: "exquisite", dwellMs: 2500, nowUtcMs: T0 + 8 * HOUR_MS + 200 }),
  ]);
  const fulfilled = [res1, res2].filter((r) => r.status === "fulfilled");
  const rejected = [res1, res2].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "exactly 1 concurrent reviewer must win");
  assert.equal(rejected.length, 1, "losing concurrent reviewer must fail with CAS_CONFLICT");
  assert.equal((await h.db.findWhere<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, { reviewId: asPhotoReviewId(shipSub.reviewId!) })).length, 1);
  const r1After = (await h.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, r1._id))!;
  const r2After = (await h.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, r2._id))!;
  assert.equal(r1After.totalCount, r1After.exquisiteCount + r1After.passCount + r1After.rejectCount);
  assert.equal(r2After.totalCount, r2After.exquisiteCount + r2After.passCount + r2After.rejectCount);
  assert.equal(r1After.totalCount + r2After.totalCount, 3, "2 kept-stock decisions + 1 shipment decision = 3 total");
  const wAfterShipQc = (await h.db.get<UserDoc>(COLLECTIONS.USERS, weaver._id))!;
  assert.equal(wAfterShipQc.completedOrderCount, 15, "single shipment QC must not increment completedOrderCount");
  assert.equal(wAfterShipQc.qcTier, "sampled", "15 completed orders must sync qcTier to sampled on shipment QC pass");

  // 4) Funnel portfolio & trial QC responsibilities route through unified boundary without touching completedOrderCount
  await submitFunnelEntryStep1(h.db, {
    userId: applicant._id,
    province: "浙江省",
    city: "杭州市",
    activeRecruitRegions: ["jzh"],
    quizCorrectCount: 9,
    portfolioPhotoFileIds: ["cloud://fp_1.jpg", "cloud://fp_2.jpg", "cloud://fp_3.jpg"],
    nowUtcMs: T0 + 9 * HOUR_MS,
  });
  const f1 = (await h.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(applicant._id)))!;
  await submitReviewerDecision(h.db, { reviewId: f1.portfolioReviewId!, reviewerId: r2._id, verdict: "reject", partTags: ["收口线头"], dwellMs: 2500, nowUtcMs: T0 + 9 * HOUR_MS + 100 });
  assert.equal((await h.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1._id))?.portfolioRejected, true);
  // Resubmit portfolio and pass via admin.funnelPassPortfolio (uses approveFunnelPortfolioReviews + applyFunnelReviewOutcomeTx)
  await submitFunnelEntryStep1(h.db, {
    userId: applicant._id,
    province: "浙江省",
    city: "杭州市",
    activeRecruitRegions: ["jzh"],
    quizCorrectCount: 9,
    portfolioPhotoFileIds: ["cloud://fp_4.jpg", "cloud://fp_5.jpg", "cloud://fp_6.jpg"],
    nowUtcMs: T0 + 9 * HOUR_MS + 200,
  });
  const passPort = await h.admin<{ approvedCount: number }>("admin.funnelPassPortfolio", { userId: applicant._id }, T0 + 9 * HOUR_MS + 300);
  assert.equal(passPort.approvedCount, 1);
  const fAfterPort = (await h.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1._id))!;
  assert.equal(fAfterPort.portfolioRejected, false);
  await passPortfolioAndUnlockExamSample(h.db, { userId: applicant._id, requireApprovedPortfolio: true, nowUtcMs: T0 + 9 * HOUR_MS + 400 });
  const trSub = await submitFunnelTrialPhotos(h.db, { userId: applicant._id, frontPhotoFileId: "cloud://ft_f.jpg", sidePhotoFileId: "cloud://ft_s.jpg", nowUtcMs: T0 + 9 * HOUR_MS + 500 });
  await passTrialPhotosToSampleInspect(h.db, applicant._id, T0 + 9 * HOUR_MS + 600);
  assert.equal((await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(trSub.reviewId)))?.status, "approved");
  assert.equal((await h.db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, f1._id))?.stage, "sample_inspect");
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, applicant._id))?.completedOrderCount, 0, "funnel QC must never increment completedOrderCount");
});

test("PR-08a: payoutDraft & sensitive draft fields never leak into ordinary profile responses and QC cooldown survives profile edits", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const card = encryptBankCard("6214830012349988", TEST_BANK_KEY);
  const wId = asUserId("usr_pr08a_leak");
  const leakPayload = {
    payoutDraft: { bankCardNo: "6214830012349988", realName: "草稿隐私", idCardNo: "330102199001019999" },
    payoutAccountDraft: { iban: "SECRET_DRAFT_ACCT" },
    bankCardDraft: "6214830012349988",
    bankCardNo: "6214830012349988",
  };
  await putMany(h.db, [
    [COLLECTIONS.USERS, {
      ...mkWeaver(wId, {
        phone: "13980001111", weaverOpenid: "oid_w_pr08a_leak", buyerOpenid: "oid_b_pr08a_leak",
        roles: ["buyer", "weaver"], weaverNo: "ZJ26601", realName: "沈敏", pool: "mp", funnelStage: "approved",
        acceptingOrders: true, dailyCapacityMin: 300, completedOrderCount: 20, qcTier: "skip",
        bankName: "工商银行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4, idCardHash: "sha256_pr08a_secret_hash",
        savedYarnDraft: { "YARN-WHITE-01": 3 },
      }),
      ...leakPayload,
    } as UserDoc],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_leak", wId, "weaver_send", { province: "浙江省", city: "杭州市" })],
  ]);

  const forbiddenProfileKeys = ["payoutDraft", "payoutAccountDraft", "bankCardDraft", "bankCardNo", "bankCardEncrypted", "idCardHash", "savedYarnDraft"] as const;
  const assertCleanProfile = (label: string, obj: Record<string, unknown>) => {
    const raw = JSON.stringify(obj);
    assert.equal(raw.includes("6214830012349988"), false, `${label} must not leak plain card`);
    assert.equal(raw.includes("SECRET_DRAFT_ACCT"), false, `${label} must not leak draft account`);
    assert.equal(raw.includes("sha256_pr08a_secret_hash"), false, `${label} must not leak idCardHash`);
    for (const k of forbiddenProfileKeys) {
      assert.equal(k in obj, false, `${label} must not expose key "${k}"`);
    }
  };

  const buyerLogin = await h.buyer<{ user: Record<string, unknown> }>("oid_b_pr08a_leak", "auth.login", {}, T0 + 10);
  assertCleanProfile("buyer auth.login", buyerLogin.user);

  const weaverLogin = await h.weaver<{ user: Record<string, unknown> }>("oid_w_pr08a_leak", "auth.login", {}, T0 + 20);
  assertCleanProfile("weaver auth.login", weaverLogin.user);
  assert.deepEqual([weaverLogin.user.hasBankCard, weaverLogin.user.bankCardMasked], [true, "**** **** **** 9988"]);

  const dash = await h.weaver<{ user: Record<string, unknown>; yarnSummary: { savedYarnDraft: Record<string, number> } }>("oid_w_pr08a_leak", "weaver.dashboard", {}, T0 + 30);
  assertCleanProfile("weaver.dashboard.user", dash.user);
  assert.deepEqual(dash.yarnSummary.savedYarnDraft, { "YARN-WHITE-01": 3 }, "weaver.dashboard yarnSummary.savedYarnDraft remains intact");

  const acceptResp = await h.weaver<Record<string, unknown>>("oid_w_pr08a_leak", "weaver.setAcceptingOrders", { acceptingOrders: true }, T0 + 40);
  assertCleanProfile("weaver.setAcceptingOrders", acceptResp);

  const upsertResp = await h.admin<{ user: Record<string, unknown> }>("admin.upsertWeaverProfile", {
    userId: wId, phone: "13980001111", realName: "沈敏改", weaverNo: "ZJ26601", pool: "mp",
    sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "隐私防护路1号" },
  }, T0 + 50);
  assertCleanProfile("admin.upsertWeaverProfile.user", upsertResp.user);

  const statusResp = await h.admin<Record<string, unknown>>("admin.manageWeaverStatus", { userId: wId, creditScore: 105 }, T0 + 60);
  assertCleanProfile("admin.manageWeaverStatus", statusResp);

  const poolResp = await h.admin<Record<string, unknown>>("admin.promoteWeaverPool", { userId: wId, pool: "live", markSynced: false }, T0 + 70);
  assertCleanProfile("admin.promoteWeaverPool", poolResp);

  const syncResp = await h.admin<Record<string, unknown>>("admin.syncWeaverDoudianAddress", { userId: wId, state: "synced" }, T0 + 80);
  assertCleanProfile("admin.syncWeaverDoudianAddress", syncResp);

  const signId = asUserId("usr_pr08a_sign_leak");
  const adminSignId = asUserId("usr_pr08a_admin_sign_leak");
  await putMany(h.db, [
    [COLLECTIONS.USERS, {
      ...mkWeaver(signId, {
        phone: "13980002222", weaverOpenid: "oid_w_pr08a_sign", weaverNo: undefined, pool: undefined,
        doudianShopId: undefined, doudianAddrSyncState: undefined, funnelStage: "pending_contract", acceptingOrders: false,
        cityQuotaKey: "浙江省-杭州市", regionCode: "jzh", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4, realName: "签约防漏",
      }),
      ...leakPayload,
    } as UserDoc],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_sign_leak", signId, "weaver_send", { province: "浙江省", city: "杭州市" })],
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(signId, { stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1 })],
    [COLLECTIONS.USERS, {
      ...mkWeaver(adminSignId, {
        phone: "13980002223", weaverOpenid: "oid_w_pr08a_asign", weaverNo: undefined, pool: undefined,
        doudianShopId: undefined, doudianAddrSyncState: undefined, funnelStage: "pending_contract", acceptingOrders: false,
        cityQuotaKey: "浙江省-杭州市", regionCode: "jzh", bankCardEncrypted: "   ", realName: "空格防误判",
      }),
      ...leakPayload,
    } as UserDoc],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr08a_asign_leak", adminSignId, "weaver_send", { province: "浙江省", city: "杭州市" })],
    [COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(adminSignId, { stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1 })],
  ]);
  const signResp = await h.weaver<Record<string, unknown>>("oid_w_pr08a_sign", "weaver.signContract", { contractVersion: "v2026.12" }, T0 + 90);
  assertCleanProfile("weaver.signContract", signResp);
  const adminSignResp = await h.admin<Record<string, unknown>>("admin.funnelApproveContract", { userId: adminSignId, contractVersion: "v2026.12" }, T0 + 95);
  assertCleanProfile("admin.funnelApproveContract", adminSignResp);
  assert.deepEqual([adminSignResp.hasBankCard, adminSignResp.bankCardMasked], [false, undefined]);

  const reviewer = await upsertReviewerAccount(h.db, { username: "rev_pr08a_cd", displayName: "冷却盲审", password: "Password123!", nowUtcMs: T0 + 100 });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr08a_cd_rej", { channel: "mp_wechat", poolTarget: "mp", assignedWeaverId: wId, status: "making", queueSeq: 1, reviewMode: "required" }));
  const sub = await submitFinishedWork(h.db, {
    packageId: asPackageId("pkg_pr08a_cd_rej"), weaverId: wId,
    photoSlots: { frontOnScaleCard: "cloud://cd/f.jpg", sidePlumpness: "cloud://cd/s.jpg" },
    imageHashes: ["h_cd_1", "h_cd_2"], nowUtcMs: T0 + 110,
  });
  await submitReviewerDecision(h.db, { reviewId: sub.reviewId!, reviewerId: reviewer._id, verdict: "reject", partTags: ["收口线头"], dwellMs: 2500, nowUtcMs: T0 + 120 });
  await h.admin("admin.upsertWeaverProfile", {
    userId: wId, phone: "13980001111", realName: "沈敏改", weaverNo: "ZJ26601", pool: "live", doudianAddrSyncState: "synced",
    sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "隐私防护路1号" },
  }, T0 + 130);
  const wAfterEdit = (await h.db.get<UserDoc>(COLLECTIONS.USERS, wId))!;
  assert.deepEqual([wAfterEdit.qcTier, wAfterEdit.qcRejectCooldownOrders, wAfterEdit.completedOrderCount], ["required", 3, 20]);
  for (let i = 1; i <= 3; i++) {
    const cleanPkg = mkPkg(`pkg_pr08a_cd_clean_${i}`, { channel: "mp_wechat", poolTarget: "mp", assignedWeaverId: wId, status: "ready_to_ship" });
    await applyShippedWeaverStatsBatch(h.db, [{ pkg: cleanPkg, shippedAtMs: T0 + 200 + i * 10 }]);
  }
  const wRecovered = (await h.db.get<UserDoc>(COLLECTIONS.USERS, wId))!;
  assert.deepEqual([wRecovered.qcTier, wRecovered.qcRejectCooldownOrders, wRecovered.completedOrderCount], ["skip", undefined, 23]);
});
