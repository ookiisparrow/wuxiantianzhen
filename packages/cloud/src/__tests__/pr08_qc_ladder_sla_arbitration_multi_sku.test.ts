import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  asOrderId,
  asPackageId,
  asPhotoReviewId,
  asSkuCode,
  asTicketId,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type StyleDoc,
  type TicketDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  applyShippedWeaverStatsBatch,
  commitDouyinImport,
  dispatchPoolTick,
  getBlindReviewCardForReviewer,
  listPendingReviewsForReviewer,
  sealAndSubmitShipment,
  submitFinishedWork,
  submitReviewerDecision,
  sweepPhotoReviewSla,
  upsertReviewerAccount,
} from "../index.ts";
import {
  T0,
  createHarness,
  mkDyRow,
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
