import test from "node:test";
import assert from "node:assert/strict";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, asFen, asLedgerEntryId, asOrderId, asPackageId, type ExternalOrderIndexDoc, type LedgerEntryDoc, type OrderDoc, type OrderPackageDoc, type ShipmentDoc, type UserDoc, type WeaverStockDoc, asSkuCode, asTrackingNo, asYarnCode } from "@wxtz/shared";
import { CircuitBreaker, InMemoryDb, buildCustomerMergeKey, buildDoudianAddressTodos, buildDoudianAddressTodosDetailed, buildDoudianDispatchQueue, commitDouyinImport, commitPaidStockReservationStrict, compactWeaverQueue, confirmDouyinPickupCancelled, confirmPackageSigned, createMockExternalPorts, dispatchCloudAction, dispatchPoolTick, externalOrderIndexId, getDoudianCopilotStateSnapshot, getHeadPatternForWeaver, getTypedConfig, handleKuaidi100Webhook, importDouyinLogisticsCsv, ledgerKeyShipFee, mergeSystemConfig, previewDouyinImport, reconcileDouyinShippingBills, recordAutoReshipOutcome, releaseMakingOrderVoluntarily, reserveReadyStock, respondDispatchOffer, scheduleMpPickupForShipment, shipmentId, signAdminJwt, submitFinishedWork, sweepOffersAndStalledPackages, sweepPendingWeChatShippingUploads, sweepSettleEligiblePackages, weaverStockId, type DbAdapter, type WeChatShippingPort } from "../index.ts";
import { T0, mkAddr, mkDyRow, mkOrder, mkPayment, mkPkg, mkRefund, mkReview, mkShipment, mkSnap, mkStock, mkStyle, mkWeaver, patchDoc, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

test("S-01 & C-01: parentExternalOrderId index fallback (refund/unfreeze/logistics) and corrupted Excel order IDs", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const badPrev = await previewDouyinImport(db, { orderRows: [mkDyRow("6.91e18", { maskedName: "王*", maskedPhone: "138****1234" }), mkDyRow("6912345678901230000", { maskedName: "李*", maskedPhone: "138****5678" })], confirmZeroRefundsToday: true });
  assert.equal(badPrev.valid, false); assert.equal(badPrev.blockingErrors.length, 2);
  await assert.rejects(() => importDouyinLogisticsCsv(db, { rows: [{ externalOrderId: "6912345678901230000", trackingNo: "YT000111222" }], nowUtcMs: T0 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  const parentId = "6941000000000000900", sub1 = "6941000000000000901", sub2 = "6941000000000000902";
  const sameParentRes = await commitDouyinImport(db, { orderRows: [mkDyRow(sub1, { parentExternalOrderId: parentId, maskedName: "林*", maskedPhone: "136****1111" }), mkDyRow(sub2, { parentExternalOrderId: parentId, province: "上海市", city: "上海市", maskedName: "周*", maskedPhone: "137****2222" })], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + HOUR_MS, nowUtcMs: T0 });
  assert.equal(sameParentRes.createdPackages, 1); assert.equal(sameParentRes.mergedOrders, 1);
  const idx1 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", sub1));
  const idx2 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", sub2));
  assert.equal(idx1?.parentExternalOrderId, parentId); assert.equal(idx2?.parentExternalOrderId, parentId);
  assert.equal(idx1?.packageId, idx2?.packageId);
  const sharedPkgId = idx1!.packageId;
  assert.equal((await commitDouyinImport(db, { orderRows: [], refundRows: [{ externalOrderId: parentId, refundStatus: "refunding", stage: "pending_review", reason: "主单发起售后" }], dispatchableAtMs: T0 + HOUR_MS, nowUtcMs: T0 + 1000 })).pendingReviewHeld, 2);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, sharedPkgId))?.aftersaleState, "pending_review");
  assert.equal((await commitDouyinImport(db, { orderRows: [], refundRows: [], closedRefundExternalIds: [parentId], dispatchableAtMs: T0 + HOUR_MS, nowUtcMs: T0 + 2000 })).autoUnfrozenCount, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, sharedPkgId))?.aftersaleState, undefined);
  await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, sharedPkgId, (p) => ({ ...p, status: "ready_to_ship", version: p.version + 1 }));
  const logRes = await importDouyinLogisticsCsv(db, { rows: [{ externalOrderId: parentId, trackingNo: "JT888000111222", carrierCode: "JITU", pickedUpAtMs: T0 + 5000 }], nowUtcMs: T0 + 6000 });
  assert.equal(logRes.shippedUpdated, 1); assert.equal(logRes.notFoundIds.length, 0);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, sharedPkgId))?.status, "shipped");
});

test("S-02 & C-08: getTypedConfig / mergeSystemConfig merge defaults and masked phones never collide", async () => {
  const db = new InMemoryDb();
  const doudianCfg = await getTypedConfig(db, "doudian");
  assert.equal(doudianCfg.presaleCoolMin, 120); assert.equal(doudianCfg.spotCoolMin, 30);
  await mergeSystemConfig(db, "doudian", { presaleCoolMin: 60 }, T0);
  assert.equal((await getTypedConfig(db, "doudian")).presaleCoolMin, 60); assert.equal((await getTypedConfig(db, "doudian")).spotCoolMin, 30);
  await assert.rejects(() => mergeSystemConfig(db, "dispatch", { dispatchStart: "22:00" }, T0), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  const okDisp = await mergeSystemConfig(db, "dispatch", { dispatchStart: "09:00" }, T0);
  assert.equal(okDisp.value.dispatchStart, "09:00"); assert.equal(okDisp.value.dispatchEnd, "21:00");
  await seedCatalog(db, { now: T0 });
  for (const [phone, a, b] of [["1**********", "6941000000000000101", "6941000000000000102"], ["000****1234", "6941000000000000103", "6941000000000000104"], ["138****12", "6941000000000000105", "6941000000000000106"]] as const) {
    assert.notEqual(buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: phone, externalOrderId: a }), buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: phone, externalOrderId: b }));
  }
  const imp = await commitDouyinImport(db, {
    orderRows: [
      mkDyRow("6941000000000000201", { maskedName: "王*", maskedPhone: "1**********" }),
      mkDyRow("6941000000000000202", { maskedName: "王*", maskedPhone: "1**********" }),
      mkDyRow("6941000000000000203", { parentExternalOrderId: "6941000000000000200", maskedName: "张*", maskedPhone: "139****5678" }),
      mkDyRow("6941000000000000204", { parentExternalOrderId: "6941000000000000200", maskedName: "张*", maskedPhone: "139****5678" }),
    ],
    confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0,
  });
  assert.equal(imp.createdPackages, 3); assert.equal(imp.mergedOrders, 1);
});

test("S-03: cancel_pickup_pending routes to urgentCancelShipments, aftersale excluded from reship, and CAS shipment transition", async () => {
  const db = new InMemoryDb(), w = mkWeaver("usr_w_s03", { pool: "live", doudianAddrSyncState: "synced", weaverNo: "ZJ26003" });
  await db.insert(COLLECTIONS.USERS, w);
  const seed = async (id: string, ext: string, sStatus: ShipmentDoc["status"], extraPkg?: Partial<OrderPackageDoc>, extraShip?: Partial<ShipmentDoc>) => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg(id, { channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w._id, externalOrderIds: [ext], ...extraPkg }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(id, { fulfillMode: "douyin_online", status: sStatus, carrierCode: "YUNDA", reshipRequestedAt: T0 - HOUR_MS, ...extraShip }));
  };
  await seed("pkg_cancel_pu", "6941000000000000301", "pickup_scheduled", { aftersaleState: "cancel_pickup_pending" }, { trackingNo: asTrackingNo("YD301000111") });
  await seed("pkg_pending_rev", "6941000000000000302", "pickup_scheduled", { aftersaleState: "pending_review" }, { trackingNo: asTrackingNo("YD302000111") });
  await seed("pkg_ok_reship", "6941000000000000303", "pickup_scheduled", {}, { trackingNo: asTrackingNo("YD303000111") });
  const snap = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: T0 });
  assert.deepEqual(snap.urgentCancelShipments.map((u) => u.packageId), ["pkg_cancel_pu"]);
  assert.deepEqual(snap.autoReshipTasks.map((t) => t.packageId), ["pkg_ok_reship"]);
  await assert.rejects(() => recordAutoReshipOutcome(db, { packageId: "pkg_pending_rev", newTrackingNo: "JT999888777", nowUtcMs: T0 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  await seed("pkg_cancelled_ship", "6941000000000000304", "cancelled", {}, { trackingNo: asTrackingNo("YD304000111"), reshipRequestedAt: undefined });
  await assert.rejects(() => recordAutoReshipOutcome(db, { packageId: "pkg_cancelled_ship", newTrackingNo: "JT999888778", nowUtcMs: T0 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  const okRes = await recordAutoReshipOutcome(db, { packageId: "pkg_ok_reship", failedCarrierCode: "YUNDA", newTrackingNo: "JT999888779", newCarrierCode: "JITU", nowUtcMs: T0 });
  assert.equal(okRes.shipment.status, "pickup_scheduled"); assert.equal(okRes.shipment.trackingNo, "JT999888779"); assert.equal(okRes.shipment.autoReshipCount, 1); assert.equal(okRes.shipment.reshipRequestedAt, undefined);
});

test("S-06: earlyRefundPendingAt guards across fulfillment/dispatch/queue and merged-package partial refund split", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_s06", { pool: "live", doudianAddrSyncState: "synced", weaverNo: "ZJ26006" });
  await db.insert(COLLECTIONS.USERS, w);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_er_sub", { status: "making", assignedWeaverId: w._id, queueSeq: 1, earlyRefundPendingAt: T0 - 5 * MINUTE_MS }));
  await assert.rejects(() => submitFinishedWork(db, { packageId: "pkg_er_sub", weaverId: w._id, photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" }, imageHashes: ["h1", "h2"], nowUtcMs: T0 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.equal((await releaseMakingOrderVoluntarily(db, { packageId: "pkg_er_sub", weaverId: w._id, nowUtcMs: T0 + 20 * HOUR_MS })).penaltyApplied, 0);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_er_sub")))?.status, "cancelled_full");
  const stallPromptAt = Date.UTC(2026, 10, 25, 2, 0, 0), reclaimNow = Date.UTC(2026, 10, 25, 9, 0, 0);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_er_stall", { status: "making", assignedWeaverId: w._id, queueSeq: 1, earlyRefundPendingAt: stallPromptAt - HOUR_MS, stallPromptedAt: stallPromptAt, acceptedAt: stallPromptAt - 25 * HOUR_MS, lastProgressAt: stallPromptAt - 25 * HOUR_MS }));
  assert.equal((await sweepOffersAndStalledPackages(db, reclaimNow)).reclaimedStalls, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_er_stall")))?.status, "cancelled_full");
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_er_wait", { channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", dispatchableAt: T0, earlyRefundPendingAt: T0 }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_er_rts", { channel: "douyin_online", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w._id, externalOrderIds: ["6941000000000000601"], earlyRefundPendingAt: T0 }));
  assert.equal((await dispatchPoolTick(db, { nowUtcMs: T0 })).dispatchedCount, 0);
  assert.equal((await buildDoudianDispatchQueue(db, { nowUtcMs: T0 })).length, 0);
  const imp = await commitDouyinImport(db, { orderRows: [mkDyRow("6941000000000000611", { parentExternalOrderId: "6941000000000000610", maskedName: "陈*", maskedPhone: "138****6611" }), mkDyRow("6941000000000000612", { parentExternalOrderId: "6941000000000000610", maskedName: "陈*", maskedPhone: "138****6611" })], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 });
  assert.equal(imp.createdPackages, 1); assert.equal(imp.mergedOrders, 1);
  const mergedPkgId = (await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6941000000000000611")))!.packageId;
  await commitDouyinImport(db, { orderRows: [], refundRows: [{ externalOrderId: "6941000000000000611", refundStatus: "refunding", stage: "pending_review" }], dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 + 1000 });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedPkgId))?.aftersaleState, "pending_review");
  await commitDouyinImport(db, { orderRows: [], refundRows: [{ externalOrderId: "6941000000000000611", refundStatus: "refunded" }], dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 + 2000 });
  const surviving = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedPkgId);
  assert.deepEqual(surviving?.externalOrderIds, ["6941000000000000612"]); assert.equal(surviving?.aftersaleState, undefined); assert.equal(surviving?.aftersaleOrderIds, undefined);
  assert.equal((await commitDouyinImport(db, { orderRows: [mkDyRow("6941000000000000621", { parentExternalOrderId: "6941000000000000620", maskedName: "赵*", maskedPhone: "138****6622" }), mkDyRow("6941000000000000622", { parentExternalOrderId: "6941000000000000620", maskedName: "赵*", maskedPhone: "138****6622" })], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 + 3000 })).mergedOrders, 1);
  const mergedPkg2Id = (await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6941000000000000621")))!.packageId;
  await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, mergedPkg2Id, (p) => ({ ...p, status: "ready_to_ship", assignedWeaverId: w._id, version: p.version + 1 }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(mergedPkg2Id, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD621000111" }));
  const cpRes = await commitDouyinImport(db, { orderRows: [], refundRows: [{ externalOrderId: "6941000000000000621", refundStatus: "refunded" }], dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0 + 4000 });
  assert.deepEqual(cpRes.cancelPickupPendingPackageIds, [mergedPkg2Id]);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedPkg2Id))?.aftersaleState, "cancel_pickup_pending");
});

test("S-11: importDouyinLogisticsCsv replacing trackingNo clears reshipRequestedAt and increments autoReshipCount", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_s11", { pool: "live", doudianAddrSyncState: "synced", weaverNo: "ZJ26011" });
  await db.insert(COLLECTIONS.USERS, w);
  const extId = "6941000000000001101";
  await commitDouyinImport(db, { orderRows: [mkDyRow(extId, { maskedName: "孙*", maskedPhone: "138****1101" })], confirmZeroRefundsToday: true, dispatchableAtMs: T0, nowUtcMs: T0 });
  const pkgId = (await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extId)))!.packageId;
  await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, pkgId, (p) => ({ ...p, status: "ready_to_ship", assignedWeaverId: w._id, version: p.version + 1 }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "OLD_TRACK_01", carrierCode: "YUNDA", reshipRequestedAt: T0 + 1000, reshipReason: "快递员未上门", autoReshipCount: 0 }));
  await importDouyinLogisticsCsv(db, { rows: [{ externalOrderId: extId, trackingNo: "OLD_TRACK_01", carrierCode: "YUNDA" }], nowUtcMs: T0 + 2000 });
  const sameShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
  assert.ok(sameShip?.reshipRequestedAt); assert.equal(sameShip?.autoReshipCount, 0);
  await importDouyinLogisticsCsv(db, { rows: [{ externalOrderId: extId, trackingNo: "NEW_TRACK_02", carrierCode: "JITU" }], nowUtcMs: T0 + 3000 });
  const newShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
  assert.equal(newShip?.trackingNo, "NEW_TRACK_02"); assert.equal(newShip?.reshipRequestedAt, undefined); assert.equal(newShip?.autoReshipCount, 1);
  assert.equal((await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: T0 + 4000 })).autoReshipTasks.length, 0);
});

test("S-13: Kuaidi100 ambiguous timeout preserves thirdOrderId retry key and webhook rejects stale taskId across all branches", async () => {
  const db = new InMemoryDb(), w = mkWeaver("usr_w_s13");
  await putMany(db, [
    [COLLECTIONS.USERS, w], [COLLECTIONS.ADDRESSES, mkAddr("addr_send_13", w._id, "weaver_send")], [COLLECTIONS.ADDRESSES, mkAddr("addr_recv_13", "usr_buyer_13", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_s13", { receiverAddrId: "addr_recv_13" })], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s13", { orderIds: ["ord_s13"], status: "ready_to_ship", assignedWeaverId: w._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s13", { status: "ready_to_ship", senderAddrId: "addr_send_13", receiverAddrId: "addr_recv_13", pickupRetryCount: 0 })],
  ]);
  const seenThirdOrderIds: string[] = [], ports = createMockExternalPorts();
  let callIdx = 0;
  ports.logistics.scheduleDoorstepPickup = async (req) => {
    seenThirdOrderIds.push(req.thirdOrderId ?? ""); callIdx++;
    if (callIdx === 1) { const e = new Error("The operation was aborted due to timeout"); e.name = "AbortError"; throw e; }
    if (callIdx === 2) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "快递100业务受理失败 (bOrder, code=400): 重复单号", { returnCode: "400" });
    return { taskId: "task_new_13", orderId: "ord_new_13", carrierCode: "yuantong", trackingNo: "YT130001" };
  };
  const r1 = await scheduleMpPickupForShipment(db, "pkg_s13", ports.logistics, T0);
  assert.equal(r1.scheduled, false); assert.equal(r1.retries, 0);
  const r2 = await scheduleMpPickupForShipment(db, "pkg_s13", ports.logistics, T0 + 1000);
  assert.equal(r2.scheduled, false); assert.equal(r2.retries, 0); assert.equal(r2.movedToManualHold, true);
  assert.deepEqual(seenThirdOrderIds, ["pkg_s13_r0", "pkg_s13_r0"]);
  await putMany(db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_s13_b", { receiverAddrId: "addr_recv_13" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s13_b", { orderIds: ["ord_s13_b"], status: "ready_to_ship", assignedWeaverId: w._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_s13_b", { status: "ready_to_ship", senderAddrId: "addr_send_13", receiverAddrId: "addr_recv_13", pickupRetryCount: 0 })],
  ]);
  const seenB: string[] = [];
  let bIdx = 0;
  ports.logistics.scheduleDoorstepPickup = async (req) => {
    seenB.push(req.thirdOrderId ?? ""); bIdx++;
    if (bIdx === 1) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "快递100业务受理失败 (bOrder, code=400): 地址超区", { returnCode: "400" });
    return { taskId: "task_new_13", orderId: "ord_new_13", carrierCode: "yuantong", trackingNo: "YT130001" };
  };
  assert.equal((await scheduleMpPickupForShipment(db, "pkg_s13_b", ports.logistics, T0 + 1500)).retries, 1);
  assert.equal((await scheduleMpPickupForShipment(db, "pkg_s13_b", ports.logistics, T0 + 2000)).scheduled, true);
  assert.deepEqual(seenB, ["pkg_s13_b_r0", "pkg_s13_b_r1"]);
  for (const state of ["picked_up", "signed", "lost", "settled_fee", "pickup_failed", "cancelled"] as const) {
    const stale = await handleKuaidi100Webhook(db, { packageId: "pkg_s13_b", taskId: "task_old_superseded", state, shippingCostFen: 700, nowUtcMs: T0 + 3000 });
    assert.equal(stale.handled, false); assert.equal(stale.shipmentStatus, "pickup_scheduled"); assert.equal(stale.packageStatus, "ready_to_ship");
  }
  assert.equal(await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_s13_b")), null);
});

test("F-04: 2-day Douyin bill dedup (per-line & composite) and Kuaidi100 ledger fee delta after early signoff & repricing", async () => {
  const db = new InMemoryDb();
  await putMany(db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_b1")], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_b1", { orderIds: ["ord_b1"], status: "shipped", assignedWeaverId: "usr_w1" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_b1", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "TRK_B1" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_b2")], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_b2", { orderIds: ["ord_b2"], status: "shipped", assignedWeaverId: "usr_w1" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_b2", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "TRK_B2" })],
  ]);
  await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_B1", totalCostFen: 350, billKey: "TRK_B1|id:L1" }], nowUtcMs: T0 });
  await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_B1", totalCostFen: 350, billKey: "TRK_B1|id:L1" }, { trackingNo: "TRK_B1", totalCostFen: 43, billKey: "TRK_B1|id:L2" }], nowUtcMs: T0 + DAY_MS });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_b1")))?.shippingCostFen, 393);
  await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_B2", totalCostFen: 350, billKey: "K1" }], nowUtcMs: T0 });
  await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_B2", totalCostFen: 393, billKey: "K1;K2" }], nowUtcMs: T0 + DAY_MS });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_b2")))?.shippingCostFen, 393);
  assert.equal((await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_B2", totalCostFen: 350, billKey: "K1" }, { trackingNo: "TRK_B2", totalCostFen: 43, billKey: "K2" }], nowUtcMs: T0 + 2 * DAY_MS })).updatedCount, 0);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_b2")))?.shippingCostFen, 393);
  await putMany(db, [[COLLECTIONS.ORDERS, mkOrder("ord_f04a")], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_f04a", { orderIds: ["ord_f04a"], status: "shipped", assignedWeaverId: "usr_w1" })], [COLLECTIONS.SHIPMENTS, mkShipment("pkg_f04a", { status: "in_transit", kuaidi100TaskId: "t_f04a" })]]);
  await confirmPackageSigned(db, { packageId: "pkg_f04a", signedAtMs: T0 + HOUR_MS, now: T0 + HOUR_MS });
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04a", taskId: "t_f04a", state: "signed", shippingCostFen: 600, nowUtcMs: T0 + 2 * HOUR_MS });
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_f04a")))?.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM)?.debitFen, 600);
  await putMany(db, [[COLLECTIONS.ORDERS, mkOrder("ord_f04b")], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_f04b", { orderIds: ["ord_f04b"], status: "ready_to_ship", assignedWeaverId: "usr_w1" })], [COLLECTIONS.SHIPMENTS, mkShipment("pkg_f04b", { status: "pickup_scheduled", kuaidi100TaskId: "t_f04b" })]]);
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04b", taskId: "t_f04b", state: "picked_up", shippingCostFen: 600, nowUtcMs: T0 + HOUR_MS });
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04b", taskId: "t_f04b", state: "signed", shippingCostFen: 800, nowUtcMs: T0 + 2 * HOUR_MS });
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04b", taskId: "t_f04b", state: "settled_fee", shippingCostFen: 800, nowUtcMs: T0 + 3 * HOUR_MS });
  const sumShipFee = async (pkgId: string) => (await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: pkgId })).reduce((sum, e) => sum + e.lines.reduce((s, l) => (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM ? s + (l.debitFen as number) - (l.creditFen as number) : s), 0), 0);
  assert.equal(await sumShipFee("pkg_f04b"), 800);
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("ship_fee_adj:pkg_f04b:800")))?.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID)?.creditFen, 200);
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04b", taskId: "t_f04b", state: "settled_fee", shippingCostFen: 750, nowUtcMs: T0 + 4 * HOUR_MS });
  assert.equal(await sumShipFee("pkg_f04b"), 750);
});

test("F-07: weaverStock QC + core-style gate, unfreezing shipped/signed withdrawn aftersales, and stale pending_review guard", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-TRIAL-01", { riskClass: "trial" }));
  const w = mkWeaver("usr_w_f07", { pool: "live", doudianAddrSyncState: "synced" });
  await db.insert(COLLECTIONS.USERS, w);
  const exts = ["6941000000000000701", "6941000000000000702", "6941000000000000703", "6941000000000000704", "6941000000000000705"] as const;
  await commitDouyinImport(db, { orderRows: exts.map((id, i) => mkDyRow(id, { skuCode: i === 1 ? "TZ-TRIAL-01" : "TZ-SASA-01", maskedName: `${"甲乙丙丁戊"[i]}*`, maskedPhone: `138****070${i + 1}` })), confirmZeroRefundsToday: true, dispatchableAtMs: T0, nowUtcMs: T0 });
  const [pMaking, pTrialRts, pCoreHoldQc, pSigned, pCancelPu] = (await Promise.all(exts.map(async (id) => (await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", id)))!.packageId))) as unknown as [string, string, string, string, string];
  await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, pMaking, (p) => ({ ...p, status: "making", assignedWeaverId: w._id, acceptedAt: T0 - HOUR_MS, version: p.version + 1 }));
  await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, pTrialRts, (p) => ({ ...p, status: "ready_to_ship", assignedWeaverId: w._id, acceptedAt: T0 - HOUR_MS, version: p.version + 1 }));
  await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, pCoreHoldQc, (p) => ({ ...p, status: "manual_hold", assignedWeaverId: w._id, acceptedAt: T0 - HOUR_MS, version: p.version + 1 }));
  await db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_f07_ok", { targetId: pCoreHoldQc, weaverId: w._id, status: "approved" }));
  await db.seedBatch(async () => {
    await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, pSigned, (p) => ({ ...p, status: "signed", assignedWeaverId: w._id, signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS, aftersaleState: "signed_return_pending", aftersaleOrderIds: [exts[3]], version: p.version + 1 }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pSigned, { fulfillMode: "douyin_online", status: "signed", trackingNo: "YT_F07_SIGNED_01", carrierCode: "yuantong", pickedUpAt: T0 - 9 * DAY_MS }));
  });
  await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, pCancelPu, (p) => ({ ...p, status: "ready_to_ship", assignedWeaverId: w._id, aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: [exts[4]], version: p.version + 1 }));
  await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [
      { externalOrderId: exts[0], refundStatus: "refunded" }, { externalOrderId: exts[1], refundStatus: "refunded" },
      { externalOrderId: exts[2], refundStatus: "refunded" }, { externalOrderId: exts[4], refundStatus: "refunding", stage: "pending_review" },
    ],
    closedRefundExternalIds: [exts[3]], dispatchableAtMs: T0, nowUtcMs: T0 + 1000,
  });
  const coreStock = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(coreStock?.availableQty, 1); assert.equal(coreStock?.items[0]?.sourcePkgId, pCoreHoldQc);
  assert.equal(await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-TRIAL-01")), null);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pCancelPu)))?.aftersaleState, "cancel_pickup_pending");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pSigned)))?.aftersaleState, undefined);
  assert.equal((await sweepSettleEligiblePackages(db, T0 + 2000)).settledReadyCount, 1);
});

test("F-08: dispatchPoolTick atomically reserves ready stock on offer, releases on reject/timeout and manual_hold", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_f08", { pool: "live", doudianAddrSyncState: "synced" });
  await db.insert(COLLECTIONS.USERS, w);
  await db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-01"));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_f08_1", { channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0, dispatchableAt: T0 }));
  assert.equal((await dispatchPoolTick(db, { nowUtcMs: T0 })).dispatchedCount, 1);
  const stk1 = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(stk1?.availableQty, 0); assert.equal(stk1?.reservedQty, 1);
  assert.equal((await reserveReadyStock(db, { weaverId: w._id, skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_steal"), qty: 1, nowUtcMs: T0 + 500 })).reserved, false);
  await respondDispatchOffer(db, { packageId: "pkg_f08_1", weaverId: w._id, action: "reject", nowUtcMs: T0 + 1000 });
  const stk2 = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(stk2?.availableQty, 1); assert.equal(stk2?.reservedQty, 0);
  await db.seedBatch(async () => {
    const stkId = weaverStockId(w._id, "TZ-SASA-01");
    await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_f08_mh", { status: "paid", reservedStockDocId: stkId }));
    await reserveReadyStock(db, { weaverId: w._id, skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_f08_mh"), qty: 1, nowUtcMs: T0 });
    await commitPaidStockReservationStrict(db, { orderId: asOrderId("ord_f08_mh"), packageId: asPackageId("pkg_f08_mh"), stockDocId: stkId, qty: 1, nowUtcMs: T0 });
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_f08_mh", { orderIds: ["ord_f08_mh"], status: "waiting_dispatch", attemptCount: 5, dispatchableAt: T0 }));
  });
  assert.equal((await dispatchPoolTick(db, { nowUtcMs: T0 + 2000, maxDispatchAttempts: 5 })).movedToManualHold, 2);
  const stk3 = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(stk3?.availableQty, 1); assert.equal(stk3?.reservedQty, 0);
});

test("C-07: cold_evicted weavers are excluded from Doudian address-add todos", async () => {
  const db = new InMemoryDb();
  const weavers: UserDoc[] = [
    mkWeaver("usr_w_pend", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "pending_sync", weaverNo: "ZJ26101" }),
    mkWeaver("usr_w_dirty", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "dirty_addr_changed", weaverNo: "ZJ26102" }),
    mkWeaver("usr_w_cold", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "cold_evicted", weaverNo: "ZJ26103" }),
    mkWeaver("usr_w_sync", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", weaverNo: "ZJ26104" }),
  ];
  assert.deepEqual(buildDoudianAddressTodos(weavers, "D1").map((t) => t.userId), ["usr_w_pend", "usr_w_dirty"]);
  assert.deepEqual((await buildDoudianAddressTodosDetailed(db, weavers, "D1")).map((t) => t.userId), ["usr_w_pend", "usr_w_dirty"]);
});

test("C-09: compactWeaverQueue retries up to 8x on CAS conflict; getHeadPatternForWeaver & watchdog self-heal headless queues", async () => {
  const baseDb = new InMemoryDb(), w = mkWeaver("usr_w_c09");
  await seedCatalog(baseDb, { now: T0 });
  await baseDb.insert(COLLECTIONS.USERS, w);
  await seedDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c09_a", { assignedWeaverId: w._id, status: "making", queueSeq: 2, acceptedAt: T0 }));
  await seedDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c09_b", { assignedWeaverId: w._id, status: "making", queueSeq: 3, acceptedAt: T0 + 1000 }));
  let remainingConflicts = 4;
  const flakyDb: DbAdapter = {
    get: (c, id) => baseDb.get(c, id), find: (c, p) => baseDb.find(c, p), findWhere: (c, f, r, o) => baseDb.findWhere(c, f, r, o),
    insert: (c, d) => baseDb.insert(c, d), put: (c, d) => baseDb.put(c, d), remove: (c, id) => baseDb.remove(c, id), transaction: (fn) => baseDb.transaction(fn),
    async atomicUpdate(c, id, g, m) { if (remainingConflicts > 0 && c === COLLECTIONS.ORDER_PACKAGES && id === "pkg_c09_a") { remainingConflicts--; return { updated: false, doc: null }; } return baseDb.atomicUpdate(c, id, g, m); },
  };
  await compactWeaverQueue(flakyDb, w._id, T0 + 2000);
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_c09_a")))?.queueSeq, 1);
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_c09_b")))?.queueSeq, 2);
  await assert.rejects(() => getHeadPatternForWeaver(baseDb, { packageId: "pkg_c09_b", weaverId: w._id, nowUtcMs: T0 + 3000 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  await patchDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, "pkg_c09_a", (p) => ({ ...p, status: "photo_review", queueSeq: undefined, version: p.version + 1 }));
  await assert.rejects(() => getHeadPatternForWeaver(baseDb, { packageId: "pkg_c09_b", weaverId: w._id, nowUtcMs: T0 + 3500 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  await patchDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, "pkg_c09_a", (p) => ({ ...p, status: "ready_to_ship", queueSeq: undefined, version: p.version + 1 }));
  assert.equal((await getHeadPatternForWeaver(baseDb, { packageId: "pkg_c09_b", weaverId: w._id, nowUtcMs: T0 + 4000 })).pattern.skuCode, "TZ-SASA-01");
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_c09_b")))?.queueSeq, 1);
  const w2 = mkWeaver("usr_w_c09b");
  await baseDb.insert(COLLECTIONS.USERS, w2);
  await seedDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c09_wd", { assignedWeaverId: w2._id, status: "making", queueSeq: 2, acceptedAt: T0 }));
  await sweepOffersAndStalledPackages(baseDb, T0 + 5000);
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_c09_wd")))?.queueSeq, 1);
});

test("Q-04: anti-starvation in WeChat shipping upload sweep, settle sweep, and dispatchPoolTick urgency sort", async () => {
  const db = new InMemoryDb(), w = mkWeaver("usr_w_q04", { pool: "live", doudianAddrSyncState: "synced", dailyCapacityMin: 2000 });
  await seedCatalog(db, { now: T0 });
  await db.insert(COLLECTIONS.USERS, w);
  await db.insert(COLLECTIONS.USERS, { ...mkWeaver("usr_buyer_q04"), roles: ["buyer"], buyerOpenid: "oid_b_q04" });
  for (let i = 0; i < 35; i++) {
    const pid = `pkg_wx_auto_${i}`;
    await db.seedBatch(async () => {
      await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { buyerUserId: "usr_buyer_q04", orderIds: [`ord_${pid}`], status: "shipped" }));
      await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "in_transit", trackingNo: `AUTO_${i}`, carrierCode: "auto", wxShippingSyncStatus: "pending", updatedAt: T0 + i }));
    });
  }
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_wx_real", { buyerUserId: "usr_buyer_q04", orderIds: ["ord_wx_real"], status: "shipped" }));
    await db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_wx_real", { wxTransactionId: "WX_TX_REAL", status: "paid" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_wx_real", { status: "in_transit", trackingNo: "YT_REAL_36", carrierCode: "yuantong", wxShippingSyncStatus: "pending", updatedAt: T0 + 1000 }));
  });
  const uploadedTracks: string[] = [];
  const mockWxShip: WeChatShippingPort = { uploadMiniProgramShippingInfo: async (req) => { uploadedTracks.push(req.trackingNo); return { uploaded: true }; } };
  assert.equal((await sweepPendingWeChatShippingUploads(db, mockWxShip, T0 + 2000)).uploadedCount, 1);
  assert.deepEqual(uploadedTracks, ["YT_REAL_36"]);
  for (let i = 0; i < 15; i++) {
    const pid = `pkg_disp_${i}`;
    await db.seedBatch(async () => {
      await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { assignedWeaverId: w._id, status: "signed", signedAt: T0 - 9 * DAY_MS, settleEligibleAt: T0 - 2 * DAY_MS + i, ...(i < 10 ? { aftersaleState: "signed_return_pending" as const } : {}) }));
      await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", trackingNo: `YT_DISP_${i}`, carrierCode: "yuantong", pickedUpAt: T0 - 10 * DAY_MS }));
      if (i >= 10) await db.insert(COLLECTIONS.REFUNDS, mkRefund(`ref_disp_${i}`, `ord_${pid}`, pid, { status: "pending_review" }));
    });
  }
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_clean_settle", { assignedWeaverId: w._id, status: "signed", signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_clean_settle", { status: "signed", trackingNo: "YT_CLEAN_SETTLE", carrierCode: "yuantong", pickedUpAt: T0 - 9 * DAY_MS }));
  });
  const settleSweep = await sweepSettleEligiblePackages(db, T0, { limit: 5 });
  assert.equal(settleSweep.settledReadyCount, 1); assert.equal(settleSweep.skippedOpenRefundCount, 15);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_clean_settle")))?.status, "settled_ready");
  const db3 = new InMemoryDb();
  await seedCatalog(db3, { now: T0 });
  await db3.insert(COLLECTIONS.USERS, mkWeaver("usr_w_q04c", { pool: "live", doudianAddrSyncState: "synced", dailyCapacityMin: 2000 }));
  for (let i = 0; i < 6; i++) {
    await seedDoc(db3, COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_frz_${i}`, { channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0, dispatchableAt: T0 - 10 * HOUR_MS + i, aftersaleState: "pending_review" }));
    await seedDoc(db3, COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_norm_${i}`, { channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0, dispatchableAt: T0 - 5 * HOUR_MS + i }));
  }
  await seedDoc(db3, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_urgent_mrd", { channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0, dispatchableAt: T0, promisedShipDeadlineAt: T0 + 18 * HOUR_MS, doudianRiskTags: ["明日达"] }));
  assert.equal((await dispatchPoolTick(db3, { nowUtcMs: T0, maxWaitingPerTick: 2, maxSimultaneousOffersPerWeaver: 1 })).dispatchedCount, 1);
  assert.equal((await db3.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_urgent_mrd")))?.status, "offered");
});

test("Q-06: CircuitBreaker excludes VALIDATION_ERROR, enforces single half_open probe, and ignores stale generation completions", async () => {
  let clock = T0;
  const cb = new CircuitBreaker({ name: "kd100_test", failureThreshold: 2, cooldownMs: 5000, now: () => clock });
  for (let i = 0; i < 5; i++) await assert.rejects(() => cb.execute(async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "bad address"); }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  assert.equal(cb.getState().state, "closed"); assert.equal(cb.getState().consecutiveFailures, 0);
  for (let i = 0; i < 2; i++) await assert.rejects(() => cb.execute(async () => { throw new Error("ETIMEDOUT"); }));
  assert.equal(cb.getState().state, "open");
  clock += 6000;
  let releaseProbe!: () => void, probeCalls = 0, secondFnCalled = false;
  const probeGate = new Promise<void>((r) => { releaseProbe = r; });
  const p1 = cb.execute(async () => { probeCalls++; await probeGate; return "probe_ok"; });
  await assert.rejects(() => cb.execute(async () => { secondFnCalled = true; return "should_not_run"; }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR && e.details?.state === "half_open");
  assert.equal(secondFnCalled, false); assert.equal(probeCalls, 1);
  releaseProbe();
  assert.equal(await p1, "probe_ok"); assert.equal(cb.getState().state, "closed");
  for (let i = 0; i < 2; i++) await assert.rejects(() => cb.execute(async () => { throw new Error("502"); }));
  assert.equal(cb.getState().state, "open");
  clock += 6000;
  let rejectStale!: (err: Error) => void;
  const stalePromise = cb.execute(() => new Promise<never>((_, rej) => { rejectStale = rej; }));
  assert.equal(cb.getState().state, "half_open");
  cb.reset(); assert.equal(cb.getState().state, "closed");
  rejectStale(new Error("stale_timeout"));
  await assert.rejects(() => stalePromise, /stale_timeout/);
  assert.equal(cb.getState().state, "closed"); assert.equal(cb.getState().consecutiveFailures, 0);
});

test("Wave1 P0-1/P0-2/P1-1: config env precedence, merged-pkg partial cancel split, and cross-weaver stock release", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts();
  await seedCatalog(db, { now: T0, products: true });
  assert.equal((await getTypedConfig(db, "payment")).mchId, undefined);
  assert.equal((await getTypedConfig(db, "finance")).legalEntityId, undefined);
  assert.equal((await getTypedConfig(db, "yarn")).shippingFeeInProvFen, undefined);
  await mergeSystemConfig(db, "yarn", { shippingFeeFen: 180 }, T0);
  await mergeSystemConfig(db, "finance", { monthlyRevenueTaxAlertFen: 7_500_000 }, T0);
  const adminTok = signAdminJwt({ sub: "usr_admin_w1", role: "admin", exp: T0 + HOUR_MS }, "s_w1_test_secret_min32_1234567890");
  const snapRes = (await dispatchCloudAction({ db, ports, adminJwtSecret: "s_w1_test_secret_min32_1234567890", adminToken: adminTok, legalEntityId: "ltd", wxpayMchId: "MCH_PROD_999", nowUtcMs: T0 }, "admin.getSettingsSnapshot", {})) as any;
  assert.equal(snapRes.ok, true); assert.equal(snapRes.data.entity.legalEntityId, "ltd"); assert.equal(snapRes.data.entity.activeMchId, "MCH_PROD_999");
  assert.equal(snapRes.data.yarn.shippingFeeInProvFen, 180); assert.equal(snapRes.data.yarn.shippingFeeCrossProvFen, 180);
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_w_part", { weaverNo: "ZJ26801", pool: "live" }));
  for (const n of [1, 2]) {
    await db.insert(COLLECTIONS.ORDERS, mkOrder(`ord_part_${n}`, { channel: "douyin_online", externalOrderId: `DY_PART_${n}` }));
  }
  const snap60 = [mkSnap({ qty: 2, standardMin: 60, yarnBomSnapshot: [{ yarnCode: asYarnCode("YARN-WHITE-01"), consumedG: 20 }], materialCostFen: asFen(300), yarnPoolAccrualFen: asFen(400) })];
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_merged_part", { channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: "usr_w_part", orderIds: ["ord_part_1", "ord_part_2"], externalOrderIds: ["DY_PART_1", "DY_PART_2"], itemsSnapshot: snap60, totalMin: 120, aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: ["DY_PART_1"] }));
  for (const n of [1, 2]) {
    await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", `DY_PART_${n}`), orderId: asOrderId(`ord_part_${n}`), packageId: asPackageId("pkg_merged_part"), createdAt: T0 });
  }
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_merged_part", { fulfillMode: "douyin_online", status: "pickup_scheduled" }));
  const cancelSplit = await confirmDouyinPickupCancelled(db, { packageId: "pkg_merged_part", outcome: "cancelled", adminUserId: "usr_adm", nowUtcMs: T0 + 1000 });
  assert.equal(cancelSplit.outcome, "cancelled"); assert.equal(cancelSplit.package.status, "manual_hold");
  assert.deepEqual(cancelSplit.package.orderIds, ["ord_part_2"]); assert.deepEqual(cancelSplit.package.externalOrderIds, ["DY_PART_2"]); assert.equal(cancelSplit.package.itemsSnapshot[0]?.qty, 1);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_part_1")))?.status, "refunded"); assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_part_2")))?.status, "paid");
  assert.equal((await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_part", "TZ-SASA-01")))?.availableQty, 1);
  const db2 = new InMemoryDb();
  await seedCatalog(db2, { now: T0, products: true });
  await putMany(db2, [
    [COLLECTIONS.USERS, mkWeaver("usr_w_a", { weaverNo: "ZJ26802", acceptingOrders: false })], [COLLECTIONS.USERS, mkWeaver("usr_w_b", { weaverNo: "ZJ26803", acceptingOrders: true, pool: "mp" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_x_re", { status: "paid", reservedStockDocId: weaverStockId("usr_w_a", "TZ-SASA-01") })],
    [COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_a", "TZ-SASA-01", { availableQty: 0, reservedQty: 1, reservations: [{ orderId: asOrderId("ord_x_re"), packageId: asPackageId("pkg_x_re"), qty: 1, expireAt: T0 + HOUR_MS, paid: true }] })],
    [COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_b", "TZ-SASA-01")], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_x_re", { status: "waiting_dispatch", orderIds: ["ord_x_re"], itemsSnapshot: [{ ...snap60[0]!, qty: 1 }], totalMin: 60 })],
  ]);
  await dispatchPoolTick(db2, { nowUtcMs: T0 + 2000 });
  const stockA = await db2.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_a", "TZ-SASA-01"));
  const stockB = await db2.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_b", "TZ-SASA-01"));
  assert.equal(stockA?.reservedQty, 0); assert.equal(stockA?.availableQty, 1); assert.equal(stockB?.availableQty, 0); assert.equal(stockB?.reservedQty, 1);
});