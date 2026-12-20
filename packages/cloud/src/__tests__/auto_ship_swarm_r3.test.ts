import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, asFen, asPackageId, asTicketId,
  classifyDoudianPreDispatchAction, computeDoudianPickupSchedule, evaluateFourDispatchGates,
  inferEnvStageFromUrl, parseDouyinSpreadsheetBuffer,
  type DispatchOfferDoc, type ExternalOrderIndexDoc, type LedgerEntryDoc, type OrderDoc, type OrderPackageDoc,
  type ShipmentDoc, type TicketDoc, type UserDoc, type WeaverStockDoc, asOrderId, asSkuCode,
} from "@wxtz/shared";
import {
  InMemoryDb, buildDoudianAddressTodos, commitDouyinImport, confirmDouyinPickupCancelled,
  createMockExternalPorts, dispatchOfferId, dispatchPoolTick, externalOrderIndexId, handleKuaidi100Webhook,
  importDouyinLogisticsCsv, reconcileDouyinShippingBills, registerCancelledPackageToWeaverStock,
  requestMpBuyerRefund, resolveInTransitReturn, scheduleMpPickupForShipment, sealAndSubmitShipment,
  shipmentId, submitReviewerDecision, sweepOffersAndStalledPackages, sweepPendingWeChatShippingUploads,
  upsertReviewerAccount, weaverReportCourierNoShow, weaverStockId, weaverVerifyWaybillByTrackingNo,
  WxCloudDbAdapter,
} from "../index.ts";
import {
  T0, createHarness, makeMockWxDb, mkAddr, mkDyRow, mkOffer, mkOrder, mkPkg, mkReview, mkShipment,
  mkSticker, mkStock, mkWeaver, patchDoc, putMany, seedCatalog,
} from "./_helpers.ts";

function buildStoredZip(entries: Array<{ name: string; content: Buffer }>): Uint8Array {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const data = e.content;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, data);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);
    offset += local.length + data.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]));
}

test("R3-M1-03 & M1-04 & M1-06 & M1-07 & M1-11: child refund isolation, synthetic child batch refund, existing-order address update hold, multi-shard zip merge & spotCoolMin", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });

  // M1-03: Child C1 refunded must NOT kill distinct healthy sibling C2 sharing parent P100
  const parentId = "6950000000000010100";
  const c1 = "6950000000000010101";
  const c2 = "6950000000000010102";
  await commitDouyinImport(h.db, {
    orderRows: [mkDyRow(c2, { parentExternalOrderId: parentId })],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0,
  });
  const resM103 = await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [{ externalOrderId: c1, parentExternalOrderId: parentId, refundStatus: "refunded", stage: "confirmed" }],
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 1000,
  });
  assert.equal(resM103.cancelledPreMake, 0);
  const c2Idx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", c2));
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, c2Idx!.packageId))?.status, "confirming");

  // M1-04 + E2-a: Same-batch synthetic children _1/_2 with 1 unmatched real child refund must hold in manual_hold + pending_review + critical ticket (never enter confirming, never destroy unrefunded sibling); 2 matching child refunds cancel all 2
  const parentSynth = "6950000000000020101";
  const resM104Partial = await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow(`${parentSynth}_1`, { parentExternalOrderId: parentSynth }),
      mkDyRow(`${parentSynth}_2`, { parentExternalOrderId: parentSynth }),
    ],
    refundRows: [{ externalOrderId: "6950000000000020199", parentExternalOrderId: parentSynth, refundStatus: "refunded", stage: "confirmed" }],
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 2000,
  });
  assert.equal(resM104Partial.cancelledPreMake, 0);
  assert.equal(resM104Partial.heldForRiskReview, 2);
  const synthIdx1 = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", `${parentSynth}_1`));
  const synthPkg1 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, synthIdx1!.packageId);
  assert.equal(synthPkg1?.status, "manual_hold");
  assert.equal(synthPkg1?.aftersaleState, "pending_review");
  const synthTicket1 = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_dy_ambig_synth_ref_${synthPkg1!._id}`));
  assert.equal(synthTicket1?.alertSeverity, "critical");

  const parentSynthFull = "6950000000000020201";
  const resM104Full = await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow(`${parentSynthFull}_1`, { parentExternalOrderId: parentSynthFull }),
      mkDyRow(`${parentSynthFull}_2`, { parentExternalOrderId: parentSynthFull }),
    ],
    refundRows: [
      { externalOrderId: "6950000000000020291", parentExternalOrderId: parentSynthFull, refundStatus: "refunded", stage: "confirmed" },
      { externalOrderId: "6950000000000020292", parentExternalOrderId: parentSynthFull, refundStatus: "refunded", stage: "confirmed" },
    ],
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 2500,
  });
  assert.equal(resM104Full.cancelledPreMake, 2);
  assert.equal(resM104Full.createdPackages, 0);

  // M1-06: Existing confirming order address/risk change triggers manual_hold + alert & tag classification
  assert.equal(classifyDoudianPreDispatchAction({ doudianRiskTags: ["平台风控/拦截"] }), "hold_for_review");
  assert.equal(classifyDoudianPreDispatchAction({ doudianRiskTags: ["修改地址"] }), "hold_for_review");
  const addrExt = "6950000000000040001";
  await commitDouyinImport(h.db, {
    orderRows: [mkDyRow(addrExt, { province: "浙江省", city: "杭州市" })],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 3000,
  });
  await commitDouyinImport(h.db, {
    orderRows: [mkDyRow(addrExt, { province: "新疆维吾尔自治区", city: "乌鲁木齐市", doudianRiskTags: ["已改地址"], buyerNote: "帮改地址" })],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 4000,
  });
  const addrIdx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", addrExt));
  const addrPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, addrIdx!.packageId);
  assert.equal(addrPkg?.status, "manual_hold");
  assert.equal(addrPkg?.buyerProvince, "新疆维吾尔自治区");
  assert.ok(addrPkg?.doudianRiskTags?.includes("已改地址"));

  // M1-07: Multi-shard .zip merges all .csv files instead of silently dropping shard 2
  const header = "子订单编号,主订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n";
  const zipBytes = buildStoredZip([
    { name: "orders_part1.csv", content: Buffer.from(`${header}6950000000000050001,6950000000000050001,TZ-SASA-01,1,49.00,浙江省,杭州市,李*,138****5001\n`, "utf8") },
    { name: "orders_part2.csv", content: Buffer.from(`${header}6950000000000050002,6950000000000050002,TZ-SASA-01,1,49.00,浙江省,杭州市,王*,138****5002\n`, "utf8") },
  ]);
  const bundle = parseDouyinSpreadsheetBuffer(zipBytes, "orders_bundle.zip", (b) => zlib.inflateRawSync(b));
  assert.equal(bundle.kind, "orders");
  assert.equal(bundle.orderRows?.length, 2);

  // M1-11: admin.commitDouyinCsv auto-applies spotCoolMin (30m) for <=48h deadline spot orders
  const spotExt = "6950000000000090001";
  await h.admin("admin.commitDouyinCsv", {
    orderRows: [mkDyRow(spotExt, { promisedShipDeadlineAt: T0 + 24 * HOUR_MS })],
    confirmZeroRefundsToday: true,
  }, T0);
  const spotIdx = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", spotExt));
  const spotPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, spotIdx!.packageId);
  assert.equal(spotPkg?.dispatchableAt, T0 + 30 * MINUTE_MS);
});

test("R3-M2-01 & M2-03 & M2-04 & M2-05: multi-item stock restock, shop-scoped dispatch hold/region lock, urgent post-17:50 schedule & address todos", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });

  // M2-01: registerCancelledPackageToWeaverStock aggregates duplicate SKU items
  const multiSkuPkg = mkPkg("pkg_m201", {
    assignedWeaverId: "usr_w_m201",
    status: "cancelled_made",
    itemsSnapshot: [
      { skuCode: asSkuCode("TZ-SASA-01"), skuName: "sasa", qty: 1, standardMin: 90, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(0), saleType: "made_to_order" },
      { skuCode: asSkuCode("TZ-SASA-01"), skuName: "sasa", qty: 2, standardMin: 90, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(0), saleType: "made_to_order" },
    ],
  });
  await registerCancelledPackageToWeaverStock(db, multiSkuPkg, T0);
  const stk = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_m201", "TZ-SASA-01"));
  assert.equal(stk?.availableQty, 3);
  assert.equal(stk?.items.length, 3);

  // M2-03: Ineligible D2 low-capacity weaver must NOT force D1 package into manual_hold, nor hold 2h region lock
  const wD1Paused = mkWeaver("usr_w_d1_p", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 480, acceptingOrders: false, cityQuotaKey: "北京市-北京市", regionCode: "north" });
  const wD2Tiny = mkWeaver("usr_w_d2_t", { pool: "live", doudianShopId: "D2", doudianAddrSyncState: "synced", dailyCapacityMin: 30, acceptingOrders: true, cityQuotaKey: "浙江省-杭州市", regionCode: "jzh" });
  await putMany(db, [
    [COLLECTIONS.USERS, wD1Paused],
    [COLLECTIONS.USERS, wD2Tiny],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m203_d1", { channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", status: "waiting_dispatch", dispatchableAt: T0, totalMin: 300, buyerProvince: "浙江省", buyerCity: "杭州市", regionProtectUntilAt: T0 + 2 * HOUR_MS })],
  ]);
  const t1 = await dispatchPoolTick(db, { nowUtcMs: T0 });
  assert.equal(t1.movedToManualHold, 0);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_m203_d1")))?.status, "waiting_dispatch");
  // Unpause D1 Beijing weaver -> must dispatch immediately without D2 Zhejiang weaver enforcing 2h region lock
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wD1Paused._id, () => true, (u) => ({ ...u, acceptingOrders: true }));
  const t2 = await dispatchPoolTick(db, { nowUtcMs: T0 + 1000 });
  assert.equal(t2.dispatchedCount, 1);

  // M2-04: Urgent package sealed after 17:50 CST whose deadline is before tomorrow 08:30 CST is NOT deferred past deadline
  const lateEvening = Date.parse("2026-12-07T18:00:00+08:00");
  const tonightDeadline = Date.parse("2026-12-07T22:00:00+08:00");
  const sched = computeDoudianPickupSchedule({ nowUtcMs: lateEvening, promisedShipDeadlineAt: tonightDeadline });
  assert.equal(sched.isDeferredToTomorrow, false);
  assert.equal(sched.dispatchEligibleAt, lateEvening);
  assert.equal(sched.preferJdUrgentRelay, true);

  // M2-05: buildDoudianAddressTodos includes undefined state and spaced shopId
  const wMissing = mkWeaver("usr_w_m205_a", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: undefined });
  const wSpaced = mkWeaver("usr_w_m205_b", { pool: "live", doudianShopId: " D1 ", doudianAddrSyncState: "pending_sync" });
  const todos = buildDoudianAddressTodos([wMissing, wSpaced], "D1");
  assert.equal(todos.length, 2);
});

test("R3-M3-01..M3-10: review CAS rollback, ambiguous pickup retry cap + critical alert, auto carrier merge, settled_fee revisit + concurrency, self_dropoff guard, reverse waybill verify & awaiting_seal critical alert", async () => {
  // M3-01: Concurrent version bump on ORDER_PACKAGES rolls back review decision instead of deadlocking photo_review
  const baseDb = new InMemoryDb();
  const rev = await upsertReviewerAccount(baseDb, { username: "rev_m301", password: "Password123!", displayName: "审员", nowUtcMs: T0 });
  await putMany(baseDb, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m301", { status: "photo_review", assignedWeaverId: "usr_w_m301" })],
    [COLLECTIONS.PHOTO_REVIEWS, mkReview("pr_m301", { targetId: "pkg_m301", weaverId: "usr_w_m301" })],
  ]);
  const rawWx = makeMockWxDb(baseDb);
  let bumped = false;
  let pkgGets = 0;
  const origCol = rawWx.collection.bind(rawWx);
  const racyWx: typeof rawWx = {
    ...rawWx,
    collection(name: string) {
      const c = origCol(name);
      if (name !== COLLECTIONS.ORDER_PACKAGES) return c;
      const origDoc = c.doc.bind(c);
      return {
        ...c,
        doc(id: string) {
          const d = origDoc(id);
          if (id !== "pkg_m301") return d;
          return {
            ...d,
            async get() {
              pkgGets += 1;
              if (!bumped && pkgGets >= 2) {
                bumped = true;
                await patchDoc(baseDb, COLLECTIONS.ORDER_PACKAGES, "pkg_m301", (p) => ({ ...p, version: p.version + 1 }));
              }
              return d.get();
            },
          };
        },
      };
    },
    async runTransaction<T>(fn: (tx: typeof rawWx) => Promise<T>): Promise<T> {
      return fn(racyWx);
    },
  };
  const wxAdapter = new WxCloudDbAdapter(racyWx);
  await assert.rejects(
    () => submitReviewerDecision(wxAdapter, { reviewId: "pr_m301", reviewerId: rev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 1000 }),
    (e: any) => e.code === ERROR_CODES.CAS_CONFLICT,
  );

  // M3-02 & M3-03: 5 ambiguous ETIMEDOUT retries escalate to manual_hold + critical ticket
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_m302", { pool: "mp", shippingMode: "auto_pickup", defaultSendAddrId: "addr_w_m302" });
  await putMany(db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_w_m302", w._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b_m302", "usr_b_m302", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_m302", { buyerUserId: "usr_b_m302", receiverAddrId: "addr_b_m302" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m302", { orderIds: ["ord_m302"], assignedWeaverId: w._id, status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m302", { status: "ready_to_ship", senderAddrId: "addr_w_m302", receiverAddrId: "addr_b_m302" })],
  ]);
  const flakyPort = { ...ports.logistics, async scheduleDoorstepPickup() { const err: any = new Error("ETIMEDOUT"); err.code = "ETIMEDOUT"; throw err; } };
  let escalated = false;
  for (let i = 0; i < 5; i++) {
    const r = await scheduleMpPickupForShipment(db, "pkg_m302", flakyPort, T0 + i * 2 * MINUTE_MS);
    if (r.movedToManualHold) escalated = true;
  }
  assert.equal(escalated, true);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_m302")))?.status, "manual_hold");
  assert.equal((await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_mp_pickup_hold_pkg_m302")))?.alertSeverity, "critical");

  // M3-04 & M3-06: auto carrier overwritten by zhongtong, zhongtong not clobbered by auto, fee revisit 600->800->600->800 stays exact
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m304", { status: "ready_to_ship", assignedWeaverId: w._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m304", { status: "pickup_scheduled", carrierCode: "auto", trackingNo: "ZT3040001" })],
  ]);
  await handleKuaidi100Webhook(db, { packageId: "pkg_m304", state: "in_progress", trackingNo: "ZT3040001", carrierCode: "zhongtong", nowUtcMs: T0 + 1000 });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_m304")))?.carrierCode, "zhongtong");
  await handleKuaidi100Webhook(db, { packageId: "pkg_m304", state: "picked_up", trackingNo: "ZT3040001", carrierCode: "auto", shippingCostFen: 600, nowUtcMs: T0 + 2000 });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_m304")))?.carrierCode, "zhongtong");
  await handleKuaidi100Webhook(db, { packageId: "pkg_m304", state: "settled_fee", shippingCostFen: 800, nowUtcMs: T0 + 3000 });
  await handleKuaidi100Webhook(db, { packageId: "pkg_m304", state: "settled_fee", shippingCostFen: 600, nowUtcMs: T0 + 4000 });
  await handleKuaidi100Webhook(db, { packageId: "pkg_m304", state: "settled_fee", shippingCostFen: 800, nowUtcMs: T0 + 5000 });
  const shipEntries = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: "pkg_m304" });
  const netExp = shipEntries.reduce((sum, e) => sum + e.lines.reduce((s, l) => (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM ? s + (l.debitFen as number) - (l.creditFen as number) : s), 0), 0);
  assert.equal(netExp, 800);

  // M3-05: unresolved auto carrier >2h emits critical alert ticket
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m305", { channel: "mp_wechat", status: "shipped", assignedWeaverId: w._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m305", { status: "in_transit", carrierCode: "auto", trackingNo: "TRK305", wxShippingSyncStatus: "pending", pickedUpAt: T0 - 3 * HOUR_MS, updatedAt: T0 - 3 * HOUR_MS })],
  ]);
  await sweepPendingWeChatShippingUploads(db, ports.shipping, T0);
  assert.equal((await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_wx_ship_unresolved_pkg_m305")))?.alertSeverity, "critical");

  // M3-07: self_dropoff without trackingNo is rejected at sealAndSubmitShipment
  const wSelf = mkWeaver("usr_w_m307", { pool: "mp", shippingMode: "self_dropoff" });
  await putMany(db, [
    [COLLECTIONS.USERS, wSelf],
    [COLLECTIONS.BAG_STICKERS, mkSticker("BAG-M307", wSelf._id)],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m307", { channel: "mp_wechat", status: "awaiting_seal", assignedWeaverId: wSelf._id })],
  ]);
  await assert.rejects(
    () => sealAndSubmitShipment(db, { packageId: "pkg_m307", weaverId: wSelf._id, bagStickerCode: "BAG-M307", sealedPhotoFileId: "file_seal", nowUtcMs: T0 }),
    (e: any) => e.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // M3-08 & M3-09 & M3-10: courier no-show critical alert + MP cancel/requeue + reverse waybill scan + awaiting_seal stall critical alert
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m308_mp", { channel: "mp_wechat", status: "ready_to_ship", assignedWeaverId: w._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m308_mp", { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", kuaidi100TaskId: "TASK_M308", trackingNo: "KD308001" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m309_bag2", { channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: w._id, bagQrCode: "BAG-802" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m309_bag2", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YT222222222" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m310_seal", { status: "awaiting_seal", assignedWeaverId: w._id, lastProgressAt: T0 - 30 * HOUR_MS })],
  ]);
  await weaverReportCourierNoShow(db, { packageId: "pkg_m308_mp", weaverId: w._id, logisticsPort: ports.logistics, nowUtcMs: T0 });
  assert.equal((await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_reship_noshow_pkg_m308_mp_0")))?.alertSeverity, "critical");
  assert.ok(ports.logs.pickups.some((c) => "cancel" in c && c.cancel === "TASK_M308"));
  const revMatch = await weaverVerifyWaybillByTrackingNo(db, { weaverId: w._id, trackingNo: "YT222222222", nowUtcMs: T0 });
  assert.equal(revMatch.packageId, "pkg_m309_bag2");
  assert.equal(revMatch.bagQrCode, "BAG-802");
  await sweepOffersAndStalledPackages(db, T0);
  assert.equal((await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_awaiting_seal_stall_pkg_m310_seal")))?.alertSeverity, "critical");
});

test("R3-M4-06 & M5-01..M5-08 & M7-01/05/06 & M8-01/02/05: Lock4 partial freight, aftersale splits/races, cloud webhook sync, firewall & Douyin bill ledger + holdPackage", async () => {
  // M4-06: partial perPackageFreightFen array contradicting estimatedFreightFen fails Lock 4
  const lock4 = evaluateFourDispatchGates({
    targetOrderIds: ["6948000000000000001", "6948000000000000002"],
    selectedOrderIds: ["6948000000000000001", "6948000000000000002"],
    weaverNo: "ZJ26108",
    selectedAddressText: "D1-ZJ26108-林织女",
    matchedAddressOptions: ["D1-ZJ26108-林织女"],
    selectedCarrierText: "韵达快递",
    primaryCarrier: "韵达快递",
    fallbackCarrier: "中通快递",
    estimatedFreightFen: 1100,
    perPackageFreightFen: [400],
    maxFreightFen: 600,
    blockingAlerts: [],
    knownRefundedOrderIds: [],
    rowRefundedOrderIds: [],
  });
  assert.equal(lock4.allGreen, false);
  assert.equal(lock4.gates[3]?.passed, false);

  // M7-05: inferEnvStageFromUrl rejects http:// LAN and schemeless localhost:3880 as local
  assert.equal(inferEnvStageFromUrl("localhost:3880/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl("http://192.168.1.50:3880/wxtz-api"), "local");
  assert.equal(inferEnvStageFromUrl("https://prod-env.tcloudbaseapp.com/wxtz-api"), "prod");

  // M5-01: legacy dirty-data orphan (cancelled_made + pickup_scheduled with stale aftersaleState="resolved")
  {
    const hLegacy = createHarness({ db: new InMemoryDb({ enforceWorldInvariants: false }) });
    await seedCatalog(hLegacy.db, { now: T0 });
    const wLegacy = mkWeaver("usr_w_m5", { pool: "live", doudianAddrSyncState: "synced", doudianShopId: "D1" });
    await hLegacy.db.insert(COLLECTIONS.USERS, wLegacy);
    await putMany(hLegacy.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m501_orphan", { channel: "douyin_online", doudianShopId: "D1", status: "cancelled_made", assignedWeaverId: wLegacy._id, externalOrderIds: ["6951000000000000501"], aftersaleState: "resolved" })],
      [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m501_orphan", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD501001" })],
    ]);
    const ov = await hLegacy.admin("admin.overview", {}, T0);
    assert.ok(ov.aftersaleCases.some((c: any) => c.packageId === "pkg_m501_orphan" && c.aftersaleState === "cancel_pickup_pending" && c.doudianShopId === "D1"));
    const hbD1Legacy = await hLegacy.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true, running: true }, T0);
    assert.equal(hbD1Legacy.pendingCancelPickupCount, 1);
  }

  // M5-02 & M5-06 & M5-08 (plus M5-07, M7-01, M7-06, M8-01, M8-02, M8-05): default enforceWorldInvariants: true
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_w_m5", { pool: "live", doudianAddrSyncState: "synced", doudianShopId: "D1" });
  await h.db.insert(COLLECTIONS.USERS, w);
  // M5-08: D2 cancel_pickup_pending is excluded from D1 heartbeat and counted on D2 heartbeat
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m508_d2", { channel: "douyin_online", doudianShopId: "D2", status: "ready_to_ship", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6951000000000000508"] })],
  ]);
  const hbD1 = await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true, running: true }, T0);
  assert.equal(hbD1.pendingCancelPickupCount, 0);
  const hbD2 = await h.admin("admin.workstationHeartbeat", { shopId: "D2", autopilotEnabled: true, running: true }, T0);
  assert.equal(hbD2.pendingCancelPickupCount, 1);

  // M5-06: cancelled_made + already_picked_up reverses phantom stock and allows resolveInTransitReturn
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m506", { channel: "douyin_online", doudianShopId: "D1", status: "cancelled_made", assignedWeaverId: w._id, externalOrderIds: ["6951000000000000506"], aftersaleState: "cancel_pickup_pending" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m506", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD506001" })],
  ]);
  await registerCancelledPackageToWeaverStock(h.db, (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_m506")))!, T0);
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);
  await confirmDouyinPickupCancelled(h.db, { packageId: "pkg_m506", outcome: "already_picked_up", adminUserId: "usr_admin", nowUtcMs: T0 + 1000 });
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 0);
  const resolved = await resolveInTransitReturn(h.db, { packageId: "pkg_m506", outcome: "return_to_weaver_stock", adminUserId: "usr_admin", nowUtcMs: T0 + 2000 });
  assert.equal(resolved.outcome, "return_to_weaver_stock");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_m506")))?.aftersaleState, "resolved");

  // M5-02: Combined package with EXT_A pending_review + EXT_B confirmed -> cancel_pickup only refunds EXT_B and keeps EXT_A pending_review
  const extA = "6952000000000000501", extB = "6952000000000000502";
  await commitDouyinImport(h.db, {
    orderRows: [mkDyRow(extA, { parentExternalOrderId: "6952000000000000500", maskedName: "周*", maskedPhone: "138****5201" }), mkDyRow(extB, { parentExternalOrderId: "6952000000000000500", maskedName: "周*", maskedPhone: "138****5201" })],
    confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 2 * HOUR_MS, nowUtcMs: T0,
  });
  const combPkgId = (await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extA)))!.packageId;
  assert.deepEqual((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, combPkgId))?.externalOrderIds, [extA, extB]);
  await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, combPkgId, (p) => ({ ...p, status: "ready_to_ship", assignedWeaverId: w._id, version: p.version + 1 }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment(combPkgId, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD520001" }));
  await commitDouyinImport(h.db, { orderRows: [], refundRows: [{ externalOrderId: extA, refundStatus: "refunding", stage: "pending_review" }], dispatchableAtMs: T0, nowUtcMs: T0 + 1000 });
  await commitDouyinImport(h.db, { orderRows: [], refundRows: [{ externalOrderId: extB, refundStatus: "refunded", stage: "confirmed" }], dispatchableAtMs: T0, nowUtcMs: T0 + 2000 });
  const afterCancel = await confirmDouyinPickupCancelled(h.db, { packageId: combPkgId, outcome: "cancelled", adminUserId: "usr_admin", nowUtcMs: T0 + 3000 });
  assert.deepEqual(afterCancel.package.externalOrderIds, [extA]);
  assert.equal(afterCancel.package.aftersaleState, "pending_review");
  const idxA = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extA));
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, idxA!.orderId))?.status, "paid");

  // M5-07: Concurrent refund during MP scheduleDoorstepPickup prevents pickup_scheduled and cancels courier pickup
  const wMp = mkWeaver("usr_w_m507", { pool: "mp", defaultSendAddrId: "addr_w_m507" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wMp],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_w_m507", wMp._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b_m507", "usr_b_m507", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_m507", { buyerUserId: "usr_b_m507", receiverAddrId: "addr_b_m507" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m507", { orderIds: ["ord_m507"], buyerUserId: "usr_b_m507", assignedWeaverId: wMp._id, status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m507", { status: "ready_to_ship", senderAddrId: "addr_w_m507", receiverAddrId: "addr_b_m507" })],
  ]);
  const cancelledIds: string[] = [];
  const racyLogPort = {
    ...h.ports.logistics,
    async scheduleDoorstepPickup() {
      await requestMpBuyerRefund(h.db, { orderId: "ord_m507", buyerUserId: "usr_b_m507", reason: "并发退款", nowUtcMs: T0 + 500 });
      return { taskId: "TASK_RACY_507", orderId: "ORD_RACY_507", carrierCode: "zhongtong", trackingNo: "ZT507001" };
    },
    async cancelPickup(taskId: string) { cancelledIds.push(taskId); },
  };
  const racySched = await scheduleMpPickupForShipment(h.db, "pkg_m507", racyLogPort, T0);
  assert.equal(racySched.scheduled, false);
  assert.deepEqual(cancelledIds, ["TASK_RACY_507"]);

  // M7-01 & M7-06: Cloud alertWebhook persisted masked + consumed by watchdog & daily crons
  const origEnvWh = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const origFetch = globalThis.fetch;
  delete process.env.WXTZ_ALERT_WEBHOOK_URL;
  const webhookPosts: string[] = [];
  globalThis.fetch = (async (url: any) => { webhookPosts.push(String(url)); return new Response(JSON.stringify({ code: 0 }), { status: 200 }); }) as typeof fetch;
  try {
    const whView = await h.admin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/r3-cloud-sync-secret", enabled: true }, T0);
    assert.equal(whView.hasUrl, true);
    assert.equal(whView.source, "db");
    assert.ok(!whView.maskedUrl.includes("r3-cloud-sync-secret"));
    const settingsSnap = await h.admin("admin.getSettingsSnapshot", {}, T0);
    assert.equal(settingsSnap.alertWebhook.hasUrl, true);
    assert.ok(!JSON.stringify(settingsSnap).includes("r3-cloud-sync-secret"));
    await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true, running: true }, T0);
    const wd = await h.cron("cron.fiveMinuteWatchdog", {}, T0 + 35 * MINUTE_MS);
    assert.equal(wd.workstationHeartbeat.webhookSent, true);
    assert.ok(webhookPosts.some((u) => u.includes("r3-cloud-sync-secret")));
  } finally {
    globalThis.fetch = origFetch;
    if (origEnvWh === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL; else process.env.WXTZ_ALERT_WEBHOOK_URL = origEnvWh;
  }

  // M8-01 & M8-02: Douyin shipping bills post EXP_SHIPPING_PLATFORM ledger, commutative composite order & cross-source JSON/CSV dedup
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m801", { channel: "douyin_online", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m801", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "TRK_M801" })],
  ]);
  await reconcileDouyinShippingBills(h.db, { bills: [{ trackingNo: "TRK_M801", totalCostFen: 350, billKey: "TRK_M801|id:B1" }], nowUtcMs: T0 });
  await reconcileDouyinShippingBills(h.db, { bills: [{ trackingNo: "TRK_M801", totalCostFen: 350, billKey: "csv:id:B1" }, { trackingNo: "TRK_M801", totalCostFen: 100, billKey: "TRK_M801|id:B3" }, { trackingNo: "TRK_M801", totalCostFen: 393, billKey: "TRK_M801|id:B1;TRK_M801|id:B2" }], nowUtcMs: T0 + 1000 });
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_m801")))?.shippingCostFen, 493);
  const dyLedger = await h.db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: "pkg_m801" });
  const dyNet = dyLedger.reduce((sum, e) => sum + e.lines.reduce((s, l) => (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM ? s + (l.debitFen as number) - (l.creditFen as number) : s), 0), 0);
  assert.equal(dyNet, 493);

  // M8-05: admin.holdPackage moves ready_to_ship -> manual_hold, rejects pickup_scheduled, and cancels pending offer + releases stock on offered
  const wHold = mkWeaver("usr_w_m805", { pool: "live", doudianAddrSyncState: "synced" });
  const stockId805 = weaverStockId(wHold._id, "TZ-SASA-01");
  await putMany(h.db, [
    [COLLECTIONS.USERS, wHold],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m805_ok", { channel: "douyin_online", status: "ready_to_ship" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m805_sched", { channel: "douyin_online", status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_m805_sched", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD805001" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_m805_offered", { channel: "douyin_online", status: "offered", assignedWeaverId: wHold._id, attemptCount: 1, isReadyStockReuse: true, reservedStockDocId: stockId805 })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId("pkg_m805_offered", 1), "pkg_m805_offered", wHold._id, { status: "pending" })],
    [COLLECTIONS.WEAVER_STOCK, mkStock(wHold._id, "TZ-SASA-01", { availableQty: 0, reservedQty: 1, reservations: [{ orderId: asOrderId("ord_pkg_m805_offered"), packageId: asPackageId("pkg_m805_offered"), qty: 1, expireAt: T0 + HOUR_MS }] })],
  ]);
  const held = await h.admin("admin.holdPackage", { packageId: "pkg_m805_ok", reason: "买家要求改期" }, T0);
  assert.equal(held.package.status, "manual_hold");
  const heldErr = await h.adminErr("admin.holdPackage", { packageId: "pkg_m805_sched", reason: "已约快递" }, T0);
  assert.equal(heldErr.code, ERROR_CODES.INVALID_STATE_TRANSITION);
  const heldOffered = await h.admin("admin.holdPackage", { packageId: "pkg_m805_offered", reason: "风控暂挂" }, T0);
  assert.equal(heldOffered.package.status, "manual_hold");
  assert.equal(heldOffered.package.assignedWeaverId, undefined);
  assert.equal((await h.db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId("pkg_m805_offered", 1)))?.status, "cancelled");
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId805))?.availableQty, 1);
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockId805))?.reservedQty, 0);
});
